/**
 * Agent headless runner 注册表
 *
 * 用于主进程内置工具在不直接 import agent-service.ts 的情况下启动/停止真实 Agent 会话，
 * 避免 AgentOrchestrator 与 agent-service 形成难以维护的循环依赖。
 */

import type {
  AgentExternalRunSource,
  AgentInternalTurnMeta,
  AgentMessage,
  AgentSendInput,
} from '@proma/shared'

/** headless 完成回调；与 agent-service 的 AgentHeadlessCompleteOptions 保持同步。 */
interface HeadlessAgentCompleteOptions {
  stoppedByUser?: boolean
  startedAt?: number
  runGeneration?: number
  resultSubtype?: string
  resultErrors?: string[]
  backgroundTasksPending?: boolean
}

interface HeadlessAgentRunCallbacks {
  onError: (error: string) => void
  onComplete: (messages?: AgentMessage[], opts?: HeadlessAgentCompleteOptions) => void
  onTitleUpdated: (title: string) => void
  source?: AgentExternalRunSource
  /** 发起此次 headless 运行的可见会话，用于将事件路由回其 renderer。 */
  originSessionId?: string
}

type HeadlessAgentRunner = (
  input: AgentSendInput,
  callbacks: HeadlessAgentRunCallbacks,
) => Promise<void>

type AgentStopper = (sessionId: string) => void

type AgentSteerer = (
  sessionId: string,
  message: string,
  opts?: { interrupt?: boolean },
) => Promise<void>

interface CoordinatorWakeRequest {
  sessionId: string
  message: string
  /** 内部隐藏回合元信息；省略时由调用方回退为 collaboration_wake。 */
  internalTurn?: AgentInternalTurnMeta
}

type CoordinatorWaker = (request: CoordinatorWakeRequest) => boolean
type SessionActivityChecker = (sessionId: string) => boolean

/** 会话轮次结束快照；供管家中继等无法直接依赖 agent-service 的服务订阅。 */
export interface SessionRunEndedOptions {
  stoppedByUser?: boolean
  resultSubtype?: string
  resultErrors?: string[]
}

type SessionRunEndedObserver = (
  sessionId: string,
  messages: AgentMessage[] | undefined,
  opts?: SessionRunEndedOptions,
) => void

let headlessRunner: HeadlessAgentRunner | null = null
let agentStopper: AgentStopper | null = null
let agentSteerer: AgentSteerer | null = null
let coordinatorWaker: CoordinatorWaker | null = null
let sessionActivityChecker: SessionActivityChecker | null = null
const sessionRunEndedObservers = new Set<SessionRunEndedObserver>()

export function setHeadlessAgentRunner(runner: HeadlessAgentRunner): void {
  headlessRunner = runner
}

export function setAgentStopper(stopper: AgentStopper): void {
  agentStopper = stopper
}

export function setAgentSteerer(steerer: AgentSteerer): void {
  agentSteerer = steerer
}

export function setCoordinatorWaker(waker: CoordinatorWaker): void {
  coordinatorWaker = waker
}

export function setSessionActivityChecker(checker: SessionActivityChecker): void {
  sessionActivityChecker = checker
}

/** 注册会话轮次结束观察者；返回取消订阅函数。 */
export function registerSessionRunEndedObserver(observer: SessionRunEndedObserver): () => void {
  sessionRunEndedObservers.add(observer)
  return () => {
    sessionRunEndedObservers.delete(observer)
  }
}

/** 分发给所有已注册的轮次结束观察者；单个观察者异常不影响其他订阅方。 */
export function notifySessionRunEndedObservers(
  sessionId: string,
  messages?: AgentMessage[],
  opts?: SessionRunEndedOptions,
): void {
  for (const observer of Array.from(sessionRunEndedObservers)) {
    try {
      observer(sessionId, messages, opts)
    } catch (error) {
      console.warn('[Agent 运行注册表] 会话轮次结束观察者执行失败:', error)
    }
  }
}

export function wakeRegisteredCoordinator(request: CoordinatorWakeRequest): boolean {
  if (!coordinatorWaker) return false
  return coordinatorWaker(request)
}

export function isRegisteredSessionActive(sessionId: string): boolean {
  if (!sessionActivityChecker) return false
  return sessionActivityChecker(sessionId)
}

export async function runRegisteredHeadlessAgent(
  input: AgentSendInput,
  callbacks: HeadlessAgentRunCallbacks,
): Promise<void> {
  if (!headlessRunner) {
    throw new Error('Agent headless runner 尚未初始化')
  }
  await headlessRunner(input, callbacks)
}

export function stopRegisteredAgent(sessionId: string): void {
  if (!agentStopper) {
    throw new Error('Agent stopper 尚未初始化')
  }
  agentStopper(sessionId)
}

export async function steerRegisteredAgent(
  sessionId: string,
  message: string,
  opts?: { interrupt?: boolean },
): Promise<void> {
  if (!agentSteerer) {
    throw new Error('Agent steerer 尚未初始化')
  }
  await agentSteerer(sessionId, message, opts)
}
