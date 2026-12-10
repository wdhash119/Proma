/**
 * Bridge Manager 生命周期行为基线。
 *
 * 在把三个 manager（飞书/钉钉/Slack）的共有循环抽成公共骨架（bridge-manager-base.ts）之前，
 * 先把当前行为钉在这里：
 * - startAll 单个 Bot 启动失败时其余照启，失败 Bot 聚合为 error，汇总分子按 map 计数（2/2）；
 * - stopAll 在未启动 / 重复调用下幂等，单实例停止失败不中断（Slack 为异步并发版）；
 * - restartBot 的成功与失败两条路径（钉钉复用实例、飞书丢弃重建、Slack 先删后停重建）；
 * - getStates 每次返回新副本，未启动 Bot 的 fallback 字段集逐字锁定；
 * - removeBindingsForDeletedWorkspace 的活跃 Bridge + 持久化文件计数聚合；
 * - 日志前缀（`[钉钉 BridgeManager]` 等）与汇总文案不变。
 *
 * ## 为什么不再 mock 模块
 *
 * 旧版用 `mock.module('./dingtalk-bridge' | …)` 注册「继承真实类 + 假行为开关」的混合类。
 * bun 的 mock.module 是进程级注册表：注册后对同进程**之后**加载的所有模块生效，且
 * `mock.restore()` 不撤销（语义见 test-support/env-mocks.ts 头部）。于是这三个本地模块成了
 * 单文件泄漏源——任何之后加载真身 Bridge 的测试文件都可能拿到假实现，表现为「单跑绿、
 * 换序全量红」。
 *
 * 现在三个 manager 类已导出，构造函数接受可选的 Bridge 工厂，本文件因此改为：
 * - `new` 真 manager + 注入假 Bridge 子类（只覆盖 `createBridge`），零 mock.module；
 * - 假 Bridge 仍**继承真实类**，构造语义与真身一致，只覆盖 start / stop / getStatus /
 *   updateConfig / 绑定相关方法，其余方法保持真身；
 * - spec 的其他部分（启动条件、错误文案、状态 fallback、日志前缀、汇总开关）全部用生产
 *   默认值，因此平台刻意差异——飞书丢弃重建且先停后校验、钉钉/Slack 复用实例 +
 *   updateConfig 先校验、Slack 双 token 校验与异步并发 stopAll 且不打启动汇总、
 *   getStates fallback 字段集——仍由真身 spec 锁定，测试无法抹平。
 *
 * Bot 配置走真实 config 模块 + 临时 HOME，不 mock；electron / node:os 由
 * ./test-support/env-mocks、agent-service 由 ./test-support/agent-service-mocks 单点注册。
 */

import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import { electronMockState, reclaimEnvMocks, resetEnvMocks } from './test-support/env-mocks'
import { reclaimAgentServiceMocks, resetAgentServiceMocks } from './test-support/agent-service-mocks'
import type {
  DingTalkBotConfig,
  DingTalkBridgeState,
  FeishuBotConfig,
  FeishuBridgeState,
  FeishuChatBinding,
  SlackBotConfig,
  SlackBridgeState,
} from '@proma/shared'
import type { DingTalkBridge } from './dingtalk-bridge'
import type { SlackBridge } from './slack-bridge'
import type { FeishuBridge } from './feishu-bridge'

const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV

let home = mkdtempSync(join(os.tmpdir(), 'proma-bridge-manager-baseline-'))

// electron / node:os 的 mock 统一由 ./test-support/env-mocks 注册（见该文件头部说明）。
// homedir() 跟随 process.env，因此必须在下面动态 import 业务模块之前先把数据根指向临时目录，
// 否则 import 期间的配置路径会落到真实用户目录。
process.env.HOME = home
process.env.USERPROFILE = home
process.env.PROMA_DEV = '1'
reclaimEnvMocks()

// agent-service 由单点 helper 注册（假 Bridge 不触达 Agent 链路，但真实 Bridge 模块会 import 它）。
reclaimAgentServiceMocks()

// ===== 业务模块：必须在 mock 抢槽之后动态加载（静态 import 会被提升到上方语句之前） =====

const dingtalkBridgeModule = await import('./dingtalk-bridge')
const slackBridgeModule = await import('./slack-bridge')
const feishuBridgeModule = await import('./feishu-bridge')
const { DingTalkBridgeManager, dingtalkBridgeManager } = await import('./dingtalk-bridge-manager')
const { SlackBridgeManager, slackBridgeManager } = await import('./slack-bridge-manager')
const { FeishuBridgeManager, feishuBridgeManager } = await import('./feishu-bridge-manager')
const configPaths = await import('./config-paths')
const dingtalkConfig = await import('./dingtalk-config')
const slackConfig = await import('./slack-config')
const feishuConfig = await import('./feishu-config')

// ===== 假 Bridge：继承真实类，只替换生命周期方法 =====

/** 启动失败开关的键是各平台的业务标识：钉钉 clientId / Slack Bot 名称 / 飞书 appId。 */
interface FakeBridgeControls {
  failStartFor: Set<string>
}

/** start 失败时抛出的固定文案与状态，基线断言按 contains 匹配。 */
const FAKE_START_ERROR = 'fake-start-failed'

class FakeDingTalkBridge extends dingtalkBridgeModule.DingTalkBridge {
  /** 当前假状态：驱动 getStates 的取值，验证副本与 fallback 语义。 */
  fakeStatus: DingTalkBridgeState = { status: 'disconnected' }
  startCalls = 0
  stopCalls = 0
  /** 用例在 startBot 之后打开，验证 stopAll 的逐实例容错。 */
  failStop = false
  /** removeBindingsForDeletedWorkspace 的返回值，用来验证计数聚合。 */
  removedBindings = 0
  updateConfigCalls: DingTalkBotConfig[] = []
  private config: DingTalkBotConfig
  private readonly controls: FakeBridgeControls

  constructor(config: DingTalkBotConfig, controls: FakeBridgeControls) {
    super(config)
    this.config = config
    this.controls = controls
  }

  override async start(): Promise<void> {
    this.startCalls += 1
    if (this.controls.failStartFor.has(this.config.clientId)) {
      this.fakeStatus = { status: 'error', errorMessage: FAKE_START_ERROR }
      throw new Error(FAKE_START_ERROR)
    }
    this.fakeStatus = { status: 'connected', connectedAt: 1 }
  }

  override stop(): void {
    this.stopCalls += 1
    if (this.failStop) throw new Error('fake-stop-failed')
    this.fakeStatus = { status: 'disconnected' }
  }

  override getStatus(): DingTalkBridgeState {
    return this.fakeStatus
  }

  override updateConfig(config: DingTalkBotConfig): void {
    this.updateConfigCalls.push(config)
    this.config = config
  }

  override removeBindingsForDeletedWorkspace(_workspaceId: string, _sessionIds: Iterable<string>): number {
    return this.removedBindings
  }
}

class FakeSlackBridge extends slackBridgeModule.SlackBridge {
  fakeStatus: SlackBridgeState = { status: 'disconnected', activeBindings: 0, queuedRuns: 0 }
  startCalls = 0
  stopCalls = 0
  updateConfigCalls: SlackBotConfig[] = []
  private config: SlackBotConfig
  private readonly controls: FakeBridgeControls

  constructor(config: SlackBotConfig, controls: FakeBridgeControls) {
    super(config)
    this.config = config
    this.controls = controls
  }

  override async start(): Promise<void> {
    this.startCalls += 1
    // Slack 的 botToken 存储时已加密，失败开关按 Bot 名称匹配。
    if (this.controls.failStartFor.has(this.config.name)) {
      this.fakeStatus = { status: 'error', errorMessage: FAKE_START_ERROR, activeBindings: 0, queuedRuns: 0 }
      throw new Error(FAKE_START_ERROR)
    }
    this.fakeStatus = { status: 'connected', connectedAt: 1, activeBindings: 0, queuedRuns: 0 }
  }

  override async stop(): Promise<void> {
    this.stopCalls += 1
    this.fakeStatus = { status: 'disconnected', activeBindings: 0, queuedRuns: 0 }
  }

  override getStatus(): SlackBridgeState {
    return this.fakeStatus
  }

  override updateConfig(config: SlackBotConfig): void {
    this.updateConfigCalls.push(config)
    this.config = config
  }
}

class FakeFeishuBridge extends feishuBridgeModule.FeishuBridge {
  fakeStatus: FeishuBridgeState = { status: 'disconnected', activeBindings: 0 }
  fakeBindings: FeishuChatBinding[] = []
  startCalls = 0
  stopCalls = 0
  failStop = false
  private config: FeishuBotConfig
  private readonly controls: FakeBridgeControls

  constructor(config: FeishuBotConfig, controls: FakeBridgeControls) {
    super(config)
    this.config = config
    this.controls = controls
  }

  override async start(): Promise<void> {
    this.startCalls += 1
    if (this.controls.failStartFor.has(this.config.appId)) {
      this.fakeStatus = { status: 'error', activeBindings: 0, errorMessage: FAKE_START_ERROR }
      throw new Error(FAKE_START_ERROR)
    }
    this.fakeStatus = { status: 'connected', activeBindings: this.fakeBindings.length }
  }

  override stop(): void {
    this.stopCalls += 1
    if (this.failStop) throw new Error('fake-stop-failed')
    this.fakeStatus = { status: 'disconnected', activeBindings: this.fakeBindings.length }
  }

  override getStatus(): FeishuBridgeState {
    return this.fakeStatus
  }

  override listBindings(): FeishuChatBinding[] {
    return [...this.fakeBindings]
  }

  override removeBinding(chatId: string): boolean {
    const next = this.fakeBindings.filter((binding) => binding.chatId !== chatId)
    const removed = next.length !== this.fakeBindings.length
    this.fakeBindings = next
    this.fakeStatus = { ...this.fakeStatus, activeBindings: next.length }
    return removed
  }
}

/** getBridge 的静态类型是真实类；实例来自注入工厂，是上面三个子类。 */
function asFakeDingTalk(bridge: DingTalkBridge | undefined): FakeDingTalkBridge {
  if (!bridge) throw new Error('expected a live dingtalk bridge')
  return bridge as FakeDingTalkBridge
}

function asFakeSlack(bridge: SlackBridge | undefined): FakeSlackBridge {
  if (!bridge) throw new Error('expected a live slack bridge')
  return bridge as FakeSlackBridge
}

function asFakeFeishu(bridge: FeishuBridge | undefined): FakeFeishuBridge {
  if (!bridge) throw new Error('expected a live feishu bridge')
  return bridge as FakeFeishuBridge
}

// ===== Manager harness：每例新建实例，避免跨用例共享状态 =====

function createDingTalkHarness() {
  const controls: FakeBridgeControls = { failStartFor: new Set<string>() }
  const instances: FakeDingTalkBridge[] = []
  const manager = new DingTalkBridgeManager({
    createBridge: (bot) => {
      const bridge = new FakeDingTalkBridge(bot, controls)
      instances.push(bridge)
      return bridge
    },
  })
  return { manager, controls, instances }
}

function createSlackHarness() {
  const controls: FakeBridgeControls = { failStartFor: new Set<string>() }
  const instances: FakeSlackBridge[] = []
  const manager = new SlackBridgeManager({
    createBridge: (bot) => {
      const bridge = new FakeSlackBridge(bot, controls)
      instances.push(bridge)
      return bridge
    },
  })
  return { manager, controls, instances }
}

function createFeishuHarness() {
  const controls: FakeBridgeControls = { failStartFor: new Set<string>() }
  const instances: FakeFeishuBridge[] = []
  const manager = new FeishuBridgeManager({
    createBridge: (bot) => {
      const bridge = new FakeFeishuBridge(bot, controls)
      instances.push(bridge)
      return bridge
    },
  })
  return { manager, controls, instances }
}

// ===== 控制台捕获：日志前缀是用户排障入口，必须原样保留 =====

const logLines: string[] = []
const errorLines: string[] = []
const warnLines: string[] = []
const originalConsole = { log: console.log, error: console.error, warn: console.warn }

function stringifyLogArg(value: unknown): string {
  if (typeof value === 'string') return value
  if (value instanceof Error) return `${value.name}: ${value.message}`
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

function installConsoleCapture(): void {
  console.log = (...args: unknown[]) => { logLines.push(args.map(stringifyLogArg).join(' ')) }
  console.error = (...args: unknown[]) => { errorLines.push(args.map(stringifyLogArg).join(' ')) }
  console.warn = (...args: unknown[]) => { warnLines.push(args.map(stringifyLogArg).join(' ')) }
}

function restoreConsole(): void {
  console.log = originalConsole.log
  console.error = originalConsole.error
  console.warn = originalConsole.warn
}

// ===== Bot 配置夹具（真实 config 模块 + 临时 HOME） =====

function saveDingTalkBot(input: { id?: string; name?: string; enabled?: boolean; clientId: string; clientSecret?: string }): DingTalkBotConfig {
  return dingtalkConfig.saveDingTalkBotConfig({
    id: input.id,
    name: input.name ?? '钉钉Bot',
    enabled: input.enabled ?? true,
    clientId: input.clientId,
    clientSecret: input.clientSecret ?? 'secret',
  })
}

function saveSlackBot(input: { id?: string; name: string; enabled?: boolean; botToken?: string; appToken?: string }): SlackBotConfig {
  return slackConfig.saveSlackBotConfig({
    id: input.id,
    name: input.name,
    enabled: input.enabled ?? true,
    botToken: input.botToken ?? 'xoxb-token',
    appToken: input.appToken ?? 'xapp-token',
  })
}

function saveFeishuBot(input: { id?: string; name?: string; enabled?: boolean; appId: string; appSecret?: string }): FeishuBotConfig {
  return feishuConfig.saveFeishuBotConfig({
    id: input.id,
    name: input.name ?? '飞书Bot',
    enabled: input.enabled ?? true,
    appId: input.appId,
    appSecret: input.appSecret ?? 'app-secret',
  })
}

function feishuBinding(input: { chatId: string; botId: string; sessionId: string; workspaceId: string }): FeishuChatBinding {
  return {
    chatId: input.chatId,
    botId: input.botId,
    userId: 'ou-user',
    sessionId: input.sessionId,
    workspaceId: input.workspaceId,
    channelId: 'feishu',
    createdAt: 1,
  }
}

beforeEach(() => {
  // 上一例的数据根（含空目录）先清掉，再换新的：config 模块每次都按 homedir 现算路径。
  rmSync(home, { recursive: true, force: true })
  home = mkdtempSync(join(os.tmpdir(), 'proma-bridge-manager-baseline-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.PROMA_DEV = '1'
  // Slack 的 SecretCipher 没有明文回退，必须报告加密可用（helper 默认即为 true，
  // 这里显式声明本文件依赖该行为）。
  electronMockState.safeStorage.available = true
  configPaths.resetConfigDirCacheForTests()

  installConsoleCapture()
  logLines.length = 0
  errorLines.length = 0
  warnLines.length = 0
})

afterEach(() => {
  restoreConsole()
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

// =====================================================================
// 模块导出契约
// =====================================================================

describe('manager 模块导出', () => {
  test('Given 三个 manager 模块 When 加载 Then 单例是导出类的实例且互不相同', async () => {
    expect(dingtalkBridgeManager).toBeInstanceOf(DingTalkBridgeManager)
    expect(slackBridgeManager).toBeInstanceOf(SlackBridgeManager)
    expect(feishuBridgeManager).toBeInstanceOf(FeishuBridgeManager)
    // 单例仍在模块加载期构造（生产调用点零改动），不是这里注入的测试实例。
    expect(new Set([dingtalkBridgeManager, slackBridgeManager, feishuBridgeManager]).size).toBe(3)
  })
})

// =====================================================================
// 钉钉 BridgeManager
// =====================================================================

describe('钉钉 BridgeManager 生命周期基线', () => {
  test('Given 两个 Bot When startAll 且其一启动失败 Then 其余照启且失败 Bot 状态为 error', async () => {
    const { manager, controls } = createDingTalkHarness()
    const ok = saveDingTalkBot({ name: '甲', clientId: 'ding-ok' })
    const bad = saveDingTalkBot({ name: '乙', clientId: 'ding-bad' })
    controls.failStartFor.add('ding-bad')

    await manager.startAll()

    const states = manager.getStates()
    expect(states.bots[ok.id]!.status).toBe('connected')
    expect(states.bots[bad.id]!.status).toBe('error')
    expect(states.bots[bad.id]!.errorMessage).toContain('fake-start-failed')
    expect(states.bots[bad.id]!.botName).toBe('乙')

    expect(errorLines.some((line) => line.includes('[钉钉 BridgeManager]') && line.includes('启动失败') && line.includes('乙'))).toBe(true)
    // 现状锁定：失败实例在 start 前已入 map，汇总按 map 计数（2/2）。
    expect(logLines.some((line) => line.includes('[钉钉 BridgeManager]') && line.includes('已启动 2/2 个 Bot'))).toBe(true)
  })

  test('Given 未启用或缺 secret 的 Bot When startAll Then 只启动凭据齐全的 Bot', async () => {
    const { manager, instances } = createDingTalkHarness()
    const ok = saveDingTalkBot({ name: '甲', clientId: 'ding-ok' })
    saveDingTalkBot({ name: '停用', clientId: 'ding-off', enabled: false })
    saveDingTalkBot({ name: '缺密', clientId: 'ding-nosecret', clientSecret: '' })

    await manager.startAll()

    expect(instances).toHaveLength(1)
    expect(manager.getBridge(ok.id)).toBe(instances[0]!)
    const states = manager.getStates()
    expect(states.bots[ok.id]!.status).toBe('connected')
    expect(logLines.some((line) => line.includes('已启动 1/1 个 Bot'))).toBe(true)
  })

  test('Given 未启动或已停止 When stopAll 重复调用 Then 幂等且单个停止失败不中断', async () => {
    const { manager } = createDingTalkHarness()
    manager.stopAll()
    manager.stopAll()

    const bot = saveDingTalkBot({ clientId: 'ding-stop' })
    await manager.startBot(bot.id)
    asFakeDingTalk(manager.getBridge(bot.id)).failStop = true

    manager.stopAll()
    expect(manager.getBridge(bot.id)).toBeUndefined()
    expect(errorLines.some((line) => line.includes('[钉钉 BridgeManager]') && line.includes(`${bot.id} 停止失败`))).toBe(true)

    // 重复停止不抛错，且映射保持为空。
    manager.stopAll()
    expect(manager.getBridge(bot.id)).toBeUndefined()
    expect(logLines.some((line) => line.includes('[钉钉 BridgeManager]') && line.includes('所有 Bot 已停止'))).toBe(true)
  })

  test('Given 已启动的 Bot When restartBot Then 复用同一实例并更新配置', async () => {
    const { manager } = createDingTalkHarness()
    const bot = saveDingTalkBot({ clientId: 'ding-reuse' })
    await manager.startBot(bot.id)
    const first = asFakeDingTalk(manager.getBridge(bot.id))

    await manager.restartBot(bot.id)

    const second = asFakeDingTalk(manager.getBridge(bot.id))
    expect(second).toBe(first)
    expect(first.startCalls).toBe(2)
    expect(first.stopCalls).toBe(1)
    expect(first.updateConfigCalls).toHaveLength(1)
  })

  test('Given 不存在或未启用的 Bot When restartBot Then 按当前文案 reject', async () => {
    const { manager } = createDingTalkHarness()
    await expect(manager.restartBot('ding-missing')).rejects.toThrow('Bot ding-missing 不存在')
    const off = saveDingTalkBot({ name: '停用', clientId: 'ding-off', enabled: false })
    await expect(manager.restartBot(off.id)).rejects.toThrow(`Bot "停用" 未启用`)
  })

  test('Given 多次 getStates When 修改返回值 Then 互不影响且未启动 Bot 为纯 disconnected', () => {
    const { manager } = createDingTalkHarness()
    const off = saveDingTalkBot({ name: '停用', clientId: 'ding-off', enabled: false })

    const first = manager.getStates()
    const second = manager.getStates()
    expect(first).not.toBe(second)
    // 现状锁定：钉钉未启动 fallback 只有 status 字段（没有 activeBindings）。
    expect(first.bots[off.id]).toStrictEqual({ status: 'disconnected', botId: off.id, botName: '停用' })

    first.bots[off.id]!.botName = '被改动'
    expect(manager.getStates().bots[off.id]!.botName).toBe('停用')
  })

  test('Given 活跃与未启动 Bot When removeBindingsForDeletedWorkspace Then 计数聚合并重写文件', async () => {
    const { manager } = createDingTalkHarness()
    const active = saveDingTalkBot({ clientId: 'ding-active' })
    const inactive = saveDingTalkBot({ clientId: 'ding-inactive' })
    await manager.startBot(active.id)
    asFakeDingTalk(manager.getBridge(active.id)).removedBindings = 2

    const bindingsPath = configPaths.getDingTalkBotBindingsPath(inactive.id)
    writeFileSync(bindingsPath, JSON.stringify([
      { chatId: 'c-gone', sessionId: 's-gone', workspaceId: 'ws-other', channelId: 'dingtalk' },
      { chatId: 'c-keep', sessionId: 's-keep', workspaceId: 'ws-keep', channelId: 'dingtalk' },
    ]), 'utf-8')

    const removed = manager.removeBindingsForDeletedWorkspace('ws-x', ['s-gone'])

    expect(removed).toBe(3)
    expect(JSON.parse(readFileSync(bindingsPath, 'utf-8'))).toEqual([
      { chatId: 'c-keep', sessionId: 's-keep', workspaceId: 'ws-keep', channelId: 'dingtalk' },
    ])
  })
})

// =====================================================================
// Slack BridgeManager
// =====================================================================

describe('Slack BridgeManager 生命周期基线', () => {
  test('Given 两个 Bot When startAll 且其一启动失败 Then 其余照启且失败 Bot 状态为 error', async () => {
    const { manager, controls } = createSlackHarness()
    const ok = saveSlackBot({ name: 'OkBot' })
    const bad = saveSlackBot({ name: 'BadBot', botToken: 'xoxb-bad' })
    controls.failStartFor.add('BadBot')

    await manager.startAll()

    const states = manager.getStates()
    expect(states.bots[ok.id]!.status).toBe('connected')
    expect(states.bots[bad.id]!.status).toBe('error')
    expect(states.bots[bad.id]!.errorMessage).toContain('fake-start-failed')
    expect(errorLines.some((line) => line.includes('[Slack BridgeManager]') && line.includes('启动失败') && line.includes('BadBot'))).toBe(true)
    // 现状锁定：Slack 的 startAll 历史上不打「已启动 x/y」汇总。
    expect(logLines.some((line) => line.includes('已启动'))).toBe(false)
    expect(manager.hasRecoverableError()).toBe(true)
  })

  test('Given 已启动 Bot When stopAll 重复调用 Then 全部停止且幂等', async () => {
    const { manager, instances } = createSlackHarness()
    const botA = saveSlackBot({ name: 'BotA' })
    const botB = saveSlackBot({ name: 'BotB', botToken: 'xoxb-b' })
    await manager.startAll()

    await manager.stopAll()
    expect(manager.getBridge(botA.id)).toBeUndefined()
    expect(manager.getBridge(botB.id)).toBeUndefined()
    expect(instances.every((bridge) => bridge.stopCalls === 1)).toBe(true)

    await manager.stopAll()
    await manager.stopAll()
    expect(instances.every((bridge) => bridge.stopCalls === 1)).toBe(true)
    expect(manager.hasRecoverableError()).toBe(false)
  })

  test('Given 已启动的 Bot When restartBot Then 创建新实例（先停旧再建新的现状语义）', async () => {
    const { manager } = createSlackHarness()
    const bot = saveSlackBot({ name: 'RestartBot' })
    await manager.startBot(bot.id)
    const first = asFakeSlack(manager.getBridge(bot.id))

    await manager.restartBot(bot.id)

    const second = asFakeSlack(manager.getBridge(bot.id))
    expect(second).not.toBe(first)
    expect(first.stopCalls).toBe(1)
    expect(second.startCalls).toBe(1)
    expect(second.updateConfigCalls).toHaveLength(0)
    expect(manager.getStates().bots[bot.id]!.status).toBe('connected')
  })

  test('Given 不存在、未启用或缺 Token 的 Bot When startBot/restartBot Then 按当前文案 reject', async () => {
    const { manager } = createSlackHarness()
    await expect(manager.startBot('slack-missing')).rejects.toThrow('Slack Bot slack-missing 不存在')

    const off = saveSlackBot({ name: 'OffBot', enabled: false })
    await expect(manager.restartBot(off.id)).rejects.toThrow('Slack Bot "OffBot" 未启用')

    const noToken = saveSlackBot({ name: 'NoTokenBot', botToken: '', appToken: '' })
    await expect(manager.restartBot(noToken.id)).rejects.toThrow('请先保存 Slack Bot Token 和 App Token')
    // 现状锁定：restartBot 先 stopBot（已移出 map），startBot 失败后实例不再保留。
    expect(manager.getBridge(noToken.id)).toBeUndefined()
  })

  test('Given 多次 getStates When 修改返回值 Then 互不影响且未启动 Bot fallback 字段锁定', () => {
    const { manager } = createSlackHarness()
    const off = saveSlackBot({ name: 'OffBot', enabled: false })

    const first = manager.getStates()
    expect(first).not.toBe(manager.getStates())
    expect(first.bots[off.id]).toStrictEqual({
      status: 'disconnected',
      activeBindings: 0,
      queuedRuns: 0,
      botId: off.id,
      botName: 'OffBot',
    })

    first.bots[off.id]!.botName = '被改动'
    expect(manager.getStates().bots[off.id]!.botName).toBe('OffBot')
  })

  test('Given 已启动 Bot When updateConfig Then 只更新对应实例', async () => {
    const { manager } = createSlackHarness()
    const bot = saveSlackBot({ name: 'UpdBot' })
    await manager.startBot(bot.id)
    const bridge = asFakeSlack(manager.getBridge(bot.id))

    manager.updateConfig({ ...bot, name: 'UpdBot2' })

    expect(bridge.updateConfigCalls).toHaveLength(1)
    expect(bridge.updateConfigCalls[0]!.name).toBe('UpdBot2')
    expect(manager.getStates().bots[bot.id]!.botName).toBe('UpdBot')
  })
})

// =====================================================================
// 飞书 BridgeManager
// =====================================================================

describe('飞书 BridgeManager 生命周期基线', () => {
  test('Given 两个 Bot When startAll 且其一启动失败 Then 其余照启且失败 Bot 状态为 error', async () => {
    const { manager, controls } = createFeishuHarness()
    const ok = saveFeishuBot({ name: '甲', appId: 'cli-ok' })
    const bad = saveFeishuBot({ name: '乙', appId: 'cli-bad' })
    controls.failStartFor.add('cli-bad')

    await manager.startAll()

    const states = manager.getStates()
    expect(states.bots[ok.id]!.status).toBe('connected')
    expect(states.bots[bad.id]!.status).toBe('error')
    expect(states.bots[bad.id]!.errorMessage).toContain('fake-start-failed')

    expect(errorLines.some((line) => line.includes('[飞书 BridgeManager]') && line.includes('启动失败') && line.includes('乙'))).toBe(true)
    // 现状锁定：失败实例在 start 前已入 map，汇总按 map 计数（2/2）。
    expect(logLines.some((line) => line.includes('[飞书 BridgeManager]') && line.includes('已启动 2/2 个 Bot'))).toBe(true)
  })

  test('Given 未启用或缺 appSecret 的 Bot When startAll Then 只启动凭据齐全的 Bot', async () => {
    const { manager, instances } = createFeishuHarness()
    const ok = saveFeishuBot({ name: '甲', appId: 'cli-ok' })
    saveFeishuBot({ name: '停用', appId: 'cli-off', enabled: false })
    saveFeishuBot({ name: '缺密', appId: 'cli-nosecret', appSecret: '' })

    await manager.startAll()

    expect(instances).toHaveLength(1)
    expect(manager.getBridge(ok.id)).toBe(instances[0]!)
  })

  test('Given 未启动或已停止 When stopAll 重复调用 Then 幂等且单个停止失败不中断', async () => {
    const { manager } = createFeishuHarness()
    manager.stopAll()
    manager.stopAll()

    const bot = saveFeishuBot({ appId: 'cli-stop' })
    await manager.startBot(bot.id)
    asFakeFeishu(manager.getBridge(bot.id)).failStop = true

    manager.stopAll()
    expect(manager.getBridge(bot.id)).toBeUndefined()
    expect(errorLines.some((line) => line.includes('[飞书 BridgeManager]') && line.includes(`${bot.id} 停止失败`))).toBe(true)

    manager.stopAll()
    expect(manager.getBridge(bot.id)).toBeUndefined()
    expect(logLines.some((line) => line.includes('[飞书 BridgeManager]') && line.includes('所有 Bot 已停止'))).toBe(true)
  })

  test('Given 已启动的 Bot When restartBot Then 丢弃旧实例并创建新实例', async () => {
    const { manager } = createFeishuHarness()
    const bot = saveFeishuBot({ appId: 'cli-restart' })
    await manager.startBot(bot.id)
    const first = asFakeFeishu(manager.getBridge(bot.id))

    await manager.restartBot(bot.id)

    const second = asFakeFeishu(manager.getBridge(bot.id))
    expect(second).not.toBe(first)
    expect(first.stopCalls).toBe(1)
    expect(second.startCalls).toBe(1)
    expect(manager.getStates().bots[bot.id]!.status).toBe('connected')
  })

  test('Given 已启动后配置变更 When restartBot 失败 Then 旧实例已被移除', async () => {
    const { manager } = createFeishuHarness()
    const bot = saveFeishuBot({ name: '甲', appId: 'cli-flap' })
    await manager.startBot(bot.id)
    expect(manager.getBridge(bot.id)).toBeDefined()

    // 停用后再重启：stopBot 先执行，startBot 因未启用抛错。
    saveFeishuBot({ id: bot.id, name: '甲', enabled: false, appId: 'cli-flap', appSecret: 'app-secret' })
    await expect(manager.restartBot(bot.id)).rejects.toThrow('Bot "甲" 未启用')
    expect(manager.getBridge(bot.id)).toBeUndefined()

    await expect(manager.restartBot('feishu-missing')).rejects.toThrow('Bot feishu-missing 不存在')
  })

  test('Given 多次 getStates When 修改返回值 Then 互不影响且未启动 Bot fallback 字段锁定', () => {
    const { manager } = createFeishuHarness()
    const off = saveFeishuBot({ name: '停用', appId: 'cli-off', enabled: false })

    const first = manager.getStates()
    expect(first).not.toBe(manager.getStates())
    expect(first.bots[off.id]).toStrictEqual({
      status: 'disconnected',
      activeBindings: 0,
      botId: off.id,
      botName: '停用',
    })

    first.bots[off.id]!.botName = '被改动'
    expect(manager.getStates().bots[off.id]!.botName).toBe('停用')
  })

  test('Given 活跃与未启动 Bot When removeBindingsForDeletedWorkspace Then 计数聚合并重写文件', async () => {
    const { manager } = createFeishuHarness()
    const active = saveFeishuBot({ appId: 'cli-active' })
    const inactive = saveFeishuBot({ appId: 'cli-inactive' })
    await manager.startBot(active.id)
    const bridge = asFakeFeishu(manager.getBridge(active.id))
    bridge.fakeBindings = [
      feishuBinding({ chatId: 'oc-gone', botId: active.id, sessionId: 's-gone', workspaceId: 'ws-other' }),
      feishuBinding({ chatId: 'oc-keep', botId: active.id, sessionId: 's-keep', workspaceId: 'ws-keep' }),
    ]

    const bindingsPath = configPaths.getFeishuBotBindingsPath(inactive.id)
    writeFileSync(bindingsPath, JSON.stringify([
      feishuBinding({ chatId: 'oc-file-gone', botId: inactive.id, sessionId: 's-gone', workspaceId: 'ws-x' }),
      feishuBinding({ chatId: 'oc-file-keep', botId: inactive.id, sessionId: 's-keep', workspaceId: 'ws-keep' }),
    ]), 'utf-8')

    const removed = manager.removeBindingsForDeletedWorkspace('ws-x', ['s-gone'])

    // 活跃 Bridge 移除 1 条（oc-gone 命中 workspace 或 session），未启动 Bot 文件移除 1 条。
    expect(removed).toBe(2)
    expect(bridge.listBindings().map((binding) => binding.chatId)).toEqual(['oc-keep'])
    expect(JSON.parse(readFileSync(bindingsPath, 'utf-8'))).toEqual([
      feishuBinding({ chatId: 'oc-file-keep', botId: inactive.id, sessionId: 's-keep', workspaceId: 'ws-keep' }),
    ])
  })
})
