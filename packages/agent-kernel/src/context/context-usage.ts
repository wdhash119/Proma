/**
 * 会话投影的上下文 token 占用解析（供自动压缩阈值与 Live Compact getContextUsage 共用）。
 *
 * 对齐 Pi `estimateProjectedContextTokens` 语义：
 * - 优先使用最近一条有效 assistant 消息的真实 prompt usage（input + cacheRead + cacheWrite），
 *   再加上该消息之后的尾部消息估算；
 * - 若最近一次 usage 之后发生过 context_edit / compaction，则真实 usage 已失效，
 *   回退到按消息内容逐条估算；
 * - 估算只统计消息内容本身，不再对整个消息 JSON 做 `/4`（那会因 JSON 字段与转义字符虚高）。
 */

import type { KernelAssistantMessage, KernelMessage } from '../types/message.ts'
import type { SessionTreeStore } from '../session/session-tree-store.ts'

/** 与 Pi 估算口径一致的图片占位字符数。 */
const ESTIMATED_IMAGE_CHARS = 4800

function safeJsonLength(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 0
  } catch {
    return 0
  }
}

function estimateContentChars(content: unknown): number {
  if (typeof content === 'string') return content.length
  if (!Array.isArray(content)) return 0
  let chars = 0
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const record = block as { type?: unknown; text?: unknown }
    if (record.type === 'text' && typeof record.text === 'string') {
      chars += record.text.length
    } else if (record.type === 'image') {
      chars += ESTIMATED_IMAGE_CHARS
    }
  }
  return chars
}

/** 单条消息的本地估算 token 数（仅统计模型实际看到的文本/思考/工具调用内容）。 */
export function estimateContextMessageTokens(message: KernelMessage): number {
  switch (message.role) {
    case 'assistant': {
      let chars = 0
      for (const block of message.content) {
        if (block.type === 'text') {
          chars += block.text.length
        } else if (block.type === 'thinking') {
          chars += block.thinking.length
        } else if (block.type === 'toolCall') {
          chars += block.name.length + safeJsonLength(block.arguments)
        }
      }
      return Math.ceil(chars / 4)
    }
    case 'user':
    case 'custom':
    case 'toolResult':
      return Math.ceil(estimateContentChars(message.content) / 4)
    default:
      return 0
  }
}

/** 真实 prompt token：与 ContextUsageBadge 的 inputTokens 口径保持一致（不含 output）。 */
function promptTokensOfAssistant(message: KernelAssistantMessage): number {
  if (message.stopReason === 'aborted' || message.stopReason === 'error') return 0
  const usage = message.usage
  if (!usage) return 0
  const tokens = [usage.input, usage.cacheRead, usage.cacheWrite].reduce(
    (sum, value) => sum + (Number.isFinite(value) && value > 0 ? value : 0),
    0,
  )
  return tokens > 0 ? tokens : 0
}

/** 解析会话投影的上下文占用；优先真实 usage，失效时回退到消息内容估算。 */
export function estimateProjectedContextTokens(
  store: Pick<SessionTreeStore, 'buildProjection' | 'getBranch'>,
): number {
  const projection = store.buildProjection()
  const messages = projection.messages

  let usageMessageIndex = -1
  let usageTokens = 0
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'assistant') continue
    const tokens = promptTokensOfAssistant(message)
    if (tokens > 0) {
      usageMessageIndex = index
      usageTokens = tokens
      break
    }
  }

  if (usageMessageIndex >= 0) {
    let projectedIndex = 0
    let usageEntryId: string | undefined
    for (const entry of projection.entries) {
      const nextIndex = projectedIndex + entry.messages.length
      if (usageMessageIndex < nextIndex) {
        usageEntryId = entry.sourceEntry.id
        break
      }
      projectedIndex = nextIndex
    }

    const branch = store.getBranch()
    const usageEntryIndex = usageEntryId
      ? branch.findIndex((entry) => entry.id === usageEntryId)
      : -1
    let latestInvalidatingIndex = -1
    for (let index = branch.length - 1; index >= 0; index -= 1) {
      const type = branch[index]?.type
      if (type === 'context_edit' || type === 'compaction') {
        latestInvalidatingIndex = index
        break
      }
    }

    if (usageEntryIndex > latestInvalidatingIndex) {
      let trailingTokens = 0
      for (let index = usageMessageIndex + 1; index < messages.length; index += 1) {
        const message = messages[index]
        if (message) trailingTokens += estimateContextMessageTokens(message)
      }
      return usageTokens + trailingTokens
    }
  }

  let total = 0
  for (const message of messages) {
    total += estimateContextMessageTokens(message)
  }
  return total
}
