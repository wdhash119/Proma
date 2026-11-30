/**
 * Bridge /switch 绑定回归测试。
 *
 * 审查发现 /switch 构造 binding 时无条件使用全局 settings.agentModelId，
 * 会把全局模型带到目标会话自己的渠道里。这里验证切换后发送消息时
 * runAgentHeadless 收到的是目标会话的渠道与模型，而不是全局默认值。
 */

import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import type { AgentSendInput } from '@proma/shared'

const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV

let home = mkdtempSync(join(os.tmpdir(), 'proma-bridge-switch-'))

mock.module('electron', () => {
  class FakeBrowserWindow {
    static getAllWindows(): unknown[] { return [] }
    static fromWebContents(): unknown { return null }
    webContents = { isDestroyed: () => true, send: () => {} }
    isDestroyed(): boolean { return true }
  }
  return {
    app: { isPackaged: true, getPath: () => join(home, 'app-data'), getName: () => 'Proma' },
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

mock.module('node:os', () => ({ ...os, homedir: () => home }))

const runCalls: AgentSendInput[] = []

mock.module('./agent-service', () => ({
  agentEventBus: { on: () => () => {} },
  runAgentHeadless: async (input: AgentSendInput) => {
    runCalls.push(input)
  },
  stopAgent: () => {},
  isAgentSessionActive: () => false,
}))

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
  configPaths.resetConfigDirCacheForTests()
  runCalls.length = 0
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
})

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

    await handler.handleIncomingMessage('chat-1', `/switch ${target.id.slice(0, 8)}`)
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

    await handler.handleIncomingMessage('chat-2', `/switch ${target.id.slice(0, 8)}`)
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

    await handler.handleIncomingMessage('chat-3', `/switch ${target.id.slice(0, 8)}`)
    await handler.handleIncomingMessage('chat-3', '执行任务')

    expect(runCalls[0]?.channelId).toBe(channel.id)
    expect(runCalls[0]?.modelId).toBe('channel-first')
  })
})
