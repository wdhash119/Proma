import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as sharedChannels from '@proma/shared'
import * as appChannels from '@proma/shared'
import { UPDATER_IPC_CHANNELS } from './updater/updater-types'

/**
 * IPC 四层契约的静态守卫。
 *
 * 回归背景：提交 32c9bea2 只删 ipc.ts 的 handler，却留下了 preload 桥接与 shared 通道常量，
 * 于是 renderer 仍在 invoke 一个不存在 handler 的通道（受管浏览器布局、窗口聚焦），
 * 表现是浏览器面板永远空白、窗口聚焦判定永远为 false，而类型检查与单测都发现不了。
 *
 * 这里的做法是真实解析源码：把 preload 的每个 ipcRenderer.invoke/send 调用点解析成
 * 具体通道字符串（支持 `NS.KEY` 常量引用与字面量），再比对主进程的 ipcMain.handle/on 注册。
 */

const mainLib = import.meta.dir
const preloadPath = join(mainLib, '../../../../apps/electron/src/preload/index.ts')

/** 主进程里所有注册 IPC handler 的文件；新增独立注册模块时必须登记在这里 */
const mainRegistrationFiles = [
  join(mainLib, '../../../../apps/electron/src/main/ipc.ts'),
  join(mainLib, '../../../../apps/electron/src/main/lib/updater/updater-ipc.ts'),
]

/** 通道常量命名空间：preload / ipc.ts 里的 `NS.KEY` 都要能在这里查到字符串 */
const channelNamespaces: Record<string, unknown> = {
  ...(sharedChannels as unknown as Record<string, unknown>),
  ...(appChannels as unknown as Record<string, unknown>),
  UPDATER_IPC_CHANNELS,
}

interface ResolvedCall {
  channel: string
  kind: 'invoke' | 'send'
  line: number
}

const PRELOAD_MEMBER_CALL = /ipcRenderer\.(invoke|send)\(\s*([A-Za-z_$][\w$]*)\s*\.\s*([A-Za-z_$][\w$]*)/g
const PRELOAD_LITERAL_CALL = /ipcRenderer\.(invoke|send)\(\s*(['"`])([^'"`]+)\2/g
const PRELOAD_CALL_COUNT = /ipcRenderer\.(invoke|send)\(/g

const MAIN_MEMBER_REGISTRATION = /ipcMain\.(handle|handleOnce|on|once)\(\s*([A-Za-z_$][\w$]*)\s*\.\s*([A-Za-z_$][\w$]*)/g
const MAIN_LITERAL_REGISTRATION = /ipcMain\.(handle|handleOnce|on|once)\(\s*(['"`])([^'"`]+)\2/g
const MAIN_REGISTRATION_COUNT = /ipcMain\.(handle|handleOnce|on|once)\(/g

function lineOf(source: string, index: number): number {
  return source.slice(0, index).split('\n').length
}

function resolveChannelMembers(namespace: string, key: string): string {
  const table = channelNamespaces[namespace]
  if (!table || typeof table !== 'object') {
    throw new Error(`未登记的通道常量命名空间：${namespace}.${key}。若是新增常量模块，请登记到 channelNamespaces。`)
  }
  const value = (table as Record<string, unknown>)[key]
  if (typeof value !== 'string') {
    throw new Error(`通道常量不存在：${namespace}.${key}。preload 与主进程引用了已退役的通道常量。`)
  }
  return value
}

/** 解析 preload 里的全部 invoke/send 调用点；有无法识别的写法会作为错误抛出，避免静默跳过 */
function collectPreloadCalls(source: string): ResolvedCall[] {
  const calls: ResolvedCall[] = []
  for (const match of source.matchAll(PRELOAD_MEMBER_CALL)) {
    calls.push({
      channel: resolveChannelMembers(match[2] as string, match[3] as string),
      kind: match[1] as 'invoke' | 'send',
      line: lineOf(source, match.index ?? 0),
    })
  }
  for (const match of source.matchAll(PRELOAD_LITERAL_CALL)) {
    calls.push({
      channel: match[3] as string,
      kind: match[1] as 'invoke' | 'send',
      line: lineOf(source, match.index ?? 0),
    })
  }

  const rawCallCount = source.match(PRELOAD_CALL_COUNT)?.length ?? 0
  if (calls.length !== rawCallCount) {
    throw new Error(
      `preload 有 ${rawCallCount} 处 ipcRenderer.invoke/send，但只解析出 ${calls.length} 处；`
        + '存在无法静态识别的通道写法（变量、模板字符串或函数包装），请改写为常量引用或字面量。',
    )
  }
  return calls
}

interface MainRegistrations {
  invokable: Set<string>
  listened: Set<string>
}

function collectMainRegistrations(): MainRegistrations {
  const invokable = new Set<string>()
  const listened = new Set<string>()
  let rawCount = 0
  let parsedCount = 0

  for (const file of mainRegistrationFiles) {
    const source = readFileSync(file, 'utf8')
    rawCount += source.match(MAIN_REGISTRATION_COUNT)?.length ?? 0
    const record = (kind: string, channel: string): void => {
      parsedCount += 1
      if (kind === 'handle' || kind === 'handleOnce') invokable.add(channel)
      else listened.add(channel)
    }
    for (const match of source.matchAll(MAIN_MEMBER_REGISTRATION)) {
      record(match[1] as string, resolveChannelMembers(match[2] as string, match[3] as string))
    }
    for (const match of source.matchAll(MAIN_LITERAL_REGISTRATION)) {
      record(match[1] as string, match[3] as string)
    }
  }

  if (parsedCount !== rawCount) {
    throw new Error(
      `主进程有 ${rawCount} 处 ipcMain.handle/on 注册，但只解析出 ${parsedCount} 处；`
        + '存在无法静态识别的通道写法（变量、模板字符串或注册函数封装）。',
    )
  }
  return { invokable, listened }
}

const preloadSource = readFileSync(preloadPath, 'utf8')
const preloadCalls = collectPreloadCalls(preloadSource)
const { invokable, listened } = collectMainRegistrations()

describe('IPC 通道契约：preload 调用必须在主进程有注册', () => {
  test('Given preload 的所有 invoke/send 调用 When 检查主进程注册 Then 每个通道都有对应 handler', () => {
    const missingInvoke = preloadCalls.filter((call) => call.kind === 'invoke' && !invokable.has(call.channel))
    const missingSend = preloadCalls.filter((call) => call.kind === 'send' && !listened.has(call.channel))

    expect({
      invoke: missingInvoke.map((call) => `ipcRenderer.invoke 缺 ipcMain.handle：${call.channel}（preload/index.ts:${call.line}）`),
      send: missingSend.map((call) => `ipcRenderer.send 缺 ipcMain.on：${call.channel}（preload/index.ts:${call.line}）`),
    }).toEqual({ invoke: [], send: [] })
  })

  test('Given 版本化会话消息通道 When 检查 Then preload 桥接与主进程 handler 同时存在且透传增量字段', () => {
    const channel: string = sharedChannels.AGENT_IPC_CHANNELS.GET_SDK_MESSAGES_STATE
    expect(preloadCalls.some((call) => call.channel === channel)).toBe(true)
    expect(invokable.has(channel)).toBe(true)
    expect(preloadSource).toContain('getAgentSessionSDKMessagesState:')
    // 增量协议回归守卫：handler 必须把 acceptDelta / knownMessageCount 传给 versioned 读取。
    const ipcSource = readFileSync(join(mainLib, '../../../../apps/electron/src/main/ipc.ts'), 'utf8')
    expect(ipcSource).toContain('request.knownMessageCount')
    expect(ipcSource).toContain('request.acceptDelta')
  })

  test('Given 嵌入可见会话通道 When 检查 Then preload 桥接与主进程 handler 同时存在', () => {
    const channel: string = sharedChannels.AGENT_IPC_CHANNELS.SET_VISIBLE_STREAM_EMBEDDED_SESSIONS
    const calls = preloadCalls.filter((call) => call.channel === channel)

    expect(calls.length).toBe(1)
    expect(calls[0]!.kind).toBe('invoke')
    expect(invokable.has(channel)).toBe(true)
    expect(preloadSource).toContain('setVisibleAgentStreamEmbeddedSessions:')
  })

  test('Given 受管浏览器布局通道 When 检查 Then preload 桥接与主进程 handler 同时存在', () => {
    const layoutChannel: string = sharedChannels.AGENT_IPC_CHANNELS.SET_BROWSER_LAYOUT
    const layoutCalls = preloadCalls.filter((call) => call.channel === layoutChannel)

    expect(layoutCalls.length).toBeGreaterThan(0)
    expect(invokable.has(layoutChannel)).toBe(true)
    expect(preloadSource).toContain('setAgentBrowserLayout:')
  })

  test('Given 窗口聚焦通道 When 检查 Then preload 桥接与主进程 handler 同时存在', () => {
    const focusedChannel: string = sharedChannels.IPC_CHANNELS.WINDOW_IS_FOCUSED
    const focusedCalls = preloadCalls.filter((call) => call.channel === focusedChannel)

    expect(focusedCalls.length).toBeGreaterThan(0)
    expect(invokable.has(focusedChannel)).toBe(true)
    expect(preloadSource).toContain('windowIsFocused:')
  })

  test('Given 已退役的通道 When 检查 preload 与主进程 Then 都不再出现引用', () => {
    // 这些通道已确认无 renderer 调用方，整条链路（shared 常量 + preload + handler）都已退役。
    const retired = [
      'channel:test',
      'steward:disable',
      'steward:archive-project',
      'steward:restore-project',
      'steward:move-session',
      'steward:archive-session',
      'memory:list-targets',
    ]
    const preloadChannels = new Set(preloadCalls.map((call) => call.channel))
    const mainChannels = new Set([...invokable, ...listened])

    expect(retired.filter((channel) => preloadChannels.has(channel))).toEqual([])
    expect(retired.filter((channel) => mainChannels.has(channel))).toEqual([])
  })

  test('Given preload 与主进程注册表 When 统计 Then 解析结果覆盖全部调用点且非空', () => {
    // 防止解析器退化（例如正则被改坏）后测试假通过。
    expect(preloadCalls.length).toBeGreaterThan(300)
    expect(preloadCalls.filter((call) => call.kind === 'send').length).toBeGreaterThan(0)
    expect(invokable.size).toBeGreaterThan(300)
  })
})
