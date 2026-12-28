/**
 * Exa 语义检索适配器（适合技术文档、论文与开源项目）。
 * 文档：POST https://api.exa.ai/search，x-api-key: <apiKey>。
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
  readResponseJson,
  readString,
} from './common'

const ENDPOINT = 'https://api.exa.ai/search'
const LABEL = 'Exa'

const TIME_RANGE_DAYS: Record<string, number> = { day: 1, week: 7, month: 30, year: 365 }

function publishedAfter(timeRange: string | undefined): string | undefined {
  if (!timeRange) return undefined
  const days = TIME_RANGE_DAYS[timeRange]
  if (!days) return undefined
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()
}

async function searchExa(context: WebSearchProviderContext): Promise<WebSearchProviderOutcome> {
  const apiKey = context.credentials.apiKey
  if (!apiKey) return missingCredentialOutcome(LABEL, ' API Key')

  const { request } = context
  const startPublishedDate = publishedAfter(request.timeRange)
  const body: Record<string, unknown> = {
    query: request.query,
    numResults: request.count,
    type: 'auto',
    contents: { text: { maxCharacters: 400 } },
    ...(startPublishedDate ? { startPublishedDate } : {}),
    ...(request.includeDomains.length > 0 ? { includeDomains: request.includeDomains } : {}),
    ...(request.excludeDomains.length > 0 ? { excludeDomains: request.excludeDomains } : {}),
    ...(request.topic === 'news' ? { category: 'news' } : {}),
  }

  let response: Response
  try {
    response = await context.fetchImpl(ENDPOINT, {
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
  const items: WebSearchItem[] = []
  for (const raw of readArray(root, 'results')) {
    const record = asRecord(raw)
    if (!record) continue
    const url = readString(record, 'url')
    if (!url) continue
    const title = readString(record, 'title') ?? url
    const snippet = cleanSnippet(readString(record, 'text') ?? readString(record, 'summary'))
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

export const exaAdapter: WebSearchProviderAdapter = {
  id: 'exa',
  requiresApiKey: true,
  search: searchExa,
}
