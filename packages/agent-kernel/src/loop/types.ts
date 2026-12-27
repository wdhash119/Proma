import type { Api, Model } from '@earendil-works/pi-ai'
import type { KernelRunEvent, AgentLoopState } from '../types/events.ts'
import type { KernelStreamOptions, PiAiGateway } from '../types/gateway.ts'
import type {
  KernelAssistantMessage,
  KernelContext,
  KernelMessage,
  KernelStopReason,
  KernelToolResultMessage,
  KernelUserMessage,
} from '../types/message.ts'
import type { KernelToolCallBlock } from '../types/content.ts'
import type { KernelToolDefinition, KernelToolResult, KernelToolSpec } from '../types/tool.ts'
import type { KernelUsage } from '../types/usage.ts'
import type { KernelRunTerminalReason } from '../types/events.ts'
import type { ToolRuntime } from '../tools/tool-runtime.ts'
import type { RetryPolicy } from './retry-engine.ts'
import type { RuntimeGuardLimits } from './runtime-guard.ts'

/** 请求前管线钩子上下文（每次 attempt，包括重试）。 */
export interface BeforeRequestContext {
  turn: number
  /** 当前 turn 内第几次重试请求（0 表示首次请求）。 */
  attempt: number
  assistantUuid: string
  model: Model<Api>
  context: KernelContext
  streamOptions: KernelStreamOptions
  signal: AbortSignal
}

/** beforeRequest 钩子可返回的覆盖项（用于 Live Compact / Compaction / OutputRecovery 等）。 */
export interface BeforeRequestOverride {
  systemPrompt?: string
  messages?: KernelMessage[]
  tools?: KernelToolSpec[]
  streamOptions?: KernelStreamOptions
}

export type KernelBeforeRequestHook = (
  context: BeforeRequestContext,
) => void | BeforeRequestOverride | Promise<void | BeforeRequestOverride>

export interface BeforeToolCallContext {
  turn: number
  toolCall: KernelToolCallBlock
  tool?: KernelToolDefinition
  input: unknown
  signal?: AbortSignal
}

export interface BeforeToolCallDecision {
  /** false 表示拒绝执行（可配合 reason）。 */
  allow?: boolean
  reason?: string
  /** 改写后的入参（后续钩子与工具执行均基于改写结果）。 */
  updatedInput?: unknown
}

export type KernelBeforeToolCallHook = (
  context: BeforeToolCallContext,
) => void | BeforeToolCallDecision | Promise<void | BeforeToolCallDecision>

export interface AfterToolCallContext {
  turn: number
  toolCall: KernelToolCallBlock
  tool?: KernelToolDefinition
  input: unknown
  result: KernelToolResult
  isError: boolean
  durationMs: number
  signal?: AbortSignal
}

export interface AfterToolCallDecision {
  /** 替换工具结果（例如 Live Compact 裁剪 toolResult 内容）。 */
  result?: KernelToolResult
}

export type KernelAfterToolCallHook = (
  context: AfterToolCallContext,
) => void | AfterToolCallDecision | Promise<void | AfterToolCallDecision>

export interface TurnEndContext {
  turn: number
  assistantUuid: string
  assistantMessage?: KernelAssistantMessage
  stopReason?: KernelStopReason
  interrupted: boolean
  toolResults: KernelToolResultMessage[]
  messages: readonly KernelMessage[]
  usage: KernelUsage
  signal: AbortSignal
}

export interface TurnEndDecision {
  /** true 表示在本 turn 结算后终止主循环。 */
  terminate?: boolean
}

export type KernelTurnEndHook = (
  context: TurnEndContext,
) => void | TurnEndDecision | Promise<void | TurnEndDecision>

export interface AgentLoopHooks {
  beforeRequest?: readonly KernelBeforeRequestHook[]
  beforeToolCall?: readonly KernelBeforeToolCallHook[]
  afterToolCall?: readonly KernelAfterToolCallHook[]
  onTurnEnd?: readonly KernelTurnEndHook[]
}

export interface AgentLoopOptions {
  gateway: PiAiGateway
  model: Model<Api>
  systemPrompt?: string
  /** 工具运行期：可直接传 ToolRuntime，或只传工具定义数组（内部自动建 ToolRuntime）。 */
  tools?: ToolRuntime | readonly KernelToolDefinition[]
  /** 已构造好的 ToolRuntime（优先级高于 tools）。 */
  toolRuntime?: ToolRuntime
  hooks?: AgentLoopHooks
  retryPolicy?: Partial<RetryPolicy>
  guard?: RuntimeGuardLimits
  /** 传给 gateway.streamSimple 的基础请求选项（signal 由主循环强制接管）。 */
  streamOptions?: KernelStreamOptions
  /** 默认 sessionId（透传到请求选项）。 */
  sessionId?: string
  createUuid?: (kind: 'run' | 'user' | 'assistant') => string
  now?: () => number
  /** 可注入的退避等待函数（测试用；必须响应 AbortSignal）。 */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  random?: () => number
  onEvent?: (event: KernelRunEvent) => void
  onStateChange?: (state: AgentLoopState, previous: AgentLoopState) => void
  /** 用户消息真正进入对话上下文时回调（含 prompt 输入、interrupt 提示与队列注入）。 */
  onUserMessage?: (message: KernelUserMessage) => void
}

export interface KernelRunResult {
  runId: string
  terminalReason: KernelRunTerminalReason
  turns: number
  messages: readonly KernelMessage[]
  usage: KernelUsage
  error?: string
}
