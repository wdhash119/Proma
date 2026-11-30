/**
 * Slack 出站注册与 strict 投递 BDD 测试。
 *
 * 验证：连接成功后才按 bot ID 注册；有 threadTs 时回到原线程；
 * postMessage 失败会抛给 outbox；stop 后精确 sender 被注销。
 */

import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import type { SlackBotConfig } from '@proma/shared'

const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV

let home = mkdtempSync(join(os.tmpdir(), 'proma-slack-outbound-'))

interface PostCall {
  channel: string
  text: string
  thread_ts?: string
}

let postCalls: PostCall[] = []
let postFailure: Error | null = null
let postOkFalse = false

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

mock.module('./slack-config', () => ({
  getDecryptedSlackBotToken: () => 'xoxb-test',
  getDecryptedSlackAppToken: () => 'xapp-test',
}))

const fakeClient = {
  auth: {
    test: async () => ({ team_id: 'T1', user_id: 'U-bot' }),
  },
  chat: {
    postMessage: async (args: PostCall) => {
      if (postFailure) throw postFailure
      postCalls.push({ channel: args.channel, text: args.text, ...(args.thread_ts ? { thread_ts: args.thread_ts } : {}) })
      if (postOkFalse) return { ok: false, error: 'channel_not_found' }
      return { ok: true }
    },
    update: async () => ({ ok: true }),
  },
  views: { open: async () => ({ ok: true }) },
}

mock.module('@slack/bolt', () => {
  class FakeApp {
    client = fakeClient
    constructor(_options: unknown) {}
    event(): void {}
    message(): void {}
    action(): void {}
    async start(): Promise<void> {}
    async stop(): Promise<void> {}
  }
  return { App: FakeApp }
})

type OutboundRegistry = typeof import('./bridge-outbound-registry')
type SlackModule = typeof import('./slack-bridge')
type ConfigPaths = typeof import('./config-paths')

let outbound: OutboundRegistry
let slackModule: SlackModule
let configPaths: ConfigPaths

beforeAll(async () => {
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.PROMA_DEV = '1'
  configPaths = await import('./config-paths')
  configPaths.resetConfigDirCacheForTests()
  slackModule = await import('./slack-bridge')
  outbound = await import('./bridge-outbound-registry')
})

beforeEach(() => {
  home = mkdtempSync(join(os.tmpdir(), 'proma-slack-outbound-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.PROMA_DEV = '1'
  configPaths.resetConfigDirCacheForTests()
  outbound.resetBridgeOutboundForTests()
  postCalls = []
  postFailure = null
  postOkFalse = false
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

function botConfig(): SlackBotConfig {
  return {
    id: 'slack-bot-test',
    name: '测试机器人',
    enabled: true,
    botToken: 'xoxb-test',
    appToken: 'xapp-test',
  } as SlackBotConfig
}

describe('Slack 管家中继出站', () => {
  test('Given 连接成功 When 携带 threadTs 回传 Then 按 bot ID 投递到原线程', async () => {
    const bridge = new slackModule.SlackBridge(botConfig())
    await bridge.start()
    try {
      const delivered = await outbound.sendBridgeText('slack', 'C1', '管家回复', {
        connectionId: 'slack-bot-test',
        threadTs: '1712345678.1234',
      })
      expect(delivered).toBe(true)
      expect(postCalls).toEqual([
        { channel: 'C1', text: '管家回复', thread_ts: '1712345678.1234' },
      ])
    } finally {
      await bridge.stop()
    }
  })

  test('Given 没有 threadTs When 回传 Then postMessage 不携带 thread_ts', async () => {
    const bridge = new slackModule.SlackBridge(botConfig())
    await bridge.start()
    try {
      await outbound.sendBridgeText('slack', 'C2', '无线程回复', { connectionId: 'slack-bot-test' })
      expect(postCalls).toEqual([{ channel: 'C2', text: '无线程回复' }])
    } finally {
      await bridge.stop()
    }
  })

  test('Given postMessage 失败 When 回传 Then 抛给 outbox 而不是吞错', async () => {
    const bridge = new slackModule.SlackBridge(botConfig())
    await bridge.start()
    try {
      postFailure = new Error('slack postMessage failed')
      await expect(
        outbound.sendBridgeText('slack', 'C3', '失败回复', { connectionId: 'slack-bot-test' }),
      ).rejects.toThrow('slack postMessage failed')
    } finally {
      await bridge.stop()
    }
  })

  test('Given 连接停止 When 回传 Then 精确 sender 已注销', async () => {
    const bridge = new slackModule.SlackBridge(botConfig())
    await bridge.start()
    await bridge.stop()

    const delivered = await outbound.sendBridgeText('slack', 'C4', '停止后回复', {
      connectionId: 'slack-bot-test',
    })
    expect(delivered).toBe(false)
  })

  test('Given postMessage 返回 ok=false When 回传 Then 抛给 outbox', async () => {
    const bridge = new slackModule.SlackBridge(botConfig())
    await bridge.start()
    try {
      postOkFalse = true
      await expect(
        outbound.sendBridgeText('slack', 'C5', '业务失败回复', { connectionId: 'slack-bot-test' }),
      ).rejects.toThrow('Slack 发送失败: channel_not_found')
    } finally {
      await bridge.stop()
    }
  })

  test('源码契约：headless run 包装 platform/chatId/connectionId/threadTs', () => {
    const source = readFileSync(join(import.meta.dir, 'slack-bridge.ts'), 'utf8')
    expect(source).toContain('runWithBridgeOrigin({')
    expect(source).toContain("platform: 'slack'")
    expect(source).toContain('chatId: incoming.channelId')
    expect(source).toContain('connectionId: this.botConfig.id')
    expect(source).toContain('threadTs: incoming.threadTs ?? incoming.ts')
    expect(source).toContain("registerBridgeOutbound('slack'")
    expect(source).toContain("unregisterBridgeOutbound('slack', this.botConfig.id)")
  })
})
