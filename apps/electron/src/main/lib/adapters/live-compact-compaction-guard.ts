/**
 * Live Compact 与 Pi 宿主压缩线的对齐与过时阈值压缩取消守卫。
 *
 * 对齐上游 `references/pi-live-compact/src/pi-compaction.js`（v0.3.0+）：
 * - 按 Pi `SettingsManager` 同口径解析 `reserveTokens`（模型覆写 → 全局设置 → 默认 16384）；
 * - 实时计算当前距离宿主自动压缩线的余量 `compactionRoom`，不拿过期 usage 或 fallback 窗口凑数；
 * - 取消因刚刚提交的阶段折叠而变得过时的 `threshold` 自动压缩；
 * - 取消未真正逼近窗口上限的幽灵 `length` 阈值压缩；
 * - 手动 `/compact` 与溢出恢复（`overflow`）永远放行。
 */

import { estimateLiveCompactTokens } from './live-compact-token-estimator'

export const DEFAULT_COMPACTION_RESERVE_TOKENS = 16_384

export interface CompactionModelLike {
  provider?: string
  id?: string
  contextWindow?: number
}

export interface CompactionSettingsLike {
  compaction?: {
    enabled?: boolean
    reserveTokens?: number
    modelOverrides?: Record<string, { reserveTokens?: number } | undefined>
  }
}

export interface CompactionUsageLike {
  tokens?: number | null
  contextWindow?: number
}

export interface SessionBeforeCompactLike {
  reason?: string
  branchEntries?: readonly unknown[]
}

const VALID_FOLD_TOOL_NAMES = new Set(['spine_recall', 'live_compact_context'])

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function isValidReserve(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function contentBlocks(message: unknown): unknown[] {
  const content = asRecord(message)?.content
  return Array.isArray(content) ? content : []
}

/**
 * 解析当前模型生效的宿主 `reserveTokens`。
 * 优先级：`modelOverrides["provider/id"].reserveTokens` → `compaction.reserveTokens` → 16384。
 */
export function resolveCompactionReserveTokens(
  model: CompactionModelLike | undefined,
  settings: CompactionSettingsLike | undefined,
): number {
  const config = settings?.compaction
  const modelKey = model?.provider && model?.id ? `${model.provider}/${model.id}` : undefined
  const override = modelKey !== undefined ? config?.modelOverrides?.[modelKey]?.reserveTokens : undefined
  if (isValidReserve(override)) return override
  if (isValidReserve(config?.reserveTokens)) return config.reserveTokens
  return DEFAULT_COMPACTION_RESERVE_TOKENS
}

/**
 * 计算当前距离宿主自动压缩触发线的实时余量（tokens）。
 * 数据缺失、窗口不一致、设置非法或宿主自动压缩已禁用时返回 0（fail-closed）。
 */
export function computeCompactionRoom(
  model: CompactionModelLike | undefined,
  settings: CompactionSettingsLike | undefined,
  usage: CompactionUsageLike | undefined,
): number {
  const config = settings?.compaction
  const modelKey = model?.provider && model?.id ? `${model.provider}/${model.id}` : undefined
  const override = modelKey !== undefined ? config?.modelOverrides?.[modelKey] : undefined
  const window = usage?.contextWindow
  if (
    !model?.id
    || (config?.enabled ?? true) !== true
    || typeof window !== 'number'
    || !Number.isSafeInteger(window)
    || window <= 0
    || (model.contextWindow != null && model.contextWindow !== window)
    || typeof usage?.tokens !== 'number'
    || !Number.isSafeInteger(usage.tokens)
    || usage.tokens < 0
  ) {
    return 0
  }
  if (
    (config?.reserveTokens !== undefined && !isValidReserve(config.reserveTokens))
    || (override?.reserveTokens !== undefined && !isValidReserve(override.reserveTokens))
  ) {
    return 0
  }
  return Math.max(0, window - resolveCompactionReserveTokens(model, settings) - usage.tokens)
}

/**
 * 判定本次 `threshold` 自动压缩是否因上一条有效 assistant 消息刚提交了阶段折叠而过时。
 * 手动压缩与溢出恢复永远返回 `false`。
 */
export function shouldDeferStaleThresholdCompaction(
  event: SessionBeforeCompactLike,
  committedFoldToolCallIds: ReadonlySet<string>,
): boolean {
  if (event.reason !== 'threshold') return false
  const entries = event.branchEntries
  if (!Array.isArray(entries) || committedFoldToolCallIds.size === 0) return false
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = asRecord(entries[i])
    if (!entry) continue
    if (entry.type === 'compaction') return false
    const message = asRecord(entry.message)
    if (message?.role !== 'assistant' || !message.usage) continue
    if (message.stopReason === 'error' || message.stopReason === 'aborted') continue
    return contentBlocks(message).some((block) => {
      const rec = asRecord(block)
      return (
        rec?.type === 'toolCall'
        && typeof rec.name === 'string'
        && VALID_FOLD_TOOL_NAMES.has(rec.name)
        && typeof rec.id === 'string'
        && committedFoldToolCallIds.has(rec.id)
      )
    })
  }
  return false
}

/**
 * 估算消息投影总量是否仍低于窗口的 85%（包含系统提示与工具定义安全余量）。
 */
export function hasCompactionRoom(
  messages: readonly unknown[],
  window: number,
  estimateTokens: (text: string) => number = estimateLiveCompactTokens,
): boolean {
  if (!Number.isFinite(window) || window <= 0) return false
  const limit = 0.85 * window
  let tokens = Math.min(8000, Math.round(0.08 * window))
  for (const message of messages) {
    const rec = asRecord(message)
    const payload = rec ? (rec.content ?? message) : message
    let serialized = ''
    try {
      serialized = JSON.stringify(payload) ?? ''
    } catch {
      return false
    }
    tokens += estimateTokens(serialized)
    if (tokens >= limit) return false
  }
  return tokens < limit
}

/**
 * 识别“幽灵 length 阈值压缩”：末条 assistant 因 `length` 停轮，但思考与正文都极短，
 * 且估算投影总量仍低于 85% 窗口（未真正顶满上下文）。
 */
export function isPhantomLengthThreshold(
  messages: readonly unknown[],
  window: number,
  estimateTokens: (text: string) => number = estimateLiveCompactTokens,
): boolean {
  let lastAssistant: Record<string, unknown> | undefined
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const rec = asRecord(messages[i])
    if (rec?.role === 'assistant') {
      lastAssistant = rec
      break
    }
  }
  if (lastAssistant?.stopReason !== 'length') return false
  const blocks = contentBlocks(lastAssistant)
  const text = blocks
    .map((block) => asRecord(block))
    .filter((rec): rec is Record<string, unknown> => rec?.type === 'text' && typeof rec.text === 'string')
    .map((rec) => rec.text as string)
    .join('')
    .trim()
  const thinking = blocks
    .map((block) => asRecord(block))
    .filter((rec): rec is Record<string, unknown> => rec?.type === 'thinking' && typeof rec.thinking === 'string')
    .map((rec) => rec.thinking as string)
    .join('')
  return thinking.length < 1000 && text.length < 64 && hasCompactionRoom(messages, window, estimateTokens)
}
