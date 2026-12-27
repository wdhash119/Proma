/**
 * 管家中继服务。
 *
 * 目标：把用户在管家会话（或 IM）里说的话，转给目标项目里由管家指派创建的
 * relay 会话，完成后把结果带回来。它不是任务管理系统：没有验收、没有复杂状态机，
 * 只有一条轻量转发记录，用于异步回传、幂等与清理。
 *
 * 关键约束：
 * - 普通项目会话永不复用：每条 relay 会话由 assignmentId 标识，续派必须显式或按历史推断；
 * - 同一会话同一时刻只允许一条中继在跑，创建时同步预留目标，终态释放；
 * - 来源（平台 / 聊天 / bot / 回复上下文）在 run 启动时固化成快照，回传只读快照；
 * - 结果只认本轮 onComplete 中晚于 startedAt 的 assistant 文本，不回读会话旧答案；
 * - running 记录不会被静默丢弃：超时、目标失效、进程重启都会落到明确终态；
 * - 终态回传使用持久化 outbox，失败可见并有界重试。
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import type {
  AgentDelegationPolicy,
  AgentMessage,
  AgentSessionMeta,
  CreateStewardRelayInput,
  SDKMessage,
  SDKSystemMessage,
  StewardConfig,
  StewardRelay,
  StewardRelayDelivery,
  StewardRelayDto,
  StewardRelayHealth,
  StewardRelayListFilter,
  StewardRelayResult,
  StewardRelaySessionMode,
  StewardRelayStatus,
  StewardWorkerMessageKind,
  StewardWorkerMessagePayload,
} from '@proma/shared'
import { normalizeDelegationPolicy, resolveAgentExecutionMode, truncate } from '@proma/shared'
import { getStewardDir, getStewardRelaysPath } from './config-paths'
import { readJsonFileSafe, writeJsonFileAtomic } from './safe-file'
import {
  appendSDKMessages,
  createAgentSession,
  deleteAgentSession,
  extractSdkMessageText,
  getAgentSessionMeta,
  listAgentSessions,
  updateAgentSessionMeta,
} from './agent-session-manager'
import { getAgentWorkspace } from './agent-workspace-manager'
import { isAgentSessionBusy, listActiveSessionIds } from './agent-active-session-registry'
import {
  isRegisteredSessionActive,
  registerSessionRunEndedObserver,
  runRegisteredHeadlessAgent,
  steerRegisteredAgent,
  stopRegisteredAgent,
  wakeRegisteredCoordinator,
} from './agent-headless-runner-registry'
import { hasPendingDelegationsOrWakes, stopAllDelegationsForParent } from './agent-collaboration-tools'
import { getStewardConfig } from './steward-service'
import { isWorkspaceInScope } from './steward-policy'
import { notifyStewardRelaysChanged, notifyStewardRelaySettled, notifyStewardWorkerMessage } from './steward-events'
import { askUserService } from './agent-ask-user-service'
import { getCurrentBridgeRunOrigin } from './bridge-origin-registry'
import { sendBridgeText } from './bridge-outbound-registry'
import { redactSensitiveLogText } from './bridge-log-redaction'

const INDEX_VERSION = 3
const DEFAULT_RELAY_TIMEOUT_MS = 2 * 60 * 60 * 1000
const MAX_RESULT_CHARS = 1_500
const MAX_PROMPT_CHARS = 12_000
/** 错误脱敏前只取有界前缀：最终输出会截断到 500/300 字符，避免对超长错误全文跑正则。 */
const MAX_SANITIZE_INPUT_CHARS = 2_000
const NO_NEW_TEXT = '执行结束，但没有新的文本回复。'
/** 全局运行中 relay 上限；达到后明确拒绝，避免无限 fan-out。 */
const MAX_CONCURRENT_RELAYS = 8
/** 终态记录保留上限与时间窗口；running 永不静默删除。 */
const MAX_TERMINAL_RELAYS = 200
const TERMINAL_RETENTION_MS = 30 * 86_400_000
/** 回传重试：指数退避 + 最大次数。 */
const MAX_DELIVERY_ATTEMPTS = 5
const DELIVERY_RETRY_BASE_MS = 30_000
/** Watchdog 健康阈值与巡检间隔（仅在有运行中 relay 时激活，空闲零开销）。 */
const DEFAULT_RELAY_SLOW_MS = 5 * 60_000
const DEFAULT_RELAY_STALLED_MS = 15 * 60_000
const DEFAULT_WATCHDOG_INTERVAL_MS = 30_000
const DEFAULT_ORPHAN_GRACE_MS = 30_000
/** Worker 群聊消息正文截断上限与摘要长度。 */
const WORKER_MESSAGE_MAX_CHARS = 12_000
const WORKER_SUMMARY_MAX_CHARS = 160
/** 单来源会话保留的未读 Worker 群聊消息上限。 */
const MAX_UNREAD_WORKER_MESSAGES = 50
/** 智能会话异步唤醒防抖。 */
const STEWARD_WAKE_DEBOUNCE_MS = 800

const RELAY_STATUSES = new Set<StewardRelayStatus>(['running', 'completed', 'failed', 'cancelled'])
const DELIVERY_STATUSES = new Set<StewardRelayDelivery['status']>(['not_required', 'pending', 'sent', 'failed'])

/** 本轮进程实例标识：running 记录的 runOwnerId 不等于它，即说明来自更早的进程。 */
const RUN_OWNER_ID = randomUUID()

/** 已预留、但 runner 尚未登记为活跃的目标会话；关闭“创建到真正启动”之间的并发窗口。 */
const reservedSessionIds = new Set<string>()
/** 正在投递的 relay；同步 claim，避免 settle 与 prune/读取并发重复发送。 */
const deliveringRelayIds = new Set<string>()
/** 失败回传的有界退避定时器；应用重启后由 processRelayDeliveryOutbox 重新安排。 */
const deliveryRetryTimers = new Map<string, ReturnType<typeof setTimeout>>()
/** 曾观察到真实运行态的 relay；用于 Watchdog 精准识别「运行中静默失踪」的孤儿任务。 */
const observedBusyRelayIds = new Set<string>()
/** 处于多轮委派等待收敛状态的 relay：首轮正常结束但仍有运行中子委派或待唤醒事件。 */
const awaitingConvergenceRelayIds = new Set<string>()
/** 各 running relay 的整体超时定时器；跨轮等待期间保持生效，落终态时统一清理。 */
const relayTimeoutTimers = new Map<string, ReturnType<typeof setTimeout>>()

/** 待处理智能会话异步唤醒条目；同来源会话在防抖窗口内合并。 */
interface PendingStewardWakeItem {
  reason: string
  dedupeKey?: string
  relayId?: string
  assignmentId?: string
  workspaceName?: string
  sessionTitle?: string
  detail?: string
}

/** 冒泡中的 Worker 阻塞提问；供智能会话代答后解除阻塞。 */
export interface PendingStewardBlockedEvent {
  blockedEventId: string
  relayId: string
  assignmentId: string
  originSessionId: string
  workspaceId: string
  workspaceName: string
  sessionTitle: string
  workerSessionId: string
  askUserRequestId: string
  question: string
  createdAt: number
}

const stewardWakeBuffer = new Map<string, PendingStewardWakeItem[]>()
const stewardWakeTimers = new Map<string, ReturnType<typeof setTimeout>>()
/** 用户主动停止过的智能会话；仅在 notifyStewardOriginRunStarted 时清除。 */
const stoppedStewardOrigins = new Set<string>()
/** 多路并发批次：同来源会话并发创建多条 relay 时，同批 relay 均记入此集合。 */
const multiRelayBatchRelayIds = new Set<string>()
/** 未读 Worker 群聊消息缓冲（按 originSessionId 隔离），供下一轮注入防失忆。 */
const unreadWorkerMessages = new Map<string, SDKSystemMessage[]>()
/** 冒泡中的阻塞提问：blockedEventId -> 待代答记录。 */
const pendingBlockedQuestions = new Map<string, PendingStewardBlockedEvent>()
let watchdogTimer: ReturnType<typeof setInterval> | null = null

let relayTimeoutMs = DEFAULT_RELAY_TIMEOUT_MS
let deliveryRetryBaseMs = DELIVERY_RETRY_BASE_MS
let relaySlowMs = DEFAULT_RELAY_SLOW_MS
let relayStalledMs = DEFAULT_RELAY_STALLED_MS
let watchdogIntervalMs = DEFAULT_WATCHDOG_INTERVAL_MS
let orphanGraceMs = DEFAULT_ORPHAN_GRACE_MS

/** 仅供测试缩短超时；传空值恢复默认。 */
export function setStewardRelayTimeoutForTests(ms?: number): void {
  relayTimeoutMs = typeof ms === 'number' && ms > 0 ? ms : DEFAULT_RELAY_TIMEOUT_MS
}

/** 仅供测试缩短回传退避；传空值恢复默认。 */
export function setStewardRelayDeliveryRetryForTests(ms?: number): void {
  deliveryRetryBaseMs = typeof ms === 'number' && ms > 0 ? ms : DELIVERY_RETRY_BASE_MS
}

/** 仅供测试调整 Watchdog 阈值；传空对象或省略字段恢复默认。 */
export function setStewardRelayWatchdogForTests(opts?: {
  slowMs?: number
  stalledMs?: number
  intervalMs?: number
  orphanGraceMs?: number
}): void {
  relaySlowMs = typeof opts?.slowMs === 'number' && opts.slowMs > 0 ? opts.slowMs : DEFAULT_RELAY_SLOW_MS
  relayStalledMs = typeof opts?.stalledMs === 'number' && opts.stalledMs > 0 ? opts.stalledMs : DEFAULT_RELAY_STALLED_MS
  watchdogIntervalMs = typeof opts?.intervalMs === 'number' && opts.intervalMs > 0 ? opts.intervalMs : DEFAULT_WATCHDOG_INTERVAL_MS
  orphanGraceMs = typeof opts?.orphanGraceMs === 'number' && opts.orphanGraceMs > 0 ? opts.orphanGraceMs : DEFAULT_ORPHAN_GRACE_MS
}

/** 仅供测试：清理跨用例泄漏的定时器、预留与 in-flight 状态。 */
export function resetStewardRelayRuntimeForTests(): void {
  for (const timer of deliveryRetryTimers.values()) clearTimeout(timer)
  deliveryRetryTimers.clear()
  for (const timer of relayTimeoutTimers.values()) clearTimeout(timer)
  relayTimeoutTimers.clear()
  if (watchdogTimer) {
    clearInterval(watchdogTimer)
    watchdogTimer = null
  }
  deliveringRelayIds.clear()
  reservedSessionIds.clear()
  observedBusyRelayIds.clear()
  awaitingConvergenceRelayIds.clear()
  for (const timer of stewardWakeTimers.values()) clearTimeout(timer)
  stewardWakeTimers.clear()
  stewardWakeBuffer.clear()
  stoppedStewardOrigins.clear()
  multiRelayBatchRelayIds.clear()
  unreadWorkerMessages.clear()
  pendingBlockedQuestions.clear()
  setStewardRelayWatchdogForTests()
}

/** 评估运行中 Worker 的健康度（纯函数）。 */
export function classifyRelayHealth(elapsedMs: number): StewardRelayHealth {
  if (elapsedMs >= relayStalledMs) return 'stalled'
  if (elapsedMs >= relaySlowMs) return 'slow'
  return 'healthy'
}

function stopWatchdogIfIdle(index?: StewardRelayIndex): void {
  const relays = index?.relays ?? readIndex().relays
  if (relays.some((relay) => relay.status === 'running')) return
  if (watchdogTimer) {
    clearInterval(watchdogTimer)
    watchdogTimer = null
  }
}

function ensureWatchdogRunning(): void {
  if (watchdogTimer) return
  watchdogTimer = setInterval(() => {
    try {
      runStewardRelayWatchdogSweep()
    } catch (err) {
      console.error('[智能会话] Watchdog 巡检异常:', err)
    }
  }, watchdogIntervalMs)
  watchdogTimer.unref?.()
}

/**
 * Watchdog 巡检：主动回收超时、失效目标与静默失踪的孤儿运行态。
 * 返回本轮回收的 relay 数量。
 */
export function runStewardRelayWatchdogSweep(): number {
  pruneStewardRelays()
  const now = Date.now()
  const index = readIndex()
  let recovered = 0

  for (const relay of index.relays) {
    if (relay.status !== 'running' || relay.runOwnerId !== RUN_OWNER_ID) continue
    const busy = isAgentSessionBusy(relay.sessionId) || hasPendingDelegationsOrWakes(relay.sessionId)
    if (busy) {
      observedBusyRelayIds.add(relay.id)
      continue
    }
    const elapsed = now - (relay.startedAt ?? relay.createdAt)
    // 只有曾经真正进入过运行态（避免误杀尚未调度起来的排队任务或测试 mock）且已过宽限期才回收。
    if (observedBusyRelayIds.has(relay.id) && elapsed >= orphanGraceMs) {
      const settled = applySettlement(relay.id, {
        status: 'failed',
        error: '后台执行进程已结束但未返回结果，已由监控自动回收',
        result: {
          outcome: 'failed',
          error: '后台执行进程已结束但未返回结果，已由监控自动回收',
          truncated: false,
          originalChars: 0,
          messageCount: 0,
          completedAt: now,
        },
      })
      if (settled) {
        recovered++
        void processRelayDeliveryOutbox()
      }
    }
  }

  stopWatchdogIfIdle()
  return recovered
}

interface StewardRelayIndex {
  version: number
  relays: StewardRelay[]
}

interface RelayRunCompleteOptions {
  stoppedByUser?: boolean
  startedAt?: number
  resultSubtype?: string
  resultErrors?: string[]
}

interface RelaySettlement {
  status: Exclude<StewardRelayStatus, 'running'>
  error?: string
  result: StewardRelayResult
}

interface ResolvedTarget {
  session: AgentSessionMeta
  assignmentId: string
  created: boolean
}

function readIndex(): StewardRelayIndex {
  const raw = readJsonFileSafe<Partial<StewardRelayIndex>>(getStewardRelaysPath())
  if (!raw || !Array.isArray(raw.relays)) return { version: INDEX_VERSION, relays: [] }
  return {
    version: INDEX_VERSION,
    relays: raw.relays.filter(isRelayRecord).map(normalizeRelayRecord),
  }
}

function writeIndex(index: StewardRelayIndex): void {
  mkdirSync(getStewardDir(), { recursive: true })
  writeJsonFileAtomic(getStewardRelaysPath(), index)
  notifyStewardRelaysChanged()
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isNonEmptyTrimmedString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isOptionalString(record: Record<string, unknown>, key: string): boolean {
  return record[key] === undefined || typeof record[key] === 'string'
}

function isOptionalTimestamp(record: Record<string, unknown>, key: string): boolean {
  return record[key] === undefined
    || (typeof record[key] === 'number' && Number.isFinite(record[key] as number) && (record[key] as number) >= 0)
}

function isRelayResultShape(value: unknown): boolean {
  if (!isPlainObject(value)) return false
  if (typeof value.outcome !== 'string' || !RELAY_STATUSES.has(value.outcome as StewardRelayStatus)) return false
  if (value.outcome === 'running') return false
  if (!isOptionalString(value, 'summary') || !isOptionalString(value, 'error') || !isOptionalString(value, 'resultSubtype')) {
    return false
  }
  if (typeof value.truncated !== 'boolean') return false
  for (const key of ['originalChars', 'messageCount']) {
    if (typeof value[key] !== 'number' || !Number.isFinite(value[key] as number) || (value[key] as number) < 0) return false
  }
  return isOptionalTimestamp(value, 'completedAt')
}

function isRelayDeliveryShape(value: unknown): boolean {
  if (!isPlainObject(value)) return false
  if (typeof value.status !== 'string' || !DELIVERY_STATUSES.has(value.status as StewardRelayDelivery['status'])) return false
  if (typeof value.attempts !== 'number' || !Number.isFinite(value.attempts) || value.attempts < 0) return false
  if (!isOptionalString(value, 'lastError')) return false
  return isOptionalTimestamp(value, 'lastAttemptAt') && isOptionalTimestamp(value, 'nextAttemptAt')
}

function isRelayRecord(value: unknown): value is StewardRelay {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const origin = record.origin
  // typeof null === 'object'：必须显式拒绝 null / 数组 / 缺失 sessionId 的损坏记录。
  const validOrigin = isPlainObject(origin) && isNonEmptyTrimmedString(origin.sessionId)
  const validStatus = typeof record.status === 'string'
    && RELAY_STATUSES.has(record.status as StewardRelayStatus)
  return isNonEmptyTrimmedString(record.id)
    && isNonEmptyTrimmedString(record.workspaceId)
    && isNonEmptyTrimmedString(record.sessionId)
    && typeof record.message === 'string'
    && typeof record.sessionTitle === 'string'
    && validStatus
    && validOrigin
    && isOptionalString(record, 'error')
    && isOptionalString(record, 'resultSummary')
    && isOptionalString(record, 'deliveryError')
    && (record.result === undefined || isRelayResultShape(record.result))
    && (record.delivery === undefined || isRelayDeliveryShape(record.delivery))
    && typeof record.createdAt === 'number' && Number.isFinite(record.createdAt) && record.createdAt >= 0
    && typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt) && record.updatedAt >= 0
    && isOptionalTimestamp(record, 'startedAt')
    && isOptionalTimestamp(record, 'completedAt')
}

/** 旧记录升级：重建可推导的结构化结果与 delivery，但不突发补发无 deliveryError 的历史结果。 */
function normalizeRelayRecord(relay: StewardRelay): StewardRelay {
  const normalizedError = relay.error !== undefined ? sanitizeRelayError(relay.error) : undefined
  let result = relay.result
  if (!result && relay.status !== 'running') {
    const completedAt = relay.completedAt ?? relay.updatedAt
    if (relay.status === 'completed') {
      const summary = relay.resultSummary
      result = {
        outcome: 'completed',
        summary,
        truncated: summary?.endsWith('…') ?? false,
        originalChars: summary?.length ?? 0,
        messageCount: summary ? 1 : 0,
        completedAt,
      }
    } else {
      const error = normalizedError ?? (relay.status === 'failed' ? '执行失败' : undefined)
      result = {
        outcome: relay.status,
        error,
        truncated: false,
        originalChars: 0,
        messageCount: 0,
        completedAt,
      }
    }
  } else if (result?.error) {
    result = { ...result, error: sanitizeRelayError(result.error) }
  }

  let delivery = relay.delivery
  if (relay.status === 'cancelled') {
    delivery = { status: 'not_required', attempts: 0 }
  } else if (!relay.origin.platform || !relay.origin.chatId) {
    // 没有 IM 来源的终态记录永远无需回传，避免进入 outbox 反复扫描。
    delivery = { status: 'not_required', attempts: 0 }
  } else if (!delivery) {
    delivery = relay.deliveryError
      ? {
          status: 'failed',
          attempts: 1,
          lastAttemptAt: relay.updatedAt,
          lastError: sanitizeDeliveryError(relay.deliveryError),
        }
      : { status: 'not_required', attempts: 0 }
  } else if (delivery.lastError) {
    delivery = { ...delivery, lastError: sanitizeDeliveryError(delivery.lastError) }
  }

  return {
    ...relay,
    assignmentId: typeof relay.assignmentId === 'string' ? relay.assignmentId : '',
    error: normalizedError,
    result,
    delivery: delivery ?? { status: 'not_required', attempts: 0 },
  }
}

/** 脱敏前截取有界前缀；不超过上限的输入原样返回，短错误脱敏结果不变。 */
function boundSanitizeInput(message: string): string {
  return message.length > MAX_SANITIZE_INPUT_CHARS ? message.slice(0, MAX_SANITIZE_INPUT_CHARS) : message
}

/** 回传错误可能夹带 webhook URL 或凭证；持久化与 DTO 都只保留脱敏后的短原因。 */
function sanitizeDeliveryError(message: string): string {
  return truncate(
    redactSensitiveLogText(boundSanitizeInput(message)).replace(/https?:\/\/\S+/gi, '[已隐藏链接]'),
    300,
  )
}

/** 执行错误同样可能回显凭证；统一脱敏后再进入 relay / DTO。 */
function sanitizeRelayError(message: string): string {
  return truncate(redactSensitiveLogText(boundSanitizeInput(message)), 500)
}

function isNonBlank(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/** 目标会话是否已被占用：本地预留、真实运行、待执行队列或另一条 running 中继。 */
function collectBusySessionIds(): Set<string> {
  const busy = new Set(reservedSessionIds)
  for (const sessionId of listActiveSessionIds()) busy.add(sessionId)
  for (const relay of readIndex().relays) {
    if (relay.status === 'running') busy.add(relay.sessionId)
  }
  return busy
}

function isSessionBusy(sessionId: string, busy: Set<string>): boolean {
  return busy.has(sessionId) || isAgentSessionBusy(sessionId)
}

function isOverdue(relay: StewardRelay): boolean {
  return Date.now() - (relay.startedAt ?? relay.createdAt) >= relayTimeoutMs
}

function runningRelayCount(index: StewardRelayIndex = readIndex()): number {
  return index.relays.filter((relay) => relay.status === 'running').length
}

/** 释放预留；同一会话仍有其它 running 中继时保留。 */
function releaseReservation(sessionId: string, index?: StewardRelayIndex): void {
  const relays = index?.relays ?? readIndex().relays
  if (relays.some((relay) => relay.sessionId === sessionId && relay.status === 'running')) return
  reservedSessionIds.delete(sessionId)
}

/**
 * 重启恢复：上一进程留下的 running 不可能再产生回调，统一标记为失败，
 * 避免记录永久停在 running。已处理过的记录不再改写，保证幂等。
 */
function reconcileInterruptedRelays(index: StewardRelayIndex): boolean {
  const now = Date.now()
  let changed = false
  for (const relay of index.relays) {
    if (relay.status !== 'running' || relay.runOwnerId === RUN_OWNER_ID) continue
    relay.status = 'failed'
    relay.error = '应用重启，执行已中断'
    relay.result = {
      outcome: 'failed',
      error: relay.error,
      truncated: false,
      originalChars: 0,
      messageCount: 0,
      completedAt: now,
    }
    relay.updatedAt = now
    relay.completedAt = now
    relay.delivery = deliveryForTerminal(relay)
    reservedSessionIds.delete(relay.sessionId)
    changed = true
  }
  return changed
}

/** 终态默认投递状态：取消或没有 IM 来源时无需投递。 */
function deliveryForTerminal(relay: StewardRelay): StewardRelayDelivery {
  if (relay.status === 'cancelled') return { status: 'not_required', attempts: 0 }
  if (!relay.origin.platform || !relay.origin.chatId) return { status: 'not_required', attempts: 0 }
  return { status: 'pending', attempts: 0 }
}

function deliveryForView(relay: StewardRelay): StewardRelayDelivery {
  return relay.delivery ?? { status: 'not_required', attempts: 0 }
}

/** 本轮来源快照；桌面运行没有 IM 来源。 */
function currentOrigin(originSessionId: string): StewardRelay['origin'] {
  const runOrigin = getCurrentBridgeRunOrigin()
  return {
    sessionId: originSessionId,
    platform: runOrigin?.platform,
    chatId: runOrigin?.chatId,
    contextToken: runOrigin?.contextToken,
    connectionId: runOrigin?.connectionId,
    sessionWebhook: runOrigin?.sessionWebhook,
    threadTs: runOrigin?.threadTs,
  }
}

/**
 * 只取本轮新产生的 assistant 文本；没有就返回空结果，绝不回退到会话里的旧答案。
 *
 * orchestrator 完成回调传回的是磁盘读回的原始行：当前为 SDK 格式
 * （type / message.content / _createdAt），旧会话可能仍是扁平 AgentMessage，
 * 两种形态都必须兼容。
 */
function extractRunAssistant(messages: AgentMessage[] | undefined, startedAt: number): {
  text?: string
  originalChars: number
  messageCount: number
} {
  const fresh: string[] = []
  for (const message of messages ?? []) {
    const record = message as unknown as Record<string, unknown>
    if (record.type === 'assistant') {
      if (typeof record._createdAt !== 'number' || record._createdAt < startedAt) continue
      const text = extractSdkMessageText(message as unknown as SDKMessage).trim()
      if (text) fresh.push(text)
      continue
    }
    if (message.role !== 'assistant') continue
    if (typeof message.createdAt !== 'number' || message.createdAt < startedAt) continue
    const text = typeof message.content === 'string' ? message.content.trim() : ''
    if (text) fresh.push(text)
  }
  const last = fresh.length > 0 ? fresh[fresh.length - 1] : undefined
  return {
    text: last,
    originalChars: last?.length ?? 0,
    messageCount: fresh.length,
  }
}

/** 完成状态映射：用户停止=>cancelled；异常/错误/无新文本=>failed；仅 success+新文本=>completed。 */
function classifyRunOutcome(messages: AgentMessage[] | undefined, opts: RelayRunCompleteOptions): RelaySettlement {
  const now = Date.now()
  if (opts.stoppedByUser === true) {
    return {
      status: 'cancelled',
      error: '执行已被停止',
      result: {
        outcome: 'cancelled',
        error: '执行已被停止',
        truncated: false,
        originalChars: 0,
        messageCount: 0,
        completedAt: now,
      },
    }
  }

  const startedAt = opts.startedAt ?? 0
  const fresh = extractRunAssistant(messages, startedAt)
  const errors = (opts.resultErrors ?? [])
    .map((item) => sanitizeRelayError(item.trim()))
    .filter(Boolean)
  const subtype = opts.resultSubtype
  // 未提供 subtype 的旧调用方：只有拿到新文本才视为成功。
  const subtypeFailed = subtype !== undefined && subtype !== 'success'
  const failed = subtypeFailed || errors.length > 0 || !fresh.text
  const error = failed
    ? (errors[0]
      ?? (fresh.text
        ? `执行异常结束（${subtype ?? 'unknown'}）`
        : NO_NEW_TEXT))
    : undefined
  const truncated = fresh.originalChars > MAX_RESULT_CHARS
  const summary = fresh.text ? truncate(fresh.text, MAX_RESULT_CHARS) : undefined

  return {
    status: failed ? 'failed' : 'completed',
    error,
    result: {
      outcome: failed ? 'failed' : 'completed',
      summary,
      error,
      resultSubtype: subtype,
      truncated,
      originalChars: fresh.originalChars,
      messageCount: fresh.messageCount,
      completedAt: now,
    },
  }
}

/**
 * 同步落终态（读盘校验后写回），保证重复回调只生效一次。
 * 返回落库后的记录；记录已不是 running 时返回 undefined。
 */
function applySettlement(relayId: string, settlement: RelaySettlement): StewardRelay | undefined {
  const index = readIndex()
  const relay = index.relays.find((item) => item.id === relayId)
  // 完成 / 失败回调可能迟到（超时、用户停止、重启恢复已先落终态），此时直接忽略。
  if (!relay || relay.status !== 'running') return undefined

  const now = Date.now()
  relay.status = settlement.status
  relay.error = settlement.error !== undefined ? sanitizeRelayError(settlement.error) : undefined
  relay.result = {
    ...settlement.result,
    error: settlement.error !== undefined ? sanitizeRelayError(settlement.error) : settlement.result.error
      ? sanitizeRelayError(settlement.result.error)
      : undefined,
    completedAt: now,
  }
  relay.resultSummary = settlement.result.summary
  relay.updatedAt = now
  relay.completedAt = now
  relay.delivery = deliveryForTerminal(relay)
  relay.deliveryError = undefined
  writeIndex(index)
  observedBusyRelayIds.delete(relayId)
  awaitingConvergenceRelayIds.delete(relayId)
  clearRelayTimeoutTimer(relayId)
  releaseReservation(relay.sessionId, index)
  stopWatchdogIfIdle(index)
  if (relay.status === 'completed' || relay.status === 'failed') {
    notifyStewardRelaySettled(toStewardRelayDto(relay))
  }
  try {
    handleRelaySettledSideEffects(relay)
  } catch (error) {
    console.warn('[智能会话] 落终态后的群聊消息/唤醒处理失败:', error)
  }
  return relay
}

function settleRun(relayId: string, messages: AgentMessage[] | undefined, opts: RelayRunCompleteOptions): void {
  const current = readIndex().relays.find((item) => item.id === relayId)
  if (!current || current.status !== 'running') return
  // 旧调用方可能不传 startedAt：用记录上的本轮开始时间兜底，避免把旧答案当本轮结果。
  const settlement = classifyRunOutcome(messages, {
    ...opts,
    startedAt: opts.startedAt ?? current.startedAt ?? current.createdAt,
  })
  const relay = applySettlement(relayId, settlement)
  if (!relay) return
  void processRelayDeliveryOutbox()
}

function clearRelayTimeoutTimer(relayId: string): void {
  const timer = relayTimeoutTimers.get(relayId)
  if (!timer) return
  clearTimeout(timer)
  relayTimeoutTimers.delete(relayId)
}

/** 本轮结束是否为致命错误或被用户停止（此类结束必须立即落终态，不能等待子委派）。 */
function isFatalRelayRunEnd(opts: RelayRunCompleteOptions, resultErrors: string[] | undefined): boolean {
  if (opts.stoppedByUser === true) return true
  if (resultErrors && resultErrors.length > 0) return true
  return opts.resultSubtype !== undefined && opts.resultSubtype !== 'success'
}

/**
 * 目标项目会话一轮执行结束后的收敛检查（含子代理自动唤醒后的第 2/3… 轮）。
 * 仅当无待收敛的子委派 / 唤醒事件且会话已空闲，或本轮被停止/出错时，
 * 才从该会话提取晚于 relay.startedAt 的最新 assistant 回复正式落终态。
 */
export function handleStewardRelayTargetRunEnded(
  sessionId: string,
  messages: AgentMessage[] | undefined,
  opts: RelayRunCompleteOptions = {},
): void {
  const running = readIndex().relays.filter(
    (item) => item.sessionId === sessionId && item.status === 'running' && awaitingConvergenceRelayIds.has(item.id),
  )
  if (running.length === 0) return
  if (!isFatalRelayRunEnd(opts, opts.resultErrors)) {
    if (hasPendingDelegationsOrWakes(sessionId) || isAgentSessionBusy(sessionId)) return
  }
  for (const relay of running) {
    const settlement = classifyRunOutcome(messages, {
      ...opts,
      startedAt: relay.startedAt ?? relay.createdAt,
    })
    const settled = applySettlement(relay.id, settlement)
    if (settled) void processRelayDeliveryOutbox()
  }
}

registerSessionRunEndedObserver((sessionId, messages, opts) => {
  handleStewardRelayTargetRunEnded(sessionId, messages, opts ?? {})
})

function stopRelayTarget(sessionId: string): void {
  try {
    stopRegisteredAgent(sessionId)
  } catch (stopError) {
    // stopper 未初始化或会话已结束都不影响记录落终态。
    console.warn('[智能会话] 停止中继目标会话失败:', stopError)
  }
  try {
    // 级联停止目标会话名下的运行中子委派，避免多 Agent 模式遗留孤儿任务。
    stopAllDelegationsForParent(sessionId)
  } catch (cascadeError) {
    console.warn('[智能会话] 级联停止中继目标子委派失败:', cascadeError)
  }
}

// ===== Worker 群聊消息、智能会话异步唤醒与实时纠偏 =====

function resolveWorkspaceDisplayName(workspaceId: string): string {
  return getAgentWorkspace(workspaceId)?.name ?? workspaceId
}

function pushUnreadWorkerMessage(originSessionId: string, message: SDKSystemMessage): void {
  const list = unreadWorkerMessages.get(originSessionId) ?? []
  list.push(message)
  if (list.length > MAX_UNREAD_WORKER_MESSAGES) {
    list.splice(0, list.length - MAX_UNREAD_WORKER_MESSAGES)
  }
  unreadWorkerMessages.set(originSessionId, list)
}

/** 读取尚未消费的 Worker 群聊消息（防失忆注入用）；不改变缓冲。 */
export function peekUnreadStewardWorkerMessages(originSessionId: string): SDKSystemMessage[] {
  return [...(unreadWorkerMessages.get(originSessionId) ?? [])]
}

/** 消费指定来源会话的未读 Worker 群聊消息缓冲。 */
export function consumeUnreadStewardWorkerMessages(originSessionId: string): SDKSystemMessage[] {
  const list = unreadWorkerMessages.get(originSessionId) ?? []
  unreadWorkerMessages.delete(originSessionId)
  return [...list]
}

/** 列出某智能会话名下尚未解决的 Worker 阻塞提问。 */
export function listPendingStewardBlockedEvents(originSessionId: string): PendingStewardBlockedEvent[] {
  return Array.from(pendingBlockedQuestions.values())
    .filter((item) => item.originSessionId === originSessionId)
}

/** 将 Worker 结果 / 进展作为独立系统消息写入来源智能会话群聊流并实时推送。 */
function appendStewardWorkerMessage(input: {
  relay: StewardRelay
  messageKind: StewardWorkerMessageKind
  message: string
  blockedEventId?: string
}): SDKSystemMessage {
  const { relay, messageKind } = input
  const now = Date.now()
  const workspaceName = resolveWorkspaceDisplayName(relay.workspaceId)
  const originalChars = input.message.length
  const truncated = originalChars > WORKER_MESSAGE_MAX_CHARS
  const text = truncated ? truncate(input.message, WORKER_MESSAGE_MAX_CHARS) : input.message
  const summary = truncate(text.replace(/\s+/g, ' ').trim(), WORKER_SUMMARY_MAX_CHARS) || '派出会话有新进展'
  const payload: StewardWorkerMessagePayload = {
    relayId: relay.id,
    assignmentId: relay.assignmentId,
    workspaceId: relay.workspaceId,
    workspaceName,
    sessionId: relay.sessionId,
    sessionTitle: relay.sessionTitle,
    ...(relay.modelId ? { modelId: relay.modelId } : {}),
    ...(relay.executionMode ? { executionMode: relay.executionMode } : {}),
    messageKind,
    ...(input.blockedEventId ? { blockedEventId: input.blockedEventId } : {}),
    elapsedMs: Math.max(0, now - (relay.startedAt ?? relay.createdAt)),
    ...(truncated ? { truncated: true, originalChars } : {}),
    summary,
  }
  const message: SDKSystemMessage = {
    type: 'system',
    subtype: 'steward_worker_message',
    uuid: randomUUID(),
    _createdAt: now,
    message: text,
    summary,
    stewardWorker: payload,
  }
  try {
    appendSDKMessages(relay.origin.sessionId, [message as SDKMessage])
  } catch (error) {
    console.warn('[智能会话] 写入 Worker 群聊消息失败:', error)
  }
  pushUnreadWorkerMessage(relay.origin.sessionId, message)
  notifyStewardWorkerMessage({ originSessionId: relay.origin.sessionId, message })
  return message
}

function buildStewardWakeMessage(items: PendingStewardWakeItem[]): string {
  const lines: string[] = ['[智能会话异步事件] 你派出的项目会话有新的进展需要处理：']
  for (const item of items) {
    const scope = [
      item.workspaceName ? `[${item.workspaceName}]` : '',
      item.sessionTitle ?? '',
    ].filter(Boolean).join(' ')
    const detail = item.detail ? ` — ${item.detail}` : ''
    lines.push(`- (${item.reason})${scope ? ` ${scope}` : ''}${detail}`)
  }
  lines.push(
    '',
    '说明：派出会话的回复正文已直接展示在当前群聊中，切勿复读正文；请基于以上事件做跨项目汇总、异常处理、代答阻塞或下一步调度。',
  )
  return lines.join('\n')
}

function flushStewardWake(originSessionId: string): void {
  const items = stewardWakeBuffer.get(originSessionId)
  if (!items || items.length === 0) return
  if (stoppedStewardOrigins.has(originSessionId)) return
  // 智能会话正在执行：保留缓冲，待本轮结束后由 notifyStewardOriginRunEnded 刷出。
  if (isRegisteredSessionActive(originSessionId)) return
  const dispatched = wakeRegisteredCoordinator({
    sessionId: originSessionId,
    message: buildStewardWakeMessage(items),
    internalTurn: { kind: 'steward_wake', label: '派出项目会话异步事件' },
  })
  if (!dispatched) return
  stewardWakeBuffer.delete(originSessionId)
}

function scheduleStewardWake(originSessionId: string, item: PendingStewardWakeItem): void {
  if (!originSessionId || stoppedStewardOrigins.has(originSessionId)) return
  const items = stewardWakeBuffer.get(originSessionId) ?? []
  if (item.dedupeKey && items.some((existing) => existing.dedupeKey === item.dedupeKey)) return
  items.push(item)
  stewardWakeBuffer.set(originSessionId, items)
  const existingTimer = stewardWakeTimers.get(originSessionId)
  if (existingTimer) clearTimeout(existingTimer)
  const timer = setTimeout(() => {
    stewardWakeTimers.delete(originSessionId)
    flushStewardWake(originSessionId)
  }, STEWARD_WAKE_DEBOUNCE_MS)
  timer.unref?.()
  stewardWakeTimers.set(originSessionId, timer)
}

/** 智能会话新一轮执行开始：清除用户停止标记。 */
export function notifyStewardOriginRunStarted(sessionId: string): void {
  stoppedStewardOrigins.delete(sessionId)
}

/** 智能会话一轮执行结束：若未停止且有缓冲的异步事件则立即尝试刷出。 */
export function notifyStewardOriginRunEnded(sessionId: string, opts?: { stoppedByUser?: boolean }): void {
  if (opts?.stoppedByUser) {
    stoppedStewardOrigins.add(sessionId)
    const timer = stewardWakeTimers.get(sessionId)
    if (timer) {
      clearTimeout(timer)
      stewardWakeTimers.delete(sessionId)
    }
    return
  }
  if (!stewardWakeBuffer.has(sessionId)) return
  const timer = stewardWakeTimers.get(sessionId)
  if (timer) {
    clearTimeout(timer)
    stewardWakeTimers.delete(sessionId)
  }
  flushStewardWake(sessionId)
}

/** 落终态后的群聊交付与按场景智能唤醒。 */
function handleRelaySettledSideEffects(relay: StewardRelay): void {
  for (const [blockedEventId, blocked] of pendingBlockedQuestions) {
    if (blocked.relayId === relay.id) pendingBlockedQuestions.delete(blockedEventId)
  }
  const wasMultiBatch = multiRelayBatchRelayIds.delete(relay.id)
  if (relay.status !== 'completed' && relay.status !== 'failed') return
  const workspaceName = resolveWorkspaceDisplayName(relay.workspaceId)
  const body = relay.status === 'completed'
    ? (relay.result?.summary ?? NO_NEW_TEXT)
    : (relay.result?.error ?? relay.error ?? '执行失败')
  appendStewardWorkerMessage({
    relay,
    messageKind: relay.status === 'completed' ? 'result' : 'error',
    message: body,
  })
  const originSessionId = relay.origin.sessionId
  const hasOtherRunning = readIndex().relays.some(
    (item) => item.status === 'running' && item.origin.sessionId === originSessionId && item.id !== relay.id,
  )
  // 必唤醒：失败（含超时）或多路并发批次收敛；单个独立任务正常完成默认静默交付。
  if (relay.status === 'failed' || (wasMultiBatch && !hasOtherRunning)) {
    scheduleStewardWake(originSessionId, {
      reason: relay.status === 'failed' ? 'relay_failed' : 'multi_batch_converged',
      dedupeKey: `${relay.status === 'failed' ? 'failed' : 'batch'}:${relay.id}`,
      relayId: relay.id,
      assignmentId: relay.assignmentId,
      workspaceName,
      sessionTitle: relay.sessionTitle,
      detail: truncate(body.replace(/\s+/g, ' ').trim(), WORKER_SUMMARY_MAX_CHARS),
    })
  }
}

/** 查出某个 Worker 会话正在运行中的 relay。 */
export function getActiveStewardRelayForWorkerSession(workerSessionId: string): StewardRelay | undefined {
  if (!workerSessionId) return undefined
  return readIndex().relays.find((relay) => relay.sessionId === workerSessionId && relay.status === 'running')
}

export interface StewardWorkerReportResult {
  relayId: string
  assignmentId: string
  messageKind: StewardWorkerMessageKind
  messageId: string
}

/** 派出会话主动回报进展 / 发现 / 提问；finding 与 question 必唤醒智能会话。 */
export function reportFromStewardWorker(
  workerSessionId: string,
  kind: 'progress' | 'finding' | 'question',
  message: string,
): StewardWorkerReportResult {
  const relay = getActiveStewardRelayForWorkerSession(workerSessionId)
  if (!relay) throw new Error('当前会话不是运行中的派出会话，无法向智能会话回报')
  const text = message.trim()
  if (!text) throw new Error('message 不能为空')
  const appended = appendStewardWorkerMessage({ relay, messageKind: kind, message: text })
  if (kind === 'finding' || kind === 'question') {
    scheduleStewardWake(relay.origin.sessionId, {
      reason: kind,
      relayId: relay.id,
      assignmentId: relay.assignmentId,
      workspaceName: resolveWorkspaceDisplayName(relay.workspaceId),
      sessionTitle: relay.sessionTitle,
      detail: truncate(text.replace(/\s+/g, ' ').trim(), WORKER_SUMMARY_MAX_CHARS),
    })
  }
  if (kind === 'question' && relay.origin.platform && relay.origin.chatId) {
    const notice = `【派出会话需要你确认】${relay.sessionTitle}\n\n${truncate(text, 500)}`
    void sendBridgeText(relay.origin.platform, relay.origin.chatId, notice, {
      connectionId: relay.origin.connectionId,
      contextToken: relay.origin.contextToken,
      sessionWebhook: relay.origin.sessionWebhook,
      threadTs: relay.origin.threadTs,
    }).catch((error: unknown) => {
      console.warn('[智能会话] 向来源聊天同步 Worker 提问失败:', error)
    })
  }
  const messageId = typeof appended.uuid === 'string' ? appended.uuid : ''
  return { relayId: relay.id, assignmentId: relay.assignmentId, messageKind: kind, messageId }
}

export interface SteerStewardRelayInput {
  relayId?: string
  assignmentId?: string
  originSessionId: string
  message: string
  interrupt?: boolean
}

/** 对运行中的派出会话实时纠偏（默认立即中断转向），返回最新的脱敏 DTO。 */
export async function steerStewardRelay(input: SteerStewardRelayInput): Promise<StewardRelayDto> {
  const config = getStewardConfig()
  if (!config.enabled) throw new Error('智能会话未启用')
  const originSessionId = input.originSessionId.trim()
  if (!originSessionId) throw new Error('缺少来源会话，无法实时纠偏')
  const relayId = input.relayId?.trim()
  const assignmentId = input.assignmentId?.trim()
  if (!relayId && !assignmentId) throw new Error('需要提供 relayId 或 assignmentId')
  const message = input.message.trim()
  if (!message) throw new Error('message 不能为空')
  const relays = readIndex().relays
  const relay = relayId
    ? relays.find((item) => item.id === relayId && item.origin.sessionId === originSessionId)
    : relays
      .filter((item) => item.assignmentId === assignmentId && item.origin.sessionId === originSessionId)
      .sort((a, b) => (b.startedAt ?? b.createdAt) - (a.startedAt ?? a.createdAt))[0]
  if (!relay || !isRelayWorkspaceInScope(relay.workspaceId, config, new Map())) {
    throw new Error('转发记录不存在')
  }
  if (relay.status !== 'running') {
    throw new Error(`目标派出会话已空闲（${relay.status}），无法实时纠偏；如需继续该任务请改用 steward_route(assignmentId) 续派`)
  }
  await steerRegisteredAgent(relay.sessionId, message, { interrupt: input.interrupt ?? true })
  return toStewardRelayDto(relay)
}

/** 为智能会话代答运行中 Worker 冒泡的阻塞提问。 */
export function answerStewardRelayQuestion(
  blockedEventId: string,
  originSessionId: string,
  answers: Record<string, string>,
): { relayId: string; assignmentId: string; answered: true } {
  const blocked = pendingBlockedQuestions.get(blockedEventId)
  if (!blocked || blocked.originSessionId !== originSessionId.trim()) {
    throw new Error('阻塞提问不存在，或不属于当前智能会话')
  }
  const resolvedSessionId = askUserService.respondToAskUser(blocked.askUserRequestId, answers)
  if (!resolvedSessionId) {
    pendingBlockedQuestions.delete(blockedEventId)
    throw new Error('该阻塞提问已失效或已回答，请到目标会话确认状态')
  }
  pendingBlockedQuestions.delete(blockedEventId)
  return { relayId: blocked.relayId, assignmentId: blocked.assignmentId, answered: true }
}

let stewardEventBusUnsubscribe: (() => void) | null = null
let stewardEventBusRef: import('./agent-event-bus').AgentEventBus | null = null

/** 监听活跃 relay 目标会话的阻塞提问冒泡（ask_user_request / ask_user_resolved）。 */
export function registerStewardRelayEventBus(eventBus: import('./agent-event-bus').AgentEventBus): void {
  if (stewardEventBusRef === eventBus) return
  stewardEventBusUnsubscribe?.()
  stewardEventBusRef = eventBus
  stewardEventBusUnsubscribe = eventBus.on((sessionId, payload) => {
    if (payload.kind !== 'proma_event') return
    const relay = getActiveStewardRelayForWorkerSession(sessionId)
    if (!relay) return
    const event = payload.event
    if (event.type === 'ask_user_request') {
      const request = event.request
      const blockedEventId = randomUUID()
      const questionText = request.questions.map((q) => q.question).join(' / ') || '需要确认后才能继续'
      const blocked: PendingStewardBlockedEvent = {
        blockedEventId,
        relayId: relay.id,
        assignmentId: relay.assignmentId,
        originSessionId: relay.origin.sessionId,
        workspaceId: relay.workspaceId,
        workspaceName: resolveWorkspaceDisplayName(relay.workspaceId),
        sessionTitle: relay.sessionTitle,
        workerSessionId: relay.sessionId,
        askUserRequestId: request.requestId,
        question: questionText,
        createdAt: Date.now(),
      }
      pendingBlockedQuestions.set(blockedEventId, blocked)
      appendStewardWorkerMessage({
        relay,
        messageKind: 'blocked_question',
        message: `Worker 需要确认：${questionText}`,
        blockedEventId,
      })
      scheduleStewardWake(relay.origin.sessionId, {
        reason: 'blocked_question',
        dedupeKey: `blocked:${request.requestId}`,
        relayId: relay.id,
        assignmentId: relay.assignmentId,
        workspaceName: blocked.workspaceName,
        sessionTitle: relay.sessionTitle,
        detail: truncate(questionText, WORKER_SUMMARY_MAX_CHARS),
      })
      return
    }
    if (event.type === 'ask_user_resolved') {
      for (const [blockedEventId, blocked] of pendingBlockedQuestions) {
        if (blocked.workerSessionId === sessionId && blocked.askUserRequestId === event.requestId) {
          pendingBlockedQuestions.delete(blockedEventId)
        }
      }
    }
  })
}

function deliveryText(relay: StewardRelay): string {
  const headline = relay.status === 'completed' ? '【智能会话转发完成】' : '【智能会话转发失败】'
  const body = relay.status === 'completed'
    ? relay.result?.summary ?? NO_NEW_TEXT
    : relay.result?.error ?? relay.error ?? '执行失败'
  return `${headline}${relay.sessionTitle}\n\n${body}`
}

function deliveryBackoffMs(attempts: number): number {
  return Math.min(deliveryRetryBaseMs * 2 ** Math.max(0, attempts - 1), 30 * 60_000)
}

function clearDeliveryRetryTimer(relayId: string): void {
  const timer = deliveryRetryTimers.get(relayId)
  if (!timer) return
  clearTimeout(timer)
  deliveryRetryTimers.delete(relayId)
}

/** 为失败回传安排下一次有界退避；同一 relay 只保留一个定时器。 */
function scheduleDeliveryRetry(relayId: string, nextAttemptAt: number): void {
  clearDeliveryRetryTimer(relayId)
  const delay = Math.max(0, nextAttemptAt - Date.now())
  const timer = setTimeout(() => {
    deliveryRetryTimers.delete(relayId)
    void processRelayDeliveryOutbox()
  }, delay)
  timer.unref?.()
  deliveryRetryTimers.set(relayId, timer)
}

/**
 * 尝试投递单条终态中继。
 *
 * 成功标记 sent 并清除错误；失败写 attempts / nextAttemptAt / lastError，
 * 达到上限后保留 failed 状态，不再静默重试。
 */
async function attemptRelayDelivery(relayId: string): Promise<void> {
  // 同步 claim：检查与占用之间没有 await，多个并发 outbox 推进只有一个能真正发送。
  if (deliveringRelayIds.has(relayId)) return
  deliveringRelayIds.add(relayId)
  try {
    await attemptRelayDeliveryOnce(relayId)
  } finally {
    deliveringRelayIds.delete(relayId)
  }
}

async function attemptRelayDeliveryOnce(relayId: string): Promise<void> {
  const index = readIndex()
  const relay = index.relays.find((item) => item.id === relayId)
  // 只有 completed / failed 需要回传；cancelled 永远 not_required。
  if (!relay || (relay.status !== 'completed' && relay.status !== 'failed')) return
  const delivery = relay.delivery
  if (!delivery || (delivery.status !== 'pending' && delivery.status !== 'failed')) return
  if (delivery.attempts >= MAX_DELIVERY_ATTEMPTS) return
  if (delivery.nextAttemptAt && delivery.nextAttemptAt > Date.now()) return

  const { platform, chatId } = relay.origin
  if (!platform || !chatId) return

  const attemptedAt = Date.now()
  let failure: string | undefined
  try {
    const sent = await sendBridgeText(platform, chatId, deliveryText(relay), {
      connectionId: relay.origin.connectionId,
      contextToken: relay.origin.contextToken,
      sessionWebhook: relay.origin.sessionWebhook,
      threadTs: relay.origin.threadTs,
    })
    if (!sent) failure = `来源平台 ${platform} 未注册发送通道，结果未回传`
  } catch (sendError) {
    failure = sendError instanceof Error ? sendError.message : String(sendError)
  }

  // 发送期间状态可能被清理或更新：重新读取，只推进仍为终态的记录。
  const latestIndex = readIndex()
  const latest = latestIndex.relays.find((item) => item.id === relayId)
  if (!latest || latest.status === 'running') return
  const previous = latest.delivery ?? { status: 'pending' as const, attempts: 0 }
  const attempts = previous.attempts + 1
  if (failure) {
    const nextAttemptAt = attempts >= MAX_DELIVERY_ATTEMPTS ? undefined : attemptedAt + deliveryBackoffMs(attempts)
    latest.delivery = {
      status: 'failed',
      attempts,
      lastAttemptAt: attemptedAt,
      nextAttemptAt,
      lastError: sanitizeDeliveryError(failure),
    }
    latest.deliveryError = sanitizeDeliveryError(failure)
    if (nextAttemptAt) scheduleDeliveryRetry(relayId, nextAttemptAt)
    else clearDeliveryRetryTimer(relayId)
  } else {
    latest.delivery = { status: 'sent', attempts, lastAttemptAt: attemptedAt }
    latest.deliveryError = undefined
    clearDeliveryRetryTimer(relayId)
  }
  latest.updatedAt = attemptedAt
  writeIndex(latestIndex)
}

/**
 * 推进所有到期 / 待重试的回传。启动、读取与 prune 都会调用，失败不会只留在日志里。
 *
 * `index` 可传入调用方已读的快照（listStewardRelays → pruneStewardRelays），
 * 待投递为空时整个同步段不再重复读盘。
 */
export async function processRelayDeliveryOutbox(index?: StewardRelayIndex): Promise<void> {
  const now = Date.now()
  const snapshot = index ?? readIndex()
  const due = snapshot.relays
    .filter((relay) => relay.status === 'completed' || relay.status === 'failed')
    .filter((relay) => Boolean(relay.origin.platform && relay.origin.chatId))
    .filter((relay) => {
      const delivery = relay.delivery
      if (!delivery || (delivery.status !== 'pending' && delivery.status !== 'failed')) return false
      if (delivery.attempts >= MAX_DELIVERY_ATTEMPTS) return false
      return !delivery.nextAttemptAt || delivery.nextAttemptAt <= now
    })
    .map((relay) => relay.id)
  for (const relayId of due) {
    await attemptRelayDelivery(relayId)
  }

  // 启动 / 读取恢复：为仍可重试但尚未到期的记录补安排定时器。
  // 旧进程可能在失败后退出，仅靠“下次读取时推进”会让回调永久悬空。
  // 有实际投递时会 await 落盘，快照已过期；此时重新读一次，避免用旧状态清掉刚安排的退避定时器。
  const latestRelays = (due.length > 0 ? readIndex() : snapshot).relays
  for (const relay of latestRelays) {
    const delivery = relay.delivery
    if (!delivery || (relay.status !== 'completed' && relay.status !== 'failed') || !relay.origin.platform || !relay.origin.chatId) {
      clearDeliveryRetryTimer(relay.id)
      continue
    }
    if (delivery.status !== 'failed' || delivery.attempts >= MAX_DELIVERY_ATTEMPTS) {
      clearDeliveryRetryTimer(relay.id)
      continue
    }
    if (delivery.nextAttemptAt && !deliveryRetryTimers.has(relay.id)) {
      scheduleDeliveryRetry(relay.id, delivery.nextAttemptAt)
    }
  }
}

/**
 * 清理中继记录；在每次读写前惰性执行。
 *
 * - running 记录永不直接删除：目标会话失效时先停止真实运行，再落 cancelled；
 * - 终态记录按 200 条 / 30 天保留策略清理，不影响会话上的 assignment 元数据；
 * - 目标会话被删除或来源会话归档后，终态记录不再有阅读价值；
 * - 顺带处理重启遗留的 running、超时未收尾的记录与回传 outbox。
 *
 * `index` 可传入调用方已读的快照（listStewardRelays 复用同一份 index）；
 * 函数会原地更新该对象的 relays，未传时自行读盘。
 */
export function pruneStewardRelays(index: StewardRelayIndex = readIndex()): number {
  let changed = reconcileInterruptedRelays(index)
  const sessions = new Map(listAgentSessions().map((session) => [session.id, session]))
  const before = index.relays.length
  const removals = new Set<string>()
  const cancellations: Array<{ id: string; reason: string; status: 'failed' | 'cancelled' }> = []
  const now = Date.now()

  for (const relay of index.relays) {
    const target = sessions.get(relay.sessionId)
    const originArchived = sessions.get(relay.origin.sessionId)?.archived === true
    const targetInvalid = !target || target.archived === true

    if (relay.status === 'running') {
      // running 记录永不静默剔除：失效目标或超时都要留下明确的终态。
      if (!targetInvalid && !isOverdue(relay)) continue
      cancellations.push({
        id: relay.id,
        reason: targetInvalid ? '目标会话已归档或删除' : '执行超时',
        status: targetInvalid ? 'cancelled' : 'failed',
      })
      continue
    }

    // 来源会话归档后终态记录不再有阅读价值。目标会话被删除时保留记录：
    // assignment 历史必须能识别「最新匹配已删除」，据此新建而不是回退更早 assignment；
    // 记录本身仍受 200 条 / 30 天保留策略约束。
    if (originArchived) removals.add(relay.id)
    else if (now - (relay.completedAt ?? relay.updatedAt) > TERMINAL_RETENTION_MS) removals.add(relay.id)
  }

  // 终态保留上限：按最近更新时间保留最新 200 条。
  const terminal = index.relays
    .filter((relay) => relay.status !== 'running' && !removals.has(relay.id))
    .sort((a, b) => b.updatedAt - a.updatedAt)
  for (const relay of terminal.slice(MAX_TERMINAL_RELAYS)) removals.add(relay.id)

  if (removals.size > 0) {
    for (const relayId of removals) clearDeliveryRetryTimer(relayId)
    index.relays = index.relays.filter((relay) => !removals.has(relay.id))
    changed = true
  }
  if (changed) writeIndex(index)

  for (const { id, reason, status } of cancellations) {
    // 先落终态再停止：即使 stopper 同步触发完成回调，也只能看到非 running 状态。
    const settlement: RelaySettlement = {
      status,
      error: reason,
      result: {
        outcome: status,
        error: reason,
        truncated: false,
        originalChars: 0,
        messageCount: 0,
        completedAt: Date.now(),
      },
    }
    const settled = applySettlement(id, settlement)
    if (!settled) continue
    // applySettlement 写的是重新读出的副本；同步回调用方共享的 index，避免列表读到落终态前的旧状态。
    index.relays = index.relays.map((relay) => (relay.id === settled.id ? settled : relay))
    stopRelayTarget(settled.sessionId)
  }

  void processRelayDeliveryOutbox(index)
  return before - index.relays.length
}

/** 按 assignmentId 找会话：session 元数据是唯一权威来源。 */
function findSessionByAssignment(assignmentId: string): AgentSessionMeta | undefined {
  return listAgentSessions()
    .filter((session) => session.sourceStewardAssignmentId === assignmentId)
    .sort((a, b) => b.updatedAt - a.updatedAt)[0]
}

function assertAssignmentReusable(
  session: AgentSessionMeta,
  workspaceId: string,
  busy: Set<string>,
): void {
  if (session.workspaceId !== workspaceId) {
    throw new Error('assignmentId 指向的会话不属于目标项目')
  }
  if (session.archived) throw new Error('assignmentId 指向的会话已归档')
  if (isSessionBusy(session.id, busy)) {
    throw new Error('目标转发会话正在运行，请稍后再试')
  }
}

/**
 * 解析续派目标。
 *
 * - 显式 assignmentId：必须解析到匹配的 relay 会话；不存在、跨项目、归档或忙碌都报错；
 * - 省略 assignmentId：确定「来源会话 + 目标项目」历史中的最新 assignment 后只认它；
 *   该会话已归档/删除即视为无可用匹配并新建，不回退更早 assignment；仍存在但忙碌则拒绝；
 * - 普通项目会话永不作为目标。
 */
function resolveTargetSession(
  workspaceId: string,
  assignmentId: string | undefined,
  sessionMode: StewardRelaySessionMode,
  originSessionId: string,
  channelId: string,
  modelId: string | undefined,
  originPolicy: AgentDelegationPolicy | undefined,
): ResolvedTarget {
  const busy = collectBusySessionIds()

  if (sessionMode === 'new') {
    return createAssignmentTarget(workspaceId, channelId, modelId, originPolicy)
  }

  if (assignmentId) {
    const session = findSessionByAssignment(assignmentId)
    if (!session) {
      throw new Error('assignmentId 不存在，或未指向任何智能会话转发会话')
    }
    assertAssignmentReusable(session, workspaceId, busy)
    updateAgentSessionMeta(session.id, { delegationPolicy: originPolicy })
    return { session, assignmentId, created: false }
  }

  // 历史推断：按任务创建时间（startedAt 优先）倒序，不能用 updatedAt：
  // 旧 relay 的标题更新 / 投递重试会刷新 updatedAt，把旧 assignment 误顶到最新。
  const latest = readIndex().relays
    .filter((relay) => relay.workspaceId === workspaceId)
    .filter((relay) => relay.origin.sessionId === originSessionId)
    .filter((relay) => isNonBlank(relay.assignmentId))
    .sort((a, b) => (b.startedAt ?? b.createdAt) - (a.startedAt ?? a.createdAt))[0]
  if (latest) {
    const session = findSessionByAssignment(latest.assignmentId)
    // 最新匹配已归档/删除：视为无可用匹配并新建，绝不回退更早的 assignment。
    if (session && !session.archived && session.workspaceId === workspaceId) {
      if (isSessionBusy(session.id, busy)) {
        throw new Error('目标转发会话正在运行，请稍后再试；如需同项目并行新任务，请传 sessionMode="new"')
      }
      updateAgentSessionMeta(session.id, { delegationPolicy: originPolicy })
      return { session, assignmentId: latest.assignmentId, created: false }
    }
  }

  return createAssignmentTarget(workspaceId, channelId, modelId, originPolicy)
}

/** 新建 relay 会话并写入稳定 assignmentId 与继承的执行策略；元数据失败时清理空会话。 */
function createAssignmentTarget(
  workspaceId: string,
  channelId: string,
  modelId: string | undefined,
  originPolicy: AgentDelegationPolicy | undefined,
): ResolvedTarget {
  const workspace = getAgentWorkspace(workspaceId)
  const newAssignmentId = randomUUID()
  const created = createAgentSession(
    `${workspace?.name ?? '项目'} · 智能会话转发`,
    channelId,
    workspaceId,
    modelId,
  )
  try {
    updateAgentSessionMeta(created.id, {
      sourceStewardAssignmentId: newAssignmentId,
      delegationPolicy: originPolicy,
    })
  } catch (error) {
    // 元数据写失败时不能留下无法解释的空会话。
    deleteAgentSession(created.id)
    throw new Error(`创建转发会话失败：${error instanceof Error ? error.message : String(error)}`)
  }
  const session = getAgentSessionMeta(created.id) ?? { ...created, sourceStewardAssignmentId: newAssignmentId }
  return { session, assignmentId: newAssignmentId, created: true }
}

function requestSignature(input: CreateStewardRelayInput): string {
  return JSON.stringify({
    workspaceId: input.workspaceId,
    message: input.message,
    assignmentId: input.assignmentId ?? null,
    sessionMode: input.sessionMode ?? 'auto',
    channelId: input.channelId,
    modelId: input.modelId ?? null,
  })
}

function findIdempotentRelay(input: CreateStewardRelayInput): StewardRelay | undefined {
  if (!input.toolCallId) return undefined
  return readIndex().relays.find((relay) => (
    relay.origin.sessionId === input.originSessionId?.trim()
    && relay.toolCallId === input.toolCallId
  ))
}

function startRelayRun(relay: StewardRelay, channelId: string, modelId: string | undefined, allowTitleUpdate: boolean): void {
  const timeout = setTimeout(() => {
    // 先落终态再停止：停止引发的 onComplete 会因状态已不是 running 被忽略。
    const settled = applySettlement(relay.id, {
      status: 'failed',
      error: '执行超时',
      result: {
        outcome: 'failed',
        error: '执行超时',
        truncated: false,
        originalChars: 0,
        messageCount: 0,
        completedAt: Date.now(),
      },
    })
    if (!settled) return
    stopRelayTarget(relay.sessionId)
    void processRelayDeliveryOutbox()
  }, relayTimeoutMs)
  timeout.unref?.()
  relayTimeoutTimers.set(relay.id, timeout)

  let lastErrorMessage: string | undefined
  let errorSettleTimer: ReturnType<typeof setTimeout> | undefined

  void runRegisteredHeadlessAgent({
    sessionId: relay.sessionId,
    userMessage: relay.message,
    channelId,
    modelId,
    workspaceId: relay.workspaceId,
    permissionModeOverride: 'bypassPermissions',
    triggeredBy: 'automation',
    startedAt: relay.startedAt,
  }, {
    source: 'steward',
    onError: (message) => {
      // 编排器通常先 onError 再 onComplete（携带真实 resultSubtype/resultErrors）。
      // 不在这里立即落终态，否则会丢掉随后到达的错误分类；用一个微任务兜底，
      // 只有 onComplete 确实缺席时才按纯错误收束。
      lastErrorMessage = message || '执行失败'
      if (errorSettleTimer) clearTimeout(errorSettleTimer)
      errorSettleTimer = setTimeout(() => {
        const error = lastErrorMessage
        const settled = applySettlement(relay.id, {
          status: 'failed',
          error,
          result: {
            outcome: 'failed',
            error,
            truncated: false,
            originalChars: 0,
            messageCount: 0,
            completedAt: Date.now(),
          },
        })
        if (settled) void processRelayDeliveryOutbox()
      }, 0)
      errorSettleTimer.unref?.()
    },
    onComplete: (messages: AgentMessage[] | undefined, opts?: RelayRunCompleteOptions) => {
      if (errorSettleTimer) clearTimeout(errorSettleTimer)
      const completeOpts = opts ?? {}
      const resultErrors = completeOpts.resultErrors && completeOpts.resultErrors.length > 0
        ? completeOpts.resultErrors
        : lastErrorMessage
          ? [lastErrorMessage]
          : undefined
      const settleOpts = resultErrors ? { ...completeOpts, resultErrors } : completeOpts
      const current = readIndex().relays.find((item) => item.id === relay.id)
      if (!current || current.status !== 'running') {
        clearRelayTimeoutTimer(relay.id)
        return
      }
      // 无致命错误但仍有运行中子委派/待唤醒事件：保持 running，等待后续自动唤醒轮次收敛。
      if (!isFatalRelayRunEnd(settleOpts, settleOpts.resultErrors) && hasPendingDelegationsOrWakes(relay.sessionId)) {
        awaitingConvergenceRelayIds.add(relay.id)
        return
      }
      settleRun(relay.id, messages, settleOpts)
    },
    onTitleUpdated: (title) => {
      // 新建的 relay 会话允许 Agent 自动命名覆盖初始「智能会话转发」标题；
      // 显式续派的旧会话不因本次转发无故改名。
      if (!allowTitleUpdate) return
      const index = readIndex()
      const target = index.relays.find((item) => item.id === relay.id)
      if (!target || target.sessionTitle === title) return
      target.sessionTitle = title
      target.updatedAt = Date.now()
      writeIndex(index)
    },
  }).then(() => {
    // 兜底：若 runner 正常返回但既未回调 onComplete 也未触发 onError，避免 relay 永久悬空。
    // 注意：部分测试 mock 的 runner 是立即 resolve、由后续手动触发 onComplete，因此仅在
    // 已进入真实运行态或错误未落盘时由 Watchdog 处理，不在 0ms 强杀异步回调测试。
  }).catch((runError) => {
    clearTimeout(timeout)
    if (errorSettleTimer) clearTimeout(errorSettleTimer)
    const error = runError instanceof Error ? runError.message : String(runError)
    const settled = applySettlement(relay.id, {
      status: 'failed',
      error,
      result: {
        outcome: 'failed',
        error,
        truncated: false,
        originalChars: 0,
        messageCount: 0,
        completedAt: Date.now(),
      },
    })
    if (settled) void processRelayDeliveryOutbox()
  })
  ensureWatchdogRunning()
}

/**
 * 创建中继并立即返回。
 *
 * 目标只复用由 assignmentId 标识的 relay 会话；普通项目会话永不复用。
 * 目标在返回前同步预留，防止并发创建重入同一会话。
 */
export function createStewardRelay(input: CreateStewardRelayInput): StewardRelay {
  const config = getStewardConfig()
  if (!config.enabled) throw new Error('智能会话未启用')

  const message = input.message.trim()
  if (!message) throw new Error('message 不能为空')
  const originSessionId = input.originSessionId?.trim()
  if (!originSessionId) throw new Error('缺少来源会话，无法创建转发')
  if (message.length > MAX_PROMPT_CHARS) {
    throw new Error(`消息过长：最多 ${MAX_PROMPT_CHARS} 字符，请拆分后再转发`)
  }
  const assignmentId = input.assignmentId?.trim() || undefined
  const sessionMode: StewardRelaySessionMode = input.sessionMode === 'new' ? 'new' : 'auto'
  if (sessionMode === 'new' && assignmentId) {
    throw new Error('sessionMode="new" 不能与 assignmentId 同时传入；续派请省略 sessionMode，新开并行任务请省略 assignmentId')
  }

  const workspace = getAgentWorkspace(input.workspaceId)
  if (!workspace || !isWorkspaceInScope(workspace, config)) {
    throw new Error('目标项目不存在，或不在智能会话管辖范围内')
  }
  if (workspace.archivedAt) throw new Error('目标项目已归档')

  // 幂等：同 key + 同参数返回已有 relay；同 key 不同参数明确报错。
  const existing = findIdempotentRelay(input)
  if (existing) {
    if (existing.requestSignature === requestSignature(input)) return existing
    throw new Error('相同工具调用 ID 传入了不同参数，拒绝重复创建转发')
  }

  pruneStewardRelays()

  if (runningRelayCount() >= MAX_CONCURRENT_RELAYS) {
    throw new Error(`智能会话转发并发已达上限（${MAX_CONCURRENT_RELAYS}），请等待现有任务完成`)
  }

  // 派出执行模式继承：从来源智能会话当前策略归一化，写入目标会话与 relay 记录。
  const originMeta = getAgentSessionMeta(originSessionId)
  const originPolicy = normalizeDelegationPolicy(originMeta?.delegationPolicy)
  const executionMode = resolveAgentExecutionMode(originPolicy)
  const target = resolveTargetSession(
    input.workspaceId,
    assignmentId,
    sessionMode,
    input.originSessionId,
    input.channelId,
    input.modelId,
    originPolicy,
  )
  // 创建即预留：runner 登记活跃之前，另一个并发创建不能选中同一会话。
  reservedSessionIds.add(target.session.id)

  const origin = currentOrigin(originSessionId)
  const now = Date.now()
  const relay: StewardRelay = {
    id: randomUUID(),
    assignmentId: target.assignmentId,
    workspaceId: workspace.id,
    sessionId: target.session.id,
    sessionTitle: target.session.title,
    origin,
    message,
    channelId: input.channelId,
    modelId: input.modelId,
    executionMode,
    status: 'running',
    startedAt: now,
    runOwnerId: RUN_OWNER_ID,
    toolCallId: input.toolCallId,
    requestSignature: requestSignature(input),
    createdAt: now,
    updatedAt: now,
  }

  const index = readIndex()
  index.relays.push(relay)
  // 同来源会话已有其他运行中 relay：视为多路并发批次，收敛后必须唤醒智能会话汇总。
  const concurrentSiblings = index.relays.filter(
    (item) => item.status === 'running' && item.origin.sessionId === originSessionId && item.id !== relay.id,
  )
  if (concurrentSiblings.length > 0) {
    multiRelayBatchRelayIds.add(relay.id)
    for (const sibling of concurrentSiblings) multiRelayBatchRelayIds.add(sibling.id)
  }
  try {
    writeIndex(index)
  } catch (error) {
    // 写盘失败：释放预留；本次新建的空会话不留孤儿。
    reservedSessionIds.delete(target.session.id)
    if (target.created) deleteAgentSession(target.session.id)
    throw new Error(`保存转发记录失败：${error instanceof Error ? error.message : String(error)}`)
  }

  startRelayRun(relay, input.channelId, input.modelId, target.created)
  return relay
}

function isRelayWorkspaceInScope(
  workspaceId: string,
  config: StewardConfig,
  cache: Map<string, boolean>,
): boolean {
  const cached = cache.get(workspaceId)
  if (cached !== undefined) return cached
  const workspace = getAgentWorkspace(workspaceId)
  const inScope = workspace ? isWorkspaceInScope(workspace, config) : false
  cache.set(workspaceId, inScope)
  return inScope
}

/** 读取单条中继；管家停用或目标项目已移出管辖范围时视为不可见。 */
export function getStewardRelay(relayId: string, originSessionId?: string): StewardRelay | undefined {
  pruneStewardRelays()
  const config = getStewardConfig()
  if (!config.enabled) return undefined
  const relay = readIndex().relays.find((item) => item.id === relayId)
  if (!relay || !isRelayWorkspaceInScope(relay.workspaceId, config, new Map())) return undefined
  // 多个管家会话互不可见对方的中继结果。
  if (originSessionId && relay.origin.sessionId !== originSessionId) return undefined
  return relay
}

/** 列出中继记录；默认只返回最近 50 条，并按当前管家配置过滤范围。 */
export function listStewardRelays(filter: StewardRelayListFilter = {}): StewardRelay[] {
  // 单次列表只读一次盘：同一份 index 依次用于 prune、outbox 调度与过滤。
  const index = readIndex()
  pruneStewardRelays(index)
  const config = getStewardConfig()
  if (!config.enabled) return []

  const scopeCache = new Map<string, boolean>()
  let relays = index.relays
    .filter((relay) => isRelayWorkspaceInScope(relay.workspaceId, config, scopeCache))
  if (filter.status) relays = relays.filter((relay) => relay.status === filter.status)
  if (filter.workspaceId) relays = relays.filter((relay) => relay.workspaceId === filter.workspaceId)
  if (filter.originSessionId) {
    relays = relays.filter((relay) => relay.origin.sessionId === filter.originSessionId)
  }
  const limit = typeof filter.limit === 'number' && Number.isFinite(filter.limit)
    ? Math.min(Math.max(Math.trunc(filter.limit), 1), 200)
    : 50
  return relays
    .slice()
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, limit)
}

function relayDeliveryRetryNote(delivery: StewardRelayDelivery | undefined): string {
  if (delivery?.status !== 'failed') return ''
  if (delivery.attempts >= MAX_DELIVERY_ATTEMPTS) {
    return '回传重试已达上限，请检查来源通道后手动重新发起。'
  }
  return '结果回传失败，将自动重试。'
}

function relayNote(relay: StewardRelay): string {
  if (relay.status === 'running') return '执行中，完成后结果会记录在这里；不要声称任务已经完成。'
  if (relay.status === 'cancelled') return '任务已取消，未回传来源聊天。'
  const delivery = relay.delivery
  const retryNote = relayDeliveryRetryNote(delivery)
  if (relay.status === 'failed') {
    return retryNote ? `执行失败；${retryNote}` : '执行失败，可查看错误原因。'
  }
  if (retryNote) return `执行完成；${retryNote}`
  if (delivery?.status === 'sent') return '执行完成，结果已回传来源聊天。'
  return '执行完成；完整内容请到目标会话查看。'
}

/**
 * 取消运行中的转发任务：先落 cancelled 终态，再停止目标执行会话。
 * 必须校验智能会话已启用、来源会话匹配且目标项目仍在管辖范围内。
 * 若任务已处于终态则幂等返回当前记录，不重复触发停止。
 */
export function cancelStewardRelay(
  relayId: string,
  originSessionId: string,
  reason?: string,
): { relay: StewardRelay; alreadySettled: boolean } {
  const config = getStewardConfig()
  if (!config.enabled) throw new Error('智能会话未启用')
  const trimmedId = relayId.trim()
  if (!trimmedId) throw new Error('relayId 不能为空')
  const trimmedOrigin = originSessionId.trim()
  if (!trimmedOrigin) throw new Error('缺少来源会话，无法取消转发')

  pruneStewardRelays()
  const existing = readIndex().relays.find((item) => item.id === trimmedId)
  if (!existing || existing.origin.sessionId !== trimmedOrigin || !isRelayWorkspaceInScope(existing.workspaceId, config, new Map())) {
    throw new Error('转发记录不存在')
  }
  if (existing.status !== 'running') {
    return { relay: existing, alreadySettled: true }
  }

  const cancelReason = reason?.trim() || '已取消执行'
  const settled = applySettlement(existing.id, {
    status: 'cancelled',
    error: cancelReason,
    result: {
      outcome: 'cancelled',
      error: cancelReason,
      truncated: false,
      originalChars: 0,
      messageCount: 0,
      completedAt: Date.now(),
    },
  })
  if (!settled) {
    const latest = readIndex().relays.find((item) => item.id === trimmedId) ?? existing
    return { relay: latest, alreadySettled: true }
  }
  stopRelayTarget(settled.sessionId)
  return { relay: settled, alreadySettled: false }
}

/** 模型 / renderer 可见的脱敏投影；绝不包含 origin 与完整消息。 */
export function toStewardRelayDto(relay: StewardRelay): StewardRelayDto {
  const startedAt = relay.startedAt ?? relay.createdAt
  const elapsedMs = relay.status === 'running'
    ? Math.max(0, Date.now() - startedAt)
    : relay.completedAt !== undefined
      ? Math.max(0, relay.completedAt - startedAt)
      : undefined
  const health = relay.status === 'running' && elapsedMs !== undefined
    ? classifyRelayHealth(elapsedMs)
    : undefined
  return {
    relayId: relay.id,
    assignmentId: relay.assignmentId,
    workspaceId: relay.workspaceId,
    sessionId: relay.sessionId,
    sessionTitle: relay.sessionTitle,
    status: relay.status,
    channelId: relay.channelId,
    modelId: relay.modelId,
    executionMode: relay.executionMode,
    createdAt: relay.createdAt,
    updatedAt: relay.updatedAt,
    completedAt: relay.completedAt,
    elapsedMs,
    health,
    result: relay.result,
    delivery: deliveryForView(relay),
    note: relayNote(relay),
  }
}

export function getStewardRelayDto(relayId: string, originSessionId?: string): StewardRelayDto | undefined {
  const relay = getStewardRelay(relayId, originSessionId)
  return relay ? toStewardRelayDto(relay) : undefined
}

export function listStewardRelayDtos(filter: StewardRelayListFilter = {}): StewardRelayDto[] {
  return listStewardRelays(filter).map(toStewardRelayDto)
}

export interface StewardRouterRelaySnapshotItem {
  relayId: string
  assignmentId: string
  workspaceId: string
  workspaceName: string
  sessionTitle: string
  status: StewardRelayStatus
  elapsedMs?: number
  health?: StewardRelayHealth
  summary?: string
  error?: string
}

/**
 * 为智能会话（Router）的每轮动态上下文构建紧凑状态快照。
 * 仅暴露脱敏元数据（不含 origin / webhook / 原始消息），严格按 originSessionId 隔离。
 */
export function getStewardRouterRelaysSnapshot(originSessionId: string): {
  running: StewardRouterRelaySnapshotItem[]
  recentSettled: StewardRouterRelaySnapshotItem[]
} {
  const relays = listStewardRelayDtos({ originSessionId, limit: 30 })
  const workspaceNames = new Map<string, string>()
  const resolveWorkspaceName = (workspaceId: string): string => {
    const cached = workspaceNames.get(workspaceId)
    if (cached !== undefined) return cached
    const name = getAgentWorkspace(workspaceId)?.name ?? workspaceId
    workspaceNames.set(workspaceId, name)
    return name
  }

  const running: StewardRouterRelaySnapshotItem[] = []
  const recentSettled: StewardRouterRelaySnapshotItem[] = []
  const recentWindowCutoff = Date.now() - 30 * 60_000

  for (const relay of relays) {
    if (relay.status === 'running') {
      running.push({
        relayId: relay.relayId,
        assignmentId: relay.assignmentId,
        workspaceId: relay.workspaceId,
        workspaceName: resolveWorkspaceName(relay.workspaceId),
        sessionTitle: relay.sessionTitle,
        status: relay.status,
        elapsedMs: relay.elapsedMs,
        health: relay.health,
      })
      continue
    }
    if (recentSettled.length >= 5) continue
    const settledAt = relay.completedAt ?? relay.updatedAt
    if (settledAt < recentWindowCutoff) continue
    const rawSummary = relay.result?.summary
    const rawError = relay.result?.error
    recentSettled.push({
      relayId: relay.relayId,
      assignmentId: relay.assignmentId,
      workspaceId: relay.workspaceId,
      workspaceName: resolveWorkspaceName(relay.workspaceId),
      sessionTitle: relay.sessionTitle,
      status: relay.status,
      elapsedMs: relay.elapsedMs,
      summary: rawSummary ? truncate(rawSummary.replace(/\s+/g, ' ').trim(), 160) : undefined,
      error: rawError ? truncate(rawError.replace(/\s+/g, ' ').trim(), 160) : undefined,
    })
  }

  return { running, recentSettled }
}
