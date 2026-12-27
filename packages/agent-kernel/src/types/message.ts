import type {
  KernelAssistantContentBlock,
  KernelToolResultContentBlock,
  KernelUserContentBlock,
} from './content.ts'
import type { KernelJsonValue } from './json.ts'
import type {
  KernelModelThinkingLevel,
} from './model.ts'
import type { KernelToolSpec } from './tool.ts'
import type { KernelUsage } from './usage.ts'

/** 停止原因（与 pi-ai StopReason 一致）。 */
export type KernelStopReason =
  | 'pending'
  | 'stop'
  | 'length'
  | 'toolUse'
  | 'error'
  | 'aborted'
  | 'deferred'

/** 用户消息。 */
export interface KernelUserMessage {
  role: 'user'
  content: string | KernelUserContentBlock[]
  timestamp: number
  /** 内核持久化/队列去重使用的稳定消息标识。 */
  uuid?: string
}

/** 助手消息（流式事件的 partial 与终态 message 使用同一结构）。 */
export interface KernelAssistantMessage {
  role: 'assistant'
  content: KernelAssistantContentBlock[]
  api: string
  provider: string
  model: string
  responseModel?: string
  responseId?: string
  /** 本次响应实际使用的供应商原生 effort 档位。 */
  providerThinkingLevel?: string
  /** 本次响应请求的 pi 思考档位。 */
  thinkingLevel?: KernelModelThinkingLevel
  usage: KernelUsage
  stopReason: KernelStopReason
  errorMessage?: string
  rawStopReason?: string
  endTurn?: boolean
  timestamp: number
  /** 从请求开始到响应结束的毫秒数（由事件流计时写入）。 */
  durationMs?: number
  /** 助手消息标识；同一助手流断流重试复用同一个 uuid。 */
  uuid?: string
}

/** 工具结果消息。 */
export interface KernelToolResultMessage {
  role: 'toolResult'
  toolCallId: string
  toolName: string
  content: KernelToolResultContentBlock[]
  details?: KernelJsonValue
  usage?: KernelUsage
  isError: boolean
  timestamp: number
  durationMs?: number
  /** UI/树状会话消息标识（由会话存储分配）。 */
  uuid?: string
}

/**
 * 自定义消息：仅用于会话记录/UI 展示，不属于模型对话上下文。
 * 网关在构造请求上下文时会过滤掉 custom 消息。
 */
export interface KernelCustomMessage {
  role: 'custom'
  customType: string
  content: string | KernelUserContentBlock[]
  display?: boolean
  details?: KernelJsonValue
  timestamp: number
  /** UI/树状会话消息标识（由会话存储分配）。 */
  uuid?: string
}

/** 内核消息联合类型（user / assistant / toolResult / custom）。 */
export type KernelMessage =
  | KernelUserMessage
  | KernelAssistantMessage
  | KernelToolResultMessage
  | KernelCustomMessage

/** 一次模型请求的内核上下文。 */
export interface KernelContext {
  systemPrompt?: string
  messages: KernelMessage[]
  tools?: KernelToolSpec[]
}
