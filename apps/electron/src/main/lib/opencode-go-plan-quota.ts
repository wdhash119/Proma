import type { ChannelPlanQuotaResult, ChannelPlanQuotaWindow } from '@proma/shared'
import { resolveOpenAIModelsUrl } from '@proma/core'

export const OPENCODE_GO_BASE_URL = 'https://opencode.ai/inference/go/openai/v1'
export const OPENCODE_GO_MODELS_URL = 'https://opencode.ai/inference/go/v1/models'
export const OPENCODE_GO_PLAN_QUOTA_URL = 'https://opencode.ai/inference/go/v1/usage'

interface OpenCodeGoUsageMeter {
  status?: unknown
  percent?: unknown
  resetsAt?: unknown
}

interface OpenCodeGoUsageResponse {
  usage?: {
    rolling?: OpenCodeGoUsageMeter
    weekly?: OpenCodeGoUsageMeter
    monthly?: OpenCodeGoUsageMeter
  }
  error?: {
    message?: unknown
  }
  message?: unknown
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, Math.round(value)))
}

function parseFinitePercent(value: unknown): number | undefined {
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

function parseIsoTimestamp(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  const parsed = Date.parse(trimmed)
  return Number.isFinite(parsed) ? parsed : undefined
}

/**
 * 判断地址是否指向官方 OpenCode Go 网关。
 * 严格匹配 hostname === 'opencode.ai'，避免把凭据或路由规则误应用到仿冒域名。
 */
export function isOfficialOpenCodeGoBaseUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl?.trim()) return true
  try {
    return new URL(baseUrl.trim()).hostname.toLowerCase() === 'opencode.ai'
  } catch {
    return false
  }
}

/**
 * 解析 OpenCode Go 额度查询地址（官方固定为 /inference/go/v1/usage）。
 * 文档：https://opencode.ai/docs/console/go/
 */
export function resolveOpenCodeGoPlanQuotaUrl(baseUrl: string | undefined): string {
  if (!baseUrl?.trim() || isOfficialOpenCodeGoBaseUrl(baseUrl)) {
    return OPENCODE_GO_PLAN_QUOTA_URL
  }
  try {
    const parsed = new URL(baseUrl.trim())
    return `${parsed.origin}/inference/go/v1/usage`
  } catch {
    return OPENCODE_GO_PLAN_QUOTA_URL
  }
}

/**
 * 解析 OpenCode Go 模型列表端点。
 * 官方地址使用 https://opencode.ai/inference/go/v1/models（含完整 type/name/limit 元数据）；
 * 第三方代理回退到标准 OpenAI 兼容 /models 端点。
 */
export function resolveOpenCodeGoModelsUrl(baseUrl: string | undefined): string {
  if (!baseUrl?.trim() || isOfficialOpenCodeGoBaseUrl(baseUrl)) {
    return OPENCODE_GO_MODELS_URL
  }
  return resolveOpenAIModelsUrl(baseUrl)
}

function createUnsupportedOpenCodeGoQuota(message: string, now: number): ChannelPlanQuotaResult {
  return {
    supported: false,
    provider: 'opencode-go-openai',
    windows: [],
    updatedAt: now,
    message,
  }
}

function parseMeterWindow(
  meter: OpenCodeGoUsageMeter | undefined,
  type: ChannelPlanQuotaWindow['type'],
  label: string,
): ChannelPlanQuotaWindow | null {
  if (!meter || typeof meter !== 'object') return null

  const status = typeof meter.status === 'string' ? meter.status.trim().toLowerCase() : ''
  const rawPercent = parseFinitePercent(meter.percent)
  if (rawPercent === undefined && status !== 'rate-limited') {
    return null
  }

  const usedPercent = status === 'rate-limited' && rawPercent === undefined
    ? 100
    : clampPercent(rawPercent ?? 0)
  const resetAt = parseIsoTimestamp(meter.resetsAt)

  return {
    type,
    label,
    usedPercent,
    remainingPercent: clampPercent(100 - usedPercent),
    ...(resetAt !== undefined ? { resetAt } : {}),
  }
}

/**
 * 解析 OpenCode Go `GET https://opencode.ai/inference/go/v1/usage` 响应为统一订阅额度结构。
 * 响应包含 rolling（5 小时）、weekly（每周）、monthly（每月）三个额度计费窗。
 */
export function parseOpenCodeGoPlanQuotaResponse(
  data: unknown,
  now = Date.now(),
): ChannelPlanQuotaResult {
  if (!data || typeof data !== 'object') {
    return createUnsupportedOpenCodeGoQuota('OpenCode Go 额度响应格式错误', now)
  }

  const response = data as OpenCodeGoUsageResponse
  const usage = response.usage
  if (!usage || typeof usage !== 'object') {
    const serverMessage = typeof response.error?.message === 'string'
      ? response.error.message.trim()
      : typeof response.message === 'string'
        ? response.message.trim()
        : ''
    return createUnsupportedOpenCodeGoQuota(
      serverMessage || 'OpenCode Go 未返回订阅额度数据',
      now,
    )
  }

  const windows: ChannelPlanQuotaWindow[] = []
  const rolling = parseMeterWindow(usage.rolling, '5h', '每 5 小时')
  if (rolling) windows.push(rolling)

  const weekly = parseMeterWindow(usage.weekly, 'weekly', '每周额度')
  if (weekly) windows.push(weekly)

  const monthly = parseMeterWindow(usage.monthly, 'custom', '每月额度')
  if (monthly) windows.push(monthly)

  if (windows.length === 0) {
    return createUnsupportedOpenCodeGoQuota('OpenCode Go 未返回有效的额度窗口数据', now)
  }

  return {
    supported: true,
    provider: 'opencode-go-openai',
    planName: 'OpenCode Go',
    windows,
    updatedAt: now,
  }
}
