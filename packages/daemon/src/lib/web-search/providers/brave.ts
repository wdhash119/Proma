/**
 * Brave Search 适配器（独立索引，支持 freshness / search_lang）。
 * 文档：GET https://api.search.brave.com/res/v1/web/search，X-Subscription-Token: <apiKey>。
 */

import type {
  WebSearchItem,
  WebSearchProviderAdapter,
  WebSearchProviderContext,
  WebSearchProviderOutcome,
} from '../types'
import {
  asRecord,
  buildQueryWithSiteFilters,
  classifyThrownError,
  cleanSnippet,
  describeApiHttpError,
  finalizeItems,
  missingCredentialOutcome,
  readArray,
  readResponseJson,
  readString,
} from './common'

const ENDPOINT = 'https://api.search.brave.com/res/v1/web/search'
const LABEL = 'Brave Search'

/** 时间范围 → Brave freshness 参数 */
function mapTimeRangeToFreshness(timeRange: string | undefined): string | undefined {
  switch (timeRange) {
    case 'day': return 'pd'
    case 'week': return 'pw'
    case 'month': return 'pm'
    case 'year': return 'py'
    default: return undefined
  }
}

async function searchBrave(context: WebSearchProviderContext): Promise<WebSearchProviderOutcome> {
  const apiKey = context.credentials.apiKey
  if (!apiKey) return missingCredentialOutcome(LABEL, ' API Key')

  const { request } = context
  const params = new URLSearchParams({
    q: buildQueryWithSiteFilters(request.query, request.includeDomains, request.excludeDomains),
    count: String(request.count),
  })
  const freshness = mapTimeRangeToFreshness(request.timeRange)
  if (freshness) params.set('freshness', freshness)
  if (request.language) params.set('search_lang', request.language)
  if (request.topic === 'news') params.set('result_filter', 'news')

  let response: Response
  try {
    response = await context.fetchImpl(`${ENDPOINT}?${params.toString()}`, {
      method: 'GET',
      signal: context.signal,
      headers: {
        accept: 'application/json',
        'x-subscription-token': apiKey,
      },
    })
  } catch (error) {
    return { ok: false, ...classifyThrownError(error) }
  }

  if (!response.ok) {
    return { ok: false, ...(await describeApiHttpError(response, LABEL)) }
  }

  const json = await readResponseJson(response, `${LABEL} 返回了非 JSON 响应`)
  if (!json.ok) return json

  const web = asRecord(asRecord(json.value)?.web)
  const items: WebSearchItem[] = []
  for (const raw of readArray(web, 'results')) {
    const record = asRecord(raw)
    if (!record) continue
    const url = readString(record, 'url')
    if (!url) continue
    const title = readString(record, 'title') ?? url
    const snippet = cleanSnippet(readString(record, 'description'))
    const publishedAt = readString(record, 'page_age') ?? readString(record, 'age')
    items.push({
      title,
      url,
      ...(snippet ? { snippet } : {}),
      ...(publishedAt ? { publishedAt } : {}),
    })
  }

  return { ok: true, items: finalizeItems(items, request.count) }
}

export const braveAdapter: WebSearchProviderAdapter = {
  id: 'brave',
  requiresApiKey: true,
  search: searchBrave,
}
