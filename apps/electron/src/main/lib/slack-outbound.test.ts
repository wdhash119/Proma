/**
 * Slack 出站注册与 strict 投递 BDD 测试。
 *
 * 验证：连接成功后才按 bot ID 注册；有 threadTs 时回到原线程；
 * postMessage 失败会抛给 outbox；stop 后精确 sender 被注销。
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { dirname, join } from 'node:path'
import type { SlackBotConfig } from '@proma/shared'
import { electronMockState, encodeMockCipherText, reclaimEnvMocks, resetEnvMocks } from './test-support/env-mocks'
import { reclaimAgentServiceMocks, resetAgentServiceMocks } from './test-support/agent-service-mocks'

const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV

let home = mkdtempSync(join(os.tmpdir(), 'proma-slack-outbound-'))
// electron / node:os 的 mock 统一由 ./test-support/env-mocks 注册（见该文件头部说明）。
// homedir() 跟随 env，动态 import 之前先把数据根指向临时目录。
process.env.HOME = home
process.env.USERPROFILE = home
process.env.PROMA_DEV = '1'
reclaimEnvMocks()
// agent-service 只需要空实现（统一由 test-support/agent-service-mocks 注册）。
reclaimAgentServiceMocks()

interface PostCall {
  channel: string
  text: string
  thread_ts?: string
}

let postCalls: PostCall[] = []
let postFailure: Error | null = null
let postOkFalse = false

/** 本文件的 Bot id；`SlackBridge` 按 id 从 slack-config 读 token。 */
const BOT_ID = 'slack-bot-test'
/** Slack 密文前缀，与 `slack-config.ts` 的 `SAFE_STORAGE_PREFIX` 一致。 */
const SLACK_CIPHER_TAG = 'safeStorage:v1:'

/**
 * 落一份真实的 Slack Bot 配置，**不** `mock.module('./slack-config')`。
 *
 * mock.module 是进程级注册表（语义见 `test-support/env-mocks.ts` 头部）：这里 mock 的残缺
 * 形状只有两个 token 读取函数，同进程里后加载 `slack-config` 的文件（如
 * `platform-bot-config.test.ts`、`bridge-manager-base.test.ts`）会拿到没有
 * `saveSlackBotConfig` / `getSlackBotById` 的模块，整文件失败——即
 * 「单跑绿、全量换序跑失败」。用真实 config 文件隔离同样彻底，且能一并覆盖
 * 「按 Bot id 解密 token」这条真实路径。
 */
function writeSlackBotConfig(): void {
  const configPath = configPaths.getSlackConfigPath()
  mkdirSync(dirname(configPath), { recursive: true })
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    bots: [{
      id: BOT_ID,
      name: '测试机器人',
      enabled: true,
      // safeStorage 在 mock 里可逆（enc: 前缀 + base64），因此可以走真实的密文格式。
      botToken: `${SLACK_CIPHER_TAG}${encodeMockCipherText('xoxb-test')}`,
      appToken: `${SLACK_CIPHER_TAG}${encodeMockCipherText('xapp-test')}`,
    }],
  }, null, 2), 'utf-8')
}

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
  // 本文件走真实的 slack-config：token 用 mock safeStorage 的密文格式落盘，
  // 所以加密必须可用（不可用时 slack-config 会拒绝使用 token）。
  electronMockState.safeStorage.available = true
  writeSlackBotConfig()
  outbound.resetBridgeOutboundForTests()
  postCalls = []
  postFailure = null
  postOkFalse = false
})

afterEach(() => {
  // 复位共享行为，防止状态泄漏给同进程后续文件。
  resetEnvMocks()
  resetAgentServiceMocks()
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
    id: BOT_ID,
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
