/**
 * 联网搜索请求归一化（对外输入一律按 unknown 处理，脏值丢弃而不是抛错）。
 */

import {
  WEB_SEARCH_PROVIDER_IDS,
  type WebSearchProviderId,
  type WebSearchTimeRange,
  type WebSearchTopic,
} from '@proma/shared'
import { sanitizeDomain } from './providers/common'
import {
  DEFAULT_WEB_SEARCH_COUNT,
  MAX_WEB_SEARCH_COUNT,
  MAX_WEB_SEARCH_QUERY_CHARS,
  type NormalizedWebSearchRequest,
} from './types'

const TIME_RANGES: readonly WebSearchTimeRange[] = ['day', 'week', 'month', 'year']
const TOPICS: readonly WebSearchTopic[] = ['general', 'news', 'docs']
const MAX_DOMAIN_FILTERS = 10

export function normalizeTimeRange(raw: unknown): WebSearchTimeRange | undefined {
  return typeof raw === 'string' && (TIME_RANGES as readonly string[]).includes(raw)
    ? raw as WebSearchTimeRange
    : undefined
}

export function normalizeTopic(raw: unknown): WebSearchTopic | undefined {
  return typeof raw === 'string' && (TOPICS as readonly string[]).includes(raw)
    ? raw as WebSearchTopic
    : undefined
}

export function normalizeProviderId(raw: unknown): WebSearchProviderId | undefined {
  return typeof raw === 'string' && (WEB_SEARCH_PROVIDER_IDS as readonly string[]).includes(raw)
    ? raw as WebSearchProviderId
    : undefined
}

export function normalizeLanguage(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 32) return undefined
  return trimmed
}

/** 域名列表清洗：去协议/路径、去重、最多 10 个。 */
export function normalizeDomainList(raw: unknown): string[] {
  const values = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,\s]+/) : []
  const seen = new Set<string>()
  for (const value of values) {
    if (typeof value !== 'string') continue
    const domain = sanitizeDomain(value)
    if (!domain) continue
    seen.add(domain)
    if (seen.size >= MAX_DOMAIN_FILTERS) break
  }
  return [...seen]
}

export function normalizeCount(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_WEB_SEARCH_COUNT
  return Math.min(Math.max(1, Math.round(raw)), MAX_WEB_SEARCH_COUNT)
}

export interface WebSearchInputShape {
  query?: unknown
  count?: unknown
  timeRange?: unknown
  topic?: unknown
  includeDomains?: unknown
  excludeDomains?: unknown
  domains?: unknown
  language?: unknown
  provider?: unknown
}

/** 归一化原始输入；query 只做 trim（长度校验由调用方决定错误文案）。 */
export function normalizeWebSearchRequest(input: WebSearchInputShape): NormalizedWebSearchRequest {
  const query = typeof input.query === 'string' ? input.query.trim() : ''
  const timeRange = normalizeTimeRange(input.timeRange)
  const topic = normalizeTopic(input.topic)
  const includeDomains = normalizeDomainList(input.includeDomains ?? input.domains)
  const excludeDomains = normalizeDomainList(input.excludeDomains)
  const language = normalizeLanguage(input.language)
  const provider = normalizeProviderId(input.provider)

  return {
    query,
    count: normalizeCount(input.count),
    ...(timeRange ? { timeRange } : {}),
    ...(topic ? { topic } : {}),
    includeDomains,
    excludeDomains,
    ...(language ? { language } : {}),
    ...(provider ? { provider } : {}),
  }
}

/** 校验 query；不合法时返回错误文案。 */
export function validateWebSearchQuery(query: string): string | undefined {
  if (!query) return 'query 不能为空。'
  if (query.length > MAX_WEB_SEARCH_QUERY_CHARS) return `query 最多 ${MAX_WEB_SEARCH_QUERY_CHARS} 个字符。`
  return undefined
}
