/**
 * Bridge Manager 生命周期行为基线。
 *
 * 在把三个 manager（飞书/钉钉/Slack）的共有循环抽成公共骨架
 * （bridge-manager-base.ts）之前，先把当前行为钉在这里：
 * - startAll 单个 Bot 启动失败时其余照启，失败 Bot 聚合为 error；
 * - stopAll 在未启动 / 重复调用下幂等；
 * - restartBot 的成功与失败两条路径（含各平台不同的实例复用策略）；
 * - getStates 每次返回新副本，未启动 Bot 的 fallback 状态字段逐字锁定；
 * - removeBindingsForDeletedWorkspace 的活跃 Bridge + 持久化文件计数聚合；
 * - 日志前缀（`[钉钉 BridgeManager]` 等）与汇总文案不变。
 *
 * 假 Bridge 继承真实 Bridge 类（真实模块在统一 electron mock 抢槽之后、混合类 mock 注册之前
 * 用 TLA 捕获）。mock.module 注册的混合类会泄漏给同进程后续文件，所以假行为开关在这里
 * 收紧到「按例生效 + 构造时快照」：
 * - `fakeBridgeBehavior` 默认 false（委托真实实现），只在本文件的 beforeEach 打开、
 *   afterEach 关闭——不再依赖 afterAll 关闸，任何一例失败或提前终止都不会让后续文件
 *   拿到假行为；
 * - 每个实例在**构造时**快照开关（`this.fake`），实例生命周期内行为不再随全局开关翻转，
 *   本文件创建的实例即使留到后续用例也仍是它创建时的语义；
 * - afterAll 收尾停掉三个 manager 单例持有的实例，避免混合类实例残留在单例 Map 里。
 * Bot 配置走真实 config 模块 + 临时 HOME，不 mock；electron / node:os 由
 * `./test-support/env-mocks`、./agent-service 由 `./test-support/agent-service-mocks`
 * 单点注册，本文件不再自己 mock 这些模块。
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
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
// homedir() 现在跟随 process.env，因此必须在下面动态 import 业务模块之前先把数据根
// 指向临时目录，否则 import 期间的配置路径会落到真实用户目录。
process.env.HOME = home
process.env.USERPROFILE = home
process.env.PROMA_DEV = '1'
reclaimEnvMocks()

// agent-service 只需要空实现（统一由 test-support/agent-service-mocks 注册）：假 Bridge
// 替代了真实 Bridge 的 Agent 链路。
reclaimAgentServiceMocks()

// 这里不再 mock node:os：config-paths 走 helper 的 node:os mock，homedir() 跟随 env，
// 上方已在 import 前把 env 指向本文件的临时目录。

// ===== 真实 Bridge 模块捕获：必须在 electron/agent-service mock 之后、混合类注册之前 =====

const realDingTalkBridgeModule = await import('./dingtalk-bridge')
const realSlackBridgeModule = await import('./slack-bridge')
const realFeishuBridgeModule = await import('./feishu-bridge')

/**
 * 假行为开关：默认 false（混合类一律委托真实实现），只在本文件的 beforeEach 打开、
 * afterEach 关闭。实例在构造时快照该开关（见各类的 `fake` 字段），因此后续文件即使
 * 拿到同一个泄漏类也不会执行假行为。
 */
let fakeBridgeBehavior = false

// ===== 混合 Bridge：假行为可控，开关关掉后逐方法委托真实类 =====

/** 这些键对应的 Bot 在 start() 时失败（钉钉/飞书按凭据，Slack 因 token 加密按名称）。 */
const failStartFor = new Set<string>()

const dingTalkInstances: MixedDingTalkBridge[] = []
const slackInstances: MixedSlackBridge[] = []
const feishuInstances: MixedFeishuBridge[] = []

class MixedDingTalkBridge extends realDingTalkBridgeModule.DingTalkBridge {
  /** 构造时快照假行为开关：实例行为不随后续全局开关翻转。 */
  readonly fake = fakeBridgeBehavior
  fakeConfig: DingTalkBotConfig
  fakeStatus: DingTalkBridgeState = { status: 'disconnected' }
  startCalls = 0
  stopCalls = 0
  failStop = false
  /** removeBindingsForDeletedWorkspace 的返回值，用来验证计数聚合。 */
  removedBindings = 0
  updateConfigCalls: DingTalkBotConfig[] = []

  constructor(config: DingTalkBotConfig) {
    super(config)
    this.fakeConfig = config
    dingTalkInstances.push(this)
  }

  override async start(): Promise<void> {
    if (!this.fake) return super.start()
    this.startCalls += 1
    if (failStartFor.has(this.fakeConfig.clientId)) {
      this.fakeStatus = { status: 'error', errorMessage: 'fake-start-failed' }
      throw new Error('fake-start-failed')
    }
    this.fakeStatus = { status: 'connected', connectedAt: 1 }
  }

  override stop(): void {
    if (!this.fake) return super.stop()
    this.stopCalls += 1
    if (this.failStop) throw new Error('fake-stop-failed')
    this.fakeStatus = { status: 'disconnected' }
  }

  override getStatus(): DingTalkBridgeState {
    return this.fake ? this.fakeStatus : super.getStatus()
  }

  override updateConfig(config: DingTalkBotConfig): void {
    if (!this.fake) return super.updateConfig(config)
    this.updateConfigCalls.push(config)
    this.fakeConfig = config
  }

  override removeBindingsForDeletedWorkspace(workspaceId: string, sessionIds: Iterable<string>): number {
    if (!this.fake) return super.removeBindingsForDeletedWorkspace(workspaceId, sessionIds)
    return this.removedBindings
  }
}

class MixedSlackBridge extends realSlackBridgeModule.SlackBridge {
  /** 构造时快照假行为开关：实例行为不随后续全局开关翻转。 */
  readonly fake = fakeBridgeBehavior
  fakeConfig: SlackBotConfig
  fakeStatus: SlackBridgeState = { status: 'disconnected', activeBindings: 0, queuedRuns: 0 }
  startCalls = 0
  stopCalls = 0
  updateConfigCalls: SlackBotConfig[] = []

  constructor(config: SlackBotConfig) {
    super(config)
    this.fakeConfig = config
    slackInstances.push(this)
  }

  override async start(): Promise<void> {
    if (!this.fake) return super.start()
    this.startCalls += 1
    // Slack 的 botToken 存储时已加密，失败开关按 Bot 名称匹配。
    if (failStartFor.has(this.fakeConfig.name)) {
      this.fakeStatus = { status: 'error', errorMessage: 'fake-start-failed', activeBindings: 0, queuedRuns: 0 }
      throw new Error('fake-start-failed')
    }
    this.fakeStatus = { status: 'connected', connectedAt: 1, activeBindings: 0, queuedRuns: 0 }
  }

  override async stop(): Promise<void> {
    if (!this.fake) return super.stop()
    this.stopCalls += 1
    this.fakeStatus = { status: 'disconnected', activeBindings: 0, queuedRuns: 0 }
  }

  override getStatus(): SlackBridgeState {
    return this.fake ? this.fakeStatus : super.getStatus()
  }

  override updateConfig(config: SlackBotConfig): void {
    if (!this.fake) return super.updateConfig(config)
    this.updateConfigCalls.push(config)
    this.fakeConfig = config
  }
}

class MixedFeishuBridge extends realFeishuBridgeModule.FeishuBridge {
  /** 构造时快照假行为开关：实例行为不随后续全局开关翻转。 */
  readonly fake = fakeBridgeBehavior
  fakeConfig: FeishuBotConfig
  fakeStatus: FeishuBridgeState = { status: 'disconnected', activeBindings: 0 }
  fakeBindings: FeishuChatBinding[] = []
  startCalls = 0
  stopCalls = 0
  failStop = false

  constructor(config: FeishuBotConfig) {
    super(config)
    this.fakeConfig = config
    feishuInstances.push(this)
  }

  override async start(): Promise<void> {
    if (!this.fake) return super.start()
    this.startCalls += 1
    if (failStartFor.has(this.fakeConfig.appId)) {
      this.fakeStatus = { status: 'error', activeBindings: 0, errorMessage: 'fake-start-failed' }
      throw new Error('fake-start-failed')
    }
    this.fakeStatus = { status: 'connected', activeBindings: this.fakeBindings.length }
  }

  override stop(): void {
    if (!this.fake) return super.stop()
    this.stopCalls += 1
    if (this.failStop) throw new Error('fake-stop-failed')
    this.fakeStatus = { status: 'disconnected', activeBindings: this.fakeBindings.length }
  }

  override getStatus(): FeishuBridgeState {
    return this.fake ? this.fakeStatus : super.getStatus()
  }

  override listBindings(): FeishuChatBinding[] {
    return this.fake ? [...this.fakeBindings] : super.listBindings()
  }

  override removeBinding(chatId: string): boolean {
    if (!this.fake) return super.removeBinding(chatId)
    const next = this.fakeBindings.filter((binding) => binding.chatId !== chatId)
    const removed = next.length !== this.fakeBindings.length
    this.fakeBindings = next
    this.fakeStatus = { ...this.fakeStatus, activeBindings: next.length }
    return removed
  }
}

mock.module('./dingtalk-bridge', () => ({ DingTalkBridge: MixedDingTalkBridge }))
mock.module('./slack-bridge', () => ({ SlackBridge: MixedSlackBridge }))
mock.module('./feishu-bridge', () => ({ FeishuBridge: MixedFeishuBridge }))

// getBridge 的静态类型是真实类；实例实际是混合类，访问假行为字段前需断言。
function asMixedDingTalk(bridge: DingTalkBridge | undefined): MixedDingTalkBridge {
  if (!bridge) throw new Error('expected a live dingtalk bridge')
  return bridge as MixedDingTalkBridge
}
function asMixedSlack(bridge: SlackBridge | undefined): MixedSlackBridge {
  if (!bridge) throw new Error('expected a live slack bridge')
  return bridge as MixedSlackBridge
}
function asMixedFeishu(bridge: FeishuBridge | undefined): MixedFeishuBridge {
  if (!bridge) throw new Error('expected a live feishu bridge')
  return bridge as MixedFeishuBridge
}

// ===== 模块捕获与加载 =====

let dingtalkBridgeManager: typeof import('./dingtalk-bridge-manager')['dingtalkBridgeManager']
let slackBridgeManager: typeof import('./slack-bridge-manager')['slackBridgeManager']
let feishuBridgeManager: typeof import('./feishu-bridge-manager')['feishuBridgeManager']

let configPaths: typeof import('./config-paths')
let dingtalkConfig: typeof import('./dingtalk-config')
let slackConfig: typeof import('./slack-config')
let feishuConfig: typeof import('./feishu-config')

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

beforeAll(async () => {
  // 混合 Bridge 已在顶层注册；manager 必须在其后导入，否则拿到的是真实类。
  configPaths = await import('./config-paths')
  dingtalkConfig = await import('./dingtalk-config')
  slackConfig = await import('./slack-config')
  feishuConfig = await import('./feishu-config')
  dingtalkBridgeManager = (await import('./dingtalk-bridge-manager')).dingtalkBridgeManager
  slackBridgeManager = (await import('./slack-bridge-manager')).slackBridgeManager
  feishuBridgeManager = (await import('./feishu-bridge-manager')).feishuBridgeManager
})

beforeEach(async () => {
  // 本文件的用例走假 Bridge 行为；afterEach 关闭，不依赖 afterAll 关闸。
  fakeBridgeBehavior = true
  home = mkdtempSync(join(os.tmpdir(), 'proma-bridge-manager-baseline-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.PROMA_DEV = '1'
  // Slack 的 SecretCipher 没有明文回退，必须报告加密可用（helper 默认即为 true，
  // 这里显式声明本文件依赖该行为）。
  electronMockState.safeStorage.available = true
  configPaths.resetConfigDirCacheForTests()

  installConsoleCapture()
  // 三个 manager 单例跨用例共享：先停干净再清空夹具与日志。
  await Promise.all([
    dingtalkBridgeManager.stopAll(),
    slackBridgeManager.stopAll(),
    feishuBridgeManager.stopAll(),
  ])
  dingTalkInstances.length = 0
  slackInstances.length = 0
  feishuInstances.length = 0
  failStartFor.clear()
  logLines.length = 0
  errorLines.length = 0
  warnLines.length = 0
})

afterEach(() => {
  restoreConsole()
  // 关掉假行为开关：即使本文件后续用例崩溃，混合类也不会对之后的文件生效。
  fakeBridgeBehavior = false
  rmSync(home, { recursive: true, force: true })
  // 复位共享行为，防止状态泄漏给同进程后续文件。
  resetEnvMocks()
  resetAgentServiceMocks()
})

afterAll(async () => {
  // 收尾：先清空三个 manager 单例持有的实例，避免混合类实例留到后续文件；
  // 日志用捕获器吞掉，不污染测试输出。
  installConsoleCapture()
  await Promise.all([
    dingtalkBridgeManager?.stopAll(),
    slackBridgeManager?.stopAll(),
    feishuBridgeManager?.stopAll(),
  ])
  restoreConsole()
  fakeBridgeBehavior = false
  rmSync(home, { recursive: true, force: true })
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = originalUserProfile
  if (originalPromaDev === undefined) delete process.env.PROMA_DEV
  else process.env.PROMA_DEV = originalPromaDev
  configPaths?.resetConfigDirCacheForTests()
})

// =====================================================================
// 钉钉 BridgeManager
// =====================================================================

describe('钉钉 BridgeManager 生命周期基线', () => {
  test('Given 两个 Bot When startAll 且其一启动失败 Then 其余照启且失败 Bot 状态为 error', async () => {
    const ok = saveDingTalkBot({ name: '甲', clientId: 'ding-ok' })
    const bad = saveDingTalkBot({ name: '乙', clientId: 'ding-bad' })
    failStartFor.add('ding-bad')

    await dingtalkBridgeManager.startAll()

    const states = dingtalkBridgeManager.getStates()
    expect(states.bots[ok.id]!.status).toBe('connected')
    expect(states.bots[bad.id]!.status).toBe('error')
    expect(states.bots[bad.id]!.errorMessage).toContain('fake-start-failed')
    expect(states.bots[bad.id]!.botName).toBe('乙')

    expect(errorLines.some((line) => line.includes('[钉钉 BridgeManager]') && line.includes('启动失败') && line.includes('乙'))).toBe(true)
    // 现状锁定：失败实例在 start 前已入 map，汇总按 map 计数（2/2）。
    expect(logLines.some((line) => line.includes('[钉钉 BridgeManager]') && line.includes('已启动 2/2 个 Bot'))).toBe(true)
  })

  test('Given 未启用或缺 secret 的 Bot When startAll Then 只启动凭据齐全的 Bot', async () => {
    const ok = saveDingTalkBot({ name: '甲', clientId: 'ding-ok' })
    saveDingTalkBot({ name: '停用', clientId: 'ding-off', enabled: false })
    saveDingTalkBot({ name: '缺密', clientId: 'ding-nosecret', clientSecret: '' })

    await dingtalkBridgeManager.startAll()

    expect(dingTalkInstances).toHaveLength(1)
    expect(dingTalkInstances[0]!.fakeConfig.id).toBe(ok.id)
    const states = dingtalkBridgeManager.getStates()
    expect(states.bots[ok.id]!.status).toBe('connected')
    expect(logLines.some((line) => line.includes('已启动 1/1 个 Bot'))).toBe(true)
  })

  test('Given 未启动或已停止 When stopAll 重复调用 Then 幂等且单个停止失败不中断', async () => {
    dingtalkBridgeManager.stopAll()
    dingtalkBridgeManager.stopAll()

    const bot = saveDingTalkBot({ clientId: 'ding-stop' })
    await dingtalkBridgeManager.startBot(bot.id)
    asMixedDingTalk(dingtalkBridgeManager.getBridge(bot.id)).failStop = true

    dingtalkBridgeManager.stopAll()
    expect(dingtalkBridgeManager.getBridge(bot.id)).toBeUndefined()
    expect(errorLines.some((line) => line.includes('[钉钉 BridgeManager]') && line.includes(`${bot.id} 停止失败`))).toBe(true)

    // 重复停止不抛错，且映射保持为空。
    dingtalkBridgeManager.stopAll()
    expect(dingtalkBridgeManager.getBridge(bot.id)).toBeUndefined()
    expect(logLines.some((line) => line.includes('[钉钉 BridgeManager]') && line.includes('所有 Bot 已停止'))).toBe(true)
  })

  test('Given 已启动的 Bot When restartBot Then 复用同一实例并更新配置', async () => {
    const bot = saveDingTalkBot({ clientId: 'ding-reuse' })
    await dingtalkBridgeManager.startBot(bot.id)
    const first = asMixedDingTalk(dingtalkBridgeManager.getBridge(bot.id))

    await dingtalkBridgeManager.restartBot(bot.id)

    const second = asMixedDingTalk(dingtalkBridgeManager.getBridge(bot.id))
    expect(second).toBe(first)
    expect(first.startCalls).toBe(2)
    expect(first.stopCalls).toBe(1)
    expect(first.updateConfigCalls).toHaveLength(1)
  })

  test('Given 不存在或未启用的 Bot When restartBot Then 按当前文案 reject', async () => {
    await expect(dingtalkBridgeManager.restartBot('ding-missing')).rejects.toThrow('Bot ding-missing 不存在')
    const off = saveDingTalkBot({ name: '停用', clientId: 'ding-off', enabled: false })
    await expect(dingtalkBridgeManager.restartBot(off.id)).rejects.toThrow(`Bot "停用" 未启用`)
  })

  test('Given 多次 getStates When 修改返回值 Then 互不影响且未启动 Bot 为纯 disconnected', async () => {
    const off = saveDingTalkBot({ name: '停用', clientId: 'ding-off', enabled: false })

    const first = dingtalkBridgeManager.getStates()
    const second = dingtalkBridgeManager.getStates()
    expect(first).not.toBe(second)
    // 现状锁定：钉钉未启动 fallback 只有 status 字段（没有 activeBindings）。
    expect(first.bots[off.id]).toStrictEqual({ status: 'disconnected', botId: off.id, botName: '停用' })

    first.bots[off.id]!.botName = '被改动'
    expect(dingtalkBridgeManager.getStates().bots[off.id]!.botName).toBe('停用')
  })

  test('Given 活跃与未启动 Bot When removeBindingsForDeletedWorkspace Then 计数聚合并重写文件', async () => {
    const active = saveDingTalkBot({ clientId: 'ding-active' })
    const inactive = saveDingTalkBot({ clientId: 'ding-inactive' })
    await dingtalkBridgeManager.startBot(active.id)
    asMixedDingTalk(dingtalkBridgeManager.getBridge(active.id)).removedBindings = 2

    const bindingsPath = configPaths.getDingTalkBotBindingsPath(inactive.id)
    writeFileSync(bindingsPath, JSON.stringify([
      { chatId: 'c-gone', sessionId: 's-gone', workspaceId: 'ws-other', channelId: 'dingtalk' },
      { chatId: 'c-keep', sessionId: 's-keep', workspaceId: 'ws-keep', channelId: 'dingtalk' },
    ]), 'utf-8')

    const removed = dingtalkBridgeManager.removeBindingsForDeletedWorkspace('ws-x', ['s-gone'])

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
    const ok = saveSlackBot({ name: 'OkBot' })
    const bad = saveSlackBot({ name: 'BadBot', botToken: 'xoxb-bad' })
    failStartFor.add('BadBot')

    await slackBridgeManager.startAll()

    const states = slackBridgeManager.getStates()
    expect(states.bots[ok.id]!.status).toBe('connected')
    expect(states.bots[bad.id]!.status).toBe('error')
    expect(states.bots[bad.id]!.errorMessage).toContain('fake-start-failed')
    expect(errorLines.some((line) => line.includes('[Slack BridgeManager]') && line.includes('启动失败') && line.includes('BadBot'))).toBe(true)
    // 现状锁定：Slack 的 startAll 历史上不打「已启动 x/y」汇总。
    expect(logLines.some((line) => line.includes('已启动'))).toBe(false)
    expect(slackBridgeManager.hasRecoverableError()).toBe(true)
  })

  test('Given 已启动 Bot When stopAll 重复调用 Then 全部停止且幂等', async () => {
    const botA = saveSlackBot({ name: 'BotA' })
    const botB = saveSlackBot({ name: 'BotB', botToken: 'xoxb-b' })
    await slackBridgeManager.startAll()

    await slackBridgeManager.stopAll()
    expect(slackBridgeManager.getBridge(botA.id)).toBeUndefined()
    expect(slackBridgeManager.getBridge(botB.id)).toBeUndefined()
    expect(slackInstances.every((bridge) => bridge.stopCalls === 1)).toBe(true)

    await slackBridgeManager.stopAll()
    await slackBridgeManager.stopAll()
    expect(slackInstances.every((bridge) => bridge.stopCalls === 1)).toBe(true)
    expect(slackBridgeManager.hasRecoverableError()).toBe(false)
  })

  test('Given 已启动的 Bot When restartBot Then 创建新实例（先停旧再建新的现状语义）', async () => {
    const bot = saveSlackBot({ name: 'RestartBot' })
    await slackBridgeManager.startBot(bot.id)
    const first = asMixedSlack(slackBridgeManager.getBridge(bot.id))

    await slackBridgeManager.restartBot(bot.id)

    const second = asMixedSlack(slackBridgeManager.getBridge(bot.id))
    expect(second).not.toBe(first)
    expect(first.stopCalls).toBe(1)
    expect(second.startCalls).toBe(1)
    expect(second.updateConfigCalls).toHaveLength(0)
    expect(slackBridgeManager.getStates().bots[bot.id]!.status).toBe('connected')
  })

  test('Given 不存在、未启用或缺 Token 的 Bot When startBot/restartBot Then 按当前文案 reject', async () => {
    await expect(slackBridgeManager.startBot('slack-missing')).rejects.toThrow('Slack Bot slack-missing 不存在')

    const off = saveSlackBot({ name: 'OffBot', enabled: false })
    await expect(slackBridgeManager.restartBot(off.id)).rejects.toThrow('Slack Bot "OffBot" 未启用')

    const noToken = saveSlackBot({ name: 'NoTokenBot', botToken: '', appToken: '' })
    await expect(slackBridgeManager.restartBot(noToken.id)).rejects.toThrow('请先保存 Slack Bot Token 和 App Token')
    // 现状锁定：restartBot 先 stopBot（已移出 map），startBot 失败后实例不再保留。
    expect(slackBridgeManager.getBridge(noToken.id)).toBeUndefined()
  })

  test('Given 多次 getStates When 修改返回值 Then 互不影响且未启动 Bot fallback 字段锁定', async () => {
    const off = saveSlackBot({ name: 'OffBot', enabled: false })

    const first = slackBridgeManager.getStates()
    expect(first).not.toBe(slackBridgeManager.getStates())
    expect(first.bots[off.id]).toStrictEqual({
      status: 'disconnected',
      activeBindings: 0,
      queuedRuns: 0,
      botId: off.id,
      botName: 'OffBot',
    })

    first.bots[off.id]!.botName = '被改动'
    expect(slackBridgeManager.getStates().bots[off.id]!.botName).toBe('OffBot')
  })

  test('Given 已启动 Bot When updateConfig Then 只更新对应实例', async () => {
    const bot = saveSlackBot({ name: 'UpdBot' })
    await slackBridgeManager.startBot(bot.id)
    const bridge = asMixedSlack(slackBridgeManager.getBridge(bot.id))

    slackBridgeManager.updateConfig({ ...bot, name: 'UpdBot2' })

    expect(bridge.updateConfigCalls).toHaveLength(1)
    expect(bridge.updateConfigCalls[0]!.name).toBe('UpdBot2')
    expect(slackBridgeManager.getStates().bots[bot.id]!.botName).toBe('UpdBot')
  })
})

// =====================================================================
// 飞书 BridgeManager
// =====================================================================

describe('飞书 BridgeManager 生命周期基线', () => {
  test('Given 两个 Bot When startAll 且其一启动失败 Then 其余照启且失败 Bot 状态为 error', async () => {
    const ok = saveFeishuBot({ name: '甲', appId: 'cli-ok' })
    const bad = saveFeishuBot({ name: '乙', appId: 'cli-bad' })
    failStartFor.add('cli-bad')

    await feishuBridgeManager.startAll()

    const states = feishuBridgeManager.getStates()
    expect(states.bots[ok.id]!.status).toBe('connected')
    expect(states.bots[bad.id]!.status).toBe('error')
    expect(states.bots[bad.id]!.errorMessage).toContain('fake-start-failed')

    expect(errorLines.some((line) => line.includes('[飞书 BridgeManager]') && line.includes('启动失败') && line.includes('乙'))).toBe(true)
    // 现状锁定：失败实例在 start 前已入 map，汇总按 map 计数（2/2）。
    expect(logLines.some((line) => line.includes('[飞书 BridgeManager]') && line.includes('已启动 2/2 个 Bot'))).toBe(true)
  })

  test('Given 未启用或缺 appSecret 的 Bot When startAll Then 只启动凭据齐全的 Bot', async () => {
    const ok = saveFeishuBot({ name: '甲', appId: 'cli-ok' })
    saveFeishuBot({ name: '停用', appId: 'cli-off', enabled: false })
    saveFeishuBot({ name: '缺密', appId: 'cli-nosecret', appSecret: '' })

    await feishuBridgeManager.startAll()

    expect(feishuInstances).toHaveLength(1)
    expect(feishuInstances[0]!.fakeConfig.id).toBe(ok.id)
  })

  test('Given 未启动或已停止 When stopAll 重复调用 Then 幂等且单个停止失败不中断', async () => {
    feishuBridgeManager.stopAll()
    feishuBridgeManager.stopAll()

    const bot = saveFeishuBot({ appId: 'cli-stop' })
    await feishuBridgeManager.startBot(bot.id)
    asMixedFeishu(feishuBridgeManager.getBridge(bot.id)).failStop = true

    feishuBridgeManager.stopAll()
    expect(feishuBridgeManager.getBridge(bot.id)).toBeUndefined()
    expect(errorLines.some((line) => line.includes('[飞书 BridgeManager]') && line.includes(`${bot.id} 停止失败`))).toBe(true)

    feishuBridgeManager.stopAll()
    expect(feishuBridgeManager.getBridge(bot.id)).toBeUndefined()
    expect(logLines.some((line) => line.includes('[飞书 BridgeManager]') && line.includes('所有 Bot 已停止'))).toBe(true)
  })

  test('Given 已启动的 Bot When restartBot Then 丢弃旧实例并创建新实例', async () => {
    const bot = saveFeishuBot({ appId: 'cli-restart' })
    await feishuBridgeManager.startBot(bot.id)
    const first = asMixedFeishu(feishuBridgeManager.getBridge(bot.id))

    await feishuBridgeManager.restartBot(bot.id)

    const second = asMixedFeishu(feishuBridgeManager.getBridge(bot.id))
    expect(second).not.toBe(first)
    expect(first.stopCalls).toBe(1)
    expect(second.startCalls).toBe(1)
    expect(feishuBridgeManager.getStates().bots[bot.id]!.status).toBe('connected')
  })

  test('Given 已启动后配置变更 When restartBot 失败 Then 旧实例已被移除', async () => {
    const bot = saveFeishuBot({ name: '甲', appId: 'cli-flap' })
    await feishuBridgeManager.startBot(bot.id)
    expect(feishuBridgeManager.getBridge(bot.id)).toBeDefined()

    // 停用后再重启：stopBot 先执行，startBot 因未启用抛错。
    saveFeishuBot({ id: bot.id, name: '甲', enabled: false, appId: 'cli-flap', appSecret: 'app-secret' })
    await expect(feishuBridgeManager.restartBot(bot.id)).rejects.toThrow('Bot "甲" 未启用')
    expect(feishuBridgeManager.getBridge(bot.id)).toBeUndefined()

    await expect(feishuBridgeManager.restartBot('feishu-missing')).rejects.toThrow('Bot feishu-missing 不存在')
  })

  test('Given 多次 getStates When 修改返回值 Then 互不影响且未启动 Bot fallback 字段锁定', async () => {
    const off = saveFeishuBot({ name: '停用', appId: 'cli-off', enabled: false })

    const first = feishuBridgeManager.getStates()
    expect(first).not.toBe(feishuBridgeManager.getStates())
    expect(first.bots[off.id]).toStrictEqual({
      status: 'disconnected',
      activeBindings: 0,
      botId: off.id,
      botName: '停用',
    })

    first.bots[off.id]!.botName = '被改动'
    expect(feishuBridgeManager.getStates().bots[off.id]!.botName).toBe('停用')
  })

  test('Given 活跃与未启动 Bot When removeBindingsForDeletedWorkspace Then 计数聚合并重写文件', async () => {
    const active = saveFeishuBot({ appId: 'cli-active' })
    const inactive = saveFeishuBot({ appId: 'cli-inactive' })
    await feishuBridgeManager.startBot(active.id)
    const bridge = asMixedFeishu(feishuBridgeManager.getBridge(active.id))
    bridge.fakeBindings = [
      feishuBinding({ chatId: 'oc-gone', botId: active.id, sessionId: 's-gone', workspaceId: 'ws-other' }),
      feishuBinding({ chatId: 'oc-keep', botId: active.id, sessionId: 's-keep', workspaceId: 'ws-keep' }),
    ]

    const bindingsPath = configPaths.getFeishuBotBindingsPath(inactive.id)
    writeFileSync(bindingsPath, JSON.stringify([
      feishuBinding({ chatId: 'oc-file-gone', botId: inactive.id, sessionId: 's-gone', workspaceId: 'ws-x' }),
      feishuBinding({ chatId: 'oc-file-keep', botId: inactive.id, sessionId: 's-keep', workspaceId: 'ws-keep' }),
    ]), 'utf-8')

    const removed = feishuBridgeManager.removeBindingsForDeletedWorkspace('ws-x', ['s-gone'])

    // 活跃 Bridge 移除 1 条（oc-gone 命中 workspace 或 session），未启动 Bot 文件移除 1 条。
    expect(removed).toBe(2)
    expect(bridge.listBindings().map((binding) => binding.chatId)).toEqual(['oc-keep'])
    expect(JSON.parse(readFileSync(bindingsPath, 'utf-8'))).toEqual([
      feishuBinding({ chatId: 'oc-file-keep', botId: inactive.id, sessionId: 's-keep', workspaceId: 'ws-keep' }),
    ])
  })
})