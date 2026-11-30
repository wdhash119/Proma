/**
 * 钉钉 Bridge 出站注册 BDD 测试。
 *
 * 复现的是审查发现的问题：Stream 连接建立后没有注册出站发送能力，管家中继
 * 无法把结果发回钉钉；发送失败只打日志，调用方与中继都看不到。
 *
 * 用假 Stream SDK 与假 fetch 验证注册与失败可见性，不连接真实钉钉。
 */

import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'

const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV

let home = mkdtempSync(join(os.tmpdir(), 'proma-dingtalk-outbound-'))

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
  // 本文件只验证出站通道；真实 agent-service 会拉起 Pi 适配器与 Electron 运行时。
  agentEventBus: { on: () => () => {} },
  runAgentHeadless: async () => {},
  stopAgent: () => {},
  isAgentSessionActive: () => false,
}))

// Stream 长连接用假 SDK 替代：只验证 start() 完成后的出站注册。
mock.module('dingtalk-stream-sdk-nodejs', () => {
  class FakeDWClient {
    connected = false
    registerCallbackListener(): FakeDWClient { return this }
    registerAllEventListener(): FakeDWClient { return this }
    async connect(): Promise<void> { this.connected = true }
    disconnect(): void { this.connected = false }
    send(): void {}
  }
  return {
    DWClient: FakeDWClient,
    TOPIC_ROBOT: '/v1.0/im/bot/messages/get',
    EventAck: { SUCCESS: 'SUCCESS', LATER: 'LATER' },
  }
})

type OutboundRegistry = typeof import('./bridge-outbound-registry')
type DingTalkModule = typeof import('./dingtalk-bridge')
type DingTalkConfig = typeof import('./dingtalk-config')
type ConfigPaths = typeof import('./config-paths')

let outbound: OutboundRegistry
let dingTalkModule: DingTalkModule
let dingTalkConfig: DingTalkConfig
let configPaths: ConfigPaths

interface FetchCall {
  url: string
  init?: RequestInit
}

let fetchCalls: FetchCall[] = []
/** webhook 回复的 HTTP 状态码，用非 2xx 复现发送失败。 */
let webhookStatus = 200
let webhookBody: unknown = { errcode: 0, errmsg: 'ok' }
let webhookJsonInvalid = false
const realFetch = globalThis.fetch

beforeAll(async () => {
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.PROMA_DEV = '1'
  configPaths = await import('./config-paths')
  configPaths.resetConfigDirCacheForTests()
  dingTalkConfig = await import('./dingtalk-config')
  dingTalkModule = await import('./dingtalk-bridge')
  outbound = await import('./bridge-outbound-registry')
})

beforeEach(() => {
  home = mkdtempSync(join(os.tmpdir(), 'proma-dingtalk-outbound-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.PROMA_DEV = '1'
  configPaths.resetConfigDirCacheForTests()
  fetchCalls = []
  webhookStatus = 200
  webhookBody = { errcode: 0, errmsg: 'ok' }
  webhookJsonInvalid = false
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    fetchCalls.push({ url, init })
    return {
      ok: webhookStatus >= 200 && webhookStatus < 300,
      status: webhookStatus,
      json: async () => {
        if (webhookJsonInvalid) throw new Error('invalid json')
        return webhookBody
      },
      text: async () => '',
    } as unknown as Response
  }) as typeof fetch
})

afterAll(() => {
  globalThis.fetch = realFetch
  rmSync(home, { recursive: true, force: true })
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = originalUserProfile
  if (originalPromaDev === undefined) delete process.env.PROMA_DEV
  else process.env.PROMA_DEV = originalPromaDev
  configPaths.resetConfigDirCacheForTests()
})

/** 保存一个 Bot 配置并启动 Bridge，返回停止函数。 */
async function startBridge(): Promise<{ stop: () => void }> {
  const saved = dingTalkConfig.saveDingTalkBotConfig({
    name: '测试机器人',
    enabled: true,
    clientId: 'ding-test-client',
    clientSecret: 'ding-test-secret',
  })
  const bridge = new dingTalkModule.DingTalkBridge(saved)
  await bridge.start()
  return { stop: () => bridge.stop() }
}

describe('钉钉出站通道：Stream 连接建立后', () => {
  test('start() 注册出站发送，中继回复通过 sessionWebhook 发出', async () => {
    const { stop } = await startBridge()

    try {
      const delivered = await outbound.sendBridgeText('dingtalk', 'chat-1', '管家回复', {
        sessionWebhook: 'https://oapi.dingtalk.test/robot/sendBySession?session=abc',
      })

      expect(delivered).toBe(true)
      const webhookCall = fetchCalls.find((call) => call.url.includes('oapi.dingtalk.test'))
      expect(webhookCall).toBeDefined()
      expect(JSON.parse(String(webhookCall?.init?.body))).toEqual({
        msgtype: 'text',
        text: { content: '管家回复' },
      })
    } finally {
      stop()
    }
  })

  test('没有可用 sessionWebhook 时抛给调用方，不会被当成已送达', async () => {
    const { stop } = await startBridge()

    try {
      await expect(
        outbound.sendBridgeText('dingtalk', 'chat-unknown', '管家回复'),
      ).rejects.toThrow(/sessionWebhook/)
    } finally {
      stop()
    }
  })

  test('webhook 返回非 2xx 时抛给调用方', async () => {
    const { stop } = await startBridge()

    try {
      webhookStatus = 500
      await expect(
        outbound.sendBridgeText('dingtalk', 'chat-2', '管家回复', {
          sessionWebhook: 'https://oapi.dingtalk.test/robot/sendBySession?session=def',
        }),
      ).rejects.toThrow(/HTTP 500/)
    } finally {
      stop()
    }
  })

  test('HTTP 200 但 errcode 非 0 时抛业务失败，不误报送达', async () => {
    const { stop } = await startBridge()

    try {
      webhookBody = { errcode: 310000, errmsg: 'keywords not in content' }
      await expect(
        outbound.sendBridgeText('dingtalk', 'chat-3', '管家回复', {
          sessionWebhook: 'https://oapi.dingtalk.test/robot/sendBySession?session=ghi',
        }),
      ).rejects.toThrow(/errcode=310000/)
    } finally {
      stop()
    }
  })

  test('HTTP 200 但响应无法解析 JSON 时抛错', async () => {
    const { stop } = await startBridge()

    try {
      webhookJsonInvalid = true
      await expect(
        outbound.sendBridgeText('dingtalk', 'chat-4', '管家回复', {
          sessionWebhook: 'https://oapi.dingtalk.test/robot/sendBySession?session=jkl',
        }),
      ).rejects.toThrow(/无法解析/)
    } finally {
      stop()
    }
  })
})
