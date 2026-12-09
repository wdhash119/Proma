/**
 * 飞书 Bridge 管家远程访问守卫 BDD 测试。
 *
 * 复现的审查缺陷（efcd23f9 A1-A4）：命令路由有守卫，但真正的 Agent 执行入口
 * handleUserMessage、/now 状态卡与 /new 的兜底工作区都没有管家判定，
 * 任何能向机器人发消息的人都能让 Agent 在管家工作区里跑任务、或看到管家目录树。
 *
 * 每例把 homedir 指向临时目录并清空配置缓存，不触碰真实 ~/.proma。
 * agent-service 被整体替换：本文件只验证守卫与路由，不拉起 Pi 适配器。
 */

import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import type {
  AgentSendInput,
  AgentStreamPayload,
  FeishuBotConfig,
  FeishuChatBinding,
  FeishuMessageContext,
} from '@proma/shared'

const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV

let home = mkdtempSync(join(os.tmpdir(), 'proma-feishu-guard-'))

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

/** 被调用的 Agent 输入；守卫放行与拒绝的判定依据。 */
const agentRuns: AgentSendInput[] = []

mock.module('./agent-service', () => ({
  agentEventBus: { on: () => () => {} },
  runAgentHeadless: async (input: AgentSendInput) => {
    agentRuns.push(input)
  },
  stopAgent: () => {},
  isAgentSessionActive: () => false,
}))

/**
 * 渠道/模型解析只依赖 channel-manager；本文件不涉及模型切换，
 * 用最小桩隔离渠道配置读取（另一处并行改动的文件），让守卫测试只关注路由。
 */
mock.module('./bridge-model-utils', () => ({
  listSwitchableChannels: () => [],
  getEnabledModels: () => [],
  resolveChannelByIndex: () => undefined,
  resolveModelByIndex: () => undefined,
  describeBindingModel: () => ({ channelName: '未设置', modelName: '未设置', valid: false }),
}))

type BridgeModule = typeof import('./feishu-bridge')
type WorkspaceManager = typeof import('./agent-workspace-manager')
type StewardService = typeof import('./steward-service')
type SessionManager = typeof import('./agent-session-manager')
type SettingsService = typeof import('./settings-service')
type ConfigPaths = typeof import('./config-paths')

let bridgeModule: BridgeModule
let workspaceManager: WorkspaceManager
let stewardService: StewardService
let sessionManager: SessionManager
let settingsService: SettingsService
let configPaths: ConfigPaths

/** 拒答首行固定；附加行只回显发送者自己的 ID 与授权入口。 */
const DENIED_PREFIX = '⛔ 智能会话不接受来自该来源的消息'

/**
 * 被测实例的内部视图。
 *
 * 只暴露本文件需要的私有成员；构造参数仍是正常公开构造函数，
 * 避免为了测试改动生产代码的可见性。
 */
interface BridgeInternals {
  botConfig: FeishuBotConfig
  chatBindings: Map<string, FeishuChatBinding>
  sessionToChat: Map<string, string>
  sendMessage(chatId: string, text: string): Promise<void>
  sendCardMessage(chatId: string, card: Record<string, unknown>): Promise<void>
  handleAgentPayload(sessionId: string, payload: AgentStreamPayload): void
  handleUserMessage(
    msgCtx: FeishuMessageContext,
    text: string,
    images?: never[],
    files?: never[],
    parentMessageId?: string,
  ): Promise<void>
  handleCommand(msgCtx: FeishuMessageContext, text: string): Promise<void>
  createNewSession(msgCtx: FeishuMessageContext, title?: string, overrideWorkspaceId?: string): Promise<void>
}

interface Harness {
  internals: BridgeInternals
  sent: string[]
  cards: Array<Record<string, unknown>>
}

const BOT: FeishuBotConfig = {
  id: 'bot-under-test',
  name: '测试机器人',
  enabled: true,
  appId: 'cli-test',
  appSecret: 'secret',
}

/** 创建 Bridge 实例并拦截所有出站消息，不触网。 */
function createHarness(options: { defaultWorkspaceId?: string } = {}): Harness {
  const bridge = new bridgeModule.FeishuBridge({ ...BOT, defaultWorkspaceId: options.defaultWorkspaceId })
  const internals = bridge as unknown as BridgeInternals
  const sent: string[] = []
  const cards: Array<Record<string, unknown>> = []
  internals.sendMessage = async (_chatId: string, text: string) => {
    sent.push(text)
  }
  internals.sendCardMessage = async (_chatId: string, card: Record<string, unknown>) => {
    cards.push(card)
  }
  return { internals, sent, cards }
}

/** 消息上下文：私聊由 owner 触发，群聊由 stranger 触发。 */
function messageContext(chatId: string, senderOpenId: string, chatType: 'p2p' | 'group' = 'p2p'): FeishuMessageContext {
  return { chatId, senderOpenId, messageId: `om_${chatId}`, chatType, senderName: senderOpenId }
}

/** 把 chatId 绑定到指定会话与工作区。 */
function bindChat(harness: Harness, chatId: string, sessionId: string, workspaceId: string): void {
  harness.internals.chatBindings.set(chatId, {
    chatId,
    botId: BOT.id,
    userId: 'unknown',
    sessionId,
    workspaceId,
    channelId: 'test-channel',
    chatType: 'p2p',
    source: 'feishu',
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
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
  bridgeModule = await import('./feishu-bridge')
})

/** 每个用例从空白配置目录开始（Bun 在同一进程内缓存 os.homedir()）。 */
function resetConfigState(): void {
  configPaths.resetConfigDirCacheForTests()
  const configDir = configPaths.getConfigDir()
  if (configDir.startsWith(os.tmpdir())) {
    rmSync(configDir, { recursive: true, force: true })
  }
  configPaths.resetConfigDirCacheForTests()
}

beforeEach(() => {
  home = mkdtempSync(join(os.tmpdir(), 'proma-feishu-guard-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.PROMA_DEV = '1'
  resetConfigState()
  agentRuns.length = 0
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

describe('飞书管家守卫 > 普通消息驱动管家', () => {
  test('Given 非授权来源绑定在管家会话 When 发普通消息 Then 固定拒答且不执行 Agent', async () => {
    const stewardId = await setupSteward()
    const session = sessionManager.createAgentSession('管家会话', 'test-channel', stewardId)
    const harness = createHarness()
    bindChat(harness, 'chat-stranger', session.id, stewardId)

    await harness.internals.handleUserMessage(messageContext('chat-stranger', 'stranger-9'), '帮我看下项目')

    expect(agentRuns).toHaveLength(0)
    expect(harness.sent).toHaveLength(1)
    expect(harness.sent[0]).toContain(DENIED_PREFIX)
    expect(harness.sent[0]).toContain('stranger-9')
    expect(harness.sent[0]).toContain('智能会话远程设置')
  })

  test('Given 白名单发送者绑定在管家会话 When 发普通消息 Then Agent 在管家工作区执行', async () => {
    const stewardId = await setupSteward()
    const session = sessionManager.createAgentSession('管家会话', 'test-channel', stewardId)
    const harness = createHarness()
    bindChat(harness, 'chat-owner', session.id, stewardId)

    await harness.internals.handleUserMessage(messageContext('chat-owner', 'owner-1'), '整理今天的待办')

    // 测试环境无飞书 client，流式卡片会降级为“Agent 处理中...”文本提示；只断言没有拒答。
    expect(harness.sent.every((text) => !text.includes(DENIED_PREFIX))).toBe(true)
    expect(agentRuns).toHaveLength(1)
    expect(agentRuns[0]?.sessionId).toBe(session.id)
    expect(agentRuns[0]?.workspaceId).toBe(stewardId)
  })

  test('Given bot 默认工作区是管家且来源未授权 When 未绑定聊天发普通消息 Then 拒绝且不创建会话', async () => {
    const stewardId = await setupSteward()
    const harness = createHarness({ defaultWorkspaceId: stewardId })
    const before = sessionManager.listAgentSessions().length

    await harness.internals.handleUserMessage(messageContext('chat-new', 'stranger-2'), '你好')

    expect(agentRuns).toHaveLength(0)
    expect(sessionManager.listAgentSessions().length).toBe(before)
    expect(harness.internals.chatBindings.get('chat-new')).toBeUndefined()
    expect(harness.sent[0]).toContain(DENIED_PREFIX)
  })

  test('Given 普通项目绑定 When 非白名单来源发普通消息 Then 不受管家白名单影响', async () => {
    await setupSteward()
    const project = await workspaceManager.createAgentWorkspace('普通项目')
    const session = sessionManager.createAgentSession('普通会话', 'test-channel', project.id)
    const harness = createHarness()
    bindChat(harness, 'chat-any', session.id, project.id)

    await harness.internals.handleUserMessage(messageContext('chat-any', 'stranger-3'), '看下项目')

    expect(agentRuns).toHaveLength(1)
    expect(agentRuns[0]?.workspaceId).toBe(project.id)
  })

  test('Given 群聊来源未授权 When 绑定在管家 Then 拒绝（directMessageOnly 默认开启）', async () => {
    const stewardId = await setupSteward()
    const session = sessionManager.createAgentSession('管家会话', 'test-channel', stewardId)
    const harness = createHarness()
    bindChat(harness, 'group-1', session.id, stewardId)

    await harness.internals.handleUserMessage(messageContext('group-1', 'stranger-4', 'group'), '看下项目')

    expect(agentRuns).toHaveLength(0)
    expect(harness.sent[0]).toContain(DENIED_PREFIX)
  })
})

describe('飞书管家守卫 > /new 兜底工作区', () => {
  test('Given 管家是最近更新的工作区 When 无显式配置兜底建会话 Then 落到普通项目', async () => {
    const project = await workspaceManager.createAgentWorkspace('普通项目')
    // 管家最后创建，按 updatedAt 降序排第一；兜底仍不能选中它。
    const stewardId = await setupSteward()
    const harness = createHarness()

    await harness.internals.createNewSession(messageContext('chat-default', 'owner-1'), '新会话')

    const binding = harness.internals.chatBindings.get('chat-default')
    expect(binding?.workspaceId).toBe(project.id)
    expect(binding?.workspaceId).not.toBe(stewardId)
    expect(harness.sent.at(-1)).toContain('已创建会话')
  })

  test('Given 只有管家工作区 When 兜底建会话 Then 明确报错而不是静默落管家', async () => {
    const stewardId = await setupSteward()
    const harness = createHarness()

    await harness.internals.createNewSession(messageContext('chat-only-steward', 'owner-1'), '新会话')

    expect(harness.internals.chatBindings.get('chat-only-steward')).toBeUndefined()
    expect(harness.sent).toHaveLength(1)
    expect(harness.sent[0]).toContain('没有可用项目')
    expect(harness.sent[0]).not.toContain('已创建会话')
    expect(stewardId).not.toBe('')
  })

  test('Given 非授权来源 When 显式默认工作区是管家 And /new Then 按白名单拒绝', async () => {
    const stewardId = await setupSteward()
    const harness = createHarness({ defaultWorkspaceId: stewardId })
    const before = sessionManager.listAgentSessions().length

    await harness.internals.handleCommand(messageContext('chat-new', 'stranger-8'), '/new 攻击')

    expect(sessionManager.listAgentSessions().length).toBe(before)
    expect(harness.internals.chatBindings.get('chat-new')).toBeUndefined()
    expect(harness.sent).toHaveLength(1)
    expect(harness.sent[0]).toContain(DENIED_PREFIX)
  })
})

describe('飞书管家守卫 > 用户可见错误脱敏', () => {
  test('Given SDK 帧的错误消息包含裸密钥 When 发进聊天 Then 错误卡不包含凭证', async () => {
    await setupSteward()
    const project = await workspaceManager.createAgentWorkspace('普通项目')
    const session = sessionManager.createAgentSession('普通会话', 'test-channel', project.id)
    const harness = createHarness()
    bindChat(harness, 'chat-err', session.id, project.id)
    harness.internals.sessionToChat.set(session.id, 'chat-err')

    const payload = {
      kind: 'sdk_message',
      message: {
        type: 'assistant',
        error: { message: 'connect failed with key sk-abcdefghijklmnop123456' },
      },
    } as unknown as AgentStreamPayload

    harness.internals.handleAgentPayload(session.id, payload)
    // 发送是异步的，等一个微任务轮询让 sendCardMessage 落地
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(harness.cards).toHaveLength(1)
    const cardText = JSON.stringify(harness.cards[0])
    expect(cardText).not.toContain('sk-abcdefghijklmnop123456')
    expect(cardText).toContain('[REDACTED]')
  })
})

describe('飞书管家守卫 > /now 状态卡', () => {
  test('Given 非授权来源绑定在管家会话 When /now Then 拒绝且不输出目录树', async () => {
    const stewardId = await setupSteward()
    const session = sessionManager.createAgentSession('管家会话', 'test-channel', stewardId)
    const harness = createHarness()
    bindChat(harness, 'chat-stranger', session.id, stewardId)

    await harness.internals.handleCommand(messageContext('chat-stranger', 'stranger-5'), '/now')

    expect(harness.cards).toHaveLength(0)
    expect(harness.sent).toHaveLength(1)
    expect(harness.sent[0]).toContain(DENIED_PREFIX)
    expect(JSON.stringify(harness.cards)).not.toContain('项目文件')
  })

  test('Given 白名单发送者绑定在管家会话 When /now Then 正常输出状态卡', async () => {
    const stewardId = await setupSteward()
    const session = sessionManager.createAgentSession('管家会话', 'test-channel', stewardId)
    const harness = createHarness()
    bindChat(harness, 'chat-owner', session.id, stewardId)

    await harness.internals.handleCommand(messageContext('chat-owner', 'owner-1'), '/now')

    expect(harness.sent).toHaveLength(0)
    expect(harness.cards).toHaveLength(1)
    expect(JSON.stringify(harness.cards[0])).toContain('当前状态')
  })
})
