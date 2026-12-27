/**
 * CompactionEngine：上下文摘要压缩核心。
 *
 * - findSafeCompactionCut：保留最近 keepRecentTokens，且硬性保证绝不拆散
 *   assistant(toolCall) 与其对应 toolResult；
 * - compactSession：调用网关生成结构化交接摘要并写入 session store 的 compaction 边界；
 * - 阈值判断与 CompactContext/溢出后的自动续跑提示词规划（上限 20 次）。
 */
import type { Api, Model } from '@earendil-works/pi-ai'
import type { KernelCompactionReason } from '../types/events.ts'
import type { PiAiGateway } from '../types/gateway.ts'
import type { KernelMessage, KernelUserMessage } from '../types/message.ts'
import type { SessionTreeEntry } from '../session/types.ts'
import { SessionTreeStore, validateToolCallPairing } from '../session/session-tree-store.ts'
import type { SessionCompactionEntry } from '../session/types.ts'

export type TokenEstimator = (text: string) => number

export const DEFAULT_COMPACTION_KEEP_RECENT_TOKENS = 20_000
export const DEFAULT_COMPACTION_RESERVE_TOKENS = 16_384
export const MAX_AUTOMATIC_COMPACTION_CONTINUATIONS = 20

/** 默认 token 估算：约 4 字符 / token。 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4)
}

export function estimateMessageTokens(
  message: KernelMessage,
  estimator: TokenEstimator = estimateTokens,
): number {
  try {
    return estimator(JSON.stringify(message))
  } catch {
    return estimator(typeof message.content === 'string' ? message.content : '')
  }
}

export function estimateMessagesTokens(
  messages: readonly KernelMessage[],
  estimator: TokenEstimator = estimateTokens,
): number {
  let total = 0
  for (const message of messages) {
    total += estimateMessageTokens(message, estimator)
  }
  return total
}

export interface CompactionCut {
  /** 安全切点：保留区间第一条目的 entry id。 */
  firstKeptEntryId: string
  /** 安全切点在 entries 中的下标。 */
  firstKeptEntryIndex: number
  /** 位于切点之前（被摘要）的条目 id 列表。 */
  summarizedEntryIds: string[]
  /** 切点及之后保留的条目 id 列表。 */
  keptEntryIds: string[]
  /** 被摘要区间的估算 token 数。 */
  tokensToCompact: number
  /** 保留区间的估算 token 数。 */
  keptTokens: number
}

function toolCallIdsOf(entry: SessionTreeEntry): string[] {
  if (entry.type !== 'message' || entry.message.role !== 'assistant') {
    return []
  }
  const ids: string[] = []
  for (const block of entry.message.content) {
    if (block.type === 'toolCall') {
      ids.push(block.id)
    }
  }
  return ids
}

function toolResultIdOf(entry: SessionTreeEntry): string | undefined {
  if (entry.type !== 'message' || entry.message.role !== 'toolResult') {
    return undefined
  }
  return entry.message.toolCallId
}

/**
 * 找到保留最近 keepRecentTokens 的安全压缩切点。
 *
 * 硬不变量：切点绝不落在 assistant(toolCall) 与其对应 toolResult 之间；
 * 若计算的候选切点命中 toolResult（或前缀 toolCall 与后缀 toolResult 交叉），
 * 则把切点向前移动到对应 assistant 条目，保证整组配对完整保留。
 */
export function findSafeCompactionCut(
  entries: readonly SessionTreeEntry[],
  keepRecentTokens: number,
  tokenEstimator: TokenEstimator = estimateTokens,
): CompactionCut | null {
  const messageEntries = entries
    .map((entry, index) => ({ entry, index }))
    .filter((item) => item.entry.type === 'message')
  if (messageEntries.length === 0) {
    return null
  }
  const entryTokens = (entry: SessionTreeEntry): number =>
    entry.type === 'message' ? estimateMessageTokens(entry.message, tokenEstimator) : 0

  const targetKeep = Math.max(0, keepRecentTokens)
  let candidateIndex: number
  if (targetKeep === 0) {
    candidateIndex = messageEntries[messageEntries.length - 1]?.index ?? entries.length
  } else {
    let accumulated = 0
    let selected = messageEntries[0]?.index ?? 0
    for (let i = messageEntries.length - 1; i >= 0; i--) {
      const item = messageEntries[i]
      if (!item) {
        continue
      }
      accumulated += entryTokens(item.entry)
      selected = item.index
      if (accumulated >= targetKeep) {
        break
      }
    }
    candidateIndex = selected
  }

  // 建立 toolCallId → 所在 assistant 条目下标
  const callOwner = new Map<string, number>()
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]
    if (!entry) {
      continue
    }
    for (const id of toolCallIdsOf(entry)) {
      if (!callOwner.has(id)) {
        callOwner.set(id, index)
      }
    }
  }

  // 不断将切点前移到配对 assistant，直到切点两侧不再出现 toolCall/toolResult 交叉
  for (let guard = 0; guard <= entries.length; guard++) {
    let moveTo: number | undefined
    const prefixToolCalls = new Set<string>()
    for (let index = 0; index < candidateIndex; index++) {
      const entry = entries[index]
      if (!entry) {
        continue
      }
      for (const id of toolCallIdsOf(entry)) {
        prefixToolCalls.add(id)
      }
    }
    for (let index = candidateIndex; index < entries.length; index++) {
      const entry = entries[index]
      if (!entry) {
        continue
      }
      const resultId = toolResultIdOf(entry)
      if (resultId === undefined) {
        continue
      }
      const owner = callOwner.get(resultId)
      const orphanFromPrefix = prefixToolCalls.has(resultId)
      if (orphanFromPrefix || (owner !== undefined && owner < candidateIndex)) {
        const ownerIndex = owner ?? 0
        if (ownerIndex < candidateIndex) {
          moveTo = moveTo === undefined ? ownerIndex : Math.min(moveTo, ownerIndex)
        }
      }
    }
    if (moveTo === undefined) {
      break
    }
    candidateIndex = moveTo
  }

  const firstKept = entries[candidateIndex]
  if (!firstKept) {
    return null
  }
  const summarizedEntryIds = entries.slice(0, candidateIndex).map((entry) => entry.id)
  const keptEntryIds = entries.slice(candidateIndex).map((entry) => entry.id)
  let tokensToCompact = 0
  for (let index = 0; index < candidateIndex; index++) {
    const entry = entries[index]
    if (entry) {
      tokensToCompact += entryTokens(entry)
    }
  }
  let keptTokens = 0
  for (let index = candidateIndex; index < entries.length; index++) {
    const entry = entries[index]
    if (entry) {
      keptTokens += entryTokens(entry)
    }
  }
  return {
    firstKeptEntryId: firstKept.id,
    firstKeptEntryIndex: candidateIndex,
    summarizedEntryIds,
    keptEntryIds,
    tokensToCompact,
    keptTokens,
  }
}

/** 判断当前上下文是否触发阈值压缩。 */
export function shouldTriggerThresholdCompaction(
  contextTokens: number,
  contextWindow: number,
  reserveTokens: number,
): boolean {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) {
    return false
  }
  if (!Number.isFinite(contextTokens) || contextTokens <= 0) {
    return false
  }
  const threshold = Math.max(0, contextWindow - Math.max(0, reserveTokens))
  return contextTokens >= threshold
}

export type CompactionNoopReason = 'empty' | 'too_small' | 'already_compacted'

export type CompactSessionResult =
  | {
      status: 'compacted'
      entry: SessionCompactionEntry
      summary: string
      tokensBefore: number
      tokensAfter: number
      keptEntryIds: string[]
    }
  | {
      status: 'noop'
      reason: CompactionNoopReason
    }

export interface CompactSessionOptions {
  store: SessionTreeStore
  gateway: Pick<PiAiGateway, 'complete'>
  model: Model<Api>
  reason: KernelCompactionReason
  keepRecentTokens?: number
  customInstructions?: string
  signal?: AbortSignal
  tokenEstimator?: TokenEstimator
  now?: () => number
}

const SUMMARY_SYSTEM_PROMPT = [
  '你是 Proma 的上下文压缩器。请将给定的历史对话压缩为一份结构化交接摘要，供后续模型无缝继续任务。',
  '摘要要求：',
  '1. 保留用户的原始目标、明确约束与禁止事项；',
  '2. 列出已完成的工作、验证过的结论与关键决策；',
  '3. 记录涉及的文件路径、命令与重要工具结果；',
  '4. 明确尚未完成/受阻的事项与下一步建议；',
  '5. 使用中文，专有名词/代码标识保留英文原文；不要编造未出现的事实。',
].join('\n')

function buildSummaryUserPrompt(customInstructions?: string): string {
  const extra = customInstructions?.trim()
  return [
    '请基于上文生成交接摘要，只输出摘要正文，不要调用工具。',
    ...(extra ? [`补充要求：${extra}`] : []),
  ].join('\n')
}

async function generateSummary(input: {
  gateway: Pick<PiAiGateway, 'complete'>
  model: Model<Api>
  messages: readonly KernelMessage[]
  customInstructions?: string
  signal?: AbortSignal
  now: () => number
}): Promise<string> {
  const now = input.now
  const instructionMessage: KernelUserMessage = {
    role: 'user',
    content: buildSummaryUserPrompt(input.customInstructions),
    timestamp: now(),
    uuid: `compaction-request:${now()}`,
  }
  const systemPrompt = input.customInstructions?.trim()
    ? `${SUMMARY_SYSTEM_PROMPT}\n补充要求：${input.customInstructions.trim()}`
    : SUMMARY_SYSTEM_PROMPT
  const response = await input.gateway.complete(
    input.model,
    {
      systemPrompt,
      messages: [...input.messages, instructionMessage],
    },
    {
      signal: input.signal,
      // 压缩摘要必须确定性收敛，不继承对话的采样温度
      temperature: 0.2,
    },
  )
  input.signal?.throwIfAborted()
  if (response.stopReason === 'error' || response.stopReason === 'aborted') {
    throw new Error(`生成压缩摘要失败：${response.errorMessage ?? response.stopReason}`)
  }
  const summary = response.content
    .filter((block): block is Extract<(typeof response.content)[number], { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
    .trim()
  if (summary.length === 0) {
    throw new Error('生成压缩摘要失败：模型返回空摘要')
  }
  return summary
}

/** 执行一次上下文压缩；上下文过小或已压缩时返回 noop 而不抛错。 */
export async function compactSession(
  options: CompactSessionOptions,
): Promise<CompactSessionResult> {
  const { store, gateway, model, reason } = options
  const estimator = options.tokenEstimator ?? estimateTokens
  options.signal?.throwIfAborted()

  const path = store.getBranch()
  const hasMessages = path.some((entry) => entry.type === 'message')
  if (!hasMessages) {
    return { status: 'noop', reason: 'empty' }
  }
  let latestCompactionIndex = -1
  for (let index = 0; index < path.length; index++) {
    if (path[index]?.type === 'compaction') {
      latestCompactionIndex = index
    }
  }
  if (latestCompactionIndex >= 0) {
    const hasNewMessages = path
      .slice(latestCompactionIndex + 1)
      .some((entry) => entry.type === 'message')
    if (!hasNewMessages) {
      return { status: 'noop', reason: 'already_compacted' }
    }
  }

  const keepRecentTokens = options.keepRecentTokens ?? DEFAULT_COMPACTION_KEEP_RECENT_TOKENS
  const cut = findSafeCompactionCut(path, keepRecentTokens, estimator)
  if (!cut || cut.summarizedEntryIds.length === 0 || cut.tokensToCompact <= 0) {
    return { status: 'noop', reason: 'too_small' }
  }

  const firstKeptEntry = store.getEntry(cut.firstKeptEntryId)
  if (!firstKeptEntry || firstKeptEntry.parentId === null) {
    return { status: 'noop', reason: 'too_small' }
  }
  const prefixProjection = store.buildProjection(firstKeptEntry.parentId)
  if (prefixProjection.messages.length === 0) {
    return { status: 'noop', reason: 'too_small' }
  }
  // 保险：若前缀投影出现未配对工具调用/结果，应停止并让调用方诊断而不是落坏边界
  const prefixPairing = validateToolCallPairing(prefixProjection.messages)
  if (!prefixPairing.ok && prefixProjection.messages.length > 0) {
    // 允许历史已有残片：仍不拒绝压缩，但确保切点本身未制造新孤儿（由 findSafeCompactionCut 保证）
    const boundary = store.buildProjection()
    const fullPairing = validateToolCallPairing(boundary.messages)
    if (fullPairing.orphanToolResultIds.length < prefixPairing.orphanToolResultIds.length) {
      throw new Error('安全压缩切点校验失败：压缩边界制造了新的孤儿 toolResult')
    }
  }

  const currentProjection = store.buildProjection()
  const tokensBefore = estimateMessagesTokens(currentProjection.messages, estimator)
  const now = options.now ?? (() => Date.now())
  options.signal?.throwIfAborted()
  const summary = await generateSummary({
    gateway,
    model,
    messages: prefixProjection.messages,
    ...(options.customInstructions !== undefined
      ? { customInstructions: options.customInstructions }
      : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    now,
  })
  options.signal?.throwIfAborted()

  const tokensAfter = cut.keptTokens + estimator(summary)
  const entry = store.appendCompaction({
    summary,
    firstKeptEntryId: cut.firstKeptEntryId,
    tokensBefore,
    estimatedTokensAfter: tokensAfter,
    reason,
  })
  return {
    status: 'compacted',
    entry,
    summary,
    tokensBefore,
    tokensAfter,
    keptEntryIds: cut.keptEntryIds,
  }
}

export type CompactionContinuationTrigger = 'overflow' | 'tool' | 'threshold'

export interface CompactionContinuationInput {
  /** 当前已发生的自动压缩续跑次数。 */
  continuationCount: number
  /** 触发来源。 */
  trigger: CompactionContinuationTrigger
  /** 可选覆盖上限（硬上限仍为 20）。 */
  maxContinuations?: number
  /** 最近生成的摘要（用于可选提示）。 */
  summary?: string
}

export interface CompactionContinuationPlan {
  shouldContinue: boolean
  prompt?: string
  reason?: 'max_continuations' | 'not_applicable'
  continuationNumber?: number
  maxContinuations: number
}

export const COMPACTION_CONTINUATION_PROMPT =
  '【系统续跑】上下文已压缩并保留关键交接摘要。请基于摘要与保留的近期记录继续完成原任务：不要重复已完成的工作，直接推进剩余步骤并验证结果；完成后简洁汇报实际状态。'

/** 规划 CompactContext / overflow 压缩后的自动续跑（含 20 次硬上限）。 */
export function planCompactionContinuation(
  input: CompactionContinuationInput,
): CompactionContinuationPlan {
  const configuredMax = input.maxContinuations ?? MAX_AUTOMATIC_COMPACTION_CONTINUATIONS
  const maxContinuations = Math.max(
    0,
    Math.min(MAX_AUTOMATIC_COMPACTION_CONTINUATIONS, Math.floor(configuredMax)),
  )
  if (input.trigger === 'threshold') {
    return { shouldContinue: false, reason: 'not_applicable', maxContinuations }
  }
  if (input.continuationCount >= maxContinuations) {
    return { shouldContinue: false, reason: 'max_continuations', maxContinuations }
  }
  return {
    shouldContinue: true,
    prompt: COMPACTION_CONTINUATION_PROMPT,
    continuationNumber: input.continuationCount + 1,
    maxContinuations,
  }
}

/** 状态化封装：便于宿主注入默认 gateway/model/estimator。 */
export class CompactionEngine {
  constructor(
    private readonly defaults: {
      gateway?: Pick<PiAiGateway, 'complete'>
      model?: Model<Api>
      tokenEstimator?: TokenEstimator
      keepRecentTokens?: number
    } = {},
  ) {}

  findSafeCompactionCut(
    entries: readonly SessionTreeEntry[],
    keepRecentTokens: number,
    tokenEstimator?: TokenEstimator,
  ): CompactionCut | null {
    return findSafeCompactionCut(entries, keepRecentTokens, tokenEstimator ?? this.defaults.tokenEstimator)
  }

  shouldTriggerThresholdCompaction(
    contextTokens: number,
    contextWindow: number,
    reserveTokens: number,
  ): boolean {
    return shouldTriggerThresholdCompaction(contextTokens, contextWindow, reserveTokens)
  }

  planCompactionContinuation(input: Omit<CompactionContinuationInput, 'maxContinuations'> & { maxContinuations?: number }): CompactionContinuationPlan {
    return planCompactionContinuation(input)
  }

  async compactSession(
    options: Omit<CompactSessionOptions, 'gateway' | 'model' | 'tokenEstimator' | 'keepRecentTokens'> & {
      gateway?: Pick<PiAiGateway, 'complete'>
      model?: Model<Api>
      tokenEstimator?: TokenEstimator
      keepRecentTokens?: number
    },
  ): Promise<CompactSessionResult> {
    const gateway = options.gateway ?? this.defaults.gateway
    const model = options.model ?? this.defaults.model
    if (!gateway || !model) {
      throw new Error('CompactionEngine 缺少 gateway 或 model')
    }
    return await compactSession({
      ...options,
      gateway,
      model,
      tokenEstimator: options.tokenEstimator ?? this.defaults.tokenEstimator,
      keepRecentTokens: options.keepRecentTokens ?? this.defaults.keepRecentTokens,
    })
  }
}
