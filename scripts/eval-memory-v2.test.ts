import { describe, expect, test } from 'bun:test'
import { runMemoryV2Eval } from './eval-memory-v2'

describe('scripts/eval-memory-v2 (§7.2 本地记忆增益评测)', () => {
  test('P0+P1+P2 在召回率、过期沿用、重复/断链清理与首轮工具调用上均显著优于 Baseline', () => {
    const report = runMemoryV2Eval()
    expect(report.metrics).toHaveLength(3)

    const baseline = report.metrics.find((m) => m.config === 'Baseline')!
    const p0 = report.metrics.find((m) => m.config === 'P0')!
    const fullV2 = report.metrics.find((m) => m.config === 'P0+P1+P2')!

    // P0 显著降低首轮冷启动工具调用，且委派子会话 Token 预算低于主会话
    expect(p0.avgFirstTurnToolCalls).toBeLessThan(baseline.avgFirstTurnToolCalls)
    expect(p0.avgExtraInputTokensMain).toBeGreaterThan(0)
    expect(p0.avgExtraInputTokensDelegation).toBeLessThan(p0.avgExtraInputTokensMain)

    // P0+P1+P2 经 Transcript 核验 + Dreaming 纠错 + 块级操作 & 混合检索后，召回拉满、零过期沿用、零断链/重复
    expect(fullV2.keyFactRecallRate).toBe(100)
    expect(fullV2.keyFactRecallRate).toBeGreaterThan(baseline.keyFactRecallRate)
    expect(fullV2.staleFactReuseCount).toBe(0)
    expect(baseline.staleFactReuseCount).toBeGreaterThan(0)
    expect(fullV2.duplicateFindingCount).toBe(0)
    expect(fullV2.brokenRouteAndLinkCount).toBe(0)
    expect(baseline.brokenRouteAndLinkCount).toBeGreaterThan(0)

    // 新增图谱扩散与枢纽抗噪夹具回归断言：显式+隐式二跳桥接全量召回、精准目标进入 Top-3、枢纽噪声低于 Baseline
    expect(report.graphProbeCount).toBe(3)
    expect(report.scenarios).toContain('two_hop_bridge')
    expect(report.scenarios).toContain('implicit_symbol_bridge')
    expect(report.scenarios).toContain('hub_noise_resistance')
    expect(fullV2.twoHopBridgeRecallRate).toBe(100)
    expect(fullV2.twoHopBridgeRecallRate).toBeGreaterThan(baseline.twoHopBridgeRecallRate)
    expect(fullV2.hubTargetTop3RecallRate).toBe(100)
    expect(fullV2.hubNoiseTop3Count).toBeLessThan(baseline.hubNoiseTop3Count)
  })
})
