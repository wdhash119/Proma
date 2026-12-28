/**
 * Serper 适配器（Google SERP 质量，支持 tbs 时间过滤）。
 * 文档：POST https://google.serper.dev/search，X-API-KEY: <apiKey>。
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

const SEARCH_ENDPOINT = 'https://google.serper.dev/search'
const NEWS_ENDPOINT = 'https://google.serper.dev/news'
const LABEL = 'Serper'

/** 时间范围 → Google `tbs=qdr:*` */
function mapTimeRangeToTbs(timeRange: string | undefined): string | undefined {
  switch (timeRange) {
    case 'day': return 'qdr:d'
    case 'week': return 'qdr:w'
    case 'month': return 'qdr:m'
    case 'year': return 'qdr:y'
    default: return undefined
  }
}

async function searchSerper(context: WebSearchProviderContext): Promise<WebSearchProviderOutcome> {
  const apiKey = context.credentials.apiKey
  if (!apiKey) return missingCredentialOutcome(LABEL, ' API Key')

  const { request } = context
  const tbs = mapTimeRangeToTbs(request.timeRange)
  const body: Record<string, unknown> = {
    q: buildQueryWithSiteFilters(request.query, request.includeDomains, request.excludeDomains),
    num: request.count,
    hl: request.language ?? 'zh-cn',
    ...(tbs ? { tbs } : {}),
  }
  const endpoint = request.topic === 'news' ? NEWS_ENDPOINT : SEARCH_ENDPOINT

  let response: Response
  try {
    response = await context.fetchImpl(endpoint, {
      method: 'POST',
      signal: context.signal,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'x-api-key': apiKey,
      },
      body: JSON.stringify(body),
    })
  } catch (error) {
    return { ok: false, ...classifyThrownError(error) }
  }

  if (!response.ok) {
    return { ok: false, ...(await describeApiHttpError(response, LABEL)) }
  }

  const json = await readResponseJson(response, `${LABEL} 返回了非 JSON 响应`)
  if (!json.ok) return json

  const root = asRecord(json.value)
  const rawItems = [...readArray(root, 'organic'), ...readArray(root, 'news')]
  const items: WebSearchItem[] = []
  const seen = new Set<string>()
  for (const raw of rawItems) {
    const record = asRecord(raw)
    if (!record) continue
    const url = readString(record, 'link')
    if (!url || seen.has(url)) continue
    const title = readString(record, 'title') ?? url
    const snippet = cleanSnippet(readString(record, 'snippet'))
    const publishedAt = readString(record, 'date')
    const source = readString(record, 'source')
    seen.add(url)
    items.push({
      title,
      url,
      ...(snippet ? { snippet } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      ...(source ? { source } : {}),
    })
  }

  return { ok: true, items: finalizeItems(items, request.count) }
}

export const serperAdapter: WebSearchProviderAdapter = {
  id: 'serper',
  requiresApiKey: true,
  search: searchSerper,
}
