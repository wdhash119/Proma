/**
 * Tavily 搜索适配器（AI Agent 检索质量最佳，支持 topic / time_range / 域名过滤）。
 * 文档：POST https://api.tavily.com/search，Authorization: Bearer <apiKey>。
 */

import type {
  WebSearchItem,
  WebSearchProviderAdapter,
  WebSearchProviderContext,
  WebSearchProviderOutcome,
} from '../types'
import {
  asRecord,
  classifyThrownError,
  cleanSnippet,
  describeApiHttpError,
  finalizeItems,
  missingCredentialOutcome,
  readArray,
  readNumber,
  readResponseJson,
  readString,
} from './common'

const ENDPOINT = 'https://api.tavily.com/search'
const LABEL = 'Tavily'

async function searchTavily(context: WebSearchProviderContext): Promise<WebSearchProviderOutcome> {
  const apiKey = context.credentials.apiKey
  if (!apiKey) return missingCredentialOutcome(LABEL, ' API Key')

  const { request } = context
  const body: Record<string, unknown> = {
    query: request.query,
    max_results: request.count,
    search_depth: 'basic',
    // Tavily 的 topic 只支持 general / news / finance；docs 取文档时按 general 处理。
    topic: request.topic === 'news' ? 'news' : 'general',
    ...(request.timeRange ? { time_range: request.timeRange } : {}),
    ...(request.includeDomains.length > 0 ? { include_domains: request.includeDomains } : {}),
    ...(request.excludeDomains.length > 0 ? { exclude_domains: request.excludeDomains } : {}),
  }

  let response: Response
  try {
    response = await context.fetchImpl(ENDPOINT, {
      method: 'POST',
      signal: context.signal,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${apiKey}`,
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
  const items: WebSearchItem[] = []
  for (const raw of readArray(root, 'results')) {
    const record = asRecord(raw)
    if (!record) continue
    const url = readString(record, 'url')
    if (!url) continue
    const title = readString(record, 'title') ?? url
    const snippet = cleanSnippet(readString(record, 'content'))
    const publishedAt = readString(record, 'published_date')
    const score = readNumber(record, 'score')
    items.push({
      title,
      url,
      ...(snippet ? { snippet } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      ...(score !== undefined ? { score } : {}),
    })
  }

  return { ok: true, items: finalizeItems(items, request.count) }
}

export const tavilyAdapter: WebSearchProviderAdapter = {
  id: 'tavily',
  requiresApiKey: true,
  search: searchTavily,
}
