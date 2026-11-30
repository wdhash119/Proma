/**
 * 飞书 Bridge 出站注册与 strict 投递 BDD 测试。
 *
 * 用假 LarkChannel 验证：连接成功后按 bot ID 注册；群聊 contextToken 走 reply，
 * 私聊走 create；SDK 失败抛给 outbox；stop 后注销。另用源码契约锁住 headless
 * run 的 run-scoped origin 包装。
 */

import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import type { FeishuBotConfig } from '@proma/shared'

const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV

let home = mkdtempSync(join(os.tmpdir(), 'proma-feishu-outbound-'))

const createCalls: Array<{ receive_id: string; content: string }> = []
const replyCalls: Array<{ message_id: string; content: string }> = []
let sendFailure: Error | null = null
let sendCode = 0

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

mock.module('./agent-service', () => ({
  agentEventBus: { on: () => () => {} },
  runAgentHeadless: async () => {},
  stopAgent: () => {},
  isAgentSessionActive: () => false,
}))

mock.module('./feishu-config', () => ({
  getDecryptedBotAppSecret: () => 'test-secret',
}))

const fakeRawClient = {
  request: async () => ({}),
  im: {
    message: {
      create: async (args: { data: { receive_id: string; content: string } }) => {
        if (sendFailure) throw sendFailure
        createCalls.push({ receive_id: args.data.receive_id, content: args.data.content })
        return { code: sendCode, msg: sendCode ? 'send failed' : undefined, data: { message_id: 'om-create' } }
      },
      reply: async (args: { path: { message_id: string }; data: { content: string } }) => {
        if (sendFailure) throw sendFailure
        replyCalls.push({ message_id: args.path.message_id, content: args.data.content })
        return { code: sendCode, msg: sendCode ? 'send failed' : undefined, data: { message_id: 'om-reply' } }
      },
    },
  },
}

const fakeChannel = {
  rawClient: fakeRawClient,
  on: () => {},
  connect: async () => {},
  disconnect: async () => {},
}

mock.module('@larksuiteoapi/node-sdk', () => ({
  createLarkChannel: () => fakeChannel,
  Domain: { Lark: 'lark', Feishu: 'feishu' },
  LoggerLevel: { warn: 'warn' },
}))

type OutboundRegistry = typeof import('./bridge-outbound-registry')
type FeishuModule = typeof import('./feishu-bridge')
type ConfigPaths = typeof import('./config-paths')

let outbound: OutboundRegistry
let feishuModule: FeishuModule
let configPaths: ConfigPaths

beforeAll(async () => {
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.PROMA_DEV = '1'
  configPaths = await import('./config-paths')
  configPaths.resetConfigDirCacheForTests()
  feishuModule = await import('./feishu-bridge')
  outbound = await import('./bridge-outbound-registry')
})

beforeEach(() => {
  home = mkdtempSync(join(os.tmpdir(), 'proma-feishu-outbound-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.PROMA_DEV = '1'
  configPaths.resetConfigDirCacheForTests()
  outbound.resetBridgeOutboundForTests()
  createCalls.length = 0
  replyCalls.length = 0
  sendFailure = null
  sendCode = 0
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

function botConfig(): FeishuBotConfig {
  return {
    id: 'feishu-bot-test',
    name: '测试飞书机器人',
    enabled: true,
    appId: 'cli_test',
    appSecret: 'secret',
  } as FeishuBotConfig
}

function readBridgeSource(): string {
  return readFileSync(join(import.meta.dir, 'feishu-bridge.ts'), 'utf8')
}

describe('飞书管家中继出站', () => {
  test('Given 群聊 contextToken When 回传 Then 按 bot ID 回复原消息', async () => {
    const bridge = new feishuModule.FeishuBridge(botConfig())
    await bridge.start()
    try {
      const delivered = await outbound.sendBridgeText('feishu', 'oc-chat', '管家回复', {
        connectionId: 'feishu-bot-test',
        contextToken: 'om-message',
      })
      expect(delivered).toBe(true)
      expect(replyCalls).toHaveLength(1)
      expect(replyCalls[0]?.message_id).toBe('om-message')
      expect(createCalls).toHaveLength(0)
    } finally {
      bridge.stop()
    }
  })

  test('Given 没有 contextToken When 回传 Then 走 create', async () => {
    const bridge = new feishuModule.FeishuBridge(botConfig())
    await bridge.start()
    try {
      await outbound.sendBridgeText('feishu', 'oc-chat', '私聊回复', {
        connectionId: 'feishu-bot-test',
      })
      expect(createCalls).toHaveLength(1)
      expect(createCalls[0]?.receive_id).toBe('oc-chat')
      expect(replyCalls).toHaveLength(0)
    } finally {
      bridge.stop()
    }
  })

  test('Given SDK 发送失败 When 回传 Then 抛给 outbox', async () => {
    const bridge = new feishuModule.FeishuBridge(botConfig())
    await bridge.start()
    try {
      sendFailure = new Error('feishu send failed')
      await expect(
        outbound.sendBridgeText('feishu', 'oc-chat', '失败回复', { connectionId: 'feishu-bot-test' }),
      ).rejects.toThrow('feishu send failed')
    } finally {
      bridge.stop()
    }
  })

  test('Given SDK 返回非 0 code When 回传 Then 抛给 outbox', async () => {
    const bridge = new feishuModule.FeishuBridge(botConfig())
    await bridge.start()
    try {
      sendCode = 99991663
      await expect(
        outbound.sendBridgeText('feishu', 'oc-chat', '业务失败回复', { connectionId: 'feishu-bot-test' }),
      ).rejects.toThrow('飞书发送失败: code 99991663')
    } finally {
      bridge.stop()
    }
  })

  test('Given 连接停止 When 回传 Then 精确 sender 已注销', async () => {
    const bridge = new feishuModule.FeishuBridge(botConfig())
    await bridge.start()
    bridge.stop()
    const delivered = await outbound.sendBridgeText('feishu', 'oc-chat', '停止后回复', {
      connectionId: 'feishu-bot-test',
    })
    expect(delivered).toBe(false)
  })

  test('源码契约：headless run 使用 run-scoped origin，注册/注销按 bot ID', () => {
    const source = readBridgeSource()
    expect(source).toContain('runWithBridgeOrigin({')
    expect(source).toContain("platform: 'feishu'")
    expect(source).toContain('connectionId: this.botConfig.id')
    expect(source).toContain("registerBridgeOutbound('feishu'")
    expect(source).toContain("unregisterBridgeOutbound('feishu', this.botConfig.id)")
    expect(source).toContain('sendOutboundTextStrict')
  })
})
