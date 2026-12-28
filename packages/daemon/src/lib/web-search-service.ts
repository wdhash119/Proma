/**
 * WebSearch：多引擎联网检索的兼容 facade。
 *
 * 真实实现位于 ./web-search/（多引擎适配器 + 降级链 + 熔断 + 缓存 + 代理策略）；
 * 本文件保留历史导出（searchWeb / formatWebSearchOutcome / parseDuckDuckGoHtml /
 * resolveDuckDuckGoHref / defaultFetcher），避免调用方与既有测试失效。
 *
 * 取舍说明：
 * - 零配置默认可用：未配置任何 API Key 时按降级链走 DuckDuckGo → Bing（均为公开端点）；
 * - 配置 API Key / SearXNG 后优先使用更稳定的引擎，失败自动降级并记录 triedProviders；
 * - 端点被限流或结构变化时返回可读错误与替代建议，不再静默返回空结果；
 * - 详情留在来源页上，不做二次抓取（那是 WebFetch 的职责）。
 */

import {
  WEB_SEARCH_ERROR_CODE_LABELS,
  WEB_SEARCH_PROVIDER_IDS,
  WEB_SEARCH_PROVIDER_LABELS,
  type WebSearchErrorCode,
  type WebSearchOutcome,
  type WebSearchProviderId,
  type WebSearchTestResult,
  type WebSearchTimeRange,
  type WebSearchTopic,
  type WebSearchTriedProvider,
} from '@proma/shared'
import { getEffectiveProxyUrl } from './proxy-settings-service'
import { getWebSearchRuntimeConfig } from './web-search-settings-service'
import { normalizeWebSearchRequest, validateWebSearchQuery } from './web-search/normalize'
import { describeTriedProvider, runWebSearch } from './web-search/router'
import { defaultFetcher, parseDuckDuckGoHtml, resolveDuckDuckGoHref } from './web-search/providers/duckduckgo'
import type { NormalizedWebSearchRequest, WebSearchRuntimeConfig } from './web-search/types'

export { defaultFetcher, parseDuckDuckGoHtml, resolveDuckDuckGoHref }
export type {
  WebSearchItem,
  WebSearchOutcome,
  WebSearchOutcomeFailure,
  WebSearchOutcomeSuccess,
  WebSearchProviderId,
  WebSearchRequest,
  WebSearchTimeRange,
  WebSearchTriedProvider,
} from '@proma/shared'

export interface WebSearchOptions {
  count?: number
  signal?: AbortSignal
  /** 仅供测试：替换 DuckDuckGo 的 HTML 抓取实现（此时只走 DuckDuckGo、不读缓存） */
  fetcher?: (url: string, signal?: AbortSignal) => Promise<string>
  /** 时间范围：day / week / month / year */
  timeRange?: WebSearchTimeRange
  /** 内容类型：general / news / docs */
  topic?: WebSearchTopic
  /** 只在这些域名内搜索 */
  includeDomains?: string[]
  /** 排除这些域名 */
  excludeDomains?: string[]
  language?: string
  /** 指定引擎（单引擎，不走降级链） */
  provider?: WebSearchProviderId
  /** 跳过进程内查询缓存（连通性诊断用） */
  bypassCache?: boolean
}

/** 兼容旧版单 fetcher 注入：只启用 DuckDuckGo，且直连（不触碰真实网络与代理）。 */
function createLegacyDuckDuckGoConfig(): WebSearchRuntimeConfig {
  const providers = {} as WebSearchRuntimeConfig['providers']
  for (const id of WEB_SEARCH_PROVIDER_IDS) {
    providers[id] = {
      enabled: id === 'duckduckgo',
      credentials: {},
      proxyMode: id === 'duckduckgo' ? 'direct' : 'inherit',
    }
  }
  return {
    primaryProvider: 'auto',
    fallbackOrder: ['duckduckgo'],
    providers,
  }
}

/**
 * 执行一次检索；`note` 用于说明「确实没有结果」而不是报错。
 */
export async function searchWeb(query: string, options: WebSearchOptions = {}): Promise<WebSearchOutcome> {
  const trimmed = typeof query === 'string' ? query.trim() : ''
  const validationError = validateWebSearchQuery(trimmed)
  if (validationError) {
    return {
      ok: false,
      query: trimmed,
      errorCode: 'invalid_query',
      error: validationError,
      triedProviders: [],
    }
  }

  const baseRequest = normalizeWebSearchRequest({
    query: trimmed,
    count: options.count,
    timeRange: options.timeRange,
    topic: options.topic,
    includeDomains: options.includeDomains,
    excludeDomains: options.excludeDomains,
    language: options.language,
    provider: options.provider,
  })
  const request: NormalizedWebSearchRequest = options.signal
    ? { ...baseRequest, signal: options.signal }
    : baseRequest

  // 旧版注入路径：只走 DuckDuckGo，不读磁盘设置也不查询全局代理。
  if (options.fetcher) {
    return runWebSearch(request, {
      runtimeConfig: createLegacyDuckDuckGoConfig(),
      legacyDuckDuckGoFetcher: options.fetcher,
      bypassCache: true,
    })
  }

  const runtimeConfig = getWebSearchRuntimeConfig()
  let globalProxyUrl: string | undefined
  try {
    globalProxyUrl = await getEffectiveProxyUrl()
  } catch {
    globalProxyUrl = undefined
  }

  return runWebSearch(request, {
    runtimeConfig,
    ...(globalProxyUrl ? { globalProxyUrl } : {}),
    ...(options.bypassCache ? { bypassCache: true } : {}),
  })
}

function formatTriedEntries(tried: WebSearchTriedProvider[]): string {
  return tried.map((entry) => describeTriedProvider(entry)).join('；')
}

/** 给模型看的文本形式；成功时附带来源引擎/耗时/降级说明，失败时列出尝试过的引擎与原因。 */
export function formatWebSearchOutcome(outcome: WebSearchOutcome): string {
  if (!outcome.ok) {
    const lines = [outcome.error]
    if (outcome.triedProviders.length > 0) {
      lines.push(`[尝试引擎] ${formatTriedEntries(outcome.triedProviders)}`)
    }
    if (outcome.hint) lines.push(outcome.hint)
    return lines.join('\n')
  }

  if (outcome.results.length === 0) {
    return outcome.note ?? '没有结果。'
  }

  const providerLabel = WEB_SEARCH_PROVIDER_LABELS[outcome.provider] ?? outcome.provider
  const okEntry = [...outcome.triedProviders].reverse().find((entry) => entry.status === 'ok')
  const meta: string[] = [
    `[来源引擎: ${providerLabel}${okEntry ? ` · 耗时 ${okEntry.durationMs}ms` : ''}${outcome.cached ? ' · 缓存命中' : ''}]`,
  ]
  if (outcome.fallbackUsed) {
    const previous = outcome.triedProviders.filter((entry) => entry.status !== 'ok')
    if (previous.length > 0) meta.push(`[降级说明] 已跳过 ${formatTriedEntries(previous)}`)
  }

  const lines = outcome.results.map((item, index) => {
    const parts = [`${index + 1}. ${item.title}`, `   ${item.url}`]
    if (item.snippet) parts.push(`   ${item.snippet}`)
    const extra: string[] = []
    if (item.source) extra.push(`来源: ${item.source}`)
    if (item.publishedAt) extra.push(`发布: ${item.publishedAt}`)
    if (extra.length > 0) parts.push(`   ${extra.join(' · ')}`)
    return parts.join('\n')
  })

  return `${meta.join('\n')}\n\n${lines.join('\n\n')}`
}

/** 设置页「测试搜索」：走完整降级链并跳过缓存，返回耗时、命中条数与是否降级。 */
export async function testWebSearchConnection(query?: string): Promise<WebSearchTestResult> {
  const trimmed = typeof query === 'string' && query.trim() ? query.trim() : 'Proma 桌面 Agent'
  const startedAt = Date.now()
  const outcome = await searchWeb(trimmed, { count: 3, bypassCache: true })
  const triedDuration = outcome.triedProviders.reduce((sum, entry) => sum + entry.durationMs, 0)
  const durationMs = triedDuration > 0 ? triedDuration : Math.max(0, Date.now() - startedAt)

  if (outcome.ok) {
    return {
      ok: true,
      query: outcome.query,
      provider: outcome.provider,
      durationMs,
      resultCount: outcome.resultCount,
      fallbackUsed: outcome.fallbackUsed === true,
      ...(outcome.cached ? { cached: true } : {}),
      triedProviders: outcome.triedProviders,
      sampleResults: outcome.results.slice(0, 3),
    }
  }

  return {
    ok: false,
    query: outcome.query,
    durationMs,
    resultCount: 0,
    fallbackUsed: outcome.triedProviders.length > 1,
    triedProviders: outcome.triedProviders,
    errorCode: outcome.errorCode,
    error: outcome.error,
    sampleResults: [],
  }
}

/** 供设置页与测试引用的错误码中文标签。 */
export function describeWebSearchErrorCode(code: WebSearchErrorCode): string {
  return WEB_SEARCH_ERROR_CODE_LABELS[code] ?? code
}
