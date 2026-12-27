/**
 * 读取一个 Agent session 当前的上下文占用率。
 *
 * 用途：automation 调度器在 daily 模式下决定是否要切到新会话——
 * 同一自然日内即便上次运行成功，如果上下文已经接近窗口上限，
 * 继续往里塞会导致本次运行刚开始就触发 SDK 自动压缩，得不偿失。
 *
 * 数据来源：~/.proma/agent-sessions/{id}.jsonl 里最后一条带 usage 的消息。
 * 优先级：
 * 1. SDK result 消息（subtype=success/error_*）：usage + modelUsage[?].contextWindow
 * 2. SDK assistant 消息：message.usage + 按 message.model 推断 contextWindow
 * 3. 都拿不到：返回 undefined（占用率未知），调度器按"保守复用"处理
 *
 * 已用 token 口径与渲染层（useGlobalAgentListeners / SDKMessageRenderer）保持一致：
 * input_tokens + cache_read_input_tokens + cache_creation_input_tokens。
 * 开启 prompt caching 后上下文绝大部分落在 cache_read 上，只取 input_tokens 会把
 * 真实占用率严重低估、令 daily 安全阀几乎无法触发。
 *
 * 性能：从文件尾部按 64KiB 块倒读（openSync/readSync/closeSync），跨块的行先以字节
 * 片段缓存、拼成完整行后才做 UTF-8 解码与 JSON.parse，命中第一条带 usage 的消息即
 * 返回；不再对整份会话 JSONL 全量同步读取与切分（高频 daily 任务一天可触发数百次，
 * 长会话可达十余 MB）。块边界不会切断 UTF-8 多字节字符，超长行会继续向前扩展。
 */

import { calculateContextUsageRatio, inferContextWindow } from '@proma/shared'
import type { SDKAssistantMessage, SDKResultMessage } from '@proma/shared'
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { getAgentSessionMessagesPath } from './config-paths'

/** 尾部倒读的块大小：命中通常落在最后一块，只需一次 readSync。 */
const TAIL_READ_CHUNK_BYTES = 64 * 1024

interface UsageTokens {
  input_tokens: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
}

/**
 * 与渲染层一致的"已用上下文 token"口径：base input + 两类 cache token。
 */
function sumUsedTokens(usage: UsageTokens): number {
  return (
    usage.input_tokens +
    (usage.cache_read_input_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0)
  )
}

/** 单行解析结果：matched=false 继续向前找；matched=true 时 ratio 可能就是 undefined。 */
type LineUsageMatch =
  | { matched: false }
  | { matched: true; ratio: number | undefined }

/** 按原有规则解析一行 JSONL，判断是否命中带 usage 的 result/assistant 消息。 */
function matchUsageLine(line: string): LineUsageMatch {
  if (!line || !line.trim()) return { matched: false }

  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return { matched: false }
  }
  // 合法 JSON 但不是消息对象（如 null / 数字 / 字符串）：按无效行跳过。
  if (parsed === null || typeof parsed !== 'object') return { matched: false }

  const msg = parsed as { type?: string }

  if (msg.type === 'result') {
    const result = parsed as SDKResultMessage
    if (!result.usage) return { matched: false }
    const usedTokens = sumUsedTokens(result.usage)
    const contextWindow = pickResultContextWindow(result)
    return { matched: true, ratio: calculateContextUsageRatio(usedTokens, contextWindow) }
  }

  if (msg.type === 'assistant') {
    const asst = parsed as SDKAssistantMessage
    const usage = asst.message?.usage
    if (!usage) return { matched: false }
    const usedTokens = sumUsedTokens(usage)
    const modelId = asst._channelModelId ?? asst.message?.model
    const contextWindow = inferContextWindow(modelId)
    return { matched: true, ratio: calculateContextUsageRatio(usedTokens, contextWindow) }
  }

  return { matched: false }
}

/**
 * 把当前块内的 [start, end) 与右侧已读到的半行片段拼成完整一行并解码为 UTF-8。
 *
 * pending 按从右到左的顺序存放跨块片段（pending[0] 最靠右），只有完整行才会走到
 * 这里，因此解码不会落在多字节字符中间。
 */
function decodeCompleteLine(
  chunk: Buffer,
  start: number,
  end: number,
  pending: readonly Buffer[],
): string {
  if (pending.length === 0) return chunk.toString('utf-8', start, end)

  let total = end - start
  for (const part of pending) total += part.length
  const merged = Buffer.allocUnsafe(total)
  chunk.copy(merged, 0, start, end)
  let offset = end - start
  for (let i = pending.length - 1; i >= 0; i--) {
    const part = pending[i]
    if (!part) continue
    part.copy(merged, offset)
    offset += part.length
  }
  return merged.toString('utf-8')
}

/**
 * 从文件尾部按块倒读，逆序找到第一条带 usage 的 result/assistant 消息。
 *
 * 行边界只认 '\n'（CRLF 的 '\r' 属于行内容，交给 JSON.parse 当尾随空白处理）。
 * 正在跨块的行以字节片段暂存，直至遇到前一个换行或文件头才拼接解码。
 */
function readUsageRatioFromTail(fd: number, fileSize: number): number | undefined {
  let position = fileSize
  /** 从右往左收集的未完成行片段：pending[0] 最靠右。 */
  const pending: Buffer[] = []

  while (position > 0) {
    const readStart = Math.max(0, position - TAIL_READ_CHUNK_BYTES)
    const length = position - readStart
    const chunk = Buffer.allocUnsafe(length)
    let filled = 0
    while (filled < length) {
      const bytesRead = readSync(fd, chunk, filled, length - filled, readStart + filled)
      if (bytesRead <= 0) break
      filled += bytesRead
    }
    if (filled === 0) break
    const buffer = filled === length ? chunk : chunk.subarray(0, filled)
    position = readStart

    let end = buffer.length
    while (end > 0) {
      const newlineIndex = buffer.lastIndexOf(0x0a, end - 1)
      if (newlineIndex === -1) {
        // 本块没有换行：整段属于跨块行的右侧一部分，交给更靠前的块拼接。
        pending.push(buffer.subarray(0, end))
        break
      }

      const line = decodeCompleteLine(buffer, newlineIndex + 1, end, pending)
      pending.length = 0
      const match = matchUsageLine(line)
      if (match.matched) return match.ratio

      if (newlineIndex === 0) {
        end = 0
        break
      }
      end = newlineIndex
    }
  }

  // 到达文件头仍没有前置换行：pending 合起来就是文件第一行（无末尾换行时的唯一行）。
  if (pending.length > 0) {
    let total = 0
    for (const part of pending) total += part.length
    const merged = Buffer.allocUnsafe(total)
    let offset = 0
    for (let i = pending.length - 1; i >= 0; i--) {
      const part = pending[i]
      if (!part) continue
      part.copy(merged, offset)
      offset += part.length
    }
    const match = matchUsageLine(merged.toString('utf-8'))
    if (match.matched) return match.ratio
  }

  return undefined
}

export function getSessionContextUsageRatio(sessionId: string): number | undefined {
  const filePath = getAgentSessionMessagesPath(sessionId)
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'r')
    const { size } = fstatSync(fd)
    if (size <= 0) return undefined
    return readUsageRatioFromTail(fd, size)
  } catch {
    // 文件不存在、不可读或读取失败：占用率未知。
    return undefined
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // 关闭失败忽略：读取结果已经确定。
      }
    }
  }
}

/**
 * 从 SDK result.modelUsage 多 entry 中选择代表性的 contextWindow。
 *
 * SDK 0.3.142+ Task 工具默认启用后，单次 result 可能包含多个模型（主对话 + 子 agent），
 * modelUsage 会有多个 entry。result.usage 是聚合值，其中大头通常属于主模型，
 * 所以用**最大** contextWindow 作为分母最接近"主模型视角的占用率"——这样：
 *   - 单 entry（常态）：行为与从前一致
 *   - 多 entry：避免被子 agent 的小窗口拉低、过早误触发 daily 切换阈值
 *
 * 每个 entry 优先用 SDK 实测的 contextWindow，缺失时按本次 Agent provider 的运行窗口推断。
 */
function pickResultContextWindow(result: SDKResultMessage): number | undefined {
  if (!result.modelUsage) return undefined
  let best: number | undefined
  for (const [modelId, info] of Object.entries(result.modelUsage)) {
    const fallbackModelId = result._channelModelId ?? modelId
    const fallbackWindow = inferContextWindow(fallbackModelId)
    const win = Math.max(info?.contextWindow ?? 0, fallbackWindow ?? 0) || undefined
    if (win === undefined) continue
    if (best === undefined || win > best) best = win
  }
  return best
}
