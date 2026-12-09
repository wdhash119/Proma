/**
 * 微信消息批处理与游标推进 BDD 测试。
 *
 * 复现审查发现的缺陷：
 * - 单条处理超时/异常被循环内 catch 吞掉后整批游标照常推进，消息永久丢失且无日志；
 * - 整批重放没有 message_id 幂等，重启后已处理消息二次进 Agent、二次回复；
 * - abort 后剩余消息仍被跑完；
 * - 原测试只验证原子读写工具，核心时序零覆盖。
 *
 * 直接调用生产代码 runWeChatMessageBatch，只注入处理函数、落盘与时钟等依赖。
 * 导入 wechat-bridge 会拉起 Electron 相关模块，因此按 bridge-wechat-outbound.test.ts
 * 的方式在导入前 mock electron / qrcode / agent-service，并隔离 HOME。
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test, mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import type { WeChatIncomingMessage } from '@proma/shared'
import { WECHAT_ITEM_TYPE, WECHAT_MESSAGE_STATE, WECHAT_MESSAGE_TYPE } from '@proma/shared'
import { writeJsonFileAtomic, readJsonFileSafe } from './safe-file'
import type {
  WeChatBatchLogger,
  WeChatBatchOptions,
  WeChatBatchResult,
  WeChatSyncState,
} from './wechat-bridge'

const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV

let home = mkdtempSync(join(os.tmpdir(), 'proma-wechat-batch-'))

mock.module('electron', () => {
  class FakeBrowserWindow {
    static getAllWindows(): unknown[] { return [] }
    static fromWebContents(): unknown { return null }
    webContents = { isDestroyed: () => true, send: () => {} }
    isDestroyed(): boolean { return true }
  }
  return {
    app: {
      isPackaged: true,
      getPath: () => join(home, 'app-data'),
      getName: () => 'Proma',
    },
    BrowserWindow: FakeBrowserWindow,
    ipcMain: { handle: () => {} },
    dialog: {},
    clipboard: {},
    screen: {},
    shell: {},
    nativeTheme: {},
    powerMonitor: {},
    powerSaveBlocker: {},
    nativeImage: { createFromPath: () => ({}) },
    safeStorage: {
      isEncryptionAvailable: () => false,
      encryptString: (value: string) => Buffer.from(value),
      decryptString: (value: Buffer) => value.toString('utf-8'),
    },
  }
})

mock.module('qrcode', () => ({
  default: { toDataURL: async () => 'data:image/png;base64,fake-qr' },
}))

mock.module('./agent-service', () => ({
  // 本文件只验证批处理时序；真实 agent-service 会拉起 Pi 适配器与 Electron 运行时。
  agentEventBus: { on: () => () => {} },
  runAgentHeadless: async () => {},
  stopAgent: () => {},
  isAgentSessionActive: () => false,
}))

type WeChatBridgeModule = typeof import('./wechat-bridge')
type ConfigPaths = typeof import('./config-paths')

let bridgeModule: WeChatBridgeModule
let configPaths: ConfigPaths
let runWeChatMessageBatch: WeChatBridgeModule['runWeChatMessageBatch']
let parseWeChatSyncState: WeChatBridgeModule['parseWeChatSyncState']

/** 记录死信/跳过日志，测试断言日志是否真的落下。 */
interface CapturedLog {
  level: 'warn' | 'error'
  message: string
  detail?: unknown
}

let logs: CapturedLog[] = []

const capturingLogger: WeChatBatchLogger = {
  warn: (message, detail) => { logs.push({ level: 'warn', message, detail }) },
  error: (message, detail) => { logs.push({ level: 'error', message, detail }) },
}

beforeAll(async () => {
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.PROMA_DEV = '1'
  configPaths = await import('./config-paths')
  configPaths.resetConfigDirCacheForTests()
  bridgeModule = await import('./wechat-bridge')
  runWeChatMessageBatch = bridgeModule.runWeChatMessageBatch
  parseWeChatSyncState = bridgeModule.parseWeChatSyncState
})

beforeEach(() => {
  home = mkdtempSync(join(os.tmpdir(), 'proma-wechat-batch-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.PROMA_DEV = '1'
  configPaths.resetConfigDirCacheForTests()
  logs = []
})

afterAll(() => {
  rmSync(home, { recursive: true, force: true })
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = originalUserProfile
  if (originalPromaDev === undefined) delete process.env.PROMA_DEV
  else process.env.PROMA_DEV = originalPromaDev
  configPaths.resetConfigDirCacheForTests()
})

function userMessage(messageId: number | undefined, text = `消息 ${messageId}`): WeChatIncomingMessage {
  return {
    message_id: messageId,
    from_user_id: 'wx-user-1',
    to_user_id: 'bot-1',
    message_type: WECHAT_MESSAGE_TYPE.USER,
    message_state: WECHAT_MESSAGE_STATE.FINISH,
    item_list: [{ type: WECHAT_ITEM_TYPE.TEXT, text_item: { text } }],
    context_token: 'ctx-1',
  }
}

function emptyState(cursor = ''): WeChatSyncState {
  return { get_updates_buf: cursor, recentProcessedIds: [] }
}

function baseOptions(overrides: Partial<WeChatBatchOptions>): WeChatBatchOptions {
  return {
    messages: [],
    pendingCursor: 'cursor-next',
    state: emptyState('cursor-old'),
    handleMessage: async () => {},
    logger: capturingLogger,
    ...overrides,
  }
}

describe('微信批处理 > Given 处理中途被取消 When abort Then 立即退出，游标不前进但已处理记录落盘', () => {
  test('第二条消息处 abort 后不再处理剩余消息，游标保持旧值、已处理 id 已持久化', async () => {
    const controller = new AbortController()
    const handled: string[] = []
    const savedStates: WeChatSyncState[] = []

    const result = await runWeChatMessageBatch(baseOptions({
      messages: [userMessage(11), userMessage(12), userMessage(13)],
      signal: controller.signal,
      handleMessage: async (msg) => {
        handled.push(String(msg.message_id))
        // 模拟用户在第二条处理期间停掉 Bridge
        if (handled.length === 2) controller.abort()
      },
      save: (state) => { savedStates.push(state) },
    }))

    expect(handled).toEqual(['11', '12'])
    expect(result.aborted).toBe(true)
    // 游标不前进：未处理消息重启后还能重新拉到
    expect(result.state.get_updates_buf).toBe('cursor-old')
    // 幂等环已落盘：重启重放时已回复的消息不会再进 Agent
    expect(result.state.recentProcessedIds).toEqual(['11', '12'])
    expect(result.saved).toBe(true)
    expect(savedStates.length).toBe(1)
    expect(savedStates[0]?.get_updates_buf).toBe('cursor-old')
    expect(savedStates[0]?.recentProcessedIds).toEqual(['11', '12'])
  })

  test('abort 且本批无已处理消息时完全不写盘', async () => {
    const controller = new AbortController()
    let saveCalls = 0

    const result = await runWeChatMessageBatch(baseOptions({
      messages: [userMessage(13), userMessage(14)],
      signal: controller.signal,
      handleMessage: async () => {
        // 第一条就被取消，没有任何消息处理完成
        controller.abort()
        throw new Error('处理已取消')
      },
      save: () => { saveCalls++ },
    }))

    expect(result.aborted).toBe(true)
    expect(result.processed).toBe(0)
    expect(result.saved).toBe(false)
    expect(saveCalls).toBe(0)
    expect(result.state.recentProcessedIds).toEqual([])
    expect(result.state.get_updates_buf).toBe('cursor-old')
  })

  test('已 abort 的信号进来时不处理任何消息', async () => {
    const controller = new AbortController()
    controller.abort()
    let handled = 0
    let saveCalls = 0

    const result = await runWeChatMessageBatch(baseOptions({
      messages: [userMessage(21), userMessage(22)],
      signal: controller.signal,
      handleMessage: async () => { handled++ },
      save: () => { saveCalls++ },
    }))

    expect(handled).toBe(0)
    expect(result.aborted).toBe(true)
    expect(result.saved).toBe(false)
    expect(saveCalls).toBe(0)
  })

  test('abort 时存盘失败只告警，不把取消流程变成异常', async () => {
    const controller = new AbortController()

    const result = await runWeChatMessageBatch(baseOptions({
      messages: [userMessage(23), userMessage(24)],
      signal: controller.signal,
      handleMessage: async () => { controller.abort() },
      save: () => { throw new Error('磁盘只读') },
    }))

    expect(result.aborted).toBe(true)
    expect(result.saved).toBe(false)
    const warnLogs = logs.filter((entry) => entry.level === 'warn' && entry.message.includes('中止时保存已处理记录失败'))
    expect(warnLogs.length).toBe(1)
  })
})

describe('微信批处理 > Given 已处理消息落盘 When 崩溃后重放同一批 Then 幂等跳过', () => {
  test('第二次运行不再调用处理函数，但仍推进游标', async () => {
    let firstRunCalls = 0
    const savedStates: WeChatSyncState[] = []

    const firstRun = await runWeChatMessageBatch(baseOptions({
      messages: [userMessage(31), userMessage(32)],
      pendingCursor: 'cursor-after-1',
      save: (state) => { savedStates.push(state) },
      handleMessage: async () => { firstRunCalls++ },
    }))

    expect(firstRunCalls).toBe(2)
    expect(firstRun.processed).toBe(2)
    expect(savedStates.length).toBe(1)
    expect(savedStates[0]?.get_updates_buf).toBe('cursor-after-1')
    expect(savedStates[0]?.recentProcessedIds).toEqual(['31', '32'])

    // 模拟进程重启：从磁盘把落盘状态读回来，再重放同一批（游标被回滚到旧值）
    const restartedState = parseWeChatSyncState(savedStates[0])
    let replayCalls = 0
    const replay = await runWeChatMessageBatch(baseOptions({
      messages: [userMessage(31), userMessage(32)],
      pendingCursor: 'cursor-after-2',
      state: restartedState,
      save: (state) => { savedStates.push(state) },
      handleMessage: async () => { replayCalls++ },
    }))

    expect(replayCalls).toBe(0)
    expect(replay.skippedDuplicates).toBe(2)
    expect(replay.processed).toBe(0)
    // 跳过的消息也要正常推进游标，否则旧消息会永远挡在队列前面
    expect(replay.state.get_updates_buf).toBe('cursor-after-2')
    expect(replay.saved).toBe(true)
  })

  test('同一批内重复 message_id 只处理一次', async () => {
    const handled: string[] = []

    const result = await runWeChatMessageBatch(baseOptions({
      messages: [userMessage(41), userMessage(41), userMessage(42)],
      handleMessage: async (msg) => { handled.push(String(msg.message_id)) },
    }))

    expect(handled).toEqual(['41', '42'])
    expect(result.skippedDuplicates).toBe(1)
    expect(result.state.recentProcessedIds).toEqual(['41', '42'])
  })

  test('没有 message_id 的消息不做幂等判断，每次都会处理', async () => {
    let handled = 0

    const result = await runWeChatMessageBatch(baseOptions({
      messages: [userMessage(undefined), userMessage(undefined)],
      handleMessage: async () => { handled++ },
    }))

    expect(handled).toBe(2)
    expect(result.skippedDuplicates).toBe(0)
    expect(result.state.recentProcessedIds).toEqual([])
  })

  test('已处理记录环形缓冲最多保留 200 条，最旧的被淘汰', async () => {
    const messages = Array.from({ length: 205 }, (_, index) => userMessage(1000 + index))

    const result = await runWeChatMessageBatch(baseOptions({ messages }))

    expect(result.processed).toBe(205)
    expect(result.state.recentProcessedIds.length).toBe(200)
    expect(result.state.recentProcessedIds[0]).toBe('1005')
    expect(result.state.recentProcessedIds.at(-1)).toBe('1204')
  })
})

describe('微信批处理 > Given 单条消息处理失败 When 重试仍失败 Then 记死信日志并推进游标', () => {
  test('失败消息重试一次，死信日志含 message_id 且错误已脱敏，后续消息继续处理', async () => {
    const calls: string[] = []

    const result = await runWeChatMessageBatch(baseOptions({
      messages: [userMessage(51), userMessage(52)],
      pendingCursor: 'cursor-after-fail',
      save: () => {},
      handleMessage: async (msg) => {
        calls.push(String(msg.message_id))
        if (msg.message_id === 51) throw new Error('发送失败 botToken=super-secret-value')
      },
    }))

    // 第一条重试一次：maxRetries 默认 1，总尝试 2 次
    expect(calls).toEqual(['51', '51', '52'])
    expect(result.processed).toBe(1)
    expect(result.deadLetters.length).toBe(1)
    expect(result.deadLetters[0]?.messageId).toBe('51')
    expect(result.deadLetters[0]?.attempts).toBe(2)
    expect(result.deadLetters[0]?.error).toContain('[REDACTED]')
    expect(result.deadLetters[0]?.error).not.toContain('super-secret-value')

    // 毒消息不会阻塞队列：游标照常推进
    expect(result.state.get_updates_buf).toBe('cursor-after-fail')
    expect(result.saved).toBe(true)

    const deadLetterLogs = logs.filter((entry) => entry.level === 'error')
    expect(deadLetterLogs.length).toBe(1)
    const detail = deadLetterLogs[0]?.detail as { messageId?: string; error?: string }
    expect(detail.messageId).toBe('51')
    expect(detail.error).not.toContain('super-secret-value')
  })

  test('重试成功时不记死信，消息计为已处理', async () => {
    let attempts = 0

    const result = await runWeChatMessageBatch(baseOptions({
      messages: [userMessage(61)],
      maxRetries: 1,
      handleMessage: async () => {
        attempts++
        if (attempts === 1) throw new Error('首次失败')
      },
    }))

    expect(attempts).toBe(2)
    expect(result.deadLetters).toEqual([])
    expect(result.processed).toBe(1)
    expect(result.state.recentProcessedIds).toEqual(['61'])
  })

  test('maxRetries=0 时失败不重试，直接记死信', async () => {
    let attempts = 0

    const result = await runWeChatMessageBatch(baseOptions({
      messages: [userMessage(71)],
      maxRetries: 0,
      handleMessage: async () => {
        attempts++
        throw new Error('失败')
      },
    }))

    expect(attempts).toBe(1)
    expect(result.deadLetters[0]?.attempts).toBe(1)
  })
})

describe('微信批处理 > Given 单条处理超时 When 超时触发 Then 取消处理并记死信', () => {
  test('超时会 abort 传入处理函数的 signal，队列不被永久阻塞', async () => {
    let handlerSignalAborted = false
    let handlerStarted = 0

    const result = await runWeChatMessageBatch(baseOptions({
      messages: [userMessage(81), userMessage(82)],
      timeoutMs: 20,
      maxRetries: 0,
      handleMessage: async (msg, signal) => {
        if (msg.message_id === 82) return
        handlerStarted++
        // 模拟卡住的下载：只等取消信号，不会自己结束
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            handlerSignalAborted = true
            reject(new Error('aborted'))
          }, { once: true })
        })
      },
    }))

    expect(handlerStarted).toBe(1)
    expect(handlerSignalAborted).toBe(true)
    expect(result.deadLetters.length).toBe(1)
    expect(result.deadLetters[0]?.messageId).toBe('81')
    expect(result.deadLetters[0]?.error).toContain('处理超时')
    // 后续消息仍被处理，游标照常推进
    expect(result.processed).toBe(1)
    expect(result.state.get_updates_buf).toBe('cursor-next')
  })
})

describe('微信同步游标 > Given 旧格式游标文件 When 读取 Then 回退到无幂等记录', () => {
  test('只有 get_updates_buf 的旧文件可以正常解析', () => {
    const state = parseWeChatSyncState({ get_updates_buf: 'legacy-cursor' })
    expect(state.get_updates_buf).toBe('legacy-cursor')
    expect(state.recentProcessedIds).toEqual([])
  })

  test('字段类型非法时回退到安全默认值，不抛错', () => {
    expect(parseWeChatSyncState(null)).toEqual({ get_updates_buf: '', recentProcessedIds: [] })
    expect(parseWeChatSyncState('not-an-object')).toEqual({ get_updates_buf: '', recentProcessedIds: [] })
    expect(parseWeChatSyncState({ get_updates_buf: 42, recentProcessedIds: 'oops' }))
      .toEqual({ get_updates_buf: '', recentProcessedIds: [] })
  })

  test('已处理记录里的脏数据被丢弃，重复项去重', () => {
    const state = parseWeChatSyncState({
      get_updates_buf: 'cursor-x',
      recentProcessedIds: ['1', '', 2, '1', null, '3'],
    })
    expect(state.recentProcessedIds).toEqual(['1', '3'])
  })

  test('超过容量的历史记录只保留最新的部分', () => {
    const ids = Array.from({ length: 260 }, (_, index) => String(index))
    const state = parseWeChatSyncState({ get_updates_buf: 'cursor-y', recentProcessedIds: ids })
    expect(state.recentProcessedIds.length).toBe(200)
    expect(state.recentProcessedIds[0]).toBe('60')
  })
})

describe('微信同步游标 > Given 服务端未返回新游标 When 本批有消息被处理 Then 旧游标不被清空覆盖', () => {
  test('pendingCursor 为空时仍保留已落盘游标，只补写幂等记录', async () => {
    const syncPath = join(home, 'wechat-sync.json')
    writeJsonFileAtomic(syncPath, { get_updates_buf: 'cursor-valid' })

    const persisted = parseWeChatSyncState(readJsonFileSafe<unknown>(syncPath))
    const result = await runWeChatMessageBatch(baseOptions({
      messages: [userMessage(91)],
      pendingCursor: '',
      state: persisted,
      // 生产代码里 save 由 Bridge 负责写文件；这里复用同一个原子写工具
      save: (state) => { writeJsonFileAtomic(syncPath, state) },
    }))

    expect(result.saved).toBe(true)
    const onDisk = parseWeChatSyncState(readJsonFileSafe<unknown>(syncPath))
    expect(onDisk.get_updates_buf).toBe('cursor-valid')
    expect(onDisk.recentProcessedIds).toEqual(['91'])
  })

  test('没有消息也没有新游标时不落盘', async () => {
    const saved: WeChatSyncState[] = []
    const result: WeChatBatchResult = await runWeChatMessageBatch(baseOptions({
      messages: [],
      pendingCursor: '',
      state: emptyState('cursor-keep'),
      save: (state) => { saved.push(state) },
    }))

    expect(result.saved).toBe(false)
    expect(saved).toEqual([])
    expect(result.state.get_updates_buf).toBe('cursor-keep')
  })
})
