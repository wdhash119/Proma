/**
 * Live Compact 共享经济核（MIT 独立重写）。
 *
 * 仅借鉴 Penro Loop 的缓存等价计价、Beta-Binomial 回读率、复用距离 τ 与步长分位刹车边际思想，
 * 基于 Proma 的 Pi 运行时模型费率与跨进程持久化状态独立实现；零宿主 I/O、零 DSH 源码拷贝。
 */

import type { LiveCompactEconomicsState } from '@proma/shared'

export const ECONOMICS_PRIORS = {
  INIT_REUSE_TAU: 10,
  TAU_MIN: 4,
  TAU_MAX: 40,
  TAU_MAX_STEP_DELTA: 8,
  EWMA_TAU_ALPHA: 0.25,
  ARCHIVE_MISS_BOOST: 1.35,

  INIT_STEP_DELTAS: [480, 915, 1584, 2024] as readonly number[],
  DELTA_WINDOW_LEN: 20,

  INIT_OFFLOAD_ALPHA: 1,
  INIT_OFFLOAD_BETA: 9,
  OFFLOAD_MAX_EFFECTIVE_N: 20,
  OFFLOAD_Q_MAX: 0.85,

  DEFAULT_PREVIEW_TOKENS: 650,
  DEFAULT_RELOAD_SLICE_TOKENS: 1000,
  ROUNDTRIP_IN_TOKENS: 400,
  ROUNDTRIP_OUT_TOKENS: 350,
  USER_TURN_PADDING: 400,

  DEFAULT_READ_HARD_CAP: 12_000,
  BRAKING_P90_MULT: 2,
  BRAKING_MIN_FLOOR: 12_000,
  BRAKING_MAX_CEIL: 24_000,
  BRAKING_WINDOW_FRACTION: 0.35,
  ERROR_INGRESS_FLOOR_TOKENS: 8_000,
} as const

export interface ModelPriceRates {
  input: number
  cacheRead: number
  output: number
  cacheWrite: number
  pricingCliffTokens?: number
}

export interface RateMultipliers {
  kIn: number
  kRewrite: number
  kOut: number
  rCached: number
  cw: number
}

interface CatalogRateEntry {
  rates: readonly [input: number, cacheRead: number, output: number]
  pricingCliffTokens?: number
}

/**
 * 精简参考价目表（USD / 1M tokens）：仅作宿主未提供 `ctx.model.cost` 时的策略兜底，
 * 并记录存在明显阶梯计费悬崖的模型阈值。绝不用于真实账单结算。
 */
const REFERENCE_PRICE_CATALOG: Record<string, CatalogRateEntry> = {
  'gpt-5.4': { rates: [2.5, 0.25, 15], pricingCliffTokens: 272_000 },
  'gpt-5.4-mini': { rates: [0.75, 0.075, 4.5] },
  'gpt-4o': { rates: [2.5, 1.25, 10] },
  'gpt-4.1-mini': { rates: [0.4, 0.1, 1.6] },
  'claude-opus-4-6': { rates: [5, 0.5, 25] },
  'claude-opus-4-7': { rates: [5, 0.5, 25] },
  'claude-sonnet-4-5': { rates: [3, 0.3, 15] },
  'claude-sonnet-4-6': { rates: [3, 0.3, 15] },
  'gemini-2.5-pro': { rates: [1.25, 0.125, 10], pricingCliffTokens: 200_000 },
  'gemini-2.5-flash': { rates: [0.3, 0.03, 2.5] },
  'gemini-2.5-flash-lite': { rates: [0.1, 0.01, 0.4] },
  'deepseek-flash': { rates: [0.15, 0.003, 0.6] },
  'deepseek-v4-flash': { rates: [0.15, 0.003, 0.6] },
  'deepseek-v4.1-flash': { rates: [0.15, 0.003, 0.6] },
  'deepseek-v4-pro': { rates: [0.66, 0.022, 1.98] },
  'glm-5.3': { rates: [1.4, 0.26, 4.4] },
  'glm-5.3-flash': { rates: [0.15, 0.03, 0.5] },
  'qwen3.8-flash': { rates: [0.15, 0.016, 0.47] },
}

const FALLBACK_RATES: readonly [number, number, number] = [10, 1, 50]
const SNAPSHOT_SUFFIX =
  /-(?:20\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])|20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])|(?:preview|exp)-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])|(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))$/

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

export function normalizeModelCatalogKey(modelId: string | undefined): string {
  const bare = modelId?.toLowerCase().split('/').at(-1)?.trim() ?? ''
  if (!bare) return ''
  if (Object.prototype.hasOwnProperty.call(REFERENCE_PRICE_CATALOG, bare)) return bare
  return bare.replace(SNAPSHOT_SUFFIX, '')
}

/**
 * 解析模型费率（策略决策用）：
 * 1. Pi 运行时模型对象 `cost.{input, cacheRead, cacheWrite, output}`；
 * 2. 内置参考价目表；
 * 3. 保守兜底 `[10, 1, 50]`。
 */
export function resolveModelPriceRates(input: {
  modelId?: string
  cost?: {
    input?: number
    output?: number
    cacheRead?: number
    cacheWrite?: number
  }
}): ModelPriceRates {
  const key = normalizeModelCatalogKey(input.modelId)
  const catalog = key && Object.prototype.hasOwnProperty.call(REFERENCE_PRICE_CATALOG, key)
    ? REFERENCE_PRICE_CATALOG[key]
    : undefined
  const pricingCliffTokens = catalog?.pricingCliffTokens

  const host = input.cost
  if (
    host
    && isNonNegativeFinite(host.input)
    && isPositiveFinite(host.cacheRead)
    && isNonNegativeFinite(host.output)
    && host.input >= host.cacheRead
  ) {
    const cacheWrite = isNonNegativeFinite(host.cacheWrite) && host.cacheWrite > 0
      ? host.cacheWrite
      : host.input
    return {
      input: host.input,
      cacheRead: host.cacheRead,
      output: host.output,
      cacheWrite,
      ...(pricingCliffTokens !== undefined ? { pricingCliffTokens } : {}),
    }
  }

  const fallback = catalog?.rates ?? FALLBACK_RATES
  return {
    input: fallback[0],
    cacheRead: fallback[1],
    output: fallback[2],
    cacheWrite: fallback[0],
    ...(pricingCliffTokens !== undefined ? { pricingCliffTokens } : {}),
  }
}

/** 将模型费率折算为以 `cacheRead` 为 1 单位的无量纲倍率。 */
export function computeRateMultipliers(rates: ModelPriceRates, isCacheCold: boolean): RateMultipliers {
  const rCached = Math.max(1e-9, rates.cacheRead)
  const cw = rates.input > 0 && rates.cacheWrite > 0 ? rates.cacheWrite / rates.input : 1
  const kIn = (rates.input * cw) / rCached
  const kRewrite = isCacheCold ? 0 : Math.max(0, kIn - 1)
  const kOut = rates.output / rCached
  return { kIn, kRewrite, kOut, rCached, cw }
}

/** 校验并归一化持久化状态；任何缺失或脏值安全回落到先验。 */
export function normalizeEconomicsState(
  raw?: Partial<LiveCompactEconomicsState> | null,
): LiveCompactEconomicsState {
  const alpha = isPositiveFinite(raw?.offloadAlpha)
    ? clamp(raw.offloadAlpha, 0.01, ECONOMICS_PRIORS.OFFLOAD_MAX_EFFECTIVE_N)
    : ECONOMICS_PRIORS.INIT_OFFLOAD_ALPHA
  const beta = isPositiveFinite(raw?.offloadBeta)
    ? clamp(raw.offloadBeta, 0.01, ECONOMICS_PRIORS.OFFLOAD_MAX_EFFECTIVE_N)
    : ECONOMICS_PRIORS.INIT_OFFLOAD_BETA
  const total = alpha + beta
  const scale = total > ECONOMICS_PRIORS.OFFLOAD_MAX_EFFECTIVE_N
    ? ECONOMICS_PRIORS.OFFLOAD_MAX_EFFECTIVE_N / total
    : 1

  const tau = isPositiveFinite(raw?.tau)
    ? clamp(raw.tau, ECONOMICS_PRIORS.TAU_MIN, ECONOMICS_PRIORS.TAU_MAX)
    : ECONOMICS_PRIORS.INIT_REUSE_TAU

  const validDeltas = Array.isArray(raw?.stepDeltas)
    ? raw.stepDeltas
      .filter((value): value is number => isPositiveFinite(value))
      .map((value) => Math.min(ECONOMICS_PRIORS.DEFAULT_READ_HARD_CAP, Math.round(value)))
      .slice(-ECONOMICS_PRIORS.DELTA_WINDOW_LEN)
    : []
  const stepDeltas = validDeltas.length > 0 ? validDeltas : [...ECONOMICS_PRIORS.INIT_STEP_DELTAS]

  const rentMask = isNonNegativeFinite(raw?.rentMask) ? Math.round(raw.rentMask) : 0

  return {
    offloadAlpha: Number((alpha * scale).toFixed(4)),
    offloadBeta: Number((beta * scale).toFixed(4)),
    tau: Number(tau.toFixed(4)),
    stepDeltas,
    rentMask,
  }
}

export class LiveCompactEconomics {
  private offloadAlpha: number
  private offloadBeta: number
  private tau: number
  private stepDeltas: number[]
  private rentMask: number
  private prevLatestTokens: number | undefined

  constructor(initial?: Partial<LiveCompactEconomicsState> | null) {
    const state = normalizeEconomicsState(initial)
    this.offloadAlpha = state.offloadAlpha
    this.offloadBeta = state.offloadBeta
    this.tau = state.tau
    this.stepDeltas = [...state.stepDeltas]
    this.rentMask = state.rentMask
  }

  toState(): LiveCompactEconomicsState {
    return {
      offloadAlpha: Number(this.offloadAlpha.toFixed(4)),
      offloadBeta: Number(this.offloadBeta.toFixed(4)),
      tau: Number(this.tau.toFixed(4)),
      stepDeltas: [...this.stepDeltas],
      rentMask: Math.round(this.rentMask),
    }
  }

  getTau(): number {
    return this.tau
  }

  getRentMask(): number {
    return this.rentMask
  }

  addRentMask(tokens: number): void {
    if (!isPositiveFinite(tokens)) return
    this.rentMask = Math.round(this.rentMask + tokens)
  }

  resetRentMask(): void {
    this.rentMask = 0
  }

  /** Beta-Binomial 归档回读概率 q（带不确定性下限与上界钳制）。 */
  getOffloadProbability(): number {
    const total = this.offloadAlpha + this.offloadBeta
    const raw = this.offloadAlpha / total
    const uncertaintyFloor = 1 / (Math.min(ECONOMICS_PRIORS.OFFLOAD_MAX_EFFECTIVE_N, total) + 2)
    return clamp(Math.max(raw, uncertaintyFloor), uncertaintyFloor, ECONOMICS_PRIORS.OFFLOAD_Q_MAX)
  }

  /** 观察一步上下文增量（正向且经 readHardCap 截尾）。 */
  observeStep(latestTokens: number, readHardCap = ECONOMICS_PRIORS.DEFAULT_READ_HARD_CAP): void {
    if (!isNonNegativeFinite(latestTokens)) return
    if (this.prevLatestTokens !== undefined) {
      const delta = latestTokens - this.prevLatestTokens
      if (delta > 0) {
        this.stepDeltas.push(Math.min(readHardCap, Math.round(delta)))
        if (this.stepDeltas.length > ECONOMICS_PRIORS.DELTA_WINDOW_LEN) {
          this.stepDeltas.shift()
        }
      }
    }
    this.prevLatestTokens = latestTokens
  }

  /** 更新 Beta-Binomial 回读观测（有效样本上限 20）。 */
  observeOffload(reread: boolean): void {
    const total = this.offloadAlpha + this.offloadBeta
    if (total + 1 > ECONOMICS_PRIORS.OFFLOAD_MAX_EFFECTIVE_N) {
      const scale = (ECONOMICS_PRIORS.OFFLOAD_MAX_EFFECTIVE_N - 1) / total
      this.offloadAlpha *= scale
      this.offloadBeta *= scale
    }
    if (reread) this.offloadAlpha += 1
    else this.offloadBeta += 1
  }

  /** 更新工具内容复用步距 τ（阻尼 + 钳制）。 */
  observeReuse(distanceSteps: number, isArchiveMiss = false): void {
    if (isArchiveMiss) {
      const target = this.tau * ECONOMICS_PRIORS.ARCHIVE_MISS_BOOST
      const next = ECONOMICS_PRIORS.EWMA_TAU_ALPHA * target + (1 - ECONOMICS_PRIORS.EWMA_TAU_ALPHA) * this.tau
      const delta = clamp(next - this.tau, -ECONOMICS_PRIORS.TAU_MAX_STEP_DELTA, ECONOMICS_PRIORS.TAU_MAX_STEP_DELTA)
      this.tau = clamp(this.tau + delta, ECONOMICS_PRIORS.TAU_MIN, ECONOMICS_PRIORS.TAU_MAX)
      return
    }
    if (!isPositiveFinite(distanceSteps)) return
    const winsorized = Math.min(ECONOMICS_PRIORS.TAU_MAX, distanceSteps)
    const mapped = winsorized / Math.LN2
    const next = ECONOMICS_PRIORS.EWMA_TAU_ALPHA * mapped + (1 - ECONOMICS_PRIORS.EWMA_TAU_ALPHA) * this.tau
    const delta = clamp(next - this.tau, -ECONOMICS_PRIORS.TAU_MAX_STEP_DELTA, ECONOMICS_PRIORS.TAU_MAX_STEP_DELTA)
    this.tau = clamp(this.tau + delta, ECONOMICS_PRIORS.TAU_MIN, ECONOMICS_PRIORS.TAU_MAX)
  }

  /** 当前滑动窗口步长分位统计。 */
  getStepStats(): { gP90: number; gMax: number } {
    const sorted = [...this.stepDeltas].sort((a, b) => a - b)
    if (sorted.length === 0) return { gP90: 0, gMax: 0 }
    const p90Idx = Math.min(sorted.length - 1, Math.floor(0.9 * (sorted.length - 1)))
    return {
      gP90: sorted[p90Idx] ?? 0,
      gMax: sorted[sorted.length - 1] ?? 0,
    }
  }

  /** 物理刹车边际（严格钳制在小窗口 35% 与 [12K, 24K] 之间）。 */
  getBrakingMargin(usableWindow: number): number {
    const { gP90, gMax } = this.getStepStats()
    const cap = Math.round(Math.max(1, usableWindow) * ECONOMICS_PRIORS.BRAKING_WINDOW_FRACTION)
    const lo = Math.min(ECONOMICS_PRIORS.BRAKING_MIN_FLOOR, cap)
    const hi = Math.min(ECONOMICS_PRIORS.BRAKING_MAX_CEIL, cap)
    const raw = Math.max(ECONOMICS_PRIORS.BRAKING_P90_MULT * gP90, gMax) + ECONOMICS_PRIORS.USER_TURN_PADDING
    return Math.round(clamp(raw, lo, Math.max(lo, hi)))
  }

  /** 单次重读往返的缓存等价成本。 */
  computeReworkCost(multipliers: RateMultipliers, latestTokens: number, itemTokens = 0): number {
    return Math.max(
      1,
      Math.round(
        Math.max(0, latestTokens)
        + multipliers.kOut * ECONOMICS_PRIORS.ROUNDTRIP_OUT_TOKENS
        + multipliers.kRewrite * ECONOMICS_PRIORS.ROUNDTRIP_IN_TOKENS
        + multipliers.kIn * Math.max(0, itemTokens),
      ),
    )
  }

  /** 计算动态入站归档门槛（非读文件、非错误输出）。 */
  computeIngressThreshold(
    multipliers: RateMultipliers,
    latestTokens: number,
    previewTokens = ECONOMICS_PRIORS.DEFAULT_PREVIEW_TOKENS,
    readHardCap = ECONOMICS_PRIORS.DEFAULT_READ_HARD_CAP,
  ): number {
    const q = this.getOffloadProbability()
    const kRt = this.computeReworkCost(multipliers, latestTokens, ECONOMICS_PRIORS.DEFAULT_RELOAD_SLICE_TOKENS)
    const carryFactor = multipliers.kIn + Math.max(0, Math.round(this.tau))
    const raw = previewTokens + (q * kRt) / Math.max(1e-9, carryFactor)
    return Math.min(readHardCap, Math.max(2 * previewTokens, Math.round(raw)))
  }

  /** 精确判定一次入站归档是否划算。 */
  shouldOffloadIngress(input: {
    multipliers: RateMultipliers
    latestTokens: number
    totalTokens: number
    previewTokens: number
    readHardCap?: number
  }): boolean {
    const readHardCap = input.readHardCap ?? ECONOMICS_PRIORS.DEFAULT_READ_HARD_CAP
    const saved = input.totalTokens - input.previewTokens
    if (saved <= 0 || input.totalTokens < 2 * input.previewTokens) return false
    const q = this.getOffloadProbability()
    const kRt = this.computeReworkCost(
      input.multipliers,
      input.latestTokens,
      Math.min(input.totalTokens, readHardCap),
    )
    const carryFactor = input.multipliers.kIn + Math.max(0, Math.round(this.tau))
    return saved * carryFactor > q * kRt
  }

  /** 融合四线 urgentTokens、物理刹车边际与模型定价悬崖的有效紧急线。 */
  computeEffectiveUrgent(input: {
    urgentTokens: number
    usableWindow: number
    pricingCliffTokens?: number
  }): { effectiveUrgent: number; brakingMargin: number; cliffActive: boolean } {
    const brakingMargin = this.getBrakingMargin(input.usableWindow)
    const brakingLine = Math.max(1, input.usableWindow - brakingMargin)
    const cliffValid = isPositiveFinite(input.pricingCliffTokens) && input.pricingCliffTokens < input.usableWindow
    const cliffLine = cliffValid ? Math.max(1, input.pricingCliffTokens! - brakingMargin) : Number.POSITIVE_INFINITY
    const effectiveUrgent = Math.min(input.urgentTokens, brakingLine, cliffLine)
    const cliffActive = cliffValid && cliffLine <= input.urgentTokens && cliffLine <= brakingLine
    return {
      effectiveUrgent: Math.round(effectiveUrgent),
      brakingMargin,
      cliffActive,
    }
  }
}
