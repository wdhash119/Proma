/**
 * Live Compact 阶段折叠（Penro L2，PORTING #70）控制器适配层。
 *
 * 纯规划/校验在 @proma/live-compact 的 penro-fold.ts；本文件负责：
 * - 把 Penro PolicyController 的估算/决策与 Proma 模型费率、上下文窗口对齐；
 * - grant（notice → 工具调用）、pendingFold（工具调用 → turn_end 落地）的跨请求持久化；
 * - 折叠原文与目录写入 Proma fail-closed RecallStore（`fold:<uuid>` / `fold:<uuid>:catalog`）；
 * - 把折叠观测回灌 PolicyController，并在 turn_end 产出 context_edit 草案。
 */

import type {
  LiveCompactFoldGrantState,
  LiveCompactFoldPlanState,
  LiveCompactPenroState,
} from '@proma/shared'
import {
  activeUser,
  foldDrafts,
  groupsOf,
  groupsToNodes,
  makeGrant,
  planFold,
  soloCall,
  type FoldChange,
  type FoldGrant,
  type FoldItem,
  type FoldPlan,
} from '@proma/live-compact'
import type { ContextEditEntryDraft, ProjectedSessionEntry } from '@earendil-works/pi-coding-agent'
import {
  PolicyController,
  POLICY_PRIORS,
  resolveModelConservatism,
} from '@proma/live-compact'
import { resolveModelPriceRates } from './live-compact-economics'
import type { LiveCompactRecallStore } from './live-compact-recall-store'

export interface PenroFoldRuntimeConfig {
  stageFold: boolean
  penroPreset: 'latest' | 'paper-v1' | 'experimental'
  foldConservatism: 'auto' | 'light' | number
  contextWindow: number
}

interface ModelLike {
  id?: string
  api?: string
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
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

export class PenroFoldRuntime {
  private config: PenroFoldRuntimeConfig
  private store: LiveCompactRecallStore
  private emit: (event: string, fields?: Record<string, string | number | boolean | undefined>) => void
  private policy: PolicyController | undefined
  private tier: { preset: string; fidelityContract: boolean; lambda: number; activeWorkHysteresis: number } = {
    preset: 'latest',
    fidelityContract: false,
    lambda: 1,
    activeWorkHysteresis: POLICY_PRIORS.ACTIVE_SKI_RENTAL_MULT,
  }
  private configKey = ''
  private grant: FoldGrant | undefined
  private pending: FoldPlan[] = []
  private foldCards = new Map<string, string>()
  private dirty = false

  constructor(
    config: PenroFoldRuntimeConfig,
    store: LiveCompactRecallStore,
    emit: (event: string, fields?: Record<string, string | number | boolean | undefined>) => void,
    resume: LiveCompactPenroState | undefined,
  ) {
    this.config = config
    this.store = store
    this.emit = emit
    if (resume?.version === 1) {
      if (Array.isArray(resume.pendingFold)) this.pending = resume.pendingFold.slice(0, 16).map(stateToPlan)
      if (resume.foldCards && typeof resume.foldCards === 'object') {
        for (const [entryId, foldId] of Object.entries(resume.foldCards).slice(0, 512)) {
          if (typeof foldId === 'string' && foldId.startsWith('fold:')) this.foldCards.set(entryId, foldId)
        }
      }
      if (resume.grant && typeof resume.grant === 'object') this.grant = resume.grant as FoldGrant
      this.resumeSnapshot = resume
    }
  }

  private resumeSnapshot: LiveCompactPenroState | undefined

  get enabled(): boolean {
    return this.config.stageFold
  }

  get hasPending(): boolean {
    return this.pending.length > 0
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

  get dirtyState(): boolean {
    return this.dirty
  }

  clearDirty(): void {
    this.dirty = false
  }

  /** 会话层新建用户回合：清 grant/活动租金，保留 pending 与 foldCards。 */
  onUserTurn(): void {
    this.policy?.onUserTurn()
    if (this.grant) {
      this.grant = undefined
      this.dirty = true
    }
  }

  private ensurePolicy(model: ModelLike | undefined, modelId: string | undefined): void {
    const id = model?.id ?? modelId ?? ''
    const preset = this.config.penroPreset
    const key = [id, preset, this.config.contextWindow, this.config.foldConservatism].join('|')
    if (this.policy && key === this.configKey) return
    const rates = resolveModelPriceRates({ modelId: id || undefined, cost: model?.cost })
    const conservatism = preset === 'paper-v1'
      ? { lambda: 1, activeWorkHysteresis: POLICY_PRIORS.ACTIVE_SKI_RENTAL_MULT, fidelityContract: false }
      : resolveModelConservatism(id, this.config.foldConservatism)
    const cwRatio = model?.cost && finite(model.cost.cacheWrite) && finite(model.cost.input) && model.cost.input > 0
      ? model.cost.cacheWrite / model.cost.input
      : 1
    const policy = new PolicyController({
      usableWindow: Math.max(1, this.config.contextWindow),
      rates: [rates.input, rates.cacheRead, rates.output],
      ...(rates.pricingCliffTokens !== undefined ? { cliff: rates.pricingCliffTokens } : {}),
      cacheWriteMultiplier: cwRatio,
      preset,
      lambda: conservatism.lambda,
      activeWorkHysteresis: conservatism.activeWorkHysteresis,
    })
    this.tier = { preset, lambda: conservatism.lambda, activeWorkHysteresis: conservatism.activeWorkHysteresis, fidelityContract: conservatism.fidelityContract }
    // 跨请求恢复估算器/租金状态（仅在相同模型与策略下；否则回落先验安全且不丢 foldCards）。
    const snap = this.resumeSnapshot
    if (snap && snap.preset === preset) {
      const est = snap.est
      if (est && typeof est === 'object') {
        const e = policy.est as unknown as Record<string, unknown>
        for (const [field, value] of Object.entries(est)) {
          if (!(field in e)) continue
          if (finite(value) && Number.isFinite(value)) e[field] = value
          else if (typeof value === 'boolean' && typeof e[field] === 'boolean') e[field] = value
          else if (Array.isArray(value) && value.length > 0 && value.every((v) => finite(v))) e[field] = [...value]
        }
      }
      const pol = snap.policy
      if (pol && typeof pol === 'object') {
        const p = policy as unknown as Record<string, unknown>
        for (const [field, value] of Object.entries(pol)) {
          if (!(field in p)) continue
          if (finite(value)) p[field] = value
          else if (typeof value === 'boolean' && typeof p[field] === 'boolean') p[field] = value
          else if (typeof value === 'string' && typeof p[field] === 'string') p[field] = value
        }
      }
    }
    if (this.configKey !== '') {
      // 模型/窗口/预设切换：旧 notice 的 grant 与未落地折叠不再可信。
      this.grant = undefined
      this.pending = []
      this.dirty = true
    }
    this.resumeSnapshot = undefined
    this.policy = policy
    this.configKey = key
  }

  /** 上下文请求前：计算决策并生成 notice；返回要注入的临时文本。 */
  prepareNotice(
    projected: ProjectedSessionEntry[],
    latestTokens: number,
    model: ModelLike | undefined,
    modelId: string | undefined,
  ): string | undefined {
    if (!this.config.stageFold) return undefined
    const items = itemsFromProjection(projected)
    if (!items || items.length === 0) return undefined
    this.ensurePolicy(model, modelId)
    const policy = this.policy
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

  /** 校验并暂存一次 fold 调用（归档在工具执行时立即原子落盘，失败即拒绝）。 */
  queueFold(
    callId: string,
    changes: FoldChange[],
    projected: ProjectedSessionEntry[],
    options: { protectedEntryIds?: ReadonlySet<string> } = {},
  ): { queued: number; targets: string[] } {
    if (!this.config.stageFold) throw Error('Stage fold disabled')
    if (!this.grant) throw Error('No current fold notice')
    const items = itemsFromProjection(projected)
    if (!items) throw Error('Session surface is not foldable')
    const groups = groupsOf(items)
    soloCall(groups, callId, false, 'spine_recall')
    const grant = this.grant
    if (grant.user !== activeUser(groups)) throw Error('No current fold notice')
    const plans = planFold(groups, grant, changes, { toolName: 'spine_recall' })
    // 额外安全：不得折叠 protectCurrentTurn 的条目、不得重复目标、不得跨 system 条目。
    const protectedIds = options.protectedEntryIds
    for (const plan of plans) {
      if (new Set(plan.ids).size !== plan.ids.length) throw Error('Duplicate fold targets')
      for (const id of plan.ids) {
        if (protectedIds?.has(id)) throw Error('Protected fold range')
        const entry = projected.find((p) => p.sourceEntry.id === id)
        const role = entry?.messages[0]?.role
        if (role === 'system') throw Error('Protected fold range')
      }
    }
    // 原文与目录一次原子落盘；失败拒绝，不产生 pending 与任何草案。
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
  }

  /** turn_end：把已暂存折叠落到 context_edit 草案；任何失效都整批拒绝（fail-closed）。 */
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
    for (const plan of plans) {
      let previousIndex = -1
      let contiguous = true
      for (const id of plan.ids) {
        const entry = byId.get(id)
        if (!entry) { contiguous = false; break }
        const index = projected.indexOf(entry)
        if (previousIndex >= 0 && index !== previousIndex + 1) { contiguous = false; break }
        previousIndex = index
        if (protectedEntryIds?.has(id) || entry.messages.some((m) => m.role === 'system')) { contiguous = false; break }
      }
      if (!contiguous) continue
      // 复验序列完整性：折叠范围仍须是完整组、且不包含失败/未完成工具对。
      const items = itemsFromProjection(projected)
      if (!items) continue
      const groups = groupsOf(items)
      const spanGroups = groups.filter((g) => plan.ids.includes(g.ids[0] ?? ''))
      if (spanGroups.length === 0 || spanGroups.some((g) => !g.complete || g.ids.some((id) => !plan.ids.includes(id)))) continue
      validPlans.push(plan)
    }
    if (validPlans.length === 0) {
      this.emit('stage_fold', { phase: 'rejected', plans: plans.length })
      return undefined
    }
    const drafts: ContextEditEntryDraft[] = foldDrafts(validPlans).map((draft) => draft as ContextEditEntryDraft)
    for (const plan of validPlans) {
      const first = plan.ids[0]
      if (first) this.foldCards.set(first, plan.target)
      this.policy?.onCompacted({
        kind: plan.observation.kind,
        pool: plan.observation.pool,
        removedTokens: plan.observation.removedTokens,
        summaryTokens: plan.observation.summaryTokens,
        removedSummaryCount: plan.observation.removedSummaryCount,
        removedSummaryTokens: plan.observation.removedSummaryTokens,
      })
    }
    this.policy?.onSurfaceDelta(-validPlans.reduce((sum, p) => sum + p.observation.removedTokens - p.observation.summaryTokens, 0))
    this.emit('stage_fold', {
      phase: 'landed',
      plans: validPlans.length,
      removedTokens: validPlans.reduce((sum, p) => sum + p.observation.removedTokens, 0),
      summaryTokens: validPlans.reduce((sum, p) => sum + p.observation.summaryTokens, 0),
    })
    return { drafts, plans: validPlans }
  }

  snapshot(): LiveCompactPenroState | undefined {
    if (!this.config.stageFold && !this.dirty && this.foldCards.size === 0 && this.pending.length === 0 && !this.grant) {
      return undefined
    }
    const state: LiveCompactPenroState = {
      version: 1,
      preset: this.tier.preset,
    }
    if (this.policy) {
      const est = this.policy.est as unknown as Record<string, unknown>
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
      const p = this.policy as unknown as Record<string, unknown>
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
    return state
  }
}
