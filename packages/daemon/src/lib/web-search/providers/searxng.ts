/**
 * SearXNG 适配器：自建聚合搜索（`/search?format=json`）。
 * 配置项：baseUrl + 可选鉴权 Header（名 / 值）。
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

const LABEL = 'SearXNG'

function normalizeBaseUrl(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) return undefined
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    return trimmed
  } catch {
    return undefined
  }
}

async function searchSearxng(context: WebSearchProviderContext): Promise<WebSearchProviderOutcome> {
  const baseUrl = context.credentials.baseUrl ? normalizeBaseUrl(context.credentials.baseUrl) : undefined
  if (!baseUrl) return missingCredentialOutcome(LABEL, ' baseUrl（例如 http://127.0.0.1:8080）')

  const { request } = context
  const params = new URLSearchParams({
    q: buildQueryWithSiteFilters(request.query, request.includeDomains, request.excludeDomains),
    format: 'json',
    pageno: '1',
  })
  if (request.timeRange) params.set('time_range', request.timeRange)
  if (request.language) params.set('language', request.language)

  const headers: Record<string, string> = { accept: 'application/json' }
  const headerName = context.credentials.headerName?.trim()
  const headerValue = context.credentials.headerValue
  if (headerName && headerValue) headers[headerName] = headerValue

  let response: Response
  try {
    response = await context.fetchImpl(`${baseUrl}/search?${params.toString()}`, {
      method: 'GET',
      signal: context.signal,
      headers,
    })
  } catch (error) {
    return { ok: false, ...classifyThrownError(error) }
  }

  if (!response.ok) {
    return { ok: false, ...(await describeApiHttpError(response, LABEL)) }
  }

  const json = await readResponseJson(
    response,
    `${LABEL} 未返回 JSON：请在服务端 settings.yml 的 search.formats 中加入 json`,
  )
  if (!json.ok) return json

  const root = asRecord(json.value)
  const items: WebSearchItem[] = []
  for (const raw of readArray(root, 'results')) {
    const record = asRecord(raw)
    if (!record) continue
    const url = readString(record, 'url')
    if (!url) continue
    const title = readString(record, 'title') ?? url
    const snippet = cleanSnippet(readString(record, 'content'))
    const publishedAt = readString(record, 'publishedDate')
    items.push({
      title,
      url,
      ...(snippet ? { snippet } : {}),
      ...(publishedAt ? { publishedAt } : {}),
    })
  }

  return { ok: true, items: finalizeItems(items, request.count) }
}

export const searxngAdapter: WebSearchProviderAdapter = {
  id: 'searxng',
  requiresBaseUrl: true,
  search: searchSearxng,
}
