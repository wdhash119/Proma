import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as bundledAlgorithm from '@proma/live-compact'
import {
  REQUIRED_ALGORITHM_CONSTANT_EXPORTS,
  REQUIRED_ALGORITHM_EXPORTS,
  loadLiveCompactAlgorithm,
  validateAlgorithmShape,
} from './live-compact-algorithm-loader'

const loaderSource = readFileSync(join(import.meta.dir, 'live-compact-algorithm-loader.ts'), 'utf8')

describe('Live Compact 算法加载器：bundled 单路', () => {
  test('Given 加载 When 解析 Then 直接返回随包算法', async () => {
    const algorithm = await loadLiveCompactAlgorithm()
    // 用一个纯函数证明拿到的是可执行的随包算法，而不是只过了一遍形状校验。
    expect(algorithm.estimateTokens('hello world')).toBe(3)
    expect(typeof algorithm.selectNewestChunk).toBe('function')
    expect(typeof algorithm.RecallStore).toBe('function')
  })

  test('Given 加载器源码 When 检查 Then 不再有覆盖层、active.json 或 jiti 痕迹', () => {
    // 运行时在线更新已取消：任何一条回潮都会让「算法只有一份」的结构承诺失效。
    expect(loaderSource).not.toContain('createJiti')
    expect(loaderSource).not.toContain('resolveLiveCompactManifestPath')
    expect(loaderSource).not.toContain('OVERRIDE_ENTRY_CANDIDATES')
    expect(loaderSource).not.toContain('loadLiveCompactSourceModule')
    expect(loaderSource).toContain('loadLiveCompactAlgorithm')
  })
})

describe('Live Compact 算法加载器：形状闸', () => {
  test('Given bundled 模块 When 校验 Then 全部必需导出命中', () => {
    const validation = validateAlgorithmShape(bundledAlgorithm)
    expect('algorithm' in validation).toBe(true)
  })

  test('Given 必需导出清单 When 与实际消费面比对 Then 覆盖胶层用到的算法入口', () => {
    expect([...REQUIRED_ALGORITHM_EXPORTS].sort() as string[]).toEqual(
      [
        'RecallStore',
        'backgroundJobId',
        'callCommand',
        'callFilePath',
        'createOfficialCompactionTracker',
        'estimateTokens',
        'fallbackProviderURL',
        'inCooldownWindow',
        'insertCardUsageLine',
        'isCheckpointEntry',
        'latestOfficialCompaction',
        'lookupProviderURL',
        'midTurnSkipReason',
        'recallHint',
        'recallResult',
        'resolveEngine',
        'selectNewestChunk',
      ].sort(),
    )
  })

  test('Given 非对象 When 校验 Then 报告全部缺失', () => {
    const validation = validateAlgorithmShape(null)
    expect('missing' in validation).toBe(true)
    if ('missing' in validation) {
      expect(validation.missing).toHaveLength(
        REQUIRED_ALGORITHM_EXPORTS.length + REQUIRED_ALGORITHM_CONSTANT_EXPORTS.length,
      )
    }
  })

  test('Given 导出是函数但声明为常量 When 校验 Then 仍通过（形状只查胶层实际调用面）', () => {
    // plan.ts 的 MARK/RAIL_TOKENS 等常量不在必需清单里：胶层不消费它们，
    // 算法常量由包内测试与 PORTING 台账把关。
    const validation = validateAlgorithmShape({ ...bundledAlgorithm })
    expect('algorithm' in validation).toBe(true)
    expect(REQUIRED_ALGORITHM_EXPORTS).not.toContain('MARK')
  })

  test('Given 轮中预算常量 When 校验 Then 必须是有限数字且缺件会报缺失', () => {
    expect([...REQUIRED_ALGORITHM_CONSTANT_EXPORTS].sort()).toEqual([
      'MID_TURN_MAX_CUTS',
      'MID_TURN_MIN_GAIN',
      'MID_TURN_REWRITE_LIMIT',
      'MID_TURN_STEP_GAP',
      'MID_TURN_WINDOW',
    ])
    const validation = validateAlgorithmShape({ ...bundledAlgorithm, MID_TURN_MIN_GAIN: Number.NaN })
    expect('missing' in validation).toBe(true)
    if ('missing' in validation) expect(validation.missing).toContain('MID_TURN_MIN_GAIN')
  })
})