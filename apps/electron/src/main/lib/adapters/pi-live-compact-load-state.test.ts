/**
 * Live Compact 失败态回归。
 *
 * 修正的不变量：请求开关只决定“要不要尝试加载”，不构成“算法已就绪”。
 * 只有 bundled 算法真的导入成功并通过形状闸，才允许 90% 停手线接管原生压缩；
 * 加载 reject 或导出缺件时，原生压缩必须留在 `calculatePiAutoCompactionReserveTokens` 的 80% 安全线，
 * 运行中 disable / re-enable 也不能靠请求开关把 90% 线接回去。
 */

import { describe, expect, mock, test } from 'bun:test'
import * as bundledAlgorithm from '@proma/live-compact'
import {
  calculatePiAutoCompactionReserveTokens,
  calculatePiAutoCompactionReserveTokensWithLiveCompact,
} from '@proma/shared'
import { computeLiveCompactThresholds } from './live-compact-thresholds'
import type { LiveCompactQueryInput } from '../live-compact-settings'

// 适配器模块会间接触达 electron 单例，bun 测试环境里必须先给出最小替身。
// 同时截断唯一通往 electron 的静态边（pi-agent-adapter / pi-builtin-tools → vision-relay-service），
// 让本文件在整目录跑测时也不会因为别的测试先加载了真实 electron 而连坐。
mock.module('../vision-relay-service', () => ({
  inspectImageWithVisionRelay: async () => ({ ok: false, error: 'vision relay disabled in test' }),
  getVisionRelayRouteLabel: () => 'test',
}))
mock.module('electron', () => ({
  shell: { openExternal: async () => undefined, openPath: async () => '' },
  app: { getPath: () => '/tmp', getVersion: () => '0.0.0', isPackaged: false },
  ipcMain: { handle: () => undefined, on: () => undefined, removeHandler: () => undefined },
  BrowserWindow: class {},
  dialog: {},
  Notification: class {},
  nativeTheme: {},
  safeStorage: {},
  powerMonitor: {},
  net: {},
}))

const adapter = await import('./pi-agent-adapter').catch((error: unknown) => {
  // 整目录跑测时，先序测试文件可能已按真名加载 electron，让 pi-agent-adapter 进入错误态，
  // 后续 importer 只能拿到同一条缓存错误；单独跑本文件或用 `bun test --isolate` 不会发生。
  // 只对这种前置性环境污染降级为跳过，其它导入错误照旧抛出，避免掩盖真实回归。
  if (error instanceof Error && /Export named 'shell'|Cannot find module 'electron'/.test(error.message)) {
    return undefined
  }
  throw error
})

if (!adapter) {
  console.warn(
    '[Live Compact 失败态回归] pi-agent-adapter 未能加载（整目录跑测时先序文件已污染 electron），本文件用例被跳过；'
    + '请用 bun test src/main/lib/adapters/pi-live-compact-load-state.test.ts 或加 --isolate 运行。',
  )
}

/** 只在用例内部取模块：describe 体在 collection 期执行，跳过时也会跑。 */
function adapterApi(): NonNullable<typeof adapter> {
  if (!adapter) throw new Error('pi-agent-adapter 未能加载：整目录跑测的环境污染，请单独运行本文件')
  return adapter
}

const WINDOW = 200_000
const nativeReserveTokens = calculatePiAutoCompactionReserveTokens(WINDOW)

const liveCompactInput: LiveCompactQueryInput = {
  enabled: true,
  thresholds: computeLiveCompactThresholds(WINDOW),
  protectCurrentTurn: true,
  configDir: 'D:\\proma-test',
}
const bigGateTokens = liveCompactInput.thresholds.bigGateTokens
const liveCompactReserveTokens = calculatePiAutoCompactionReserveTokensWithLiveCompact(
  WINDOW,
  bigGateTokens,
)

/** 会话侧最小替身：只保留 factories 与 toggle 实际消费的两个字段。 */
interface SessionProbe {
  liveCompact?: { enabled: boolean }
  updateNativeCompactionReserve?: (enabled: boolean) => void
}

const runRequest = {
  requested: true,
  contextWindow: WINDOW,
  bigGateTokens,
}

describe.skipIf(!adapter)('Live Compact 加载状态解析', () => {
  test('Given 算法动态导入 reject When 解析运行态 Then 算法为空且保留线退回原生 80%', async () => {
    const { resolveLiveCompactRun } = adapterApi()
    const run = await resolveLiveCompactRun(runRequest, async () => {
      throw new Error('模拟打包缺件：Cannot find module @proma/live-compact')
    })

    expect(run.algorithm).toBeUndefined()
    expect(run.reserveTokens).toBe(nativeReserveTokens)
    // 两条线确实不同，否则上面的断言无法区分“退回原生”与“照旧 90%”。
    expect(liveCompactReserveTokens).not.toBe(nativeReserveTokens)
  })

  test('Given bundled 模块缺 RecallStore 导出 When 解析运行态 Then 形状闸拦住且退回原生线', async () => {
    const { resolveLiveCompactRun } = adapterApi()
    const run = await resolveLiveCompactRun(runRequest, async () => ({
      ...bundledAlgorithm,
      RecallStore: undefined,
    }))

    expect(run.algorithm).toBeUndefined()
    expect(run.reserveTokens).toBe(nativeReserveTokens)
  })

  test('Given 会话未请求 When 解析运行态 Then 不加载模块且保留线为原生', async () => {
    const { resolveLiveCompactRun } = adapterApi()
    let loadCalls = 0
    const run = await resolveLiveCompactRun(
      { ...runRequest, requested: false },
      async () => {
        loadCalls += 1
        return bundledAlgorithm
      },
    )

    expect(loadCalls).toBe(0)
    expect(run.algorithm).toBeUndefined()
    expect(run.reserveTokens).toBe(nativeReserveTokens)
  })

  test('Given 算法正常 When 解析运行态 Then 算法可用且保留线取本会话停手线', async () => {
    const { resolveLiveCompactRun } = adapterApi()
    const run = await resolveLiveCompactRun(runRequest, async () => bundledAlgorithm)

    expect(run.algorithm?.estimateTokens('hello world')).toBe(3)
    expect(run.reserveTokens).toBe(liveCompactReserveTokens)
  })
})

describe.skipIf(!adapter)('Live Compact 失败态的扩展组装与运行中切换', () => {
  test('Given 加载失败 When 组装 extensions 并 disable/re-enable Then 扩展为空且两次都留在原生线', async () => {
    const { buildLiveCompactExtensionFactories, createNativeCompactionReserveUpdater, resolveLiveCompactRun } = adapterApi()
    const run = await resolveLiveCompactRun(runRequest, async () => {
      throw new Error('模拟加载失败')
    })
    const session: SessionProbe = {}
    const applied: number[] = []
    session.updateNativeCompactionReserve = createNativeCompactionReserveUpdater({
      algorithmLoaded: run.algorithm !== undefined,
      contextWindow: WINDOW,
      bigGateTokens,
      apply: (reserveTokens) => applied.push(reserveTokens),
    })

    const factories = buildLiveCompactExtensionFactories(run.algorithm, liveCompactInput, session, 'session-1')
    expect(factories).toHaveLength(0)

    session.updateNativeCompactionReserve(false)
    session.updateNativeCompactionReserve(true)
    expect(applied).toEqual([nativeReserveTokens, nativeReserveTokens])
  })

  test('Given 算法为空 When 组装 extensions Then 不创建开关引用', () => {
    const { buildLiveCompactExtensionFactories } = adapterApi()
    const session: SessionProbe = {}
    expect(buildLiveCompactExtensionFactories(undefined, liveCompactInput, session, 'session-1')).toHaveLength(0)
    expect(session.liveCompact).toBeUndefined()
  })

  test('Given 算法正常 When 运行中关闭再打开 Then 保留线在原生线与停手线之间来回切换', async () => {
    const { buildLiveCompactExtensionFactories, createNativeCompactionReserveUpdater, resolveLiveCompactRun } = adapterApi()
    const run = await resolveLiveCompactRun(runRequest, async () => bundledAlgorithm)
    const session: SessionProbe = {}
    const applied: number[] = []
    session.updateNativeCompactionReserve = createNativeCompactionReserveUpdater({
      algorithmLoaded: run.algorithm !== undefined,
      contextWindow: WINDOW,
      bigGateTokens,
      apply: (reserveTokens) => applied.push(reserveTokens),
    })

    const factories = buildLiveCompactExtensionFactories(run.algorithm, liveCompactInput, session, 'session-1')
    expect(factories).toHaveLength(1)
    // 会话开关语义保留：工厂仍读共享 ref，初始值来自查询输入。
    expect(session.liveCompact?.enabled).toBe(true)

    session.updateNativeCompactionReserve(false)
    session.updateNativeCompactionReserve(true)
    expect(applied).toEqual([nativeReserveTokens, liveCompactReserveTokens])
  })
})
