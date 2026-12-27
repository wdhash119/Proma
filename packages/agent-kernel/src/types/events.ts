import type { KernelToolCallBlock } from './content.ts'
import type { KernelAssistantMessage } from './message.ts'
import type { KernelToolResult } from './tool.ts'
import type { KernelUsage } from './usage.ts'

/**
 * 内核流式事件（与 pi-ai AssistantMessageEvent 结构对齐）。
 *
 * 成功流以 start 开始，随后是各类 *_start / *_delta / *_end 事件，最终以 done 结束；
 * 请求准备阶段失败可直接以 error 终止。partial 是共享的实时消息对象。
 */
export type KernelStreamEvent =
  | {
      type: 'start'
      partial: KernelAssistantMessage
    }
  | {
      type: 'text_start'
      contentIndex: number
      partial: KernelAssistantMessage
    }
  | {
      type: 'text_delta'
      contentIndex: number
      delta: string
      partial: KernelAssistantMessage
    }
  | {
      type: 'text_end'
      contentIndex: number
      content: string
      partial: KernelAssistantMessage
    }
  | {
      type: 'thinking_start'
      contentIndex: number
      partial: KernelAssistantMessage
    }
  | {
      type: 'thinking_delta'
      contentIndex: number
      delta: string
      partial: KernelAssistantMessage
    }
  | {
      type: 'thinking_end'
      contentIndex: number
      content: string
      partial: KernelAssistantMessage
    }
  | {
      type: 'toolcall_start'
      contentIndex: number
      partial: KernelAssistantMessage
    }
  | {
      type: 'toolcall_delta'
      contentIndex: number
      delta: string
      partial: KernelAssistantMessage
    }
  | {
      type: 'toolcall_end'
      contentIndex: number
      toolCall: KernelToolCallBlock
      partial: KernelAssistantMessage
    }
  | {
      type: 'done'
      reason: Extract<KernelAssistantMessage['stopReason'], 'stop' | 'length' | 'toolUse' | 'deferred'>
      message: KernelAssistantMessage
    }
  | {
      type: 'error'
      reason: Extract<KernelAssistantMessage['stopReason'], 'aborted' | 'error'>
      error: KernelAssistantMessage
    }

/** 主循环终止原因。 */
export type KernelRunTerminalReason =
  | 'completed'
  | 'terminated'
  | 'max_turns'
  | 'max_budget_usd'
  | 'interrupted'
  | 'aborted'
  | 'error'

/** 上下文压缩触发原因。 */
export type KernelCompactionReason = 'manual' | 'threshold' | 'overflow' | 'tool'

/** 上下文压缩结果状态。 */
export type KernelCompactionStatus = 'compacted' | 'noop' | 'error'

/** 输出触顶恢复类型。 */
export type KernelOutputRecoveryKind = 'output-recovery' | 'output-recovery-final'

/** 输出触顶恢复动作。 */
export type KernelOutputRecoveryAction = 'recovered' | 'skipped' | 'cap'

/** 重试错误分类。 */
export type KernelRetryCategory =
  | 'rate_limit'
  | 'server'
  | 'network'
  | 'stream'
  | 'malformed'
  | 'provider'
  | 'non_retryable'

/** 一次重试调度/尝试的公共描述。 */
export interface KernelRetryInfo {
  /** 当前连续失败段内的重试序号（1-based）。 */
  attempt: number
  /** 单段最大重试次数。 */
  maxRetries: number
  /** 整个 run 累计重试序号（1-based）。 */
  totalAttempt: number
  /** 整个 run 累计重试次数上限。 */
  maxTotalRetries: number
  /** 本次调度的退避等待毫秒数。 */
  delayMs: number
  category: KernelRetryCategory
  errorMessage: string
  /** 依据 Retry-After 解析出的原始等待毫秒数（若观测到）。 */
  retryAfterMs?: number
  /** 观测到或从错误消息解析出的 HTTP 状态码（若存在）。 */
  httpStatus?: number
}

/** 主循环事件公共字段。 */
export interface KernelRunEventBase {
  timestamp: number
  /** 预留：嵌套工具调用（codemode / 子代理）归属的父工具调用 ID。 */
  parentToolCallId?: string
}

/**
 * 供应商 HTTP 响应事实：供上层做限流退避与可观测性判断。
 * onResponse 观测钩子收到的是纯数据，不包含可变响应对象。
 */
export interface ProviderResponseFact {
  /** HTTP 状态码。 */
  status: number
  /** 解析后的 Retry-After 等待毫秒数；缺失或无法解析时不出现。 */
  retryAfterMs?: number
}

/** 主循环事件流。 */
export type KernelRunEvent =
  | (KernelRunEventBase & {
      type: 'run_start'
      runId: string
    })
  | (KernelRunEventBase & {
      type: 'turn_start'
      turn: number
      assistantUuid: string
    })
  | (KernelRunEventBase & {
      type: 'assistant_delta'
      turn: number
      assistantUuid: string
      channel: 'text' | 'thinking' | 'toolcall'
      contentIndex: number
      delta: string
      partial: KernelAssistantMessage
    })
  | (KernelRunEventBase & {
      type: 'message_end'
      turn: number
      assistantUuid: string
      message: KernelAssistantMessage
    })
  | (KernelRunEventBase & {
      type: 'tool_start'
      turn: number
      toolCallId: string
      toolName: string
      input?: unknown
    })
  | (KernelRunEventBase & {
      type: 'tool_update'
      turn: number
      toolCallId: string
      toolName: string
      partial: KernelToolResult
    })
  | (KernelRunEventBase & {
      type: 'tool_end'
      turn: number
      toolCallId: string
      toolName: string
      result: KernelToolResult
      isError: boolean
      durationMs: number
    })
  | (KernelRunEventBase & {
      type: 'retry_scheduled'
      turn: number
      assistantUuid: string
      retry: KernelRetryInfo
    })
  | (KernelRunEventBase & {
      type: 'retry_attempt'
      turn: number
      assistantUuid: string
      retry: KernelRetryInfo
    })
  | (KernelRunEventBase & {
      type: 'retry_succeeded'
      turn: number
      assistantUuid: string
      retry: KernelRetryInfo
    })
  | (KernelRunEventBase & {
      type: 'retry_exhausted'
      turn: number
      assistantUuid: string
      retry: KernelRetryInfo | null
      reason: 'max_retries' | 'max_total_retries' | 'max_total_delay' | 'non_retryable'
      error: string
    })
  | (KernelRunEventBase & {
      type: 'retry_cancelled'
      turn: number
      assistantUuid: string
      retry: KernelRetryInfo
      reason: 'interrupted' | 'aborted'
    })
  | (KernelRunEventBase & {
      type: 'turn_end'
      turn: number
      assistantUuid?: string
      stopReason?: KernelAssistantMessage['stopReason']
      interrupted?: boolean
    })
  | (KernelRunEventBase & {
      type: 'run_end'
      reason: KernelRunTerminalReason
      turns: number
      usage: KernelUsage
      error?: string
    })
  | (KernelRunEventBase & {
      type: 'compaction_start'
      reason: KernelCompactionReason
      tokensBefore?: number
    })
  | (KernelRunEventBase & {
      type: 'compaction_end'
      reason: KernelCompactionReason
      status: KernelCompactionStatus
      tokensBefore?: number
      tokensAfter?: number
      entryId?: string
      noopReason?: string
      error?: string
    })
  | (KernelRunEventBase & {
      type: 'context_edited'
      count: number
      source?: 'live-compact' | 'system'
      turn?: number
    })
  | (KernelRunEventBase & {
      type: 'output_recovery'
      action: KernelOutputRecoveryAction
      kind?: KernelOutputRecoveryKind
      attempt?: number
      reason?: string
      outputTokens?: number
      maxTokens?: number
    })

/** 主循环显式状态机状态。 */
export type AgentLoopState =
  | 'IDLE'
  | 'STREAMING_LLM'
  | 'EXECUTING_TOOLS'
  | 'TURN_SETTLING'
  | 'RETRY_WAIT'
  | 'INTERRUPTING'

/** 重试调度预算耗尽的细分原因（供内部/诊断使用）。 */
export type RetryBudgetExhaustedReason =
  | 'max_retries'
  | 'max_total_retries'
  | 'max_total_delay'
