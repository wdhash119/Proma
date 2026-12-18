/**
 * 协同模式共享实时看板状态管理
 *
 * 为协同模式（collaboration，参考 Swarm 共享看板与公共动态流）的父会话及其具名工作 Agent / verifier 提供统一的实时任务看板与公共动态。
 * - 内存按 rootSessionId 维护最新看板状态与动态消息流，确保高并发读写零冲突；
 * - 关键状态变更（创建任务/状态迁移）同步原子写盘，高频更新（备注/动态）合批防抖写盘，
 *   退出前 flush；应用更新/重启后自动从磁盘恢复 `~/.proma/agent-sessions/{sessionId}.collaboration-board.json`；
 * - 每次变更通过 AgentEventBus 实时广播 `collaboration_board_updated` 事件到前端；
 * - 同步提供只读查询供前端切会话时拉取初始快照。
 */

import { existsSync, unlinkSync } from 'node:fs'
import type {
  CollaborationBoardMessage,
  CollaborationBoardMessageKind,
  CollaborationBoardState,
  CollaborationBoardTask,
  CollaborationBoardTaskStatus,
} from '@proma/shared'
import { getAgentSessionCollaborationBoardPath } from './config-paths'
import { readJsonFileSafe, writeJsonFileAtomic } from './safe-file'

const PERSISTED_BOARD_VERSION = 1
const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/

interface PersistedCollaborationBoard {
  version: number
  sessionId: string
  updatedAt: number
  taskCounter: number
  messageCounter: number
  tasks: CollaborationBoardTask[]
  messages: CollaborationBoardMessage[]
}

/** 看板实时唤醒事件：用于立即唤醒正在 wait_for_delegations 中等待的协调器。 */
export interface CollaborationBoardWakeEvent {
  sessionId: string
  type: 'message' | 'task_status'
  author: string
  summary: string
  taskId?: string
  taskStatus?: CollaborationBoardTaskStatus
  message?: CollaborationBoardMessage
  timestamp: number
}

const VALID_BOARD_STATUSES: ReadonlySet<CollaborationBoardTaskStatus> = new Set([
  'todo',
  'in_progress',
  'in_review',
  'done',
  'blocked',
])

const VALID_MESSAGE_KINDS: ReadonlySet<CollaborationBoardMessageKind> = new Set([
  'info',
  'finding',
  'decision_needed',
  'directive',
  'status',
])

const MAX_BOARD_MESSAGES = 100
const MAX_PENDING_WAKE_EVENTS = 50
/** 看板文本字段长度上限：避免单个 Agent 写入过长文本造成每轮上下文与磁盘持久化膨胀。 */
const BOARD_TITLE_MAX_CHARS = 300
const BOARD_DESCRIPTION_MAX_CHARS = 4_000
const BOARD_NOTES_MAX_CHARS = 4_000
const BOARD_OWNED_SCOPE_MAX_CHARS = 1_000
const BOARD_MESSAGE_MAX_CHARS = 4_000
const BOARD_ASSIGNEE_MAX_CHARS = 80
const BOARD_DELEGATION_ID_MAX_CHARS = 200

function clampBoardText(value: string, maxChars: number): string {
  return value.length > maxChars ? value.slice(0, maxChars) : value
}

const boards = new Map<string, CollaborationBoardState>()
const taskCounters = new Map<string, number>()
const messageCounters = new Map<string, number>()
const wakeListeners = new Map<string, Set<(event: CollaborationBoardWakeEvent) => void>>()
/** 协调器未处于 wait_for_delegations 监听期间（如上下文压缩、中断恢复、执行其他工具或空闲）缓存的高优唤醒事件。 */
const pendingWakeEvents = new Map<string, CollaborationBoardWakeEvent[]>()
/** 当没有活跃等待监听器时通知外部（用于自动唤醒空闲/中断恢复后的协调器会话）。 */
const idleWakeObservers = new Set<(event: CollaborationBoardWakeEvent) => void>()

/** 查询指定会话当前是否有活跃的 wait_for_delegations 看板唤醒监听器。 */
export function hasActiveCollaborationBoardWakeListeners(sessionId: string): boolean {
  return (wakeListeners.get(sessionId)?.size ?? 0) > 0
}

/** 注册空闲唤醒观察者：仅在事件发出且无活跃等待监听器时触发。 */
export function registerCollaborationBoardIdleWakeObserver(
  observer: (event: CollaborationBoardWakeEvent) => void,
): () => void {
  idleWakeObservers.add(observer)
  return () => {
    idleWakeObservers.delete(observer)
  }
}

/** 查看（不清空）指定会话积压的未消费看板唤醒事件。 */
export function peekPendingCollaborationBoardWakeEvents(sessionId: string): CollaborationBoardWakeEvent[] {
  return [...(pendingWakeEvents.get(sessionId) ?? [])]
}

/** 取出并清空指定会话积压的未消费看板唤醒事件。 */
export function drainPendingCollaborationBoardWakeEvents(sessionId: string): CollaborationBoardWakeEvent[] {
  const queued = pendingWakeEvents.get(sessionId)
  if (!queued || queued.length === 0) return []
  pendingWakeEvents.delete(sessionId)
  return queued
}

/** 订阅指定会话的看板高优唤醒事件（重要发现、决策请求、任务进入 in_review/blocked/verifier done）。 */
export function subscribeCollaborationBoardEvents(
  sessionId: string,
  listener: (event: CollaborationBoardWakeEvent) => void,
): () => void {
  let listeners = wakeListeners.get(sessionId)
  if (!listeners) {
    listeners = new Set()
    wakeListeners.set(sessionId, listeners)
  }
  listeners.add(listener)
  return () => {
    const current = wakeListeners.get(sessionId)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) wakeListeners.delete(sessionId)
  }
}

function emitBoardWakeEvent(event: CollaborationBoardWakeEvent): void {
  const listeners = wakeListeners.get(event.sessionId)
  if (listeners && listeners.size > 0) {
    for (const listener of [...listeners]) {
      try {
        listener(event)
      } catch (error) {
        console.warn('[协同看板] 唤醒监听器执行失败:', error)
      }
    }
    return
  }

  // 当前没有等待中的协调器监听器（例如协调器正在上下文压缩、中断或已空闲）：
  // 先落入待消费队列，避免恢复后调用 wait_for_delegations 错过消息；同时通知空闲唤醒观察者。
  let queued = pendingWakeEvents.get(event.sessionId)
  if (!queued) {
    queued = []
    pendingWakeEvents.set(event.sessionId, queued)
  }
  queued.push(event)
  if (queued.length > MAX_PENDING_WAKE_EVENTS) {
    queued.splice(0, queued.length - MAX_PENDING_WAKE_EVENTS)
  }

  for (const observer of [...idleWakeObservers]) {
    try {
      observer(event)
    } catch (error) {
      console.warn('[协同看板] 空闲唤醒观察者执行失败:', error)
    }
  }
}

let boardEventBus: import('./agent-event-bus').AgentEventBus | null = null

export function registerCollaborationBoardEventBus(
  eventBus: import('./agent-event-bus').AgentEventBus,
): void {
  boardEventBus = eventBus
}

function cloneBoard(board: CollaborationBoardState): CollaborationBoardState {
  return {
    sessionId: board.sessionId,
    updatedAt: board.updatedAt,
    tasks: board.tasks.map((task) => ({ ...task })),
    messages: (board.messages ?? []).map((msg) => ({
      ...msg,
      ...(msg.mentions ? { mentions: [...msg.mentions] } : {}),
    })),
  }
}

function emitBoardUpdated(board: CollaborationBoardState): void {
  if (!boardEventBus) return
  boardEventBus.emit(board.sessionId, {
    kind: 'proma_event',
    event: {
      type: 'collaboration_board_updated',
      board: cloneBoard(board),
    },
  })
}

function resolveBoardFilePath(sessionId: string): string | null {
  if (!SAFE_SESSION_ID_RE.test(sessionId)) return null
  return getAgentSessionCollaborationBoardPath(sessionId)
}

function parseNumericIdSuffix(id: string | undefined, prefix: string): number {
  if (!id || !id.startsWith(prefix)) return 0
  const parsed = Number.parseInt(id.slice(prefix.length), 10)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0
}

function loadBoardFromDisk(sessionId: string): CollaborationBoardState | undefined {
  const filePath = resolveBoardFilePath(sessionId)
  if (!filePath) return undefined
  if (!existsSync(filePath) && !existsSync(`${filePath}.bak`)) return undefined

  const persisted = readJsonFileSafe<PersistedCollaborationBoard>(filePath)
  if (!persisted || !Array.isArray(persisted.tasks)) return undefined

  const tasks = persisted.tasks.map((task) => ({ ...task }))
  const rawMessages = Array.isArray(persisted.messages) ? persisted.messages : []
  const messages = rawMessages
    .slice(-MAX_BOARD_MESSAGES)
    .map((msg) => ({
      ...msg,
      ...(Array.isArray(msg.mentions) ? { mentions: [...msg.mentions] } : {}),
    }))

  const board: CollaborationBoardState = {
    sessionId,
    updatedAt: typeof persisted.updatedAt === 'number' && Number.isFinite(persisted.updatedAt)
      ? persisted.updatedAt
      : Date.now(),
    tasks,
    messages,
  }

  let maxTaskCounter = typeof persisted.taskCounter === 'number' && Number.isSafeInteger(persisted.taskCounter) && persisted.taskCounter > 0
    ? persisted.taskCounter
    : 0
  for (const task of tasks) {
    maxTaskCounter = Math.max(maxTaskCounter, parseNumericIdSuffix(task.id, 'T-'))
  }

  let maxMessageCounter = typeof persisted.messageCounter === 'number' && Number.isSafeInteger(persisted.messageCounter) && persisted.messageCounter > 0
    ? persisted.messageCounter
    : 0
  for (const msg of messages) {
    maxMessageCounter = Math.max(maxMessageCounter, parseNumericIdSuffix(msg.id, 'M-'))
  }

  boards.set(sessionId, board)
  if (maxTaskCounter > 0) taskCounters.set(sessionId, maxTaskCounter)
  if (maxMessageCounter > 0) messageCounters.set(sessionId, maxMessageCounter)
  return board
}

const BOARD_PERSIST_DEBOUNCE_MS = 150
const BOARD_PERSIST_MAX_WAIT_MS = 500
const BOARD_PERSIST_RETRY_BASE_MS = 1_000
const BOARD_PERSIST_RETRY_MAX_MS = 5_000

interface BoardPersistState {
  dirty: boolean
  timer?: ReturnType<typeof setTimeout>
  retryTimer?: ReturnType<typeof setTimeout>
  firstDirtyAt?: number
  attempts: number
  generation: number
}

const boardPersistStates = new Map<string, BoardPersistState>()

function getBoardPersistState(sessionId: string): BoardPersistState {
  let state = boardPersistStates.get(sessionId)
  if (!state) {
    state = { dirty: false, attempts: 0, generation: 0 }
    boardPersistStates.set(sessionId, state)
  }
  return state
}

function clearBoardPersistTimers(state: BoardPersistState): void {
  if (state.timer) {
    clearTimeout(state.timer)
    state.timer = undefined
  }
  if (state.retryTimer) {
    clearTimeout(state.retryTimer)
    state.retryTimer = undefined
  }
}

function buildPersistedBoardPayload(board: CollaborationBoardState): PersistedCollaborationBoard {
  return {
    version: PERSISTED_BOARD_VERSION,
    sessionId: board.sessionId,
    updatedAt: board.updatedAt,
    taskCounter: taskCounters.get(board.sessionId) ?? board.tasks.length,
    messageCounter: messageCounters.get(board.sessionId) ?? (board.messages?.length ?? 0),
    tasks: board.tasks.map((task) => ({ ...task })),
    messages: (board.messages ?? []).map((msg) => ({
      ...msg,
      ...(msg.mentions ? { mentions: [...msg.mentions] } : {}),
    })),
  }
}

function writeBoardPayloadNow(board: CollaborationBoardState): boolean {
  const filePath = resolveBoardFilePath(board.sessionId)
  // 非法 sessionId 无落盘路径，视为无需重试。
  if (!filePath) return true
  try {
    writeJsonFileAtomic(filePath, buildPersistedBoardPayload(board))
    return true
  } catch (error) {
    console.warn(`[协同看板] 持久化看板失败 (${board.sessionId}):`, error)
    return false
  }
}

function scheduleBoardPersistRetry(sessionId: string, state: BoardPersistState): void {
  if (state.retryTimer) clearTimeout(state.retryTimer)
  const exponent = Math.min(Math.max(state.attempts - 1, 0), 3)
  const delay = Math.min(BOARD_PERSIST_RETRY_MAX_MS, BOARD_PERSIST_RETRY_BASE_MS * 2 ** exponent)
  const generation = state.generation
  state.retryTimer = setTimeout(() => {
    state.retryTimer = undefined
    if (state.generation !== generation || !state.dirty) return
    const latest = boards.get(sessionId)
    if (!latest) return
    persistBoardImmediately(latest)
  }, delay)
}

function persistBoardImmediately(board: CollaborationBoardState): void {
  const sessionId = board.sessionId
  const state = getBoardPersistState(sessionId)
  clearBoardPersistTimers(state)
  state.dirty = true
  state.firstDirtyAt = undefined
  const ok = writeBoardPayloadNow(board)
  if (ok) {
    state.dirty = false
    state.attempts = 0
    return
  }
  state.attempts += 1
  scheduleBoardPersistRetry(sessionId, state)
}

function persistBoardDebounced(board: CollaborationBoardState): void {
  const sessionId = board.sessionId
  const state = getBoardPersistState(sessionId)
  const now = Date.now()
  if (state.firstDirtyAt === undefined) state.firstDirtyAt = now
  state.dirty = true
  if (state.retryTimer) {
    clearTimeout(state.retryTimer)
    state.retryTimer = undefined
  }
  if (state.timer) clearTimeout(state.timer)
  const elapsed = now - state.firstDirtyAt
  const delay = Math.max(0, Math.min(BOARD_PERSIST_DEBOUNCE_MS, BOARD_PERSIST_MAX_WAIT_MS - elapsed))
  const generation = state.generation
  state.timer = setTimeout(() => {
    state.timer = undefined
    if (state.generation !== generation || !state.dirty) return
    const latest = boards.get(sessionId)
    if (!latest) return
    persistBoardImmediately(latest)
  }, delay)
}

function persistBoard(board: CollaborationBoardState, options: { immediate?: boolean } = {}): void {
  if (options.immediate) {
    persistBoardImmediately(board)
    return
  }
  persistBoardDebounced(board)
}

/**
 * 同步刷出待写的看板变更（进程退出屏障 / 强制 flush）。
 * 传入 sessionId 时仅刷出指定会话，否则刷出全部。
 */
export function flushCollaborationBoardPersistenceSync(sessionId?: string): void {
  const sessionIds = sessionId ? [sessionId] : [...boardPersistStates.keys()]
  for (const id of sessionIds) {
    const state = boardPersistStates.get(id)
    if (!state) continue
    clearBoardPersistTimers(state)
    if (!state.dirty) continue
    const board = boards.get(id)
    if (!board) {
      state.dirty = false
      state.firstDirtyAt = undefined
      continue
    }
    const ok = writeBoardPayloadNow(board)
    state.dirty = false
    state.attempts = ok ? 0 : state.attempts + 1
    state.firstDirtyAt = undefined
  }
}

function removePersistedBoard(sessionId: string): void {
  const filePath = resolveBoardFilePath(sessionId)
  if (!filePath) return
  for (const candidate of [filePath, `${filePath}.bak`]) {
    if (!existsSync(candidate)) continue
    try {
      unlinkSync(candidate)
    } catch (error) {
      console.warn(`[协同看板] 清理持久化看板文件失败 (${candidate}):`, error)
    }
  }
}

function getExistingBoard(sessionId: string): CollaborationBoardState | undefined {
  return boards.get(sessionId) ?? loadBoardFromDisk(sessionId)
}

function getOrCreateBoard(sessionId: string): CollaborationBoardState {
  const existing = getExistingBoard(sessionId)
  if (existing) return existing
  const created: CollaborationBoardState = {
    sessionId,
    updatedAt: Date.now(),
    tasks: [],
    messages: [],
  }
  boards.set(sessionId, created)
  return created
}

function nextTaskId(sessionId: string): string {
  const current = (taskCounters.get(sessionId) ?? 0) + 1
  taskCounters.set(sessionId, current)
  return `T-${current}`
}

function nextMessageId(sessionId: string): string {
  const current = (messageCounters.get(sessionId) ?? 0) + 1
  messageCounters.set(sessionId, current)
  return `M-${current}`
}

function appendBoardMessage(
  board: CollaborationBoardState,
  input: {
    author: string
    kind?: CollaborationBoardMessageKind
    content: string
    mentions?: string[]
    taskId?: string
    createdAt?: number
  },
): CollaborationBoardMessage {
  const normalizedKind = input.kind && VALID_MESSAGE_KINDS.has(input.kind) ? input.kind : undefined
  const normalizedMentions = input.mentions && input.mentions.length > 0
    ? [...new Set(input.mentions.map((m) => clampBoardText(m.trim(), BOARD_ASSIGNEE_MAX_CHARS)).filter(Boolean))].slice(0, 50)
    : undefined
  const message: CollaborationBoardMessage = {
    id: nextMessageId(board.sessionId),
    author: clampBoardText(input.author.trim() || 'coordinator', BOARD_ASSIGNEE_MAX_CHARS),
    ...(normalizedKind ? { kind: normalizedKind } : {}),
    content: clampBoardText(input.content.trim(), BOARD_MESSAGE_MAX_CHARS),
    ...(normalizedMentions && normalizedMentions.length > 0 ? { mentions: normalizedMentions } : {}),
    ...(input.taskId?.trim() ? { taskId: clampBoardText(input.taskId.trim(), BOARD_DELEGATION_ID_MAX_CHARS) } : {}),
    createdAt: input.createdAt ?? Date.now(),
  }
  if (!board.messages) board.messages = []
  board.messages.push(message)
  if (board.messages.length > MAX_BOARD_MESSAGES) {
    board.messages.splice(0, board.messages.length - MAX_BOARD_MESSAGES)
  }
  return message
}

/** 获取指定会话的共享实时看板快照；尚无任务时返回空看板。 */
export function getCollaborationBoard(sessionId: string): CollaborationBoardState {
  const existing = getExistingBoard(sessionId)
  if (!existing) {
    return {
      sessionId,
      updatedAt: 0,
      tasks: [],
      messages: [],
    }
  }
  return cloneBoard(existing)
}

export interface CreateCollaborationBoardTaskInput {
  title: string
  description?: string
  ownedScope?: string
  assignee: string
  status?: CollaborationBoardTaskStatus
  delegationId?: string
  notes?: string
}

/** 批量在共享实时看板上创建任务，并返回最新看板快照与新增任务列表。 */
export function createCollaborationBoardTasks(
  sessionId: string,
  items: CreateCollaborationBoardTaskInput[],
  actor = 'coordinator',
): { board: CollaborationBoardState; created: CollaborationBoardTask[] } {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('至少需要创建一个看板任务')
  }
  const board = getOrCreateBoard(sessionId)
  const now = Date.now()
  const created: CollaborationBoardTask[] = []

  for (const item of items) {
    const rawTitle = item.title?.trim()
    if (!rawTitle) {
      throw new Error('看板任务标题不能为空')
    }
    const title = clampBoardText(rawTitle, BOARD_TITLE_MAX_CHARS)
    const assignee = clampBoardText(item.assignee?.trim() || 'worker', BOARD_ASSIGNEE_MAX_CHARS)
    const status: CollaborationBoardTaskStatus =
      item.status && VALID_BOARD_STATUSES.has(item.status) ? item.status : 'todo'
    const task: CollaborationBoardTask = {
      id: nextTaskId(sessionId),
      title,
      ...(item.description?.trim() ? { description: clampBoardText(item.description.trim(), BOARD_DESCRIPTION_MAX_CHARS) } : {}),
      ...(item.ownedScope?.trim() ? { ownedScope: clampBoardText(item.ownedScope.trim(), BOARD_OWNED_SCOPE_MAX_CHARS) } : {}),
      status,
      assignee,
      ...(item.delegationId?.trim() ? { delegationId: clampBoardText(item.delegationId.trim(), BOARD_DELEGATION_ID_MAX_CHARS) } : {}),
      ...(item.notes?.trim() ? { notes: clampBoardText(item.notes.trim(), BOARD_NOTES_MAX_CHARS) } : {}),
      updatedAt: now,
      updatedBy: actor,
    }
    board.tasks.push(task)
    created.push({ ...task })
  }

  const summary = created
    .map((task) => `${task.id} → @${task.assignee.replace(/^@+/, '')}（${task.title}${task.ownedScope ? ` · ${task.ownedScope}` : ''}）`)
    .join('；')
  const mentions = [...new Set(created.map((task) => task.assignee.replace(/^@+/, '')))]
  appendBoardMessage(board, {
    author: actor,
    mentions,
    content: `发布任务简报（${created.length} 项）：${summary}`,
    createdAt: now,
  })

  board.updatedAt = now
  persistBoard(board, { immediate: true })
  emitBoardUpdated(board)
  return { board: cloneBoard(board), created }
}

export interface UpdateCollaborationBoardTaskPatch {
  status?: CollaborationBoardTaskStatus
  assignee?: string
  ownedScope?: string
  notes?: string
  delegationId?: string
  title?: string
  description?: string
}

const STATUS_CHANGE_LABELS: Record<CollaborationBoardTaskStatus, string> = {
  todo: '待办',
  in_progress: '进行中',
  in_review: '待验证',
  done: '已完成',
  blocked: '阻塞',
}

/** 更新共享实时看板中的单个任务，并返回最新看板快照与更新后的任务。 */
export function updateCollaborationBoardTask(
  sessionId: string,
  taskId: string,
  patch: UpdateCollaborationBoardTaskPatch,
  actor = 'coordinator',
): { board: CollaborationBoardState; task: CollaborationBoardTask } {
  const board = getExistingBoard(sessionId)
  if (!board) {
    throw new Error(`当前会话尚未初始化协同看板（未找到任务 ${taskId}）`)
  }
  const normalizedId = taskId.trim()
  const target = board.tasks.find((item) => item.id === normalizedId)
  if (!target) {
    throw new Error(`未找到看板任务: ${normalizedId}`)
  }
  if (patch.status !== undefined && !VALID_BOARD_STATUSES.has(patch.status)) {
    throw new Error(`无效的看板任务状态: ${String(patch.status)}`)
  }

  const prevStatus = target.status
  const now = Date.now()
  if (patch.status !== undefined) target.status = patch.status
  if (patch.assignee !== undefined && patch.assignee.trim()) {
    target.assignee = clampBoardText(patch.assignee.trim(), BOARD_ASSIGNEE_MAX_CHARS)
  }
  if (patch.ownedScope !== undefined) {
    target.ownedScope = clampBoardText(patch.ownedScope.trim(), BOARD_OWNED_SCOPE_MAX_CHARS) || undefined
  }
  if (patch.title !== undefined && patch.title.trim()) {
    target.title = clampBoardText(patch.title.trim(), BOARD_TITLE_MAX_CHARS)
  }
  if (patch.description !== undefined) {
    target.description = clampBoardText(patch.description.trim(), BOARD_DESCRIPTION_MAX_CHARS) || undefined
  }
  if (patch.delegationId !== undefined) {
    target.delegationId = clampBoardText(patch.delegationId.trim(), BOARD_DELEGATION_ID_MAX_CHARS) || undefined
  }
  if (patch.notes !== undefined) {
    target.notes = clampBoardText(patch.notes.trim(), BOARD_NOTES_MAX_CHARS) || undefined
  }
  target.updatedAt = now
  target.updatedBy = actor

  if (
    patch.status !== undefined
    && patch.status !== prevStatus
    && (patch.status === 'in_review' || patch.status === 'done' || patch.status === 'blocked')
  ) {
    const noteSuffix = target.notes ? `：${target.notes}` : ''
    const statusMsg = appendBoardMessage(board, {
      author: actor,
      kind: 'status',
      taskId: target.id,
      mentions: patch.status === 'in_review'
        ? ['verifier']
        : patch.status === 'blocked'
          ? [target.assignee.replace(/^@+/, ''), 'coordinator']
          : ['coordinator'],
      content: `将 ${target.id}（${target.title}）标记为「${STATUS_CHANGE_LABELS[patch.status]}」${noteSuffix}`,
      createdAt: now,
    })

    // 任务进入 in_review（可流式派 verifier 验收）、blocked（需协调器立刻纠偏/修复），
    // 或由非协调器成员（如 verifier）标记为 done 时，立即唤醒协调器
    const normalizedActor = actor.replace(/^@+/, '').toLowerCase()
    const shouldWakeCoordinator = patch.status === 'in_review'
      || patch.status === 'blocked'
      || (patch.status === 'done' && normalizedActor !== 'coordinator')
    if (shouldWakeCoordinator) {
      emitBoardWakeEvent({
        sessionId,
        type: 'task_status',
        author: actor,
        summary: statusMsg.content,
        taskId: target.id,
        taskStatus: patch.status,
        message: { ...statusMsg },
        timestamp: now,
      })
    }
  }

  board.updatedAt = now
  // 任务状态迁移/委派绑定属于关键状态，立即写盘；备注/标题等高频更新走防抖合批。
  persistBoard(board, { immediate: patch.status !== undefined || patch.delegationId !== undefined })
  emitBoardUpdated(board)
  return { board: cloneBoard(board), task: { ...target } }
}

/** 在共享实时协同看板上发布一条公共动态消息（支持 kind 分类与 @name / @all 提及）。 */
export function postCollaborationBoardMessage(
  sessionId: string,
  input: {
    author: string
    kind?: CollaborationBoardMessageKind
    content: string
    mentions?: string[]
    taskId?: string
  },
): { board: CollaborationBoardState; message: CollaborationBoardMessage } {
  const content = input.content?.trim()
  if (!content) {
    throw new Error('看板动态内容不能为空')
  }
  const board = getOrCreateBoard(sessionId)
  const now = Date.now()
  const normalizedMentions = (input.mentions ?? [])
    .map((m) => m.trim().replace(/^@+/, ''))
    .filter(Boolean)
  const uniqueMentions = normalizedMentions.length > 0 ? [...new Set(normalizedMentions)] : undefined
  const message = appendBoardMessage(board, {
    author: input.author,
    kind: input.kind,
    content,
    mentions: uniqueMentions,
    taskId: input.taskId,
    createdAt: now,
  })
  board.updatedAt = now
  persistBoard(board)
  emitBoardUpdated(board)

  // 非协调器成员发布重要发现/决策请求，或显式 @coordinator / @all 时，立即唤醒等待中的协调器
  const normalizedAuthor = message.author.replace(/^@+/, '').toLowerCase()
  const mentionsCoordinatorOrAll = (uniqueMentions ?? []).some((m) => {
    const lower = m.toLowerCase()
    return lower === 'coordinator' || lower === 'all'
  })
  const isUrgentKind = message.kind === 'finding' || message.kind === 'decision_needed'
  if (normalizedAuthor !== 'coordinator' && (isUrgentKind || mentionsCoordinatorOrAll)) {
    emitBoardWakeEvent({
      sessionId,
      type: 'message',
      author: message.author,
      summary: `@${message.author} 发布动态：${message.content}`,
      taskId: message.taskId,
      message: { ...message },
      timestamp: now,
    })
  }

  return { board: cloneBoard(board), message: { ...message } }
}

/** 丢弃内存态并作废所有待写定时器（不碰磁盘文件）。 */
function resetCollaborationBoardMemory(sessionId: string): void {
  const state = boardPersistStates.get(sessionId)
  if (state) {
    clearBoardPersistTimers(state)
    state.generation += 1
    state.dirty = false
    state.attempts = 0
    state.firstDirtyAt = undefined
    boardPersistStates.delete(sessionId)
  }
  boards.delete(sessionId)
  taskCounters.delete(sessionId)
  messageCounters.delete(sessionId)
  wakeListeners.delete(sessionId)
  pendingWakeEvents.delete(sessionId)
}

/** 仅清理内存缓存（先刷出待写变更再清空，供模拟优雅重启/测试使用；不删磁盘持久化文件）。 */
export function evictCollaborationBoardCache(sessionId: string): void {
  flushCollaborationBoardPersistenceSync(sessionId)
  resetCollaborationBoardMemory(sessionId)
}

/** 清理会话看板（包含内存与磁盘持久化文件；会话删除或测试重置时调用）。 */
export function clearCollaborationBoard(sessionId: string): void {
  resetCollaborationBoardMemory(sessionId)
  removePersistedBoard(sessionId)
}
