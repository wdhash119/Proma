import { describe, expect, test } from 'bun:test'
import { readAppFile } from '../../../test-support/read-app-file'
import {
  calculateCacheHitRate,
  formatCompactTokenCount,
  LIVE_COMPACT_BUTTON_TOOLTIPS,
  resolveLiveCompactButtonState,
} from './live-compact-button'

describe('Live Compact 胶囊状态机与格式化', () => {
  test('Given 全局关闭 When 任意会话取值 Then 禁用并提示先去设置启用', () => {
    for (const sessionLiveCompact of [undefined, true, false]) {
      const state = resolveLiveCompactButtonState({ globalEnabled: false, sessionLiveCompact })
      expect(state.status).toBe('globalOff')
      expect(state.effective).toBe(false)
      expect(state.disabled).toBe(true)
      expect(state.tooltip).toBe(LIVE_COMPACT_BUTTON_TOOLTIPS.globalOff)
    }
  })

  test('Given 全局开启且会话未禁用未冻结 When 解析 Then active 并展示紧凑水位或净省', () => {
    const idle = resolveLiveCompactButtonState({ globalEnabled: true, sessionLiveCompact: undefined })
    expect(idle.status).toBe('active')
    expect(idle.effective).toBe(true)
    expect(idle.pillLabel).toBe('运行中')

    const withTelemetry = resolveLiveCompactButtonState({
      globalEnabled: true,
      sessionLiveCompact: true,
      telemetry: {
        ingressCount: 1,
        ingressSaved: 1000,
        localCutCount: 2,
        localCutSaved: 3500,
        stageFoldCount: 0,
        stageFoldSaved: 0,
        nativeCompactionCount: 0,
        peakTokens: 120_000,
        cacheReadTokens: 80_000,
        totalMeasuredInputTokens: 100_000,
        activeTokens: 90_000,
        contextWindow: 200_000,
      },
    })
    expect(withTelemetry.pillLabel).toBe('45%')
    expect(withTelemetry.cacheHitRate).toBe(80)
    expect(withTelemetry.totalSavedTokens).toBe(4500)
  })

  test('Given 会话处于 Freeze 或 append-only 保护 When 解析 Then 准确映射状态标签', () => {
    const frozen = resolveLiveCompactButtonState({
      globalEnabled: true,
      sessionLiveCompact: true,
      sessionFrozen: true,
    })
    expect(frozen.status).toBe('frozen')
    expect(frozen.effective).toBe(false)
    expect(frozen.frozen).toBe(true)
    expect(frozen.pillLabel).toBe('已暂停')

    const guarded = resolveLiveCompactButtonState({
      globalEnabled: true,
      sessionLiveCompact: true,
      telemetry: {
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
        appendOnlyReason: 'protected-replay',
      },
    })
    expect(guarded.status).toBe('active')
    expect(guarded.pillLabel).toBe('只追加')
  })

  test('Given 会话显式禁用 When 解析 Then disabled 状态且可点击面板重新开启', () => {
    const state = resolveLiveCompactButtonState({ globalEnabled: true, sessionLiveCompact: false })
    expect(state.status).toBe('disabled')
    expect(state.effective).toBe(false)
    expect(state.disabled).toBe(false)
    expect(state.nextSessionValue).toBe(true)
    expect(state.pillLabel).toBe('已禁用')
  })

  test('Given 格式化辅助函数 When 传入边界值 Then 输出稳定紧凑格式', () => {
    expect(formatCompactTokenCount(undefined)).toBe('—')
    expect(formatCompactTokenCount(420)).toBe('420')
    expect(formatCompactTokenCount(12_340)).toBe('12.3K')
    expect(formatCompactTokenCount(1_250_000)).toBe('1.3M')
    expect(calculateCacheHitRate(undefined)).toBeNull()
  })
})

describe('AgentView 工具栏胶囊接线', () => {
  test('Given AgentView When 检查工具栏项 Then 挂载 LiveCompactDockPopover 并走控制 IPC', () => {
    const view = readAppFile('src/renderer/components/agent/AgentView.tsx')
    expect(view).toContain("key: 'live-compact'")
    expect(view).toContain('<LiveCompactDockPopover')
    expect(view).toContain('window.electronAPI.updateSessionLiveCompactControl({')
    expect(view).toContain('sessionFrozen: sessionMeta?.liveCompactFrozen === true')
    expect(view).toContain('sessionMeta?.liveCompactState?.penro?.telemetry')
  })

  test('Given 全局主闸 atom When 检查 Then 启动与设置页保存都同步它', () => {
    const atoms = readAppFile('src/renderer/atoms/agent-atoms.ts')
    expect(atoms).toContain('export const liveCompactGlobalEnabledAtom = atom<boolean>(false)')
    const main = readAppFile('src/renderer/main.tsx')
    expect(main).toContain('setLiveCompactGlobalEnabled(settings.liveCompact?.enabled === true)')
    const settings = readAppFile('src/renderer/components/settings/LiveCompactSettings.tsx')
    expect(settings).toContain('setGlobalEnabledAtom')
  })
})
