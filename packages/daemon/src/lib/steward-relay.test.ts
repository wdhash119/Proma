/**
 * 管家中继 BDD 测试。
 *
 * 使用临时 homedir、fake headless runner 与 fake Bridge 出站注册表；
 * 不启动真实 Agent，也不真正发送 IM 消息。
 */

import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { dirname, join } from 'node:path'
import type { AgentMessage, SDKMessage, StewardWorkerMessageEvent } from '@proma/shared'
import { electronMockState, reclaimEnvMocks, resetEnvMocks } from './test-support/env-mocks'

const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV

let home = mkdtempSync(join(os.tmpdir(), 'proma-steward-relay-'))

// ---- electron / node:os 的 mock 统一由 ./test-support/env-mocks 注册 ----
// 本文件不再自己 mock.module 这两个模块：只声明自己需要的行为（safeStorage 不可用、
// app 数据目录钉到临时 HOME），并在文件起始处抢回注册槽，
// beforeAll 里的动态 import 才会拿到统一形状。
reclaimEnvMocks()

// ---- 可控的测试替身状态 ----

interface OutboundCall {
  platform: string
  chatId: string
  text: string
  contextToken?: string
  sessionWebhook?: string
  connectionId?: string
  threadTs?: string
}

let outboundCalls: OutboundCall[] = []
let outboundMode: OutboundMode = 'ok'
let busySessionIds = new Set<string>()
let activeSessionIds: string[] = []

// ---- 出站注册表：走真实模块 + 注册假 sender，不再 mock.module ----
//
// mock.module 是进程级注册表（语义见 test-support/env-mocks.ts 头部）：本文件曾整模块替换
// ./bridge-outbound-registry，于是同进程里**后加载**它的文件（slack-outbound、
// feishu-outbound、bridge-dingtalk-outbound、bridge-wechat-outbound、
// bridge-outbound-registry 自己的测试）拿到的都是这份「永远返回 true 且不真正投递」的假实现，
// 全量换序跑必挂。
//
// 改成真实注册表：投递成败由「有没有注册 sender」决定，sender 行为由 outboundMode 决定。
// 真实注册表就是各 Bridge 在生产里用的同一个 API，所以这里的隔离强度不降反升
// （注册/注销与精确匹配都走真实实现）。
type OutboundMode = 'ok' | 'unregistered' | 'throw' | 'throw-secret'
type OutboundRegistry = typeof import('./bridge-outbound-registry')
type OutboundSender = Parameters<OutboundRegistry['registerBridgeOutbound']>[1]

/** 本文件 relay origin 出现过的平台。平台级 fallback 覆盖不带 connectionId 的旧调用。 */
const OUTBOUND_PLATFORMS: Parameters<OutboundRegistry['registerBridgeOutbound']>[0][] = [
  'feishu',
  'dingtalk',
  'slack',
  'wechat',
]
/** 本文件 relay origin 出现过的精确 bot 身份。 */
const OUTBOUND_CONNECTION_IDS = ['bot-a', 'bot-b', 'ding-bot-1', 'slack-bot-1', 'secret-connection']

/** 记录投递并把失败模式映射成抛错（与迁移前 mock 的行为逐字对齐）。 */
function createFakeSender(platform: string): OutboundSender {
  return async (chatId, text, meta) => {
    if (outboundMode === 'throw-secret') throw new Error('send failed token=secret-token-123 https://secret.example/hook')
    if (outboundMode === 'throw') throw new Error('IM 通道发送失败')
    const detail = (meta ?? {}) as {
      contextToken?: string
      sessionWebhook?: string
      connectionId?: string
      threadTs?: string
    }
    outboundCalls.push({
      platform,
      chatId,
      text,
      contextToken: detail.contextToken,
      sessionWebhook: detail.sessionWebhook,
      connectionId: detail.connectionId,
      threadTs: detail.threadTs,
    })
  }
}

/** 按当前 outboundMode 重建注册表：unregistered 必须真的清空，sendBridgeText 才会返回 false。 */
function applyOutboundRegistration(): void {
  outboundRegistry.resetBridgeOutboundForTests()
  if (outboundMode === 'unregistered') return
  for (const platform of OUTBOUND_PLATFORMS) {
    outboundRegistry.registerBridgeOutbound(platform, createFakeSender(platform))
    for (const connectionId of OUTBOUND_CONNECTION_IDS) {
      outboundRegistry.registerBridgeOutbound(platform, createFakeSender(platform), { connectionId })
    }
  }
}

/** 出站发送可切换为“未注册 / 抛错 / 成功”，用于验证投递 outbox 状态。 */
function setOutboundMode(mode: OutboundMode): void {
  outboundMode = mode
  applyOutboundRegistration()
}

type WorkspaceManager = typeof import('./agent-workspace-manager')
type ConfigPaths = typeof import('./config-paths')
type StewardService = typeof import('./steward-service')
type RelayService = typeof import('./steward-relay-service')
type RunnerRegistry = typeof import('./agent-headless-runner-registry')
type SessionManager = typeof import('./agent-session-manager')
type OriginRegistry = typeof import('./bridge-origin-registry')
type ActiveRegistry = typeof import('./agent-active-session-registry')
let outboundRegistry: OutboundRegistry

let manager: WorkspaceManager
let configPaths: ConfigPaths
let steward: StewardService
let relays: RelayService
let registry: RunnerRegistry
let sessions: SessionManager
let origins: OriginRegistry
let active: ActiveRegistry

interface RunCompleteOptions {
  stoppedByUser?: boolean
  startedAt?: number
  resultSubtype?: string
  resultErrors?: string[]
}

interface RunnerCall {
  input: { sessionId: string; startedAt?: number; channelId: string; modelId?: string }
  callbacks: {
    onError: (error: string) => void
    onComplete: (messages?: AgentMessage[], opts?: RunCompleteOptions) => void
    onTitleUpdated: (title: string) => void
  }
}

let runnerCalls: RunnerCall[] = []
let stopCalls: string[] = []

beforeAll(async () => {
  configPaths = await import('./config-paths')
  manager = await import('./agent-workspace-manager')
  steward = await import('./steward-service')
  relays = await import('./steward-relay-service')
  registry = await import('./agent-headless-runner-registry')
  sessions = await import('./agent-session-manager')
  origins = await import('./bridge-origin-registry')
  active = await import('./agent-active-session-registry')
  outboundRegistry = await import('./bridge-outbound-registry')

  registry.setHeadlessAgentRunner(async (input, callbacks) => {
    runnerCalls.push({
      input: { sessionId: input.sessionId, startedAt: input.startedAt, channelId: input.channelId, modelId: input.modelId },
      callbacks,
    })
  })
  registry.setAgentStopper((sessionId) => {
    stopCalls.push(sessionId)
  })
})

beforeEach(() => {
  home = mkdtempSync(join(os.tmpdir(), 'proma-steward-relay-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.PROMA_DEV = '1'
  configPaths.resetConfigDirCacheForTests()
  // 每例显式声明：safeStorage 不可用（本文件不覆盖凭据加密分支）；
  // app 数据目录钉到临时 HOME。
  electronMockState.safeStorage.available = false
  electronMockState.safeStorage.throws = false
  electronMockState.app.appDataDir = join(home, 'Library', 'Application Support')
  runnerCalls = []
  stopCalls = []
  outboundCalls = []
  outboundMode = 'ok'
  applyOutboundRegistration()
  busySessionIds = new Set()
  activeSessionIds = []
  // 运行中 / 排队占用通过注册表注入，走真实的忙碌判定路径。
  active.setActiveSessionIdProvider(() => activeSessionIds)
  active.setBusySessionIdProvider((sessionId) => busySessionIds.has(sessionId))
  relays.setStewardRelayTimeoutForTests()
  relays.setStewardRelayDeliveryRetryForTests()
  relays.resetStewardRelayRuntimeForTests()
})

afterEach(() => {
  relays.setStewardRelayTimeoutForTests()
  relays.setStewardRelayDeliveryRetryForTests()
  relays.resetStewardRelayRuntimeForTests()
  // 清掉本文件的假 sender，避免泄漏给同进程后续文件（它们用的是真实注册表）。
  outboundRegistry.resetBridgeOutboundForTests()
  rmSync(home, { recursive: true, force: true })
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = originalUserProfile
  if (originalPromaDev === undefined) delete process.env.PROMA_DEV
  else process.env.PROMA_DEV = originalPromaDev
  configPaths.resetConfigDirCacheForTests()
  resetEnvMocks()
})

async function setupProject(): Promise<{ workspaceId: string }> {
  await steward.enableSteward()
  const project = await manager.createAgentWorkspace('测试项目')
  return { workspaceId: project.id }
}

function createRelay(
  workspaceId: string,
  overrides: Partial<Parameters<RelayService['createStewardRelay']>[0]> = {},
) {
  return relays.createStewardRelay({
    workspaceId,
    message: '帮我看看构建问题',
    originSessionId: 'steward-session',
    channelId: 'test-channel',
    ...overrides,
  })
}

function withOrigin<T>(origin: Parameters<OriginRegistry['runWithBridgeOrigin']>[0], fn: () => T): T {
  return origins.runWithBridgeOrigin(origin, fn)
}

function freshMessage(text: string): AgentMessage {
  return {
    id: `m-${Math.random().toString(36).slice(2)}`,
    role: 'assistant',
    content: text,
    createdAt: Date.now() + 5,
  }
}

function completeRun(call: RunnerCall | undefined, text?: string, opts: RunCompleteOptions = {}): void {
  if (!call) throw new Error('runner 尚未被调用')
  call.callbacks.onComplete(
    text === undefined ? [] : [freshMessage(text)],
    { resultSubtype: 'success', ...opts },
  )
}

/** 等待异步落库与回传完成（settle / outbox 都是异步的）。 */
async function settle(): Promise<void> {
  // onComplete 会同步落盘并 fire-and-forget 推进 outbox；只需让出事件循环两轮
  // 让异步发送链落定，再显式推进一次，不再固定睡 80ms（省约 3s）。
  await new Promise((resolve) => setTimeout(resolve, 5))
  await new Promise((resolve) => setImmediate(resolve))
  await relays.processRelayDeliveryOutbox()
}

describe('管家中继', () => {
  describe('Assignment 目标选择', () => {
    test('普通项目会话永不复用，新 relay 会话绑定 assignmentId', async () => {
      const { workspaceId } = await setupProject()
      const older = sessions.createAgentSession('旧会话', 'test-channel', workspaceId)
      const newer = sessions.createAgentSession('新会话', 'test-channel', workspaceId)

      const relay = createRelay(workspaceId)
      expect(relay.sessionId).not.toBe(older.id)
      expect(relay.sessionId).not.toBe(newer.id)
      expect(relay.sessionTitle).toContain('智能会话转发')
      expect(typeof relay.assignmentId).toBe('string')
      const meta = sessions.getAgentSessionMeta(relay.sessionId)
      expect(meta?.workspaceId).toBe(workspaceId)
      expect(meta?.sourceStewardAssignmentId).toBe(relay.assignmentId)
    })

    test('显式 assignmentId 续派复用同一 sessionId 与 assignmentId', async () => {
      const { workspaceId } = await setupProject()
      const first = createRelay(workspaceId)
      completeRun(runnerCalls[0], '第一轮完成')
      await settle()

      const second = createRelay(workspaceId, { assignmentId: first.assignmentId })
      expect(second.sessionId).toBe(first.sessionId)
      expect(second.assignmentId).toBe(first.assignmentId)
      expect(runnerCalls).toHaveLength(2)
    })

    test('省略 assignmentId 时按来源会话 + 目标项目历史推断最新 assignment', async () => {
      const { workspaceId } = await setupProject()
      const first = createRelay(workspaceId)
      completeRun(runnerCalls[0], '完成')
      await settle()

      const second = createRelay(workspaceId)
      expect(second.sessionId).toBe(first.sessionId)
      expect(second.assignmentId).toBe(first.assignmentId)
    })

    test('不同来源会话不会推断到别人的 assignment，而是新建', async () => {
      const { workspaceId } = await setupProject()
      const first = createRelay(workspaceId, { originSessionId: 'steward-a' })
      completeRun(runnerCalls[0], '完成')
      await settle()

      const second = createRelay(workspaceId, { originSessionId: 'steward-b' })
      expect(second.sessionId).not.toBe(first.sessionId)
      expect(second.assignmentId).not.toBe(first.assignmentId)
    })

    test('历史匹配会话已归档时视为无可用匹配并新建', async () => {
      const { workspaceId } = await setupProject()
      const first = createRelay(workspaceId)
      completeRun(runnerCalls[0], '完成')
      await settle()
      sessions.updateAgentSessionMeta(first.sessionId, { archived: true })

      const second = createRelay(workspaceId)
      expect(second.sessionId).not.toBe(first.sessionId)
      expect(second.assignmentId).not.toBe(first.assignmentId)
    })

    test('最新匹配归档时不回退更早 assignment，而是新建', async () => {
      const { workspaceId } = await setupProject()
      const older = createRelay(workspaceId)
      completeRun(runnerCalls[0], '旧任务完成')
      await settle()

      // 旧 assignment 归档后产生了新的 assignment。
      sessions.updateAgentSessionMeta(older.sessionId, { archived: true })
      const latest = createRelay(workspaceId)
      completeRun(runnerCalls[1], '新任务完成')
      await settle()
      expect(latest.sessionId).not.toBe(older.sessionId)

      // 恢复旧会话、归档最新会话：仍必须选中最新匹配并新建，而不是回退旧 assignment。
      sessions.updateAgentSessionMeta(older.sessionId, { archived: false })
      sessions.updateAgentSessionMeta(latest.sessionId, { archived: true })

      const next = createRelay(workspaceId)
      expect(next.sessionId).not.toBe(older.sessionId)
      expect(next.sessionId).not.toBe(latest.sessionId)
      expect(next.assignmentId).not.toBe(older.assignmentId)
      expect(next.assignmentId).not.toBe(latest.assignmentId)
    })

    test('旧 assignment 的 updatedAt 被刷新时仍按 createdAt 选最新', async () => {
      const { workspaceId } = await setupProject()
      const older = createRelay(workspaceId)
      completeRun(runnerCalls[0], '旧任务完成')
      await settle()

      sessions.updateAgentSessionMeta(older.sessionId, { archived: true })
      const latest = createRelay(workspaceId)
      completeRun(runnerCalls[1], '新任务完成')
      await settle()
      sessions.updateAgentSessionMeta(older.sessionId, { archived: false })

      // 标题更新会刷新旧 relay 的 updatedAt；若按 updatedAt 排序会误选旧 assignment。
      runnerCalls[0]?.callbacks.onTitleUpdated('旧 assignment 的新标题')

      const next = createRelay(workspaceId)
      expect(next.sessionId).toBe(latest.sessionId)
      expect(next.assignmentId).toBe(latest.assignmentId)
    })

    test('最新匹配会话已删除时视为无可用匹配并新建，不回退更早 assignment', async () => {
      const { workspaceId } = await setupProject()
      const older = createRelay(workspaceId)
      completeRun(runnerCalls[0], '旧任务完成')
      await settle()

      sessions.updateAgentSessionMeta(older.sessionId, { archived: true })
      const latest = createRelay(workspaceId)
      completeRun(runnerCalls[1], '新任务完成')
      await settle()
      sessions.updateAgentSessionMeta(older.sessionId, { archived: false })

      sessions.deleteAgentSession(latest.sessionId)

      const next = createRelay(workspaceId)
      expect(next.sessionId).not.toBe(older.sessionId)
      expect(next.sessionId).not.toBe(latest.sessionId)
      expect(next.assignmentId).not.toBe(older.assignmentId)
    })

    test('显式 assignmentId 不存在时明确报错', async () => {
      const { workspaceId } = await setupProject()
      expect(() => createRelay(workspaceId, { assignmentId: 'missing-assignment' })).toThrow('assignmentId 不存在')
    })

    test('来源会话为空时拒绝创建 relay', async () => {
      const { workspaceId } = await setupProject()
      expect(() => createRelay(workspaceId, { originSessionId: '   ' })).toThrow('缺少来源会话')
    })

    test('显式 assignmentId 指向普通会话时明确报错', async () => {
      const { workspaceId } = await setupProject()
      const normal = sessions.createAgentSession('普通会话', 'test-channel', workspaceId)
      expect(() => createRelay(workspaceId, { assignmentId: normal.id })).toThrow('assignmentId 不存在')
    })

    test('显式 assignmentId 跨项目时拒绝', async () => {
      const { workspaceId } = await setupProject()
      const other = await manager.createAgentWorkspace('另一个项目')
      const first = createRelay(workspaceId)
      completeRun(runnerCalls[0], '完成')
      await settle()

      expect(() => createRelay(other.id, { assignmentId: first.assignmentId })).toThrow('不属于目标项目')
    })

    test('显式 assignmentId 指向已归档会话时拒绝', async () => {
      const { workspaceId } = await setupProject()
      const first = createRelay(workspaceId)
      completeRun(runnerCalls[0], '完成')
      await settle()
      sessions.updateAgentSessionMeta(first.sessionId, { archived: true })

      expect(() => createRelay(workspaceId, { assignmentId: first.assignmentId })).toThrow('已归档')
    })

    test('显式续派忙碌会话时拒绝', async () => {
      const { workspaceId } = await setupProject()
      const first = createRelay(workspaceId)
      expect(() => createRelay(workspaceId, { assignmentId: first.assignmentId })).toThrow('正在运行')
    })

    test('历史匹配会话忙碌时拒绝本次续派，而不是新建', async () => {
      const { workspaceId } = await setupProject()
      const first = createRelay(workspaceId)
      expect(() => createRelay(workspaceId)).toThrow('正在运行')
      // 不新建：runner 仍只有第一次调用
      expect(runnerCalls).toHaveLength(1)
      expect(typeof first.sessionId).toBe('string')
    })

    test('拒绝未授权或已归档项目', async () => {
      await steward.enableSteward()
      steward.updateStewardConfig({ scope: 'selected', workspaceIds: [] })
      const project = await manager.createAgentWorkspace('未授权项目')
      expect(() => createRelay(project.id)).toThrow('不在智能会话管辖范围内')

      steward.updateStewardConfig({ scope: 'all' })
      manager.archiveAgentWorkspace(project.id)
      expect(() => createRelay(project.id)).toThrow('目标项目已归档')
    })
  })

  describe('执行模型传递', () => {
    test('Given 显式传入模型 When 创建中继 Then runner 输入与记录都用该模型', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId, { modelId: 'requested-model' })
      expect(relay.modelId).toBe('requested-model')
      expect(relay.channelId).toBe('test-channel')
      expect(runnerCalls[0]?.input.modelId).toBe('requested-model')
      expect(runnerCalls[0]?.input.channelId).toBe('test-channel')
    })

    test('Given 未传模型 When 创建中继 Then 模型保持为空由调用方上下文决定', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId)
      expect(relay.modelId).toBeUndefined()
      expect(runnerCalls[0]?.input.modelId).toBeUndefined()
    })

    test('Given 显式传入渠道 When 创建中继 Then runner 输入与记录都用该渠道', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId, { channelId: 'other-channel', modelId: 'other-model' })
      expect(relay.channelId).toBe('other-channel')
      expect(relay.modelId).toBe('other-model')
      expect(runnerCalls[0]?.input.channelId).toBe('other-channel')
      expect(runnerCalls[0]?.input.modelId).toBe('other-model')
    })

    test('用户消息超过执行上限时明确拒绝，不静默截断执行', async () => {
      const { workspaceId } = await setupProject()
      expect(() => createRelay(workspaceId, { message: 'x'.repeat(12_001) })).toThrow('消息过长')
      expect(runnerCalls).toHaveLength(0)
    })
  })

  describe('并发与上限', () => {
    test('全局运行中中继达到上限时明确拒绝', async () => {
      await steward.enableSteward()
      const project = await manager.createAgentWorkspace('并发项目')
      for (let index = 0; index < 8; index += 1) {
        createRelay(project.id, { originSessionId: `steward-${index}` })
      }
      expect(() => createRelay(project.id, { originSessionId: 'steward-overflow' })).toThrow('并发已达上限')
      // 上限拒绝发生在解析 / 创建会话之前
      expect(sessions.listAgentSessions().filter((session) => session.workspaceId === project.id)).toHaveLength(8)
    })

    test('候选中继会话被队列占用时拒绝续派', async () => {
      const { workspaceId } = await setupProject()
      const first = createRelay(workspaceId)
      completeRun(runnerCalls[0], '完成')
      await settle()
      busySessionIds.add(first.sessionId)

      expect(() => createRelay(workspaceId)).toThrow('正在运行')
    })
  })

  describe('结果与终态', () => {
    test('完成后只取本轮新产生的 assistant 文本并写入结构化结果', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId)

      completeRun(runnerCalls[0], '转发任务已完成')
      await settle()

      const updated = relays.getStewardRelay(relay.id)
      expect(updated?.status).toBe('completed')
      expect(updated?.result?.summary).toBe('转发任务已完成')
      expect(updated?.result?.outcome).toBe('completed')
      expect(updated?.result?.messageCount).toBe(1)
      expect(updated?.result?.truncated).toBe(false)
      expect(updated?.result?.completedAt).toBeNumber()
    })

    test('不会把会话里的旧答案当成结果；无新文本落 failed', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId)
      const messagePath = configPaths.getAgentSessionMessagesPath(relay.sessionId)
      mkdirSync(dirname(messagePath), { recursive: true })
      writeFileSync(
        messagePath,
        `${JSON.stringify({ type: 'assistant', uuid: 'old-answer', message: { content: [{ type: 'text', text: '上一轮的旧答案' }] } })}\n`,
        'utf-8',
      )
      // 用生产读取入口确认旧答案已写入会话历史：它不能成为本轮转发结果。
      expect(sessions.getAgentSessionSDKMessages(relay.sessionId)).toHaveLength(1)

      completeRun(runnerCalls[0], undefined, { resultSubtype: 'success' })
      await settle()

      const updated = relays.getStewardRelay(relay.id)
      expect(updated?.status).toBe('failed')
      expect(updated?.result?.error).toBe('执行结束，但没有新的文本回复。')
      expect(updated?.result?.summary).toBeUndefined()
    })

    test('resultErrors 与回传错误中的凭证不会进入 DTO、持久化或出站文本', async () => {
      const { workspaceId } = await setupProject()
      const relay = withOrigin(
        { platform: 'feishu', chatId: 'chat-secret' },
        () => createRelay(workspaceId),
      )
      const secretError = '请求失败 api_key=sk-secret-123 client_secret=cs-secret-456 token=secret-token-789'

      completeRun(runnerCalls[0], '部分输出', {
        resultSubtype: 'error_during_execution',
        resultErrors: [secretError],
      })
      await settle()

      const dto = relays.getStewardRelayDto(relay.id)
      const dtoText = JSON.stringify(dto)
      expect(dto?.result?.error).toContain('[REDACTED]')
      expect(dtoText).not.toContain('sk-secret-123')
      expect(dtoText).not.toContain('cs-secret-456')
      expect(dtoText).not.toContain('secret-token-789')

      const persisted = readFileSync(configPaths.getStewardRelaysPath(), 'utf-8')
      expect(persisted).not.toContain('sk-secret-123')
      expect(persisted).not.toContain('cs-secret-456')
      expect(persisted).not.toContain('secret-token-789')

      expect(outboundCalls).toHaveLength(1)
      expect(outboundCalls[0]?.text).not.toContain('sk-secret-123')
      expect(outboundCalls[0]?.text).not.toContain('cs-secret-456')
    })

    test('回传失败错误中的 token / URL 在 delivery 中脱敏', async () => {
      setOutboundMode('throw-secret')
      const { workspaceId } = await setupProject()
      const relay = withOrigin(
        { platform: 'feishu', chatId: 'chat-secret-delivery' },
        () => createRelay(workspaceId),
      )

      completeRun(runnerCalls[0], '结果')
      await settle()

      const dto = relays.getStewardRelayDto(relay.id)
      expect(dto?.delivery.lastError).toContain('[REDACTED]')
      expect(dto?.delivery.lastError).not.toContain('secret-token-123')
      expect(dto?.delivery.lastError).not.toContain('secret.example')
      expect(dto?.note).not.toContain('secret-token-123')
    })

    test('resultSubtype 非 success 时落 failed 并保留错误原因', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId)

      completeRun(runnerCalls[0], '部分输出', {
        resultSubtype: 'error_max_turns',
        resultErrors: ['达到最大轮次'],
      })
      await settle()

      const updated = relays.getStewardRelay(relay.id)
      expect(updated?.status).toBe('failed')
      expect(updated?.result?.resultSubtype).toBe('error_max_turns')
      expect(updated?.result?.error).toBe('达到最大轮次')
    })

    test('onError 后紧跟 onComplete 时保留真实 subtype / errors', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId)
      const call = runnerCalls[0]
      if (!call) throw new Error('runner 尚未被调用')

      call.callbacks.onError('上游错误')
      call.callbacks.onComplete([freshMessage('部分输出')], {
        resultSubtype: 'error_during_execution',
        resultErrors: ['上游错误详情'],
      })
      await settle()

      const updated = relays.getStewardRelay(relay.id)
      expect(updated?.status).toBe('failed')
      expect(updated?.result?.resultSubtype).toBe('error_during_execution')
      expect(updated?.result?.error).toBe('上游错误详情')
    })

    test('只有 onError 没有 onComplete 时也会落 failed', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId)
      runnerCalls[0]?.callbacks.onError('运行时错误')
      await settle()

      const updated = relays.getStewardRelay(relay.id)
      expect(updated?.status).toBe('failed')
      expect(updated?.result?.error).toBe('运行时错误')
    })

    test('resultErrors 非空时即使有文本也落 failed', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId)

      completeRun(runnerCalls[0], '看起来完成的输出', {
        resultSubtype: 'success',
        resultErrors: ['上游返回错误'],
      })
      await settle()

      const updated = relays.getStewardRelay(relay.id)
      expect(updated?.status).toBe('failed')
      expect(updated?.result?.error).toBe('上游返回错误')
    })

    test('超长结果摘要带准确截断元数据', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId)
      const longText = 'x'.repeat(2_000)

      completeRun(runnerCalls[0], longText)
      await settle()

      const updated = relays.getStewardRelay(relay.id)
      expect(updated?.result?.truncated).toBe(true)
      expect(updated?.result?.originalChars).toBe(2_000)
      expect(updated?.result?.summary?.length).toBe(1_501)
    })

    test('早于本轮开始的 assistant 文本被忽略', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId)
      const startedAt = runnerCalls[0]?.input.startedAt ?? relay.startedAt ?? 0

      runnerCalls[0]?.callbacks.onComplete([
        { id: 'm-old', role: 'assistant', content: '开始前的回答', createdAt: startedAt - 10 },
        { id: 'm-new', role: 'assistant', content: '本轮的最终回答', createdAt: startedAt + 10 },
      ], { resultSubtype: 'success' })
      await settle()

      expect(relays.getStewardRelay(relay.id)?.result?.summary).toBe('本轮的最终回答')
    })

    test('用户停止记为 cancelled 且不回传 IM', async () => {
      const { workspaceId } = await setupProject()
      const relay = withOrigin(
        { platform: 'wechat', chatId: 'chat-a' },
        () => createRelay(workspaceId),
      )

      completeRun(runnerCalls[0], '被中断的回答', { stoppedByUser: true })
      await settle()

      const updated = relays.getStewardRelay(relay.id)
      expect(updated?.status).toBe('cancelled')
      expect(updated?.result?.summary).toBeUndefined()
      expect(updated?.delivery?.status).toBe('not_required')
      expect(outboundCalls).toHaveLength(0)
    })

    test('超时后停止目标会话并落 failed', async () => {
      relays.setStewardRelayTimeoutForTests(20)
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId)

      await new Promise((resolve) => setTimeout(resolve, 120))

      const updated = relays.getStewardRelay(relay.id)
      expect(updated?.status).toBe('failed')
      expect(updated?.result?.error).toBe('执行超时')
      expect(stopCalls).toContain(relay.sessionId)
    })

    test('迟到的完成或失败回调不会覆盖已落定结果', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId)

      completeRun(runnerCalls[0], '最终结果')
      await settle()
      runnerCalls[0]?.callbacks.onError('迟到的错误')
      completeRun(runnerCalls[0], '重复回调')
      await settle()

      const updated = relays.getStewardRelay(relay.id)
      expect(updated?.status).toBe('completed')
      expect(updated?.result?.summary).toBe('最终结果')
      expect(outboundCalls).toHaveLength(0)
    })

    test('新建 relay 会话允许 Agent 自动标题覆盖初始标题；续派旧会话不改标题', async () => {
      const { workspaceId } = await setupProject()
      const first = createRelay(workspaceId)
      runnerCalls[0]?.callbacks.onTitleUpdated('构建问题排查')
      // 真实编排器会先持久化会话标题，再触发 onTitleUpdated 通知。
      sessions.updateAgentSessionMeta(first.sessionId, { title: '构建问题排查' })
      expect(relays.getStewardRelay(first.id)?.sessionTitle).toBe('构建问题排查')

      completeRun(runnerCalls[0], '完成')
      await settle()
      const second = createRelay(workspaceId, { assignmentId: first.assignmentId })
      runnerCalls[1]?.callbacks.onTitleUpdated('不应覆盖的标题')
      expect(relays.getStewardRelay(second.id)?.sessionTitle).toBe('构建问题排查')
    })
  })

  describe('来源快照与回传', () => {
    test('A/B 两个聊天的结果各自回到自己的聊天', async () => {
      const { workspaceId } = await setupProject()
      const relayA = withOrigin(
        { platform: 'wechat', chatId: 'chat-a', contextToken: 'token-a', connectionId: 'bot-a' },
        () => createRelay(workspaceId, { originSessionId: 'steward-a' }),
      )
      const relayB = withOrigin(
        { platform: 'feishu', chatId: 'chat-b', contextToken: 'token-b', connectionId: 'bot-b' },
        () => createRelay(workspaceId, { originSessionId: 'steward-b' }),
      )

      completeRun(runnerCalls[0], 'A 的结果')
      completeRun(runnerCalls[1], 'B 的结果')
      await settle()

      expect(outboundCalls).toHaveLength(2)
      const toA = outboundCalls.find((call) => call.chatId === 'chat-a')
      const toB = outboundCalls.find((call) => call.chatId === 'chat-b')
      expect(toA?.platform).toBe('wechat')
      expect(toA?.contextToken).toBe('token-a')
      expect(toA?.connectionId).toBe('bot-a')
      expect(toA?.text).toContain('A 的结果')
      expect(toB?.platform).toBe('feishu')
      expect(toB?.connectionId).toBe('bot-b')
      expect(toB?.text).toContain('B 的结果')
      expect(relayA.assignmentId).not.toBe(relayB.assignmentId)
    })

    test('钉钉 sessionWebhook 进入来源快照并传给 sender', async () => {
      const { workspaceId } = await setupProject()
      withOrigin(
        {
          platform: 'dingtalk',
          chatId: 'dt-chat',
          connectionId: 'ding-bot-1',
          sessionWebhook: 'https://oapi.dingtalk.test/session/abc',
        },
        () => createRelay(workspaceId),
      )

      completeRun(runnerCalls[0], '钉钉结果')
      await settle()

      expect(outboundCalls[0]?.platform).toBe('dingtalk')
      expect(outboundCalls[0]?.connectionId).toBe('ding-bot-1')
      expect(outboundCalls[0]?.sessionWebhook).toBe('https://oapi.dingtalk.test/session/abc')
    })

    test('Slack threadTs 进入来源快照并传给 sender', async () => {
      const { workspaceId } = await setupProject()
      withOrigin(
        { platform: 'slack', chatId: 'C-slack', connectionId: 'slack-bot-1', threadTs: '1712345678.1234' },
        () => createRelay(workspaceId),
      )

      completeRun(runnerCalls[0], 'Slack 结果')
      await settle()

      expect(outboundCalls[0]?.platform).toBe('slack')
      expect(outboundCalls[0]?.connectionId).toBe('slack-bot-1')
      expect(outboundCalls[0]?.threadTs).toBe('1712345678.1234')
    })

    test('IM run 之后的桌面 run 不会继承旧 IM 来源', async () => {
      const { workspaceId } = await setupProject()
      const imRelay = withOrigin(
        { platform: 'wechat', chatId: 'chat-im', contextToken: 'token-im' },
        () => createRelay(workspaceId),
      )
      completeRun(runnerCalls[0], 'IM 结果')
      await settle()

      const desktopRelay = createRelay(workspaceId, { assignmentId: imRelay.assignmentId })
      expect(desktopRelay.origin.platform).toBeUndefined()
      completeRun(runnerCalls[1], '桌面结果')
      await settle()

      // 只有 IM run 的结果回传；桌面 run 没有来源。
      expect(outboundCalls).toHaveLength(1)
      expect(outboundCalls[0]?.chatId).toBe('chat-im')
    })

    test('嵌套在 IM run 内的桌面 run 会显式清除旧来源', async () => {
      const { workspaceId } = await setupProject()
      const imRelay = withOrigin(
        { platform: 'wechat', chatId: 'chat-outer' },
        () => createRelay(workspaceId),
      )
      completeRun(runnerCalls[0], 'IM 结果')
      await settle()

      const desktopRelay = withOrigin(
        { platform: 'wechat', chatId: 'chat-outer' },
        () => origins.runWithBridgeOrigin(undefined, () =>
          createRelay(workspaceId, { assignmentId: imRelay.assignmentId })),
      )
      expect(desktopRelay.origin.platform).toBeUndefined()

      completeRun(runnerCalls[1], '桌面结果')
      await settle()
      expect(outboundCalls).toHaveLength(1)
      expect(outboundCalls[0]?.chatId).toBe('chat-outer')
    })

    test('同一 session 不同 run 的来源互不覆盖', async () => {
      const { workspaceId } = await setupProject()
      const first = withOrigin(
        { platform: 'wechat', chatId: 'chat-original', contextToken: 'token-original' },
        () => createRelay(workspaceId),
      )
      completeRun(runnerCalls[0], '第一轮结果')
      await settle()

      // 续派同一 assignment，但来自另一个聊天；创建时即固化各自快照。
      const second = withOrigin(
        { platform: 'wechat', chatId: 'chat-later', contextToken: 'token-later' },
        () => createRelay(workspaceId, { assignmentId: first.assignmentId }),
      )
      expect(second.sessionId).toBe(first.sessionId)

      completeRun(runnerCalls[1], '第二轮结果')
      await settle()

      expect(outboundCalls.find((call) => call.text.includes('第一轮结果'))?.chatId).toBe('chat-original')
      expect(outboundCalls.find((call) => call.text.includes('第二轮结果'))?.chatId).toBe('chat-later')
    })

    test('发送通道未注册时投递进入 failed outbox', async () => {
      setOutboundMode('unregistered')
      const { workspaceId } = await setupProject()
      const relay = withOrigin(
        { platform: 'wechat', chatId: 'chat-a' },
        () => createRelay(workspaceId),
      )

      completeRun(runnerCalls[0], '结果')
      await settle()

      const updated = relays.getStewardRelay(relay.id)
      expect(updated?.status).toBe('completed')
      expect(updated?.delivery?.status).toBe('failed')
      expect(updated?.delivery?.attempts).toBe(1)
      expect(updated?.delivery?.lastError).toContain('未注册发送通道')
      expect(updated?.deliveryError).toContain('未注册发送通道')
    })

    test('并发推进 outbox 同一 relay 只投递一次', async () => {
      const { workspaceId } = await setupProject()
      withOrigin(
        { platform: 'feishu', chatId: 'chat-concurrent' },
        () => createRelay(workspaceId),
      )

      completeRun(runnerCalls[0], '并发结果')
      await Promise.all([
        relays.processRelayDeliveryOutbox(),
        relays.processRelayDeliveryOutbox(),
        relays.processRelayDeliveryOutbox(),
        relays.processRelayDeliveryOutbox(),
      ])
      await settle()

      expect(outboundCalls).toHaveLength(1)
    })

    test('回传失败后由退避定时器自动重试成功', async () => {
      relays.setStewardRelayDeliveryRetryForTests(50)
      setOutboundMode('throw')
      const { workspaceId } = await setupProject()
      const relay = withOrigin(
        { platform: 'feishu', chatId: 'chat-auto-retry' },
        () => createRelay(workspaceId),
      )

      completeRun(runnerCalls[0], '自动重试结果')
      // 等待首次失败落 outbox；此时 nextAttemptAt 在 50ms 后。
      await new Promise((resolve) => setTimeout(resolve, 10))
      setOutboundMode('ok')
      // 不手动调用 process，只等待定时器触发。
      await new Promise((resolve) => setTimeout(resolve, 120))

      const updated = relays.getStewardRelay(relay.id)
      expect(updated?.delivery?.status).toBe('sent')
      expect(updated?.delivery?.attempts).toBe(2)
      expect(outboundCalls).toHaveLength(1)
    })

    test('回传达到最大重试次数后 note 不再声称会自动重试', async () => {
      setOutboundMode('unregistered')
      const { workspaceId } = await setupProject()
      const relay = withOrigin(
        { platform: 'wechat', chatId: 'chat-max-attempts' },
        () => createRelay(workspaceId),
      )
      completeRun(runnerCalls[0], '结果')
      await settle()

      const relayPath = configPaths.getStewardRelaysPath()
      const raw = JSON.parse(readFileSync(relayPath, 'utf-8')) as { relays: Array<Record<string, unknown>> }
      const record = raw.relays.find((item) => item.id === relay.id)
      record!.delivery = {
        status: 'failed',
        attempts: 5,
        lastAttemptAt: Date.now(),
        lastError: '未注册发送通道',
      }
      writeFileSync(relayPath, JSON.stringify(raw), 'utf-8')

      const dto = relays.getStewardRelayDto(relay.id)
      expect(dto?.note).toContain('已达上限')
      expect(dto?.note).not.toContain('自动重试')
    })

    test('回传失败后重试成功会更新 outbox 状态', async () => {
      // 放大退避，避免 settle/读取触发的自动推进干扰本次手动重试。
      relays.setStewardRelayDeliveryRetryForTests(60_000)
      setOutboundMode('throw')
      const { workspaceId } = await setupProject()
      const relay = withOrigin(
        { platform: 'feishu', chatId: 'chat-retry' },
        () => createRelay(workspaceId),
      )

      completeRun(runnerCalls[0], '重试结果')
      await settle()

      // 直接调整持久化状态，模拟退避到期；不经过 getStewardRelay 的 prune 自动推进。
      const relayPath = configPaths.getStewardRelaysPath()
      const raw = JSON.parse(readFileSync(relayPath, 'utf-8')) as { relays: Array<Record<string, unknown>> }
      const record = raw.relays.find((item) => item.id === relay.id)
      expect(record?.delivery).toMatchObject({ status: 'failed', attempts: 1 })
      ;(record!.delivery as Record<string, unknown>).nextAttemptAt = 0
      writeFileSync(relayPath, JSON.stringify(raw), 'utf-8')

      setOutboundMode('ok')
      await relays.processRelayDeliveryOutbox()

      const updated = relays.getStewardRelay(relay.id)
      expect(updated?.delivery?.status).toBe('sent')
      expect(updated?.delivery?.attempts).toBe(2)
      expect(updated?.deliveryError).toBeUndefined()
      expect(outboundCalls).toHaveLength(1)
    })
  })

  describe('幂等', () => {
    test('相同工具调用 ID + 相同参数返回已有 relay，不重复启动', async () => {
      const { workspaceId } = await setupProject()
      const first = createRelay(workspaceId, { toolCallId: 'call-1' })
      const second = createRelay(workspaceId, { toolCallId: 'call-1' })

      expect(second.id).toBe(first.id)
      expect(second.assignmentId).toBe(first.assignmentId)
      expect(runnerCalls).toHaveLength(1)
    })

    test('相同工具调用 ID + 不同参数明确报错', async () => {
      const { workspaceId } = await setupProject()
      createRelay(workspaceId, { toolCallId: 'call-1', message: '第一条' })
      expect(() => createRelay(workspaceId, { toolCallId: 'call-1', message: '第二条' })).toThrow('不同参数')
    })

    test('幂等键作用域是来源会话', async () => {
      const { workspaceId } = await setupProject()
      const first = createRelay(workspaceId, { toolCallId: 'call-1', originSessionId: 'steward-a' })
      const second = createRelay(workspaceId, { toolCallId: 'call-1', originSessionId: 'steward-b' })
      expect(second.id).not.toBe(first.id)
      expect(runnerCalls).toHaveLength(2)
    })
  })

  describe('配置可见性与脱敏 DTO', () => {
    test('停用管家后不再返回中继', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId)

      steward.disableSteward()

      expect(relays.listStewardRelays()).toHaveLength(0)
      expect(relays.getStewardRelay(relay.id)).toBeUndefined()
    })

    test('项目移出管辖范围后不再返回中继', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId)

      steward.updateStewardConfig({ scope: 'selected', workspaceIds: [] })

      expect(relays.listStewardRelays()).toHaveLength(0)
      expect(relays.getStewardRelay(relay.id)).toBeUndefined()
    })

    test('跨管家会话读取隔离：list/get 只返回本会话发起的中继', async () => {
      const { workspaceId } = await setupProject()
      const relayA = createRelay(workspaceId, { originSessionId: 'steward-a' })
      const relayB = createRelay(workspaceId, { originSessionId: 'steward-b' })

      const listA = relays.listStewardRelays({ originSessionId: 'steward-a' })
      const listB = relays.listStewardRelays({ originSessionId: 'steward-b' })
      expect(listA.map((relay) => relay.id)).toEqual([relayA.id])
      expect(listB.map((relay) => relay.id)).toEqual([relayB.id])

      expect(relays.getStewardRelay(relayB.id, 'steward-a')).toBeUndefined()
      expect(relays.getStewardRelayDto(relayB.id, 'steward-a')).toBeUndefined()
      expect(relays.getStewardRelay(relayA.id, 'steward-a')?.id).toBe(relayA.id)
      // 旧单参调用保持兼容
      expect(relays.getStewardRelay(relayA.id)?.id).toBe(relayA.id)
    })

    test('DTO 不包含 origin / contextToken / sessionWebhook / 完整消息', async () => {
      const { workspaceId } = await setupProject()
      const relay = withOrigin(
        {
          platform: 'dingtalk',
          chatId: 'chat-secret',
          contextToken: 'secret-token',
          connectionId: 'secret-connection',
          sessionWebhook: 'https://secret.webhook',
        },
        () => createRelay(workspaceId, { message: '很长的原始用户消息' }),
      )

      const dto = relays.getStewardRelayDto(relay.id)
      if (!dto) throw new Error('DTO 不应为空')
      const serialized = JSON.stringify(dto)
      expect(serialized).not.toContain('secret-token')
      expect(serialized).not.toContain('secret-connection')
      expect(serialized).not.toContain('secret.webhook')
      expect(serialized).not.toContain('很长的原始用户消息')
      expect(serialized).not.toContain('origin')
      expect(dto.assignmentId).toBe(relay.assignmentId)
      expect(dto.delivery.status).toBe('not_required')
    })
  })

  describe('prune 与保留策略', () => {
    test('目标会话归档时先停止运行再落 cancelled', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId)
      sessions.updateAgentSessionMeta(relay.sessionId, { archived: true })

      const listed = relays.listStewardRelays()
      expect(listed).toHaveLength(1)
      expect(listed[0]?.status).toBe('cancelled')
      expect(listed[0]?.result?.error).toContain('目标会话已归档')
      expect(stopCalls).toContain(relay.sessionId)
    })

    test('损坏 origin 的 relay 记录被忽略且不抛错', async () => {
      const { workspaceId } = await setupProject()
      const base = {
        id: 'broken',
        assignmentId: 'assignment',
        workspaceId,
        sessionId: 'session',
        sessionTitle: '标题',
        message: '消息',
        status: 'completed',
        createdAt: 1,
        updatedAt: 1,
        completedAt: 1,
      }
      const relayPath = configPaths.getStewardRelaysPath()
      mkdirSync(dirname(relayPath), { recursive: true })
      writeFileSync(relayPath, JSON.stringify({
        version: 3,
        relays: [
          { ...base, id: 'null-origin', origin: null },
          { ...base, id: 'array-origin', origin: [] },
          { ...base, id: 'missing-session-origin', origin: {} },
          { ...base, id: 'numeric-session-origin', origin: { sessionId: 1 } },
          { ...base, id: 'blank-session-origin', origin: { sessionId: '   ' } },
          { ...base, id: 'bad-title', sessionTitle: 123 },
          { ...base, id: 'bad-error', error: {} },
          { ...base, id: 'bad-result', result: [] },
          { ...base, id: 'bad-delivery', delivery: { status: 'weird', attempts: 0 } },
          { ...base, id: 'bad-attempts', delivery: { status: 'failed', attempts: -1 } },
          { ...base, id: '   ', origin: { sessionId: 'steward-session' } },
        ],
      }), 'utf-8')

      expect(() => relays.listStewardRelays()).not.toThrow()
      expect(relays.listStewardRelays()).toEqual([])
    })

    test('旧 completed/failed/deliveryError 记录升级后可读且不突发补发', async () => {
      setOutboundMode('unregistered')
      const { workspaceId } = await setupProject()
      const now = Date.now()
      const base = {
        workspaceId,
        sessionId: 'missing-session',
        sessionTitle: '旧记录',
        origin: { sessionId: 'steward-session', platform: 'wechat', chatId: 'legacy-chat' },
        message: '旧任务',
        createdAt: now - 10_000,
        updatedAt: now - 9_000,
        completedAt: now - 9_000,
      }
      const relayPath = configPaths.getStewardRelaysPath()
      mkdirSync(dirname(relayPath), { recursive: true })
      writeFileSync(relayPath, JSON.stringify({
        version: 3,
        relays: [
          { ...base, id: 'legacy-completed', assignmentId: 'a1', status: 'completed', resultSummary: '旧完成结果' },
          { ...base, id: 'legacy-failed', assignmentId: 'a2', status: 'failed', error: '旧失败原因', deliveryError: '回传失败 token=secret-legacy https://secret.example' },
          { ...base, id: 'legacy-cancelled', assignmentId: 'a3', status: 'cancelled', deliveryError: '旧取消回传错误' },
        ],
      }), 'utf-8')

      const records = relays.listStewardRelays()
      const completed = records.find((relay) => relay.id === 'legacy-completed')
      expect(completed?.result?.summary).toBe('旧完成结果')
      expect(completed?.result?.completedAt).toBe(now - 9_000)
      expect(completed?.delivery?.status).toBe('not_required')

      const failed = records.find((relay) => relay.id === 'legacy-failed')
      expect(failed?.result?.error).toBe('旧失败原因')
      expect(failed?.delivery?.status).toBe('failed')
      expect(failed?.delivery?.lastError).not.toContain('secret-legacy')
      expect(failed?.delivery?.lastError).not.toContain('secret.example')

      const cancelled = records.find((relay) => relay.id === 'legacy-cancelled')
      expect(cancelled?.delivery?.status).toBe('not_required')

      // 旧 completed/failed 没有 deliveryError 时不会自动变成 pending。
      expect(completed?.delivery?.attempts).toBe(0)

      // 非法 status / 时间戳记录被忽略。
      writeFileSync(relayPath, JSON.stringify({
        version: 3,
        relays: [
          { ...base, id: 'bad-status', assignmentId: 'a4', status: 'weird' },
          { ...base, id: 'bad-time', assignmentId: 'a5', status: 'completed', createdAt: 'yesterday' },
        ],
      }), 'utf-8')
      expect(() => relays.listStewardRelays()).not.toThrow()
      expect(relays.listStewardRelays()).toEqual([])
    })

    test('cancelled 即使遗留 pending delivery 也不会发送或排重试', async () => {
      const { workspaceId } = await setupProject()
      const now = Date.now()
      const relayPath = configPaths.getStewardRelaysPath()
      mkdirSync(dirname(relayPath), { recursive: true })
      writeFileSync(relayPath, JSON.stringify({
        version: 3,
        relays: [{
          id: 'cancelled-pending',
          assignmentId: 'cancelled-assignment',
          workspaceId,
          sessionId: 'missing-session',
          sessionTitle: '取消任务',
          origin: { sessionId: 'steward-session', platform: 'wechat', chatId: 'chat-cancel' },
          message: '任务',
          status: 'cancelled',
          createdAt: now,
          updatedAt: now,
          completedAt: now,
          delivery: { status: 'pending', attempts: 0 },
        }],
      }), 'utf-8')

      await relays.processRelayDeliveryOutbox()
      await new Promise((resolve) => setTimeout(resolve, 30))

      expect(outboundCalls).toHaveLength(0)
      expect(relays.getStewardRelay('cancelled-pending')?.delivery?.status).toBe('not_required')
    })

    test('目标会话删除后保留 assignment 历史，续派会新建而不是回退旧记录', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId)
      completeRun(runnerCalls[0], '已完成')
      await settle()

      sessions.deleteAgentSession(relay.sessionId)

      const listed = relays.listStewardRelays()
      expect(listed).toHaveLength(1)
      expect(listed[0]?.sessionId).toBe(relay.sessionId)

      const next = createRelay(workspaceId)
      expect(next.sessionId).not.toBe(relay.sessionId)
      expect(next.assignmentId).not.toBe(relay.assignmentId)
    })

    test('重启后遗留的 running 标记为失败且幂等', async () => {
      const { workspaceId } = await setupProject()
      const session = sessions.createAgentSession('上次运行的会话', 'test-channel', workspaceId)
      const now = Date.now()
      const relayPath = configPaths.getStewardRelaysPath()
      mkdirSync(dirname(relayPath), { recursive: true })
      writeFileSync(relayPath, JSON.stringify({
        version: 3,
        relays: [{
          id: 'relay-from-previous-boot',
          assignmentId: 'assignment-from-previous-boot',
          workspaceId,
          sessionId: session.id,
          sessionTitle: session.title,
          origin: { sessionId: 'steward-session' },
          message: '上一个进程的任务',
          status: 'running',
          startedAt: now - 1_000,
          runOwnerId: 'previous-boot',
          createdAt: now - 1_000,
          updatedAt: now - 1_000,
        }],
      }), 'utf-8')

      const first = relays.listStewardRelays()
      expect(first).toHaveLength(1)
      expect(first[0]?.status).toBe('failed')
      expect(first[0]?.result?.error).toContain('重启')

      const completedAt = first[0]?.completedAt
      const second = relays.listStewardRelays()
      expect(second[0]?.status).toBe('failed')
      expect(second[0]?.completedAt).toBe(completedAt)
    })

    test('终态记录超过 30 天后被清理，但会话 assignment 元数据保留', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId)
      completeRun(runnerCalls[0], '已完成')
      await settle()

      const relayPath = configPaths.getStewardRelaysPath()
      const raw = JSON.parse(readFileSync(relayPath, 'utf-8')) as { relays: Array<Record<string, unknown>> }
      const stale = Date.now() - 31 * 86_400_000
      for (const record of raw.relays) {
        record.updatedAt = stale
        record.completedAt = stale
      }
      writeFileSync(relayPath, JSON.stringify(raw), 'utf-8')

      expect(relays.listStewardRelays()).toHaveLength(0)
      expect(sessions.getAgentSessionMeta(relay.sessionId)?.sourceStewardAssignmentId).toBe(relay.assignmentId)
    })

    test('本进程中超时的 running 记录在 prune 中先落失败终态再停止', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId)
      const relayPath = configPaths.getStewardRelaysPath()
      const raw = JSON.parse(readFileSync(relayPath, 'utf-8')) as {
        relays: Array<Record<string, unknown>>
      }
      const stale = Date.now() - 3 * 60 * 60 * 1000
      for (const record of raw.relays) {
        record.startedAt = stale
        record.createdAt = stale
        record.updatedAt = stale
      }
      writeFileSync(relayPath, JSON.stringify(raw), 'utf-8')

      const listed = relays.listStewardRelays()
      expect(listed[0]?.status).toBe('failed')
      expect(listed[0]?.result?.error).toBe('执行超时')
      expect(stopCalls).toContain(relay.sessionId)
    })
  })

  describe('SDK 格式持久化兼容', () => {
    function appendSdkAssistant(sessionId: string, text: string, createdAt: number): void {
      sessions.appendSDKMessages(sessionId, [{
        type: 'assistant',
        uuid: `sdk-${Math.random().toString(36).slice(2)}`,
        session_id: sessionId,
        parent_tool_use_id: null,
        message: { role: 'assistant', content: [{ type: 'text', text }] },
        _createdAt: createdAt,
      } as unknown as SDKMessage])
    }

    test('Given 目标会话以 SDK 格式回答 When 用真实读回的消息完成 Then 摘要取到本轮答案', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId)
      const startedAt = relay.startedAt ?? Date.now()
      appendSdkAssistant(relay.sessionId, '上一轮的旧答案', startedAt - 5_000)
      appendSdkAssistant(relay.sessionId, '文件列表：a.ts、b.ts、c.ts', startedAt + 5_000)

      const call = runnerCalls[0]
      if (!call) throw new Error('runner 尚未被调用')
      call.callbacks.onComplete(sessions.getAgentSessionMessages(relay.sessionId), {
        startedAt,
        resultSubtype: 'success',
      })
      await settle()

      const updated = relays.getStewardRelay(relay.id)
      expect(updated?.status).toBe('completed')
      expect(updated?.result?.summary).toBe('文件列表：a.ts、b.ts、c.ts')
    })
  })

  describe('Super Agent 并行、取消与 Watchdog', () => {
    test('Given 同项目存在运行中任务 When 传 sessionMode="new" Then 创建新 Worker 并支持并行执行', async () => {
      const { workspaceId } = await setupProject()
      const first = createRelay(workspaceId, { message: '修 Bug A' })
      const second = createRelay(workspaceId, { message: '审 PR B', sessionMode: 'new' })

      expect(second.sessionId).not.toBe(first.sessionId)
      expect(second.assignmentId).not.toBe(first.assignmentId)
      expect(runnerCalls).toHaveLength(2)

      // sessionMode="new" 与 assignmentId 互斥
      expect(() => createRelay(workspaceId, {
        assignmentId: first.assignmentId,
        sessionMode: 'new',
      })).toThrow('不能与 assignmentId 同时传入')
    })

    test('Given 运行中转发 When cancelStewardRelay Then 落 cancelled 并停止目标会话', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId, { originSessionId: 'steward-origin' })

      const { relay: cancelled, alreadySettled } = relays.cancelStewardRelay(
        relay.id,
        'steward-origin',
        '手动中止',
      )
      expect(alreadySettled).toBe(false)
      expect(cancelled.status).toBe('cancelled')
      expect(cancelled.result?.error).toBe('手动中止')
      expect(stopCalls).toContain(relay.sessionId)

      // 迟到的 onComplete 不能把 cancelled 改回 completed
      completeRun(runnerCalls[0], '迟到结果')
      await settle()
      expect(relays.getStewardRelay(relay.id, 'steward-origin')?.status).toBe('cancelled')
    })

    test('Given Watchdog 阈值与孤儿运行态 When 巡检 Then 准确分级健康度并回收静默失踪的 Worker', async () => {
      const { workspaceId } = await setupProject()
      relays.setStewardRelayWatchdogForTests({ slowMs: 1_000, stalledMs: 5_000, orphanGraceMs: 1 })
      expect(relays.classifyRelayHealth(500)).toBe('healthy')
      expect(relays.classifyRelayHealth(2_000)).toBe('slow')
      expect(relays.classifyRelayHealth(6_000)).toBe('stalled')

      const relay = createRelay(workspaceId, { originSessionId: 'steward-origin' })
      // 第一次巡检观察到目标会话真实忙碌
      busySessionIds.add(relay.sessionId)
      expect(relays.runStewardRelayWatchdogSweep()).toBe(0)

      // 模拟后台进程静默退出且未触发 onComplete
      busySessionIds.delete(relay.sessionId)
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(relays.runStewardRelayWatchdogSweep()).toBe(1)

      const recovered = relays.getStewardRelay(relay.id, 'steward-origin')
      expect(recovered?.status).toBe('failed')
      expect(recovered?.result?.error).toContain('监控自动回收')
    })

    test('Given 转发完成 When 落终态 Then 触发脱敏的 onStewardRelaySettled 通知', async () => {
      const events = await import('./steward-events')
      const received: Array<{ relayId: string; status: string }> = []
      const unsubscribe = events.onStewardRelaySettled((dto) => {
        received.push({ relayId: dto.relayId, status: dto.status })
        // 脱敏投影绝不暴露 origin 敏感字段
        expect('origin' in dto).toBe(false)
      })
      try {
        const { workspaceId } = await setupProject()
        const relay = createRelay(workspaceId)
        completeRun(runnerCalls[0], '已完成检查')
        await settle()

        expect(received).toEqual([{ relayId: relay.id, status: 'completed' }])
      } finally {
        unsubscribe()
      }
    })
  })

  describe('长错误脱敏与列表性能回归', () => {
    test('Given 50 条 failed 长错误记录 When 列出 DTO Then 耗时合理且结果正确', async () => {
      const { workspaceId } = await setupProject()
      const now = Date.now()
      const records = Array.from({ length: 50 }, (_, index) => ({
        id: `failed-long-${index}`,
        assignmentId: `assignment-${index}`,
        workspaceId,
        sessionId: `missing-session-${index}`,
        sessionTitle: 't'.repeat(300),
        // 带 IM 来源：normalizeRelayRecord 才会保留并脱敏 delivery.lastError；
        // attempts 已达上限，避免 outbox 在列出时真的发送或排定时器。
        origin: { sessionId: 'steward-session', platform: 'wechat', chatId: 'chat-long' },
        message: '任务',
        status: 'failed',
        createdAt: now - index,
        updatedAt: now - index,
        completedAt: now - index,
        result: {
          outcome: 'failed',
          error: 'e'.repeat(3_000),
          truncated: false,
          originalChars: 3_000,
          messageCount: 0,
          completedAt: now - index,
        },
        delivery: { status: 'failed', attempts: 5, lastError: 'd'.repeat(2_000) },
      }))
      const relayPath = configPaths.getStewardRelaysPath()
      mkdirSync(dirname(relayPath), { recursive: true })
      writeFileSync(relayPath, JSON.stringify({ version: 3, relays: records }), 'utf-8')

      const startedAt = performance.now()
      const dtos = relays.listStewardRelayDtos({ originSessionId: 'steward-session', limit: 50 })
      const elapsed = performance.now() - startedAt

      expect(dtos).toHaveLength(50)
      expect(elapsed).toBeLessThan(1_000)
      for (const dto of dtos) {
        expect(dto.result?.error).toBe(`${'e'.repeat(500)}…`)
        expect(dto.delivery.lastError).toBe(`${'d'.repeat(300)}…`)
      }
    })

    test('Given 短错误含凭证与回传链接 When 列出 DTO Then 仍按原规则脱敏且不截断正常文本', async () => {
      const { workspaceId } = await setupProject()
      const now = Date.now()
      const relayPath = configPaths.getStewardRelaysPath()
      mkdirSync(dirname(relayPath), { recursive: true })
      writeFileSync(relayPath, JSON.stringify({
        version: 3,
        relays: [{
          id: 'short-secret-error',
          assignmentId: 'assignment-short',
          workspaceId,
          sessionId: 'missing-session',
          sessionTitle: '短错误任务',
          origin: { sessionId: 'steward-session', platform: 'wechat', chatId: 'chat-short' },
          message: '任务',
          status: 'failed',
          createdAt: now,
          updatedAt: now,
          completedAt: now,
          result: {
            outcome: 'failed',
            error: '执行失败 token=secret-short-123',
            truncated: false,
            originalChars: 0,
            messageCount: 0,
            completedAt: now,
          },
          delivery: {
            status: 'failed',
            attempts: 5,
            lastError: '回传失败 refresh_token=secret-delivery-456 https://secret.example/hook',
          },
        }],
      }), 'utf-8')

      const dto = relays.listStewardRelayDtos({ originSessionId: 'steward-session' })
        .find((item) => item.relayId === 'short-secret-error')
      if (!dto) throw new Error('DTO 不应为空')
      expect(dto.result?.error).toBe('执行失败 token=[REDACTED]')
      expect(dto.result?.error).not.toContain('secret-short-123')
      expect(dto.delivery.lastError).toBe('回传失败 refresh_token=[REDACTED] [已隐藏链接]')
      expect(dto.delivery.lastError).not.toContain('secret-delivery-456')
      expect(dto.delivery.lastError).not.toContain('secret.example')
    })
  })

  describe('Phase 1：派出执行模式继承与多轮委派终态聚合', () => {
    interface DelegateToolDef {
      name: string
      execute: (params: unknown, context: { toolCallId: string }) => Promise<{
        content: Array<{ type: string; text: string }>
      }>
    }

    function getTool(tools: unknown[], name: string): DelegateToolDef {
      const found = (tools as Array<{
        name: string
        execute: (params: unknown, context: { toolCallId: string }) => Promise<{
          content: Array<{ type: string; text: string }>
        }>
      }>).find((tool) => tool.name === name)
      if (!found) throw new Error(`Tool not found: ${name}`)
      return {
        name: found.name,
        execute: (params, context) => found.execute(params, context),
      }
    }

    function parseToolPayload(result: { content: Array<{ type: string; text: string }> }): Record<string, unknown> {
      return JSON.parse(result.content[0]!.text) as Record<string, unknown>
    }

    /** 让目标转发会话派发一个运行中的子委派，返回子会话与委派 ID。 */
    async function delegateChildFromRelay(
      relaySessionId: string,
      workspaceId: string,
      toolCallId: string,
    ): Promise<{ delegationId: string; childSessionId: string }> {
      const channelMgr = await import('./channel-manager')
      const channelId = channelMgr.listChannels()[0]?.id
      if (!channelId) throw new Error('缺少可用渠道')
      const { buildPiCollaborationTools } = await import('./agent-collaboration-tools')
      const tools = buildPiCollaborationTools({
        sessionId: relaySessionId,
        channelId,
        workspaceId,
      })
      const delegateTool = getTool(tools, 'mcp__collaboration__delegate_agent')
      const payload = parseToolPayload(await delegateTool.execute({
        title: '子任务',
        task: '在后台执行子任务',
      }, { toolCallId }))
      const delegation = payload.delegation as { delegationId: string; childSessionId: string }
      return { delegationId: delegation.delegationId, childSessionId: delegation.childSessionId }
    }

    /** 等待条件成立，避免依赖固定时长的 sleep。 */
    async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
      const deadline = Date.now() + timeoutMs
      while (!predicate()) {
        if (Date.now() >= deadline) throw new Error('waitFor 等待条件超时')
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
    }

    test('Given 来源智能会话配置协同模式 When 新建派出会话 Then 目标会话继承 delegationPolicy 且 relay 与 DTO 记录 executionMode', async () => {
      const { workspaceId } = await setupProject()
      const origin = sessions.createAgentSession('智能会话', 'test-channel', workspaceId)
      const policy = { executionMode: 'collaboration' as const, mode: 'default' as const }
      sessions.updateAgentSessionMeta(origin.id, { delegationPolicy: policy })

      const relay = createRelay(workspaceId, { originSessionId: origin.id })

      expect(relay.executionMode).toBe('collaboration')
      expect(relays.getStewardRelayDto(relay.id)?.executionMode).toBe('collaboration')
      expect(sessions.getAgentSessionMeta(relay.sessionId)?.delegationPolicy).toEqual(policy)
    })

    test('Given 智能会话切回标准模式 When 续派已有 assignmentId Then 目标会话 delegationPolicy 同步清空', async () => {
      const { workspaceId } = await setupProject()
      const origin = sessions.createAgentSession('智能会话', 'test-channel', workspaceId)
      const policy = { executionMode: 'collaboration' as const, mode: 'default' as const }

      // 标准模式来源：目标会话无策略，relay 记录 standard
      const first = createRelay(workspaceId, { originSessionId: origin.id })
      expect(first.executionMode).toBe('standard')
      expect(sessions.getAgentSessionMeta(first.sessionId)?.delegationPolicy).toBeUndefined()
      completeRun(runnerCalls[0], '首轮完成')
      await settle()

      // 来源切到协同模式后续派：目标会话同步继承
      sessions.updateAgentSessionMeta(origin.id, { delegationPolicy: policy })
      const second = createRelay(workspaceId, { originSessionId: origin.id, assignmentId: first.assignmentId })
      expect(second.sessionId).toBe(first.sessionId)
      expect(second.executionMode).toBe('collaboration')
      expect(sessions.getAgentSessionMeta(first.sessionId)?.delegationPolicy).toEqual(policy)
      completeRun(runnerCalls[1], '次轮完成')
      await settle()

      // 来源切回标准模式：续派时清空目标会话策略
      sessions.updateAgentSessionMeta(origin.id, { delegationPolicy: undefined })
      const third = createRelay(workspaceId, { originSessionId: origin.id })
      expect(third.sessionId).toBe(first.sessionId)
      expect(third.executionMode).toBe('standard')
      expect(sessions.getAgentSessionMeta(first.sessionId)?.delegationPolicy).toBeUndefined()
    })

    test('Given 目标会话首轮结束但仍有运行中子委派 When 后续轮次收敛 Then 不提前落终态并提取最新 assistant 回复', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId, { originSessionId: 'steward-origin' })
      const child = await delegateChildFromRelay(relay.sessionId, workspaceId, 'call-converge-1')

      // 首轮结束：子委派仍在运行，relay 保持 running 等待收敛
      completeRun(runnerCalls[0], '已派发子任务，等待子代理结果')
      await settle()
      expect(relays.getStewardRelay(relay.id, 'steward-origin')?.status).toBe('running')
      expect(relays.getStewardRelay(relay.id, 'steward-origin')?.result).toBeUndefined()

      // 子代理完成 -> 调度自动唤醒（waker 返回 true 视为成功入队并消费唤醒事件）
      const wakes: Array<{ sessionId: string; message: string }> = []
      registry.setCoordinatorWaker((request) => {
        wakes.push(request)
        return true
      })
      try {
        completeRun(runnerCalls[1], '子任务完成：已修复构建')
        await waitFor(() => wakes.some((item) => item.sessionId === relay.sessionId))

        // 模拟自动唤醒后的后续轮次结束：通过注册表观察者分发，收敛后正式落终态
        registry.notifySessionRunEndedObservers(relay.sessionId, [freshMessage('最终汇总：子任务已完成并验证')], {
          resultSubtype: 'success',
        })
        await settle()

        const settled = relays.getStewardRelay(relay.id, 'steward-origin')
        expect(settled?.status).toBe('completed')
        expect(settled?.result?.summary).toBe('最终汇总：子任务已完成并验证')
        expect(child.childSessionId).toBeTruthy()
      } finally {
        registry.setCoordinatorWaker(() => false)
        const collab = await import('./agent-collaboration-tools')
        collab.stopAllDelegationsForParent(relay.sessionId)
      }
    }, 15_000)

    test('Given 目标会话处于子委派等待中 When Watchdog 巡检 Then 不误判为孤儿任务', async () => {
      const { workspaceId } = await setupProject()
      relays.setStewardRelayWatchdogForTests({ slowMs: 1_000, stalledMs: 5_000, orphanGraceMs: 1 })
      const relay = createRelay(workspaceId, { originSessionId: 'steward-origin' })
      await delegateChildFromRelay(relay.sessionId, workspaceId, 'call-watchdog-1')

      completeRun(runnerCalls[0], '已派发子任务')
      await settle()
      expect(relays.getStewardRelay(relay.id, 'steward-origin')?.status).toBe('running')

      // 第一次巡检观察到会话忙碌，进入孤儿候选（即使会话已空闲，子委派未收敛仍视为活跃）
      busySessionIds.add(relay.sessionId)
      expect(relays.runStewardRelayWatchdogSweep()).toBe(0)
      busySessionIds.delete(relay.sessionId)
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(relays.runStewardRelayWatchdogSweep()).toBe(0)
      expect(relays.getStewardRelay(relay.id, 'steward-origin')?.status).toBe('running')

      const collab = await import('./agent-collaboration-tools')
      collab.stopAllDelegationsForParent(relay.sessionId)
    })

    test('Given 目标会话名下有运行中子委派 When 取消 relay Then 级联停止子委派', async () => {
      const { workspaceId } = await setupProject()
      const relay = createRelay(workspaceId, { originSessionId: 'steward-origin' })
      const child = await delegateChildFromRelay(relay.sessionId, workspaceId, 'call-cancel-1')

      const { relay: cancelled } = relays.cancelStewardRelay(relay.id, 'steward-origin', '手动中止')
      expect(cancelled.status).toBe('cancelled')
      expect(stopCalls).toContain(relay.sessionId)
      expect(stopCalls).toContain(child.childSessionId)
      expect(sessions.getAgentSessionMeta(child.childSessionId)?.delegationStatus).toBe('cancelled')
    })
  })

  describe('Phase 2：Worker 群聊消息、按场景智能唤醒与实时纠偏', () => {
    interface StewardWakeRequest {
      sessionId: string
      message: string
      internalTurn?: { kind: string; label?: string }
    }

    let wakes: StewardWakeRequest[]
    let activeOriginIds: Set<string>
    let steerCalls: Array<{ sessionId: string; message: string; interrupt?: boolean }>
    let workerEvents: StewardWorkerMessageEvent[]
    let unsubscribeWorkerEvents: (() => void) | null = null

    beforeEach(async () => {
      wakes = []
      activeOriginIds = new Set()
      steerCalls = []
      workerEvents = []
      registry.setCoordinatorWaker((request) => {
        wakes.push({ sessionId: request.sessionId, message: request.message, internalTurn: request.internalTurn })
        return true
      })
      registry.setSessionActivityChecker((sessionId) => activeOriginIds.has(sessionId))
      registry.setAgentSteerer(async (sessionId, message, opts) => {
        steerCalls.push({ sessionId, message, interrupt: opts?.interrupt })
      })
      const stewardEvents = await import('./steward-events')
      unsubscribeWorkerEvents = stewardEvents.onStewardWorkerMessage((event) => {
        workerEvents.push(event)
      })
    })

    afterEach(() => {
      unsubscribeWorkerEvents?.()
      unsubscribeWorkerEvents = null
      registry.setCoordinatorWaker(() => false)
      registry.setSessionActivityChecker(() => false)
      registry.setAgentSteerer(async () => {})
    })

    /** 创建真实来源智能会话（带会话元数据），使 Worker 群聊消息能写入其 JSONL。 */
    async function setupOrigin(): Promise<{ workspaceId: string; originSessionId: string }> {
      const { workspaceId } = await setupProject()
      const stewardWorkspace = manager.getStewardWorkspace()
      if (!stewardWorkspace) throw new Error('智能会话工作区未初始化')
      const origin = sessions.createAgentSession('智能会话', 'test-channel', stewardWorkspace.id)
      return { workspaceId, originSessionId: origin.id }
    }

    function readOriginWorkerMessages(originSessionId: string): Array<Record<string, unknown>> {
      const filePath = configPaths.getAgentSessionMessagesPath(originSessionId)
      const raw = readFileSync(filePath, 'utf-8')
      return raw
        .trim()
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((record) => record.subtype === 'steward_worker_message')
    }

    test('Given 单个派发任务正常完成 When 落终态 Then 追加群聊消息到来源会话 JSONL 并推送事件但不唤醒', async () => {
      const { workspaceId, originSessionId } = await setupOrigin()
      const relay = createRelay(workspaceId, { originSessionId })
      completeRun(runnerCalls[0], '已完成：构建通过')
      await settle()

      const messages = readOriginWorkerMessages(originSessionId)
      expect(messages).toHaveLength(1)
      const workerMessage = messages[0]!
      expect(workerMessage.message).toBe('已完成：构建通过')
      expect(typeof workerMessage.uuid).toBe('string')
      expect(workerMessage.summary).toBe('已完成：构建通过')
      const payload = workerMessage.stewardWorker as Record<string, unknown>
      expect(payload).toMatchObject({
        relayId: relay.id,
        assignmentId: relay.assignmentId,
        workspaceId,
        workspaceName: '测试项目',
        sessionId: relay.sessionId,
        sessionTitle: relay.sessionTitle,
        messageKind: 'result',
        summary: '已完成：构建通过',
      })
      expect(typeof payload.elapsedMs).toBe('number')

      expect(workerEvents).toHaveLength(1)
      expect(workerEvents[0]?.originSessionId).toBe(originSessionId)
      expect(workerEvents[0]?.message.subtype).toBe('steward_worker_message')
      expect(workerEvents[0]?.message.uuid).toBe(workerMessage.uuid)
      expect(workerEvents[0]?.message.message).toBe('已完成：构建通过')

      // 单任务正常完成默认静默：写入未读群聊缓冲，但不调度唤醒。
      expect(relays.peekUnreadStewardWorkerMessages(originSessionId)).toHaveLength(1)
      expect(relays.peekUnreadStewardWorkerMessages(originSessionId)[0]?.uuid).toBe(workerMessage.uuid)
      relays.notifyStewardOriginRunEnded(originSessionId)
      expect(wakes).toHaveLength(0)
    })

    test('Given 派发任务失败 When 落终态 Then 写入 error 群聊消息并必唤醒智能会话', async () => {
      const { workspaceId, originSessionId } = await setupOrigin()
      const relay = createRelay(workspaceId, { originSessionId })
      completeRun(runnerCalls[0], '中途有输出', { resultSubtype: 'error_max_turns' })
      await settle()

      const messages = readOriginWorkerMessages(originSessionId)
      expect(messages).toHaveLength(1)
      const payload = messages[0]?.stewardWorker as Record<string, unknown>
      expect(payload.messageKind).toBe('error')
      expect(messages[0]?.message).toContain('执行异常结束')

      relays.notifyStewardOriginRunEnded(originSessionId)
      expect(wakes).toHaveLength(1)
      expect(wakes[0]?.sessionId).toBe(originSessionId)
      expect(wakes[0]?.message).toContain('(relay_failed)')
      expect(wakes[0]?.message).toContain(relay.sessionTitle)
      expect(wakes[0]?.internalTurn).toEqual({ kind: 'steward_wake', label: '派出项目会话异步事件' })
    })

    test('Given 同来源并发多路派发 When 全部收敛 Then 仅最后一路完成后唤醒汇总', async () => {
      const { workspaceId, originSessionId } = await setupOrigin()
      const first = createRelay(workspaceId, { originSessionId })
      const second = createRelay(workspaceId, { originSessionId, sessionMode: 'new' })
      expect(second.sessionId).not.toBe(first.sessionId)

      completeRun(runnerCalls[0], '任务一完成')
      await settle()
      relays.notifyStewardOriginRunEnded(originSessionId)
      expect(wakes).toHaveLength(0)
      expect(workerEvents).toHaveLength(1)

      completeRun(runnerCalls[1], '任务二完成')
      await settle()
      relays.notifyStewardOriginRunEnded(originSessionId)
      expect(wakes).toHaveLength(1)
      expect(wakes[0]?.message).toContain('(multi_batch_converged)')
      expect(wakes[0]?.message).toContain(second.sessionTitle)
      expect(readOriginWorkerMessages(originSessionId)).toHaveLength(2)
    })

    test('Given 智能会话正在执行 When 派发触发唤醒 Then 先缓冲并在本轮结束后刷出', async () => {
      const { workspaceId, originSessionId } = await setupOrigin()
      activeOriginIds.add(originSessionId)
      const relay = createRelay(workspaceId, { originSessionId })
      completeRun(runnerCalls[0], '部分输出', { resultSubtype: 'error_tool' })
      await settle()

      // 会话仍在执行：本轮结束通知只保留缓冲，不派发唤醒。
      relays.notifyStewardOriginRunEnded(originSessionId)
      expect(wakes).toHaveLength(0)

      // 会话空闲后同一缓冲立即刷出。
      activeOriginIds.delete(originSessionId)
      relays.notifyStewardOriginRunEnded(originSessionId)
      expect(wakes).toHaveLength(1)
      expect(wakes[0]?.message).toContain(relay.sessionTitle)
    })

    test('Given 用户主动停止智能会话 When 期间产生唤醒 Then 拦截且仅在下轮开始后复位', async () => {
      const { workspaceId, originSessionId } = await setupOrigin()
      createRelay(workspaceId, { originSessionId })
      completeRun(runnerCalls[0], '有输出', { resultSubtype: 'error_tool' })
      await settle()

      relays.notifyStewardOriginRunEnded(originSessionId, { stoppedByUser: true })
      relays.notifyStewardOriginRunEnded(originSessionId)
      expect(wakes).toHaveLength(0)

      // 新一轮开始复位停止标记：此前缓冲的失败唤醒可正常刷出。
      relays.notifyStewardOriginRunStarted(originSessionId)
      relays.notifyStewardOriginRunEnded(originSessionId)
      expect(wakes).toHaveLength(1)
      expect(wakes[0]?.message).toContain('(relay_failed)')

      // 再次停止期间新任务产生的唤醒必须被抑制，但终态仍正常落库。
      relays.notifyStewardOriginRunEnded(originSessionId, { stoppedByUser: true })
      const second = createRelay(workspaceId, { originSessionId, sessionMode: 'new' })
      completeRun(runnerCalls[1], '第二路输出', { resultSubtype: 'error_tool' })
      await settle()
      relays.notifyStewardOriginRunStarted(originSessionId)
      relays.notifyStewardOriginRunEnded(originSessionId)
      expect(wakes).toHaveLength(1)
      expect(relays.getStewardRelay(second.id, originSessionId)?.status).toBe('failed')
    })

    test('Given 运行中的派发任务 When steerStewardRelay Then 实时注入指令；空闲时提示改用 steward_route', async () => {
      const { workspaceId, originSessionId } = await setupOrigin()
      const relay = createRelay(workspaceId, { originSessionId })

      const byRelay = await relays.steerStewardRelay({
        relayId: relay.id,
        originSessionId,
        message: '  优先修复构建  ',
      })
      expect(byRelay.relayId).toBe(relay.id)
      expect(byRelay.status).toBe('running')
      expect(steerCalls).toEqual([{ sessionId: relay.sessionId, message: '优先修复构建', interrupt: true }])

      await relays.steerStewardRelay({
        assignmentId: relay.assignmentId,
        originSessionId,
        message: '补充回归测试',
        interrupt: false,
      })
      expect(steerCalls[1]).toEqual({ sessionId: relay.sessionId, message: '补充回归测试', interrupt: false })

      completeRun(runnerCalls[0], '任务完成')
      await settle()
      await expect(relays.steerStewardRelay({
        relayId: relay.id,
        originSessionId,
        message: '继续',
      })).rejects.toThrow('steward_route')
      expect(steerCalls).toHaveLength(2)
    })

    test('Given 运行中的 Worker 会话 When 主动回报 Then progress 不唤醒，finding/question 写入群聊并唤醒', async () => {
      const { workspaceId, originSessionId } = await setupOrigin()
      const relay = createRelay(workspaceId, { originSessionId })

      const progress = relays.reportFromStewardWorker(relay.sessionId, 'progress', '第一步完成')
      expect(progress.messageKind).toBe('progress')
      expect(progress.messageId.length).toBeGreaterThan(0)
      relays.notifyStewardOriginRunEnded(originSessionId)
      expect(wakes).toHaveLength(0)

      const finding = relays.reportFromStewardWorker(relay.sessionId, 'finding', '发现关键依赖版本冲突')
      expect(finding.messageKind).toBe('finding')
      relays.notifyStewardOriginRunEnded(originSessionId)
      expect(wakes).toHaveLength(1)
      expect(wakes[0]?.message).toContain('(finding)')
      expect(wakes[0]?.message).toContain('发现关键依赖版本冲突')

      const question = relays.reportFromStewardWorker(relay.sessionId, 'question', '需要确认是否升级依赖？')
      expect(question.messageKind).toBe('question')
      relays.notifyStewardOriginRunEnded(originSessionId)
      expect(wakes).toHaveLength(2)
      expect(wakes[1]?.message).toContain('(question)')

      const messages = readOriginWorkerMessages(originSessionId)
      expect(messages).toHaveLength(3)
      expect(messages.map((message) => (message.stewardWorker as Record<string, unknown>).messageKind))
        .toEqual(['progress', 'finding', 'question'])
      expect(workerEvents).toHaveLength(3)
      expect(relays.peekUnreadStewardWorkerMessages(originSessionId)).toHaveLength(3)

      expect(() => relays.reportFromStewardWorker('not-a-relay-session', 'progress', 'x'))
        .toThrow('不是运行中的派出会话')
    })

    test('Given 活跃 Worker 冒泡阻塞提问 When 监听事件总线 Then 写入 blocked_question 并唤醒，代答后解阻塞', async () => {
      const { workspaceId, originSessionId } = await setupOrigin()
      const relay = createRelay(workspaceId, { originSessionId })
      const { AgentEventBus } = await import('./agent-event-bus')
      const { askUserService } = await import('./agent-ask-user-service')
      const bus = new AgentEventBus()
      relays.registerStewardRelayEventBus(bus)

      const controller = new AbortController()
      const pendingAnswer = askUserService.handleAskUserQuestion(
        relay.sessionId,
        { questions: [{ question: '是否继续执行？', header: '确认', options: [{ label: '继续' }, { label: '停止' }] }] },
        controller.signal,
        (request) => {
          bus.emit(relay.sessionId, {
            kind: 'proma_event',
            event: { type: 'ask_user_request', request },
          })
        },
      )

      const pending = relays.listPendingStewardBlockedEvents(originSessionId)
      expect(pending).toHaveLength(1)
      const blocked = pending[0]!
      expect(blocked.relayId).toBe(relay.id)
      expect(blocked.workerSessionId).toBe(relay.sessionId)
      expect(blocked.question).toBe('是否继续执行？')

      const messages = readOriginWorkerMessages(originSessionId)
      expect(messages).toHaveLength(1)
      const payload = messages[0]?.stewardWorker as Record<string, unknown>
      expect(payload.messageKind).toBe('blocked_question')
      expect(payload.blockedEventId).toBe(blocked.blockedEventId)
      expect(messages[0]?.message).toContain('是否继续执行？')

      relays.notifyStewardOriginRunEnded(originSessionId)
      expect(wakes).toHaveLength(1)
      expect(wakes[0]?.message).toContain('(blocked_question)')

      expect(() => relays.answerStewardRelayQuestion(
        blocked.blockedEventId,
        'other-origin',
        { '是否继续执行？': '继续' },
      )).toThrow('阻塞提问不存在')

      const answered = relays.answerStewardRelayQuestion(
        blocked.blockedEventId,
        originSessionId,
        { '是否继续执行？': '继续' },
      )
      expect(answered).toEqual({ relayId: relay.id, assignmentId: relay.assignmentId, answered: true })
      expect(relays.listPendingStewardBlockedEvents(originSessionId)).toHaveLength(0)

      const result = await pendingAnswer
      expect(result.behavior).toBe('allow')
      if (result.behavior === 'allow') {
        expect(result.updatedInput.answers).toEqual({ '是否继续执行？': '继续' })
      }
    })
  })
})
