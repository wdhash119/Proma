/**
 * 飞书 Bridge 出站注册、strict 投递与凭证连接测试 BDD 测试。
 *
 * 用假 LarkChannel 验证：连接成功后按 bot ID 注册；群聊 contextToken 走 reply，
 * 私聊走 create；SDK 失败抛给 outbox；stop 后注销。另用源码契约锁住 headless
 * run 的 run-scoped origin 包装。
 *
 * 出站用例之外还有一组 `testConnection` 用例：它走的是 `new lark.Client(...)` +
 * `client.auth.tenantAccessToken.internal(...)`，与本文件的假 Channel 互不相干
 * （不注册中继、不读 Bot 配置），因此放在同一文件里共用一份完整的 SDK 形状。
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { dirname, join } from 'node:path'
import type { FeishuBotConfig } from '@proma/shared'
import { electronMockState, reclaimEnvMocks, resetEnvMocks } from './test-support/env-mocks'
import { reclaimAgentServiceMocks, resetAgentServiceMocks } from './test-support/agent-service-mocks'

const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV

let home = mkdtempSync(join(os.tmpdir(), 'proma-feishu-outbound-'))
// electron / node:os 的 mock 统一由 ./test-support/env-mocks 注册（见该文件头部说明）。
// homedir() 跟随 env，动态 import 之前先把数据根指向临时目录。
process.env.HOME = home
process.env.USERPROFILE = home
process.env.PROMA_DEV = '1'
reclaimEnvMocks()

// agent-service 只需要空实现（统一由 test-support/agent-service-mocks 注册）。
reclaimAgentServiceMocks()

const createCalls: Array<{ receive_id: string; content: string }> = []
const replyCalls: Array<{ message_id: string; content: string }> = []
let sendFailure: Error | null = null
let sendCode = 0

/** 本文件的 Bot id；`FeishuBridge.start()` 按 id 从 feishu-config 取 App Secret。 */
const BOT_ID = 'feishu-bot-test'

/**
 * 落一份真实的飞书 Bot 配置，**不** `mock.module('./feishu-config')`。
 *
 * mock.module 是进程级注册表（语义见 `test-support/env-mocks.ts` 头部）：这里 mock 的残缺
 * 形状只有 `getDecryptedBotAppSecret`，同进程里后加载 `feishu-config` 的文件
 * （`platform-bot-config.test.ts`、`bridge-manager-base.test.ts`）会拿到没有
 * `saveFeishuBotConfig` / `getFeishuBotById` 的模块，整文件失败——即
 * 「单跑绿、全量换序跑失败」。飞书的密文器允许明文回退（`plaintextFallback: true`），
 * 所以直接用明文 appSecret 落盘即可，同时顺便覆盖「按 Bot id 读回 App Secret」真实路径。
 */
function writeFeishuBotConfig(): void {
  const configPath = configPaths.getFeishuConfigPath()
  mkdirSync(dirname(configPath), { recursive: true })
  writeFileSync(configPath, JSON.stringify({
    version: 2,
    bots: [{
      id: BOT_ID,
      name: '测试飞书机器人',
      enabled: true,
      appId: 'cli_test',
      appSecret: 'test-secret',
      domain: 'feishu',
    }],
  }, null, 2), 'utf-8')
}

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

// ===== 假 Lark SDK：形状按「运行期真正被消费的成员」补全 =====
//
// `@larksuiteoapi/node-sdk` 真身会建 HTTP / WebSocket 连接并读全局配置，不能拉进测试进程；
// 所以继续用 mock.module，但形状必须覆盖仓内全部运行期消费点，否则「单文件 mock 泄漏给
// 后续文件」时会以 `ExportNotFound` / `x is not a constructor` 整文件挂掉
// （bun mock.module 语义见 `test-support/env-mocks.ts` 头部）。消费点枚举：
//   - `start()`：`createLarkChannel` + `Domain` + `LoggerLevel`；
//   - `testConnection()`：`new Client(...)` + `AppType.SelfBuild` + `client.auth.tenantAccessToken.internal`；
//   - `ipc.ts` 扫码注册：`registerApp`（本仓测试不加载 ipc，这里给显式抛错而不是留空键，
//     以后真有测试触达时能一眼看出是测试替身没实现，而不是 "is not a function"）。
// 枚举取值与真实 SDK 对齐（AppType.SelfBuild=0、Domain.Feishu=0 / Lark=1、LoggerLevel.warn=2），
// 这样断言比较的是语义而不是随手编的字符串。
const LARK_APP_TYPE = { SelfBuild: 0, ISV: 1 } as const
const LARK_DOMAIN = { Feishu: 0, Lark: 1 } as const

/** `testConnection` 的 tenant_access_token 响应行为；每例在 beforeEach 复位。 */
let tenantTokenCode = 0
let tenantTokenMsg: string | undefined
let tenantTokenFailure: Error | null = null
/** 每次 `new Client(...)` 的入参，用于断言 domain / appType 映射。 */
const larkClientOptions: Array<Record<string, unknown>> = []
/** tenant_access_token 请求体，用于断言 appId / appSecret 透传。 */
const tenantTokenRequests: Array<{ app_id: string; app_secret: string }> = []

/** 只实现被测代码用到的 auth 子路径；其余 API 一旦被触达就应显式失败。 */
class FakeLarkClient {
  readonly auth = {
    tenantAccessToken: {
      internal: async (args: { data: { app_id: string; app_secret: string } }) => {
        if (tenantTokenFailure) throw tenantTokenFailure
        tenantTokenRequests.push({ ...args.data })
        return { code: tenantTokenCode, msg: tenantTokenMsg }
      },
    },
  }

  constructor(options: Record<string, unknown>) {
    larkClientOptions.push(options)
  }
}

mock.module('@larksuiteoapi/node-sdk', () => ({
  createLarkChannel: () => fakeChannel,
  Client: FakeLarkClient,
  AppType: LARK_APP_TYPE,
  Domain: LARK_DOMAIN,
  LoggerLevel: { fatal: 0, error: 1, warn: 2, info: 3, debug: 4, trace: 5 },
  registerApp: async () => {
    throw new Error('测试替身未实现 registerApp：扫码注册需要真实飞书网络')
  },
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
  // 保持迁移前语义：本文件不依赖 safeStorage 加密（飞书密文器允许明文回退）。
  electronMockState.safeStorage.available = false
  writeFeishuBotConfig()
  outbound.resetBridgeOutboundForTests()
  createCalls.length = 0
  replyCalls.length = 0
  sendFailure = null
  sendCode = 0
  tenantTokenCode = 0
  tenantTokenMsg = undefined
  tenantTokenFailure = null
  larkClientOptions.length = 0
  tenantTokenRequests.length = 0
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

function botConfig(): FeishuBotConfig {
  return {
    id: BOT_ID,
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

/**
 * `FeishuBridge.testConnection` 走独立路径：临时 `new Client(...)` + 换 tenant_access_token，
 * 不注册中继、不读落盘 Bot 配置、不改连接状态，所以与上面的出站用例互不影响。
 */
describe('飞书凭证连接测试', () => {
  function bridge(): InstanceType<FeishuModule['FeishuBridge']> {
    return new feishuModule.FeishuBridge(botConfig())
  }

  test('Given 凭证有效 When 测试连接 Then 成功并返回截断的 App 标识', async () => {
    const result = await bridge().testConnection('cli_a1b2c3d4e5', 'secret-ok', 'feishu')

    expect(result).toEqual({ success: true, message: '连接成功', botName: 'App cli_a1b2...' })
    // 凭证透传给 tenant_access_token 换取接口；domain / appType 按飞书自建应用映射。
    expect(tenantTokenRequests).toEqual([{ app_id: 'cli_a1b2c3d4e5', app_secret: 'secret-ok' }])
    expect(larkClientOptions).toHaveLength(1)
    expect(larkClientOptions[0]).toMatchObject({
      appId: 'cli_a1b2c3d4e5',
      appSecret: 'secret-ok',
      domain: LARK_DOMAIN.Feishu,
      appType: LARK_APP_TYPE.SelfBuild,
    })
  })

  test('Given domain=lark When 测试连接 Then 客户端用 Lark 域名', async () => {
    await bridge().testConnection('cli_lark', 'secret-ok', 'lark')

    expect(larkClientOptions[0]?.domain).toBe(LARK_DOMAIN.Lark)
    expect(larkClientOptions[0]?.appType).toBe(LARK_APP_TYPE.SelfBuild)
  })

  test('Given 飞书返回非 0 code When 测试连接 Then 失败并带业务错误码', async () => {
    tenantTokenCode = 99991663
    tenantTokenMsg = 'app secret invalid'

    const result = await bridge().testConnection('cli_bad', 'secret-bad', 'feishu')

    expect(result.success).toBe(false)
    expect(result.message).toBe('飞书 API 错误: app secret invalid (code: 99991663)')
  })

  test('Given SDK 请求抛错 When 测试连接 Then 失败且错误文本已脱敏', async () => {
    tenantTokenFailure = new Error('request failed: app_secret=super-secret-value')

    const result = await bridge().testConnection('cli_bad', 'super-secret-value', 'feishu')

    expect(result.success).toBe(false)
    expect(result.message).toBe('连接失败: request failed: app_secret=[REDACTED]')
    expect(result.message).not.toContain('super-secret-value')
  })
})
