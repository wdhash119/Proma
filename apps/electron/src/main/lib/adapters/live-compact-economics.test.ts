import { describe, expect, test } from 'bun:test'
import {
  computeRateMultipliers,
  ECONOMICS_PRIORS,
  LiveCompactEconomics,
  normalizeEconomicsState,
  resolveModelPriceRates,
} from './live-compact-economics'

describe('live-compact-economics: 费率解析与倍率', () => {
  test('优先使用宿主 ctx.model.cost', () => {
    const rates = resolveModelPriceRates({
      modelId: 'deepseek-v4.1-flash',
      cost: { input: 2, cacheRead: 0.2, cacheWrite: 2.5, output: 8 },
    })
    expect(rates).toEqual({
      input: 2,
      cacheRead: 0.2,
      output: 8,
      cacheWrite: 2.5,
    })
    const warm = computeRateMultipliers(rates, false)
    expect(warm.kIn).toBeCloseTo(12.5, 4)
    expect(warm.kRewrite).toBeCloseTo(11.5, 4)
    expect(warm.kOut).toBeCloseTo(40, 4)

    const cold = computeRateMultipliers(rates, true)
    expect(cold.kRewrite).toBe(0)
  })

  test('缺失 cost 时回落参考价目表并保留 pricingCliffTokens', () => {
    const gemini = resolveModelPriceRates({ modelId: 'google/gemini-2.5-pro-2026-05-01' })
    expect(gemini.pricingCliffTokens).toBe(200_000)
    expect(gemini.input).toBe(1.25)

    const unknown = resolveModelPriceRates({ modelId: 'custom/unknown-model' })
    expect(unknown.input).toBe(10)
    expect(unknown.cacheRead).toBe(1)
    expect(unknown.pricingCliffTokens).toBeUndefined()
  })
})

describe('live-compact-economics: 在线估计器与持久化', () => {
  test('脏状态安全回落先验，合法状态往返一致', () => {
    const dirty = normalizeEconomicsState({
      offloadAlpha: Number.NaN,
      offloadBeta: -5,
      tau: 999,
      stepDeltas: [-10, Number.POSITIVE_INFINITY],
      rentMask: -1,
    })
    expect(dirty.offloadAlpha).toBe(ECONOMICS_PRIORS.INIT_OFFLOAD_ALPHA)
    expect(dirty.offloadBeta).toBe(ECONOMICS_PRIORS.INIT_OFFLOAD_BETA)
    expect(dirty.tau).toBe(ECONOMICS_PRIORS.TAU_MAX)
    expect(dirty.stepDeltas).toEqual([...ECONOMICS_PRIORS.INIT_STEP_DELTAS])
    expect(dirty.rentMask).toBe(0)

    const econ = new LiveCompactEconomics({
      offloadAlpha: 2,
      offloadBeta: 8,
      tau: 12,
      stepDeltas: [500, 1000, 1500],
      rentMask: 3200,
    })
    const resumed = new LiveCompactEconomics(econ.toState())
    expect(resumed.toState()).toEqual(econ.toState())
  })

  test('Beta-Binomial 回读率与 τ 随反馈单调收敛且受钳制', () => {
    const econ = new LiveCompactEconomics()
    const q0 = econ.getOffloadProbability()
    const tau0 = econ.getTau()

    econ.observeOffload(true)
    econ.observeOffload(true)
    expect(econ.getOffloadProbability()).toBeGreaterThan(q0)

    econ.observeReuse(6, true)
    expect(econ.getTau()).toBeGreaterThan(tau0)

    for (let i = 0; i < 40; i += 1) econ.observeOffload(true)
    expect(econ.getOffloadProbability()).toBeLessThanOrEqual(ECONOMICS_PRIORS.OFFLOAD_Q_MAX)
  })

  test('高缓存价差模型比低价差模型具有更高的入站归档净收益驱动', () => {
    const econ = new LiveCompactEconomics()
    const flashMult = computeRateMultipliers(resolveModelPriceRates({ modelId: 'deepseek-v4.1-flash' }), false)
    const gpt4oMult = computeRateMultipliers(resolveModelPriceRates({ modelId: 'gpt-4o' }), false)

    const flashThreshold = econ.computeIngressThreshold(flashMult, 80_000, 650)
    const gpt4oThreshold = econ.computeIngressThreshold(gpt4oMult, 80_000, 650)
    expect(flashThreshold).toBeLessThanOrEqual(gpt4oThreshold)
  })

  test('pricingCliff 与 brakingMargin 联合收紧 effectiveUrgent', () => {
    const econ = new LiveCompactEconomics()
    const res = econ.computeEffectiveUrgent({
      urgentTokens: 750_000,
      usableWindow: 1_000_000,
      pricingCliffTokens: 200_000,
    })
    expect(res.cliffActive).toBe(true)
    expect(res.effectiveUrgent).toBeLessThan(200_000)
    expect(res.effectiveUrgent).toBe(200_000 - res.brakingMargin)
  })
})
