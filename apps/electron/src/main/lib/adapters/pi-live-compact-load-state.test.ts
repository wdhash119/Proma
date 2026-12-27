import { afterEach, describe, expect, test } from 'bun:test'
import {
  calculatePiAutoCompactionReserveTokens,
  calculatePiAutoCompactionReserveTokensWithLiveCompact,
} from '@proma/shared'
import { reclaimEnvMocks, resetEnvMocks } from '../test-support/env-mocks'
import { reclaimVisionRelayMock, resetVisionRelayMock } from '../test-support/vision-relay-mock'
import type { LiveCompactQueryInput } from '../live-compact-settings'

reclaimEnvMocks()
reclaimVisionRelayMock()

const adapter = await import('./pi-agent-adapter').catch((error: unknown) => {
  if (error instanceof Error && /Export named 'shell'|Cannot find module 'electron'/.test(error.message)) {
    return undefined
  }
  throw error
})

afterEach(() => {
  resetEnvMocks()
  resetVisionRelayMock()
})

function adapterApi(): NonNullable<typeof adapter> {
  if (!adapter) throw new Error('pi-agent-adapter 未能加载')
  return adapter
}

const WINDOW = 200_000
const nativeReserveTokens = calculatePiAutoCompactionReserveTokens(WINDOW)
const liveCompactReserveTokens = calculatePiAutoCompactionReserveTokensWithLiveCompact(WINDOW)
const liveCompactInput: LiveCompactQueryInput = {
  enabled: true,
  mode: 'fusion',
  ingressOffload: true,
  localCut: true,
  stageFold: true,
  penroPreset: 'latest',
  foldConservatism: 'auto',
  activeWorkHysteresis: 2,
  appendOnlyGuard: 'auto',
  contextWindow: WINDOW,
  configDir: 'D:\\proma-test',
}

interface SessionProbe {
  liveCompact?: { enabled: boolean }
  updateNativeCompactionReserve?: (enabled: boolean) => void
}

describe.skipIf(!adapter)('Live Compact 静态单核运行态解析与 reserve 切换', () => {
  test('Given 未请求且不保留回读工具 When 解析运行态 Then ready 为 false 且留在原生 80% 线', () => {
    const { resolveLiveCompactRun } = adapterApi()
    const run = resolveLiveCompactRun({ requested: false, contextWindow: WINDOW })
    expect(run.ready).toBe(false)
    expect(run.reserveTokens).toBe(nativeReserveTokens)
  })

  test('Given 仅保留回读工具或已冻结 When 解析运行态 Then ready 为 true 且留在原生 80% 线', () => {
    const { resolveLiveCompactRun } = adapterApi()
    expect(resolveLiveCompactRun({ requested: false, keepRecallTool: true, contextWindow: WINDOW })).toEqual({
      ready: true,
      reserveTokens: nativeReserveTokens,
    })
    expect(resolveLiveCompactRun({ requested: true, frozen: true, contextWindow: WINDOW })).toEqual({
      ready: true,
      reserveTokens: nativeReserveTokens,
    })
  })

  test('Given 请求开启且未冻结 When 解析运行态 Then ready 为 true 且取约 90% 窗口安全兜底线', () => {
    const { resolveLiveCompactRun } = adapterApi()
    const run = resolveLiveCompactRun({ requested: true, contextWindow: WINDOW })
    expect(run.ready).toBe(true)
    expect(run.reserveTokens).toBe(liveCompactReserveTokens)
  })

  test('Given 运行中关闭再打开 When updateNativeCompactionReserve Then 在原生线与 90% 线间切换', () => {
    const { buildLiveCompactExtensionFactories, createNativeCompactionReserveUpdater } = adapterApi()
    const session: SessionProbe = {}
    const applied: number[] = []
    session.updateNativeCompactionReserve = createNativeCompactionReserveUpdater({
      algorithmLoaded: true,
      contextWindow: WINDOW,
      apply: (reserveTokens) => applied.push(reserveTokens),
    })

    const factories = buildLiveCompactExtensionFactories(liveCompactInput, session, 'session-1')
    expect(factories).toHaveLength(1)
    expect(session.liveCompact?.enabled).toBe(true)

    session.updateNativeCompactionReserve(false)
    session.updateNativeCompactionReserve(true)
    expect(applied).toEqual([nativeReserveTokens, liveCompactReserveTokens])
  })

  test('Given liveCompact 输入为空 When 组装扩展 Then 返回空数组且不建开关引用', () => {
    const { buildLiveCompactExtensionFactories } = adapterApi()
    const session: SessionProbe = {}
    expect(buildLiveCompactExtensionFactories(undefined, session, 'session-1')).toHaveLength(0)
    expect(session.liveCompact).toBeUndefined()
  })
})
