/**
 * Live Compact 精简单核 Pi inline extension（P2 统一三层架构收敛版）。
 *
 * 三层统一职责（全部复用单一 `PenroSessionRuntime` 与 `@proma/live-compact`）：
 * - L1（`tool_result`）：统一 Penro 定价的 `tryIngressOffload`（含 structuredContent、safeSlice、append-only-pressure 与图片保留）；
 * - L2（`turn_end`）：`appendOnlyReason` → 官方压缩冷却 → `selectLocalCuts` 自适应用户任务护栏单 toolResult 裁剪
 *   → 原子写入 `LiveCompactRecallStore`（继承 `ingress:` 指针）→ 登记 pending 等待下次投影确认回灌；
 * - L3（`context` + `spine_recall(action='read'|'find'|'fold')` + `turn_end`）：阶段折叠评估、入队与落地（优先于 L2）；
 * - L4（`session_before_compact` + `session_compact`）：`deferStaleThreshold` / `phantomLengthThreshold` 守卫，
 *   并在放行原生压缩前把原始分支消息原子备份为 `official:<id>` 供 `spine_recall` / `fold:index` 精确回读。
 *
 * 输出触顶恢复（PORTING #47）已抽离至独立的 `pi-output-recovery-extension.ts`。
 */

import { randomUUID } from 'node:crypto'
import type {
  KernelMessage,
  KernelToolDefinition,
  KernelToolResult,
  KernelContext,
  SessionProjection,
} from '@proma/agent-kernel'
import { defineKernelTool } from '@proma/agent-kernel'
import type { KernelModel } from './kernel-model-registry'
import { PI_LIVE_COMPACT_NATIVE_THRESHOLD_RATIO, type LiveCompactMode, type LiveCompactSessionState } from '@proma/shared'
import { Type } from 'typebox'
import {
  CHUNK_MIN,
  createOfficialCompactionTracker,
  groupsOf,
  inCooldownWindow,
  isLocalCutCard,
  resolvePressureTokens,
  resolveStartTokens,
  selectLocalCuts,
  textOf,
  type FoldChange,
  type LocalCutEntry,
  type PenroPreset,
  type RecallItem,
} from '@proma/live-compact'
import { estimateLiveCompactTokens } from './live-compact-token-estimator'
import {
  LiveCompactRecallStore,
  recallFailureEventReason,
  recallStoreResult,
} from './live-compact-recall-store'
import { tryIngressOffload } from './live-compact-ingress'
import { appendOnlyReason, type AppendOnlyGuardMode } from './live-compact-route'
import {
  computeCompactionRoom,
  type CompactionSettingsLike,
  isPhantomLengthThreshold,
  shouldDeferStaleThresholdCompaction,
} from './live-compact-compaction-guard'
import { PenroSessionRuntime } from './live-compact-penro-fold'
import { appendLiveCompactEvent } from '../live-compact-events'

type JsonValue = unknown
type AgentMessage = KernelMessage
type ProjectedSessionEntry = SessionProjection['entries'][number]
export interface ContextEditEntryDraft {
  type?: 'context_edit'
  targetId: string
  replacement: { content: unknown }
}
export interface KernelExtensionContext {
  cwd: string
  mode: string
  hasUI: boolean
  sessionManager: {
    getSessionFile(): string | undefined
    buildSessionProjection(): SessionProjection
    buildSessionContext(): KernelContext
    appendContextEdit(targetId: string, replacement: unknown): unknown
  }
  model?: KernelModel
  modelRegistry?: unknown
  getContextUsage?: () => { tokens?: number | null; contextWindow?: number } | undefined
}
export type ExtensionContext = KernelExtensionContext
export type ExtensionToolContext = KernelExtensionContext
export interface KernelExtensionEventMap {
  session_start: unknown
  agent_start: unknown
  before_provider_request: { type: 'before_provider_request'; payload: unknown }
  context: { type: 'context'; systemPrompt?: string; messages: KernelMessage[] }
  tool_result: {
    type: 'tool_result'
    toolCallId: string
    toolName: string
    parentToolCallId?: string
    input?: Record<string, unknown>
    content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>
    structuredContent?: unknown
    details?: Record<string, unknown>
    isError: boolean
  }
  session_before_compact: SessionBeforeCompactEvent
  session_compact: unknown
  turn_end: KernelTurnEndEvent
}
export interface SessionBeforeCompactEvent {
  reason?: string
  branchEntries?: readonly unknown[]
}

export interface KernelTurnEndEvent {
  type: 'turn_end'
  turnIndex: number
  message: KernelMessage
  messageEntryId: string
  toolResultEntryIds: string[]
  toolResults?: KernelMessage[]
  outcome: 'completed' | 'error' | 'aborted'
  context: { contextEntries: ProjectedSessionEntry[]; messages: KernelMessage[] }
}
export interface KernelExtensionAPI {
  on<K extends keyof KernelExtensionEventMap>(
    eventName: K,
    handler: (event: KernelExtensionEventMap[K], ctx: ExtensionContext) => unknown,
  ): unknown
  registerTool(tool: KernelToolDefinition): void
  getSettings?: () => unknown
}
export interface KernelLiveCompactOptions extends LiveCompactExtensionOptions {
  getToolContext?: () => ExtensionToolContext
}

const DEFAULT_COLD_CACHE_TTL_MS = 5 * 60 * 1000
const DEFAULT_CONTEXT_WINDOW_FALLBACK = 200_000
const LIVE_COMPACT_OPERATION = 'live_compact'

type LiveCompactEventFields = Record<string, string | number | boolean | undefined>

interface LiveCompactCutSpanRecord {
  cardEntryId: string
  omittedEntryIds: string[]
  spanTokens: number
  cardTokens: number
  savedTokens: number
  recallRefs: string[]
  pointerOnly: boolean
  turn: number | null
  mergedImageCount?: number
}

export interface LiveCompactCutRecord {
  sessionId: string
  engine: string
  engineSource: string
  hostTokens: number
  simulatedTokens: number
  savedTokens: number
  drain: boolean
  spans: LiveCompactCutSpanRecord[]
  at: number
  mode?: LiveCompactMode
  cacheCold?: boolean
  cacheReadTokens?: number
  invalidatedSuffixTokens?: number
  preRequest?: boolean
}

export interface LiveCompactColdSession {
  sessionManager: {
    getSessionFile(): string | undefined
    buildSessionProjection(): { entries: ProjectedSessionEntry[]; messages: AgentMessage[] }
    buildSessionContext(): { messages: AgentMessage[] }
    appendContextEdit(targetId: string, replacement: ContextEditEntryDraft['replacement']): unknown
  }
  agent: {
    state: { messages: AgentMessage[] }
  }
  model?: ExtensionContext['model']
  modelRegistry?: ExtensionContext['modelRegistry']
  _refreshFinalizedContext?: () => void
}

export interface LiveCompactRuntimeController {
  runColdCachePreCompaction(session: LiveCompactColdSession): Promise<boolean>
}

export interface LiveCompactExtensionOptions {
  /** 会话主开关（全局开启且会话未禁用）。 */
  isEnabled: () => boolean
  /** 静态冻结标志：true 时暂停新增压缩但保活 spine_recall。 */
  frozen?: boolean
  /** 动态冻结查询：优先于静态 `frozen`，便于运行中热切换 Freeze/Unfreeze。 */
  isFrozen?: () => boolean
  sessionId: string
  recallStore?: LiveCompactRecallStore
  /** 生效模式（缺省 'fusion'）。 */
  mode?: LiveCompactMode
  /** L1 入站预归档开关（缺省 true）。 */
  ingressOffload?: boolean
  /** L2 自适应局部裁剪开关（缺省 true）。 */
  localCut?: boolean
  /** L3 阶段折叠开关（缺省 true）。 */
  stageFold?: boolean
  penroPreset?: PenroPreset
  foldConservatism?: 'auto' | 'light' | number
  activeWorkHysteresis?: number
  appendOnlyGuard?: AppendOnlyGuardMode
  contextWindow?: number
  cooldownMs?: number
  coldCacheTtlMs?: number
  onCut?: (record: LiveCompactCutRecord) => void
  now?: () => number
  estimateTokens?: (text: string) => number
  eventsPath?: string
  resumeState?: LiveCompactSessionState
  onStateChange?: (state: LiveCompactSessionState) => void
  onReady?: (controller: LiveCompactRuntimeController) => void
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function readSessionFile(ctx: ExtensionContext): string | undefined {
  try {
    return ctx.sessionManager.getSessionFile()
  } catch {
    return undefined
  }
}

function readPiSettings(pi: KernelExtensionAPI): CompactionSettingsLike | undefined {
  try {
    if (typeof pi.getSettings !== 'function') return undefined
    return pi.getSettings() as CompactionSettingsLike
  } catch {
    return undefined
  }
}

function readContextUsage(ctx: ExtensionContext): { tokens?: number | null; contextWindow?: number } | undefined {
  try {
    return ctx.getContextUsage?.()
  } catch {
    return undefined
  }
}

function latestOfficialCompactionInProjection(projected: readonly ProjectedSessionEntry[]): { id: string; time: number } | null {
  for (let index = projected.length - 1; index >= 0; index -= 1) {
    const source = projected[index]?.sourceEntry
    if (source?.type === 'compaction') {
      return { id: source.id, time: source.timestamp }
    }
  }
  return null
}

function toLocalCutEntries(projected: ProjectedSessionEntry[]): LocalCutEntry[] {
  const out: LocalCutEntry[] = []
  for (const item of projected) {
    const first = item.messages[0]
    if (!first) continue
    out.push({
      sourceId: item.sourceEntry.id,
      message: first as LocalCutEntry['message'],
    })
  }
  return out
}

function injectAnthropicFrontierCacheBreakpoint(
  payload: Record<string, unknown>,
  frontierToolCallId: string | undefined,
): Record<string, unknown> | undefined {
  let existingBreakpoints = 0
  let template: Record<string, unknown> | undefined

  const countFromBlocks = (blocks: unknown): void => {
    if (!Array.isArray(blocks)) return
    for (const block of blocks) {
      const rec = asRecord(block)
      const cc = asRecord(rec?.cache_control)
      if (cc) {
        existingBreakpoints += 1
        template = cc
      }
    }
  }

  countFromBlocks(payload.system)
  if (Array.isArray(payload.tools)) {
    for (const tool of payload.tools) countFromBlocks([tool])
  }
  const messages = payload.messages as unknown[]
  for (const msg of messages) countFromBlocks(asRecord(msg)?.content)

  // Anthropic 硬上限 4 个 cache_control 断点：已用满时绝不超限。
  if (existingBreakpoints >= 4) return undefined
  const cacheControl = template ? { ...template } : { type: 'ephemeral' }

  for (let msgIdx = messages.length - 2; msgIdx >= 1; msgIdx -= 1) {
    const msgRec = asRecord(messages[msgIdx])
    if (msgRec?.role !== 'user' || !Array.isArray(msgRec.content)) continue
    const blocks = msgRec.content as unknown[]
    for (let blockIdx = blocks.length - 1; blockIdx >= 0; blockIdx -= 1) {
      const blockRec = asRecord(blocks[blockIdx])
      if (!blockRec || blockRec.type !== 'tool_result' || blockRec.cache_control) continue
      const matchesId = frontierToolCallId !== undefined && blockRec.tool_use_id === frontierToolCallId
      if (!matchesId && !isLocalCutCard(blockRec.content)) continue

      const nextBlocks = [...blocks]
      nextBlocks[blockIdx] = { ...blockRec, cache_control: cacheControl }
      const nextMessages = [...messages]
      nextMessages[msgIdx] = { ...msgRec, content: nextBlocks }
      return { ...payload, messages: nextMessages }
    }
  }
  return undefined
}

function buildOfficialBackupId(branchEntries: readonly unknown[], nowMs: number): string {
  for (let i = branchEntries.length - 1; i >= 0; i -= 1) {
    const rec = asRecord(branchEntries[i])
    const id = typeof rec?.id === 'string' && rec.id.length > 0 ? rec.id : undefined
    if (id) {
      const clean = id.replace(/[^a-zA-Z0-9_-]/g, '').slice(-12)
      if (clean.length > 0) return clean
    }
  }
  return `${nowMs.toString(36)}-${randomUUID().slice(0, 6)}`
}

function resolveAdaptiveLocalCutBounds(contextWindow: number): {
  startTokens: number
  pressureTokens: number
  bigGateTokens: number
} {
  const startTokens = resolveStartTokens(contextWindow)
  const pressureTokens = resolvePressureTokens(contextWindow, startTokens)
  const bigGateTokens = Math.max(
    startTokens,
    Math.floor(contextWindow * PI_LIVE_COMPACT_NATIVE_THRESHOLD_RATIO),
  )
  return { startTokens, pressureTokens, bigGateTokens }
}

export function createLiveCompactExtension(
  options: KernelLiveCompactOptions,
): (pi: KernelExtensionAPI) => void {
  const now = options.now ?? (() => Date.now())
  const estimate = options.estimateTokens ?? ((text: string): number => estimateLiveCompactTokens(text))
  const mode: LiveCompactMode = options.mode ?? 'fusion'
  const ingressEnabled = options.ingressOffload ?? (mode === 'fusion' || mode === 'pure_penro' || mode === 'local_only')
  const localCutEnabled = options.localCut ?? (mode === 'fusion' || mode === 'local_only')
  const stageFoldEnabled = options.stageFold ?? (mode === 'fusion' || mode === 'pure_penro')
  const cooldownMs = Math.max(0, options.cooldownMs ?? 0)
  const contextWindow = Math.max(1, Math.round(options.contextWindow ?? DEFAULT_CONTEXT_WINDOW_FALLBACK))
  const coldCacheTtlMs = Math.max(0, options.coldCacheTtlMs ?? DEFAULT_COLD_CACHE_TTL_MS)

  const isActive = (): boolean => {
    if (!options.isEnabled()) return false
    return options.isFrozen ? !options.isFrozen() : options.frozen !== true
  }

  const emit = (event: string, fields: LiveCompactEventFields = {}): void => {
    const record = { event, sessionId: options.sessionId, ...fields }
    console.log('[live-compact] ' + JSON.stringify(record))
    if (!options.eventsPath) return
    appendLiveCompactEvent(options.eventsPath, {
      at: new Date(now()).toISOString(),
      ...record,
    })
  }

  return (pi: KernelExtensionAPI) => {
    const resumeState = options.resumeState
    let lastLlmActivityAt = typeof resumeState?.lastLlmActivityAt === 'number' ? resumeState.lastLlmActivityAt : undefined
    let lastCacheReadTokens = typeof resumeState?.lastCacheReadTokens === 'number' ? resumeState.lastCacheReadTokens : undefined
    let lastHostTokens = typeof resumeState?.lastHostTokens === 'number' ? resumeState.lastHostTokens : undefined
    let lastOfficialCompactionId = resumeState?.lastOfficialCompactionId
    let lastOfficialCompactionAt = resumeState?.lastOfficialCompactionAt
    let lastCompactedFrontierEntryId = resumeState?.lastCompactedFrontierEntryId
    let lastCompactedFrontierToolCallId = resumeState?.lastCompactedFrontierToolCallId
    let hasActiveRecallHistory = resumeState?.hasActiveRecallHistory === true
    let recallStepCounter = typeof resumeState?.recallStep === 'number' && Number.isFinite(resumeState.recallStep) && resumeState.recallStep >= 0
      ? Math.floor(resumeState.recallStep)
      : 0
    let sessionCompactCounted = false
    const pendingIngressRefs = new Map<string, number>()
    if (resumeState?.pendingIngress && typeof resumeState.pendingIngress === 'object') {
      for (const [ref, step] of Object.entries(resumeState.pendingIngress).slice(0, 256)) {
        if (ref.startsWith('ingress:') && typeof step === 'number' && Number.isFinite(step) && step >= 0) {
          pendingIngressRefs.set(ref, Math.floor(step))
        }
      }
    }

    const compactionTracker = createOfficialCompactionTracker()
    if (lastOfficialCompactionId) {
      compactionTracker.observe({ id: lastOfficialCompactionId, time: lastOfficialCompactionAt ?? 0 })
    } else if (lastLlmActivityAt !== undefined) {
      compactionTracker.observe(null)
    }

    const store = options.recallStore ?? new LiveCompactRecallStore()
    const penro = new PenroSessionRuntime(
      {
        stageFold: stageFoldEnabled,
        penroPreset: options.penroPreset ?? 'latest',
        foldConservatism: options.foldConservatism ?? 'auto',
        activeWorkHysteresis: options.activeWorkHysteresis,
        mode,
        contextWindow,
      },
      store,
      emit,
      resumeState?.penro,
    )

    let lastEmittedStateJson = ''
    const emitStateChange = (): void => {
      if (!options.onStateChange) return
      const penroState = penro.snapshot()
      const snapshot: LiveCompactSessionState = {
        ...(lastOfficialCompactionId !== undefined ? { lastOfficialCompactionId } : {}),
        ...(lastOfficialCompactionAt !== undefined ? { lastOfficialCompactionAt } : {}),
        ...(lastLlmActivityAt !== undefined ? { lastLlmActivityAt } : {}),
        ...(lastCacheReadTokens !== undefined ? { lastCacheReadTokens } : {}),
        ...(lastHostTokens !== undefined ? { lastHostTokens } : {}),
        ...(lastCompactedFrontierEntryId !== undefined ? { lastCompactedFrontierEntryId } : {}),
        ...(lastCompactedFrontierToolCallId !== undefined ? { lastCompactedFrontierToolCallId } : {}),
        ...(hasActiveRecallHistory ? { hasActiveRecallHistory: true } : {}),
        ...(recallStepCounter > 0 ? { recallStep: recallStepCounter } : {}),
        ...(pendingIngressRefs.size > 0 ? { pendingIngress: Object.fromEntries(pendingIngressRefs) } : {}),
        ...(penroState ? { penro: penroState } : {}),
      }
      const json = JSON.stringify(snapshot)
      if (json === lastEmittedStateJson) return
      lastEmittedStateJson = json
      options.onStateChange(snapshot)
    }

    const bindStoreForFile = (sessionFile: string | undefined): void => {
      try {
        store.bind(sessionFile)
        if (store.size > 0) hasActiveRecallHistory = true
      } catch {
        // 存档绑定失败不能影响回合
      }
    }
    const bindStore = (ctx: ExtensionContext): void => bindStoreForFile(readSessionFile(ctx))

    const runLocalCutPass = (params: {
      projected: ProjectedSessionEntry[]
      hostTotal: number
      isCacheCold: boolean
      cacheReadTokens: number | undefined
      protectedEntryIds?: ReadonlySet<string>
      preRequest?: boolean
      modelId?: string
      resolvedWindow: number
    }): { drafts: ContextEditEntryDraft[]; simulatedTotal: number } => {
      const { startTokens, pressureTokens, bigGateTokens } = resolveAdaptiveLocalCutBounds(params.resolvedWindow)
      const candidates = selectLocalCuts(toLocalCutEntries(params.projected), {
        totalTokens: params.hostTotal,
        contextWindow: params.resolvedWindow,
        startTokens,
        pressureTokens,
        bigGate: bigGateTokens,
        chunkMin: CHUNK_MIN,
        excluded: params.protectedEntryIds,
        estimateTokens: estimate,
        recallEnabled: true,
      })

      if (candidates.length === 0) {
        emit('skip', {
          reason: 'no_candidate',
          mode,
          hostTokens: params.hostTotal,
          cacheCold: params.isCacheCold,
          ...(params.preRequest ? { phase: 'cold_cache_pre_request' } : {}),
        })
        return { drafts: [], simulatedTotal: params.hostTotal }
      }

      // 仅对未继承 ingress: 指针的新条目执行原子归档；失败时 fail-open 放弃本批。
      const recallItems: RecallItem[] = candidates
        .filter((cut) => !cut.ingressRef && cut.text.length > 0)
        .map((cut) => ({
          id: cut.targetId,
          label: cut.toolName || 'tool',
          text: cut.text,
        }))
      if (recallItems.length > 0) {
        const archived = store.putMany(recallItems)
        if (!archived.ok) {
          emit('skip', {
            reason: recallFailureEventReason(archived.reason),
            mode,
            ...(archived.detail ? { detail: archived.detail } : {}),
          })
          return { drafts: [], simulatedTotal: params.hostTotal }
        }
        hasActiveRecallHistory = true
      }

      const drafts: ContextEditEntryDraft[] = candidates.map((cut) => ({
        type: 'context_edit',
        targetId: cut.targetId,
        replacement: { content: cut.replacementContent },
      }))
      const totalSaved = candidates.reduce((sum, cut) => sum + cut.savedTokens, 0)
      const simulatedTotal = Math.max(0, params.hostTotal - totalSaved)
      const last = candidates[candidates.length - 1]
      if (last) {
        lastCompactedFrontierEntryId = last.targetId
        if (last.toolCallId) lastCompactedFrontierToolCallId = last.toolCallId
      }
      hasActiveRecallHistory = true

      // 登记 pending：下次投影确认生效后才扣减 Penro 租金与计数。
      penro.registerPendingLocalPrunes(candidates)
      penro.setTelemetryMeta({
        activeTokens: simulatedTotal,
        contextWindow: params.resolvedWindow,
        mode,
      })
      emitStateChange()

      const spans: LiveCompactCutSpanRecord[] = candidates.map((cut) => ({
        cardEntryId: cut.targetId,
        omittedEntryIds: [],
        spanTokens: cut.tokens,
        cardTokens: cut.cardTokens,
        savedTokens: cut.savedTokens,
        recallRefs: [cut.ingressRef ?? cut.targetId],
        pointerOnly: cut.pointer,
        turn: null,
        ...(cut.images.length > 0 ? { mergedImageCount: cut.images.length } : {}),
      }))

      if (options.onCut) {
        options.onCut({
          sessionId: options.sessionId,
          engine: 'penro',
          engineSource: 'unified',
          hostTokens: params.hostTotal,
          simulatedTokens: simulatedTotal,
          savedTokens: totalSaved,
          drain: params.hostTotal >= pressureTokens,
          spans,
          at: now(),
          mode,
          cacheCold: params.isCacheCold,
          cacheReadTokens: params.cacheReadTokens,
          ...(params.preRequest ? { preRequest: true } : {}),
        })
      }
      emit('cut', {
        hostTokens: params.hostTotal,
        simulatedTokens: simulatedTotal,
        savedTokens: totalSaved,
        cuts: candidates.length,
        mode,
        cacheCold: params.isCacheCold,
        cacheReadTokens: params.cacheReadTokens,
        modelId: params.modelId,
        ...(params.preRequest ? { phase: 'cold_cache_pre_request' } : {}),
      })
      return { drafts, simulatedTotal }
    }

    pi.on('session_start', (_event, ctx) => {
      bindStore(ctx)
    })

    pi.on('agent_start', () => {
      penro.onUserTurn()
      emitStateChange()
    })

    // Anthropic 次级 cache_control 断点：锁住已压缩边界前的前缀缓存。
    pi.on('before_provider_request', (event, ctx) => {
      if (ctx.model?.api !== 'anthropic-messages') return undefined
      if (!lastCompactedFrontierToolCallId && !hasActiveRecallHistory) return undefined
      const payload = asRecord(event.payload)
      if (!payload || !Array.isArray(payload.messages) || payload.messages.length < 4) return undefined
      return injectAnthropicFrontierCacheBreakpoint(payload, lastCompactedFrontierToolCallId)
    })

    // ---- L3：请求前确认 pending 局部裁剪 + 评估 Penro 阶段折叠 notice ----
    pi.on('context', (event, ctx) => {
      if (!isActive()) return undefined
      try {
        bindStore(ctx)
        const projected = ctx.sessionManager.buildSessionProjection().entries
        if (projected.length === 0) return undefined
        const resolvedWindow = ctx.model?.contextWindow ?? readContextUsage(ctx)?.contextWindow ?? contextWindow
        penro.reconcile(projected, ctx.model, ctx.model?.id)
        const guardReason = appendOnlyReason(
          options.appendOnlyGuard ?? 'auto',
          ctx.model,
          [...projected.flatMap((entry) => entry.messages), ...(event.messages ?? [])],
        )
        const usage = readContextUsage(ctx)
        const latest = typeof usage?.tokens === 'number' && Number.isFinite(usage.tokens)
          ? usage.tokens
          : projected.reduce(
              (sum, entry) => sum + entry.messages.reduce(
                (s, m) => s + estimate(textOf((m as { content?: unknown }).content)),
                0,
              ),
              0,
            )
        penro.setTelemetryMeta({
          activeTokens: latest,
          contextWindow: resolvedWindow,
          appendOnlyReason: guardReason ?? null,
          mode,
        })
        if (!penro.enabled) {
          emitStateChange()
          return undefined
        }
        if (guardReason) {
          penro.invalidateGrant()
          emitStateChange()
          emit('skip', { reason: 'append_only_guard', detail: guardReason })
          return undefined
        }
        const notice = penro.prepareNotice(projected, latest, ctx.model, ctx.model?.id)
        emitStateChange()
        if (!notice) return undefined
        return {
          messages: [
            ...(event.messages ?? []),
            { role: 'user', content: [{ type: 'text' as const, text: notice }], timestamp: Date.now() } as AgentMessage,
          ],
        }
      } catch (error) {
        penro.invalidateGrant()
        emit('skip', { reason: 'fold_notice_failed', error: error instanceof Error ? error.name : typeof error })
        return undefined
      }
    })

    // ---- L1：入站大工具结果动态预归档 ----
    pi.on('tool_result', (event, ctx) => {
      penro.expireOffloads()
      if (!isActive() || !ingressEnabled || process.env.SPINE_INGRESS_OFFLOAD === '0') {
        return undefined
      }
      bindStore(ctx)
      const idleMs = lastLlmActivityAt !== undefined ? Math.max(0, now() - lastLlmActivityAt) : 0
      const isCacheCold = lastLlmActivityAt !== undefined && idleMs >= coldCacheTtlMs
      const compactionRoomTokens = computeCompactionRoom(
        ctx.model,
        readPiSettings(pi),
        readContextUsage(ctx),
      )
      const singleText = event.content.length === 1 && event.content[0]?.type === 'text'
        ? event.content[0].text
        : undefined
      let appendOnlyGuarded = false
      if (compactionRoomTokens > 0 && singleText !== undefined && Math.ceil(singleText.length / 4) >= compactionRoomTokens) {
        const guardMode = options.appendOnlyGuard ?? 'auto'
        if (guardMode === 'on') {
          appendOnlyGuarded = true
        } else if (guardMode === 'auto') {
          try {
            const projected = ctx.sessionManager.buildSessionProjection().entries
            appendOnlyGuarded = appendOnlyReason(
              'auto',
              ctx.model,
              projected.flatMap((entry) => entry.messages),
            ) !== undefined
          } catch {
            appendOnlyGuarded = false
          }
        }
      }

      const policy = penro.getPolicy(ctx.model, ctx.model?.id)
      const res = tryIngressOffload({
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        parentToolCallId: event.parentToolCallId,
        args: event.input,
        content: event.content,
        structuredContent: event.structuredContent,
        details: asRecord(event.details),
        isError: event.isError,
        enabled: true,
        isCacheCold,
        latestTokens: lastHostTokens ?? 0,
        modelId: ctx.model?.id,
        modelCost: ctx.model?.cost,
        sidecarPath: store.sidecarPath,
        appendOnlyGuarded,
        penroPreset: options.penroPreset ?? 'latest',
        compactionRoomTokens,
        policy,
        store,
        estimateTokens: estimate,
      })
      if (!res.offloaded) return undefined

      hasActiveRecallHistory = true
      pendingIngressRefs.set(res.ref, recallStepCounter)
      const fileArg = typeof event.input?.file_path === 'string'
        ? event.input.file_path
        : typeof event.input?.path === 'string'
          ? event.input.path
          : undefined
      penro.recordIngressOffload(res.ref, res.savedTokens, fileArg)
      emitStateChange()
      emit('ingress_offload', {
        toolName: event.toolName,
        ref: res.ref,
        originalTokens: res.originalTokens,
        previewTokens: res.previewTokens,
        savedTokens: res.savedTokens,
        thresholdTokens: res.thresholdTokens,
        qOffload: res.qOffload,
        cacheCold: isCacheCold,
        ...(res.reason ? { reason: res.reason } : {}),
      })
      return {
        content: res.content,
        ...(res.structuredContent !== undefined ? { structuredContent: res.structuredContent as JsonValue } : {}),
      }
    })

    // ---- L4：过时 threshold / 幽灵 length 守卫 + 原生压缩前 official:<id> 无损备份 ----
    pi.on('session_before_compact', (event, ctx) => {
      if (isActive() && event.reason === 'threshold') {
        if (shouldDeferStaleThresholdCompaction(event, penro.committedFoldCallIds)) {
          emit('skip', { reason: 'defer_stale_threshold' })
          return { cancel: true }
        }
        let messages: readonly unknown[] = []
        try {
          messages = ctx.sessionManager.buildSessionProjection().messages
        } catch {
          messages = (event.branchEntries ?? [])
            .map((entry) => asRecord(entry)?.message)
            .filter((message) => message !== undefined)
        }
        const usageWindow = readContextUsage(ctx)?.contextWindow
        const resolvedWindow = ctx.model?.contextWindow ?? usageWindow ?? contextWindow
        if (
          typeof resolvedWindow === 'number'
          && Number.isSafeInteger(resolvedWindow)
          && resolvedWindow > 0
          && isPhantomLengthThreshold(messages, resolvedWindow, estimate)
        ) {
          emit('skip', { reason: 'phantom_length_threshold' })
          return { cancel: true }
        }
      }

      // 放行原生压缩前：原子备份即将被压缩的原始分支消息，失败 fail-open 绝不阻塞原生压缩。
      try {
        bindStore(ctx)
        const branchEntries = Array.isArray(event.branchEntries) && event.branchEntries.length > 0
          ? event.branchEntries
          : ctx.sessionManager.buildSessionProjection().entries
        if (branchEntries.length > 0) {
          const shortId = buildOfficialBackupId(branchEntries, now())
          const ref = `official:${shortId}`
          const serialized = JSON.stringify(branchEntries)
          const put = store.putMany([{
            id: ref,
            label: `原生压缩前原文 ${shortId}`,
            text: serialized,
          }])
          if (put.ok) {
            hasActiveRecallHistory = true
            emit('official_backup', { ref, entries: branchEntries.length })
            emitStateChange()
          } else {
            emit('skip', { reason: 'official_backup_failed', detail: put.reason })
          }
        }
      } catch (error) {
        emit('skip', {
          reason: 'official_backup_failed',
          detail: error instanceof Error ? error.name : typeof error,
        })
      }
      return undefined
    })

    // Pi 原生压缩完成后记入 nativeCompactionCount 并持久化。
    if (typeof pi.on === 'function') {
      pi.on('session_compact' as never, ((_event: unknown, ctx: ExtensionContext) => {
        try {
          const projected = ctx.sessionManager.buildSessionProjection().entries
          const official = latestOfficialCompactionInProjection(projected)
          if (official) {
            lastOfficialCompactionId = official.id
            lastOfficialCompactionAt = official.time
            compactionTracker.observe(official)
          }
          sessionCompactCounted = true
          penro.onNativeCompacted()
          emitStateChange()
        } catch {
          // 遥测计数失败不影响原生压缩收尾
        }
      }) as never)
    }

    // ---- spine_recall：read / find / fold ----
    const recallParameters = Type.Object({
      ref: Type.String({ description: 'The entry id (or ingress:<toolCallId> / fold:<uuid> / official:<id>) printed on the card / preview / fold:index' }),
      toFile: Type.Optional(Type.Boolean({ description: 'Write the original to a file and return its path instead of returning it inline' })),
      offset: Type.Optional(Type.Number({ description: 'Optional 1-based start line for paged recall (default 1)' })),
      limit: Type.Optional(Type.Number({ description: 'Optional max lines to return per page (default 160)' })),
      query: Type.Optional(Type.String({ description: 'Optional literal substring filter; returns matching lines with 1-line context' })),
      column: Type.Optional(Type.Number({ description: 'Optional 1-based start column for the first returned line' })),
      action: Type.Optional(Type.Union([Type.Literal('read'), Type.Literal('find'), Type.Literal('fold')], {
        description: 'Action: read (default), find completed groups, or fold completed stages when <live_compact_notice> is present',
      })),
      queries: Type.Optional(Type.Array(Type.String(), { description: 'For action=find: 1-8 literal queries' })),
      changes: Type.Optional(Type.Array(Type.Object({
        start_id: Type.String({ description: 'First group ID from notice, or "A..B" shorthand when end_id is omitted' }),
        end_id: Type.Optional(Type.String({ description: 'Optional last group ID; defaults to start_id' })),
        text: Type.Union([Type.String(), Type.Null()], { description: 'Replacement summary text, or null to delete' }),
        correction: Type.Optional(Type.Boolean({ description: 'Experimental only: append a factual correction' })),
        override: Type.Optional(Type.Boolean({ description: 'Experimental only: rewrite without shrinking' })),
      }), { description: 'For action=fold: ordered changes, 1-8 items' })),
    })

    const recallTool: KernelToolDefinition = defineKernelTool({
      name: 'spine_recall',
      label: 'Spine Recall',
      description:
        '取回被局部裁剪、入站预归档、阶段折叠或原生大压缩替换的原文存档，支持分页（offset/limit）、字面量过滤（query）与超长行按列续读（column）；ref 支持 fold:<uuid>#L12-L20、official:<id>#L1-L80 与 fold:index。原生压缩前原文可通过 fold:index 或 official:<id> 回读，缺失精确数值/码表时应先回读而非编造。action=find 可在已完成上下文组中查找；仅当出现 <live_compact_notice> 时，单独调用 action=fold 折叠已完成阶段（start_id 支持 "A..B" 区间简写）。',
      promptSnippet: 'spine_recall: get back archived tool output or official:<id> pre-compaction backup by ref',
      parameters: recallParameters,
      execute(params, kernelContext): KernelToolResult {
        const toolCtx = options.getToolContext?.()
        if (!toolCtx) {
          return { content: [{ type: 'text', text: 'spine_recall 缺少会话上下文。' }], details: { found: false, reason: 'missing_context' } }
        }
        bindStore(toolCtx)
        const action = params.action ?? 'read'
        if (action === 'find') {
          try {
            const projected = toolCtx.sessionManager.buildSessionProjection().entries
            const items = projected
              .filter((entry) => entry.messages.length === 1 && entry.sourceEntry.id)
              .map((entry) => ({
                sourceId: entry.sourceEntry.id,
                message: entry.messages[0] as unknown as { role?: string; content?: unknown },
              }))
            const queries = params.queries ?? (typeof params.query === 'string' && params.query.length > 0 ? [params.query] : [])
            if (
              !Array.isArray(queries)
              || queries.length === 0
              || queries.length > 8
              || queries.some((q) => typeof q !== 'string' || q.trim().length === 0 || q.length > 512)
            ) {
              return { content: [{ type: 'text', text: 'find 需要 1–8 个非空字面量查询（queries）。' }], details: { found: false, reason: 'invalid_query' } }
            }
            const groups = groupsOf(items)
            const latestUser = groups.map((g) => g.kind).lastIndexOf('user')
            const matches: Array<{ id: string; tokens: number; cue: string }> = []
            for (const [index, group] of groups.entries()) {
              if (!group.complete || index >= latestUser) continue
              if (matches.length >= 20) break
              const text = group.messages.map((m) => textOf(m.content)).join('\n')
              const at = queries.map((q) => text.indexOf(q)).find((pos) => pos >= 0)
              if (at !== undefined) {
                matches.push({ id: group.id, tokens: group.tokens, cue: text.slice(Math.max(0, at - 35), Math.max(0, at - 35) + 160) })
              }
            }
            return {
              content: [{ type: 'text', text: JSON.stringify({ matches }) }],
              details: { found: matches.length > 0 },
            }
          } catch (error) {
            return { content: [{ type: 'text', text: 'find 失败: ' + (error instanceof Error ? error.message : String(error)) }], details: { found: false, reason: 'find_failed' } }
          }
        }
        if (action === 'fold') {
          try {
            if (!penro.enabled || !stageFoldEnabled) throw Error('Stage fold disabled')
            if (!isActive()) throw Error('Live Compact disabled or frozen')
            const projected = toolCtx.sessionManager.buildSessionProjection().entries
            const guardReason = appendOnlyReason(
              options.appendOnlyGuard ?? 'auto',
              toolCtx.model,
              projected.flatMap((entry) => entry.messages),
            )
            if (guardReason) throw Error('Append-only reasoning guard: ' + guardReason)
            if (!Array.isArray(params.changes)) throw Error('Expected 1–8 changes')
            const changes: FoldChange[] = params.changes.map((change) => ({
              start_id: change.start_id,
              ...(change.end_id !== undefined ? { end_id: change.end_id } : {}),
              text: change.text,
              ...(change.correction === true ? { correction: true } : {}),
              ...(change.override === true ? { override: true } : {}),
            }))
            const result = penro.queueFold(kernelContext.toolCallId, changes, projected)
            if (kernelContext.toolCallId) queuedFoldCallIds = [kernelContext.toolCallId]
            emitStateChange()
            return {
              content: [{ type: 'text', text: JSON.stringify({ queued: result.queued, targets: result.targets }) }],
              details: { found: true },
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            emit('skip', { reason: 'fold_rejected', detail: message.slice(0, 120) })
            return { content: [{ type: 'text', text: 'Fold rejected: ' + message }], details: { found: false, reason: 'fold_rejected' } }
          }
        }

        let readRef = params.ref
        let readOffset = params.offset
        let readLimit = params.limit
        const fragment = /^(.+)#L(\d+)(?:-L?(\d+))?$/.exec(readRef)
        if (fragment) {
          const start = Number(fragment[2])
          const end = Number(fragment[3] ?? fragment[2])
          if (Number.isSafeInteger(start) && start >= 1 && Number.isSafeInteger(end) && end >= start) {
            readRef = fragment[1] ?? readRef
            if (readOffset === undefined) readOffset = start
            if (readLimit === undefined) readLimit = end - start + 1
          }
        }
        if (readRef === 'fold:index') {
          const all = store.list(1000)
          const folds = all.filter((item) => item.id.startsWith('fold:') && !item.id.endsWith(':catalog'))
          const officials = all.filter((item) => item.id.startsWith('official:'))
          const foldLines = folds.map((item) => `- ${item.id} [${item.label}] → ${item.id}:catalog`)
          const officialLines = officials.map((item) => `- ${item.id} [${item.label}]`)
          const sections: string[] = [
            `阶段折叠索引（共 ${foldLines.length} 个）：\n${foldLines.join('\n') || '（暂无阶段折叠）'}`,
          ]
          if (officialLines.length > 0) {
            sections.push(`原生压缩前备份索引（共 ${officialLines.length} 个）：\n${officialLines.join('\n')}`)
          }
          return {
            content: [{ type: 'text', text: sections.join('\n\n') }],
            details: { found: foldLines.length > 0 || officialLines.length > 0 },
          }
        }
        const result = recallStoreResult(store, readRef, {
          toFile: params.toFile === true,
          offset: readOffset,
          limit: readLimit,
          query: params.query,
          column: params.column,
        })
        if (result.found) {
          const hitRef = result.resolvedRef ?? params.ref
          pendingIngressRefs.delete(hitRef)
          penro.recordRecall(hitRef, hitRef)
          emitStateChange()
        }
        return {
          content: [{ type: 'text', text: result.text }],
          details: result.reason ? { found: result.found, reason: result.reason } : { found: result.found },
        }
      },
    })
    pi.registerTool(recallTool as unknown as KernelToolDefinition)

    let queuedFoldCallIds: string[] = []

    // ---- turn_end：投影确认 → 观测重读 → L3 折叠落地 → 冷却 → L2 自适应局部裁剪 ----
    pi.on('turn_end', (event: KernelTurnEndEvent, ctx: ExtensionContext) => {
      if (!isActive()) return undefined
      const operationId = randomUUID()
      emit('maintenance', {
        operation: LIVE_COMPACT_OPERATION,
        operationId,
        phase: 'started',
        turnIndex: event.turnIndex,
      })
      let cuts = 0
      try {
        bindStore(ctx)
        if (event.outcome !== 'completed') {
          emit('skip', { reason: event.outcome === 'aborted' ? 'outcome_aborted' : 'outcome_error' })
          emit('maintenance', { operation: LIVE_COMPACT_OPERATION, operationId, phase: 'terminal', turnIndex: event.turnIndex, result: 'skipped', cuts: 0 })
          return undefined
        }

        const projected = event.context.contextEntries
        const resolvedWindow = ctx.model?.contextWindow ?? readContextUsage(ctx)?.contextWindow ?? contextWindow
        penro.reconcile(projected, ctx.model, ctx.model?.id)
        penro.recordUsage(event.message)
        penro.observeToolCallRound(
          event.message,
          Array.isArray(event.toolResults) ? (event.toolResults as unknown as Array<{ isError?: boolean; toolCallId?: string }>) : [],
          store.sidecarPath ?? undefined,
        )

        const rawCacheRead = asRecord((event.message as unknown as { usage?: unknown }).usage)?.cacheRead
        const currentCacheRead = typeof rawCacheRead === 'number' && Number.isFinite(rawCacheRead) ? rawCacheRead : undefined
        const idleMs = lastLlmActivityAt !== undefined ? Math.max(0, now() - lastLlmActivityAt) : 0
        const isCacheCold = lastLlmActivityAt !== undefined && idleMs >= coldCacheTtlMs

        const updateObservation = (nextHostTokens?: number, nextGuardReason?: 'forced' | 'protected-replay' | 'responses' | null): void => {
          lastLlmActivityAt = now()
          recallStepCounter += 1
          if (currentCacheRead !== undefined) lastCacheReadTokens = currentCacheRead
          if (nextHostTokens !== undefined) lastHostTokens = nextHostTokens
          penro.setTelemetryMeta({
            ...(nextHostTokens !== undefined ? { activeTokens: nextHostTokens } : {}),
            ...(nextGuardReason !== undefined ? { appendOnlyReason: nextGuardReason } : {}),
            contextWindow: resolvedWindow,
            mode,
          })
          emitStateChange()
        }

        // 始终保护当前刚结束的一轮与工具结果
        const protectedEntryIds = new Set<string>([event.messageEntryId, ...event.toolResultEntryIds])

        // L3 阶段折叠落地优先于 L2 局部裁剪。
        if (stageFoldEnabled && penro.hasPending) {
          const guardAtLanding = appendOnlyReason(
            options.appendOnlyGuard ?? 'auto',
            ctx.model,
            projected.flatMap((entry) => entry.messages),
          )
          if (guardAtLanding) {
            penro.dropPending()
            queuedFoldCallIds = []
            emit('skip', { reason: 'append_only_guard', detail: guardAtLanding })
          } else {
            const folded = penro.drainPending(projected, protectedEntryIds)
            if (folded) {
              for (const callId of queuedFoldCallIds) penro.addCommittedFoldCallId(callId)
              queuedFoldCallIds = []
              cuts = folded.plans.length
              updateObservation(undefined, null)
              emit('maintenance', { operation: LIVE_COMPACT_OPERATION, operationId, phase: 'terminal', turnIndex: event.turnIndex, result: 'completed', cuts })
              return { entries: folded.drafts }
            }
            queuedFoldCallIds = []
          }
        }

        const usage = readContextUsage(ctx)
        if (typeof usage?.tokens !== 'number' || !Number.isFinite(usage.tokens)) {
          updateObservation()
          emit('skip', { reason: 'usage_unknown' })
          emit('maintenance', { operation: LIVE_COMPACT_OPERATION, operationId, phase: 'terminal', turnIndex: event.turnIndex, result: 'skipped', cuts: 0 })
          return undefined
        }

        const hostTotal = usage.tokens
        if (!localCutEnabled) {
          updateObservation(hostTotal)
          emit('skip', { reason: 'local_cut_disabled', hostTokens: hostTotal })
          emit('maintenance', { operation: LIVE_COMPACT_OPERATION, operationId, phase: 'terminal', turnIndex: event.turnIndex, result: 'skipped', cuts: 0 })
          return undefined
        }

        const { startTokens, bigGateTokens } = resolveAdaptiveLocalCutBounds(resolvedWindow)
        if (hostTotal < startTokens) {
          updateObservation(hostTotal)
          emit('skip', { reason: 'below_pressure', hostTokens: hostTotal, startTokens })
          emit('maintenance', { operation: LIVE_COMPACT_OPERATION, operationId, phase: 'terminal', turnIndex: event.turnIndex, result: 'skipped', cuts: 0 })
          return undefined
        }
        if (hostTotal >= bigGateTokens) {
          updateObservation(hostTotal)
          emit('skip', { reason: 'big_gate', hostTokens: hostTotal, bigGateTokens })
          emit('maintenance', { operation: LIVE_COMPACT_OPERATION, operationId, phase: 'terminal', turnIndex: event.turnIndex, result: 'skipped', cuts: 0 })
          return undefined
        }

        const official = latestOfficialCompactionInProjection(projected)
        if (official) {
          lastOfficialCompactionId = official.id
          lastOfficialCompactionAt = official.time
        }
        if (compactionTracker.observe(official)) {
          if (!sessionCompactCounted) penro.onNativeCompacted()
          sessionCompactCounted = false
          updateObservation(hostTotal)
          emit('skip', { reason: 'cooldown', phase: 'baseline', hostTokens: hostTotal })
          emit('maintenance', { operation: LIVE_COMPACT_OPERATION, operationId, phase: 'terminal', turnIndex: event.turnIndex, result: 'skipped', cuts: 0 })
          return undefined
        }
        sessionCompactCounted = false
        if (inCooldownWindow(official, cooldownMs, now())) {
          updateObservation(hostTotal)
          emit('skip', { reason: 'cooldown', phase: 'window', hostTokens: hostTotal })
          emit('maintenance', { operation: LIVE_COMPACT_OPERATION, operationId, phase: 'terminal', turnIndex: event.turnIndex, result: 'skipped', cuts: 0 })
          return undefined
        }

        const guardReason = appendOnlyReason(
          options.appendOnlyGuard ?? 'auto',
          ctx.model,
          projected.flatMap((entry) => entry.messages),
        )
        if (guardReason) {
          updateObservation(hostTotal, guardReason)
          emit('skip', { reason: 'append_only_guard', detail: guardReason, hostTokens: hostTotal })
          emit('maintenance', { operation: LIVE_COMPACT_OPERATION, operationId, phase: 'terminal', turnIndex: event.turnIndex, result: 'skipped', cuts: 0 })
          return undefined
        }

        const execution = runLocalCutPass({
          projected,
          hostTotal,
          isCacheCold,
          cacheReadTokens: currentCacheRead ?? lastCacheReadTokens,
          protectedEntryIds,
          modelId: ctx.model?.id,
          resolvedWindow,
        })
        cuts = execution.drafts.length
        updateObservation(execution.simulatedTotal, null)
        emit('maintenance', {
          operation: LIVE_COMPACT_OPERATION,
          operationId,
          phase: 'terminal',
          turnIndex: event.turnIndex,
          result: cuts > 0 ? 'completed' : 'skipped',
          cuts,
        })
        if (cuts === 0) return undefined
        return { entries: execution.drafts }
      } catch (error) {
        emit('maintenance', {
          operation: LIVE_COMPACT_OPERATION,
          operationId,
          phase: 'terminal',
          turnIndex: event.turnIndex,
          result: 'failed',
          cuts,
          error: error instanceof Error ? error.name : typeof error,
        })
        throw error
      }
    })

    // ---- 冷缓存请求前预压缩 ----
    const runColdCachePreCompaction = async (session: LiveCompactColdSession): Promise<boolean> => {
      try {
        if (!isActive() || !localCutEnabled || lastLlmActivityAt === undefined) return false
        const idleMs = Math.max(0, now() - lastLlmActivityAt)
        if (idleMs < coldCacheTtlMs) return false

        bindStoreForFile(session.sessionManager.getSessionFile())
        const projected = session.sessionManager.buildSessionProjection().entries
        if (projected.length < 4) return false

        const resolvedWindow = session.model?.contextWindow ?? contextWindow
        penro.reconcile(projected, session.model, session.model?.id)
        const estimatedTotal = projected.reduce(
          (sum, item) => sum + item.messages.reduce((s, m) => s + estimate(textOf((m as { content?: unknown }).content)), 0),
          0,
        )
        const hostTotal = Math.max(estimatedTotal, lastHostTokens ?? 0)
        const { startTokens, bigGateTokens } = resolveAdaptiveLocalCutBounds(resolvedWindow)
        if (hostTotal < startTokens || hostTotal >= bigGateTokens) return false

        const official = latestOfficialCompactionInProjection(projected)
        if (official) {
          lastOfficialCompactionId = official.id
          lastOfficialCompactionAt = official.time
        }
        if (compactionTracker.observe(official)) {
          if (!sessionCompactCounted) penro.onNativeCompacted()
          sessionCompactCounted = false
          emitStateChange()
          return false
        }
        sessionCompactCounted = false
        if (inCooldownWindow(official, cooldownMs, now())) return false

        const guardReason = appendOnlyReason(
          options.appendOnlyGuard ?? 'auto',
          session.model,
          projected.flatMap((entry) => entry.messages),
        )
        if (guardReason) {
          penro.setTelemetryMeta({ appendOnlyReason: guardReason, contextWindow: resolvedWindow, mode })
          emitStateChange()
          emit('skip', { reason: 'append_only_guard', detail: guardReason, phase: 'cold_cache_pre_request' })
          return false
        }

        const execution = runLocalCutPass({
          projected,
          hostTotal,
          isCacheCold: true,
          cacheReadTokens: 0,
          preRequest: true,
          modelId: session.model?.id,
          resolvedWindow,
        })
        if (execution.drafts.length === 0) return false

        for (const draft of execution.drafts) {
          session.sessionManager.appendContextEdit(draft.targetId, draft.replacement)
        }
        if (typeof session._refreshFinalizedContext === 'function') {
          session._refreshFinalizedContext()
        } else {
          session.agent.state.messages = session.sessionManager.buildSessionProjection().messages
        }
        lastHostTokens = execution.simulatedTotal
        penro.setTelemetryMeta({
          activeTokens: execution.simulatedTotal,
          appendOnlyReason: null,
          contextWindow: resolvedWindow,
          mode,
        })
        emitStateChange()
        return true
      } catch (error) {
        console.warn('[Live Compact] 冷缓存预压缩跳过:', error)
        return false
      }
    }

    options.onReady?.({ runColdCachePreCompaction })
  }
}
