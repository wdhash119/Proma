/**
 * Bing HTML/Lite 零密钥兜底引擎。
 *
 * 国内无代理环境下 DuckDuckGo 经常不可达时作为免费降级引擎：
 * - 解析 `li.b_algo` 结果块（标题、链接、摘要）；
 * - 识别 Bing 的验证码/限流页并返回可读错误码，交给 router 降级；
 * - 同样支持时间过滤（filters=ex1:"ezN"）与站点过滤查询语法。
 */

import { normalizeFetchUrl } from '../../web-fetch-service'
import { elementText, extractHtmlElements } from '../html-extractor'
import {
  type WebSearchItem,
  type WebSearchProviderAdapter,
  type WebSearchProviderContext,
  type WebSearchProviderOutcome,
} from '../types'
import {
  BROWSER_ACCEPT_LANGUAGE,
  buildQueryWithSiteFilters,
  classifyHttpStatus,
  classifyThrownError,
  nextBrowserUserAgent,
  readResponseText,
} from './common'

export const BING_HTML_ENDPOINT = 'https://www.bing.com/search'
export const BING_CN_ENDPOINT = 'https://cn.bing.com/search'

const BING_CAPTCHA_PATTERN = /b_captcha|captcha|verify you are human|unusual traffic|are you a robot|challenge/i
const BING_RATE_LIMIT_PATTERN = /too many requests|rate limit/i

/** 时间范围 → Bing `filters=ex1:"ezN"` 值（ez1 近 24 小时 / ez2 近一周 / ez3 近一月）。 */
function mapTimeRangeToBingFilter(timeRange: string | undefined): string | undefined {
  switch (timeRange) {
    case 'day': return 'ex1:"ez1"'
    case 'week': return 'ex1:"ez2"'
    case 'month': return 'ex1:"ez3"'
    case 'year': return 'ex1:"ez4"'
    default: return undefined
  }
}

/** 解析 Bing 链接：普通直链原样返回；`/ck/a?u=a1<base64url>` 跳转链接解码真实地址。 */
export function resolveBingHref(href: string): string | null {
  const value = href.trim()
  if (!value) return null
  try {
    const url = new URL(value, 'https://www.bing.com')
    if (url.pathname === '/ck/a') {
      const encoded = url.searchParams.get('u')
      if (!encoded?.startsWith('a1')) return null
      const decoded = Buffer.from(encoded.slice(2), 'base64url').toString('utf8')
      return normalizeFetchUrl(decoded)?.toString() ?? null
    }
    return normalizeFetchUrl(url.toString())?.toString() ?? null
  } catch {
    return null
  }
}

/** 解析 Bing 搜索结果页。结构变化时返回空数组。 */
export function parseBingHtml(html: string, count: number): WebSearchItem[] {
  const blocks = extractHtmlElements(html, { tags: ['li'], classPattern: /(^|\s)b_algo(\s|$)/ })
  const results: WebSearchItem[] = []
  const seen = new Set<string>()

  for (const block of blocks) {
    const heading = extractHtmlElements(block.innerHtml, { tags: ['h2'] })[0]
    const anchor = heading
      ? extractHtmlElements(heading.innerHtml, { tags: ['a'] })[0]
      : extractHtmlElements(block.innerHtml, { tags: ['a'] })[0]
    if (!anchor) continue

    const url = resolveBingHref(anchor.attributes.href ?? '')
    if (!url || seen.has(url)) continue
    const title = elementText(anchor)
    if (!title) continue

    const paragraph = extractHtmlElements(block.innerHtml, { tags: ['p'] })[0]
    const snippetElement = paragraph ?? extractHtmlElements(block.innerHtml, {
      tags: ['div', 'span'],
      classPattern: /(^|\s)(b_algoSlug|b_snippet)(\s|$)/,
    })[0]
    const snippet = snippetElement ? elementText(snippetElement) : undefined

    seen.add(url)
    results.push({ title, url, ...(snippet ? { snippet } : {}) })
    if (results.length >= count) break
  }

  return results
}

/** 判定响应是否命中 Bing 反爬/限流页（调用方仅在解析不到结果时使用）。 */
export function detectBingChallenge(
  status: number,
  html: string,
): { errorCode: 'captcha_challenge' | 'rate_limited'; detail: string } | undefined {
  if (status === 429) return { errorCode: 'rate_limited', detail: 'Bing 返回 HTTP 429 限流' }
  if (BING_RATE_LIMIT_PATTERN.test(html)) return { errorCode: 'rate_limited', detail: 'Bing 返回限流提示页' }
  if (BING_CAPTCHA_PATTERN.test(html)) {
    return { errorCode: 'captcha_challenge', detail: 'Bing 返回验证码/反爬页' }
  }
  return undefined
}

function buildBingUrl(endpoint: string, context: WebSearchProviderContext): string {
  const query = buildQueryWithSiteFilters(
    context.request.query,
    context.request.includeDomains,
    context.request.excludeDomains,
  )
  const params = new URLSearchParams({ q: query, count: String(context.request.count) })
  const filters = mapTimeRangeToBingFilter(context.request.timeRange)
  if (filters) params.set('filters', filters)
  if (context.request.language) params.set('setlang', context.request.language)
  return `${endpoint}?${params.toString()}`
}

async function discardResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch {
    // 释放连接失败不影响主流程。
  }
}

async function searchBingHtml(context: WebSearchProviderContext): Promise<WebSearchProviderOutcome> {
  const endpoints = [BING_HTML_ENDPOINT, BING_CN_ENDPOINT]

  for (const endpoint of endpoints) {
    const url = buildBingUrl(endpoint, context)
    let response: Response
    try {
      response = await context.fetchImpl(url, {
        method: 'GET',
        redirect: 'follow',
        signal: context.signal,
        headers: {
          'user-agent': nextBrowserUserAgent(),
          accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
          'accept-language': BROWSER_ACCEPT_LANGUAGE,
        },
      })
    } catch (error) {
      const classified = classifyThrownError(error)
      return { ok: false, errorCode: classified.errorCode, detail: classified.detail }
    }

    if (response.status === 429) {
      await discardResponseBody(response)
      return { ok: false, errorCode: 'rate_limited', detail: 'Bing 返回 HTTP 429 限流' }
    }
    if (!response.ok) {
      await discardResponseBody(response)
      const errorCode = response.status === 403 ? 'captcha_challenge' : classifyHttpStatus(response.status)
      return { ok: false, errorCode, detail: `Bing 返回 HTTP ${response.status}` }
    }

    let html: string
    try {
      html = await readResponseText(response)
    } catch (error) {
      const classified = classifyThrownError(error)
      return { ok: false, errorCode: classified.errorCode, detail: classified.detail }
    }

    const items = parseBingHtml(html, context.request.count)
    if (items.length > 0) return { ok: true, items }

    const challenge = detectBingChallenge(response.status, html)
    if (challenge) return { ok: false, errorCode: challenge.errorCode, detail: challenge.detail }
  }

  // 两个端点都能访问但都没解析到结果：交给 router 做空结果提示。
  return { ok: true, items: [] }
}

export const bingHtmlAdapter: WebSearchProviderAdapter = {
  id: 'bing_html',
  search: searchBingHtml,
}
