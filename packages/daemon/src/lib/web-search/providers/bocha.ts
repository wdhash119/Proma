/**
 * 博查（Bocha）适配器：中文互联网高质量检索，国内直连稳定。
 * 文档：POST https://api.bochaai.com/v1/web-search，Authorization: Bearer <apiKey>。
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
  readNumber,
  readResponseJson,
  readString,
} from './common'

const ENDPOINT = 'https://api.bochaai.com/v1/web-search'
const LABEL = '博查'

/** 时间范围 → 博查 freshness 参数 */
function mapTimeRangeToFreshness(timeRange: string | undefined): string | undefined {
  switch (timeRange) {
    case 'day': return 'oneDay'
    case 'week': return 'oneWeek'
    case 'month': return 'oneMonth'
    case 'year': return 'oneYear'
    default: return undefined
  }
}

async function searchBocha(context: WebSearchProviderContext): Promise<WebSearchProviderOutcome> {
  const apiKey = context.credentials.apiKey
  if (!apiKey) return missingCredentialOutcome(LABEL, ' API Key')

  const { request } = context
  const freshness = mapTimeRangeToFreshness(request.timeRange)
  const body: Record<string, unknown> = {
    query: buildQueryWithSiteFilters(request.query, request.includeDomains, request.excludeDomains),
    summary: true,
    count: request.count,
    ...(freshness ? { freshness } : {}),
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
  const code = readNumber(root, 'code')
  if (code !== undefined && code !== 200) {
    const message = readString(root, 'msg') ?? '未知错误'
    return { ok: false, errorCode: 'provider_error', detail: `${LABEL} API 返回错误（code ${code}）：${message}` }
  }

  const data = asRecord(root?.data) ?? root
  const webPages = asRecord(data?.webPages)
  const items: WebSearchItem[] = []
  for (const raw of readArray(webPages, 'value')) {
    const record = asRecord(raw)
    if (!record) continue
    const url = readString(record, 'url')
    if (!url) continue
    const title = readString(record, 'name') ?? url
    const snippet = cleanSnippet(readString(record, 'summary') ?? readString(record, 'snippet'))
    const publishedAt = readString(record, 'datePublished')
    const source = readString(record, 'siteName')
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

export const bochaAdapter: WebSearchProviderAdapter = {
  id: 'bocha',
  requiresApiKey: true,
  search: searchBocha,
}
