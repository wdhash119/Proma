import { describe, expect, test } from 'bun:test'
import {
  PI_LIVE_COMPACT_NATIVE_THRESHOLD_RATIO,
  calculatePiAutoCompactionReserveTokens,
  calculatePiAutoCompactionThresholdTokens,
  calculatePiAutoCompactionReserveTokensWithLiveCompact,
  calculatePiAutoCompactionThresholdTokensWithLiveCompact,
} from './pi-compaction'

describe('Pi 自动压缩预留：现有 80% 行为保持不变', () => {
  test.each([100_000, 128_000, 200_000, 1_000_000])(
    'Given 窗口 %i When 计算预留 Then 仍是 20%% 向上取整',
    (contextWindow) => {
      const reserve = calculatePiAutoCompactionReserveTokens(contextWindow)
      expect(reserve).toBe(Math.ceil(contextWindow * 0.2))
      expect(calculatePiAutoCompactionThresholdTokens(contextWindow)).toBe(contextWindow - reserve)
    },
  )

  test('Given 非法窗口 When 计算 Then 抛 TypeError', () => {
    expect(() => calculatePiAutoCompactionReserveTokens(0)).toThrow(TypeError)
    expect(() => calculatePiAutoCompactionReserveTokens(Number.NaN)).toThrow(TypeError)
    expect(() => calculatePiAutoCompactionThresholdTokens(-1)).toThrow(TypeError)
  })
})

describe('Live Compact 开启时的官方接管线：与本会话停手线同源', () => {
  test('缺省比例常量是 0.9', () => {
    expect(PI_LIVE_COMPACT_NATIVE_THRESHOLD_RATIO).toBe(0.9)
  })

  test.each([
    { contextWindow: 100_000, bigGate: 90_000, threshold: 90_000, reserve: 10_000 },
    { contextWindow: 128_000, bigGate: 115_200, threshold: 115_200, reserve: 12_800 },
    { contextWindow: 200_000, bigGate: 180_000, threshold: 180_000, reserve: 20_000 },
    { contextWindow: 1_000_000, bigGate: 900_000, threshold: 900_000, reserve: 100_000 },
  ])(
    'Given 窗口 $contextWindow 与停手线 $bigGate When 计算 Then 接管线等于停手线、预留 W-threshold',
    ({ contextWindow, bigGate, threshold, reserve }) => {
      expect(calculatePiAutoCompactionThresholdTokensWithLiveCompact(contextWindow, bigGate)).toBe(threshold)
      expect(calculatePiAutoCompactionReserveTokensWithLiveCompact(contextWindow, bigGate)).toBe(reserve)
    },
  )

  test('Given 停手线 60%W When 计算 Then 接管线跟着降到 60%，不再被 10%W 上限约束', () => {
    // 旧公式把 reserve 夹在 10%W；现在只认停手线：停手早，官方就早接手。
    const threshold = calculatePiAutoCompactionThresholdTokensWithLiveCompact(100_000, 60_000)
    expect(threshold).toBe(60_000)
    expect(calculatePiAutoCompactionReserveTokensWithLiveCompact(100_000, 60_000)).toBe(40_000)
  })

  test('Given 停手线超过真实窗口 When 计算 Then 回退 80% 原生安全网而不是关闭压缩', () => {
    expect(calculatePiAutoCompactionThresholdTokensWithLiveCompact(100_000, 650_000)).toBe(80_000)
    expect(calculatePiAutoCompactionReserveTokensWithLiveCompact(100_000, 650_000)).toBe(20_000)
    expect(calculatePiAutoCompactionThresholdTokensWithLiveCompact(128_000, 200_000)).toBe(102_400)
    expect(calculatePiAutoCompactionReserveTokensWithLiveCompact(128_000, 200_000)).toBe(25_600)
    // 极端窗口估算失真：Live Compact 的线全部在窗口外时，原生保护仍必须可达。
    expect(calculatePiAutoCompactionThresholdTokensWithLiveCompact(32_768, 180_000)).toBe(26_214)
    expect(calculatePiAutoCompactionReserveTokensWithLiveCompact(32_768, 180_000)).toBe(6_554)
  })

  test('Given 停手线与窗口不成比例（窗口不一致）When 计算 Then 直取停手线，不按 0.9 重算', () => {
    // 200K 窗口 + 另一档设置的 90K 绝对值停手线：官方压缩在 90K 接手，而不是 0.9*200K。
    expect(calculatePiAutoCompactionThresholdTokensWithLiveCompact(200_000, 90_000)).toBe(90_000)
    expect(calculatePiAutoCompactionReserveTokensWithLiveCompact(200_000, 90_000)).toBe(110_000)
    // 反向：128K 窗口 + 200K 停手线无法交接，回退原生 80% 安全网。
    expect(calculatePiAutoCompactionThresholdTokensWithLiveCompact(128_000, 200_000)).toBe(102_400)
  })

  test.each([
    { contextWindow: 100_001, expected: 90_001 },
    { contextWindow: 100_000, expected: 90_000 },
    { contextWindow: 128_001, expected: 115_201 },
  ])(
    'Given 窗口 $contextWindow 且没给停手线 When 计算缺省 Then round(0.9W) = $expected',
    ({ contextWindow, expected }) => {
      expect(calculatePiAutoCompactionThresholdTokensWithLiveCompact(contextWindow)).toBe(expected)
      expect(calculatePiAutoCompactionReserveTokensWithLiveCompact(contextWindow)).toBe(contextWindow - expected)
    },
  )

  test.each([
    { bigGate: undefined, expected: 90_000 },
    { bigGate: Number.NaN, expected: 90_000 },
    { bigGate: 0, expected: 90_000 },
    { bigGate: -1, expected: 90_000 },
    { bigGate: Number.POSITIVE_INFINITY, expected: 90_000 },
    { bigGate: 0.4, expected: 1 },
    { bigGate: 89_999.6, expected: 90_000 },
  ])(
    'Given 停手线 $bigGate When 缺省或非法 Then 回退 round(0.9W) 并夹到 [1, W-1]',
    ({ bigGate, expected }) => {
      expect(calculatePiAutoCompactionThresholdTokensWithLiveCompact(100_000, bigGate)).toBe(expected)
      expect(calculatePiAutoCompactionReserveTokensWithLiveCompact(100_000, bigGate)).toBe(100_000 - expected)
    },
  )

  test('Given W=1 When 计算 Then 阈值 1、预留 0（Pi 的 W-reserve 也是 1）', () => {
    expect(calculatePiAutoCompactionThresholdTokensWithLiveCompact(1)).toBe(1)
    expect(calculatePiAutoCompactionReserveTokensWithLiveCompact(1)).toBe(0)
    expect(calculatePiAutoCompactionThresholdTokensWithLiveCompact(1, 1)).toBe(1)
  })

  test('Given 极小窗口 W=0.5 When 计算 Then 阈值取窗口本身、预留 0（不制造不可达阈值）', () => {
    expect(calculatePiAutoCompactionThresholdTokensWithLiveCompact(0.5)).toBe(0.5)
    expect(calculatePiAutoCompactionReserveTokensWithLiveCompact(0.5)).toBe(0)
  })

  test('Given 非法窗口 When 计算 Then 与现有导出同样抛 TypeError', () => {
    expect(() => calculatePiAutoCompactionThresholdTokensWithLiveCompact(0)).toThrow(TypeError)
    expect(() => calculatePiAutoCompactionReserveTokensWithLiveCompact(0)).toThrow(TypeError)
    expect(() => calculatePiAutoCompactionThresholdTokensWithLiveCompact(Number.NaN, 90_000)).toThrow(TypeError)
    expect(() => calculatePiAutoCompactionReserveTokensWithLiveCompact(-5)).toThrow(TypeError)
  })

  test('Given 任意合法窗口与停手线 When 计算 Then Pi 的严格大于判定恰在停手线之上成立', () => {
    for (const contextWindow of [100_000, 100_001, 128_000, 200_000, 1_000_000]) {
      for (const bigGate of [1_000, 60_000, 90_000, 650_000]) {
        const threshold = calculatePiAutoCompactionThresholdTokensWithLiveCompact(contextWindow, bigGate)
        const reserve = calculatePiAutoCompactionReserveTokensWithLiveCompact(contextWindow, bigGate)
        // Pi 的 shouldCompact: contextTokens > contextWindow - reserve。
        expect(contextWindow - reserve).toBe(threshold)
        expect(threshold).toBeGreaterThanOrEqual(1)
        expect(threshold).toBeLessThanOrEqual(Math.max(1, contextWindow - 1))
        // 停手线落在窗口内时，接管线就是停手线本身：不早于它，也不晚于它。
        if (bigGate >= 1 && bigGate <= contextWindow - 1) {
          expect(threshold).toBe(Math.round(bigGate))
          // 停手线之前一个 token 不会触发官方压缩。
          expect(threshold - 1 > contextWindow - reserve).toBe(false)
        }
      }
    }
  })

  test('Given 同一窗口 When 对比两条线 Then Live Compact 线不早于缺省 80% 线', () => {
    for (const contextWindow of [100_000, 128_000, 200_000]) {
      const plain = calculatePiAutoCompactionThresholdTokens(contextWindow)
      const live = calculatePiAutoCompactionThresholdTokensWithLiveCompact(contextWindow)
      expect(live).toBeGreaterThan(plain)
    }
  })
})
