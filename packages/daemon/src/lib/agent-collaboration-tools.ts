/**
 * Agent 内置协作会话工具
 *
 * 通过 Pi custom tools 暴露 Proma Agent 子会话委派能力。
 * Skill 负责判断何时协作；这里负责受控创建真实 Agent 会话、运行、等待和停止。
 */

import { randomUUID } from 'node:crypto'
import type {
  AgentDelegationRole,
  AgentDelegationStatus,
  AgentMessage,
  AgentSessionMeta,
  AgentStreamPayload,
  AgentThinkingLevel,
  AskUserRequest,
  PermissionRequest,
  PromaPermissionMode,
  SDKMessage,
} from '@proma/shared'
import { defineKernelTool } from '@proma/agent-kernel'
import type { KernelToolDefinition, KernelToolResult } from '@proma/agent-kernel'
import {
  createAgentSession,
  getAgentSessionMeta,
  getAgentSessionSDKMessages,
  listAgentSessions,
  updateAgentSessionMeta,
} from './agent-session-manager'
import { getAgentWorkspace } from './agent-workspace-manager'
import { formatPendingCandidatesForWake } from './memory-candidate-service'
import {
  isRegisteredSessionActive,
  runRegisteredHeadlessAgent,
  steerRegisteredAgent,
  stopRegisteredAgent,
  wakeRegisteredCoordinator,
} from './agent-headless-runner-registry'
import {
  DEFAULT_DELEGATION_WAIT_SECONDS,
  DEEP_RESEARCH_STAGES,
  DEEP_RESEARCH_STAGE_LABELS,
  DEEP_RESEARCH_TRACKS,
  MAX_DELEGATION_WAIT_SECONDS,
  MAX_RUNNING_DELEGATIONS_PER_PARENT,
  buildRecoveredDelegationState,
  buildDelegationTaskWithSharedContext,
  buildDelegationPrompt,
  createToolCallIdempotencyCache,
  hasAbnormalDelegation,
  normalizeDelegationStatus,
  resolveDelegationPermissionMode,
  type DeepResearchStage,
  type DeepResearchTrack,
} from './agent-collaboration-utils'
import { listChannels } from './channel-manager'
import {
  isVerifierAgentName,
  listAvailableAgentModelsAcrossChannels,
  resolveDelegationTarget,
  resolveDelegationTargetWithPolicy,
  resolveVerifierDelegationTarget,
  type DelegationPolicyResolution,
  type DelegationPolicySnapshot,
} from './delegation-target'
import {
  resolveAgentExecutionMode,
  resolveDelegationConcurrencyCap,
  resolveVerifierConcurrencyCap,
  type CollaborationBoardMessageKind,
  type CollaborationBoardState,
  type CollaborationBoardTaskStatus,
} from '@proma/shared'
import {
  createCollaborationBoardTasks,
  drainPendingCollaborationBoardWakeEvents,
  getCollaborationBoard,
  hasActiveCollaborationBoardWakeListeners,
  peekPendingCollaborationBoardWakeEvents,
  postCollaborationBoardMessage,
  registerCollaborationBoardEventBus,
  registerCollaborationBoardIdleWakeObserver,
  subscribeCollaborationBoardEvents,
  updateCollaborationBoardTask,
  type CollaborationBoardWakeEvent,
  type UpdateCollaborationBoardTaskPatch,
} from './agent-collaboration-board'
import { serializePiToolResultPayload } from './adapters/pi-tool-result-json'

interface CollaborationToolContext {
  sessionId: string
  channelId: string
  modelId?: string
  workspaceId?: string
  permissionMode?: PromaPermissionMode
  triggeredBy?: 'user' | 'automation' | 'delegation'
  /** 本轮生效的委派策略快照；缺省 = 默认模式，行为与历史一致。 */
  delegationPolicy?: DelegationPolicySnapshot
}

interface DelegationRecord {
  delegationId: string
  parentSessionId: string
  childSessionId: string
  channelId: string
  modelId?: string
  title: string
  agentName?: string
  boardTaskId?: string
  pipelineStage?: DeepResearchStage
  pipelineTrack?: DeepResearchTrack
  pipelineRound?: number
  thinkingLevel?: AgentThinkingLevel
  role: AgentDelegationRole
  goal: string
  permissionMode: PromaPermissionMode
  status: AgentDelegationStatus
  startedAt: number
  completedAt?: number
  error?: string
  resultSummary?: string
  /** 子会话进入终态后是否已交付给协调器（wait_for_delegations / get_delegation_results / 自动唤醒）。 */
  deliveredToCoordinator?: boolean
  completion: Promise<void>
  resolveCompletion: () => void
}


const RESULT_SUMMARY_CHAR_LIMIT = 50_000
const WAIT_RESULT_PREVIEW_CHAR_LIMIT = 1_200
const GET_RESULT_DEFAULT_CHAR_LIMIT = 10_000
const BOARD_NOTES_COMPACT_CHAR_LIMIT = 300
const BOARD_GET_DEFAULT_MESSAGE_LIMIT = 15
const DELEGATION_GOAL_CHAR_LIMIT = 1_000
/** 自动唤醒消息里最多展开的看板动态条数，其余折叠为计数提示。 */
const WAKE_BOARD_EVENT_LIST_LIMIT = 10
const WAKE_BOARD_EVENT_SUMMARY_CHAR_LIMIT = 400
/** 非协同模式唤醒消息中看板快照的 notes 截断长度。 */
const WAKE_BOARD_SNAPSHOT_NOTES_CHAR_LIMIT = 300
/** 单次唤醒消息中最多展开摘要的已完成子 Agent 数，其余只给 delegationId 提示按需读取。 */
const WAKE_FINISHED_DELEGATION_PREVIEW_LIMIT = 20
/** wait_for_delegations 返回的看板事件列表上限与单条摘要截断长度。 */
const WAIT_WAKE_EVENT_LIST_LIMIT = 10
const WAIT_WAKE_EVENT_SUMMARY_CHAR_LIMIT = 600
/** 子 Agent 初始 prompt 中看板历史动态单条内容截断长度（完整内容可用 board_get 查看）。 */
const DELEGATION_PROMPT_BOARD_MESSAGE_CHAR_LIMIT = 400
/** get_delegation_results 单次调用的总字符预算，避免多条大结果一次性挤爆主会话上下文。 */
const DELEGATION_RESULTS_TOTAL_CHAR_BUDGET = 60_000
const coordinatorBoardMessageCursors = new Map<string, string>()

export function resetCoordinatorBoardMessageCursor(parentSessionId: string): void {
  coordinatorBoardMessageCursors.delete(parentSessionId)
}
/** live Map 中保留的已结束委派上限，超出时按完成时间清理最老的（持久化仍可回查） */
const MAX_RETAINED_FINISHED_DELEGATIONS = 200

const delegations = new Map<string, DelegationRecord>()
// Pi 的 provider/retry 流可能重放同一个 tool call；委派会创建真实会话，必须幂等。
const piDelegateAgentCalls = createToolCallIdempotencyCache<PiDelegationToolResult>()
const piDelegateAgentsCalls = createToolCallIdempotencyCache<PiBatchDelegationResult>()

// ===== 协调器中断恢复与自动唤醒 =====

/** 合并短时间内的并发 worker/verifier 回复，避免连续触发多次协调器唤醒。 */
const COORDINATOR_AUTO_WAKE_DEBOUNCE_MS = 800
const activeWaiterCountBySession = new Map<string, number>()
const activeWaitYieldResolvers = new Map<string, Set<() => void>>()
const blockedEventWakeListeners = new Map<string, Set<() => void>>()
/** 拥有委派记录（含已结束保留项）的父会话集合；避免唤醒资格判定每次遍历全部 delegations。 */
const delegationParentSessions = new Set<string>()
const stoppedByUserSessions = new Set<string>()
const autoWakeTimers = new Map<string, ReturnType<typeof setTimeout>>()

/**
 * 当用户向正在 `wait_for_delegations` 阻塞等待的主会话发送新消息时，
 * 立即优雅让出所有等待屏障（不取消/不中断任何运行中的子会话），
 * 使主会话可即时响应用户对话；子会话完成后自动通过异步事件唤醒主会话跟进。
 */
export function yieldActiveDelegationWaiters(parentSessionId: string): boolean {
  const resolvers = activeWaitYieldResolvers.get(parentSessionId)
  if (!resolvers || resolvers.size === 0) return false
  const pending = Array.from(resolvers)
  resolvers.clear()
  activeWaitYieldResolvers.delete(parentSessionId)
  for (const resolve of pending) {
    resolve()
  }
  return true
}

function isCollaborationWakeEligibleSession(parentSessionId: string): boolean {
  const parentMeta = getAgentSessionMeta(parentSessionId)
  if (!parentMeta?.channelId) return false
  if (resolveAgentExecutionMode(parentMeta.delegationPolicy) === 'collaboration') {
    return true
  }
  const board = getCollaborationBoard(parentSessionId)
  if (board.tasks.length > 0 || (board.messages?.length ?? 0) > 0) {
    return true
  }
  // 任意执行模式（标准 / 委派 / 协同 / 深研）只要存在本会话派发的委派记录，
  // 子代理完成后均应作为异步事件自动唤醒主会话跟进处理。
  return delegationParentSessions.has(parentSessionId)
}

/** 运行中委派进入阻塞（ask_user / permission）时，唤醒正停在等待屏障上的父会话。 */
function notifyBlockedEventWakeListeners(parentSessionId: string): void {
  const listeners = blockedEventWakeListeners.get(parentSessionId)
  if (!listeners || listeners.size === 0) return
  for (const listener of Array.from(listeners)) {
    try {
      listener()
    } catch (error) {
      console.error('[协作工具] 阻塞事件唤醒监听器执行失败:', error)
    }
  }
}

function subscribeBlockedEventWake(parentSessionId: string, listener: () => void): () => void {
  const listeners = blockedEventWakeListeners.get(parentSessionId) ?? new Set<() => void>()
  listeners.add(listener)
  blockedEventWakeListeners.set(parentSessionId, listeners)
  return () => {
    const current = blockedEventWakeListeners.get(parentSessionId)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) blockedEventWakeListeners.delete(parentSessionId)
  }
}

/** 等待屏障因阻塞事件返回时，把本次交付的阻塞事件标记为已通知，避免回合结束后重复自动唤醒。 */
function markBlockedEventsNotified(parentSessionId: string): void {
  for (const be of getUnnotifiedBlockedEvents(parentSessionId)) {
    be.notifiedToCoordinator = true
  }
}

function getUnacknowledgedFinishedDelegations(parentSessionId: string): DelegationRecord[] {
  return Array.from(delegations.values()).filter(
    (item) => item.parentSessionId === parentSessionId
      && item.status !== 'running'
      && item.deliveredToCoordinator !== true,
  )
}

function getUnnotifiedBlockedEvents(parentSessionId: string): BlockedEvent[] {
  const result: BlockedEvent[] = []
  for (const be of blockedEvents.values()) {
    if (be.resolved || be.notifiedToCoordinator) continue
    const record = delegations.get(be.delegationId)
    if (record && record.parentSessionId === parentSessionId && record.status === 'running') {
      result.push(be)
    }
  }
  return result
}

function buildCoordinatorAutoWakeMessage(
  parentSessionId: string,
  boardEvents: CollaborationBoardWakeEvent[],
  finishedDelegations: DelegationRecord[],
  pendingBlockedEvents: BlockedEvent[] = [],
): string {
  const parentMeta = getAgentSessionMeta(parentSessionId)
  const executionMode = resolveAgentExecutionMode(parentMeta?.delegationPolicy)
  const isCollaboration = executionMode === 'collaboration'
  const lines: string[] = [
    isCollaboration
      ? '[协同模式异步事件] 后台子 Agent 或共享看板有新进展，请基于以下最新动态跟进处理：'
      : '[异步委派事件] 后台子 Agent 返回了新结果或事件，请基于以下最新动态跟进处理并向用户同步：',
  ]

  if (boardEvents.length > 0) {
    lines.push('', '### 新看板动态')
    const shownBoardEvents = boardEvents.slice(-WAKE_BOARD_EVENT_LIST_LIMIT)
    const foldedBoardEvents = boardEvents.length - shownBoardEvents.length
    if (foldedBoardEvents > 0) {
      lines.push(`- 另有 ${foldedBoardEvents} 条较早动态已折叠，可用 board_get 分页查看。`)
    }
    for (const ev of shownBoardEvents) {
      const taskPart = ev.taskId ? ` [${ev.taskId}]` : ''
      lines.push(`- (${ev.type})${taskPart} ${truncateText(ev.summary, WAKE_BOARD_EVENT_SUMMARY_CHAR_LIMIT)}`)
    }
  }

  if (finishedDelegations.length > 0) {
    lines.push('', '### 已返回结果的子 Agent')
    const orderedFinished = [...finishedDelegations].sort((a, b) => (a.completedAt ?? 0) - (b.completedAt ?? 0))
    const previewRecords = orderedFinished.slice(-WAKE_FINISHED_DELEGATION_PREVIEW_LIMIT)
    const foldedRecords = orderedFinished.slice(0, -WAKE_FINISHED_DELEGATION_PREVIEW_LIMIT)
    if (foldedRecords.length > 0) {
      const foldedIds = foldedRecords.map((record) => `${record.delegationId}(${record.status})`).join(', ')
      lines.push(`- 另有 ${foldedRecords.length} 个更早结束的子 Agent 未展开摘要，可用 get_delegation_results 按需读取: ${foldedIds}`)
    }
    for (const record of previewRecords) {
      const name = record.agentName ? `@${record.agentName}` : record.title
      const taskPart = record.boardTaskId ? ` [${record.boardTaskId}]` : ''
      const detail = record.error
        ? `错误: ${truncateText(record.error, 600)}`
        : record.resultSummary
          ? `摘要: ${truncateText(record.resultSummary, 1200)}${record.resultSummary.length > 1200 ? '（完整内容可调用 get_delegation_results 读取）' : ''}`
          : '无摘要'
      lines.push(`- ${name}${taskPart} (delegationId=${record.delegationId}, status=${record.status}): ${detail}`)
    }
  }

  if (pendingBlockedEvents.length > 0) {
    lines.push('', '### 需要代答或审批的阻塞子 Agent')
    for (const be of pendingBlockedEvents) {
      const record = delegations.get(be.delegationId)
      const name = record?.agentName ? `@${record.agentName}` : (record?.title ?? be.delegationId)
      const detail = be.type === 'ask_user'
        ? `提问: ${(be.askUserQuestions ?? []).map((q) => q.question).join(' / ')}`
        : `权限请求: 工具 ${be.permissionToolName ?? 'unknown'}`
      lines.push(`- ${name} (delegationId=${be.delegationId}, blockedEventId=${be.id}, type=${be.type}): ${detail}`)
    }
  }

  const running = Array.from(delegations.values()).filter(
    (item) => item.parentSessionId === parentSessionId && item.status === 'running',
  )
  if (running.length > 0) {
    lines.push('', `### 仍在后台异步运行的子 Agent（${running.length}，完成后将自动推送新事件，无需阻塞等待）`)
    for (const item of running) {
      const name = item.agentName ? `@${item.agentName}` : item.title
      const taskPart = item.boardTaskId ? ` [${item.boardTaskId}]` : ''
      lines.push(`- ${name}${taskPart} (delegationId=${item.delegationId})`)
    }
  }

  const board = getCollaborationBoard(parentSessionId)
  // P2 单写者协议：向主控透出子 Agent 提交的待吸收持久化候选记忆
  const parentWorkspaceSlug = parentMeta?.workspaceId
    ? (getAgentWorkspace(parentMeta.workspaceId)?.slug ?? parentMeta.workspaceId)
    : undefined
  if (parentWorkspaceSlug) {
    const candidateSection = formatPendingCandidatesForWake(parentWorkspaceSlug, parentSessionId)
    if (candidateSection) {
      lines.push('', candidateSection)
    }
  }
  // 协同模式下本轮动态上下文已经附带看板任务列表，唤醒消息不再重复整份快照；
  // 其他执行模式若仍有看板任务，只保留 notes 截断后的压缩快照。
  if (board.tasks.length > 0 && !isCollaboration) {
    lines.push(
      '',
      '### 当前协同看板快照',
      formatBoardSnapshotForPrompt(board, { notesLimit: WAKE_BOARD_SNAPSHOT_NOTES_CHAR_LIMIT }),
    )
  }

  lines.push(
    '',
    isCollaboration
      ? '请按协同模式规则处理以上反馈（可调用 `steer_delegation`、`delegate_agent`、`continue_delegation`、`answer_delegation_question`、`board_update_task` 继续推进；若有其余子 Agent 仍在运行，处理完本批动态后可直接结束本轮，等待后续异步事件唤醒，无需调用 `wait_for_delegations` 阻塞主会话）。'
      : '请基于以上子 Agent 反馈跟进处理（必要时可调用 `get_delegation_results` 查看详情、`answer_delegation_question` 代答阻塞、`steer_delegation` 纠偏或 `continue_delegation` 续派；若仍有其他子 Agent 在后台运行，向用户简报当前进展后即可结束本轮，剩余子 Agent 完成后会自动再次唤醒）。',
  )
  return lines.join('\n')
}

function flushCoordinatorAutoWake(parentSessionId: string): void {
  autoWakeTimers.delete(parentSessionId)
  if (stoppedByUserSessions.has(parentSessionId)) return
  if ((activeWaiterCountBySession.get(parentSessionId) ?? 0) > 0) return
  if (hasActiveCollaborationBoardWakeListeners(parentSessionId)) return
  // 主会话当前仍在运行（例如正在与用户正常对话、执行 /compact 或生成回复）：保留事件缓冲，
  // 绝不打断当前对话，待本轮结束后由 notifyCoordinatorRunEnded 自动唤醒跟进。
  if (isRegisteredSessionActive(parentSessionId)) return
  if (!isCollaborationWakeEligibleSession(parentSessionId)) return

  const pendingBoardEvents = peekPendingCollaborationBoardWakeEvents(parentSessionId)
  const finishedDelegations = getUnacknowledgedFinishedDelegations(parentSessionId)
  const unnotifiedBlocked = getUnnotifiedBlockedEvents(parentSessionId)
  if (pendingBoardEvents.length === 0 && finishedDelegations.length === 0 && unnotifiedBlocked.length === 0) return

  const message = buildCoordinatorAutoWakeMessage(
    parentSessionId,
    pendingBoardEvents,
    finishedDelegations,
    unnotifiedBlocked,
  )
  const dispatched = wakeRegisteredCoordinator({ sessionId: parentSessionId, message })
  if (!dispatched) return

  // 仅在确认成功入队/启动后才清空已消费的唤醒事件，确保任何竞态下都不会丢失消息
  drainPendingCollaborationBoardWakeEvents(parentSessionId)
  for (const record of finishedDelegations) {
    record.deliveredToCoordinator = true
  }
  for (const be of unnotifiedBlocked) {
    be.notifiedToCoordinator = true
  }
}

function scheduleCoordinatorAutoWake(parentSessionId: string, delayMs = COORDINATOR_AUTO_WAKE_DEBOUNCE_MS): void {
  if (stoppedByUserSessions.has(parentSessionId)) return
  if ((activeWaiterCountBySession.get(parentSessionId) ?? 0) > 0) return
  if (hasActiveCollaborationBoardWakeListeners(parentSessionId)) return
  if (!isCollaborationWakeEligibleSession(parentSessionId)) return

  const existing = autoWakeTimers.get(parentSessionId)
  if (existing) clearTimeout(existing)
  const timer = setTimeout(() => flushCoordinatorAutoWake(parentSessionId), delayMs)
  autoWakeTimers.set(parentSessionId, timer)
}

/** 协调器开始新一轮执行（含用户手动恢复或 /compact）时调用：清除用户停止标记。 */
export function notifyCoordinatorRunStarted(sessionId: string): void {
  stoppedByUserSessions.delete(sessionId)
}

/** 协调器一轮执行结束（含 /compact 完成或异常中断）时调用：若有积压的 worker/verifier 唤醒事件则自动唤醒。 */
export function notifyCoordinatorRunEnded(sessionId: string, opts?: { stoppedByUser?: boolean }): void {
  if (opts?.stoppedByUser) {
    stoppedByUserSessions.add(sessionId)
    const timer = autoWakeTimers.get(sessionId)
    if (timer) {
      clearTimeout(timer)
      autoWakeTimers.delete(sessionId)
    }
    return
  }

  // 不在非停止分支删除 stoppedByUser 标记：标记只由 notifyCoordinatorRunStarted（新一轮真正开始）
  // 或用户恢复时清除，避免早失败路径误清用户停止标记。
  const hasPendingBoard = peekPendingCollaborationBoardWakeEvents(sessionId).length > 0
  const hasUnackFinished = getUnacknowledgedFinishedDelegations(sessionId).length > 0
  const hasUnnotifiedBlocked = getUnnotifiedBlockedEvents(sessionId).length > 0
  if (hasPendingBoard || hasUnackFinished || hasUnnotifiedBlocked) {
    scheduleCoordinatorAutoWake(sessionId)
  }
}

registerCollaborationBoardIdleWakeObserver((event) => {
  scheduleCoordinatorAutoWake(event.sessionId)
})

/** 父会话名下是否存在尚未解决的阻塞事件（子 Agent 提问或权限请求）。 */
function hasUnresolvedBlockedEvents(parentSessionId: string): boolean {
  for (const be of blockedEvents.values()) {
    if (be.resolved) continue
    const record = delegations.get(be.delegationId)
    if (record?.parentSessionId === parentSessionId) return true
  }
  return false
}

/**
 * 父会话是否仍有待收敛的后台工作：运行中的委派、未消费的看板唤醒事件、
 * 未交付的已结束委派、未解决的阻塞事件或待触发的自动唤醒定时器。
 * 供管家中继等多轮聚合场景判断会话是否可以正式落终态。
 */
export function hasPendingDelegationsOrWakes(parentSessionId: string): boolean {
  if (autoWakeTimers.has(parentSessionId)) return true
  const hasRunning = Array.from(delegations.values()).some(
    (item) => item.parentSessionId === parentSessionId && item.status === 'running',
  )
  if (hasRunning) return true
  if (peekPendingCollaborationBoardWakeEvents(parentSessionId).length > 0) return true
  if (getUnacknowledgedFinishedDelegations(parentSessionId).length > 0) return true
  return hasUnresolvedBlockedEvents(parentSessionId)
}

/**
 * 停止父会话名下全部运行中的子委派，并清理其待触发的自动唤醒定时器。
 * 返回实际停止的子委派数量。
 */
export function stopAllDelegationsForParent(parentSessionId: string): number {
  let stopped = 0
  for (const record of Array.from(delegations.values())) {
    if (record.parentSessionId !== parentSessionId || record.status !== 'running') continue
    try {
      stopRegisteredAgent(record.childSessionId)
    } catch (error) {
      // stopper 未初始化或子会话已结束都不影响记录收束。
      console.warn('[协作工具] 停止子委派失败:', error)
    }
    markDelegationFinished(record, 'cancelled')
    stopped++
  }
  const timer = autoWakeTimers.get(parentSessionId)
  if (timer) {
    clearTimeout(timer)
    autoWakeTimers.delete(parentSessionId)
  }
  return stopped
}

// ===== 阻塞事件追踪（Level 1: Blocked Event Bubbling） =====

interface BlockedEvent {
  id: string
  delegationId: string
  childSessionId: string
  type: 'ask_user' | 'permission'
  askUserRequestId?: string
  askUserQuestions?: Array<{ question: string; header?: string; options: Array<{ label: string; description?: string }> }>
  permissionRequestId?: string
  permissionToolName?: string
  resolved: boolean
  notifiedToCoordinator?: boolean
  createdAt: number
}

const blockedEvents = new Map<string, BlockedEvent>()
const MAX_RETAINED_BLOCKED_EVENTS = 200

/** 清理内存中过多的过期阻塞事件：仅移除已解决或所属委派记录已被清理的条目。 */
function pruneBlockedEvents(): void {
  if (blockedEvents.size <= MAX_RETAINED_BLOCKED_EVENTS) return
  const stale = Array.from(blockedEvents.values())
    .filter((be) => be.resolved || !delegations.has(be.delegationId))
    .sort((a, b) => a.createdAt - b.createdAt)
  const excess = blockedEvents.size - MAX_RETAINED_BLOCKED_EVENTS
  for (const be of stale.slice(0, excess)) {
    blockedEvents.delete(be.id)
  }
}

let _eventBusRegistered = false
let _eventBusRef: import('./agent-event-bus').AgentEventBus | null = null

export function registerCollaborationEventBus(eventBus: import('./agent-event-bus').AgentEventBus): void {
  registerCollaborationBoardEventBus(eventBus)
  if (_eventBusRegistered) return
  _eventBusRegistered = true
  _eventBusRef = eventBus

  eventBus.on((sessionId: string, payload: AgentStreamPayload) => {
    const record = Array.from(delegations.values()).find((d) => d.childSessionId === sessionId)
    if (!record || record.status !== 'running') return
    if (payload.kind !== 'proma_event') return

    const event = payload.event
    if (event.type === 'ask_user_request') {
      const req = event.request as AskUserRequest
      const blocked: BlockedEvent = {
        id: randomUUID(),
        delegationId: record.delegationId,
        childSessionId: sessionId,
        type: 'ask_user',
        askUserRequestId: req.requestId,
        askUserQuestions: req.questions.map((q) => ({
          question: q.question,
          header: q.header,
          options: q.options.map((o) => ({ label: o.label, description: o.description })),
        })),
        resolved: false,
        createdAt: Date.now(),
      }
      blockedEvents.set(blocked.id, blocked)
      pruneBlockedEvents()

      eventBus.emit(record.parentSessionId, {
        kind: 'proma_event',
        event: {
          type: 'delegation_blocked' as const,
          delegationId: record.delegationId,
          blockedEvent: blocked,
        } as import('@proma/shared').PromaEvent,
      })
      notifyBlockedEventWakeListeners(record.parentSessionId)
      scheduleCoordinatorAutoWake(record.parentSessionId)
    }

    if (event.type === 'permission_request') {
      const req = event.request as PermissionRequest
      const blocked: BlockedEvent = {
        id: randomUUID(),
        delegationId: record.delegationId,
        childSessionId: sessionId,
        type: 'permission',
        permissionRequestId: req.requestId,
        permissionToolName: req.toolName,
        resolved: false,
        createdAt: Date.now(),
      }
      blockedEvents.set(blocked.id, blocked)
      pruneBlockedEvents()

      eventBus.emit(record.parentSessionId, {
        kind: 'proma_event',
        event: {
          type: 'delegation_blocked' as const,
          delegationId: record.delegationId,
          blockedEvent: blocked,
        } as import('@proma/shared').PromaEvent,
      })
      notifyBlockedEventWakeListeners(record.parentSessionId)
      scheduleCoordinatorAutoWake(record.parentSessionId)
    }

    if (event.type === 'ask_user_resolved' || event.type === 'permission_resolved') {
      const requestId = 'requestId' in event ? (event as { requestId: string }).requestId : undefined
      if (requestId) {
        for (const be of blockedEvents.values()) {
          if (be.resolved) continue
          if (be.askUserRequestId === requestId || be.permissionRequestId === requestId) {
            be.resolved = true
            break
          }
        }
      }
    }
  })

  console.log('[协作工具] EventBus 阻塞事件监听已注册')
}

function getPendingBlockedEvents(delegationId: string): BlockedEvent[] {
  return Array.from(blockedEvents.values()).filter((be) => be.delegationId === delegationId && !be.resolved)
}

function getBlockedEventById(blockedEventId: string): BlockedEvent | undefined {
  return blockedEvents.get(blockedEventId)
}

/**
 * 清理内存中过多的已结束委派，避免 live Map 无界增长。
 * 仅清理 status !== 'running' 的记录；被清理项仍可通过持久化会话回查。
 */
function pruneFinishedDelegations(): void {
  const finished = Array.from(delegations.values()).filter((item) => item.status !== 'running')
  const excess = finished.length - MAX_RETAINED_FINISHED_DELEGATIONS
  if (excess <= 0) return
  const removedParents = new Set<string>()
  finished
    .sort((a, b) => (a.completedAt ?? 0) - (b.completedAt ?? 0))
    .slice(0, excess)
    .forEach((item) => {
      delegations.delete(item.delegationId)
      removedParents.add(item.parentSessionId)
    })
  for (const parentSessionId of removedParents) {
    const stillHasRecord = Array.from(delegations.values()).some((item) => item.parentSessionId === parentSessionId)
    if (!stillHasRecord) delegationParentSessions.delete(parentSessionId)
  }
}


function normalizeTitle(input: string | undefined, fallback: string): string {
  const trimmed = input?.trim()
  if (trimmed) return trimmed.slice(0, 80)
  return fallback.slice(0, 80)
}

function truncateText(text: string, limit: number): string {
  return text.length <= limit
    ? text
    : `${text.slice(0, limit)}\n\n[内容过长，已截断 ${text.length - limit} 字符]`
}

function assertNonBlank(value: string | undefined, field: string): string {
  const trimmed = value?.trim()
  if (!trimmed) {
    throw new Error(`${field} 不能为空`)
  }
  return trimmed
}

interface DelegateAgentArgs {
  title?: string
  /** 具名工作 Agent 标识（协作模式必填；深研模式推荐指定，如 worker-frontend / verifier / critic） */
  agentName?: string
  /** 协作模式必填：绑定共享实时看板中的任务 ID（例如 T-1） */
  boardTaskId?: string
  /** 深研模式必填：流水线阶段（implement / challenge / fix / reverify） */
  stage?: DeepResearchStage
  /** 深研模式可选：轨道定性（deep_coder=深度实现 / deep_investigator=只读根因排查） */
  track?: DeepResearchTrack
  /** 深研模式可选：当前迭代轮次（默认 1，重验不通过或主控抽检发现缺口时递增） */
  round?: number
  role?: AgentDelegationRole
  task: string
  expectedOutput?: string
  permissionMode?: PromaPermissionMode
  /** 跨供应商时的目标渠道；不传则继承父会话渠道。 */
  channelId?: string
  modelId?: string
  /** 子会话的目标思考强度；未传入时保持新会话默认值。 */
  thinkingLevel?: AgentThinkingLevel
}

function formatBoardSnapshotForPrompt(
  board: CollaborationBoardState,
  options: { notesLimit?: number; omitNotesExceptTaskId?: string } = {},
): string {
  if (board.tasks.length === 0) return '（看板暂无任务）'
  return board.tasks
    .map((task) => {
      const scopePart = task.ownedScope ? ` {${task.ownedScope}}` : ''
      const notesVisible = options.omitNotesExceptTaskId === undefined || task.id === options.omitNotesExceptTaskId
      const rawNotes = notesVisible ? task.notes : undefined
      const clippedNotes = rawNotes && options.notesLimit != null
        ? truncateText(rawNotes, options.notesLimit)
        : rawNotes
      const notePart = clippedNotes ? ` — ${clippedNotes}` : ''
      return `- ${task.id} [${task.status}] (@${task.assignee.replace(/^@+/, '')})${scopePart}: ${task.title}${notePart}`
    })
    .join('\n')
}

function formatBoardMessagesForPrompt(
  board: CollaborationBoardState,
  limit = 8,
  options: { contentLimit?: number } = {},
): string | undefined {
  const messages = board.messages ?? []
  if (messages.length === 0) return undefined
  return messages
    .slice(-limit)
    .map((msg) => {
      const mentionPart = msg.mentions && msg.mentions.length > 0
        ? ` → ${msg.mentions.map((m) => `@${m}`).join(' ')}`
        : ''
      const taskPart = msg.taskId ? ` [${msg.taskId}]` : ''
      const content = options.contentLimit != null
        ? truncateText(msg.content, options.contentLimit)
        : msg.content
      return `- ${msg.id} @${msg.author}${mentionPart}${taskPart}: ${content}`
    })
    .join('\n')
}

/** wait_for_delegations 返回看板事件时的紧凑视图：折叠完整 message 正文，避免一条消息带出数万字符。 */
function compactBoardWakeEventForPayload(event: CollaborationBoardWakeEvent): Record<string, unknown> {
  return {
    type: event.type,
    author: event.author,
    ...(event.taskId ? { taskId: event.taskId } : {}),
    ...(event.taskStatus ? { taskStatus: event.taskStatus } : {}),
    timestamp: event.timestamp,
    summary: truncateText(event.summary, WAIT_WAKE_EVENT_SUMMARY_CHAR_LIMIT),
  }
}

function buildFoldedPendingWakeEventsPayload(events: CollaborationBoardWakeEvent[]): {
  pendingWakeEvents: Array<Record<string, unknown>>
  foldedBoardEventCount?: number
} {
  const shown = events.slice(-WAIT_WAKE_EVENT_LIST_LIMIT)
  const folded = events.length - shown.length
  return {
    pendingWakeEvents: shown.map(compactBoardWakeEventForPayload),
    ...(folded > 0 ? { foldedBoardEventCount: folded } : {}),
  }
}

function assertExecutionModeDelegationArgs(
  ctx: CollaborationToolContext,
  args: DelegateAgentArgs,
): { boardTaskId?: string; stage?: DeepResearchStage; track?: DeepResearchTrack; round?: number } {
  const executionMode = resolveAgentExecutionMode(ctx.delegationPolicy?.policy)
  if (executionMode === 'collaboration') {
    const board = getCollaborationBoard(ctx.sessionId)
    if (board.tasks.length === 0) {
      throw new Error('协同模式要求先调用 mcp__collaboration__board_create_tasks 创建共享协同看板任务（明确各成员归属范围），再委派具名子 Agent 执行。')
    }
    const agentName = args.agentName?.trim()
    if (!agentName) {
      throw new Error('协同模式要求在委派时提供具名工作 Agent 标识 agentName（例如 worker-api、worker-ui、verifier）。')
    }
    if (agentName.replace(/^@+/, '').toLowerCase() === 'coordinator') {
      throw new Error('agentName 不能使用保留名 coordinator（该标识由协调器独占）。')
    }
    const boardTaskId = args.boardTaskId?.trim()
    if (!boardTaskId) {
      throw new Error('协同模式要求在委派时通过 boardTaskId 绑定共享协同看板中的任务 ID（例如 T-1）。')
    }
    if (!board.tasks.some((task) => task.id === boardTaskId)) {
      throw new Error(`共享协同看板中未找到任务 ${boardTaskId}，请先调用 board_get 确认任务 ID 或用 board_create_tasks 新增任务。`)
    }
    return { boardTaskId }
  }
  if (executionMode === 'deep_research') {
    if (!args.stage || !DEEP_RESEARCH_STAGES.includes(args.stage)) {
      throw new Error('深研模式（Boost）要求在委派时显式指定流水线阶段 stage（implement / challenge / fix / reverify），按「定性选轨 → 多轮迭代实现/质疑/修复/重验 → 主控独立抽检」推进。')
    }
    if (args.track !== undefined && !DEEP_RESEARCH_TRACKS.includes(args.track)) {
      throw new Error('深研模式（Boost）的 track 仅支持 deep_coder（深度实现）或 deep_investigator（只读根因排查）。')
    }
    const round = args.round !== undefined && Number.isFinite(args.round)
      ? Math.max(1, Math.floor(args.round))
      : 1
    return { stage: args.stage, track: args.track, round }
  }
  return {}
}

function summarizeBoardTaskCounts(board: CollaborationBoardState): Record<CollaborationBoardTaskStatus, number> {
  const counts: Record<CollaborationBoardTaskStatus, number> = {
    todo: 0, in_progress: 0, in_review: 0, done: 0, blocked: 0,
  }
  for (const task of board.tasks) counts[task.status] = (counts[task.status] ?? 0) + 1
  return counts
}

function compactBoardTask(
  task: CollaborationBoardState['tasks'][number],
  options: { includeDescription?: boolean } = {},
): Record<string, unknown> {
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    assignee: task.assignee,
    ...(task.ownedScope ? { ownedScope: task.ownedScope } : {}),
    ...(task.delegationId ? { delegationId: task.delegationId } : {}),
    ...(options.includeDescription && task.description ? { description: task.description } : {}),
    ...(task.notes ? { notes: truncateText(task.notes, BOARD_NOTES_COMPACT_CHAR_LIMIT) } : {}),
  }
}

export function buildCollaborationBoardFeedback(parentSessionId: string): Record<string, unknown> {
  const board = getCollaborationBoard(parentSessionId)
  const counts = summarizeBoardTaskCounts(board)
  const readyForVerificationTaskIds = board.tasks.filter((t) => t.status === 'in_review').map((t) => t.id)
  const blockedTaskIds = board.tasks.filter((t) => t.status === 'blocked').map((t) => t.id)
  const runningWorkers = getRunningDelegationCount(parentSessionId, { excludeVerifiers: true })
  const runningVerifiers = getRunningDelegationCount(parentSessionId, { onlyVerifiers: true })
  const hasActive = counts.todo > 0 || counts.in_progress > 0
  const nextStepHint = board.tasks.length === 0
    ? '看板尚无任务，先调用 board_create_tasks 拆分无冲突任务。'
    : counts.blocked > 0
      ? `阻塞任务 ${blockedTaskIds.join(', ')}：用 steer_delegation 纠偏或派空闲 worker 修复后复验。`
      : counts.in_review > 0 && hasActive
        ? `待验任务 ${readyForVerificationTaskIds.join(', ')} 可立即并行派 verifier；其余成员完成或看板动态会异步唤醒你。`
        : counts.in_review > 0
          ? `待验任务 ${readyForVerificationTaskIds.join(', ')}：并行派 verifier 审查并更新为 done/blocked。`
          : hasActive
            ? '仍有推进中任务：它们完成、发布看板动态或进入 in_review/blocked 时会自动异步唤醒你，无需阻塞等待（需要立刻查看可调用 wait_for_delegations）。'
            : '全部任务已 done，可汇总交付。'

  const allMessages = board.messages ?? []
  const lastSeenId = coordinatorBoardMessageCursors.get(parentSessionId)
  const idx = lastSeenId ? allMessages.findIndex((m) => m.id === lastSeenId) : -1
  const newMessages = (idx >= 0 ? allMessages.slice(idx + 1) : allMessages.slice(-8)).slice(-8)
  const latest = allMessages[allMessages.length - 1]
  if (latest) coordinatorBoardMessageCursors.set(parentSessionId, latest.id)

  return {
    total: board.tasks.length,
    counts,
    runningWorkers,
    runningVerifiers,
    ...(readyForVerificationTaskIds.length > 0 ? { readyForVerificationTaskIds } : {}),
    ...(blockedTaskIds.length > 0 ? { blockedTaskIds } : {}),
    tasks: board.tasks.map((task) => compactBoardTask(task, { includeDescription: false })),
    ...(newMessages.length > 0 ? { newMessages } : {}),
    nextStepHint,
  }
}

function buildDeepResearchPipelineFeedback(parentSessionId: string): Record<string, unknown> {
  let currentRound = 1
  let activeTrack: DeepResearchTrack | null = null
  const completedByRound = new Map<number, Set<DeepResearchStage>>()

  for (const record of delegations.values()) {
    if (record.parentSessionId !== parentSessionId) continue
    const round = record.pipelineRound ?? 1
    if (round > currentRound) currentRound = round
    if (record.pipelineTrack) activeTrack = record.pipelineTrack
    if (record.status === 'completed' && record.pipelineStage) {
      let set = completedByRound.get(round)
      if (!set) {
        set = new Set<DeepResearchStage>()
        completedByRound.set(round, set)
      }
      set.add(record.pipelineStage)
    }
  }

  const latestRoundCompleted = completedByRound.get(currentRound) ?? new Set<DeepResearchStage>()
  const completedStages = DEEP_RESEARCH_STAGES.filter((stage) => latestRoundCompleted.has(stage))
  let nextStepHint: string
  if (!latestRoundCompleted.has('implement')) {
    nextStepHint = `第 ${currentRound} 轮尚未完成首轮实现/排查（implement），请先明确 DeepCoder / DeepInvestigator 轨道并完成首轮委派。`
  } else if (!latestRoundCompleted.has('challenge')) {
    nextStepHint = `第 ${currentRound} 轮首轮执行已完成，下一步必须委派独立对抗质疑（stage: "challenge", round: ${currentRound}），对照用户原样需求尝试击破当前方案并排查边界/竞态缺陷。`
  } else if (!latestRoundCompleted.has('fix') && !latestRoundCompleted.has('reverify')) {
    nextStepHint = `第 ${currentRound} 轮对抗质疑已完成；若发现缺陷请委派定向修复（stage: "fix", round: ${currentRound}）后再重新验证；若确认无缺陷请直接委派独立重新验证（stage: "reverify", round: ${currentRound}）。`
  } else if (!latestRoundCompleted.has('reverify')) {
    nextStepHint = `第 ${currentRound} 轮定向修复已完成，下一步必须委派独立重新验证（stage: "reverify", round: ${currentRound}）运行真实测试确认修复有效且无回归。`
  } else {
    nextStepHint = `第 ${currentRound} 轮已收敛至重新验证（reverify）。进入阶段 3（主控独立抽检）：请亲自抽检代码 diff、测试记录或根因证据并逐条核对用户原样需求；若仍有遗漏或失败请携最新上下文开启第 ${currentRound + 1} 轮（round: ${currentRound + 1}），全部达标后再精炼交付。`
  }
  return {
    currentRound,
    activeTrack,
    completedStages,
    nextStepHint,
  }
}

interface StartDelegationResult {
  record: DelegationRecord
  effectivePermissionMode: PromaPermissionMode
  effectiveModelId?: string
  configuredThinkingLevel: AgentThinkingLevel
  /** 本次委派使用的并发上限（策略可下调） */
  maxConcurrent: number
  /** 返回给 Agent 的策略信息：模式、被忽略的传参、降级原因 */
  delegationPolicy: Record<string, unknown>
}

interface PiDelegationToolResult {
  delegationId: string
  effectivePermissionMode: PromaPermissionMode
  effectiveModelId?: string
  configuredThinkingLevel: AgentThinkingLevel
  /** 本次委派使用的并发上限（策略可下调） */
  maxConcurrent: number
  /** 返回给 Agent 的策略生效信息 */
  delegationPolicy: Record<string, unknown>
}

interface PiBatchDelegationResult {
  created: PiDelegationToolResult[]
  failures: Array<{ index: number; title?: string; error: string }>
}

const VALID_THINKING_LEVELS: readonly AgentThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

function assertThinkingLevel(value: AgentThinkingLevel | undefined): AgentThinkingLevel | undefined {
  if (value === undefined) return undefined
  if (!VALID_THINKING_LEVELS.includes(value)) {
    throw new Error(`无效的子会话思考强度: ${String(value)}`)
  }
  return value
}

const THINKING_LEVEL_SEMANTICS = 'configured/requested'

function getThinkingLevelSummary(level: AgentThinkingLevel | undefined): Record<string, unknown> {
  return {
    thinkingLevel: level,
    thinkingLevelSemantics: THINKING_LEVEL_SEMANTICS,
  }
}

function getRunningDelegationCount(
  parentSessionId: string,
  options?: { excludeVerifiers?: boolean; onlyVerifiers?: boolean },
): number {
  return Array.from(delegations.values())
    .filter((item) => {
      if (item.parentSessionId !== parentSessionId || item.status !== 'running') return false
      const isVerifier = isVerifierAgentName(item.agentName)
      if (options?.excludeVerifiers && isVerifier) return false
      if (options?.onlyVerifiers && !isVerifier) return false
      return true
    })
    .length
}

function createDelegationCompletion(): Pick<DelegationRecord, 'completion' | 'resolveCompletion'> {
  let resolveCompletion: () => void = () => {}
  const completion = new Promise<void>((resolve) => {
    resolveCompletion = resolve
  })
  return { completion, resolveCompletion }
}

function assertCanCreateDelegation(
  ctx: CollaborationToolContext,
  requestedCount = 1,
  options?: { isVerifier?: boolean; workerRequestedCount?: number; verifierRequestedCount?: number },
): AgentSessionMeta | undefined {
  const parent = getAgentSessionMeta(ctx.sessionId)
  const delegationDepth = parent?.delegationDepth ?? 0

  if (ctx.triggeredBy === 'delegation' || delegationDepth > 0) {
    throw new Error('协作子会话不能继续创建新的子会话')
  }

  const executionMode = resolveAgentExecutionMode(ctx.delegationPolicy?.policy)
  const cap = resolveDelegationConcurrencyCap(ctx.delegationPolicy?.policy, MAX_RUNNING_DELEGATIONS_PER_PARENT)

  if (executionMode === 'collaboration') {
    // 协同模式下工作子 Agent 与独立验证者（verifier）分别受各自的并发上限约束，
    // 避免两者互相挤占名额，同时保留全局安全顶限 MAX_RUNNING_DELEGATIONS_PER_PARENT 防止无限派生。
    const totalRunning = getRunningDelegationCount(ctx.sessionId)
    if (totalRunning + requestedCount > MAX_RUNNING_DELEGATIONS_PER_PARENT) {
      throw new Error(`当前父会话已有 ${totalRunning} 个运行中的协作子会话，超出系统安全上限 ${MAX_RUNNING_DELEGATIONS_PER_PARENT} 个`)
    }
    const workerRequested = options?.workerRequestedCount ?? (options?.isVerifier ? 0 : requestedCount)
    const verifierRequested = options?.verifierRequestedCount ?? (options?.isVerifier ? requestedCount : 0)
    if (workerRequested > 0) {
      const runningWorkers = getRunningDelegationCount(ctx.sessionId, { excludeVerifiers: true })
      if (runningWorkers + workerRequested > cap) {
        throw new Error(`当前父会话已有 ${runningWorkers} 个运行中的工作子 Agent，本会话子 Agent 并发上限 ${cap} 个（不含独立验证者，可在模型选择弹窗的「执行模式」设置中调整）`)
      }
    }
    if (verifierRequested > 0) {
      const verifierCap = resolveVerifierConcurrencyCap(ctx.delegationPolicy?.policy, MAX_RUNNING_DELEGATIONS_PER_PARENT)
      const runningVerifiers = getRunningDelegationCount(ctx.sessionId, { onlyVerifiers: true })
      if (runningVerifiers + verifierRequested > verifierCap) {
        throw new Error(`当前父会话已有 ${runningVerifiers} 个运行中的独立验证者（verifier），本会话验证并发上限 ${verifierCap} 个（可在模型选择弹窗的「执行模式」设置中调整）`)
      }
    }
  } else {
    const runningCount = getRunningDelegationCount(ctx.sessionId)
    if (runningCount + requestedCount > cap) {
      throw new Error(`当前父会话已有 ${runningCount} 个运行中的子 Agent，本会话子 Agent 并发上限 ${cap} 个（可在模型选择弹窗的「执行模式」设置中调整）`)
    }
  }

  if (!ctx.channelId) {
    throw new Error('创建协作子会话需要可用的 channelId')
  }
  if (!ctx.workspaceId) {
    throw new Error('创建协作子会话需要绑定项目')
  }

  return parent
}

function extractTextFromSdkMessage(message: SDKMessage): string[] {
  const record = message as Record<string, unknown>
  if (record.type !== 'assistant') return []

  const outerMessage = record.message
  if (!outerMessage || typeof outerMessage !== 'object') return []

  const content = (outerMessage as Record<string, unknown>).content
  if (!Array.isArray(content)) return []

  const parts: string[] = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const blockRecord = block as Record<string, unknown>
    if (blockRecord.type === 'text' && typeof blockRecord.text === 'string') {
      parts.push(blockRecord.text)
    }
  }
  return parts
}

function summarizeChildResult(childSessionId: string, messages?: AgentMessage[]): string {
  const lastAssistant = [...(messages ?? [])]
    .reverse()
    .find((message) => message.role === 'assistant' && message.content.trim().length > 0)
  if (lastAssistant) return truncateText(lastAssistant.content.trim(), RESULT_SUMMARY_CHAR_LIMIT)

  const sdkMessages = getAgentSessionSDKMessages(childSessionId)
  const sdkTexts: string[] = []
  for (const message of sdkMessages) {
    sdkTexts.push(...extractTextFromSdkMessage(message))
  }
  const text = sdkTexts.join('\n\n').trim()
  if (text) return truncateText(text, RESULT_SUMMARY_CHAR_LIMIT)

  return '子会话已结束，但未找到可摘要的 assistant 文本。请打开子会话查看完整记录。'
}

function markDelegationFinished(
  record: DelegationRecord,
  status: AgentDelegationStatus,
  fields: { error?: string; resultSummary?: string } = {},
): void {
  if (record.status !== 'running') return
  record.status = status
  record.completedAt = Date.now()
  record.error = fields.error
  record.resultSummary = fields.resultSummary
  record.deliveredToCoordinator = false
  updateAgentSessionMeta(record.childSessionId, { delegationStatus: status })
  record.resolveCompletion()
  scheduleCoordinatorAutoWake(record.parentSessionId)
}

function getDelegationSummary(record: DelegationRecord): Record<string, unknown> {
  return {
    delegationId: record.delegationId,
    parentSessionId: record.parentSessionId,
    childSessionId: record.childSessionId,
    channelId: record.channelId,
    modelId: record.modelId,
    ...getThinkingLevelSummary(getAgentSessionMeta(record.childSessionId)?.reasoningLevel ?? record.thinkingLevel),
    title: record.title,
    ...(record.agentName ? { agentName: record.agentName } : {}),
    ...(record.boardTaskId ? { boardTaskId: record.boardTaskId } : {}),
    ...(record.pipelineStage ? { pipelineStage: record.pipelineStage } : {}),
    ...(record.pipelineTrack ? { pipelineTrack: record.pipelineTrack } : {}),
    ...(record.pipelineRound ? { pipelineRound: record.pipelineRound } : {}),
    role: record.role,
    goal: record.goal,
    permissionMode: record.permissionMode,
    status: record.status,
    startedAt: record.startedAt,
    completedAt: record.completedAt,
    error: record.error,
    resultSummary: record.resultSummary,
    pendingBlockedEvents: getPendingBlockedEvents(record.delegationId),
  }
}

export function buildCompactDelegationView(
  input: {
    delegationId: string
    title?: string
    agentName?: string
    boardTaskId?: string
    pipelineStage?: DeepResearchStage
    pipelineTrack?: DeepResearchTrack
    pipelineRound?: number
    role?: AgentDelegationRole
    status?: AgentDelegationStatus
    error?: string
    resultSummary?: string
    pendingBlockedEvents?: BlockedEvent[]
    alreadyDelivered?: boolean
  },
  options: { includePreview?: boolean; previewLimit?: number } = {},
): Record<string, unknown> {
  const includePreview = options.includePreview ?? false
  const previewLimit = options.previewLimit ?? WAIT_RESULT_PREVIEW_CHAR_LIMIT
  const summaryText = input.resultSummary
  const hasSummary = typeof summaryText === 'string' && summaryText.length > 0
  return {
    delegationId: input.delegationId,
    ...(input.title ? { title: input.title } : {}),
    ...(input.agentName ? { agentName: input.agentName } : {}),
    ...(input.boardTaskId ? { boardTaskId: input.boardTaskId } : {}),
    ...(input.pipelineStage ? { pipelineStage: input.pipelineStage } : {}),
    ...(input.pipelineTrack ? { pipelineTrack: input.pipelineTrack } : {}),
    ...(input.pipelineRound ? { pipelineRound: input.pipelineRound } : {}),
    ...(input.role ? { role: input.role } : {}),
    status: input.status,
    ...(input.error ? { error: input.error } : {}),
    ...(hasSummary ? { resultChars: summaryText.length } : {}),
    ...(includePreview && hasSummary ? { resultPreview: truncateText(summaryText, previewLimit), ...(summaryText.length > previewLimit ? { resultTruncated: true } : {}) } : {}),
    ...(!includePreview && input.alreadyDelivered ? { alreadyDelivered: true } : {}),
    ...(input.pendingBlockedEvents?.length ? { pendingBlockedEvents: input.pendingBlockedEvents } : {}),
  }
}

function getDelegationCompactSummary(record: DelegationRecord, options: { includePreview?: boolean; previewLimit?: number } = {}): Record<string, unknown> {
  return buildCompactDelegationView({
    delegationId: record.delegationId,
    title: record.title,
    agentName: record.agentName,
    boardTaskId: record.boardTaskId,
    pipelineStage: record.pipelineStage,
    pipelineTrack: record.pipelineTrack,
    pipelineRound: record.pipelineRound,
    role: record.role,
    status: record.status,
    error: record.error,
    resultSummary: record.resultSummary,
    pendingBlockedEvents: getPendingBlockedEvents(record.delegationId),
    alreadyDelivered: record.status !== 'running' && record.deliveredToCoordinator === true,
  }, options)
}

function listKnownDelegations(parentSessionId: string): Array<Record<string, unknown>> {
  const live = Array.from(delegations.values())
    .filter((item) => item.parentSessionId === parentSessionId)
    .map((item) => getDelegationCompactSummary(item, { includePreview: false }))
  const liveIds = new Set(live.map((item) => item.delegationId))
  const persisted = listAgentSessions()
    .filter((session) => session.parentSessionId === parentSessionId && session.sourceDelegationId && !liveIds.has(session.sourceDelegationId))
    .map((session) => buildCompactDelegationView({
      delegationId: session.sourceDelegationId!,
      title: session.title,
      role: session.delegationRole,
      status: session.delegationStatus,
    }, { includePreview: false }))
  return [...live, ...persisted]
}

function getDelegationResult(
  parentSessionId: string,
  delegationId: string,
  options: { maxChars?: number } = {},
): Record<string, unknown> {
  const effectiveMaxChars = Math.max(
    200,
    Math.min(options.maxChars ?? GET_RESULT_DEFAULT_CHAR_LIMIT, RESULT_SUMMARY_CHAR_LIMIT),
  )
  const formatResultFields = (summary: string | undefined): Record<string, unknown> => {
    if (!summary) return {}
    if (summary.length <= effectiveMaxChars) {
      return { resultSummary: summary, resultTotalChars: summary.length }
    }
    return {
      resultSummary: truncateText(summary, effectiveMaxChars),
      resultTotalChars: summary.length,
      resultTruncated: true,
    }
  }

  const live = delegations.get(delegationId)
  if (live) {
    if (live.parentSessionId !== parentSessionId) {
      throw new Error(`委派不属于当前父会话: ${delegationId}`)
    }
    if (live.status !== 'running') live.deliveredToCoordinator = true
    const base = getDelegationSummary(live)
    delete base.resultSummary
    return { ...base, ...formatResultFields(live.resultSummary) }
  }

  const session = getPersistedDelegationSession(parentSessionId, delegationId)
  if (!session) throw new Error(`未找到当前会话下的委派: ${delegationId}`)

  const resultSummary = session.delegationStatus && session.delegationStatus !== 'running'
    ? summarizeChildResult(session.id)
    : undefined

  return {
    delegationId,
    parentSessionId: session.parentSessionId ?? parentSessionId,
    childSessionId: session.id,
    channelId: session.channelId,
    modelId: session.modelId,
    ...getThinkingLevelSummary(session.reasoningLevel),
    title: session.title,
    role: session.delegationRole,
    goal: session.delegationGoal,
    permissionMode: session.permissionMode,
    status: session.delegationStatus,
    startedAt: session.createdAt,
    completedAt: session.delegationStatus && session.delegationStatus !== 'running' ? session.updatedAt : undefined,
    ...formatResultFields(resultSummary),
  }
}

function setDelegationThinkingLevel(
  parentSessionId: string,
  delegationId: string,
  requestedLevel: AgentThinkingLevel,
): Record<string, unknown> {
  const thinkingLevel = assertThinkingLevel(requestedLevel)!
  const session = getPersistedDelegationSession(parentSessionId, delegationId, { allowMissingParentId: false })
  if (!session) {
    throw new Error(`未找到当前会话下的委派: ${delegationId}`)
  }

  const updated = updateAgentSessionMeta(session.id, { reasoningLevel: thinkingLevel })
  const live = delegations.get(delegationId)
  if (live) live.thinkingLevel = thinkingLevel

  return {
    delegationId,
    childSessionId: session.id,
    modelId: session.modelId,
    status: live?.status ?? session.delegationStatus,
    ...getThinkingLevelSummary(updated.reasoningLevel),
    effectiveTiming: 'next_turn',
    note: live?.status === 'running'
      ? '子会话当前 turn 已按启动时的思考强度运行；新强度从下一轮或续跑开始生效。'
      : '新强度将在该子会话下一次续跑时生效。',
  }
}

function findPersistedDelegationSessions(delegationId: string): AgentSessionMeta[] {
  return listAgentSessions()
    .filter((item) => item.sourceDelegationId === delegationId)
}

function getPersistedDelegationSession(
  parentSessionId: string,
  delegationId: string,
  options: { allowMissingParentId?: boolean } = {},
): AgentSessionMeta | undefined {
  const sessions = findPersistedDelegationSessions(delegationId)
  const scoped = sessions.find((item) => item.parentSessionId === parentSessionId)
  if (scoped) return scoped

  // 应用重启、恢复或旧数据修复后，父会话上下文可能暂时不完整。
  // delegationId 本身是 UUID；当全局只有唯一命中时，允许用它恢复，避免误报“当前会话下未找到”。
  // 写操作必须显式关闭该兼容回退，严格要求持久化 parentSessionId 与当前父会话一致。
  if (options.allowMissingParentId === false || sessions.length !== 1) return undefined
  const unique = sessions[0]
  if (!unique) return undefined
  if (unique.parentSessionId == null || unique.parentSessionId === parentSessionId) {
    return unique
  }
  return undefined
}

function recoverDelegationRecordFromSession(
  parentSessionId: string,
  delegationId: string,
  session: AgentSessionMeta,
  fallbackPermissionMode: PromaPermissionMode | undefined,
  fallbackChannelId: string,
  fallbackModelId: string | undefined,
): DelegationRecord {
  const state = buildRecoveredDelegationState({
    // 与 getDelegationResult 保持一致：优先信任持久化记录里的父会话归属，
    // 仅在缺失时回落到当前会话上下文，避免两条恢复路径对 owner 判断不一致。
    parentSessionId: session.parentSessionId ?? parentSessionId,
    delegationId,
    session,
    fallbackPermissionMode,
  })
  const completionHandle = createDelegationCompletion()
  const record: DelegationRecord = {
    ...state,
    channelId: session.channelId ?? fallbackChannelId,
    modelId: session.modelId ?? fallbackModelId,
    thinkingLevel: session.reasoningLevel,
    ...completionHandle,
  }
  if (record.status !== 'running') {
    record.resolveCompletion()
    delegations.set(delegationId, record)
    delegationParentSessions.add(record.parentSessionId)
  }
  return record
}

function getDelegationRecordForContinuation(
  ctx: CollaborationToolContext,
  delegationId: string,
): DelegationRecord | undefined {
  const live = delegations.get(delegationId)
  if (live) {
    if (live.parentSessionId !== ctx.sessionId) {
      throw new Error(`委派不属于当前父会话: ${delegationId}`)
    }
    return live
  }

  const session = getPersistedDelegationSession(ctx.sessionId, delegationId)
  if (!session) return undefined
  return recoverDelegationRecordFromSession(ctx.sessionId, delegationId, session, ctx.permissionMode, ctx.channelId, ctx.modelId)
}

interface WaitResolution {
  /** 仍在内存中、需要实际等待的委派 */
  liveRecords: DelegationRecord[]
  /** 不在内存、但持久化记录已是终态的委派（如应用重启后的遗留委派） */
  settled: Array<Record<string, unknown>>
}

/**
 * 解析等待目标：内存中的进行中委派照常等待；
 * 不在内存的委派回退到持久化记录（重启后遗留），已终态则直接计入完成。
 * 两处都查不到才抛错。
 */
function resolveWaitTargets(ids: string[], parentSessionId: string): WaitResolution {
  const liveRecords: DelegationRecord[] = []
  const settled: Array<Record<string, unknown>> = []
  for (const id of ids) {
    const record = delegations.get(id)
    if (record) {
      if (record.parentSessionId !== parentSessionId) {
        throw new Error(`委派不属于当前父会话: ${id}`)
      }
      liveRecords.push(record)
      continue
    }
    // 不在内存：回退到持久化记录；getDelegationResult 在完全找不到时抛错
    settled.push(getDelegationResult(parentSessionId, id))
  }
  return { liveRecords, settled }
}

function getFinishedDelegationCount(records: DelegationRecord[]): number {
  return records.filter((record) => record.status !== 'running').length
}

async function waitForLiveRecords(
  records: DelegationRecord[],
  timeoutSeconds: number,
  liveTarget: number,
  options?: { boardWakeSessionId?: string; signal?: AbortSignal; parentSessionId?: string },
): Promise<{
  outcome: 'completed' | 'board_event' | 'blocked_event' | 'timeout' | 'aborted' | 'yielded'
  wakeEvent?: CollaborationBoardWakeEvent
  pendingWakeEvents?: CollaborationBoardWakeEvent[]
}> {
  if (options?.signal?.aborted) {
    return { outcome: 'aborted' }
  }
  if (options?.boardWakeSessionId) {
    const pending = drainPendingCollaborationBoardWakeEvents(options.boardWakeSessionId)
    if (pending.length > 0) {
      return {
        outcome: 'board_event',
        wakeEvent: pending[pending.length - 1],
        ...(pending.length > 1 ? { pendingWakeEvents: pending } : {}),
      }
    }
  }
  // 尚有关键阻塞事件（子 Agent 提问/权限请求）未交付给协调器：无需干等，先返回让协调器处理。
  if (options?.parentSessionId && getUnnotifiedBlockedEvents(options.parentSessionId).length > 0) {
    return { outcome: 'blocked_event' }
  }
  if (getFinishedDelegationCount(records) >= liveTarget) {
    return { outcome: 'completed' }
  }

  const trackSessionId = options?.parentSessionId ?? options?.boardWakeSessionId
  if (trackSessionId) {
    activeWaiterCountBySession.set(trackSessionId, (activeWaiterCountBySession.get(trackSessionId) ?? 0) + 1)
  }

  let timeout: ReturnType<typeof setTimeout> | undefined
  let unsubscribeBoard: (() => void) | undefined
  let unsubscribeBlocked: (() => void) | undefined
  let onAbort: (() => void) | undefined
  let yieldResolver: (() => void) | undefined
  try {
    const racers: Array<
      Promise<{
        outcome: 'completed' | 'board_event' | 'blocked_event' | 'timeout' | 'aborted' | 'yielded'
        wakeEvent?: CollaborationBoardWakeEvent
        pendingWakeEvents?: CollaborationBoardWakeEvent[]
      }>
    > = [
      new Promise((resolve) => {
        const check = () => {
          if (getFinishedDelegationCount(records) >= liveTarget) {
            resolve({ outcome: 'completed' })
          }
        }
        for (const record of records) {
          if (record.status === 'running') {
            record.completion.then(check)
          }
        }
      }),
      new Promise((resolve) => {
        timeout = setTimeout(() => resolve({ outcome: 'timeout' }), timeoutSeconds * 1000)
      }),
    ]

    if (trackSessionId) {
      racers.push(
        new Promise((resolve) => {
          yieldResolver = () => resolve({ outcome: 'yielded' })
          const set = activeWaitYieldResolvers.get(trackSessionId) ?? new Set<() => void>()
          set.add(yieldResolver)
          activeWaitYieldResolvers.set(trackSessionId, set)
        }),
      )
    }

    if (options?.parentSessionId) {
      const parentSessionId = options.parentSessionId
      racers.push(
        new Promise((resolve) => {
          unsubscribeBlocked = subscribeBlockedEventWake(parentSessionId, () => {
            resolve({ outcome: 'blocked_event' })
          })
        }),
      )
    }

    if (options?.signal) {
      racers.push(
        new Promise((resolve) => {
          onAbort = () => resolve({ outcome: 'aborted' })
          options.signal!.addEventListener('abort', onAbort, { once: true })
        }),
      )
    }

    if (options?.boardWakeSessionId) {
      racers.push(
        new Promise((resolve) => {
          unsubscribeBoard = subscribeCollaborationBoardEvents(
            options.boardWakeSessionId!,
            (wakeEvent) => {
              resolve({ outcome: 'board_event', wakeEvent })
            },
          )
        }),
      )
    }

    return await Promise.race(racers)
  } finally {
    if (timeout) clearTimeout(timeout)
    unsubscribeBoard?.()
    unsubscribeBlocked?.()
    if (onAbort && options?.signal) {
      options.signal.removeEventListener('abort', onAbort)
    }
    if (trackSessionId && yieldResolver) {
      const set = activeWaitYieldResolvers.get(trackSessionId)
      if (set) {
        set.delete(yieldResolver)
        if (set.size === 0) activeWaitYieldResolvers.delete(trackSessionId)
      }
    }
    if (trackSessionId) {
      const next = (activeWaiterCountBySession.get(trackSessionId) ?? 1) - 1
      if (next <= 0) activeWaiterCountBySession.delete(trackSessionId)
      else activeWaiterCountBySession.set(trackSessionId, next)
    }
  }
}

async function steerDelegation(
  ctx: CollaborationToolContext,
  delegationId: string,
  instruction: string,
  interrupt = true,
): Promise<Record<string, unknown>> {
  const normalizedInstruction = assertNonBlank(instruction, 'instruction')
  const record = delegations.get(delegationId)
  if (!record) {
    throw new Error(`未找到运行中的协作委派: ${delegationId}（若子会话已结束，请改用 continue_delegation）`)
  }
  if (record.parentSessionId !== ctx.sessionId) {
    throw new Error(`委派不属于当前父会话: ${delegationId}`)
  }
  if (record.status !== 'running') {
    return {
      delegationId,
      agentName: record.agentName,
      status: record.status,
      steered: false,
      note: '该子会话当前已非运行中状态，无法运行中注入指令；如需让其继续处理，请改用 continue_delegation。',
    }
  }

  const formattedDirective = [
    `[来自协调器的实时指令${interrupt ? '（立即转向）' : '（平滑调整）'}]`,
    normalizedInstruction,
    '请立即据此调整当前工作方向，避免继续无效工作；如影响其他成员或任务边界，请同步更新共享协同看板与动态。',
  ].join('\n')

  await steerRegisteredAgent(record.childSessionId, formattedDirective, { interrupt })

  const executionMode = resolveAgentExecutionMode(ctx.delegationPolicy?.policy)
  if (executionMode === 'collaboration') {
    const targetName = record.agentName?.trim() || record.delegationId.slice(0, 8)
    postCollaborationBoardMessage(ctx.sessionId, {
      author: 'coordinator',
      kind: 'directive',
      mentions: [targetName],
      taskId: record.boardTaskId,
      content: `${interrupt ? '【即时转向】' : ''}${normalizedInstruction}`,
    })
  }

  return {
    delegationId,
    childSessionId: record.childSessionId,
    agentName: record.agentName,
    boardTaskId: record.boardTaskId,
    status: record.status,
    steered: true,
    interrupt,
    note: interrupt
      ? '已中断子会话当前步骤并立即注入转向指令，子会话会马上按新指令响应。'
      : '已向运行中的子会话注入平滑指令，将在当前轮次工具执行完成后生效。',
  }
}

function getCurrentParentPermissionMode(
  parent: AgentSessionMeta | undefined,
  fallback: PromaPermissionMode | undefined,
): PromaPermissionMode | undefined {
  const latestParent = parent ? getAgentSessionMeta(parent.id) : undefined
  return latestParent?.permissionMode ?? parent?.permissionMode ?? fallback
}

function getAvailableAgentModels(ctx: CollaborationToolContext): Record<string, unknown> {
  // 跨渠道清单是结构化对象；工具结果统一按 Record 序列化，这里显式展开一次。
  const summary = listAvailableAgentModelsAcrossChannels(
    ctx.channelId,
    ctx.modelId,
    listChannels(),
    ctx.delegationPolicy?.effectiveMode,
    resolveDelegationConcurrencyCap(ctx.delegationPolicy?.policy, MAX_RUNNING_DELEGATIONS_PER_PARENT),
  )
  return { ...summary }
}

function stopDelegation(parentSessionId: string, delegationId: string): Record<string, unknown> {
  const record = delegations.get(delegationId)
  if (!record) {
    // 不在内存：可能是应用重启后的遗留委派。回退到持久化记录（完全找不到才抛错），无法主动停止
    return {
      delegation: getDelegationResult(parentSessionId, delegationId),
      stopped: false,
      note: '该委派不在当前运行内存中（可能因应用重启已中断），无法主动停止。',
    }
  }
  if (record.parentSessionId !== parentSessionId) {
    throw new Error(`未找到当前会话下的委派: ${delegationId}`)
  }
  if (record.status !== 'running') {
    return {
      delegation: getDelegationSummary(record),
      stopped: false,
    }
  }

  stopRegisteredAgent(record.childSessionId)
  markDelegationFinished(record, 'cancelled')
  return {
    delegation: getDelegationSummary(record),
    stopped: true,
  }
}

function startDelegation(
  ctx: CollaborationToolContext,
  parent: AgentSessionMeta | undefined,
  args: DelegateAgentArgs,
): StartDelegationResult {
  const task = assertNonBlank(args.task, 'task')
  const modeCheck = assertExecutionModeDelegationArgs(ctx, args)
  const delegationId = randomUUID()
  const role = args.role ?? 'custom'
  const agentName = args.agentName?.trim() || undefined
  const roundPrefix = modeCheck.round && modeCheck.round > 1 ? `·R${modeCheck.round}` : ''
  const defaultTitlePrefix = modeCheck.stage
    ? (agentName
        ? `[深研${roundPrefix}:${DEEP_RESEARCH_STAGE_LABELS[modeCheck.stage]}·${agentName}] `
        : `[深研${roundPrefix}:${DEEP_RESEARCH_STAGE_LABELS[modeCheck.stage]}] `)
    : agentName
      ? `[${agentName}] `
      : '协作：'
  const title = normalizeTitle(args.title, `${defaultTitlePrefix}${task}`)
  const executionMode = resolveAgentExecutionMode(ctx.delegationPolicy?.policy)
  const boardEnabled = executionMode === 'collaboration'
  const goal = truncateText(task, DELEGATION_GOAL_CHAR_LIMIT)
  const parentPermissionMode = getCurrentParentPermissionMode(parent, ctx.permissionMode)
  const permissionMode = resolveDelegationPermissionMode(
    parentPermissionMode,
    args.permissionMode,
  )
  const thinkingLevel = assertThinkingLevel(args.thinkingLevel)
  // 未显式指定时继承父会话渠道与模型；指定 channelId/modelId 时才跨供应商。
  // 会话委派策略（inherit/specified）会在此强制目标并忽略 Agent 传参。
  // 默认模式（无策略 / 策略降级）与改动前完全一致：直接走 resolveDelegationTarget( 解析；
  // inherit / specified 才引入策略解析（resolveDelegationTargetWithPolicy 内部同参复用该函数）。
  const allChannels = listChannels()
  const verifierOverride = boardEnabled && isVerifierAgentName(agentName)
    ? resolveVerifierDelegationTarget(ctx.delegationPolicy?.policy, ctx.channelId, allChannels)
    : {}
  const resolution: DelegationPolicyResolution = verifierOverride.target
    ? {
        ...verifierOverride.target,
        policyMode: 'specified',
      }
    : ctx.delegationPolicy && ctx.delegationPolicy.effectiveMode !== 'default'
      ? resolveDelegationTargetWithPolicy(
          {
            parentChannelId: ctx.channelId,
            parentModelId: ctx.modelId,
            argsChannelId: args.channelId,
            argsModelId: args.modelId,
            snapshot: ctx.delegationPolicy,
          },
          allChannels,
        )
      : {
          ...resolveDelegationTarget(
            {
              parentChannelId: ctx.channelId,
              parentModelId: ctx.modelId,
              channelId: args.channelId,
              modelId: args.modelId,
            },
            allChannels,
          ),
          policyMode: 'default',
          // specified 快照降级为默认模式时，保留降级信息供结果体说明。
          ...(ctx.delegationPolicy?.fallback ? { fallback: ctx.delegationPolicy.fallback } : {}),
        }
  const target = resolution
  const effectiveChannelId = target.channelId
  const effectiveModelId = target.modelId
  // 并发上限：策略可下调，缺省或超范围时回落到全局常量。
  const maxConcurrent = resolveDelegationConcurrencyCap(
    ctx.delegationPolicy?.policy,
    MAX_RUNNING_DELEGATIONS_PER_PARENT,
  )
  // 结果体向 Agent 说明策略实际生效情况，避免它误以为传参生效。
  const delegationPolicyInfo: Record<string, unknown> = {
    mode: resolution.policyMode,
    ...(verifierOverride.target ? { verifierModelOverride: true } : {}),
    ...(verifierOverride.fallback ? { verifierFallback: verifierOverride.fallback } : {}),
    ...(resolution.policyMode !== 'default'
      ? { channelId: effectiveChannelId, modelId: effectiveModelId ?? null }
      : {}),
    ...(resolution.ignoredArgs ? { ignoredArgs: resolution.ignoredArgs } : {}),
    ...(resolution.fallback ? { fallback: resolution.fallback } : {}),
  }

  const { completion, resolveCompletion } = createDelegationCompletion()

  const child = createAgentSession(title, effectiveChannelId, ctx.workspaceId, effectiveModelId)
  // 用户设定的策略思考强度硬覆盖 Agent 传参；协同模式下独立 verifier 优先使用 verifierThinkingLevel。
  const isVerifierChild = boardEnabled && isVerifierAgentName(agentName)
  const effectiveThinkingLevel = isVerifierChild
    ? (ctx.delegationPolicy?.policy?.verifierThinkingLevel ?? ctx.delegationPolicy?.policy?.thinkingLevel ?? thinkingLevel)
    : (ctx.delegationPolicy?.policy?.thinkingLevel ?? thinkingLevel)
  const childThinkingLevel: AgentThinkingLevel =
    effectiveThinkingLevel ?? child.reasoningLevel ?? 'high'
  const rootSessionId = parent?.rootSessionId ?? parent?.id ?? ctx.sessionId
  updateAgentSessionMeta(child.id, {
    parentSessionId: ctx.sessionId,
    rootSessionId,
    sourceDelegationId: delegationId,
    sourceAutomationId: parent?.sourceAutomationId,
    delegationRole: role,
    ...(agentName ? { delegationAgentName: agentName } : {}),
    delegationStatus: 'running',
    delegationDepth: (parent?.delegationDepth ?? 0) + 1,
    delegationGoal: goal,
    permissionMode,
    ...(effectiveThinkingLevel ? { reasoningLevel: effectiveThinkingLevel } : {}),
  })

  const record: DelegationRecord = {
    delegationId,
    parentSessionId: ctx.sessionId,
    childSessionId: child.id,
    channelId: effectiveChannelId,
    modelId: effectiveModelId,
    thinkingLevel: childThinkingLevel,
    title,
    agentName,
    boardTaskId: modeCheck.boardTaskId,
    pipelineStage: modeCheck.stage,
    pipelineTrack: modeCheck.track,
    pipelineRound: modeCheck.round,
    role,
    goal,
    permissionMode,
    status: 'running',
    startedAt: Date.now(),
    completion,
    resolveCompletion,
  }
  delegations.set(delegationId, record)
  delegationParentSessions.add(record.parentSessionId)
  pruneFinishedDelegations()

  let boardSnapshotText: string | undefined
  let boardMessagesText: string | undefined
  let boardOwnedScope: string | undefined
  if (boardEnabled && modeCheck.boardTaskId) {
    const updatedBoard = updateCollaborationBoardTask(
      ctx.sessionId,
      modeCheck.boardTaskId,
      buildDelegationBoardTaskPatch({ isVerifier: isVerifierChild, agentName, delegationId }),
      'coordinator',
    )
    boardOwnedScope = updatedBoard.task.ownedScope
    // 子会话只需要本任务（含 notes）与其它任务的状态/归属边界，不重复整块看板 notes；
    // 历史动态单条截断，完整内容可随时用 board_get 查看。
    boardSnapshotText = formatBoardSnapshotForPrompt(updatedBoard.board, {
      omitNotesExceptTaskId: modeCheck.boardTaskId,
    })
    boardMessagesText = formatBoardMessagesForPrompt(updatedBoard.board, 8, {
      contentLimit: DELEGATION_PROMPT_BOARD_MESSAGE_CHAR_LIMIT,
    })
  }

  const prompt = buildDelegationPrompt({
    parentSessionId: ctx.sessionId,
    delegationId,
    role,
    task,
    expectedOutput: args.expectedOutput,
    agentName,
    boardEnabled,
    boardTaskId: modeCheck.boardTaskId,
    boardOwnedScope,
    boardSnapshotText,
    boardMessagesText,
    pipelineStage: modeCheck.stage,
    pipelineTrack: modeCheck.track,
    pipelineRound: modeCheck.round,
  })

  runRegisteredHeadlessAgent(
    {
      sessionId: child.id,
      userMessage: prompt,
      channelId: effectiveChannelId,
      modelId: effectiveModelId,
      workspaceId: ctx.workspaceId,
      permissionModeOverride: permissionMode,
      triggeredBy: 'delegation',
      startedAt: record.startedAt,
    },
    {
      source: 'delegation',
      originSessionId: ctx.sessionId,
      onError: (error) => {
        markDelegationFinished(record, 'failed', { error })
      },
      onComplete: (messages) => {
        if (record.status !== 'running') return
        const resultSummary = summarizeChildResult(child.id, messages)
        markDelegationFinished(record, 'completed', { resultSummary })
      },
      onTitleUpdated: (updatedTitle) => {
        record.title = updatedTitle
      },
    },
  ).catch((error: unknown) => {
    markDelegationFinished(record, 'failed', {
      error: error instanceof Error ? error.message : '未知错误',
    })
  })

  return {
    record,
    effectivePermissionMode: permissionMode,
    effectiveModelId,
    configuredThinkingLevel: childThinkingLevel,
    maxConcurrent,
    delegationPolicy: delegationPolicyInfo,
  }
}

// ===== Pi Runtime 桥接 =====

/**
 * 为 Pi runtime 构建协作会话工具定义。
 * 复用同一份内部状态（delegations Map、blocked events 等），
 * 只是用 Pi SDK 的 defineTool() + TypeBox schema 包装。
 */
export function buildPiCollaborationTools(
  ctx: CollaborationToolContext,
): KernelToolDefinition[] {
  const { Type } = require('typebox') as typeof import('typebox')
  // TypeBox 的属性容器类型，用于条件拼装参数时收窄 Record。
  type TSchema = Parameters<typeof Type.Optional>[0]

  const roleType = Type.Optional(Type.Union([
    Type.Literal('explore'),
    Type.Literal('research'),
    Type.Literal('implement'),
    Type.Literal('review'),
    Type.Literal('custom'),
  ], { description: '子任务角色' }))

  const thinkingLevelType = Type.Optional(Type.Union([
    Type.Literal('off'),
    Type.Literal('minimal'),
    Type.Literal('low'),
    Type.Literal('medium'),
    Type.Literal('high'),
    Type.Literal('xhigh'),
    Type.Literal('max'),
  ], { description: '子会话思考强度；未传则使用新会话默认值' }))

  // 会话委派策略：非默认模式下模型由策略固定，不再向 Agent 暴露 channelId/modelId；
  // 策略已设定思考强度时，thinkingLevel 参数也不再暴露（硬覆盖，传了也会被忽略）。
  const effectiveMode = ctx.delegationPolicy?.effectiveMode ?? 'default'
  const exposeModelParams = effectiveMode === 'default'
  const policyThinkingLevel = ctx.delegationPolicy?.policy?.thinkingLevel
  // TypeBox 的 TProperties 不接受 undefined 值，缺省时用空对象展开，而不是给字段赋值 undefined。
  const thinkingLevelParam: Record<string, TSchema> = policyThinkingLevel
    ? {}
    : { thinkingLevel: thinkingLevelType }

  // 用 Record 收窄类型：条件分支展开会让 TypeBox 的 TProperties 推导出 undefined 字段。
  const modelParams: Record<string, TSchema> = {
    ...(exposeModelParams ? {
      channelId: Type.Optional(Type.String({ description: '可选目标渠道 ID；跨供应商时填写，省略则继承父会话渠道。' })),
      modelId: Type.Optional(Type.String({ description: '可选目标模型 ID' })),
    } : {}),
  }
  const delegateModelParams: Record<string, TSchema> = {
    ...(exposeModelParams ? {
      channelId: Type.Optional(Type.String({ description: '可选目标渠道 ID；仅在需要让子会话改用其它供应商时填写，省略则继承父会话渠道。' })),
      modelId: Type.Optional(Type.String({ description: '可选目标模型 ID；跨渠道时须与 channelId 一起给出以确保归属明确。' })),
    } : {}),
  }

  const specifiedTarget = ctx.delegationPolicy?.policy
  const executionMode = resolveAgentExecutionMode(specifiedTarget)

  const deepResearchStageType = Type.Union([
    Type.Literal('implement'),
    Type.Literal('challenge'),
    Type.Literal('fix'),
    Type.Literal('reverify'),
  ], { description: '必填：深研（Boost）流水线阶段（implement=首轮实现/排查 / challenge=对抗质疑 / fix=定向修复 / reverify=独立重验）' })

  const deepResearchTrackType = Type.Optional(Type.Union([
    Type.Literal('deep_coder'),
    Type.Literal('deep_investigator'),
  ], { description: '推荐：深研轨道定性（deep_coder=深度实现/重构 / deep_investigator=只读根因排查，不修改业务代码）' }))

  const deepResearchRoundType = Type.Optional(Type.Number({
    description: '可选：深研迭代轮次（正整数，默认 1；重验失败或主控抽检发现缺口时递增至 2、3…）',
  }))

  const modeRequiredParams: Record<string, TSchema> = executionMode === 'collaboration'
    ? {
        agentName: Type.String({ description: '必填：具名工作 Agent 标识（如 worker-frontend、worker-api、verifier）' }),
        boardTaskId: Type.String({ description: '必填：绑定共享实时看板中的任务 ID（例如 T-1，需先通过 board_create_tasks 创建）' }),
      }
    : executionMode === 'deep_research'
      ? {
          agentName: Type.Optional(Type.String({ description: '具名工作 Agent 标识（如 DeepCoder、DeepInvestigator、critic、fixer、re-verifier）' })),
          stage: deepResearchStageType,
          track: deepResearchTrackType,
          round: deepResearchRoundType,
        }
      : {
          agentName: Type.Optional(Type.String({ description: '具名工作 Agent 标识（如 worker-frontend、worker-api、verifier、critic）' })),
        }

  const delegateItemType = Type.Object({
    title: Type.Optional(Type.String({ description: '子会话标题' })),
    ...modeRequiredParams,
    role: roleType,
    task: Type.String({ description: '发送给子 Agent 的完整任务说明' }),
    expectedOutput: Type.Optional(Type.String({ description: '希望子 Agent 最终返回的格式或要点' })),
    ...modelParams,
    ...thinkingLevelParam,
  })

  function piJsonResult(payload: unknown): { content: KernelToolResult['content']; details: KernelToolResult['details'] } {
    const serialized = serializePiToolResultPayload(payload)
    return {
      content: [{ type: 'text', text: serialized.text }],
      details: serialized.details,
    }
  }

  // 委派策略固定模型时，工具文案开头改为策略说明；非标准执行模式同步声明分工协议。
  // 本会话并发上限：每轮重建 schema，从第一次委派就对 Agent 可见，避免先超额再报错。
  const concurrencyCap = resolveDelegationConcurrencyCap(specifiedTarget, MAX_RUNNING_DELEGATIONS_PER_PARENT)
  const verifierConcurrencyCap = resolveVerifierConcurrencyCap(specifiedTarget, MAX_RUNNING_DELEGATIONS_PER_PARENT)
  const policyVerifierThinkingLevel = executionMode === 'collaboration' ? specifiedTarget?.verifierThinkingLevel : undefined
  const verifierThinkingSuffix = policyVerifierThinkingLevel
    ? `，验证思考强度固定为 ${policyVerifierThinkingLevel}`
    : ''
  const verifierCapSuffix = executionMode === 'collaboration' && specifiedTarget?.verifierMaxConcurrent !== undefined
    ? `，验证并发上限 ${verifierConcurrencyCap} 个`
    : ''
  const verifierLead = executionMode === 'collaboration' && (ctx.delegationPolicy?.verifierTarget || policyVerifierThinkingLevel || specifiedTarget?.verifierMaxConcurrent !== undefined)
    ? ctx.delegationPolicy?.verifierTarget
      ? `独立验证者（agentName 含 verifier，支持并行派发多个具名 verifier 如 verifier-1/verifier-api）已固定路由至验证模型 ${ctx.delegationPolicy.verifierTarget.channelName} · ${ctx.delegationPolicy.verifierTarget.modelId}${verifierThinkingSuffix}${verifierCapSuffix}，实现跨模型交叉验收。`
      : `独立验证者（agentName 含 verifier，支持并行派发多个具名 verifier）${policyVerifierThinkingLevel ? `思考强度已固定为 ${policyVerifierThinkingLevel}` : ''}${verifierCapSuffix}。`
    : ''
  const collaborationLead = executionMode === 'delegation'
    ? '本会话已开启委派模式（主模型负责规划、协调和审核，委派子会话负责具体实施）。'
    : executionMode === 'collaboration'
      ? `本会话已开启协同模式（Swarm 多 Agent 协同：协调器按无冲突归属边界拆分看板任务分配给具名工作 Agent 与独立 verifier，全员通过共享看板与公共动态流对齐进展）。${verifierLead}`
      : executionMode === 'deep_research'
        ? '本会话已开启深研模式（Boost 深度推理流水线：阶段 1 定性选轨 DeepCoder/DeepInvestigator → 阶段 2 隔离多轮迭代「实现/排查 → 对抗质疑 → 定向修复 → 独立重验」→ 阶段 3 主控独立抽检后交付）。'
        : ''
  const policyLead = effectiveMode === 'inherit'
    ? `${collaborationLead}本会话委派模型已固定为当前对话模型（用户设定），同时运行的子会话上限 ${concurrencyCap} 个；参数中不提供 channelId/modelId，不要尝试指定模型。`
    : effectiveMode === 'specified'
      ? `${collaborationLead}本会话委派模型已固定为 ${ctx.delegationPolicy?.channelName ?? '既定渠道'} · ${specifiedTarget?.modelId ?? '既定模型'}（用户设定），同时运行的子会话上限 ${concurrencyCap} 个；参数中不提供 channelId/modelId，不要尝试指定模型。`
      : collaborationLead
  // 策略固定模型时不再输出「默认继承 / 显式传参」句，避免与策略说明自相矛盾。
  const modelParamsNote = exposeModelParams
    ? '默认继承父会话的渠道与模型；需要让子任务改用其它供应商时显式传 channelId 与 modelId。'
    : ''
  const batchModelParamsNote = exposeModelParams
    ? '默认继承父会话渠道与模型；每个 item 可独立指定 channelId/modelId 让子任务使用不同供应商。'
    : ''
  const thinkingLevelNote = policyThinkingLevel
    ? `子会话思考强度已由用户设定为 ${policyThinkingLevel}，参数中不提供 thinkingLevel。`
    : '可选 thinkingLevel 指定子会话首轮思考强度；模型不支持时运行时会安全归一化。'

  return [
    defineKernelTool({
      name: 'mcp__collaboration__list_available_agent_models',
      label: '列出可用模型',
      description: '列出当前父会话渠道下已启用、可用于协作子 Agent 的模型。需要给 delegate_agent/delegate_agents 指定 modelId 前应先调用此工具。',
      parameters: Type.Object({}),
      async execute() {
        return piJsonResult(getAvailableAgentModels(ctx))
      },
    }),
    defineKernelTool({
      name: 'mcp__collaboration__delegate_agent',
      label: '委派子 Agent',
      description: `${policyLead}创建一个真实可见的 Proma 协作子 Agent 会话来并行处理独立子任务。${modelParamsNote}${thinkingLevelNote}返回中的 configuredThinkingLevel/thinkingLevel 表示配置/请求值，不代表模型 capability normalization 后的实际运行档位。委派只表示子会话已启动。`,
      parameters: Type.Object({
        title: Type.Optional(Type.String({ description: '子会话标题' })),
        ...modeRequiredParams,
        role: roleType,
        task: Type.String({ description: '发送给子 Agent 的完整任务说明，必须自包含必要上下文' }),
        expectedOutput: Type.Optional(Type.String({ description: '希望子 Agent 最终返回的格式或要点' })),
        ...delegateModelParams,
        ...thinkingLevelParam,
      }),
      async execute(params, context) {
        const toolCallId = context.toolCallId
        const args = params as DelegateAgentArgs
        const result = piDelegateAgentCalls.getOrCreate(ctx.sessionId, toolCallId, () => {
          const parent = assertCanCreateDelegation(ctx, 1, {
            isVerifier: executionMode === 'collaboration' && isVerifierAgentName(args.agentName),
          })
          const created = startDelegation(ctx, parent, args)
          return {
            delegationId: created.record.delegationId,
            effectivePermissionMode: created.effectivePermissionMode,
            effectiveModelId: created.effectiveModelId,
            configuredThinkingLevel: created.configuredThinkingLevel,
            maxConcurrent: created.maxConcurrent,
            delegationPolicy: created.delegationPolicy,
          }
        })
        return piJsonResult({
          delegation: getDelegationResult(ctx.sessionId, result.delegationId),
          effectivePermissionMode: result.effectivePermissionMode,
          effectiveModelId: result.effectiveModelId,
          configuredThinkingLevel: result.configuredThinkingLevel,
          maxRunningDelegations: result.maxConcurrent,
          delegationPolicy: result.delegationPolicy,
          note: '子会话已在后台异步启动。委派是异步事件机制：无需调用 wait_for_delegations 阻塞主会话，你可以直接向用户简报已派发任务并结束本轮，以便用户随时正常对话；子会话完成、发布重要看板动态或遇阻塞时，系统会自动唤醒主会话跟进处理。',
        })
      },
    }),
    defineKernelTool({
      name: 'mcp__collaboration__delegate_agents',
      label: '批量委派子 Agent',
      description: `${policyLead}批量创建多个真实可见的 Proma 协作子 Agent 会话。${batchModelParamsNote}${thinkingLevelNote}返回中的 configuredThinkingLevels/delegations[].thinkingLevel 表示各项配置/请求值，不代表模型 capability normalization 后的实际运行档位。`,
      parameters: Type.Object({
        sharedContext: Type.Optional(Type.String({ description: '批量子任务共用背景' })),
        items: Type.Array(delegateItemType, { description: `要创建的子会话列表，最多 50 个；本会话同时运行上限 ${concurrencyCap} 个（含已运行的子会话），超出时整批拒绝` }),
      }),
      async execute(params, context) {
        const toolCallId = context.toolCallId
        const args = params as { sharedContext?: string; items: DelegateAgentArgs[] }
        const batch = piDelegateAgentsCalls.getOrCreate(ctx.sessionId, toolCallId, () => {
          const workerRequestedCount = executionMode === 'collaboration'
            ? args.items.filter((item) => !isVerifierAgentName(item.agentName)).length
            : args.items.length
          const verifierRequestedCount = executionMode === 'collaboration'
            ? args.items.length - workerRequestedCount
            : 0
          const parent = assertCanCreateDelegation(ctx, args.items.length, {
            workerRequestedCount,
            verifierRequestedCount,
          })
          // thinkingLevel 与执行模式必填字段均是整批的结构性输入；必须先完整校验，避免后续非法项导致前置子会话已创建。
          args.items.forEach((item) => {
            assertThinkingLevel(item.thinkingLevel)
            assertExecutionModeDelegationArgs(ctx, item)
          })
          const created: PiDelegationToolResult[] = []
          const failures: Array<{ index: number; title?: string; error: string }> = []
          args.items.forEach((item, index) => {
            try {
              const started = startDelegation(ctx, parent, {
                ...item,
                task: buildDelegationTaskWithSharedContext({
                  sharedContext: args.sharedContext,
                  task: item.task,
                }),
              })
              created.push({
                delegationId: started.record.delegationId,
                effectivePermissionMode: started.effectivePermissionMode,
                effectiveModelId: started.effectiveModelId,
                configuredThinkingLevel: started.configuredThinkingLevel,
                maxConcurrent: started.maxConcurrent,
                delegationPolicy: started.delegationPolicy,
              })
            } catch (error) {
              failures.push({
                index,
                title: item.title,
                error: error instanceof Error ? error.message : '未知错误',
              })
            }
          })
          return { created, failures }
        })
        return piJsonResult({
          delegations: batch.created.map((item) => getDelegationResult(ctx.sessionId, item.delegationId)),
          effectivePermissionModes: batch.created.map((item) => ({
            delegationId: item.delegationId,
            permissionMode: item.effectivePermissionMode,
          })),
          effectiveModels: batch.created.map((item) => ({
            delegationId: item.delegationId,
            modelId: item.effectiveModelId,
          })),
          configuredThinkingLevels: batch.created.map((item) => ({
            delegationId: item.delegationId,
            thinkingLevel: item.configuredThinkingLevel,
          })),
          failures: batch.failures,
          createdCount: batch.created.length,
          failedCount: batch.failures.length,
          maxRunningDelegations: resolveDelegationConcurrencyCap(
            ctx.delegationPolicy?.policy,
            MAX_RUNNING_DELEGATIONS_PER_PARENT,
          ),
          delegationPolicy: batch.created[0]?.delegationPolicy ?? {
            mode: ctx.delegationPolicy?.effectiveMode ?? 'default',
            ...(ctx.delegationPolicy?.fallback ? { fallback: ctx.delegationPolicy.fallback } : {}),
          },
          note: '批量子会话已在后台异步启动。无需调用 wait_for_delegations 阻塞主会话，可直接向用户简报分工并结束本轮；任意子会话完成或触发看板/阻塞事件时，系统会自动以异步事件唤醒主会话跟进处理。',
        })
      },
    }),
    defineKernelTool({
      name: 'mcp__collaboration__wait_for_delegations',
      label: '等待子会话完成或动态唤醒',
      description: '父会话可选的同步收敛与动态监控等待屏障：等待指定的 Proma 协作子会话完成，或在协同模式下当任意子 Agent 发布重要发现/决策请求、或有任务率先进入 in_review/blocked 时立即返回（status="board_event"）；子 Agent 进入提问/权限阻塞时返回 status="blocked_event"。委派默认是异步事件机制（子会话完成/阻塞会自动唤醒主会话），通常无需调用本工具；仅在当轮必须同步收敛时使用。等待期间用户发送新消息会立即优雅让出（status="yielded_to_user"，不中断任何子会话）。协同模式下默认 mode=any 且 wakeOnBoardEvent=true，需要等待全部结果时可显式传入 mode=all。返回结果仅在本次等待目标中有子会话异常结束（failed/cancelled/interrupted）时标记 isError；board_event、blocked_event、yielded_to_user 与 timeout 均为正常返回。',
      parameters: Type.Object({
        delegationIds: Type.Optional(Type.Array(Type.String(), { description: '要等待的委派 ID；省略时监听当前会话全部运行中委派' })),
        mode: Type.Optional(Type.Union([Type.Literal('all'), Type.Literal('any')], { description: '等待模式：协同模式默认 any（任一成员完工即唤醒以便流式验证/协调），其他模式默认 all' })),
        minCompleted: Type.Optional(Type.Number({ description: 'mode=any 时至少等待完成的数量，默认 1' })),
        wakeOnBoardEvent: Type.Optional(Type.Boolean({ description: '协同模式下是否在收到重要看板动态（finding/decision_needed/@coordinator）或任务进入 in_review/blocked 时立即唤醒，默认协同模式为 true' })),
        timeoutSeconds: Type.Optional(Type.Number({ description: '最长等待秒数，默认 3600；最大 7200' })),
      }),
      async execute(params, context) {
        const signal = context.signal
        const args = params as {
          delegationIds?: string[]
          mode?: 'all' | 'any'
          minCompleted?: number
          wakeOnBoardEvent?: boolean
          timeoutSeconds?: number
        }
        const enableBoardWake = executionMode === 'collaboration' && args.wakeOnBoardEvent !== false
        const ids = args.delegationIds?.length
          ? args.delegationIds
          : Array.from(delegations.values())
            .filter(
              (item) => item.parentSessionId === ctx.sessionId
                && (item.status === 'running' || item.deliveredToCoordinator !== true),
            )
            .map((item) => item.delegationId)
        const { liveRecords, settled } = resolveWaitTargets(ids, ctx.sessionId)
        const totalTargets = liveRecords.length + settled.length
        if (totalTargets === 0) {
          if (enableBoardWake) {
            const pending = drainPendingCollaborationBoardWakeEvents(ctx.sessionId)
            if (pending.length > 0) {
              return piJsonResult({
                status: 'board_event',
                mode: args.mode ?? 'any',
                wakeEvent: compactBoardWakeEventForPayload(pending[pending.length - 1]!),
                ...(pending.length > 1 ? buildFoldedPendingWakeEventsPayload(pending) : {}),
                completedCount: 0,
                runningCount: 0,
                delegations: [],
                collaborationBoard: buildCollaborationBoardFeedback(ctx.sessionId),
              })
            }
          }
          return piJsonResult({ delegations: [], note: '没有找到可等待的协作委派' })
        }
        const mode = args.mode ?? (executionMode === 'collaboration' ? 'any' : 'all')
        const minCompleted = args.minCompleted ?? 1
        const timeoutSeconds = Math.min(
          args.timeoutSeconds ?? DEFAULT_DELEGATION_WAIT_SECONDS,
          MAX_DELEGATION_WAIT_SECONDS,
        )
        const targetCompleted = mode === 'all' ? totalTargets : Math.max(1, Math.min(minCompleted, totalTargets))
        const liveTarget = Math.max(0, targetCompleted - settled.length)
        const waitOutcome = liveRecords.length > 0
          ? await waitForLiveRecords(liveRecords, timeoutSeconds, liveTarget, {
              boardWakeSessionId: enableBoardWake ? ctx.sessionId : undefined,
              parentSessionId: ctx.sessionId,
              signal,
            })
          : { outcome: 'completed' as const }
        const newlyFinishedIds = new Set<string>()
        for (const record of liveRecords) {
          if (record.status !== 'running' && record.deliveredToCoordinator !== true) {
            newlyFinishedIds.add(record.delegationId)
          }
        }
        if (waitOutcome.outcome !== 'aborted' && waitOutcome.outcome !== 'yielded') {
          for (const record of liveRecords) {
            if (record.status !== 'running') record.deliveredToCoordinator = true
          }
        }
        const compactSettled = settled.map((item) => buildCompactDelegationView({
          delegationId: String(item.delegationId ?? ''),
          title: typeof item.title === 'string' ? item.title : undefined,
          agentName: typeof item.agentName === 'string' ? item.agentName : undefined,
          boardTaskId: typeof item.boardTaskId === 'string' ? item.boardTaskId : undefined,
          role: item.role as AgentDelegationRole | undefined,
          status: normalizeDelegationStatus(item.status),
          error: typeof item.error === 'string' ? item.error : undefined,
          resultSummary: typeof item.resultSummary === 'string' ? item.resultSummary : undefined,
        }, { includePreview: true, previewLimit: WAIT_RESULT_PREVIEW_CHAR_LIMIT }))
        const allDelegations = [
          ...liveRecords.map((record) => getDelegationCompactSummary(record, {
            includePreview: newlyFinishedIds.has(record.delegationId),
            previewLimit: WAIT_RESULT_PREVIEW_CHAR_LIMIT,
          })),
          ...compactSettled,
        ]
        // 仅当本次等待目标中存在异常结束的子会话时标记 isError；
        // 等待超时、aborted 与 board_event 唤醒均返回正常结果，避免把仍在运行的子会话误报为失败。
        const abnormal = hasAbnormalDelegation(
          [
            ...liveRecords.map((record) => record.status),
            ...settled.map((item) => normalizeDelegationStatus(item.status)),
          ].flatMap((status) => (status ? [{ status }] : [])),
        )
        const blockedEventWake = waitOutcome.outcome === 'blocked_event'
        // 阻塞唤醒可能来自不在本次等待目标里的其他委派：把本会话全部未通知的阻塞事件一并交付，
        // 避免只凭 delegations 摘要漏掉事件却已标记已通知。
        const notifiedBlockedEvents = blockedEventWake ? getUnnotifiedBlockedEvents(ctx.sessionId) : []
        if (blockedEventWake) {
          markBlockedEventsNotified(ctx.sessionId)
        }
        const payload = {
          status: waitOutcome.outcome === 'yielded' ? 'yielded_to_user' : waitOutcome.outcome,
          mode,
          ...(waitOutcome.outcome === 'yielded'
            ? { note: '用户发来了新消息，当前等待已转为后台异步事件；运行中的子会话未被中断，完成后会自动唤醒主会话跟进处理。请立即处理用户的新消息，不要针对本等待结果单独输出说明。' }
            : {}),
          ...(blockedEventWake
            ? { note: '有子 Agent 进入阻塞（提问或权限请求）：请查看 blockedEvents / delegations 中的 pendingBlockedEvents，用 answer_delegation_question 代答或处理权限；其余子 Agent 仍在后台运行。' }
            : {}),
          ...(notifiedBlockedEvents.length > 0 ? { blockedEvents: notifiedBlockedEvents } : {}),
          ...(waitOutcome.wakeEvent ? { wakeEvent: compactBoardWakeEventForPayload(waitOutcome.wakeEvent) } : {}),
          ...(waitOutcome.pendingWakeEvents ? buildFoldedPendingWakeEventsPayload(waitOutcome.pendingWakeEvents) : {}),
          completedCount: allDelegations.filter((item) => item.status !== 'running').length,
          runningCount: allDelegations.filter((item) => item.status === 'running').length,
          delegations: allDelegations,
          ...(executionMode === 'collaboration'
            ? { collaborationBoard: buildCollaborationBoardFeedback(ctx.sessionId) }
            : {}),
          ...(executionMode === 'deep_research'
            ? { deepResearchPipeline: buildDeepResearchPipelineFeedback(ctx.sessionId) }
            : {}),
        }
        return abnormal
          ? { ...piJsonResult(payload), isError: true }
          : piJsonResult(payload)
      },
    }),
    defineKernelTool({
      name: 'mcp__collaboration__steer_delegation',
      label: '向运行中子会话下达实时指令',
      description: '在不停止子会话的前提下，向正在运行中的 Proma 协作子会话实时注入方向调整或决策指令（比等它完工再返工更快、更省 token）。默认 interrupt=true 会立即中断子会话当前正在进行的思考/输出或工具步骤并马上转向响应新指令；若希望等待当前轮次工具全部执行完毕后再平滑生效，可显式传 interrupt=false。协同模式下会自动在共享看板记录一条 directive 动态。',
      parameters: Type.Object({
        delegationId: Type.String({ description: '目标运行中子会话的委派 ID' }),
        instruction: Type.String({ description: '要下达的实时指令、决策结论或方向调整说明' }),
        interrupt: Type.Optional(Type.Boolean({ description: '是否立即中断子会话当前正在进行的步骤并马上转向；默认 true（立即生效），传 false 则等待当前轮次工具执行完毕后平滑注入' })),
      }),
      async execute(params) {
        const args = params as { delegationId: string; instruction: string; interrupt?: boolean }
        const result = await steerDelegation(ctx, args.delegationId, args.instruction, args.interrupt !== false)
        return piJsonResult(result)
      },
    }),
    defineKernelTool({
      name: 'mcp__collaboration__list_delegations',
      label: '列出协作子会话',
      description: '列出当前父会话创建的 Proma 协作子会话及状态。返回中的 thinkingLevel 表示配置/请求值，不代表模型 capability normalization 后的实际运行档位。',
      parameters: Type.Object({
        includeCompleted: Type.Optional(Type.Boolean({ description: '是否包含已完成委派，默认 true' })),
      }),
      async execute(params) {
        const args = params as { includeCompleted?: boolean }
        const items = listKnownDelegations(ctx.sessionId)
        const delegationsResult = args.includeCompleted === false
          ? items.filter((item) => item.status === 'running')
          : items
        return piJsonResult({
          maxRunningDelegations: concurrencyCap,
          runningCount: delegationsResult.filter((item) => item.status === 'running').length,
          delegations: delegationsResult,
        })
      },
    }),
    defineKernelTool({
      name: 'mcp__collaboration__get_delegation_results',
      label: '读取子会话结果',
      description: '按委派 ID 按需读取子会话详细结果（wait_for_delegations 仅返回精简预览时调用）。默认单条上限 10000 字符，可传 maxChars（最高 50000）。',
      parameters: Type.Object({
        delegationIds: Type.Array(Type.String(), { description: '要读取结果的委派 ID 列表' }),
        maxChars: Type.Optional(Type.Number({ description: '单条结果最大字符数，默认 10000，上限 50000' })),
      }),
      async execute(params) {
        const args = params as { delegationIds: string[]; maxChars?: number }
        const requestedMaxChars = Math.max(
          200,
          Math.min(args.maxChars ?? GET_RESULT_DEFAULT_CHAR_LIMIT, RESULT_SUMMARY_CHAR_LIMIT),
        )
        let remainingBudget = DELEGATION_RESULTS_TOTAL_CHAR_BUDGET
        let budgetLimited = false
        const delegations: Array<Record<string, unknown>> = []
        for (const delegationId of args.delegationIds) {
          if (remainingBudget < 200) {
            budgetLimited = true
            delegations.push({
              delegationId,
              omitted: true,
              note: '已达单次读取总量预算，请分批读取',
            })
            continue
          }
          const item = getDelegationResult(ctx.sessionId, delegationId, {
            maxChars: Math.min(requestedMaxChars, remainingBudget),
          })
          remainingBudget -= JSON.stringify(item).length
          delegations.push(item)
          if (remainingBudget <= 0) budgetLimited = true
        }
        return piJsonResult({
          delegations,
          ...(budgetLimited
            ? { note: `单次读取总量预算 ${DELEGATION_RESULTS_TOTAL_CHAR_BUDGET} 字符，超出部分已截断或省略；请减少 delegationIds 或降低 maxChars 后分批读取。` }
            : {}),
        })
      },
    }),
    defineKernelTool({
      name: 'mcp__collaboration__set_delegation_thinking_level',
      label: '设置子会话思考强度',
      description: policyThinkingLevel
        ? `父 Agent 修改自己创建的协作子会话思考强度。注意：本会话已由用户策略固定子会话思考强度为 ${policyThinkingLevel}，无法覆盖。`
        : '父 Agent 修改自己创建的协作子会话思考强度。当前已运行的 turn 不会中途切换，新强度从下一轮或续跑开始生效。',
      parameters: Type.Object({
        delegationId: Type.String({ description: '要修改的委派 ID' }),
        thinkingLevel: Type.Union([
          Type.Literal('off'),
          Type.Literal('minimal'),
          Type.Literal('low'),
          Type.Literal('medium'),
          Type.Literal('high'),
          Type.Literal('xhigh'),
          Type.Literal('max'),
        ], { description: '新的子会话思考强度' }),
      }),
      async execute(params) {
        if (policyThinkingLevel) {
          throw new Error(`本会话已由用户固定子会话思考强度为 ${policyThinkingLevel}，无法覆盖`)
        }
        const args = params as { delegationId: string; thinkingLevel: AgentThinkingLevel }
        return piJsonResult(setDelegationThinkingLevel(ctx.sessionId, args.delegationId, args.thinkingLevel))
      },
    }),
    defineKernelTool({
      name: 'mcp__collaboration__stop_delegation',
      label: '停止子会话',
      description: '停止一个正在运行的 Proma 协作子会话。',
      parameters: Type.Object({
        delegationId: Type.String({ description: '要停止的委派 ID' }),
      }),
      async execute(params) {
        const args = params as { delegationId: string }
        return piJsonResult(stopDelegation(ctx.sessionId, args.delegationId))
      },
    }),
    defineKernelTool({
      name: 'mcp__collaboration__stop_delegations',
      label: '批量停止子会话',
      description: '批量停止多个正在运行的 Proma 协作子会话。',
      parameters: Type.Object({
        delegationIds: Type.Array(Type.String(), { description: '要停止的委派 ID 列表' }),
      }),
      async execute(params) {
        const args = params as { delegationIds: string[] }
        return piJsonResult({
          results: args.delegationIds.map((delegationId) => stopDelegation(ctx.sessionId, delegationId)),
        })
      },
    }),
    defineKernelTool({
      name: 'mcp__collaboration__answer_delegation_question',
      label: '代答子会话问题',
      description: '代答协作子会话的阻塞问题或审批权限请求。从 delegation 的 pendingBlockedEvents 获取 blockedEventId。',
      parameters: Type.Object({
        delegationId: Type.String({ description: '子会话所属的委派 ID' }),
        blockedEventId: Type.String({ description: '要回答的阻塞事件 ID' }),
        answers: Type.Optional(Type.Record(Type.String(), Type.String(), { description: 'AskUserQuestion 的回答' })),
        permissionBehavior: Type.Optional(Type.Union([Type.Literal('allow'), Type.Literal('deny')])),
      }),
      async execute(params) {
        const args = params as { delegationId: string; blockedEventId: string; answers?: Record<string, string>; permissionBehavior?: 'allow' | 'deny' }
        const blocked = getBlockedEventById(args.blockedEventId)
        if (!blocked) throw new Error(`阻塞事件不存在: ${args.blockedEventId}`)
        if (blocked.resolved) return piJsonResult({ answered: false, note: '该阻塞事件已被解决' })

        const record = delegations.get(blocked.delegationId)
        if (record && record.parentSessionId !== ctx.sessionId) {
          throw new Error(`委派不属于当前父会话: ${blocked.delegationId}`)
        }

        if (blocked.type === 'ask_user' && blocked.askUserRequestId) {
          const { askUserService } = await import('./agent-ask-user-service')
          const answers = args.answers ?? {}
          const sessionId = askUserService.respondToAskUser(blocked.askUserRequestId, answers)
          blocked.resolved = !!sessionId
          if (blocked.resolved && _eventBusRef) {
            _eventBusRef.emit(blocked.childSessionId, {
              kind: 'proma_event',
              event: { type: 'ask_user_resolved', requestId: blocked.askUserRequestId },
            })
          }
          return piJsonResult({ answered: blocked.resolved, type: 'ask_user' })
        }

        if (blocked.type === 'permission' && blocked.permissionRequestId) {
          const { permissionService } = await import('./agent-permission-service')
          const behavior = args.permissionBehavior ?? 'allow'
          const sessionId = permissionService.respondToPermission(blocked.permissionRequestId, behavior, false)
          blocked.resolved = !!sessionId
          if (blocked.resolved && _eventBusRef) {
            _eventBusRef.emit(blocked.childSessionId, {
              kind: 'proma_event',
              event: { type: 'permission_resolved', requestId: blocked.permissionRequestId, behavior },
            })
          }
          return piJsonResult({ answered: blocked.resolved, type: 'permission', behavior })
        }

        return piJsonResult({ answered: false, note: '无法匹配阻塞事件类型' })
      },
    }),
    defineKernelTool({
      name: 'mcp__collaboration__continue_delegation',
      label: '追加后续指令',
      description: '向已完成、已失败、已取消或已中断的协作子会话追加后续指令。子会话保留完整上下文继续在后台异步执行，完成后会自动通过异步事件唤醒主会话（默认 wait=false 不阻塞主会话；仅在明确需要同步等待时传 wait=true）。',
      parameters: Type.Object({
        delegationId: Type.String({ description: '要继续操作的委派 ID' }),
        message: Type.String({ description: '追加给子 Agent 的后续指令' }),
        wait: Type.Optional(Type.Boolean({ description: '是否同步阻塞等待子会话完成；默认 false（异步运行，完成后自动唤醒主会话）' })),
      }),
      async execute(params, context) {
        const signal = context.signal
        const args = params as { delegationId: string; message: string; wait?: boolean }
        const record = getDelegationRecordForContinuation(ctx, args.delegationId)
        if (!record) throw new Error(`未找到当前会话下的委派: ${args.delegationId}`)
        if (record.status === 'running') {
          throw new Error(`委派正在运行中，无法追加指令: ${args.delegationId}`)
        }
        const isVerifierContinuation = executionMode === 'collaboration' && isVerifierAgentName(record.agentName)
        if (isVerifierContinuation) {
          const totalRunning = getRunningDelegationCount(ctx.sessionId)
          if (totalRunning + 1 > MAX_RUNNING_DELEGATIONS_PER_PARENT) {
            throw new Error(`当前父会话已有 ${totalRunning} 个运行中的协作子会话，超出系统安全上限 ${MAX_RUNNING_DELEGATIONS_PER_PARENT} 个`)
          }
          const runningVerifiers = getRunningDelegationCount(ctx.sessionId, { onlyVerifiers: true })
          if (runningVerifiers + 1 > verifierConcurrencyCap) {
            throw new Error(`当前父会话已有 ${runningVerifiers} 个运行中的独立验证者（verifier），本会话验证并发上限 ${verifierConcurrencyCap} 个（可在模型选择弹窗的「执行模式」设置中调整）`)
          }
        } else {
          const runningCount = getRunningDelegationCount(ctx.sessionId, {
            excludeVerifiers: executionMode === 'collaboration',
          })
          if (runningCount + 1 > concurrencyCap) {
            throw new Error(`当前父会话已有 ${runningCount} 个运行中的工作子 Agent，本会话子 Agent 并发上限 ${concurrencyCap} 个（可在模型选择弹窗的「执行模式」设置中调整）`)
          }
        }

        record.status = 'running'
        record.error = undefined
        record.resultSummary = undefined
        record.completedAt = undefined
        record.deliveredToCoordinator = false
        const effectiveContinueThinking = isVerifierContinuation
          ? (policyVerifierThinkingLevel ?? policyThinkingLevel)
          : policyThinkingLevel
        if (effectiveContinueThinking) {
          record.thinkingLevel = effectiveContinueThinking
        }
        const completionHandle = createDelegationCompletion()
        record.completion = completionHandle.completion
        record.resolveCompletion = completionHandle.resolveCompletion

        updateAgentSessionMeta(record.childSessionId, {
          delegationStatus: 'running',
          ...(effectiveContinueThinking ? { reasoningLevel: effectiveContinueThinking } : {}),
        })

        runRegisteredHeadlessAgent(
          {
            sessionId: record.childSessionId,
            userMessage: args.message,
            channelId: record.channelId,
            modelId: record.modelId,
            workspaceId: ctx.workspaceId,
            permissionModeOverride: record.permissionMode,
            triggeredBy: 'delegation',
            startedAt: Date.now(),
          },
          {
            source: 'delegation',
            originSessionId: ctx.sessionId,
            onError: (error) => {
              markDelegationFinished(record, 'failed', { error })
            },
            onComplete: (messages) => {
              if (record.status !== 'running') return
              const resultSummary = summarizeChildResult(record.childSessionId, messages)
              markDelegationFinished(record, 'completed', { resultSummary })
            },
            onTitleUpdated: () => {},
          },
        ).catch((error: unknown) => {
          markDelegationFinished(record, 'failed', {
            error: error instanceof Error ? error.message : '未知错误',
          })
        })

        if (args.wait === true) {
          // 显式要求同步等待时：与 wait_for_delegations 一样支持在用户发消息时优雅让出。
          const waitOutcome = await waitForLiveRecords([record], DEFAULT_DELEGATION_WAIT_SECONDS, 1, {
            parentSessionId: ctx.sessionId,
            signal,
          })
          const notifiedBlockedEvents = waitOutcome.outcome === 'blocked_event'
            ? getUnnotifiedBlockedEvents(ctx.sessionId)
            : []
          if (waitOutcome.outcome === 'blocked_event') {
            markBlockedEventsNotified(ctx.sessionId)
          }
          const stillRunning = record.status === 'running'
          const note = waitOutcome.outcome === 'blocked_event'
            ? '子会话进入阻塞（提问或权限请求）：请查看 blockedEvents / pendingBlockedEvents 并代答或处理权限；子会话仍在后台运行。'
            : stillRunning
              ? '等待已让出、被取消或超时，子会话仍在后台异步运行；完成后会自动唤醒主会话。'
              : undefined
          return piJsonResult({
            delegation: getDelegationSummary(record),
            ...(notifiedBlockedEvents.length > 0 ? { blockedEvents: notifiedBlockedEvents } : {}),
            note,
          })
        }

        return piJsonResult({
          delegation: getDelegationSummary(record),
          note: '已向子会话追加后续指令并在后台异步启动；无需阻塞等待，完成后会自动通过异步事件唤醒主会话跟进处理。',
        })
      },
    }),
    ...(executionMode === 'collaboration'
      ? buildPiCollaborationBoardTools({
          boardSessionId: ctx.sessionId,
          actorName: 'coordinator',
          actorRole: 'coordinator',
          allowCreate: true,
        })
      : []),
  ]
}

/**
 * 构建协作模式共享实时看板工具：
 * - 协调器（allowCreate=true）可创建、读取与更新看板任务；
 * - 具名工作 Agent 与 verifier（allowCreate=false）可读取与更新同一块共享看板，实时对齐进展。
 */
/**
 * 委派时写入看板的任务补丁：
 * verifier 接手核验只绑定委派关系，保留 in_review 状态与原 worker 归属；
 * 工作 Agent 委派才进入 in_progress 并更新负责人。
 */
export function buildDelegationBoardTaskPatch(input: {
  isVerifier: boolean
  agentName?: string
  delegationId: string
}): UpdateCollaborationBoardTaskPatch {
  if (input.isVerifier) return { delegationId: input.delegationId }
  return {
    status: 'in_progress',
    ...(input.agentName ? { assignee: input.agentName } : {}),
    delegationId: input.delegationId,
  }
}

type CollaborationBoardActorRole = 'coordinator' | 'worker' | 'verifier'

const WORKER_ALLOWED_BOARD_STATUSES = new Set<CollaborationBoardTaskStatus>(['in_progress', 'in_review', 'blocked'])
const VERIFIER_ALLOWED_BOARD_STATUSES = new Set<CollaborationBoardTaskStatus>(['done', 'blocked'])

function normalizeBoardActorName(name: string): string {
  return name.trim().replace(/^@+/, '').toLowerCase()
}

/**
 * 看板工具的服务端硬约束（不依赖提示词自觉）：
 * - 协调器可修改任意字段与状态；
 * - 工作 Agent 只能更新归属自己的任务，状态限 in_progress / in_review / blocked，禁止改归属与标题等字段；
 * - verifier 只能核验 in_review（或分配给自己的）任务并置为 done / blocked，禁止改归属与标题等字段。
 */
function assertCollaborationBoardTaskPatchAllowed(input: {
  actorName: string
  actorRole: CollaborationBoardActorRole
  task: { id: string; status: CollaborationBoardTaskStatus; assignee: string }
  patch: UpdateCollaborationBoardTaskPatch
}): void {
  const { actorName, actorRole, task, patch } = input
  if (actorRole === 'coordinator') return
  const normalizedActor = normalizeBoardActorName(actorName)
  if (!normalizedActor) {
    throw new Error('看板操作缺少具名 Agent 身份，已拒绝更新。')
  }

  const forbiddenFields: string[] = []
  if (patch.assignee !== undefined) forbiddenFields.push('assignee')
  if (patch.title !== undefined) forbiddenFields.push('title')
  if (patch.description !== undefined) forbiddenFields.push('description')
  if (patch.delegationId !== undefined) forbiddenFields.push('delegationId')
  if (patch.ownedScope !== undefined) forbiddenFields.push('ownedScope')
  if (forbiddenFields.length > 0) {
    throw new Error(`具名子 Agent 无权修改看板任务的 ${forbiddenFields.join('、')} 字段（仅协调器可修改）。`)
  }

  if (actorRole === 'worker') {
    if (normalizeBoardActorName(task.assignee) !== normalizedActor) {
      throw new Error(`看板任务 ${task.id} 归属 ${task.assignee}，${actorName} 无权更新。`)
    }
    if (patch.status !== undefined && !WORKER_ALLOWED_BOARD_STATUSES.has(patch.status)) {
      throw new Error('工作 Agent 只能将任务状态更新为 in_progress / in_review / blocked；done 须由 verifier 或协调器标记。')
    }
    return
  }

  // verifier：独立核验者，只能处理 in_review（或直接分配给自己的）任务。
  const isOwnTask = normalizeBoardActorName(task.assignee) === normalizedActor
  if (task.status !== 'in_review' && !isOwnTask) {
    throw new Error(`看板任务 ${task.id} 当前状态为 ${task.status}，仅 in_review 任务可由 verifier 核验。`)
  }
  if (patch.status !== undefined && !VERIFIER_ALLOWED_BOARD_STATUSES.has(patch.status)) {
    throw new Error('verifier 只能将任务状态更新为 done（核验通过）或 blocked（发现缺陷）。')
  }
}

export function buildPiCollaborationBoardTools(
  options: {
    boardSessionId: string
    actorName: string
    allowCreate: boolean
    /** 缺省时协调器（allowCreate=true）按 coordinator 处理，其余按 worker 处理。 */
    actorRole?: CollaborationBoardActorRole
  },
): KernelToolDefinition[] {
  const { Type } = require('typebox') as typeof import('typebox')
  const boardStatusType = Type.Union([
    Type.Literal('todo'),
    Type.Literal('in_progress'),
    Type.Literal('in_review'),
    Type.Literal('done'),
    Type.Literal('blocked'),
  ], { description: '看板任务状态：todo / in_progress / in_review / done / blocked' })

  function toResult(payload: unknown): { content: KernelToolResult['content']; details: KernelToolResult['details'] } {
    const serialized = serializePiToolResultPayload(payload)
    return {
      content: [{ type: 'text', text: serialized.text }],
      details: serialized.details,
    }
  }

  const tools: KernelToolDefinition[] = [
    defineKernelTool({
      name: 'mcp__collaboration__board_get',
      label: '读取共享协同看板',
      description: '读取共享协同看板的任务状态、归属范围与近期公共动态（默认返回最近 15 条动态且省略已 done 任务的冗长描述）。',
      parameters: Type.Object({
        messageLimit: Type.Optional(Type.Number({ description: '返回的最近动态条数，默认 15，上限 100' })),
        includeDoneDescriptions: Type.Optional(Type.Boolean({ description: '是否包含已 done 任务的完整 description，默认 false' })),
      }),
      async execute(params) {
        const args = (params ?? {}) as { messageLimit?: number; includeDoneDescriptions?: boolean }
        const board = getCollaborationBoard(options.boardSessionId)
        const limit = Math.max(0, Math.min(args.messageLimit ?? BOARD_GET_DEFAULT_MESSAGE_LIMIT, 100))
        const includeDoneDescriptions = Boolean(args.includeDoneDescriptions)
        const allMessages = board.messages ?? []
        return toResult({
          counts: summarizeBoardTaskCounts(board),
          tasks: board.tasks.map((task) =>
            compactBoardTask(task, { includeDescription: includeDoneDescriptions || task.status !== 'done' }),
          ),
          totalMessages: allMessages.length,
          messages: limit > 0 ? allMessages.slice(-limit) : [],
        })
      },
    }),
    defineKernelTool({
      name: 'mcp__collaboration__board_update_task',
      label: '更新共享协同看板任务',
      description: '更新共享实时协同看板中指定任务的状态、负责人、归属范围、关联委派 ID 或核验/进展备注。工作 Agent 完成置为 in_review；verifier 核验通过置为 done，发现问题置为 blocked 并写清原因。',
      parameters: Type.Object({
        taskId: Type.String({ description: '看板任务 ID（例如 T-1）' }),
        status: Type.Optional(boardStatusType),
        assignee: Type.Optional(Type.String({ description: '新的具名负责人（如 worker-api / verifier）' })),
        ownedScope: Type.Optional(Type.String({ description: '该任务归属的文件或模块边界' })),
        delegationId: Type.Optional(Type.String({ description: '关联的子会话委派 ID' })),
        notes: Type.Optional(Type.String({ description: '进展摘要、产物路径或 verifier 核验意见' })),
        title: Type.Optional(Type.String({ description: '更新后的任务标题' })),
        description: Type.Optional(Type.String({ description: '更新后的任务说明' })),
      }),
      async execute(params) {
        const args = params as {
          taskId: string
          status?: CollaborationBoardTaskStatus
          assignee?: string
          ownedScope?: string
          delegationId?: string
          notes?: string
          title?: string
          description?: string
        }
        const patch: UpdateCollaborationBoardTaskPatch = {
          status: args.status,
          assignee: args.assignee,
          ownedScope: args.ownedScope,
          delegationId: args.delegationId,
          notes: args.notes,
          title: args.title,
          description: args.description,
        }
        const board = getCollaborationBoard(options.boardSessionId)
        const task = board.tasks.find((item) => item.id === args.taskId.trim())
        if (!task) {
          throw new Error(`未找到看板任务: ${args.taskId}`)
        }
        assertCollaborationBoardTaskPatchAllowed({
          actorName: options.actorName,
          actorRole: options.actorRole ?? (options.allowCreate ? 'coordinator' : 'worker'),
          task,
          patch,
        })
        const updated = updateCollaborationBoardTask(
          options.boardSessionId,
          args.taskId,
          patch,
          options.actorName,
        )
        return toResult({
          task: compactBoardTask(updated.task, { includeDescription: false }),
          counts: summarizeBoardTaskCounts(updated.board),
        })
      },
    }),
    defineKernelTool({
      name: 'mcp__collaboration__board_post_message',
      label: '发布协同看板动态',
      description: '在共享实时协同看板的公共动态流中发布消息（任务简报、接口约定、重要发现、决策求助、协调器实时指令或 verifier 审查意见）。工作 Agent 在执行中途若有影响其他成员的重要发现或需协调器立即决策，务必传 kind="finding" 或 "decision_needed"（并提及 coordinator），会立即唤醒等待中的协调器做出调整。',
      parameters: Type.Object({
        content: Type.String({ description: '要发布的动态正文' }),
        kind: Type.Optional(Type.Union([
          Type.Literal('info'),
          Type.Literal('finding'),
          Type.Literal('decision_needed'),
          Type.Literal('directive'),
          Type.Literal('status'),
        ], { description: '动态类型：finding（重要发现，立即唤醒协调器）/ decision_needed（需协调器决策，立即唤醒）/ info（普通同步）' })),
        mentions: Type.Optional(Type.Array(Type.String(), { description: '提及的成员名列表（如 ["coordinator", "worker-api", "verifier"] 或 ["all"]）' })),
        taskId: Type.Optional(Type.String({ description: '可选关联的看板任务 ID（例如 T-1）' })),
      }),
      async execute(params) {
        const args = params as {
          content: string
          kind?: CollaborationBoardMessageKind
          mentions?: string[]
          taskId?: string
        }
        const posted = postCollaborationBoardMessage(options.boardSessionId, {
          author: options.actorName,
          kind: args.kind,
          content: args.content,
          mentions: args.mentions,
          taskId: args.taskId,
        })
        return toResult({ message: posted.message })
      },
    }),
  ]

  if (options.allowCreate) {
    tools.push(
      defineKernelTool({
        name: 'mcp__collaboration__board_create_tasks',
        label: '创建共享协同看板任务',
        description: '协调器在共享实时协同看板上批量创建拆分后的无冲突任务项，为每项任务指派具名工作 Agent（如 worker-core / worker-ui）或 verifier，并写明归属文件/模块边界（ownedScope）与验收标准。',
        parameters: Type.Object({
          tasks: Type.Array(
            Type.Object({
              title: Type.String({ description: '简洁清晰的任务标题' }),
              description: Type.Optional(Type.String({ description: '公开任务简报：范围、禁止触碰边界与验收标准' })),
              ownedScope: Type.Optional(Type.String({ description: '该成员独占负责的文件路径或模块边界（避免多 Worker 写冲突）' })),
              assignee: Type.String({ description: '具名工作 Agent 或 verifier（如 worker-1 / worker-ui / verifier）' }),
              status: Type.Optional(boardStatusType),
              delegationId: Type.Optional(Type.String({ description: '可选已关联的子会话委派 ID' })),
              notes: Type.Optional(Type.String({ description: '可选初始备注' })),
            }),
            { minItems: 1, description: '要创建的看板任务列表' },
          ),
        }),
        async execute(params) {
          const args = params as {
            tasks: Array<{
              title: string
              description?: string
              ownedScope?: string
              assignee: string
              status?: CollaborationBoardTaskStatus
              delegationId?: string
              notes?: string
            }>
          }
          const result = createCollaborationBoardTasks(
            options.boardSessionId,
            args.tasks,
            options.actorName,
          )
          return toResult({
            created: result.created.map((task) => compactBoardTask(task, { includeDescription: false })),
            counts: summarizeBoardTaskCounts(result.board),
          })
        },
      }),
    )
  }

  return tools
}
