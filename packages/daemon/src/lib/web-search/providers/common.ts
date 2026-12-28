/**
 * Provider 适配器共用工具：HTTP 状态/异常归类、JSON 响应读取、站点过滤改写。
 */

import { decodeHtmlEntities } from '../../html-entities'
import { readBoundedBody } from '../../response-body-reader'
import {
  MAX_WEB_SEARCH_COUNT,
  WEB_SEARCH_MAX_RESPONSE_BYTES,
  type WebSearchErrorCode,
  type WebSearchItem,
  type WebSearchTimeRange,
} from '../types'

/** HTTP 状态码 → 错误码；仅用于非 2xx 响应。 */
export function classifyHttpStatus(status: number): WebSearchErrorCode {
  if (status === 401 || status === 403) return 'auth_failed'
  if (status === 429) return 'rate_limited'
  if (status >= 500) return 'provider_error'
  return 'provider_error'
}

/** 抛出的异常 → 错误码（网络层错误或 AbortError）。 */
export function classifyThrownError(error: unknown): { errorCode: WebSearchErrorCode; detail: string } {
  const message = error instanceof Error ? error.message : String(error)
  const name = error instanceof Error ? error.name : ''
  if (name === 'AbortError' || /aborted|abort/i.test(message)) {
    return { errorCode: 'timeout', detail: '请求超时或已取消' }
  }
  if (/timeout|timed out|ETIMEDOUT|ESOCKETTIMEDOUT/i.test(message)) {
    return { errorCode: 'timeout', detail: message }
  }
  if (/HTTP\s*429|rate limit|too many requests/i.test(message)) {
    return { errorCode: 'rate_limited', detail: message }
  }
  if (/HTTP\s*(401|403)/i.test(message)) {
    return { errorCode: 'auth_failed', detail: message }
  }
  if (/HTTP\s*5\d\d/i.test(message)) {
    return { errorCode: 'provider_error', detail: message }
  }
  return { errorCode: 'network_error', detail: message }
}

/** 读取响应正文为文本（受体积上限约束）。 */
export async function readResponseText(response: Response): Promise<string> {
  const body = await readBoundedBody(response, WEB_SEARCH_MAX_RESPONSE_BYTES)
  return new TextDecoder('utf-8').decode(body.bytes)
}

export type JsonReadResult =
  | { ok: true; value: unknown }
  | { ok: false; errorCode: WebSearchErrorCode; detail: string }

/** 读取并解析 JSON 响应；解析失败返回可读诊断。 */
export async function readResponseJson(
  response: Response,
  parseFailureDetail: string,
): Promise<JsonReadResult> {
  const text = await readResponseText(response)
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch {
    return { ok: false, errorCode: 'provider_error', detail: parseFailureDetail }
  }
}

/** 安全读取对象字段（unknown → Record）。 */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

/** 读取字符串字段；非字符串或空串返回 undefined。 */
export function readString(source: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = source?.[key]
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/** 读取数字字段；非有限数返回 undefined。 */
export function readNumber(source: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = source?.[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** 读取数组字段；非数组返回空数组。 */
export function readArray(source: Record<string, unknown> | undefined, key: string): unknown[] {
  const value = source?.[key]
  return Array.isArray(value) ? value : []
}

/** 纯文本清理：解实体、折叠空白、截断摘要。 */
export function cleanSnippet(input: string | undefined, maxLength = 400): string | undefined {
  if (!input) return undefined
  const text = decodeHtmlEntities(input).replace(/\s+/g, ' ').trim()
  if (!text) return undefined
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text
}

/** 从 URL 提取来源域名（去掉 www.）；非法 URL 返回 undefined。 */
export function hostnameOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.replace(/^www\./i, '') || undefined
  } catch {
    return undefined
  }
}

/** 补齐来源域名并限制条数。 */
export function finalizeItems(items: WebSearchItem[], count: number): WebSearchItem[] {
  const limit = Math.min(Math.max(1, count), MAX_WEB_SEARCH_COUNT)
  return items.slice(0, limit).map((item) => (
    item.source ? item : { ...item, ...(hostnameOf(item.url) ? { source: hostnameOf(item.url) } : {}) }
  ))
}

/** 常见域名清洗：去掉协议、路径与空白，只保留 host。 */
export function sanitizeDomain(raw: string): string | undefined {
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed) return undefined
  const withoutScheme = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
  const host = withoutScheme.split(/[/?#]/)[0] ?? ''
  const cleaned = host.replace(/^www\./, '').replace(/:\d+$/, '')
  if (!cleaned || /\s/.test(cleaned)) return undefined
  return cleaned
}

/**
 * 把域名过滤改写为 `site:` 查询语法。
 *
 * 用于不提供原生域名参数的引擎（DuckDuckGo / Bing / SearXNG / Serper 等）。
 */
export function buildQueryWithSiteFilters(
  query: string,
  includeDomains: readonly string[],
  excludeDomains: readonly string[],
): string {
  const parts: string[] = [query]
  if (includeDomains.length > 0) {
    parts.push(`(${includeDomains.map((domain) => `site:${domain}`).join(' OR ')})`)
  }
  for (const domain of excludeDomains) {
    parts.push(`-site:${domain}`)
  }
  return parts.join(' ')
}

/** 各引擎通用的浏览器 UA 池（避免固定机器人 UA 触发反爬）。 */
export const BROWSER_USER_AGENTS: readonly string[] = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
]

/** 每次调用换一个 UA；用进程内计数器而非随机数，便于复现与断言。 */
let userAgentCursor = 0
export function nextBrowserUserAgent(): string {
  const agent = BROWSER_USER_AGENTS[userAgentCursor % BROWSER_USER_AGENTS.length]
  userAgentCursor += 1
  return agent ?? BROWSER_USER_AGENTS[0] ?? ''
}

/** 浏览器语种头，中文优先。 */
export const BROWSER_ACCEPT_LANGUAGE = 'zh-CN,zh;q=0.9,en;q=0.8'

/** 时间范围 → DuckDuckGo `df` 参数值 */
export function mapTimeRangeToDuckDuckGo(timeRange: WebSearchTimeRange | undefined): string | undefined {
  switch (timeRange) {
    case 'day': return 'd'
    case 'week': return 'w'
    case 'month': return 'm'
    case 'year': return 'y'
    default: return undefined
  }
}

/** 请求工具提示：被限流后的统一建议文案（测试契约依赖「受管浏览器」）。 */
export const SEARCH_FALLBACK_HINT =
  '公开搜索端点可能被限流或不可达；改用受管浏览器打开搜索引擎或来源页核对。'

/** API 引擎非 2xx 响应 → 可读错误码与诊断（读取有限错误正文）。 */
export async function describeApiHttpError(
  response: Response,
  label: string,
): Promise<{ errorCode: WebSearchErrorCode; detail: string }> {
  let bodyHint = ''
  try {
    const text = await readResponseText(response)
    bodyHint = decodeHtmlEntities(text).replace(/\s+/g, ' ').trim().slice(0, 180)
  } catch {
    bodyHint = ''
  }
  const errorCode = classifyHttpStatus(response.status)
  return {
    errorCode,
    detail: `${label} 返回 HTTP ${response.status}${bodyHint ? `：${bodyHint}` : ''}`,
  }
}

/** 缺凭据时的统一失败结果。 */
export function missingCredentialOutcome(
  label: string,
  what: string,
): { ok: false; errorCode: WebSearchErrorCode; detail: string } {
  return { ok: false, errorCode: 'missing_credentials', detail: `${label} 未配置${what}` }
}
