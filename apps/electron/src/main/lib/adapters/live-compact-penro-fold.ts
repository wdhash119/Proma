/**
 * Live Compact 统一 Penro 会话运行时控制器（单核版）。
 *
 * 承载整个会话**唯一一份** `PolicyController` + `SessionEstimators`，统一服务：
 * - L1（入站预归档）：共享费率/回读概率/τ 估计器，追踪待结算 offload 样本与真实回读；
 * - L2（单 toolResult 局部裁剪）：投影确认回灌闭环（`registerPendingLocalPrunes` → `reconcile`）；
 * - L3（阶段折叠）：grant / queue / drain / 投影确认，含同轮 2 次拒绝熔断、跨轮退避冷却与存储失败暂停；
 * - L4（原生压缩）：`onNativeCompacted` 与持久化 `committedFoldCallIds`（最多 16 条，供跨重启 `deferStaleThreshold`）；
 * - 真实文件/归档重读观测（`readTargets`）与 `latest` 预设安静轮 `0.9` 衰减；
 * - 累计遥测计数（为 P2 遥测胶囊预留持久化底座）。
 */

import { basename } from 'node:path'
import type { ProjectedSessionEntry } from '@proma/agent-kernel'

export interface ContextEditEntryDraft {
  type?: 'context_edit'
  targetId: string
  replacement: { content: unknown } | null
}
import type {
  LiveCompactFoldGrantState,
  LiveCompactFoldPlanState,
  LiveCompactMode,
  LiveCompactPendingLocalPruneState,
  LiveCompactPenroState,
  LiveCompactTelemetryState,
} from '@proma/shared'
import {
  activeUser,
  failedCalls,
  foldDrafts,
  groupsOf,
  groupsToNodes,
  inventoryContext,
  makeGrant,
  planFold,
  POLICY_PRIORS,
  PolicyController,
  readTargets,
  resolveModelConservatism,
  resolvePreset,
  resolvePriceRates,
  resolvePricingCliff,
  soloCall,
  type FoldChange,
  type FoldGrant,
  type FoldItem,
  type FoldPlan,
  type LocalCutCandidate,
  type PenroPreset,
  type ToolResultLike,
} from '@proma/live-compact'
import type { LiveCompactRecallStore } from './live-compact-recall-store'

export const STAGE_FOLD_PAUSED_MESSAGE =
  'Stage fold paused after repeated rejections; do not retry fold—continue the task normally (automatic compaction remains active)'

const MAX_TRACKED_OFFLOADS = 256
const MAX_LAST_READ_FILES = 1024
const MAX_COMMITTED_FOLD_CALL_IDS = 16
const MAX_PENDING_LOCAL_PRUNES = 64

export interface PenroFoldRuntimeConfig {
  stageFold: boolean
  penroPreset: PenroPreset
  foldConservatism: 'auto' | 'light' | number
  activeWorkHysteresis?: number
  mode?: LiveCompactMode
  contextWindow: number
}

export interface PenroModelLike {
  id?: string
  provider?: string
  api?: string
  contextWindow?: number
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }
}

interface OffloadTrial {
  step: number
  file?: string
  registeredAt?: number
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function createEmptyTelemetry(): LiveCompactTelemetryState {
  return {
    ingressCount: 0,
    ingressSaved: 0,
    localCutCount: 0,
    localCutSaved: 0,
    stageFoldCount: 0,
    stageFoldSaved: 0,
    nativeCompactionCount: 0,
    peakTokens: 0,
    cacheReadTokens: 0,
    totalMeasuredInputTokens: 0,
    offloadCount: 0,
    rereadCount: 0,
    archiveMissCount: 0,
  }
}

function normalizeTelemetry(raw: unknown): LiveCompactTelemetryState {
  const base = createEmptyTelemetry()
  if (!raw || typeof raw !== 'object') return base
  const rec = raw as Record<string, unknown>
  const num = (key: keyof LiveCompactTelemetryState): number => {
    const val = rec[key]
    return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? Math.round(val) : 0
  }
  const optionalNum = (key: keyof LiveCompactTelemetryState): number | undefined => {
    const val = rec[key]
    return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : undefined
  }
  const appendOnlyReason = rec.appendOnlyReason === 'forced'
    || rec.appendOnlyReason === 'protected-replay'
    || rec.appendOnlyReason === 'responses'
    || rec.appendOnlyReason === null
    ? rec.appendOnlyReason
    : undefined
  const mode = rec.mode === 'fusion' || rec.mode === 'pure_penro' || rec.mode === 'local_only'
    ? rec.mode
    : undefined
  const preset = rec.preset === 'latest' || rec.preset === 'paper-v1' || rec.preset === 'experimental'
    ? rec.preset
    : undefined
  const tau = optionalNum('tau')
  const offloadQ = optionalNum('offloadQ')
  return {
    ingressCount: num('ingressCount'),
    ingressSaved: num('ingressSaved'),
    localCutCount: num('localCutCount'),
    localCutSaved: num('localCutSaved'),
    stageFoldCount: num('stageFoldCount'),
    stageFoldSaved: num('stageFoldSaved'),
    nativeCompactionCount: num('nativeCompactionCount'),
    peakTokens: num('peakTokens'),
    cacheReadTokens: num('cacheReadTokens'),
    totalMeasuredInputTokens: num('totalMeasuredInputTokens'),
    offloadCount: num('offloadCount'),
    rereadCount: num('rereadCount'),
    archiveMissCount: num('archiveMissCount'),
    ...(optionalNum('contextWindow') !== undefined ? { contextWindow: Math.round(optionalNum('contextWindow')!) } : {}),
    ...(optionalNum('activeTokens') !== undefined ? { activeTokens: Math.round(optionalNum('activeTokens')!) } : {}),
    ...(appendOnlyReason !== undefined ? { appendOnlyReason } : {}),
    ...(tau !== undefined ? { tau } : {}),
    ...(offloadQ !== undefined ? { offloadQ } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(preset !== undefined ? { preset } : {}),
  }
}

function itemsFromProjection(projected: ProjectedSessionEntry[]): FoldItem[] | undefined {
  const items: FoldItem[] = []
  for (const entry of projected) {
    const id = entry.sourceEntry.id
    if (!id || entry.messages.length !== 1) return undefined
    const message = entry.messages[0]
    if (!message) return undefined
    items.push({ sourceId: id, message: message as FoldItem['message'] })
  }
  return items
}

function planToState(plan: FoldPlan): LiveCompactFoldPlanState {
  return {
    target: plan.target,
    ids: [...plan.ids],
    cardText: plan.cardText,
    summary: plan.summary,
    ...(plan.correction ? { correction: true } : {}),
    ...(plan.override ? { override: true } : {}),
    catalog: plan.catalog,
    observation: { ...plan.observation },
  }
}

function stateToPlan(state: LiveCompactFoldPlanState): FoldPlan {
  return {
    target: state.target,
    ids: [...state.ids],
    messages: [],
    summary: state.summary,
    cardText: state.cardText,
    catalog: state.catalog,
    observation: { ...state.observation },
  }
}

function extractToolResultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text') {
      const text = (block as { text?: unknown }).text
      if (typeof text === 'string') parts.push(text)
    }
  }
  return parts.join('\n')
}

export class PenroSessionRuntime {
  private config: PenroFoldRuntimeConfig
  private store: LiveCompactRecallStore
  private emit: (event: string, fields?: Record<string, string | number | boolean | undefined>) => void
  private policyInstance: PolicyController | undefined
  private tier: { preset: PenroPreset; fidelityContract: boolean; lambda: number; activeWorkHysteresis: number } = {
    preset: 'latest',
    fidelityContract: false,
    lambda: 1,
    activeWorkHysteresis: POLICY_PRIORS.ACTIVE_SKI_RENTAL_MULT,
  }
  private configKey = ''
  private grant: FoldGrant | undefined
  private pending: FoldPlan[] = []
  private foldCards = new Map<string, string>()
  private committedFoldIds: string[] = []
  private pendingLocalPrunes: LiveCompactPendingLocalPruneState[] = []
  private telemetry: LiveCompactTelemetryState = createEmptyTelemetry()
  private resumeSnapshot: LiveCompactPenroState | undefined
  private dirty = false

  // L1 / 重读观测状态
  private steps = 0
  private pendingOffloads = new Map<string, OffloadTrial>()
  private resolvedOffloads = new Map<string, OffloadTrial>()
  private recalledThisTurn = new Set<string>()
  private lastReadFiles = new Map<string, number>()

  // L3 熔断与退避状态
  private strikes = 0
  private consecutive = 0
  private cooldownUntilStep = 0
  private paused = false

  constructor(
    config: PenroFoldRuntimeConfig,
    store: LiveCompactRecallStore,
    emit: (event: string, fields?: Record<string, string | number | boolean | undefined>) => void,
    resume: LiveCompactPenroState | undefined,
  ) {
    this.config = { ...config, penroPreset: resolvePreset(config.penroPreset) }
    this.store = store
    this.emit = emit
    this.tier.preset = this.config.penroPreset
    if (resume?.version === 1) {
      if (Array.isArray(resume.pendingFold)) {
        this.pending = resume.pendingFold.slice(0, 16).map(stateToPlan)
      }
      if (resume.foldCards && typeof resume.foldCards === 'object') {
        for (const [entryId, foldId] of Object.entries(resume.foldCards).slice(0, 512)) {
          if (typeof foldId === 'string' && foldId.startsWith('fold:')) {
            this.foldCards.set(entryId, foldId)
          }
        }
      }
      if (Array.isArray(resume.committedFoldCallIds)) {
        this.committedFoldIds = resume.committedFoldCallIds
          .filter((id): id is string => typeof id === 'string' && id.length > 0)
          .slice(-MAX_COMMITTED_FOLD_CALL_IDS)
      }
      if (Array.isArray(resume.pendingLocalPrunes)) {
        this.pendingLocalPrunes = resume.pendingLocalPrunes
          .filter((p): p is LiveCompactPendingLocalPruneState => (
            Boolean(p)
            && typeof p.targetId === 'string'
            && typeof p.cardText === 'string'
            && finite(p.originalTokens)
            && finite(p.cardTokens)
            && (p.pool === 'done' || p.pool === 'active')
          ))
          .slice(-MAX_PENDING_LOCAL_PRUNES)
      }
      this.telemetry = normalizeTelemetry(resume.telemetry)
      if (resume.grant && typeof resume.grant === 'object') {
        this.grant = resume.grant as FoldGrant
      }
      this.resumeSnapshot = resume
    }
  }

  get enabled(): boolean {
    return this.config.stageFold
  }

  get hasPending(): boolean {
    return this.pending.length > 0
  }

  get dirtyState(): boolean {
    return this.dirty
  }

  get committedFoldCallIds(): ReadonlySet<string> {
    return new Set(this.committedFoldIds)
  }

  getTelemetry(): LiveCompactTelemetryState {
    const base: LiveCompactTelemetryState = { ...this.telemetry }
    base.contextWindow = this.config.contextWindow
    if (this.config.mode) base.mode = this.config.mode
    base.preset = this.tier.preset
    if (this.policyInstance) {
      const tau = this.policyInstance.getReuseTau()
      if (finite(tau) && tau > 0) base.tau = Number(tau.toFixed(3))
      const offloadQ = this.policyInstance.est.offloadAlpha / Math.max(1, this.policyInstance.est.offloadAlpha + this.policyInstance.est.offloadBeta)
      if (finite(offloadQ)) base.offloadQ = Number(offloadQ.toFixed(3))
    }
    return base
  }

  /** 更新遥测上下文元信息（当前活跃 tokens、append-only 保护原因等）。 */
  setTelemetryMeta(meta: {
    activeTokens?: number
    appendOnlyReason?: 'forced' | 'protected-replay' | 'responses' | null
    mode?: LiveCompactMode
    contextWindow?: number
  }): void {
    let changed = false
    if (meta.activeTokens !== undefined && finite(meta.activeTokens) && meta.activeTokens >= 0) {
      const rounded = Math.round(meta.activeTokens)
      if (this.telemetry.activeTokens !== rounded) {
        this.telemetry.activeTokens = rounded
        this.telemetry.peakTokens = Math.max(this.telemetry.peakTokens, rounded)
        changed = true
      }
    }
    if (meta.appendOnlyReason !== undefined && this.telemetry.appendOnlyReason !== meta.appendOnlyReason) {
      this.telemetry.appendOnlyReason = meta.appendOnlyReason
      changed = true
    }
    if (meta.mode !== undefined && this.telemetry.mode !== meta.mode) {
      this.telemetry.mode = meta.mode
      this.config.mode = meta.mode
      changed = true
    }
    if (meta.contextWindow !== undefined && finite(meta.contextWindow) && meta.contextWindow > 0) {
      const rounded = Math.round(meta.contextWindow)
      if (this.telemetry.contextWindow !== rounded) {
        this.telemetry.contextWindow = rounded
        this.config.contextWindow = rounded
        changed = true
      }
    }
    if (changed) this.dirty = true
  }

  getPolicy(model?: PenroModelLike, modelId?: string): PolicyController {
    this.ensurePolicy(model, modelId)
    return this.policyInstance!
  }

  clearDirty(): void {
    this.dirty = false
  }

  foldPaused(): boolean {
    return this.paused || this.steps < this.cooldownUntilStep
  }

  private resetRejections(): void {
    this.strikes = 0
    this.consecutive = 0
    this.cooldownUntilStep = 0
    this.paused = false
  }

  private recordRejection(reason: string): void {
    this.strikes += 1
    this.consecutive += 1
    if (/shadow backup is full|unavailable session archive|fold archive failed/i.test(reason)) {
      this.paused = true
      this.cooldownUntilStep = this.steps + 12
    } else if (this.strikes >= 2 || this.consecutive >= 3) {
      this.paused = true
      if (this.consecutive >= 3) {
        this.cooldownUntilStep = this.steps + Math.min(32, 8 * (this.consecutive - 1))
      }
    }
    if (this.paused) this.invalidateGrant()
    this.dirty = true
    this.emit('fold_rejected', {
      strikes: this.strikes,
      consecutive: this.consecutive,
      paused: this.paused,
      cooldown: this.cooldownUntilStep,
    })
  }

  invalidateGrant(): void {
    if (!this.grant) return
    this.grant = undefined
    this.dirty = true
  }

  dropPending(): void {
    if (this.pending.length === 0) return
    this.pending = []
    this.dirty = true
    this.emit('stage_fold', { phase: 'dropped', plans: 0 })
  }

  addCommittedFoldCallId(callId: string): void {
    if (!callId) return
    if (!this.committedFoldIds.includes(callId)) {
      this.committedFoldIds.push(callId)
      if (this.committedFoldIds.length > MAX_COMMITTED_FOLD_CALL_IDS) {
        this.committedFoldIds = this.committedFoldIds.slice(-MAX_COMMITTED_FOLD_CALL_IDS)
      }
      this.dirty = true
    }
  }

  /** 会话层新建用户回合：清 grant、重置本回合 L3 strikes、触发 latest 安静轮 0.9 衰减并结算过期 offload。 */
  onUserTurn(): void {
    this.strikes = 0
    this.paused = false
    this.lastReadFiles.clear()
    this.recalledThisTurn.clear()
    this.expireOffloads(true)
    this.policyInstance?.onUserTurn()
    if (this.grant) {
      this.grant = undefined
    }
    this.dirty = true
  }

  /** 宿主原生压缩完成：计数 + 重置租金/熔断/已提交折叠 id。 */
  onNativeCompacted(): void {
    this.telemetry.nativeCompactionCount += 1
    this.committedFoldIds = []
    this.pending = []
    this.pendingLocalPrunes = []
    this.invalidateGrant()
    this.resetRejections()
    this.policyInstance?.resetStepBaseline()
    this.policyInstance?.onCompacted({
      kind: 'native',
      removedTokens: 0,
      summaryTokens: 0,
      removedSummaryCount: 0,
    })
    this.dirty = true
  }

  /** 记录模型真实 usage 观测，维护峰值与累计输入/缓存读取。 */
  recordUsage(message: unknown): void {
    if (!message || typeof message !== 'object') return
    const rec = message as { stopReason?: unknown; usage?: Record<string, unknown> }
    if (rec.stopReason === 'aborted' || rec.stopReason === 'error') return
    const u = rec.usage
    if (!u || typeof u !== 'object') return
    const details = u.input_tokens_details as { cached_tokens?: unknown } | undefined
    const cachedRaw = typeof u.cacheRead === 'number' ? u.cacheRead : details?.cached_tokens
    const cached = typeof cachedRaw === 'number' && Number.isSafeInteger(cachedRaw) && cachedRaw >= 0 ? cachedRaw : 0
    const inputTokensRaw = typeof u.input_tokens === 'number'
      ? u.input_tokens
      : typeof u.input === 'number'
        ? u.input + cached + (typeof u.cacheWrite === 'number' ? u.cacheWrite : 0)
        : Number.NaN
    if (!Number.isSafeInteger(inputTokensRaw) || inputTokensRaw < cached) return
    this.telemetry.totalMeasuredInputTokens += inputTokensRaw
    this.telemetry.cacheReadTokens += cached
    this.telemetry.peakTokens = Math.max(this.telemetry.peakTokens, inputTokensRaw)
    this.dirty = true
  }

  /** 登记一次 L1 入站预归档。 */
  recordIngressOffload(ref: string, savedTokens: number, filePath?: string): void {
    if (this.pendingOffloads.has(ref) || this.resolvedOffloads.has(ref)) return
    const policy = this.getPolicy()
    this.telemetry.ingressCount += 1
    this.telemetry.ingressSaved += Math.max(0, Math.round(savedTokens))
    this.telemetry.offloadCount = (this.telemetry.offloadCount ?? 0) + 1
    this.pendingOffloads.set(ref, {
      step: this.steps,
      ...(filePath ? { file: basename(filePath) } : {}),
      registeredAt: policy.registerOffload(),
    })
    if (this.pendingOffloads.size > MAX_TRACKED_OFFLOADS) {
      const oldest = this.pendingOffloads.keys().next().value
      if (oldest !== undefined) this.pendingOffloads.delete(oldest)
    }
    this.dirty = true
  }

  private resolveOffload(target: string): void {
    const trial = this.pendingOffloads.get(target)
    if (trial) this.resolvedOffloads.set(target, trial)
    this.pendingOffloads.delete(target)
    if (this.resolvedOffloads.size > MAX_TRACKED_OFFLOADS) {
      const oldest = this.resolvedOffloads.keys().next().value
      if (oldest !== undefined) this.resolvedOffloads.delete(oldest)
    }
  }

  expireOffloads(force = false): void {
    if (!this.policyInstance || this.config.penroPreset === 'experimental') return
    const tau = Math.round(this.policyInstance.getReuseTau())
    for (const [key, trial] of this.pendingOffloads) {
      if (!force && this.steps - trial.step < tau) continue
      this.resolveOffload(key)
      this.policyInstance.onOffloadOutcome(false)
      this.dirty = true
    }
  }

  /** 记录一次回读（spine_recall 或 readTargets 命中的归档/文件重读）。 */
  recordRecall(target: string, source?: string): void {
    const effective = this.config.penroPreset === 'latest' ? (source ?? target) : target
    this.reread(effective)
  }

  private reread(target: string): void {
    if (!this.policyInstance || !target || target === 'fold:index' || this.resolvedOffloads.has(target)) return
    const trial = this.pendingOffloads.get(target)
    if (trial) {
      this.resolveOffload(target)
      this.telemetry.rereadCount = (this.telemetry.rereadCount ?? 0) + 1
      if (this.config.penroPreset === 'experimental') {
        this.policyInstance.registerReread(trial.registeredAt)
      } else {
        this.policyInstance.onOffloadOutcome(true)
      }
      this.dirty = true
      return
    }
    if (target.startsWith('ingress:')) return
    if (this.config.penroPreset === 'latest') {
      if (target === 'catalog' || target.startsWith('catalog/')) return
      if (this.recalledThisTurn.has(target) || this.recalledThisTurn.size >= MAX_TRACKED_OFFLOADS) return
      this.recalledThisTurn.add(target)
    }
    if (this.policyInstance.observeReread(this.policyInstance.getReuseTau(), true) !== false) {
      this.telemetry.archiveMissCount = (this.telemetry.archiveMissCount ?? 0) + 1
      this.dirty = true
    }
  }

  /** 观察工具调用轮中的真实文件/归档重读（过滤失败调用与写/删命令）。 */
  observeToolCallRound(assistantMessage: unknown, toolResults: readonly ToolResultLike[] = [], root?: string): void {
    this.steps += 1
    this.expireOffloads()
    if (!assistantMessage || typeof assistantMessage !== 'object') return
    const content = (assistantMessage as { content?: unknown }).content
    if (!Array.isArray(content)) return
    const failed = failedCalls(toolResults)
    const files = new Set<string>()
    const targets = new Set<string>()

    for (const block of content) {
      if (!block || typeof block !== 'object') continue
      const call = block as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown }
      if (call.type !== 'toolCall' || typeof call.name !== 'string') continue
      if (typeof call.id === 'string' && failed.has(call.id)) continue
      const raw = typeof call.arguments === 'string'
        ? call.arguments
        : (() => {
            try {
              return JSON.stringify(call.arguments ?? {})
            } catch {
              return '{}'
            }
          })()
      for (const target of readTargets(call.name, raw, root, files)) {
        targets.add(target)
      }
    }

    for (const target of targets) {
      let matchedTrialKey: string | undefined
      for (const [key, info] of this.pendingOffloads) {
        if (info.file === target) {
          matchedTrialKey = key
          break
        }
      }
      if (!matchedTrialKey) {
        for (const [key, info] of this.resolvedOffloads) {
          if (info.file === target) {
            matchedTrialKey = key
            break
          }
        }
      }
      this.reread(matchedTrialKey ?? target)
    }

    if (this.policyInstance) {
      for (const path of files) {
        if (path.length > 4096) continue
        const previous = this.lastReadFiles.get(path)
        if (previous !== undefined && previous !== this.steps) {
          this.policyInstance.observeReread(this.steps - previous, false)
          this.dirty = true
        }
        if (this.lastReadFiles.size >= MAX_LAST_READ_FILES) {
          const oldest = this.lastReadFiles.keys().next().value
          if (oldest !== undefined) this.lastReadFiles.delete(oldest)
        }
        this.lastReadFiles.set(path, this.steps)
      }
    }
  }

  /** 登记 L2 局部裁剪草案，等待下次投影确认后再扣减租金与遥测。 */
  registerPendingLocalPrunes(cuts: readonly LocalCutCandidate[]): void {
    if (cuts.length === 0) return
    const existing = new Map(this.pendingLocalPrunes.map((item) => [item.targetId, item]))
    for (const cut of cuts) {
      existing.set(cut.targetId, {
        targetId: cut.targetId,
        cardText: cut.cardText,
        originalTokens: cut.tokens,
        cardTokens: cut.cardTokens,
        pool: cut.pool,
      })
    }
    this.pendingLocalPrunes = Array.from(existing.values()).slice(-MAX_PENDING_LOCAL_PRUNES)
    this.dirty = true
  }

  /**
   * 投影确认回灌闭环：
   * 只对真正出现在下一次投影且正文匹配 `cardText` 的 L2 `context_edit` 扣减 Penro 租金、
   * 调整表面基线并累加 `localCutCount` / `localCutSaved`。
   */
  reconcile(projected: ProjectedSessionEntry[], model?: PenroModelLike, modelId?: string): number {
    if (this.pendingLocalPrunes.length === 0) return 0
    const pending = this.pendingLocalPrunes
    this.pendingLocalPrunes = []
    this.dirty = true

    const expected = new Map(pending.map((item) => [item.targetId, item]))
    const confirmed: LiveCompactPendingLocalPruneState[] = []
    for (const entry of projected) {
      const id = entry.sourceEntry.id
      const item = expected.get(id)
      if (!item) continue
      const msg = entry.messages[0] as { role?: unknown; content?: unknown } | undefined
      if (msg?.role === 'toolResult' && extractToolResultText(msg.content) === item.cardText) {
        confirmed.push(item)
        expected.delete(id)
      }
    }
    if (confirmed.length === 0) return 0

    const policy = this.getPolicy(model, modelId)
    let savedDone = 0
    let savedActive = 0
    for (const item of confirmed) {
      const saved = Math.max(0, item.originalTokens - item.cardTokens)
      if (item.pool === 'done') savedDone += saved
      else savedActive += saved
    }
    const totalSaved = savedDone + savedActive
    const items = itemsFromProjection(projected)
    const inv = items ? inventoryContext(groupsOf(items)) : undefined

    if (savedDone > 0) {
      policy.onLocalPrune('done', inv?.completedTokens ?? 0, savedDone, -savedDone)
    }
    if (savedActive > 0) {
      policy.onLocalPrune('active', inv?.activeTotalTokens ?? 0, savedActive, -savedActive)
    }
    this.telemetry.localCutCount += confirmed.length
    this.telemetry.localCutSaved += totalSaved
    this.invalidateGrant()
    this.emit('local_prune_confirmed', {
      count: confirmed.length,
      savedDone,
      savedActive,
      delta: -totalSaved,
    })
    return totalSaved
  }

  private ensurePolicy(model: PenroModelLike | undefined, modelId: string | undefined): void {
    const id = model?.id ?? modelId ?? ''
    const preset = this.config.penroPreset
    const key = [id, preset, this.config.contextWindow, this.config.foldConservatism].join('|')
    if (this.policyInstance && key === this.configKey) return

    const rates = resolvePriceRates(id || undefined, undefined, model?.cost)
    const cliff = resolvePricingCliff(id || undefined)
    const configuredHysteresis = typeof this.config.activeWorkHysteresis === 'number'
      && Number.isFinite(this.config.activeWorkHysteresis)
      && this.config.activeWorkHysteresis > 0
      ? this.config.activeWorkHysteresis
      : POLICY_PRIORS.ACTIVE_SKI_RENTAL_MULT
    const conservatism = preset === 'paper-v1'
      ? { lambda: 1, activeWorkHysteresis: POLICY_PRIORS.ACTIVE_SKI_RENTAL_MULT, fidelityContract: false }
      : {
          ...resolveModelConservatism(id, this.config.foldConservatism),
          activeWorkHysteresis: configuredHysteresis,
        }
    const cwRatio = model?.cost && finite(model.cost.cacheWrite) && finite(model.cost.input) && model.cost.input > 0
      ? model.cost.cacheWrite / model.cost.input
      : 1

    const policy = new PolicyController({
      usableWindow: Math.max(1, this.config.contextWindow),
      rates,
      ...(cliff !== undefined ? { cliff } : {}),
      cacheWriteMultiplier: cwRatio,
      preset,
      lambda: conservatism.lambda,
      activeWorkHysteresis: conservatism.activeWorkHysteresis,
    })

    this.tier = {
      preset,
      lambda: conservatism.lambda,
      activeWorkHysteresis: conservatism.activeWorkHysteresis,
      fidelityContract: conservatism.fidelityContract,
    }

    const snap = this.resumeSnapshot
    if (snap && snap.preset === preset) {
      const est = snap.est
      if (est && typeof est === 'object') {
        const target = policy.est as unknown as Record<string, unknown>
        for (const [field, value] of Object.entries(est)) {
          if (!(field in target)) continue
          if (finite(value)) target[field] = value
          else if (typeof value === 'boolean' && typeof target[field] === 'boolean') target[field] = value
          else if (Array.isArray(value) && value.length > 0 && value.every((v) => finite(v))) target[field] = [...value]
        }
      }
      const pol = snap.policy
      if (pol && typeof pol === 'object') {
        const target = policy as unknown as Record<string, unknown>
        for (const [field, value] of Object.entries(pol)) {
          if (!(field in target)) continue
          if (finite(value)) target[field] = value
          else if (typeof value === 'boolean' && typeof target[field] === 'boolean') target[field] = value
          else if (typeof value === 'string' && typeof target[field] === 'string') target[field] = value
        }
      }
    }

    if (this.configKey !== '') {
      this.grant = undefined
      this.pending = []
      this.dirty = true
    }
    this.resumeSnapshot = undefined
    this.policyInstance = policy
    this.configKey = key
  }

  /** 上下文请求前：计算决策并生成 notice。 */
  prepareNotice(
    projected: ProjectedSessionEntry[],
    latestTokens: number,
    model: PenroModelLike | undefined,
    modelId: string | undefined,
  ): string | undefined {
    if (!this.config.stageFold || this.foldPaused()) return undefined
    const items = itemsFromProjection(projected)
    if (!items || items.length === 0) return undefined
    this.ensurePolicy(model, modelId)
    const policy = this.policyInstance
    if (!policy) return undefined
    const groups = groupsOf(items)
    const nodes = groupsToNodes(groups)
    const decision = policy.decide(nodes, Math.max(0, latestTokens))
    if (!decision.shouldNotify) {
      if (this.grant) {
        this.grant = undefined
        this.dirty = true
      }
      return undefined
    }
    const grant = makeGrant(groups, decision, this.tier, undefined, 'spine_recall')
    if (!grant) return undefined
    this.grant = grant
    this.dirty = true
    return grant.notice
  }

  getGrantState(): LiveCompactFoldGrantState | undefined {
    if (!this.grant) return undefined
    return {
      ...(this.grant.user !== undefined ? { user: this.grant.user } : {}),
      spans: this.grant.spans.map(([k, v]) => [k, v] as [string, string]),
      revisionOnly: this.grant.revisionOnly,
      preset: this.grant.preset,
      fidelityContract: this.grant.fidelityContract,
      notice: this.grant.notice,
      retry: this.grant.retry,
      decision: { ...this.grant.decision },
    }
  }

  /** 校验并暂存一次 fold 调用（归档原子落盘，失败即触发熔断/退避并拒绝）。 */
  queueFold(
    callId: string,
    changes: FoldChange[],
    projected: ProjectedSessionEntry[],
    options: { protectedEntryIds?: ReadonlySet<string> } = {},
  ): { queued: number; targets: string[] } {
    if (!this.config.stageFold) throw Error('Stage fold disabled')
    if (this.foldPaused()) throw Error(STAGE_FOLD_PAUSED_MESSAGE)
    try {
      if (!this.grant) throw Error('No current fold notice')
      const items = itemsFromProjection(projected)
      if (!items) throw Error('Session surface is not foldable')
      const groups = groupsOf(items)
      soloCall(groups, callId, false, 'spine_recall')
      const grant = this.grant
      if (grant.user !== activeUser(groups)) throw Error('No current fold notice')
      const plans = planFold(groups, grant, changes, { toolName: 'spine_recall' })
      const protectedIds = options.protectedEntryIds
      for (const plan of plans) {
        if (new Set(plan.ids).size !== plan.ids.length) throw Error('Duplicate fold targets')
        for (const id of plan.ids) {
          if (protectedIds?.has(id)) throw Error('Protected fold range')
          const entry = projected.find((p) => p.sourceEntry.id === id)
          if ((entry?.messages[0] as { role?: string } | undefined)?.role === 'system') throw Error('Protected fold range')
        }
      }
      const archiveItems = plans.flatMap((plan) => {
        const out = [{
          id: plan.target,
          label: `阶段折叠 ${plan.target}`,
          text: JSON.stringify(plan.messages),
        }]
        if (plan.catalog.length > 0) {
          out.push({ id: `${plan.target}:catalog`, label: `阶段折叠目录 ${plan.target}`, text: plan.catalog })
        }
        return out
      })
      const put = this.store.putMany(archiveItems)
      if (!put.ok) throw Error(`Fold archive failed: ${put.reason}`)
      this.pending = plans
      this.grant = undefined
      this.dirty = true
      this.emit('stage_fold', {
        phase: 'queued',
        plans: plans.length,
        removedTokens: plans.reduce((sum, p) => sum + p.observation.removedTokens, 0),
        summaryTokens: plans.reduce((sum, p) => sum + p.observation.summaryTokens, 0),
      })
      return { queued: plans.length, targets: plans.map((p) => p.target) }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.recordRejection(message)
      throw error
    }
  }

  /** turn_end：把已暂存折叠落到 context_edit 草案；任何失效整批拒绝（fail-closed）。 */
  drainPending(
    projected: ProjectedSessionEntry[],
    protectedEntryIds?: ReadonlySet<string>,
  ): { drafts: ContextEditEntryDraft[]; plans: FoldPlan[] } | undefined {
    if (this.pending.length === 0) return undefined
    const plans = this.pending
    this.pending = []
    this.dirty = true
    const byId = new Map(projected.map((entry) => [entry.sourceEntry.id, entry]))
    const validPlans: FoldPlan[] = []
    const items = itemsFromProjection(projected)
    for (const plan of plans) {
      let previousIndex = -1
      let contiguous = true
      for (const id of plan.ids) {
        const entry = byId.get(id)
        if (!entry) {
          contiguous = false
          break
        }
        const index = projected.indexOf(entry)
        if (previousIndex >= 0 && index !== previousIndex + 1) {
          contiguous = false
          break
        }
        previousIndex = index
        if (protectedEntryIds?.has(id) || entry.messages.some((m) => (m as { role?: string }).role === 'system')) {
          contiguous = false
          break
        }
      }
      if (!contiguous || !items) continue
      const groups = groupsOf(items)
      const spanGroups = groups.filter((g) => plan.ids.includes(g.ids[0] ?? ''))
      if (spanGroups.length === 0 || spanGroups.some((g) => !g.complete || g.ids.some((id) => !plan.ids.includes(id)))) {
        continue
      }
      validPlans.push(plan)
    }
    if (validPlans.length === 0) {
      this.recordRejection('Stale fold landing range')
      this.emit('stage_fold', { phase: 'rejected', plans: plans.length })
      return undefined
    }

    const drafts: ContextEditEntryDraft[] = foldDrafts(validPlans).map((draft) => draft as ContextEditEntryDraft)
    let totalSaved = 0
    for (const plan of validPlans) {
      const first = plan.ids[0]
      if (first) this.foldCards.set(first, plan.target)
      totalSaved += Math.max(0, plan.observation.removedTokens - plan.observation.summaryTokens)
      this.policyInstance?.onCompacted({
        kind: plan.observation.kind,
        pool: plan.observation.pool,
        removedTokens: plan.observation.removedTokens,
        summaryTokens: plan.observation.summaryTokens,
        removedSummaryCount: plan.observation.removedSummaryCount,
        removedSummaryTokens: plan.observation.removedSummaryTokens,
      })
    }
    this.policyInstance?.onSurfaceDelta(-totalSaved)
    this.resetRejections()
    this.telemetry.stageFoldCount += validPlans.length
    this.telemetry.stageFoldSaved += totalSaved
    this.emit('stage_fold', {
      phase: 'landed',
      plans: validPlans.length,
      removedTokens: validPlans.reduce((sum, p) => sum + p.observation.removedTokens, 0),
      summaryTokens: validPlans.reduce((sum, p) => sum + p.observation.summaryTokens, 0),
    })
    return { drafts, plans: validPlans }
  }

  snapshot(): LiveCompactPenroState | undefined {
    const hasTelemetry = (
      this.telemetry.ingressCount > 0
      || this.telemetry.localCutCount > 0
      || this.telemetry.stageFoldCount > 0
      || this.telemetry.nativeCompactionCount > 0
      || this.telemetry.peakTokens > 0
      || this.telemetry.cacheReadTokens > 0
      || this.telemetry.totalMeasuredInputTokens > 0
      || (this.telemetry.activeTokens ?? 0) > 0
      || this.telemetry.appendOnlyReason !== undefined
    )
    if (
      !this.config.stageFold
      && !this.dirty
      && this.foldCards.size === 0
      && this.pending.length === 0
      && this.pendingLocalPrunes.length === 0
      && this.committedFoldIds.length === 0
      && !this.grant
      && !hasTelemetry
    ) {
      return undefined
    }
    const state: LiveCompactPenroState = {
      version: 1,
      preset: this.tier.preset,
    }
    if (this.policyInstance) {
      const est = this.policyInstance.est as unknown as Record<string, unknown>
      const estState: Record<string, number | number[] | boolean | null> = {}
      for (const key of [
        'tau', 'baseTau', 'deltas', 'offloadAlpha', 'offloadBeta', 'ewmaCompactOut',
        'ewmaSummaryRatio', 'ewmaFoldRatio', 'prevLatest', 'stageCalls', 'doneCompactions',
        'archiveMisses', 'missedThisTurn', 'mixedRatio', 'carrySteps', 'intervalSteps', 'offloadDiscounts',
      ]) {
        const value = est[key]
        if (finite(value) || typeof value === 'boolean') estState[key] = value
        else if (Array.isArray(value) && value.every((v) => finite(v))) estState[key] = [...value] as number[]
        else if (value === null || value === undefined) estState[key] = null
      }
      state.est = estState
      const p = this.policyInstance as unknown as Record<string, unknown>
      const policyState: Record<string, number | boolean | string | null> = {}
      for (const key of [
        'rentDone', 'rentActive', 'rentSummary', 'rentMixed', 'justCompacted',
        'lastUrgentHeadroom', 'lastCliffHeadroom', 'activeSplitUnlocked', 'foldAuthorized',
        'foldOnlyLatch', 'emergencyTailStartId',
      ]) {
        const value = p[key]
        if (finite(value) || typeof value === 'boolean' || typeof value === 'string') policyState[key] = value
        else if (value === null || value === undefined) policyState[key] = null
      }
      state.policy = policyState
    }
    const grant = this.getGrantState()
    if (grant) state.grant = grant
    if (this.pending.length > 0) state.pendingFold = this.pending.map(planToState)
    if (this.foldCards.size > 0) state.foldCards = Object.fromEntries(this.foldCards)
    if (this.committedFoldIds.length > 0) state.committedFoldCallIds = [...this.committedFoldIds]
    if (this.pendingLocalPrunes.length > 0) state.pendingLocalPrunes = [...this.pendingLocalPrunes]
    if (hasTelemetry) state.telemetry = this.getTelemetry()
    return state
  }
}

export { PenroSessionRuntime as PenroFoldRuntime }
