import type { KernelJsonObject } from './json.ts'

/** 文本内容块。 */
export interface KernelTextBlock {
  type: 'text'
  text: string
  /** 供应商特定的文本签名（回放连续性用），由网关原样透传。 */
  textSignature?: string
}

/** 思考/推理内容块。 */
export interface KernelThinkingBlock {
  type: 'thinking'
  thinking: string
  /** 供应商特定的思考签名（含 redacted 加密载荷）。 */
  thinkingSignature?: string
  /** 思考内容是否被安全过滤脱敏。 */
  redacted?: boolean
}

/** 图片内容块（base64 数据）。 */
export interface KernelImageBlock {
  type: 'image'
  data: string
  mimeType: string
}

/** 工具调用块。 */
export interface KernelToolCallBlock {
  type: 'toolCall'
  id: string
  name: string
  arguments: KernelJsonObject
  /** 供应商特定的思考签名（如 Gemini / OpenAI 回放）。 */
  thoughtSignature?: string
  /** OpenAI Responses 命名空间工具的命名空间。 */
  namespace?: string
  /** 模型给出的参数文本不是合法 JSON 对象时的错误说明。 */
  argumentsError?: string
}

/** 助手消息可包含的内容块。 */
export type KernelAssistantContentBlock =
  | KernelTextBlock
  | KernelThinkingBlock
  | KernelToolCallBlock

/** 用户消息可包含的内容块。 */
export type KernelUserContentBlock = KernelTextBlock | KernelImageBlock

/** 工具结果消息可包含的内容块。 */
export type KernelToolResultContentBlock = KernelTextBlock | KernelImageBlock

/** 所有内核内容块的联合类型。 */
export type KernelContentBlock =
  | KernelAssistantContentBlock
  | KernelImageBlock
