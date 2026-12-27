/**
 * Live Compact 会话工具栏胶囊与控制状态机（纯函数，便于单测）。
 *
 * 生效语义必须与主进程 `resolveLiveCompactEnabled` 完全一致：
 *   effective = globalEnabled && (meta.liveCompact !== false) && (meta.liveCompactFrozen !== true)
 */

import type { LiveCompactMode, LiveCompactPenroPreset, LiveCompactTelemetryState } from '@proma/shared'

export const LIVE_COMPACT_BUTTON_TOOLTIPS = {
  on: 'Live Compact 运行中（点击查看统计与控制）',
  frozen: 'Live Compact 已暂停（Freeze，仍可回读原文）',
  off: 'Live Compact 已禁用（点击查看与重新开启）',
  globalOff: '先在设置 → Live Compact 中启用全局开关',
} as const

export interface LiveCompactButtonInput {
  globalEnabled: boolean
  sessionLiveCompact: boolean | undefined
  sessionFrozen?: boolean
  telemetry?: LiveCompactTelemetryState
  pending?: boolean
}

export type LiveCompactStatusKind = 'active' | 'frozen' | 'disabled' | 'globalOff'

export interface LiveCompactButtonState {
  status: LiveCompactStatusKind
  /** 当前会话是否实际执行新增压缩。 */
  effective: boolean
  /** 控件是否处于全局关闭禁用态。 */
  disabled: boolean
  /** 是否处于冻结（Freeze）态。 */
  frozen: boolean
  /** 切换启用/禁用时应写入会话 meta 的显式布尔值。 */
  nextSessionValue: boolean
  /** 工具栏胶囊右侧紧凑文案。 */
  pillLabel: string
  /** 命中率（0..100 整数）或 null。 */
  cacheHitRate: number | null
  /** 累计预计净省 token（L1 + L2 + L3）。 */
  totalSavedTokens: number
  tooltip: string
  ariaLabel: string
}

/** 紧凑格式化 token 数（如 850 / 12.4K / 1.2M；无数据返回 '—'）。 */
export function formatCompactTokenCount(value: number | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '—'
  if (value < 1000) return String(Math.round(value))
  if (value < 1_000_000) return `${Number((value / 1000).toFixed(1))}K`
  return `${Number((value / 1_000_000).toFixed(1))}M`
}

/** 计算累计 KV 缓存命中率（0..100 整数百分比）；无统计输入返回 null。 */
export function calculateCacheHitRate(telemetry: LiveCompactTelemetryState | undefined): number | null {
  if (!telemetry) return null
  const measured = telemetry.totalMeasuredInputTokens
  const cacheRead = telemetry.cacheReadTokens
  if (!Number.isFinite(measured) || measured <= 0 || !Number.isFinite(cacheRead) || cacheRead < 0) {
    return null
  }
  return Math.min(100, Math.round((cacheRead / measured) * 100))
}

/** 将 append-only 保护原因映射为中文标签。 */
export function resolveAppendOnlyLabel(reason: LiveCompactTelemetryState['appendOnlyReason']): string | null {
  switch (reason) {
    case 'forced':
      return '强制只追加保护'
    case 'protected-replay':
      return '签名推理只追加保护'
    case 'responses':
      return 'Responses 只追加保护'
    default:
      return null
  }
}

export function resolveModeLabel(mode: LiveCompactMode | undefined): string {
  switch (mode) {
    case 'pure_penro':
      return '原生 Penro Loop'
    case 'local_only':
      return '仅本地裁剪'
    case 'fusion':
    default:
      return '三层融合'
  }
}

export function resolvePresetLabel(preset: LiveCompactPenroPreset | undefined): string {
  switch (preset) {
    case 'paper-v1':
      return 'paper-v1'
    case 'experimental':
      return 'experimental'
    case 'latest':
    default:
      return 'latest'
  }
}

/** 解析会话工具栏胶囊的显示与操作语义。 */
export function resolveLiveCompactButtonState(
  input: LiveCompactButtonInput,
): LiveCompactButtonState {
  const telemetry = input.telemetry
  const cacheHitRate = calculateCacheHitRate(telemetry)
  const totalSavedTokens = telemetry
    ? Math.max(0, (telemetry.ingressSaved || 0) + (telemetry.localCutSaved || 0) + (telemetry.stageFoldSaved || 0))
    : 0

  if (!input.globalEnabled) {
    return {
      status: 'globalOff',
      effective: false,
      disabled: true,
      frozen: false,
      nextSessionValue: false,
      pillLabel: '已关闭',
      cacheHitRate,
      totalSavedTokens,
      tooltip: LIVE_COMPACT_BUTTON_TOOLTIPS.globalOff,
      ariaLabel: 'Live Compact（全局开关未启用）',
    }
  }

  if (input.sessionLiveCompact === false) {
    return {
      status: 'disabled',
      effective: false,
      disabled: input.pending === true,
      frozen: false,
      nextSessionValue: true,
      pillLabel: '已禁用',
      cacheHitRate,
      totalSavedTokens,
      tooltip: LIVE_COMPACT_BUTTON_TOOLTIPS.off,
      ariaLabel: 'Live Compact 已禁用（点击展开控制面板）',
    }
  }

  if (input.sessionFrozen === true) {
    return {
      status: 'frozen',
      effective: false,
      disabled: input.pending === true,
      frozen: true,
      nextSessionValue: false,
      pillLabel: '已暂停',
      cacheHitRate,
      totalSavedTokens,
      tooltip: LIVE_COMPACT_BUTTON_TOOLTIPS.frozen,
      ariaLabel: 'Live Compact 已暂停（点击展开控制面板）',
    }
  }

  const guardLabel = resolveAppendOnlyLabel(telemetry?.appendOnlyReason)
  const usagePercent = telemetry?.activeTokens && telemetry.contextWindow && telemetry.contextWindow > 0
    ? Math.min(100, Math.round((telemetry.activeTokens / telemetry.contextWindow) * 100))
    : null
  let pillLabel = '运行中'
  if (guardLabel) {
    pillLabel = '只追加'
  } else if (usagePercent !== null) {
    pillLabel = `${usagePercent}%`
  } else if (totalSavedTokens > 0) {
    pillLabel = `-${formatCompactTokenCount(totalSavedTokens)}`
  }

  // 胶囊本身只显示着色图标，把水位/净省等明细收进 tooltip，避免信息丢失。
  const activeDetails: string[] = []
  if (guardLabel) activeDetails.push(guardLabel)
  if (usagePercent !== null) activeDetails.push(`上下文水位 ${usagePercent}%`)
  if (totalSavedTokens > 0) activeDetails.push(`预计净省 ${formatCompactTokenCount(totalSavedTokens)}`)
  const detailsSuffix = activeDetails.length > 0 ? ` · ${activeDetails.join(' · ')}` : ''

  return {
    status: 'active',
    effective: true,
    disabled: input.pending === true,
    frozen: false,
    nextSessionValue: false,
    pillLabel,
    cacheHitRate,
    totalSavedTokens,
    tooltip: `Live Compact 运行中${detailsSuffix}（点击查看统计与控制）`,
    ariaLabel: guardLabel
      ? `Live Compact 运行中（${guardLabel}，点击展开面板）`
      : 'Live Compact 运行中（点击展开统计与控制面板）',
  }
}
