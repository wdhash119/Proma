/**
 * 管家中继服务。
 *
 * 目标：把用户在管家会话（或 IM）里说的话，转给某个项目里已有的活跃会话，
 * 完成后把结果带回来。它不是任务管理系统：没有验收、没有复杂状态机，
 * 只有一条轻量的转发记录，用于异步回传与清理。
 *
 * 关键约束：
 * - 同一会话同一时刻只允许一条中继在跑，创建时同步预留目标，终态释放；
 * - 来源（平台 / 聊天 / 回复上下文）在创建时固化成快照，回传只读快照；
 * - 结果只认本轮 onComplete 中晚于 startedAt 的 assistant 文本，不回读会话旧答案；
 * - running 记录不会被静默丢弃：超时、目标失效、进程重启都会落到明确终态。
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import type {
  AgentMessage,
  AgentSessionMeta,
  CreateStewardRelayInput,
  SDKMessage,
  StewardConfig,
  StewardRelay,
  StewardRelayStatus,
} from '@proma/shared'
import { getStewardDir, getStewardRelaysPath } from './config-paths'
import { readJsonFileSafe, writeJsonFileAtomic } from './safe-file'
import {
  createAgentSession,
  extractSdkMessageText,
  getAgentSessionMeta,
  listAgentSessions,
} from './agent-session-manager'
import { getAgentWorkspace } from './agent-workspace-manager'
import { isAgentSessionBusy, listActiveSessionIds } from './agent-active-session-registry'
import { runRegisteredHeadlessAgent, stopRegisteredAgent } from './agent-headless-runner-registry'
import { getStewardConfig } from './steward-service'
import { isWorkspaceInScope } from './steward-policy'
import { notifyStewardRelaysChanged } from './steward-events'
import { getBridgeSessionOrigin } from './bridge-origin-registry'
import { sendBridgeText } from './bridge-outbound-registry'

const INDEX_VERSION = 2
const DEFAULT_RELAY_TIMEOUT_MS = 2 * 60 * 60 * 1000
const MAX_RESULT_CHARS = 1_500
const MAX_PROMPT_CHARS = 12_000
const NO_NEW_TEXT = '执行结束，但没有新的文本回复。'

/** 本轮进程实例标识：running 记录的 runOwnerId 不等于它，即说明来自更早的进程。 */
const RUN_OWNER_ID = randomUUID()

/** 已预留、但 runner 尚未登记为活跃的目标会话；关闭“创建到真正启动”之间的并发窗口。 */
const reservedSessionIds = new Set<string>()

let relayTimeoutMs = DEFAULT_RELAY_TIMEOUT_MS

/** 仅供测试缩短超时；传空值恢复默认。 */
export function setStewardRelayTimeoutForTests(ms?: number): void {
  relayTimeoutMs = typeof ms === 'number' && ms > 0 ? ms : DEFAULT_RELAY_TIMEOUT_MS
}

interface StewardRelayIndex {
  version: number
  relays: StewardRelay[]
}

interface RelaySettlement {
  status: Exclude<StewardRelayStatus, 'running'>
  error?: string
  resultSummary?: string
}

/** headless 完成回调的附加信息；agent-service 转发，旧调用方可能不传。 */
interface RelayRunCompleteOptions {
  stoppedByUser?: boolean
  startedAt?: number
}

function readIndex(): StewardRelayIndex {
  const raw = readJsonFileSafe<Partial<StewardRelayIndex>>(getStewardRelaysPath())
  if (!raw || !Array.isArray(raw.relays)) return { version: INDEX_VERSION, relays: [] }
  return {
    version: INDEX_VERSION,
    relays: raw.relays.filter(isRelayRecord),
  }
}

function writeIndex(index: StewardRelayIndex): void {
  mkdirSync(getStewardDir(), { recursive: true })
  writeJsonFileAtomic(getStewardRelaysPath(), index)
  notifyStewardRelaysChanged()
}

function isRelayRecord(value: unknown): value is StewardRelay {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return typeof record.id === 'string'
    && typeof record.workspaceId === 'string'
    && typeof record.sessionId === 'string'
    && typeof record.message === 'string'
    && typeof record.status === 'string'
    && typeof record.origin === 'object'
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value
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
    relay.updatedAt = now
    relay.completedAt = now
    reservedSessionIds.delete(relay.sessionId)
    changed = true
  }
  return changed
}

function recordDeliveryError(relayId: string, message: string): void {
  const index = readIndex()
  const relay = index.relays.find((item) => item.id === relayId)
  if (!relay) return
  relay.deliveryError = truncate(message, 300)
  relay.updatedAt = Date.now()
  writeIndex(index)
}

/**
 * 回传结果到来源聊天。
 *
 * 只使用记录里的来源快照：创建后来源注册表可能已被别的聊天覆盖。
 * 发送失败或平台未注册都要落到 deliveryError，不能只写日志。
 */
async function deliverRelayOutcome(relay: StewardRelay): Promise<void> {
  const { platform, chatId, contextToken } = relay.origin
  if (relay.status === 'cancelled') return
  if (!platform || !chatId) return

  const headline = relay.status === 'completed' ? '【管家转发完成】' : '【管家转发失败】'
  const body = relay.status === 'completed'
    ? relay.resultSummary ?? NO_NEW_TEXT
    : relay.error ?? '执行失败'
  const text = `${headline}${relay.sessionTitle}\n\n${body}`

  try {
    const sent = await sendBridgeText(platform, chatId, text, { contextToken })
    if (!sent) recordDeliveryError(relay.id, `来源平台 ${platform} 未注册发送通道，结果未回传`)
  } catch (sendError) {
    recordDeliveryError(relay.id, sendError instanceof Error ? sendError.message : String(sendError))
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
  if (settlement.error !== undefined) relay.error = truncate(settlement.error, 500)
  if (settlement.resultSummary !== undefined) relay.resultSummary = settlement.resultSummary
  relay.updatedAt = now
  relay.completedAt = now
  writeIndex(index)
  releaseReservation(relay.sessionId, index)
  return relay
}

async function settleRelay(relayId: string, settlement: RelaySettlement): Promise<boolean> {
  const relay = applySettlement(relayId, settlement)
  if (!relay) return false
  await deliverRelayOutcome(relay)
  return true
}

/**
 * 只取本轮新产生的 assistant 文本；没有就明确说明，绝不回退到会话里的旧答案。
 *
 * orchestrator 完成回调传回的是磁盘读回的原始行：当前为 SDK 格式
 * （type / message.content / _createdAt），旧会话可能仍是扁平 AgentMessage，
 * 两种形态都必须兼容。只按扁平契约的 role/createdAt 过滤会让 SDK 行恒空，
 * 目标会话明明已回答却被误报「没有新的文本回复」。
 */
function currentRunAssistantText(messages: AgentMessage[] | undefined, startedAt: number): string {
  const fresh: string[] = []
  for (const message of messages ?? []) {
    const record = message as unknown as Record<string, unknown>
    if (record.type === 'assistant') {
      // SDK 行：时间戳在 _createdAt，正文在 message.content 的 text 块
      if (typeof record._createdAt !== 'number' || record._createdAt < startedAt) continue
      const text = extractSdkMessageText(message as unknown as SDKMessage).trim()
      if (text) fresh.push(text)
      continue
    }
    // 旧扁平格式（历史会话）
    if (message.role !== 'assistant') continue
    if (typeof message.createdAt !== 'number' || message.createdAt < startedAt) continue
    const text = typeof message.content === 'string' ? message.content.trim() : ''
    if (text) fresh.push(text)
  }
  const last = fresh.length > 0 ? fresh[fresh.length - 1]! : undefined
  return last ? truncate(last, MAX_RESULT_CHARS) : NO_NEW_TEXT
}

function stopRelayTarget(sessionId: string): void {
  try {
    stopRegisteredAgent(sessionId)
  } catch (stopError) {
    // stopper 未初始化或会话已结束都不影响记录落终态。
    console.warn('[管家] 停止中继目标会话失败:', stopError)
  }
}

/**
 * 清理中继记录；在每次读写前惰性执行。
 *
 * - running 记录永不直接删除：目标会话失效时先停止真实运行，再落 cancelled；
 * - 终态记录在目标会话被删除或来源会话归档后清理；
 * - 顺带处理重启遗留的 running 与超时未收尾的记录。
 */
export function pruneStewardRelays(): number {
  const index = readIndex()
  let changed = reconcileInterruptedRelays(index)
  const sessions = new Map(listAgentSessions().map((session) => [session.id, session]))
  const before = index.relays.length
  const removals = new Set<string>()
  const cancellations: Array<{ id: string; reason: string; status: 'failed' | 'cancelled' }> = []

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

    // 目标会话被删除、来源会话归档后，终态记录不再有阅读价值。
    if (!target || originArchived) removals.add(relay.id)
  }

  if (removals.size > 0) {
    index.relays = index.relays.filter((relay) => !removals.has(relay.id))
    changed = true
  }
  if (changed) writeIndex(index)

  for (const { id, reason, status } of cancellations) {
    // 先落终态再停止：即使 stopper 同步触发完成回调，也只能看到非 running 状态。
    const settled = applySettlement(id, { status, error: reason })
    if (!settled) continue
    stopRelayTarget(settled.sessionId)
    void deliverRelayOutcome(settled)
  }

  return before - index.relays.length
}

function resolveTargetSession(
  workspaceId: string,
  sessionId: string | undefined,
  channelId: string,
  modelId?: string,
): { session: AgentSessionMeta; created: boolean } {
  const busy = collectBusySessionIds()

  if (sessionId) {
    const meta = getAgentSessionMeta(sessionId)
    if (!meta || meta.workspaceId !== workspaceId) throw new Error('目标会话不属于该项目')
    if (meta.archived) throw new Error('目标会话已归档')
    if (isSessionBusy(meta.id, busy)) throw new Error('目标会话正在运行，请稍后再试')
    return { session: meta, created: false }
  }

  const candidates = listAgentSessions()
    .filter((session) => session.workspaceId === workspaceId)
    .filter((session) => !session.archived && !session.isDraft)
    .filter((session) => !session.sourceDelegationId && !session.sourceAutomationId)
    .sort((a, b) => b.updatedAt - a.updatedAt)

  const reusable = candidates.find((session) => !isSessionBusy(session.id, busy))
  if (reusable) return { session: reusable, created: false }

  const workspace = getAgentWorkspace(workspaceId)
  const created = createAgentSession(
    `${workspace?.name ?? '项目'} · 管家转发`,
    channelId,
    workspaceId,
    modelId,
  )
  return { session: created, created: true }
}

function startRelayRun(relay: StewardRelay, channelId: string, modelId?: string): void {
  const timeout = setTimeout(() => {
    // 先落终态再停止：停止引发的 onComplete 会因状态已不是 running 被忽略。
    const settled = applySettlement(relay.id, { status: 'failed', error: '执行超时' })
    if (!settled) return
    stopRelayTarget(relay.sessionId)
    void deliverRelayOutcome(settled)
  }, relayTimeoutMs)
  timeout.unref?.()

  void runRegisteredHeadlessAgent({
    sessionId: relay.sessionId,
    userMessage: truncate(relay.message, MAX_PROMPT_CHARS),
    channelId,
    modelId,
    workspaceId: relay.workspaceId,
    permissionModeOverride: 'bypassPermissions',
    triggeredBy: 'automation',
    startedAt: relay.startedAt,
  }, {
    source: 'steward',
    onError: (message) => {
      clearTimeout(timeout)
      void settleRelay(relay.id, { status: 'failed', error: message || '执行失败' })
    },
    onComplete: (messages: AgentMessage[] | undefined, opts?: RelayRunCompleteOptions) => {
      clearTimeout(timeout)
      if (opts?.stoppedByUser === true) {
        void settleRelay(relay.id, { status: 'cancelled', error: '执行已被停止' })
        return
      }
      const startedAt = opts?.startedAt ?? relay.startedAt ?? relay.createdAt
      void settleRelay(relay.id, {
        status: 'completed',
        resultSummary: currentRunAssistantText(messages, startedAt),
      })
    },
    onTitleUpdated: () => { /* 不改写目标会话标题 */ },
  }).catch((runError) => {
    clearTimeout(timeout)
    void settleRelay(relay.id, {
      status: 'failed',
      error: runError instanceof Error ? runError.message : String(runError),
    })
  })
}

/**
 * 创建中继并立即返回。
 *
 * 目标会话优先复用该项目最近活跃且不忙的普通会话；没有则新建。
 * 目标在返回前同步预留，防止并发创建重入同一会话。
 */
export function createStewardRelay(input: CreateStewardRelayInput): StewardRelay {
  const config = getStewardConfig()
  if (!config.enabled) throw new Error('管家未启用')

  const message = input.message.trim()
  if (!message) throw new Error('message 不能为空')

  const workspace = getAgentWorkspace(input.workspaceId)
  if (!workspace || !isWorkspaceInScope(workspace, config)) {
    throw new Error('目标项目不存在，或不在管家管辖范围内')
  }
  if (workspace.archivedAt) throw new Error('目标项目已归档')

  pruneStewardRelays()

  const target = resolveTargetSession(input.workspaceId, input.sessionId, input.channelId, input.modelId)
  // 创建即预留：runner 登记活跃之前，另一个并发创建不能选中同一会话。
  reservedSessionIds.add(target.session.id)

  const origin = getBridgeSessionOrigin(input.originSessionId)
  const now = Date.now()
  const relay: StewardRelay = {
    id: randomUUID(),
    workspaceId: workspace.id,
    sessionId: target.session.id,
    sessionTitle: target.session.title,
    // 固化来源快照；之后回传不再查询运行时注册表。
    origin: {
      sessionId: input.originSessionId,
      platform: origin?.platform,
      chatId: origin?.chatId,
      contextToken: origin?.contextToken,
    },
    message,
    // 固化本轮执行渠道/模型，供事后核实（目标会话 meta 不会被回写）。
    channelId: input.channelId,
    modelId: input.modelId,
    status: 'running',
    startedAt: now,
    runOwnerId: RUN_OWNER_ID,
    createdAt: now,
    updatedAt: now,
  }

  const index = readIndex()
  index.relays.push(relay)
  writeIndex(index)

  startRelayRun(relay, input.channelId, input.modelId)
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
export function getStewardRelay(relayId: string): StewardRelay | undefined {
  pruneStewardRelays()
  const config = getStewardConfig()
  if (!config.enabled) return undefined
  const relay = readIndex().relays.find((item) => item.id === relayId)
  if (!relay || !isRelayWorkspaceInScope(relay.workspaceId, config, new Map())) return undefined
  return relay
}

/** 列出中继记录；默认只返回最近 50 条，并按当前管家配置过滤范围。 */
export function listStewardRelays(filter: {
  status?: StewardRelayStatus
  workspaceId?: string
  limit?: number
} = {}): StewardRelay[] {
  pruneStewardRelays()
  const config = getStewardConfig()
  if (!config.enabled) return []

  const scopeCache = new Map<string, boolean>()
  let relays = readIndex().relays
    .filter((relay) => isRelayWorkspaceInScope(relay.workspaceId, config, scopeCache))
  if (filter.status) relays = relays.filter((relay) => relay.status === filter.status)
  if (filter.workspaceId) relays = relays.filter((relay) => relay.workspaceId === filter.workspaceId)
  return relays
    .slice()
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, filter.limit ?? 50)
}
