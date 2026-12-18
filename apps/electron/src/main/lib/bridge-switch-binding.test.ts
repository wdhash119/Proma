/**
 * Bridge /switch 绑定回归测试。
 *
 * 审查发现 /switch 构造 binding 时无条件使用全局 settings.agentModelId，
 * 会把全局模型带到目标会话自己的渠道里。这里验证切换后发送消息时
 * runAgentHeadless 收到的是目标会话的渠道与模型，而不是全局默认值。
 */

import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import type { AgentSendInput } from '@proma/shared'
import { electronMockState, reclaimEnvMocks, resetEnvMocks } from './test-support/env-mocks'
import { agentServiceMockState, reclaimAgentServiceMocks, resetAgentServiceMocks } from './test-support/agent-service-mocks'

const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV

let home = mkdtempSync(join(os.tmpdir(), 'proma-bridge-switch-'))
// node:os 的 homedir 由 helper 跟随 env：在下方的动态 import 之前先把数据根指向临时目录，
// 否则 import 期间的配置路径会落到真实用户目录。
process.env.HOME = home
process.env.USERPROFILE = home
process.env.PROMA_DEV = '1'

// electron / node:os 的 mock 统一由 ./test-support/env-mocks 注册（见该文件头部说明）。
reclaimEnvMocks()
// agent-service 的假实现统一由 ./test-support/agent-service-mocks 注册；本文件只关心
// runAgentHeadless 拿到的入参，所以在每例 beforeEach 里换成记录器。
reclaimAgentServiceMocks()

const runCalls: AgentSendInput[] = []

type HandlerModule = typeof import('./bridge-command-handler')
type WorkspaceManager = typeof import('./agent-workspace-manager')
type SessionManager = typeof import('./agent-session-manager')
type SettingsService = typeof import('./settings-service')
type ConfigPaths = typeof import('./config-paths')
type ChannelManager = typeof import('./channel-manager')

let handlerModule: HandlerModule
let manager: WorkspaceManager
let sessions: SessionManager
let settings: SettingsService
let configPaths: ConfigPaths
let channelManager: ChannelManager

beforeAll(async () => {
  configPaths = await import('./config-paths')
  handlerModule = await import('./bridge-command-handler')
  manager = await import('./agent-workspace-manager')
  sessions = await import('./agent-session-manager')
  settings = await import('./settings-service')
  channelManager = await import('./channel-manager')
})

beforeEach(() => {
  home = mkdtempSync(join(os.tmpdir(), 'proma-bridge-switch-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.PROMA_DEV = '1'
  // 保持迁移前语义：本文件不依赖 safeStorage 加密。
  electronMockState.safeStorage.available = false
  configPaths.resetConfigDirCacheForTests()
  runCalls.length = 0
  agentServiceMockState.runAgentHeadless = (input) => {
    runCalls.push(input)
  }
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = originalUserProfile
  if (originalPromaDev === undefined) delete process.env.PROMA_DEV
  else process.env.PROMA_DEV = originalPromaDev
  configPaths.resetConfigDirCacheForTests()
  // 复位共享行为，防止状态泄漏给同进程后续文件。
  resetEnvMocks()
  resetAgentServiceMocks()
})

/**
 * 取一段「含短横线」的会话 ID 前缀用于 /switch。
 *
 * handleSwitchCommand 对纯数字参数一律按展示序号解析（避免越界序号误中 UUID 前缀），
 * 所以不能直接用 `id.slice(0, 8)`：UUID 前 8 位恰好全为数字时（约 2.3%），
 * /switch 会被当成序号并静默失败，后续消息会新建一个走全局渠道的会话，出现随机失败。
 * slice(0, 13) 形如 `xxxxxxxx-xxxx`，既保留「ID 前缀匹配」这条路径，又不可能被当成序号。
 */
function switchArgFor(sessionId: string): string {
  return sessionId.slice(0, 13)
}

/** 创建真实渠道；/switch 的模型解析会读取该渠道的启用模型。 */
function createTestChannel(name: string, models: Array<{ id: string; enabled: boolean }>) {
  return channelManager.createChannel({
    name,
    provider: 'custom',
    baseUrl: 'https://example.invalid/v1',
    apiKey: 'test-key',
    models: models.map((model) => ({ id: model.id, name: model.id, enabled: model.enabled })),
    enabled: true,
  })
}

describe('/switch 渠道与模型绑定', () => {
  test('Given 目标会话有自选渠道与模型 When 切换后发消息 Then 不再被全局模型覆盖', async () => {
    const workspace = await manager.createAgentWorkspace('项目甲')
    const target = sessions.createAgentSession('目标会话', 'session-channel', workspace.id, 'session-model')
    settings.updateSettings({ agentChannelId: 'global-channel', agentModelId: 'global-model' })

    const sent: string[] = []
    const handler = new handlerModule.BridgeCommandHandler({
      platformName: '测试',
      platformId: 'wechat',
      adapter: { sendText: async (_chatId, text) => { sent.push(text) } },
      getDefaultWorkspaceId: () => workspace.id,
    })

    await handler.handleIncomingMessage('chat-1', `/switch ${switchArgFor(target.id)}`)
    await handler.handleIncomingMessage('chat-1', '执行任务')

    expect(runCalls).toHaveLength(1)
    expect(runCalls[0]?.sessionId).toBe(target.id)
    expect(runCalls[0]?.channelId).toBe('session-channel')
    expect(runCalls[0]?.modelId).toBe('session-model')
    expect(sent.some((text) => text.includes('已切换到会话'))).toBe(true)
  })

  test('Given 目标会话只有渠道且全局模型在渠道可用 When 切换后发消息 Then 保留全局模型', async () => {
    const workspace = await manager.createAgentWorkspace('项目乙')
    const channel = createTestChannel('会话渠道 A', [
      { id: 'global-model', enabled: true },
      { id: 'channel-first', enabled: true },
    ])
    const target = sessions.createAgentSession('仅渠道会话 A', channel.id, workspace.id)
    settings.updateSettings({ agentChannelId: 'global-channel', agentModelId: 'global-model' })

    const handler = new handlerModule.BridgeCommandHandler({
      platformName: '测试',
      platformId: 'wechat',
      adapter: { sendText: async () => {} },
      getDefaultWorkspaceId: () => workspace.id,
    })

    await handler.handleIncomingMessage('chat-2', `/switch ${switchArgFor(target.id)}`)
    await handler.handleIncomingMessage('chat-2', '执行任务')

    expect(runCalls[0]?.channelId).toBe(channel.id)
    expect(runCalls[0]?.modelId).toBe('global-model')
  })

  test('Given 目标会话只有渠道且全局模型不可用 When 切换后发消息 Then 取该渠道首个启用模型', async () => {
    const workspace = await manager.createAgentWorkspace('项目丙')
    const channel = createTestChannel('会话渠道 B', [
      { id: 'channel-first', enabled: true },
      { id: 'channel-second', enabled: true },
    ])
    const target = sessions.createAgentSession('仅渠道会话 B', channel.id, workspace.id)
    settings.updateSettings({ agentChannelId: 'global-channel', agentModelId: 'global-model' })

    const handler = new handlerModule.BridgeCommandHandler({
      platformName: '测试',
      platformId: 'wechat',
      adapter: { sendText: async () => {} },
      getDefaultWorkspaceId: () => workspace.id,
    })

    await handler.handleIncomingMessage('chat-3', `/switch ${switchArgFor(target.id)}`)
    await handler.handleIncomingMessage('chat-3', '执行任务')

    expect(runCalls[0]?.channelId).toBe(channel.id)
    expect(runCalls[0]?.modelId).toBe('channel-first')
  })
})

describe('微信绑定一对一不变量', () => {
  test('Given 会话已绑定聊天A When 再将聊天B绑定到同一会话 Then 清理旧绑定且路由指向新聊天', async () => {
    const workspace = await manager.createAgentWorkspace('项目丁')
    const target = sessions.createAgentSession('绑定会话', 'channel-bind', workspace.id, 'model-bind')
    const handler = new handlerModule.BridgeCommandHandler({
      platformName: '测试',
      platformId: 'wechat',
      adapter: { sendText: async () => {} },
      getDefaultWorkspaceId: () => workspace.id,
    })

    handler.bindChatToSession('chat-A', target.id)
    handler.bindChatToSession('chat-B', target.id)

    const bound = handler.listBindings().filter((binding) => binding.sessionId === target.id)
    expect(bound.map((binding) => binding.chatId)).toEqual(['chat-B'])
    expect(handler.getBindingBySessionId(target.id)?.chatId).toBe('chat-B')
  })
})
