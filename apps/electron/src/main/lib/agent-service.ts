/**
 * Agent 服务层（IPC 薄层）
 *
 * 职责：
 * - 创建 AgentOrchestrator / EventBus / Adapter 实例
 * - 注册 EventBus IPC 转发中间件（webContents.send）
 * - 导出 IPC handler 调用的薄包装函数
 * - 文件操作（saveFilesToAgentSession）
 *
 * 所有业务逻辑已委托给 AgentOrchestrator。
 */

import { randomUUID } from 'node:crypto'
import { dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { mkdir as mkdirAsync, writeFile as writeFileAsync } from 'node:fs/promises'
import { BrowserWindow } from 'electron'
import type { WebContents } from 'electron'
import type { KernelToolDefinition } from '@proma/agent-kernel'
import { AGENT_IPC_CHANNELS, MAX_ATTACHMENT_SIZE } from '@proma/shared'
import type {
  AgentSendInput,
  AgentSaveFilesInput,
  AgentSaveWorkspaceFilesInput,
  AgentSavedFile,
  AgentStreamEvent,
  AgentQueueMessageInput,
  AgentDeferredQueueMessageInput,
  AgentSubmitOrEnqueueInput,
  AgentSubmitOrEnqueueResult,
  AgentQueuedMessageControlInput,
  AgentMoveQueuedMessageInput,
  AgentExternalRunSource,
  AgentActiveSessionSnapshot,
  AgentQueuedMessageSnapshot,
  AgentMessage,
} from '@proma/shared'
import { PiUtilityAdapter } from './adapters/pi-utility-adapter'
import { PromaKernelAdapter } from './adapters/proma-kernel-adapter'
import { AgentEventBus } from './agent-event-bus'
import { AgentOrchestrator } from './agent-orchestrator'
import { getAgentSessionWorkspacePath } from './config-paths'
import { getAgentWorkspaceBySlug, getProjectFilesPath } from './agent-workspace-manager'
import { getLocalProjectRootStatus } from './project-root-health'
import { getAgentSessionMeta, markAgentSessionDeleting, updateAgentSessionMeta } from './agent-session-manager'
import { resolveLiveCompactEnabled } from './live-compact-settings'
import { getSettings } from './settings-service'
import {
  notifySessionRunEndedObservers,
  setAgentSteerer,
  setAgentStopper,
  setCoordinatorWaker,
  setHeadlessAgentRunner,
  setSessionActivityChecker,
  type SessionRunEndedOptions,
} from './agent-headless-runner-registry'
import { setActiveSessionIdProvider, setBusySessionIdProvider } from './agent-active-session-registry'
import { getHeadlessAgentRunTarget } from './agent-headless-run-target'
import { sendAgentStreamComplete } from './agent-completion-payload'
import { AgentStreamForwarder } from './agent-stream-forwarder'
import { AgentStreamRouteRegistry } from './agent-stream-route-registry'
import { AgentQueueCoordinator } from './agent-queue-coordinator'
import { observeAgentStreamPayload } from './change-request-service'
import { isStaleActiveQueueError } from './agent-queue-routing'
import { shouldStopBeforeAgentRun } from './agent-stop-policy'

// ===== 实例创建 =====

const eventBus = new AgentEventBus()
const useUtilityAgentRuntime = process.env.PROMA_AGENT_RUNTIME !== 'in-process'
  && process.env.PROMA_AGENT_RUNTIME !== 'off'
// 默认唯一内核：Utility 进程经 PiUtilityAdapter 协议转发，进程内路径直接使用 PromaKernelAdapter。
const adapter = useUtilityAgentRuntime ? new PiUtilityAdapter() : new PromaKernelAdapter()
const orchestrator = new AgentOrchestrator(adapter, eventBus)
orchestrator.setLiveCompactStateListener((sessionId, liveCompactState) => {
  const target = streamRoutes.get(sessionId)?.target ?? getMainRendererWebContents()
  if (target && !target.isDestroyed()) {
    target.send(AGENT_IPC_CHANNELS.LIVE_COMPACT_STATE_UPDATED, { sessionId, liveCompactState })
  }
})

/** 导出 EventBus 供飞书 Bridge 等外部服务订阅事件 */
export { eventBus as agentEventBus }

// 注册协作子会话 EventBus 阻塞事件监听与协调器生命周期通知
let onCoordinatorRunStarted: ((sessionId: string) => void) | null = null
let onCoordinatorRunEnded: ((sessionId: string, opts?: { stoppedByUser?: boolean }) => void) | null = null
let yieldDelegationWaitersForUser: ((sessionId: string) => boolean) | null = null
let onStewardOriginRunStarted: ((sessionId: string) => void) | null = null
let onStewardOriginRunEnded: ((sessionId: string, opts?: { stoppedByUser?: boolean }) => void) | null = null
import('./agent-collaboration-tools').then(({
  registerCollaborationEventBus,
  notifyCoordinatorRunStarted,
  notifyCoordinatorRunEnded,
  yieldActiveDelegationWaiters,
}) => {
  registerCollaborationEventBus(eventBus)
  onCoordinatorRunStarted = notifyCoordinatorRunStarted
  onCoordinatorRunEnded = notifyCoordinatorRunEnded
  yieldDelegationWaitersForUser = yieldActiveDelegationWaiters
}).catch(() => { /* collaboration 模块可能未加载 */ })
import('./steward-relay-service').then(({
  registerStewardRelayEventBus,
  notifyStewardOriginRunStarted,
  notifyStewardOriginRunEnded,
}) => {
  registerStewardRelayEventBus(eventBus)
  onStewardOriginRunStarted = notifyStewardOriginRunStarted
  onStewardOriginRunEnded = notifyStewardOriginRunEnded
}).catch(() => { /* 智能会话中继模块可能未加载 */ })

/** 分发给协作模块与已注册的会话轮次结束观察者（如管家中继的多轮收敛）。 */
function notifySessionRunEnded(
  sessionId: string,
  messages?: AgentMessage[],
  opts?: SessionRunEndedOptions,
): void {
  onCoordinatorRunEnded?.(sessionId, { stoppedByUser: opts?.stoppedByUser === true })
  onStewardOriginRunEnded?.(sessionId, { stoppedByUser: opts?.stoppedByUser === true })
  notifySessionRunEndedObservers(sessionId, messages, opts)
}

/**
 * 会话 → renderer 的流事件投递路由。
 *
 * 每次 run 注册独立 owner；旧 run 只能清理自己仍拥有的 route，不能删除
 * 队列接力或 renderer 重载后被新 run 接管的投递目标。
 */
const streamRoutes = new AgentStreamRouteRegistry<WebContents>()
/** 每个 renderer 当前可见的 Agent 会话；仅该会话维持 20fps partial。 */
const visibleAgentSessionByWebContents = new WeakMap<WebContents, string | null>()
/** 每个 renderer 嵌入视图（右侧面板等）可见的 Agent 会话；维持 4fps partial。 */
const visibleEmbeddedAgentSessionsByWebContents = new WeakMap<WebContents, Set<string>>()
const streamForwarder = new AgentStreamForwarder()

/** 会话对指定 webContents 是否可见：前台会话或嵌入可见集合内。 */
function isAgentSessionVisibleTo(webContents: WebContents, sessionId: string): boolean {
  if (visibleAgentSessionByWebContents.get(webContents) === sessionId) return true
  return visibleEmbeddedAgentSessionsByWebContents.get(webContents)?.has(sessionId) === true
}

/** 会话对其当前投递目标是否可见；目标已销毁或无路由时视为不可见。 */
function isAgentSessionVisible(sessionId: string): boolean {
  const target = streamRoutes.get(sessionId)?.target
  return target ? isAgentSessionVisibleTo(target, sessionId) : false
}

/**
 * 已挂载 destroyed 回收钩子的 webContents 集合。
 *
 * 同一个主窗口 webContents 可能被多次注册（飞书 Bridge 每条消息触发一次 runAgentHeadless），
 * 用 WeakSet 去重避免 once listener 在同一 wc 上累积，触发 MaxListenersExceededWarning。
 */
const wcWithCleanupHook = new WeakSet<WebContents>()

/**
 * 注册新的 stream route，并在 webContents 销毁时保留 owner 以等待 renderer 重绑或 run 收束。
 */
function attachWebContentsCleanup(wc: WebContents): void {
  if (wcWithCleanupHook.has(wc)) return
  wcWithCleanupHook.add(wc)
  wc.once('destroyed', () => {
    // 保留 route owner 到活跃 run 收束，允许新 renderer 重绑；取消旧 wc 捕获的 partial。
    for (const sessionIdToClear of streamRoutes.markTargetDestroyed(wc)) {
      streamForwarder.clear(sessionIdToClear)
    }
    visibleAgentSessionByWebContents.delete(wc)
    visibleEmbeddedAgentSessionsByWebContents.delete(wc)
  })
}

function registerWebContents(sessionId: string, wc: WebContents) {
  const previousWebContents = streamRoutes.get(sessionId)?.target
  if (previousWebContents && previousWebContents !== wc) streamForwarder.clear(sessionId)
  const route = streamRoutes.bind(sessionId, wc)
  attachWebContentsCleanup(wc)
  return route
}

/**
 * 更新已有 run 的 renderer 目标，但绝不能取得新的 owner。
 *
 * 排队或中断消息不创建新 run；若它们调用 bind()，旧 run 的终态将因 owner
 * 不匹配而无法投递，renderer 会永久保留 running 状态。
 */
function rebindWebContents(sessionId: string, wc: WebContents) {
  const previousWebContents = streamRoutes.get(sessionId)?.target
  if (previousWebContents && previousWebContents !== wc) streamForwarder.clear(sessionId)
  const route = streamRoutes.rebind(sessionId, wc)
  attachWebContentsCleanup(wc)
  agentQueueCoordinator.onTargetAvailable(sessionId)
  return route
}

function getStreamRouteTargets(): Map<string, WebContents> {
  const targets = new Map<string, WebContents>()
  for (const snapshot of orchestrator.listActiveSessionSnapshots()) {
    const target = streamRoutes.get(snapshot.sessionId)?.target
    if (target) targets.set(snapshot.sessionId, target)
  }
  return targets
}

function rebindActiveAgentStreams(webContents: WebContents): AgentActiveSessionSnapshot[] {
  const snapshots = orchestrator.listActiveSessionSnapshots()
  for (const snapshot of snapshots) {
    // 路由已指向当前 renderer 时保持原样：clear 会丢弃 pending partial 并重置 lastSentAt，
    // 在下一次可见性同步时造成集中 burst。只有目标真正变化或已失效才清理并重绑。
    const currentTarget = streamRoutes.get(snapshot.sessionId)?.target
    if (currentTarget === webContents) continue
    streamForwarder.clear(snapshot.sessionId)
    streamRoutes.rebind(snapshot.sessionId, webContents)
  }
  attachWebContentsCleanup(webContents)
  return snapshots
}

function isMainRendererWindow(win: BrowserWindow): boolean {
  if (win.isDestroyed()) return false
  const url = win.webContents.getURL()
  if (!url) return false
  if (url.startsWith('data:')) return false
  return !url.includes('window=quick-task')
    && !url.includes('window=voice-dictation')
}

function getMainRendererWebContents(): WebContents | null {
  const win = BrowserWindow.getAllWindows().find(isMainRendererWindow)
  return win && !win.webContents.isDestroyed() ? win.webContents : null
}

const agentQueueCoordinator = new AgentQueueCoordinator({
  isActive: (sessionId) => orchestrator.isActive(sessionId),
  getWebContents: (sessionId) => streamRoutes.get(sessionId)?.target ?? getMainRendererWebContents(),
  startRun: (input, webContents) => runAgent(input, webContents),
  sendStarted: (webContents, status) => {
    if (!webContents.isDestroyed()) webContents.send(AGENT_IPC_CHANNELS.QUEUED_MESSAGE_STATUS, status)
  },
  reserveRunGeneration: (sessionId) => orchestrator.reserveRunGeneration(sessionId),
})

/**
 * Renderer run 在创建飞书镜像卡片时尚未进入 orchestrator.activeSessions。
 * 在此期间保留启动槽位，避免会话迁移改变已接受请求的项目归属。
 */
const startingAgentSessions = new Set<string>()

export function reserveAgentSessionStart(sessionId: string): () => void {
  if (startingAgentSessions.has(sessionId) || orchestrator.isActive(sessionId)) {
    throw new Error('会话正在启动或运行中，请等待当前请求结束后再发送。')
  }
  startingAgentSessions.add(sessionId)
  return () => startingAgentSessions.delete(sessionId)
}

export function isAgentSessionBusy(sessionId: string): boolean {
  return startingAgentSessions.has(sessionId)
    || orchestrator.isActive(sessionId)
    || agentQueueCoordinator.hasPending(sessionId)
}

function publishRunStopped(
  sessionId: string,
  stoppedByUser: boolean | undefined,
  startedAt: number | undefined,
  runGeneration: number | undefined,
): void {
  if (!stoppedByUser) return
  eventBus.emit(sessionId, {
    kind: 'proma_event',
    event: {
      type: 'run_stopped',
      ...(startedAt != null ? { startedAt } : {}),
      ...(runGeneration != null ? { runGeneration } : {}),
    },
  })
}

// ===== EventBus IPC 转发中间件 =====

/**
 * 完成事件只需要侧栏/导航使用的轻量 meta。Pi 的 entry bindings 仅用于主进程
 * session fork/rewind，传到 renderer 会在长会话完成时徒增 IPC 序列化成本。
 */
function getSessionMetaForRenderer(sessionId: string) {
  const session = getAgentSessionMeta(sessionId)
  if (!session) return undefined
  const { piEntryBindings: _piEntryBindings, ...meta } = session
  return meta
}

eventBus.use((sessionId, payload, next) => {
  const wc = streamRoutes.get(sessionId)?.target
  if (wc && !wc.isDestroyed()) {
    const foreground = visibleAgentSessionByWebContents.get(wc) === sessionId
    // 嵌入视图可见的后台会话按 4fps 发送；完全不可见的会话 partial 只缓冲合并，不发 IPC。
    const visible = foreground
      || visibleEmbeddedAgentSessionsByWebContents.get(wc)?.has(sessionId) === true
    try {
      streamForwarder.forward(
        { sessionId, payload } as AgentStreamEvent,
        (event) => wc.send(AGENT_IPC_CHANNELS.STREAM_EVENT, event),
        foreground,
        visible,
      )
    } catch (err) {
      console.error(`[EventBus] wc.send 失败: sessionId=${sessionId}, payload.kind=${(payload as Record<string, unknown>)?.kind}`, err)
    }
  }
  if (payload.kind === 'sdk_message' && payload.message.type === 'system' && payload.message.subtype === 'task_notification') {
    agentQueueCoordinator.onBackgroundTaskComplete(sessionId)
  }
  // 识别 Agent 创建/推送 PR，并把正文引用的 PR 链接自动关联到会话。
  observeAgentStreamPayload(sessionId, payload as unknown as { kind: string; message?: unknown; event?: unknown })
  next()
})

/** renderer 切换标签时更新流式优先级；切入会话立即 flush 等待中的后台快照。 */
export function setVisibleAgentSession(webContents: WebContents, sessionId: string | null): void {
  // 同一 webContents 对相同会话重复上报（布局副作用、重复订阅等）直接 no-op，
  // 避免无意义的流路由重绑与重复 promote。
  if (
    visibleAgentSessionByWebContents.has(webContents)
    && visibleAgentSessionByWebContents.get(webContents) === sessionId
  ) {
    return
  }
  rebindActiveAgentStreams(webContents)
  const previousSessionId = visibleAgentSessionByWebContents.get(webContents)
  visibleAgentSessionByWebContents.set(webContents, sessionId)
  if (previousSessionId && previousSessionId !== sessionId) {
    // 切出后仍可见（嵌入视图/其它窗口）则按后台频率重排；否则挂起为不可见缓冲。
    if (isAgentSessionVisible(previousSessionId)) {
      streamForwarder.reprioritize(previousSessionId, false)
    } else {
      streamForwarder.suspend(previousSessionId)
    }
  }
  if (sessionId) streamForwarder.promote(sessionId)
}

/**
 * renderer 嵌入视图（右侧面板等）上报当前可见会话。
 *
 * 新增可见会话立即释放已合并的 pending 快照；移除且不再可见（非前台）的会话
 * 转为挂起，仅继续合并缓存后续 partial。
 */
export function setVisibleEmbeddedAgentSessions(webContents: WebContents, sessionIds: string[]): void {
  const next = new Set(sessionIds)
  const previous = visibleEmbeddedAgentSessionsByWebContents.get(webContents)
  if (next.size === 0) {
    visibleEmbeddedAgentSessionsByWebContents.delete(webContents)
  } else {
    visibleEmbeddedAgentSessionsByWebContents.set(webContents, next)
  }
  for (const sessionId of previous ?? []) {
    if (next.has(sessionId)) continue
    if (!isAgentSessionVisible(sessionId)) streamForwarder.suspend(sessionId)
  }
  for (const sessionId of next) {
    if (previous?.has(sessionId)) continue
    if (isAgentSessionVisible(sessionId)) streamForwarder.release(sessionId)
  }
}

// ===== IPC 薄包装函数 =====

/** 仅主进程内部使用的单次运行扩展，绝不经 IPC 序列化。 */
type AgentRunInput = AgentSendInput & { runGeneration?: number }

interface AgentRunExtensions {
  piCustomTools?: KernelToolDefinition[]
}

/**
 * 运行 Agent 并流式推送事件到渲染进程
 *
 * 注册 webContents 到 EventBus 映射，委托给 Orchestrator。
 */
export async function runAgent(
  input: AgentRunInput,
  webContents: WebContents,
): Promise<void> {
  const route = registerWebContents(input.sessionId, webContents)
  // deferred queue runs carry their queue id as an internal extension.
  const queueMessageId = (input as Partial<AgentDeferredQueueMessageInput>).queueMessageId
  // 开始新一轮执行时清除"完成未确认"与持久化草稿标记。
  // 草稿标记不能只留在 renderer 内存，否则重启后会重新出现在侧栏。
  try {
    updateAgentSessionMeta(input.sessionId, { completedButUnconfirmed: false, isDraft: false })
  } catch (err) { /* 新会话可能尚未写入索引 */ console.debug('[Agent 服务] 清除完成标记失败:', err) }
  // 自动任务会话"毕业"：用户手动发消息（非定时触发）即视为接管，标记后该会话回到普通项目列表，
  // 调度器也不再复用它注入新的定时运行。内部隐藏回合（如协同自动唤醒）不是用户接管，必须排除。
  const isInternalTurn = input.internalTurn !== undefined
  if (input.triggeredBy !== 'automation' && !isInternalTurn) {
    try {
      const meta = getAgentSessionMeta(input.sessionId)
      if (meta?.sourceAutomationId && !meta.automationGraduated) {
        updateAgentSessionMeta(input.sessionId, { automationGraduated: true })
        // 向渲染进程发送毕业事件，触发 toast 提示
        eventBus.emit(input.sessionId, {
          kind: 'proma_event',
          event: { type: 'automation_graduated' },
        })
      }
    } catch (err) { /* 新会话可能尚未写入索引 */ console.debug('[Agent 服务] 自动化毕业标记失败:', err) }
  }
  try {
    await orchestrator.sendMessage(input, {
      onError: (error, opts) => {
        const target = streamRoutes.getTargetIfOwner(input.sessionId, route.ownerId)
        if (target) {
          target.send(AGENT_IPC_CHANNELS.STREAM_ERROR, {
            sessionId: input.sessionId,
            error,
            ...(opts?.runGeneration != null ? { runGeneration: opts.runGeneration } : input.runGeneration != null ? { runGeneration: input.runGeneration } : {}),
          })
        }
      },
      onComplete: (messages, opts) => {
        publishRunStopped(input.sessionId, opts?.stoppedByUser, opts?.startedAt, opts?.runGeneration)
        eventBus.emit(input.sessionId, {
          kind: 'proma_event',
          event: {
            type: 'run_completed',
            source: 'desktop',
            stoppedByUser: opts?.stoppedByUser ?? false,
            ...(opts?.startedAt != null ? { startedAt: opts.startedAt } : {}),
            ...(opts?.runGeneration != null ? { runGeneration: opts.runGeneration } : {}),
          },
        })
        const target = streamRoutes.getTargetIfOwner(input.sessionId, route.ownerId)
        if (target) {
          sendAgentStreamComplete(target, input, {
            messages,
            stoppedByUser: opts?.stoppedByUser ?? false,
            startedAt: opts?.startedAt,
            runGeneration: opts?.runGeneration,
            resultSubtype: opts?.resultSubtype,
            resultErrors: opts?.resultErrors,
            backgroundTasksPending: opts?.backgroundTasksPending,
            // 只读取刚完成的轻量 meta，renderer 可据此增量更新列表，避免再取 5,000+ 条全量会话。
            session: getSessionMetaForRenderer(input.sessionId),
          })
        }
        agentQueueCoordinator.onRunComplete(
          input.sessionId,
          queueMessageId,
          opts?.backgroundTasksPending === true,
          opts?.stoppedByUser === true,
        )
        notifySessionRunEnded(input.sessionId, messages, {
          stoppedByUser: opts?.stoppedByUser === true,
          ...(opts?.resultSubtype !== undefined ? { resultSubtype: opts.resultSubtype } : {}),
          ...(opts?.resultErrors !== undefined ? { resultErrors: opts.resultErrors } : {}),
        })
      },
      onRunStarted: ({ startedAt, runGeneration }) => {
        onCoordinatorRunStarted?.(input.sessionId)
        onStewardOriginRunStarted?.(input.sessionId)
        eventBus.emit(input.sessionId, {
          kind: 'proma_event',
          event: { type: 'run_started', startedAt, runGeneration },
        })
      },
      onTitleUpdated: (title) => {
        eventBus.emit(input.sessionId, {
          kind: 'proma_event',
          event: { type: 'title_updated', title },
        })
        const target = streamRoutes.getTargetIfOwner(input.sessionId, route.ownerId)
        if (target) {
          target.send(AGENT_IPC_CHANNELS.TITLE_UPDATED, {
            sessionId: input.sessionId,
            title,
          })
        }
      },
    })
  } catch (err) {
    console.error('[Agent 服务] runAgent 未处理异常:', err)
    const errorMessage = err instanceof Error ? err.message : '未知错误'
    const target = streamRoutes.getTargetIfOwner(input.sessionId, route.ownerId)
    if (target) {
      target.send(AGENT_IPC_CHANNELS.STREAM_ERROR, {
        sessionId: input.sessionId,
        error: errorMessage,
        ...(input.runGeneration != null ? { runGeneration: input.runGeneration } : {}),
      })
      sendAgentStreamComplete(target, input, {
        messages: [],
        stoppedByUser: false,
        startedAt: input.startedAt,
        runGeneration: input.runGeneration,
      })
    }
    agentQueueCoordinator.onRunComplete(input.sessionId, queueMessageId, false, false)
    notifySessionRunEnded(input.sessionId)
  } finally {
    if (streamRoutes.removeIfOwner(input.sessionId, route.ownerId)) {
      streamForwarder.clear(input.sessionId)
    }
  }
}

/**
 * 无头运行完成信息。
 *
 * 只描述刚结束的这一次 run：调用方不得用上一次 run 的结论补齐缺失字段。
 */
export interface AgentHeadlessCompleteOptions {
  /** 本次 run 是否由用户主动停止，停止时结果应为 cancelled 而不是旧答案。 */
  stoppedByUser?: boolean
  /** 本次 run 的启动时间戳（毫秒）。 */
  startedAt?: number
  /** 本次 run 的代号，用于丢弃跨 run 的迟到回调。 */
  runGeneration?: number
  /** 编排层 result subtype；非 success 时调用方应落失败而不是伪装成功。 */
  resultSubtype?: string
  /** 编排层错误详情；空数组表示没有错误。 */
  resultErrors?: string[]
  /** 后台任务尚未结束；仅用于队列调度，不改变终态语义。 */
  backgroundTasksPending?: boolean
}

/**
 * 无渲染进程的 Agent 运行（供飞书 Bridge 等外部调用方使用）
 *
 * 如果桌面窗口存在，同时注册 webContents 以便事件同步到桌面端 UI。
 * 事件同时通过 EventBus listeners 分发给飞书 Bridge。
 */
export async function runAgentHeadless(
  input: AgentSendInput,
  callbacks: {
    onError: (error: string) => void
    onComplete: (messages?: AgentMessage[], opts?: AgentHeadlessCompleteOptions) => void
    onTitleUpdated: (title: string) => void
    source?: AgentExternalRunSource
    originSessionId?: string
  },
  extensions?: AgentRunExtensions,
): Promise<void> {
  // 委派子会话优先回到父会话所在 renderer，外部无界面运行才回退任意主窗口。
  const wc = getHeadlessAgentRunTarget(
    getStreamRouteTargets(),
    callbacks.originSessionId,
    getMainRendererWebContents,
  )
  // Headless runs originate from automation, delegation, or an external Bridge. Never
  // treat an omitted source as an interactive desktop-user run: custom tools may grant
  // local side effects that cannot be visibly supervised by an external sender.
  const inferredTriggeredBy = callbacks.source === 'delegation' ? 'delegation' : 'external'
  // Headless callers are public service clients too; discard any forged runtime identity.
  const { runGeneration: _ignoredRunGeneration, ...publicInput } = input as AgentSendInput & { runGeneration?: unknown }
  const runInput: AgentRunInput = {
    ...publicInput,
    ...(input.triggeredBy ? {} : { triggeredBy: inferredTriggeredBy }),
    ...(input.startedAt != null ? {} : { startedAt: Date.now() }),
  }
  const startedAt = runInput.startedAt!
  const route = wc ? registerWebContents(runInput.sessionId, wc) : undefined
  // Headless（委派 / 外部 Bridge）运行同样占用「启动中」槽位：
  // 从调用开始到 orchestrator 登记 activeSessions 之间存在异步启动窗口，
  // steering / stop 需要能识别这段时间，而不是误判为未运行。
  const ownsHeadlessStartSlot = !startingAgentSessions.has(runInput.sessionId)
  if (ownsHeadlessStartSlot) startingAgentSessions.add(runInput.sessionId)
  const releaseHeadlessStart = (): void => {
    if (ownsHeadlessStartSlot) startingAgentSessions.delete(runInput.sessionId)
  }

  try {
    await orchestrator.sendMessage(runInput, {
      onError: (error, opts) => {
        callbacks.onError(error)
        const target = route
          ? streamRoutes.getTargetIfOwner(runInput.sessionId, route.ownerId)
          : undefined
        if (target) {
          target.send(AGENT_IPC_CHANNELS.STREAM_ERROR, {
            sessionId: runInput.sessionId,
            error,
            ...(opts?.runGeneration != null ? { runGeneration: opts.runGeneration } : runInput.runGeneration != null ? { runGeneration: runInput.runGeneration } : {}),
          })
        }
      },
      onComplete: (messages, opts) => {
        callbacks.onComplete(messages, {
          ...(opts?.stoppedByUser != null ? { stoppedByUser: opts.stoppedByUser } : {}),
          ...(opts?.startedAt != null ? { startedAt: opts.startedAt } : {}),
          ...(opts?.runGeneration != null ? { runGeneration: opts.runGeneration } : {}),
          ...(opts?.resultSubtype != null ? { resultSubtype: opts.resultSubtype } : {}),
          ...(opts?.resultErrors != null ? { resultErrors: opts.resultErrors } : {}),
          ...(opts?.backgroundTasksPending != null ? { backgroundTasksPending: opts.backgroundTasksPending } : {}),
        })
        publishRunStopped(runInput.sessionId, opts?.stoppedByUser, opts?.startedAt, opts?.runGeneration)
        eventBus.emit(runInput.sessionId, {
          kind: 'proma_event',
          event: {
            type: 'run_completed',
            source: callbacks.source ?? 'bridge',
            stoppedByUser: opts?.stoppedByUser ?? false,
            ...(opts?.startedAt != null ? { startedAt: opts.startedAt } : {}),
            ...(opts?.runGeneration != null ? { runGeneration: opts.runGeneration } : {}),
          },
        })
        const target = route
          ? streamRoutes.getTargetIfOwner(runInput.sessionId, route.ownerId)
          : undefined
        if (target) {
          sendAgentStreamComplete(target, runInput, {
            messages,
            stoppedByUser: opts?.stoppedByUser ?? false,
            startedAt: opts?.startedAt,
            runGeneration: opts?.runGeneration,
            resultSubtype: opts?.resultSubtype,
            resultErrors: opts?.resultErrors,
            backgroundTasksPending: opts?.backgroundTasksPending,
            // 只读取刚完成的轻量 meta，renderer 可据此增量更新列表，避免再取 5,000+ 条全量会话。
            session: getSessionMetaForRenderer(runInput.sessionId),
          })
        }
        agentQueueCoordinator.onRunComplete(
          runInput.sessionId,
          undefined,
          opts?.backgroundTasksPending === true,
          opts?.stoppedByUser === true,
        )
        notifySessionRunEnded(runInput.sessionId, messages, {
          stoppedByUser: opts?.stoppedByUser === true,
          ...(opts?.resultSubtype !== undefined ? { resultSubtype: opts.resultSubtype } : {}),
          ...(opts?.resultErrors !== undefined ? { resultErrors: opts.resultErrors } : {}),
        })
      },
      onTitleUpdated: (title) => {
        callbacks.onTitleUpdated(title)
        eventBus.emit(runInput.sessionId, {
          kind: 'proma_event',
          event: { type: 'title_updated', title },
        })
        const target = route
          ? streamRoutes.getTargetIfOwner(runInput.sessionId, route.ownerId)
          : undefined
        if (target) {
          target.send(AGENT_IPC_CHANNELS.TITLE_UPDATED, {
            sessionId: runInput.sessionId,
            title,
          })
        }
      },
      onRunStarted: ({ startedAt: persistedStartedAt, runGeneration, userMessage, userMessageUuid }) => {
        // orchestrator 已把会话登记进 activeSessions，启动槽位可以释放。
        releaseHeadlessStart()
        onCoordinatorRunStarted?.(runInput.sessionId)
        onStewardOriginRunStarted?.(runInput.sessionId)
        // 与 STREAM_COMPLETE 使用同一脱敏投影：不要把 piEntryBindings 等主进程字段发给 renderer。
        const session = getSessionMetaForRenderer(runInput.sessionId)
        eventBus.emit(runInput.sessionId, {
          kind: 'proma_event',
          event: {
            type: 'external_run_started',
            source: callbacks.source ?? 'bridge',
            sessionId: runInput.sessionId,
            title: session?.title,
            workspaceId: session?.workspaceId ?? runInput.workspaceId,
            modelId: runInput.modelId,
            startedAt: persistedStartedAt,
            runGeneration,
            ...(session ? { session } : {}),
            ...(userMessage !== undefined ? { userMessage } : {}),
            ...(userMessageUuid ? { userMessageUuid } : {}),
          },
        })
      },
    }, extensions)
  } catch (err) {
    console.error('[Agent 服务] runAgentHeadless 未处理异常:', err)
    const errorMessage = err instanceof Error ? err.message : '未知错误'
    callbacks.onError(errorMessage)
    callbacks.onComplete(undefined, {
      startedAt,
      stoppedByUser: false,
      resultSubtype: 'runtime_error',
      resultErrors: [errorMessage],
    })
    eventBus.emit(runInput.sessionId, {
      kind: 'proma_event',
      event: { type: 'run_completed', source: callbacks.source ?? 'bridge', stoppedByUser: false, startedAt },
    })
    const target = route
      ? streamRoutes.getTargetIfOwner(runInput.sessionId, route.ownerId)
      : undefined
    if (target) {
      target.send(AGENT_IPC_CHANNELS.STREAM_ERROR, {
        sessionId: runInput.sessionId,
        error: errorMessage,
        ...(runInput.runGeneration != null ? { runGeneration: runInput.runGeneration } : {}),
      })
      sendAgentStreamComplete(target, runInput, {
        messages: [],
        stoppedByUser: false,
        startedAt,
        runGeneration: runInput.runGeneration,
      })
    }
    agentQueueCoordinator.onRunComplete(runInput.sessionId, undefined, false, false)
    notifySessionRunEnded(runInput.sessionId)
  } finally {
    releaseHeadlessStart()
    if (route && streamRoutes.removeIfOwner(runInput.sessionId, route.ownerId)) {
      streamForwarder.clear(runInput.sessionId)
    }
  }
}

/**
 * 中止指定会话的 Agent 执行
 */
export function stopAgent(sessionId: string): void {
  // SEND_MESSAGE reserves this slot before the async bridge setup reaches the
  // orchestrator. Remember a stop in that window so the later run is never
  // allowed to create an uncancellable adapter query.
  void orchestrator.stop(
    sessionId,
    shouldStopBeforeAgentRun(
      startingAgentSessions.has(sessionId),
      agentQueueCoordinator.isDispatching(sessionId),
    ),
  )
}

/** DELETE_SESSION 专用：先写入墓碑，再等待已有 utility abort 收束。 */
export async function stopAgentAndDrain(sessionId: string): Promise<void> {
  markAgentSessionDeleting(sessionId)
  await orchestrator.stopAndDrain(sessionId)
}

setHeadlessAgentRunner(runAgentHeadless)
setAgentStopper(stopAgent)
setAgentSteerer(async (sessionId, message, opts) => {
  // 子 Agent 刚启动的极短窗口内（startingAgentSessions 尚未进入 orchestrator.activeSessions），
  // 短暂轮询等待其进入活跃态后再注入 steering 指令，避免瞬态报错。
  const deadline = Date.now() + 3_000
  while (!orchestrator.isActive(sessionId) && startingAgentSessions.has(sessionId) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  await orchestrator.queueMessage(
    sessionId,
    message,
    message,
    'now',
    undefined,
    { interrupt: opts?.interrupt ?? true },
  )
})
setSessionActivityChecker((sessionId) => isAgentSessionBusy(sessionId))
setCoordinatorWaker(({ sessionId, message, internalTurn }) => {
  if (isAgentSessionBusy(sessionId)) return false
  const meta = getAgentSessionMeta(sessionId)
  if (!meta?.channelId) return false
  const disposition = agentQueueCoordinator.enqueue({
    sessionId,
    channelId: meta.channelId,
    modelId: meta.modelId,
    workspaceId: meta.workspaceId,
    userMessage: message,
    queueMessageId: `collab-wake-${randomUUID()}`,
    startedAt: Date.now(),
    // 内部隐藏回合：模型可见但不会作为用户消息持久化/展示，也不触发乐观气泡或标题生成。
    ...(internalTurn
      ? { internalTurn }
      : { internalTurn: { kind: 'collaboration_wake', label: '子 Agent 异步事件唤醒' } }),
  })
  return disposition === 'started' || disposition === 'queued'
})
setActiveSessionIdProvider(() => orchestrator.listActiveSessionSnapshots().map((snapshot) => snapshot.sessionId))
// 忙碌口径统一走本文件的 isAgentSessionBusy（启动中 / 运行中 / 排队中），
// 供管家等无法直接 import 本模块的主进程服务查询。
setBusySessionIdProvider(isAgentSessionBusy)

/**
 * 快照回退：回退到指定消息点，恢复文件 + 截断对话
 */
export async function rewindAgentSession(
  sessionId: string,
  assistantMessageUuid?: string,
): Promise<import('@proma/shared').RewindSessionResult> {
  return orchestrator.rewindSession(sessionId, assistantMessageUuid)
}

/**
 * 检查指定会话是否正在运行
 */
export function isAgentSessionActive(sessionId: string): boolean {
  return orchestrator.isActive(sessionId)
}

/** 是否存在任意运行中 Agent，供更新器等全局生命周期服务安全判断。 */
export function hasActiveAgentSessions(): boolean {
  return orchestrator.hasActiveSessions()
}

export function listActiveAgentSessionSnapshots(): AgentActiveSessionSnapshot[] {
  return orchestrator.listActiveSessionSnapshots()
}

export function listQueuedAgentMessages(sessionId: string): AgentQueuedMessageSnapshot[] {
  return agentQueueCoordinator.snapshot(sessionId)
}

/** 中止所有活跃的 Agent 会话（应用退出时调用） */
export function stopAllAgents(): void {
  orchestrator.stopAll()
}


/**
 * 会话级 Live Compact 开关（会话工具栏按钮）。
 *
 * 先落会话 meta（下一轮 query 起点一定读到新值），再把**生效态**推给运行中的会话：
 * - 全局主闸关闭时 effective 永远为 false，推送也只是把已关闭的状态再确认一次；
 * - 全局开启时会话 true → effective true，false → effective false。
 * 之所以推 effective 而不是原始 meta 值：utility 侧的闭包只认布尔开关，
 * 全局主闸语义必须留在主进程单源（live-compact-settings）。
 */
export async function updateAgentSessionLiveCompactControl(
  input: import('@proma/shared').UpdateSessionLiveCompactControlInput,
): Promise<import('@proma/shared').AgentSessionMeta> {
  if (!getAgentSessionMeta(input.sessionId)) {
    throw new Error(`Agent 会话不存在: ${input.sessionId}`)
  }
  const updates: Partial<Pick<import('@proma/shared').AgentSessionMeta, 'liveCompact' | 'liveCompactFrozen' | 'liveCompactPreset'>> = {}
  if (typeof input.enabled === 'boolean') updates.liveCompact = input.enabled
  if (typeof input.frozen === 'boolean') updates.liveCompactFrozen = input.frozen
  if (input.preset === null) updates.liveCompactPreset = undefined
  else if (input.preset === 'latest' || input.preset === 'paper-v1' || input.preset === 'experimental') {
    updates.liveCompactPreset = input.preset
  }
  const updated = updateAgentSessionMeta(input.sessionId, updates)
  await orchestrator.updateSessionLiveCompact(input.sessionId, resolveLiveCompactEnabled(updated, getSettings()))
  return updated
}

export async function setAgentSessionLiveCompactEnabled(
  sessionId: string,
  enabled: boolean,
): Promise<import('@proma/shared').AgentSessionMeta> {
  if (!getAgentSessionMeta(sessionId)) {
    throw new Error(`Agent 会话不存在: ${sessionId}`)
  }
  const updated = updateAgentSessionMeta(sessionId, { liveCompact: enabled })
  await orchestrator.updateSessionLiveCompact(sessionId, resolveLiveCompactEnabled(updated, getSettings()))
  return updated
}

/**
 * 全局主闸变化后重推所有运行中会话。
 *
 * 没有这条推送，“关闭全局开关立即停手”就只能等下一轮消息：
 * 运行中的会话会继续按旧值改写上下文，用户却以为已关掉。
 */
export async function resyncLiveCompactForActiveSessions(): Promise<void> {
  const snapshots = orchestrator.listActiveSessionSnapshots()
  if (snapshots.length === 0) return
  const settings = getSettings()
  await Promise.all(snapshots.map((snapshot) =>
    orchestrator.updateSessionLiveCompact(
      snapshot.sessionId,
      resolveLiveCompactEnabled(getAgentSessionMeta(snapshot.sessionId), settings),
    ),
  ))
}

// ===== 流式追加消息 =====

/**
 * 在 Agent 流式中追加发送消息
 *
 * 使用 'now' 优先级立即注入 SDK 并持久化。
 */
async function queueAgentMessage(
  input: AgentQueueMessageInput,
  _webContents: WebContents,
): Promise<string> {
  return orchestrator.queueMessage(
    input.sessionId,
    input.userMessage,
    input.rawUserMessage,
    undefined,
    input.uuid,
    { interrupt: input.interrupt },
    input.mentionedSkills,
    input.mentionedMcpServers,
    input.mentionedSessionIds,
    input.mentionedTodoIds,
    input.mentionedCalendarEventIds,
  )
}

/**
 * 单一消息提交入口：主进程依据实时运行状态决定注入当前 Agent 或交给 deferred queue。
 * renderer 的 streaming 状态仅用于展示，不能作为发送路由依据。
 */
export async function submitOrEnqueueAgentMessage(
  input: AgentSubmitOrEnqueueInput,
  webContents: WebContents,
): Promise<AgentSubmitOrEnqueueResult> {
  rebindWebContents(input.sessionId, webContents)

  // 用户在主会话处于 wait_for_delegations 阻塞等待时发送新消息：
  // 立即优雅让出等待屏障（不中断任何后台子 Agent），让主会话马上响应用户对话。
  const yieldedWaiter = !input.internalTurn && (yieldDelegationWaitersForUser?.(input.sessionId) ?? false)
  if (yieldedWaiter) {
    console.log(`[Agent 服务] 用户发来新消息，已将等待中的 delegates 转为后台异步事件: sessionId=${input.sessionId}`)
  }

  if ((input.dispatch === 'now' || yieldedWaiter) && orchestrator.isActive(input.sessionId)) {
    try {
      await queueAgentMessage({
        sessionId: input.sessionId,
        userMessage: input.userMessage,
        rawUserMessage: input.rawUserMessage,
        uuid: input.queueMessageId,
        interrupt: input.interrupt,
        mentionedSkills: input.mentionedSkills,
        mentionedMcpServers: input.mentionedMcpServers,
        mentionedSessionIds: input.mentionedSessionIds,
        mentionedTodoIds: input.mentionedTodoIds,
        mentionedCalendarEventIds: input.mentionedCalendarEventIds,
      }, webContents)
      return { disposition: 'injected' }
    } catch (error) {
      // Pi Utility 在 query 结束、renderer 尚未收到 STREAM_COMPLETE 的窗口会拒绝注入。
      // 该消息尚未被 SDK 接受，安全地降级到主进程队列，而非向用户暴露瞬态错误。
      if (!isStaleActiveQueueError(error)) throw error
      console.warn(`[Agent 服务] 活跃通道已结束，转入 deferred queue: sessionId=${input.sessionId}`)
    }
  }

  const disposition = agentQueueCoordinator.enqueue(input)
  return { disposition: disposition === 'started' ? 'started' : 'queued' }
}

export function cancelAgentQueuedMessage(input: AgentQueuedMessageControlInput): boolean {
  return agentQueueCoordinator.cancel(input)
}

export function moveAgentQueuedMessage(input: AgentMoveQueuedMessageInput): boolean {
  return agentQueueCoordinator.move(input)
}

export function clearAgentQueuedMessages(sessionId: string): void {
  agentQueueCoordinator.clear(sessionId)
}

// ===== 文件操作 =====

/**
 * 保存文件到 Agent session 工作目录
 *
 * 将 base64 编码的文件写入当前会话的私有工作目录，供 Agent 通过授权的附加目录读取。
 */
export function saveFilesToAgentSession(input: AgentSaveFilesInput): AgentSavedFile[] {
  const sessionDir = getAgentSessionWorkspacePath(input.workspaceSlug, input.sessionId)
  const attachmentsDir = join(sessionDir, 'attachments')
  const results: AgentSavedFile[] = []
  const usedPaths = new Set<string>()

  const decodedFiles = input.files.map((file) => {
    const buffer = Buffer.from(file.data, 'base64')
    if (buffer.length > MAX_ATTACHMENT_SIZE) {
      throw new Error(`文件超过 100MB 限制: ${file.filename}`)
    }
    return { file, buffer }
  })

  for (const { file, buffer } of decodedFiles) {
    let targetPath = resolveSafeWorkspaceFilePath(attachmentsDir, file.filename)

    // 防止同名文件覆盖
    if (usedPaths.has(targetPath) || existsSync(targetPath)) {
      const dotIdx = file.filename.lastIndexOf('.')
      const baseName = dotIdx > 0 ? file.filename.slice(0, dotIdx) : file.filename
      const ext = dotIdx > 0 ? file.filename.slice(dotIdx) : ''
      let counter = 1
      let candidate = join(attachmentsDir, `${baseName}-${counter}${ext}`)
      while (usedPaths.has(candidate) || existsSync(candidate)) {
        counter++
        candidate = join(attachmentsDir, `${baseName}-${counter}${ext}`)
      }
      targetPath = candidate
    }
    usedPaths.add(targetPath)

    mkdirSync(dirname(targetPath), { recursive: true })
    writeFileSync(targetPath, buffer)

    const actualFilename = targetPath.slice(sessionDir.length + 1)
    results.push({ filename: actualFilename, targetPath })
    console.log(`[Agent 服务] 文件已保存: ${targetPath} (${buffer.length} bytes)`)
  }

  return results
}

const LOCAL_PROJECT_ROOT_UNAVAILABLE_CODE = 'local_project_root_unavailable'

function createLocalProjectRootUnavailableError(projectRootPath: string, status?: string): Error {
  const error = new Error(
    `本地项目根目录不可用: 本地项目根目录不存在或无法访问：${projectRootPath}。请在 Proma 中重新选择项目文件夹。`,
  ) as Error & { code?: string; details?: string[] }
  error.code = LOCAL_PROJECT_ROOT_UNAVAILABLE_CODE
  error.details = status ? [`目录状态: ${status}`] : undefined
  return error
}

function resolveSafeWorkspaceFilePath(workspaceRoot: string, filename: string): string {
  const hasParentTraversal = filename.split(/[\\/]+/).some((segment) => segment === '..')
  if (!filename || isAbsolute(filename) || win32.isAbsolute(filename) || hasParentTraversal) {
    throw new Error(`项目文件名不安全，拒绝保存: ${filename}`)
  }

  const resolvedRoot = resolve(workspaceRoot)
  const targetPath = resolve(resolvedRoot, filename)
  const pathWithinRoot = relative(resolvedRoot, targetPath)
  const escapesRoot = pathWithinRoot === '..'
    || pathWithinRoot.startsWith(`..${sep}`)
    || isAbsolute(pathWithinRoot)

  if (!pathWithinRoot || escapesRoot) {
    throw new Error(`项目文件名不安全，拒绝保存: ${filename}`)
  }

  return targetPath
}

/**
 * 保存文件到项目文件根目录
 *
 * 空白项目写入 Proma 托管的 workspace-files/；本地目录项目直接写入用户选择的原始目录。
 */
function isFileAlreadyExistsError(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST'
}

async function writeUniqueWorkspaceFile(
  workspaceFilesDir: string,
  initialTargetPath: string,
  buffer: Buffer,
  usedPaths: Set<string>,
): Promise<string> {
  const relativeFilename = relative(workspaceFilesDir, initialTargetPath)
  const dotIdx = relativeFilename.lastIndexOf('.')
  const baseName = dotIdx > 0 ? relativeFilename.slice(0, dotIdx) : relativeFilename
  const ext = dotIdx > 0 ? relativeFilename.slice(dotIdx) : ''

  for (let counter = 0; ; counter++) {
    const filename = counter === 0 ? relativeFilename : `${baseName}-${counter}${ext}`
    const targetPath = resolveSafeWorkspaceFilePath(workspaceFilesDir, filename)
    if (usedPaths.has(targetPath)) continue

    await mkdirAsync(dirname(targetPath), { recursive: true })
    try {
      // `wx` 确保另一条 IPC 请求不会在碰撞检查与写入之间覆盖文件；
      // 若目标已存在，则尝试下一个编号后缀。
      await writeFileAsync(targetPath, buffer, { flag: 'wx' })
      usedPaths.add(targetPath)
      return targetPath
    } catch (error) {
      if (isFileAlreadyExistsError(error)) continue
      throw error
    }
  }
}

export async function saveFilesToWorkspaceFiles(input: AgentSaveWorkspaceFilesInput): Promise<AgentSavedFile[]> {
  const workspace = getAgentWorkspaceBySlug(input.workspaceSlug)
  if (!workspace) {
    throw new Error(`指定的 Agent 项目不存在或已删除: ${input.workspaceSlug}`)
  }

  if (workspace.projectRootPath) {
    const status = await getLocalProjectRootStatus(workspace.projectRootPath)
    if (status !== 'available') {
      throw createLocalProjectRootUnavailableError(workspace.projectRootPath, status)
    }
  }

  const wsFilesDir = workspace.projectRootPath ?? getProjectFilesPath(input.workspaceSlug)
  const files = input.files.map((file) => ({
    file,
    initialTargetPath: resolveSafeWorkspaceFilePath(wsFilesDir, file.filename),
  }))
  const decodedFiles = files.map(({ file, initialTargetPath }) => {
    const buffer = Buffer.from(file.data, 'base64')
    if (buffer.length > MAX_ATTACHMENT_SIZE) {
      throw new Error(`文件超过 100MB 限制: ${file.filename}`)
    }
    return { file, initialTargetPath, buffer }
  })
  const results: AgentSavedFile[] = []
  const usedPaths = new Set<string>()

  for (const { initialTargetPath, buffer } of decodedFiles) {
    const targetPath = await writeUniqueWorkspaceFile(wsFilesDir, initialTargetPath, buffer, usedPaths)
    const actualFilename = relative(wsFilesDir, targetPath)
    results.push({ filename: actualFilename, targetPath })
    console.log(`[Agent 服务] 工作区文件已保存: ${targetPath} (${buffer.length} bytes)`)
  }

  return results
}
