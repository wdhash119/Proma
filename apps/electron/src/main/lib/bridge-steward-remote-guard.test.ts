/**
 * 管家远程访问守卫 BDD 测试。
 *
 * 复现的是审查发现的问题：Bridge 入口没有来源身份，管家白名单、私聊限制
 * 与「自动默认排除管家」都无法生效，任何拿到机器人地址的人都能查看、切换、
 * 甚至绑定管家工作区。
 *
 * 每例把 homedir 指向临时目录并清空配置缓存，不触碰真实 ~/.proma。
 */

import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'

const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV

let home = mkdtempSync(join(os.tmpdir(), 'proma-bridge-guard-'))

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

mock.module('./agent-service', () => ({
  // 本文件只验证命令分发与守卫；真实 agent-service 会拉起 Pi 适配器与 Electron 运行时。
  agentEventBus: { on: () => () => {} },
  runAgentHeadless: async () => {},
  stopAgent: () => {},
  isAgentSessionActive: () => false,
}))

type HandlerModule = typeof import('./bridge-command-handler')
type WorkspaceManager = typeof import('./agent-workspace-manager')
type StewardService = typeof import('./steward-service')
type SessionManager = typeof import('./agent-session-manager')
type SettingsService = typeof import('./settings-service')
type ConfigPaths = typeof import('./config-paths')

let handlerModule: HandlerModule
let workspaceManager: WorkspaceManager
let stewardService: StewardService
let sessionManager: SessionManager
let settingsService: SettingsService
let configPaths: ConfigPaths

/** 拒答首行固定；附加行只回显发送者自己的 ID 与授权入口，不透露白名单内容。 */
const DENIED_PREFIX = '⛔ 智能会话不接受来自该来源的消息'

function createHandler(options: {
  sent: string[]
  defaultWorkspaceId?: string
  onWorkspaceSwitched?: (workspaceId: string) => void
}): InstanceType<HandlerModule['BridgeCommandHandler']> {
  return new handlerModule.BridgeCommandHandler({
    platformName: '测试',
    platformId: 'wechat',
    adapter: {
      sendText: async (_chatId: string, text: string) => {
        options.sent.push(text)
      },
    },
    getDefaultWorkspaceId: () => options.defaultWorkspaceId,
    onWorkspaceSwitched: options.onWorkspaceSwitched,
  })
}

/** 建立「管家已启用 + 精确白名单 owner-1」的基线夹具，返回管家工作区 ID。 */
async function setupSteward(options: {
  directMessageOnly?: boolean
  allowedSenderIds?: string[]
} = {}): Promise<string> {
  const { workspace } = await stewardService.enableSteward()
  stewardService.updateStewardConfig({
    remote: {
      directMessageOnly: options.directMessageOnly ?? true,
      allowedSenderIds: options.allowedSenderIds ?? ['owner-1'],
    },
  })
  return workspace.id
}

beforeAll(async () => {
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.PROMA_DEV = '1'
  configPaths = await import('./config-paths')
  configPaths.resetConfigDirCacheForTests()
  workspaceManager = await import('./agent-workspace-manager')
  sessionManager = await import('./agent-session-manager')
  settingsService = await import('./settings-service')
  stewardService = await import('./steward-service')
  handlerModule = await import('./bridge-command-handler')
})

/**
 * 每个用例从空白配置目录开始。
 *
 * Bun 在同一进程内缓存 os.homedir()，整跑测试套件时切换 HOME 并不能保证配置目录
 * 跟着变；因此除了换 HOME 还要清掉配置目录里的工作区与设置，避免用例之间互相污染。
 * 只在临时目录内清理，绝不触碰真实用户目录。
 */
function resetConfigState(): void {
  configPaths.resetConfigDirCacheForTests()
  const configDir = configPaths.getConfigDir()
  if (configDir.startsWith(os.tmpdir())) {
    rmSync(configDir, { recursive: true, force: true })
  }
  configPaths.resetConfigDirCacheForTests()
}

beforeEach(() => {
  home = mkdtempSync(join(os.tmpdir(), 'proma-bridge-guard-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.PROMA_DEV = '1'
  resetConfigState()
  settingsService.updateSettings({ agentChannelId: 'test-channel', agentWorkspaceId: undefined })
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

describe('管家远程访问：非授权来源', () => {
  test('未授权发送者的私聊消息被固定拒答，且不会创建会话', async () => {
    const stewardId = await setupSteward()
    const sent: string[] = []
    const handler = createHandler({ sent, defaultWorkspaceId: stewardId })
    const before = sessionManager.listAgentSessions().length

    await handler.handleIncomingMessage('chat-stranger', '帮我看下项目', undefined, undefined, {
      senderId: 'stranger-9',
      directMessage: true,
    })

    expect(sent).toHaveLength(1); expect(sent[0]).toContain(DENIED_PREFIX)
    expect(sessionManager.listAgentSessions().length).toBe(before)
  })

  test('群聊即使发送者已在白名单内也被拒绝（directMessageOnly 默认开启）', async () => {
    const stewardId = await setupSteward()
    const sent: string[] = []
    const handler = createHandler({ sent, defaultWorkspaceId: stewardId })

    await handler.handleIncomingMessage('group-1', '帮我看下项目', undefined, undefined, {
      senderId: 'owner-1',
      directMessage: false,
    })

    expect(sent).toHaveLength(1); expect(sent[0]).toContain(DENIED_PREFIX)
  })

  test('平台没有提供来源身份时按未知发送者拒绝', async () => {
    const stewardId = await setupSteward()
    const sent: string[] = []
    const handler = createHandler({ sent, defaultWorkspaceId: stewardId })

    await handler.handleIncomingMessage('chat-unknown', '你好')

    expect(sent).toHaveLength(1); expect(sent[0]).toContain(DENIED_PREFIX)
  })

  test('白名单为空时不做任何放行，即使发送者 ID 曾经出现过', async () => {
    const stewardId = await setupSteward({ allowedSenderIds: [] })
    const sent: string[] = []
    const handler = createHandler({ sent, defaultWorkspaceId: stewardId })

    await handler.handleIncomingMessage('chat-owner', '你好', undefined, undefined, {
      senderId: 'owner-1',
      directMessage: true,
    })

    expect(sent).toHaveLength(1); expect(sent[0]).toContain(DENIED_PREFIX)
  })

  test('白名单只做精确匹配：前缀或加空格都不算命中', async () => {
    const stewardId = await setupSteward({ allowedSenderIds: ['owner-1'] })
    const sent: string[] = []
    const handler = createHandler({ sent, defaultWorkspaceId: stewardId })

    await handler.handleIncomingMessage('chat-prefix', '你好', undefined, undefined, {
      senderId: 'owner-10',
      directMessage: true,
    })

    expect(sent).toHaveLength(1); expect(sent[0]).toContain(DENIED_PREFIX)
  })

  test('管家停用后即使来源在白名单内也拒绝', async () => {
    const stewardId = await setupSteward()
    stewardService.disableSteward()
    const sent: string[] = []
    const handler = createHandler({ sent, defaultWorkspaceId: stewardId })

    await handler.handleIncomingMessage('chat-owner', '你好', undefined, undefined, {
      senderId: 'owner-1',
      directMessage: true,
    })

    expect(sent).toHaveLength(1); expect(sent[0]).toContain(DENIED_PREFIX)
  })

  test('命令与普通消息共用同一道守卫：/new /list /switch /workspace /model 都无法执行', async () => {
    const stewardId = await setupSteward()
    const project = await workspaceManager.createAgentWorkspace('普通项目')
    sessionManager.createAgentSession('管家会话', 'test-channel', stewardId)
    const sent: string[] = []
    const handler = createHandler({ sent, defaultWorkspaceId: stewardId })
    const before = sessionManager.listAgentSessions().length

    for (const command of ['/new', '/list', '/ls', '/switch 1', '/workspace', '/workspace 普通项目', '/model', '/now']) {
      await handler.handleIncomingMessage('chat-stranger', command, undefined, undefined, {
        senderId: 'stranger-7',
        directMessage: true,
      })
    }

    expect(sent).toHaveLength(8); expect(sent.every((m) => m.includes(DENIED_PREFIX))).toBe(true)
    // 未授权来源既没有新建会话，也没有把现有绑定指向任何项目。
    expect(sessionManager.listAgentSessions().length).toBe(before)
    expect(handler.getBinding('chat-stranger')).toBeUndefined()
    expect(project.id).not.toBe(stewardId)
  })
})

describe('管家远程访问：精确白名单放行', () => {
  test('白名单内的私聊发送者可以继续使用命令', async () => {
    const stewardId = await setupSteward()
    const sent: string[] = []
    const handler = createHandler({ sent, defaultWorkspaceId: stewardId })

    await handler.handleIncomingMessage('chat-owner', '/help', undefined, undefined, {
      senderId: 'owner-1',
      directMessage: true,
    })

    expect(sent).toHaveLength(1)
    expect(sent[0]).not.toContain(DENIED_PREFIX)
    expect(sent[0]).toContain('/new')
  })

  test('directMessageOnly=false 时白名单发送者可以在群里使用', async () => {
    const stewardId = await setupSteward({ directMessageOnly: false })
    const sent: string[] = []
    const handler = createHandler({ sent, defaultWorkspaceId: stewardId })

    await handler.handleIncomingMessage('group-2', '/help', undefined, undefined, {
      senderId: 'owner-1',
      directMessage: false,
    })

    expect(sent).toHaveLength(1)
    expect(sent[0]).not.toContain(DENIED_PREFIX)
  })

  test('非管家目标的工作区不受管家白名单影响', async () => {
    await setupSteward()
    const project = await workspaceManager.createAgentWorkspace('普通项目')
    const sent: string[] = []
    const handler = createHandler({ sent, defaultWorkspaceId: project.id })

    await handler.handleIncomingMessage('chat-any', '/help', undefined, undefined, {
      senderId: 'stranger-3',
      directMessage: false,
    })

    expect(sent).toHaveLength(1)
    expect(sent[0]).not.toContain(DENIED_PREFIX)
  })
})

describe('管家工作区对 Bridge 默认路由不可见', () => {
  test('没有显式配置时自动兜底不会选中管家工作区', async () => {
    const project = await workspaceManager.createAgentWorkspace('普通项目')
    // 管家最后创建，按 updatedAt 降序排第一；仍然不能被自动兜底选中。
    const stewardId = await setupSteward()
    const sent: string[] = []
    const handler = createHandler({ sent })

    const binding = handler.ensureBinding('chat-default')

    expect(binding?.workspaceId).toBe(project.id)
    expect(binding?.workspaceId).not.toBe(stewardId)
  })

  test('未授权来源看不到管家项目，也无法用 /workspace 切换过去', async () => {
    await setupSteward()
    const project = await workspaceManager.createAgentWorkspace('普通项目')
    const sent: string[] = []
    const handler = createHandler({ sent, defaultWorkspaceId: project.id })

    await handler.handleIncomingMessage('chat-list', '/workspace', undefined, undefined, {
      senderId: 'stranger-1',
      directMessage: true,
    })
    const listReply = sent.at(-1) ?? ''
    expect(listReply).toContain('普通项目')
    expect(listReply).not.toContain('智能会话')

    await handler.handleIncomingMessage('chat-list', '/workspace 智能会话', undefined, undefined, {
      senderId: 'stranger-1',
      directMessage: true,
    })
    const switchReply = sent.at(-1) ?? ''
    expect(switchReply).toContain('未找到项目')
    // 可用列表里不能出现智能会话，否则等于把受限工作区枚举给未授权来源。
    expect(switchReply).toContain('可用: 1. 普通项目')
    expect(switchReply).not.toContain('1. 智能会话')
  })

  test('未授权来源的 /list 与 /switch 都看不到管家会话', async () => {
    const stewardId = await setupSteward()
    const project = await workspaceManager.createAgentWorkspace('普通项目')
    const projectSession = sessionManager.createAgentSession('普通会话', 'test-channel', project.id)
    sessionManager.createAgentSession('管家会话', 'test-channel', stewardId)
    const sent: string[] = []
    const handler = createHandler({ sent, defaultWorkspaceId: project.id })

    await handler.handleIncomingMessage('chat-list', '/list', undefined, undefined, {
      senderId: 'stranger-1',
      directMessage: true,
    })
    const listReply = sent.at(-1) ?? ''
    expect(listReply).toContain('普通会话')
    expect(listReply).not.toMatch(/\d+\. 管家会话/)

    await handler.handleIncomingMessage('chat-list', '/switch 2', undefined, undefined, {
      senderId: 'stranger-1',
      directMessage: true,
    })
    expect(sent.at(-1)).toContain('未找到会话')
    expect(handler.getBinding('chat-list')).toBeUndefined()

    // 序号 1 是过滤后的普通会话，切换结果不能落到管家工作区。
    await handler.handleIncomingMessage('chat-list', '/switch 1', undefined, undefined, {
      senderId: 'stranger-1',
      directMessage: true,
    })
    expect(handler.getBinding('chat-list')?.sessionId).toBe(projectSession.id)
  })

  test('Given 草稿与已归档会话 When /ls Then 不展示幽灵会话', async () => {
    const project = await workspaceManager.createAgentWorkspace('普通项目')
    sessionManager.createAgentSession('正常会话', 'test-channel', project.id)
    sessionManager.createAgentSession('草稿会话', 'test-channel', project.id, undefined, undefined, undefined, true)
    const archived = sessionManager.createAgentSession('归档会话', 'test-channel', project.id)
    sessionManager.updateAgentSessionMeta(archived.id, { archived: true })
    const sent: string[] = []
    const handler = createHandler({ sent, defaultWorkspaceId: project.id })

    await handler.handleIncomingMessage('chat-ghost', '/ls', undefined, undefined, {
      senderId: 'owner-1',
      directMessage: true,
    })
    const reply = sent.at(-1) ?? ''
    expect(reply).toContain('正常会话')
    expect(reply).not.toContain('草稿会话')
    expect(reply).not.toContain('归档会话')
  })

  test('Given 项目会话超过展示上限 When /ls 与 /switch Then 编号连续且与展示行一致', async () => {
    const project = await workspaceManager.createAgentWorkspace('普通项目')
    Array.from({ length: 7 }, (_, i) =>
      sessionManager.createAgentSession(`会话${i + 1}`, 'test-channel', project.id))
    const sent: string[] = []
    const handler = createHandler({ sent, defaultWorkspaceId: project.id })

    await handler.handleIncomingMessage('chat-num', '/ls', undefined, undefined, {
      senderId: 'owner-1',
      directMessage: true,
    })
    const reply = sent.at(-1) ?? ''
    // 同一毫秒创建的会话 updatedAt 相同、排序不定；契约只断言「编号连续且与展示行一一对应」。
    const rows = [...reply.matchAll(/^  (\d+)\. .* \(([0-9a-f]{8})\)/gm)]
    expect(rows.map((m) => Number(m[1]))).toEqual([1, 2, 3, 4, 5])

    for (const [, num, prefix] of rows) {
      await handler.handleIncomingMessage('chat-num', `/switch ${num}`, undefined, undefined, {
        senderId: 'owner-1',
        directMessage: true,
      })
      expect(handler.getBinding('chat-num')?.sessionId.startsWith(prefix!)).toBe(true)
    }

    await handler.handleIncomingMessage('chat-num', '/switch 6', undefined, undefined, {
      senderId: 'owner-1',
      directMessage: true,
    })
    expect(sent.at(-1)).toContain('未找到会话')
  })

  test('Given 未授权来源 When /ls Then 尾部告知自己的发送者 ID 与授权入口', async () => {
    await setupSteward()
    const project = await workspaceManager.createAgentWorkspace('普通项目')
    sessionManager.createAgentSession('普通会话', 'test-channel', project.id)
    const sent: string[] = []
    const handler = createHandler({ sent, defaultWorkspaceId: project.id })

    await handler.handleIncomingMessage('chat-hint', '/ls', undefined, undefined, {
      senderId: 'stranger-9',
      directMessage: true,
    })
    const reply = sent.at(-1) ?? ''
    expect(reply).toContain('stranger-9')
    expect(reply).toContain('智能会话远程设置')
  })

  test('Given 白名单发送者绑定在普通项目 When /ls 与 /switch Then 能看到并切到管家会话', async () => {
    const stewardId = await setupSteward()
    const stewardSession = sessionManager.createAgentSession('管家功能探索', 'test-channel', stewardId)
    const project = await workspaceManager.createAgentWorkspace('普通项目')
    sessionManager.createAgentSession('普通会话', 'test-channel', project.id)
    const sent: string[] = []
    const handler = createHandler({ sent, defaultWorkspaceId: project.id })

    await handler.handleIncomingMessage('chat-owner', '/ls', undefined, undefined, {
      senderId: 'owner-1',
      directMessage: true,
    })
    const reply = sent.at(-1) ?? ''
    // 授权后不再提示隐藏；管家会话按展示序号可见。
    expect(reply).not.toContain('智能会话内容已隐藏')
    const stewardRow = reply
      .split('\n')
      .map((line) => /^  (\d+)\. (.+?) \([0-9a-f]{8}\)/.exec(line))
      .find((match) => match?.[2] === '管家功能探索')
    expect(stewardRow).not.toBeUndefined()

    // 用展示序号切过去后，绑定落到管家会话，后续消息才走管家权限。
    await handler.handleIncomingMessage('chat-owner', `/switch ${stewardRow![1]}`, undefined, undefined, {
      senderId: 'owner-1',
      directMessage: true,
    })
    expect(handler.getBinding('chat-owner')?.sessionId).toBe(stewardSession.id)
  })

  test('Given 白名单发送者 When /ls Then 不显示管家隐藏提示', async () => {
    await setupSteward()
    const project = await workspaceManager.createAgentWorkspace('普通项目')
    sessionManager.createAgentSession('普通会话', 'test-channel', project.id)
    const sent: string[] = []
    const handler = createHandler({ sent, defaultWorkspaceId: project.id })

    await handler.handleIncomingMessage('chat-owner-2', '/ls', undefined, undefined, {
      senderId: 'owner-1',
      directMessage: true,
    })
    expect(sent.at(-1) ?? '').not.toContain('智能会话内容已隐藏')
  })

  test('Given 未授权来源直发管家 When 拒答 Then 回显发送者自己的 ID', async () => {
    const stewardId = await setupSteward()
    const sent: string[] = []
    const handler = createHandler({ sent, defaultWorkspaceId: stewardId })

    await handler.handleIncomingMessage('chat-echo', '你好', undefined, undefined, {
      senderId: 'stranger-9',
      directMessage: true,
    })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain(DENIED_PREFIX)
    expect(sent[0]).toContain('stranger-9')
    expect(sent[0]).toContain('智能会话远程设置')
  })
})
