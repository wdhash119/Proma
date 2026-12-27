import { describe, expect, test } from 'bun:test'
import {
  buildLiveCompactQueryInput,
  resolveLiveCompactContextWindow,
  resolveLiveCompactEnabled,
  resolveLiveCompactModeLayers,
} from './live-compact-settings'

const enabledSettings = { liveCompact: { enabled: true } }
const disabledSettings = { liveCompact: { enabled: false } }
const missingSettings = {}

describe('Live Compact 生效开关解析（全局主闸 + 会话禁用 + Freeze）', () => {
  test('Given 全局关闭 When 会话写 true Then 仍然硬停', () => {
    expect(resolveLiveCompactEnabled({ liveCompact: true }, disabledSettings)).toBe(false)
    expect(resolveLiveCompactEnabled({ liveCompact: true }, missingSettings)).toBe(false)
    expect(resolveLiveCompactEnabled({ liveCompact: true }, undefined)).toBe(false)
  })

  test('Given 全局开启 When 会话未禁用且未冻结 Then 生效', () => {
    expect(resolveLiveCompactEnabled({ liveCompact: true }, enabledSettings)).toBe(true)
    expect(resolveLiveCompactEnabled({}, enabledSettings)).toBe(true)
    expect(resolveLiveCompactEnabled(undefined, enabledSettings)).toBe(true)
    expect(resolveLiveCompactEnabled(null, enabledSettings)).toBe(true)
  })

  test('Given 全局开启 When 会话显式禁用或冻结 Then 返回 false', () => {
    expect(resolveLiveCompactEnabled({ liveCompact: false }, enabledSettings)).toBe(false)
    expect(resolveLiveCompactEnabled({ liveCompact: true, liveCompactFrozen: true }, enabledSettings)).toBe(false)
    expect(resolveLiveCompactEnabled({ liveCompactFrozen: true }, enabledSettings)).toBe(false)
  })
})

describe('Live Compact 三种模式三层映射', () => {
  test('Given fusion / pure_penro / local_only When 映射三层开关 Then 与设计完全一致', () => {
    expect(resolveLiveCompactModeLayers('fusion')).toEqual({
      ingressOffload: true,
      localCut: true,
      stageFold: true,
    })
    expect(resolveLiveCompactModeLayers('pure_penro')).toEqual({
      ingressOffload: true,
      localCut: false,
      stageFold: true,
    })
    expect(resolveLiveCompactModeLayers('local_only')).toEqual({
      ingressOffload: true,
      localCut: true,
      stageFold: false,
    })
  })
})

describe('Live Compact 上下文窗口来源', () => {
  test('Given 渠道手动覆盖窗口 When 解析 Then 优先于模型名推断', () => {
    expect(resolveLiveCompactContextWindow({
      modelId: 'claude-sonnet-4-6',
      modelCapabilities: { contextWindow: 128000 },
    })).toBe(128000)
  })

  test('Given 未知模型 When 无覆盖 Then 保守回落 200K', () => {
    expect(resolveLiveCompactContextWindow({ modelId: 'some-unknown-model' })).toBe(200_000)
    expect(resolveLiveCompactContextWindow({})).toBe(200_000)
  })
})

describe('Live Compact 查询输入组装（v0.23.0 精简契约）', () => {
  test('Given 全局关闭且无历史召回存档 When 组装 Then 返回 undefined', () => {
    expect(buildLiveCompactQueryInput({
      meta: {},
      settings: disabledSettings,
      modelId: 'some-unknown-model',
      configDir: '/tmp/proma',
    })).toBeUndefined()
    expect(buildLiveCompactQueryInput({
      meta: { liveCompact: true },
      settings: disabledSettings,
      modelId: 'some-unknown-model',
      configDir: '/tmp/proma',
    })).toBeUndefined()
  })

  test('Given 全局开启且默认设置 When 组装 Then 返回 fusion 三层全开且无旧阈值字段', () => {
    const input = buildLiveCompactQueryInput({
      meta: {},
      settings: enabledSettings,
      modelId: 'some-unknown-model',
      modelCapabilities: { contextWindow: 200_000 },
      configDir: '/tmp/proma',
    })
    expect(input).toBeDefined()
    expect(input?.enabled).toBe(true)
    expect(input?.frozen).toBeUndefined()
    expect(input?.mode).toBe('fusion')
    expect(input?.ingressOffload).toBe(true)
    expect(input?.localCut).toBe(true)
    expect(input?.stageFold).toBe(true)
    expect(input?.penroPreset).toBe('latest')
    expect(input?.foldConservatism).toBe('auto')
    expect(input?.activeWorkHysteresis).toBe(2)
    expect(input?.appendOnlyGuard).toBe('auto')
    expect(input?.contextWindow).toBe(200_000)
    expect('thresholds' in (input ?? {})).toBe(false)
    expect(() => structuredClone(input)).not.toThrow()
  })

  test('Given 会话级 preset 覆盖与冻结 When 组装 Then 保留 spine_recall 并传 frozen:true', () => {
    const input = buildLiveCompactQueryInput({
      meta: {
        liveCompact: true,
        liveCompactFrozen: true,
        liveCompactPreset: 'paper-v1',
      },
      settings: {
        liveCompact: {
          enabled: true,
          mode: 'pure_penro',
          penroPreset: 'experimental',
          activeWorkHysteresis: 5,
        },
      },
      modelId: 'some-unknown-model',
      configDir: '/tmp/proma',
    })
    expect(input?.enabled).toBe(true)
    expect(input?.frozen).toBe(true)
    expect(input?.mode).toBe('pure_penro')
    expect(input?.localCut).toBe(false)
    expect(input?.stageFold).toBe(true)
    expect(input?.penroPreset).toBe('paper-v1')
    expect(input?.activeWorkHysteresis).toBe(2)
  })

  test('Given 会话被禁用但存在历史召回存档 When 组装 Then 保活 spine_recall', () => {
    const kept = buildLiveCompactQueryInput({
      meta: { liveCompact: false, liveCompactState: { hasActiveRecallHistory: true } },
      settings: enabledSettings,
      modelId: 'some-unknown-model',
      configDir: '/tmp/proma',
    })
    expect(kept?.enabled).toBe(false)
    expect(kept?.keepRecallTool).toBe(true)
  })
})
