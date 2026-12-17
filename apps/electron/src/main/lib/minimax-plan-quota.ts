import type { ChannelPlanQuotaResult, ChannelPlanQuotaWindow } from '@proma/shared'

export const MINIMAX_PLAN_QUOTA_CN_URL = 'https://api.minimax.cn/backend/account/token_plan/remains_percent'
export const MINIMAX_PLAN_QUOTA_GLOBAL_URL = 'https://api.minimax.io/backend/account/token_plan/remains_percent'

/** MiniMax M Plan 窗口状态：1 正常、2 已用尽、3 无此限制。 */
const MINIMAX_WINDOW_STATUS_EXHAUSTED = 2
const MINIMAX_WINDOW_STATUS_UNLIMITED = 3

interface MiniMaxModelRemainsItem {
  model_name?: unknown
  current_interval_used_percent?: unknown
  current_interval_total_percent?: unknown
  current_interval_status?: unknown
  current_interval_remaining_percent?: unknown
  end_time?: unknown
  remains_time?: unknown
  current_weekly_used_percent?: unknown
  current_weekly_total_percent?: unknown
  current_weekly_status?: unknown
  current_weekly_total_count?: unknown
  current_weekly_remaining_percent?: unknown
  weekly_end_time?: unknown
  weekly_remains_time?: unknown
}

interface MiniMaxPlanQuotaResponse {
  model_remains?: MiniMaxModelRemainsItem[]
  base_resp?: {
    status_code?: unknown
    status_msg?: unknown
  }
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, Math.round(value)))
}

function parseFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return undefined
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function parsePercentValue(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return undefined
    const normalized = trimmed.endsWith('%') ? trimmed.slice(0, -1).trim() : trimmed
    if (!normalized) return undefined
    const parsed = Number(normalized)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function resolveResetAt(endTime: unknown, remainsTime: unknown, now: number): number | undefined {
  const endTs = parseFiniteNumber(endTime)
  if (endTs !== undefined && endTs > 0) {
    return endTs < 10_000_000_000 ? endTs * 1000 : endTs
  }
  const remainsMs = parseFiniteNumber(remainsTime)
  if (remainsMs !== undefined && remainsMs > 0) {
    return now + remainsMs
  }
  return undefined
}

function resolveWindowPercent(
  status: unknown,
  usedPercentRaw: unknown,
  totalPercentRaw: unknown,
  legacyRemainingPercentRaw: unknown,
  allowLegacy: boolean,
): { usedPercent: number; remainingPercent: number } | null {
  const statusCode = parseFiniteNumber(status)
  if (statusCode === MINIMAX_WINDOW_STATUS_UNLIMITED) {
    return null
  }
  if (statusCode === MINIMAX_WINDOW_STATUS_EXHAUSTED) {
    return { usedPercent: 100, remainingPercent: 0 }
  }

  const usedRaw = parsePercentValue(usedPercentRaw)
  if (usedRaw !== undefined) {
    const totalRaw = parsePercentValue(totalPercentRaw)
    const normalizedUsed = totalRaw !== undefined && totalRaw > 0
      ? (usedRaw / totalRaw) * 100
      : usedRaw
    const usedPercent = clampPercent(normalizedUsed)
    return {
      usedPercent,
      remainingPercent: clampPercent(100 - usedPercent),
    }
  }

  if (allowLegacy) {
    const legacyRemaining = parsePercentValue(legacyRemainingPercentRaw)
    if (legacyRemaining !== undefined) {
      const remainingPercent = clampPercent(legacyRemaining)
      return {
        usedPercent: clampPercent(100 - remainingPercent),
        remainingPercent,
      }
    }
  }

  return null
}

function createUnsupportedMiniMaxQuota(message: string, now: number): ChannelPlanQuotaResult {
  return {
    supported: false,
    provider: 'minimax',
    windows: [],
    updatedAt: now,
    message,
  }
}

/**
 * 根据渠道 Base URL 解析 MiniMax M Plan 额度查询端点（国内版 / 国际版）。
 * 文档：https://platform.minimax.cn/docs/m-plan/usage-rules
 */
export function resolveMiniMaxPlanQuotaUrl(baseUrl: string): string {
  try {
    if (new URL(baseUrl).hostname.toLowerCase().includes('minimax.io')) {
      return MINIMAX_PLAN_QUOTA_GLOBAL_URL
    }
  } catch {
    // 非法或空 URL 时默认走国内站端点
  }
  return MINIMAX_PLAN_QUOTA_CN_URL
}

/**
 * 将 MiniMax M Plan `GET /backend/account/token_plan/remains_percent` 响应
 * （及旧版 `/v1/token_plan/remains` 响应）转换为统一订阅额度结构。
 */
export function parseMiniMaxPlanQuotaResponse(
  data: unknown,
  now = Date.now(),
): ChannelPlanQuotaResult {
  if (!data || typeof data !== 'object') {
    return createUnsupportedMiniMaxQuota('MiniMax M Plan 额度响应格式错误', now)
  }

  const response = data as MiniMaxPlanQuotaResponse
  const statusCode = parseFiniteNumber(response.base_resp?.status_code)
  if (statusCode !== undefined && statusCode !== 0) {
    const statusMsg = typeof response.base_resp?.status_msg === 'string'
      ? response.base_resp.status_msg.trim()
      : ''
    const fallbackMsg = statusCode === 1016
      ? 'MiniMax M Plan 订阅 Key 无效'
      : statusCode === 1003
        ? 'MiniMax M Plan 订阅 Key 无权限或 GroupId 不匹配'
        : 'MiniMax M Plan 额度查询失败'
    return createUnsupportedMiniMaxQuota(statusMsg || fallbackMsg, now)
  }

  const modelRemains = Array.isArray(response.model_remains) ? response.model_remains : []
  const general = modelRemains.filter((item) => item?.model_name === 'general')
  if (general.length === 0) {
    return createUnsupportedMiniMaxQuota('MiniMax M Plan 未返回通用额度数据', now)
  }

  const windows: ChannelPlanQuotaWindow[] = []
  for (const item of general) {
    const interval = resolveWindowPercent(
      item.current_interval_status,
      item.current_interval_used_percent,
      item.current_interval_total_percent,
      item.current_interval_remaining_percent,
      true,
    )
    if (interval) {
      const resetAt = resolveResetAt(item.end_time, item.remains_time, now)
      windows.push({
        type: '5h',
        label: '每 5 小时',
        remainingPercent: interval.remainingPercent,
        usedPercent: interval.usedPercent,
        ...(resetAt !== undefined ? { resetAt } : {}),
      })
    }

    const legacyWeeklyTotalCount = parseFiniteNumber(item.current_weekly_total_count)
    const allowLegacyWeekly = legacyWeeklyTotalCount === undefined || legacyWeeklyTotalCount > 0
    const weekly = resolveWindowPercent(
      item.current_weekly_status,
      item.current_weekly_used_percent,
      item.current_weekly_total_percent,
      item.current_weekly_remaining_percent,
      allowLegacyWeekly,
    )
    if (weekly) {
      const resetAt = resolveResetAt(item.weekly_end_time, item.weekly_remains_time, now)
      windows.push({
        type: 'weekly',
        label: '每周额度',
        remainingPercent: weekly.remainingPercent,
        usedPercent: weekly.usedPercent,
        ...(resetAt !== undefined ? { resetAt } : {}),
      })
    }
  }

  if (windows.length === 0) {
    return createUnsupportedMiniMaxQuota('MiniMax M Plan 未返回可用额度窗口', now)
  }

  return {
    supported: true,
    provider: 'minimax',
    planName: 'MiniMax M Plan',
    windows,
    updatedAt: now,
  }
}
