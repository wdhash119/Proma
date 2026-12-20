/**
 * Live Compact L1 层压缩引擎：Observation Masking（大工具结果定向瘦身）。
 *
 * 设计目标（平衡 上下文保真度 × Prompt Cache 命中率 × 压缩率）：
 * 1. **100% 保留对话骨架**：绝不删除或改写任何 `user` 消息、`assistant` 文本/推理/`thinking`/工具调用、
 *    `compactionSummary` 或未信任 `custom_message` 边界——彻底规避卡片模仿、决策词误杀（unresolvedAssistantDecision）
 *    与时间线割裂；
 * 2. **只压缩陈旧的 `toolResult` 大载荷与过期历史图片**：保留最近 `keepRounds` 个工具轮原文与失败诊断，
 *    将更早的大工具输出替换为极简指针 + `spine_recall(ref=...)` 回溯入口，原内容全量归档进 RecallStore；
 * 3. **Cache ROI 门控**：在锯齿高水位触发或冷缓存窗口时按 FIFO 批量处理到低水位即止；若本次改写能省下的
 *    token 不足以覆盖破坏前缀缓存的重建成本，主动放弃本次微小改写，保护热缓存。
 */

import type { ContextEditEntryDraft, ProjectedSessionEntry } from '@earendil-works/pi-coding-agent'
import type { ImageContent } from '@earendil-works/pi-ai'
import { MARK, safeSliceEnd, safeSliceStart } from '@proma/live-compact'
import type { RecallItem } from '@proma/live-compact'

export const OBSERVATION_MASK_HEADER = '[Live Compact · 已归档工具输出]'
export const IMAGE_RELEASE_NOTE_PREFIX = '[Live Compact] 已释放 '
export const IMAGE_TOKEN_ESTIMATE = 1500

const FAILURE_INLINE_KEEP_TOKENS = 1800
const MIN_ENTRY_NET_SAVED_TOKENS = 200
const SMALL_WINDOW_BOUNDARY = 32_000
const FAILURE_LINE_PATTERN = /\b(?:error|exception|traceback|failed|fatal|panic|typeerror|syntaxerror|referenceerror|enoent|eacces|exit code)\b|错误|失败|异常/i

export interface EntryTokenBreakdown {
  total: number
  textTokens: number
  argTokens: number
  thinkingTokens: number
  imageCount: number
  imageTokens: number
}

export interface ObservationMaskingSpan {
  entryId: string
  toolCallId: string | null
  toolName: string
  originalTokens: number
  maskedTokens: number
  savedTokens: number
  releasedImages: number
  recalled: boolean
}

export interface ObservationMaskingPlanInput {
  projected: ProjectedSessionEntry[]
  hostTokens: number
  targetTokens: number
  urgentTokens: number
  contextWindow: number
  keepRounds: number
  keepImageRounds?: number
  isCacheCold: boolean
  protectedEntryIds?: ReadonlySet<string>
  untrustedBoundaryIds?: ReadonlySet<string>
  estimateTokens: (text: string) => number
  isToolFailure: (text: string, isError?: boolean) => boolean
  callCommand: (name: string, args: unknown) => string
  callFilePath: (args: unknown) => string
}

export type ObservationMaskingPlanResult =
  | {
      ok: true
      drafts: ContextEditEntryDraft[]
      recallItems: RecallItem[]
      spans: ObservationMaskingSpan[]
      savedTokens: number
      simulatedTokens: number
      invalidatedSuffixTokens: number
      frontierEntryId: string
      frontierToolCallId: string | null
    }
  | {
      ok: false
      reason: 'no_candidate' | 'insufficient_cache_roi'
      savedTokens: number
      minRequiredSaved: number
      invalidatedSuffixTokens: number
    }

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function contentBlocks(message: unknown): unknown[] {
  const content = asRecord(message)?.content
  return Array.isArray(content) ? content : []
}

function messageTextOnly(message: unknown): string {
  const content = asRecord(message)?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    const record = asRecord(block)
    if (record?.type === 'text' && typeof record.text === 'string') parts.push(record.text)
  }
  return parts.join('\n')
}

function serializeToolArgs(args: unknown): string {
  if (typeof args === 'string') return args
  if (args === undefined || args === null) return ''
  try {
    return JSON.stringify(args)
  } catch {
    return ''
  }
}

export function isObservationMaskedText(text: string): boolean {
  return text.trimStart().startsWith(OBSERVATION_MASK_HEADER)
}

function hasImageReleaseNote(text: string): boolean {
  return text.includes(IMAGE_RELEASE_NOTE_PREFIX)
}

/**
 * 统一估算单个投影条目的完整 token 占用：text + toolCall.arguments + thinking + image。
 * 解决只算 text 块导致大型 Write/Edit 入参或历史多模态截图被低估成 0 token 的缺陷。
 */
export function estimateProjectedEntryTokens(
  item: ProjectedSessionEntry,
  estimateTokens: (text: string) => number,
): EntryTokenBreakdown {
  let textTokens = 0
  let argTokens = 0
  let thinkingTokens = 0
  let imageCount = 0

  for (const message of item.messages) {
    const record = asRecord(message)
    if (!record) continue
    const content = record.content
    if (typeof content === 'string') {
      textTokens += estimateTokens(content)
      continue
    }
    if (!Array.isArray(content)) continue
    for (const block of content) {
      const view = asRecord(block)
      if (!view) continue
      if (view.type === 'text' && typeof view.text === 'string') {
        textTokens += estimateTokens(view.text)
      } else if (view.type === 'thinking' && typeof view.thinking === 'string') {
        thinkingTokens += estimateTokens(view.thinking)
      } else if (view.type === 'toolCall') {
        const serialized = serializeToolArgs(view.arguments)
        if (serialized.length > 0) argTokens += estimateTokens(serialized)
      } else if (view.type === 'image') {
        imageCount += 1
      }
    }
  }

  const imageTokens = imageCount * IMAGE_TOKEN_ESTIMATE
  return {
    total: textTokens + argTokens + thinkingTokens + imageTokens,
    textTokens,
    argTokens,
    thinkingTokens,
    imageCount,
    imageTokens,
  }
}

function extractEntryImages(item: ProjectedSessionEntry): ImageContent[] {
  const images: ImageContent[] = []
  for (const message of item.messages) {
    const record = asRecord(message)
    if (record?.role !== 'toolResult') continue
    for (const block of contentBlocks(message)) {
      const view = asRecord(block)
      if (view?.type !== 'image') continue
      if (typeof view.data !== 'string' || typeof view.mimeType !== 'string') continue
      images.push({ type: 'image', data: view.data, mimeType: view.mimeType })
    }
  }
  return images
}

interface CompletedToolRound {
  startIndex: number
  endIndex: number
}

function collectCompletedToolRounds(projected: ProjectedSessionEntry[]): CompletedToolRound[] {
  const rounds: CompletedToolRound[] = []
  let activeRound: { startIndex: number; endIndex: number; remainingIds: Set<string> } | null = null

  for (let i = 0; i < projected.length; i += 1) {
    const item = projected[i]
    const first = item?.messages[0]
    const firstRecord = asRecord(first)
    if (!firstRecord) continue
    const role = typeof firstRecord.role === 'string' ? firstRecord.role : ''

    if (role === 'assistant') {
      const callIds: string[] = []
      for (const block of contentBlocks(first)) {
        const view = asRecord(block)
        if (view?.type === 'toolCall' && typeof view.id === 'string') {
          callIds.push(view.id)
        }
      }
      if (callIds.length > 0) {
        if (activeRound) {
          rounds.push({ startIndex: activeRound.startIndex, endIndex: activeRound.endIndex })
        }
        activeRound = { startIndex: i, endIndex: i, remainingIds: new Set(callIds) }
      }
      continue
    }

    if (role === 'toolResult') {
      const callId = typeof firstRecord.toolCallId === 'string' ? firstRecord.toolCallId : ''
      if (activeRound && callId && activeRound.remainingIds.has(callId)) {
        activeRound.endIndex = i
        activeRound.remainingIds.delete(callId)
        if (activeRound.remainingIds.size === 0) {
          rounds.push({ startIndex: activeRound.startIndex, endIndex: activeRound.endIndex })
          activeRound = null
        }
      } else {
        if (activeRound) {
          activeRound.endIndex = i
        } else {
          rounds.push({ startIndex: i, endIndex: i })
        }
      }
    }
  }

  return rounds
}

function buildMaskPreviewLine(text: string): string {
  const lines = text.split(/\r?\n/)
  for (const raw of lines) {
    const trimmed = raw.trim()
    if (trimmed.length === 0) continue
    return trimmed.length > 160 ? `${safeSliceStart(trimmed, 157)}...` : trimmed
  }
  return '(empty)'
}

function buildFailureSummary(text: string): string {
  const lines = text.split(/\r?\n/)
  if (lines.length <= 14 && text.length <= 600) return text
  const pickedIndices = new Set<number>()
  for (let i = 0; i < Math.min(4, lines.length); i += 1) pickedIndices.add(i)
  let keyMatches = 0
  for (let i = 4; i < Math.max(4, lines.length - 8); i += 1) {
    if (FAILURE_LINE_PATTERN.test(lines[i] ?? '')) {
      pickedIndices.add(i)
      keyMatches += 1
      if (keyMatches >= 6) break
    }
  }
  for (let i = Math.max(0, lines.length - 8); i < lines.length; i += 1) pickedIndices.add(i)

  const sorted = Array.from(pickedIndices).sort((a, b) => a - b)
  const parts: string[] = []
  let prev = -1
  for (const idx of sorted) {
    if (prev >= 0 && idx > prev + 1) parts.push('...')
    parts.push(lines[idx] ?? '')
    prev = idx
  }
  const joined = parts.join('\n')
  if (joined.length <= 600) return joined
  const headPart = safeSliceStart(joined, 150)
  const tailPart = safeSliceEnd(joined, 600 - 150 - 5)
  return `${headPart}\n...\n${tailPart}`
}

function resolveBatchMinSavedTokens(contextWindow: number, isCacheCold: boolean): number {
  if (contextWindow < SMALL_WINDOW_BOUNDARY) return 200
  if (isCacheCold) return Math.max(1000, Math.round(contextWindow * 0.015))
  return Math.max(4000, Math.round(contextWindow * 0.04))
}

/**
 * 规划一次 L1 Observation Masking 批量压缩。
 */
export function planObservationMaskingBatch(input: ObservationMaskingPlanInput): ObservationMaskingPlanResult {
  const {
    projected,
    hostTokens,
    targetTokens,
    urgentTokens,
    contextWindow,
    keepRounds,
    keepImageRounds = 2,
    isCacheCold,
    protectedEntryIds,
    untrustedBoundaryIds,
    estimateTokens,
    isToolFailure,
    callCommand,
    callFilePath,
  } = input

  if (projected.length === 0) {
    return {
      ok: false,
      reason: 'no_candidate',
      savedTokens: 0,
      minRequiredSaved: resolveBatchMinSavedTokens(contextWindow, isCacheCold),
      invalidatedSuffixTokens: 0,
    }
  }

  const breakdowns = projected.map((item) => estimateProjectedEntryTokens(item, estimateTokens))
  const callIndex = new Map<string, { name: string; command: string; filePath: string }>()
  for (const item of projected) {
    for (const block of contentBlocks(item.messages[0])) {
      const view = asRecord(block)
      if (view?.type !== 'toolCall' || typeof view.id !== 'string') continue
      if (callIndex.has(view.id)) continue
      const name = typeof view.name === 'string' ? view.name : 'tool'
      callIndex.set(view.id, {
        name,
        command: callCommand(name, view.arguments),
        filePath: callFilePath(view.arguments),
      })
    }
  }

  const rounds = collectCompletedToolRounds(projected)
  const effectiveKeepRounds = Math.max(0, keepRounds)
  const protectedRoundStartIndex = effectiveKeepRounds === 0
    ? projected.length
    : rounds.length <= effectiveKeepRounds
      ? (rounds[0]?.startIndex ?? projected.length)
      : (rounds[rounds.length - effectiveKeepRounds]?.startIndex ?? projected.length)

  const effectiveKeepImageRounds = Math.max(0, keepImageRounds)
  const imageKeepStartIndex = effectiveKeepImageRounds === 0
    ? projected.length
    : rounds.length <= effectiveKeepImageRounds
      ? (rounds[0]?.startIndex ?? 0)
      : (rounds[rounds.length - effectiveKeepImageRounds]?.startIndex ?? 0)

  const minResultTokensToMask = contextWindow < SMALL_WINDOW_BOUNDARY
    ? 400
    : Math.max(500, Math.min(1200, Math.round(contextWindow * 0.005)))

  const drafts: ContextEditEntryDraft[] = []
  const recallItems: RecallItem[] = []
  const spans: ObservationMaskingSpan[] = []
  let firstEditedIndex = -1
  let totalSavedTokens = 0
  let simulatedTotal = hostTokens
  let frontierEntryId = ''
  let frontierToolCallId: string | null = null

  for (let i = 0; i < protectedRoundStartIndex; i += 1) {
    if (simulatedTotal <= targetTokens) break
    const item = projected[i]
    if (!item) continue
    const entryId = item.sourceEntry.id
    if (protectedEntryIds?.has(entryId)) continue
    if (untrustedBoundaryIds?.has(entryId)) continue
    if (i === projected.length - 1) continue

    const first = item.messages[0]
    const firstRecord = asRecord(first)
    if (firstRecord?.role !== 'toolResult') continue

    const text = item.messages.map((msg) => messageTextOnly(msg)).join('\n')
    const breakdown = breakdowns[i]!
    const images = extractEntryImages(item)
    const hasStaleImages = images.length > 0 && i < imageKeepStartIndex
    const alreadyMasked = isObservationMaskedText(text) || text.trimStart().startsWith(MARK)
    const callId = typeof firstRecord.toolCallId === 'string' ? firstRecord.toolCallId : null
    const call = callId ? callIndex.get(callId) : undefined
    const toolName = call?.name || (typeof firstRecord.toolName === 'string' ? firstRecord.toolName : 'tool')
    const targetDesc = call?.filePath || call?.command || ''
    const label = targetDesc ? `${toolName} "${targetDesc}"` : toolName
    const isError = firstRecord.isError === true
    const failed = isError || isToolFailure(text, isError)

    let replacementText: string | null = null
    let shouldArchive = false

    if (alreadyMasked) {
      if (!hasStaleImages) continue
      replacementText = hasImageReleaseNote(text)
        ? text
        : `${text}\n${IMAGE_RELEASE_NOTE_PREFIX}${images.length} 张历史图片以节省上下文。`
    } else if (failed && breakdown.textTokens <= FAILURE_INLINE_KEEP_TOKENS) {
      if (!hasStaleImages) continue
      replacementText = hasImageReleaseNote(text)
        ? text
        : `${text}\n${IMAGE_RELEASE_NOTE_PREFIX}${images.length} 张历史图片以节省上下文。`
    } else if (breakdown.textTokens >= minResultTokensToMask) {
      if (failed) {
        const summary = buildFailureSummary(text)
        const lines = [
          OBSERVATION_MASK_HEADER,
          `失败工具: ${label} | 原长: ${text.length} 字 (约 ${breakdown.textTokens} tokens)`,
          summary,
          `如需完整失败日志请调用 spine_recall(ref="${entryId}")。`,
        ]
        if (hasStaleImages) {
          lines.push(`${IMAGE_RELEASE_NOTE_PREFIX}${images.length} 张历史图片以节省上下文。`)
        }
        replacementText = lines.join('\n')
      } else {
        const lineCount = text.length === 0 ? 0 : text.split(/\r?\n/).length
        const preview = buildMaskPreviewLine(text)
        const lines = [
          OBSERVATION_MASK_HEADER,
          `工具: ${label} | 原长: ${text.length} 字 (约 ${breakdown.textTokens} tokens, ${lineCount} 行)`,
          `摘要: ${preview}`,
          `如需完整原文请调用 spine_recall(ref="${entryId}")，勿重复读取原文件。`,
        ]
        if (hasStaleImages) {
          lines.push(`${IMAGE_RELEASE_NOTE_PREFIX}${images.length} 张历史图片以节省上下文。`)
        }
        replacementText = lines.join('\n')
      }
      shouldArchive = text.length > 0
    } else if (hasStaleImages) {
      replacementText = hasImageReleaseNote(text)
        ? text
        : text.length > 0
          ? `${text}\n${IMAGE_RELEASE_NOTE_PREFIX}${images.length} 张历史图片以节省上下文。`
          : `${IMAGE_RELEASE_NOTE_PREFIX}${images.length} 张历史图片以节省上下文。`
    } else {
      continue
    }

    if (replacementText === null) continue
    const retainedImages = hasStaleImages ? [] : images
    const newTokens = estimateTokens(replacementText) + retainedImages.length * IMAGE_TOKEN_ESTIMATE
    const originalTokens = breakdown.total
    const saved = originalTokens - newTokens
    if (saved < MIN_ENTRY_NET_SAVED_TOKENS) continue

    if (firstEditedIndex < 0) firstEditedIndex = i
    if (shouldArchive) {
      recallItems.push({ id: entryId, label, text })
    }
    drafts.push({
      type: 'context_edit',
      targetId: entryId,
      replacement: {
        content: retainedImages.length > 0
          ? [{ type: 'text', text: replacementText }, ...retainedImages]
          : replacementText,
      },
    })
    spans.push({
      entryId,
      toolCallId: callId,
      toolName,
      originalTokens,
      maskedTokens: newTokens,
      savedTokens: saved,
      releasedImages: hasStaleImages ? images.length : 0,
      recalled: shouldArchive,
    })
    totalSavedTokens += saved
    simulatedTotal = Math.max(0, simulatedTotal - saved)
    frontierEntryId = entryId
    frontierToolCallId = callId
  }

  const minBatchSaved = resolveBatchMinSavedTokens(contextWindow, isCacheCold)
  if (drafts.length === 0 || firstEditedIndex < 0) {
    return {
      ok: false,
      reason: 'no_candidate',
      savedTokens: 0,
      minRequiredSaved: minBatchSaved,
      invalidatedSuffixTokens: 0,
    }
  }

  let invalidatedSuffixTokens = 0
  for (let i = firstEditedIndex; i < breakdowns.length; i += 1) {
    invalidatedSuffixTokens += breakdowns[i]?.total ?? 0
  }

  const ratioFloor = (!isCacheCold && hostTokens < urgentTokens)
    ? Math.round(invalidatedSuffixTokens * 0.15)
    : 0
  const minRequiredSaved = Math.max(minBatchSaved, ratioFloor)

  if (totalSavedTokens < minRequiredSaved) {
    return {
      ok: false,
      reason: 'insufficient_cache_roi',
      savedTokens: totalSavedTokens,
      minRequiredSaved,
      invalidatedSuffixTokens,
    }
  }

  return {
    ok: true,
    drafts,
    recallItems,
    spans,
    savedTokens: totalSavedTokens,
    simulatedTokens: simulatedTotal,
    invalidatedSuffixTokens,
    frontierEntryId,
    frontierToolCallId,
  }
}
