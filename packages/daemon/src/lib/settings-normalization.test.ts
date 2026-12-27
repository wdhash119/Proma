import { describe, expect, test } from 'bun:test'
import { mergeLiveCompactSettings, normalizeLiveCompactSettings } from './settings-service'

describe('Live Compact 设置归一化（v0.23.0 精简架构）', () => {
  test('Given 旧配置或空对象 When 归一化 Then 安全落回精简缺省并忽略废弃四条线字段', () => {
    const legacy = normalizeLiveCompactSettings({
      enabled: true,
      lineMode: 'origin',
      strategy: 'spine_cards',
      protectCurrentTurn: false,
      midTurn: false,
      economicsGate: false,
      ratios: { trigger: 0.4, keepRound: 0.2, urgent: 0.7, bigGate: 0.85 },
      absolute: { triggerTokens: 10000, keepRoundTokens: 20000, urgentTokens: 30000, bigGateTokens: 40000 },
    })
    expect(legacy).toEqual({
      enabled: true,
      mode: 'fusion',
      penroPreset: 'latest',
      foldConservatism: 'auto',
      activeWorkHysteresis: 2,
      appendOnlyGuard: 'auto',
      showEvents: true,
    })

    for (const input of [{}, undefined, null, 'live-compact', 42, true]) {
      expect(normalizeLiveCompactSettings(input)).toEqual({
        enabled: false,
        mode: 'fusion',
        penroPreset: 'latest',
        foldConservatism: 'auto',
        activeWorkHysteresis: 2,
        appendOnlyGuard: 'auto',
        showEvents: true,
      })
    }
  })

  test('Given enabled 为非布尔真值 When 归一化 Then 仍然关闭', () => {
    expect(normalizeLiveCompactSettings({ enabled: 'true' }).enabled).toBe(false)
    expect(normalizeLiveCompactSettings({ enabled: 1 }).enabled).toBe(false)
  })

  test('Given mode / penroPreset / appendOnlyGuard 合法与脏值 When 归一化 Then 正确保留或回落', () => {
    expect(normalizeLiveCompactSettings({ enabled: true, mode: 'pure_penro' }).mode).toBe('pure_penro')
    expect(normalizeLiveCompactSettings({ enabled: true, mode: 'local_only' }).mode).toBe('local_only')
    expect(normalizeLiveCompactSettings({ enabled: true, mode: 'bad' }).mode).toBe('fusion')

    expect(normalizeLiveCompactSettings({ enabled: true, penroPreset: 'vnext' }).penroPreset).toBe('latest')
    expect(normalizeLiveCompactSettings({ enabled: true, penroPreset: 'paper-v1' }).penroPreset).toBe('paper-v1')
    expect(normalizeLiveCompactSettings({ enabled: true, penroPreset: 'experimental' }).penroPreset).toBe('experimental')
    expect(normalizeLiveCompactSettings({ enabled: true, penroPreset: 'invalid' }).penroPreset).toBe('latest')

    expect(normalizeLiveCompactSettings({ enabled: true, appendOnlyGuard: 'on' }).appendOnlyGuard).toBe('on')
    expect(normalizeLiveCompactSettings({ enabled: true, appendOnlyGuard: 'off' }).appendOnlyGuard).toBe('off')
    expect(normalizeLiveCompactSettings({ enabled: true, appendOnlyGuard: 'bad' }).appendOnlyGuard).toBe('auto')
  })

  test('Given foldConservatism 与 activeWorkHysteresis When 归一化 Then 正有限数保留，paper-v1 迟滞固定 2', () => {
    expect(normalizeLiveCompactSettings({ enabled: true, foldConservatism: 'light' }).foldConservatism).toBe('light')
    expect(normalizeLiveCompactSettings({ enabled: true, foldConservatism: 1.75 }).foldConservatism).toBe(1.75)
    expect(normalizeLiveCompactSettings({ enabled: true, foldConservatism: -2 }).foldConservatism).toBe('auto')
    expect(normalizeLiveCompactSettings({ enabled: true, foldConservatism: 0 }).foldConservatism).toBe('auto')

    expect(normalizeLiveCompactSettings({ enabled: true, activeWorkHysteresis: 3.5 }).activeWorkHysteresis).toBe(3.5)
    expect(normalizeLiveCompactSettings({ enabled: true, activeWorkHysteresis: 0 }).activeWorkHysteresis).toBe(2)
    expect(normalizeLiveCompactSettings({ enabled: true, penroPreset: 'paper-v1', activeWorkHysteresis: 5 }).activeWorkHysteresis).toBe(2)
  })

  test('Given showEvents When 显式 false 或脏值 Then 仅显式 false 隐藏', () => {
    expect(normalizeLiveCompactSettings({ enabled: true, showEvents: false }).showEvents).toBe(false)
    expect(normalizeLiveCompactSettings({ enabled: false, showEvents: false }).showEvents).toBe(false)
    expect(normalizeLiveCompactSettings({ enabled: true, showEvents: 'false' }).showEvents).toBe(true)
    expect(normalizeLiveCompactSettings({ enabled: true, showEvents: 0 }).showEvents).toBe(true)
  })

  test('Given 补丁合并 When 省略字段 Then 保留磁盘现值', () => {
    const onDisk = normalizeLiveCompactSettings({
      enabled: true,
      mode: 'pure_penro',
      penroPreset: 'experimental',
      foldConservatism: 'light',
      activeWorkHysteresis: 3,
      appendOnlyGuard: 'on',
      showEvents: false,
    })
    const merged = mergeLiveCompactSettings(onDisk, { mode: 'local_only' })
    expect(merged).toEqual({
      ...onDisk,
      mode: 'local_only',
    })
    expect(mergeLiveCompactSettings(onDisk, undefined)).toEqual(onDisk)
  })
})
