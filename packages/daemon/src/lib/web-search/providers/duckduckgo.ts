/**
 * DuckDuckGo 零密钥内置引擎（重构版）。
 *
 * 修复点：
 * - 显式识别 HTTP 202 / 429 与验证码页特征，归类为 captcha_challenge / rate_limited
 *   并交给 router 立即降级，不再静默返回 0 条误导模型；
 * - 改用浏览器 UA 池 + Accept-Language，保留 `df=d|w|m|y` 时间过滤；
 * - 结果页解析改为基于 HTML 提取器（标签栈 + class 令牌），同时兼容
 *   html.duckduckgo.com 与 lite.duckduckgo.com；
 * - 默认抓取实现走全局代理（getEffectiveProxyUrl + createManagedProxyFetch）。
 */

import { onAbort as attachAbort } from '../../abort-utils'
import { decodeHtmlEntities } from '../../html-entities'
import { createManagedProxyFetch } from '../../proxy-fetch'
import { getEffectiveProxyUrl } from '../../proxy-settings-service'
import { readBoundedBody } from '../../response-body-reader'
import {
  elementText,
  extractHtmlElements,
} from '../html-extractor'
import { normalizeFetchUrl } from '../../web-fetch-service'
import {
  WEB_SEARCH_MAX_RESPONSE_BYTES,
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
  mapTimeRangeToDuckDuckGo,
  nextBrowserUserAgent,
  readResponseText,
} from './common'

const SEARCH_TIMEOUT_MS = 15_000

/** DuckDuckGo 服务端渲染 HTML 端点（主端点） */
export const DUCKDUCKGO_HTML_ENDPOINT = 'https://html.duckduckgo.com/html/'
/** DuckDuckGo Lite 端点（结构更轻，作为第二个尝试端点） */
export const DUCKDUCKGO_LITE_ENDPOINT = 'https://lite.duckduckgo.com/lite/'

/** 验证码 / 反爬页特征（仅在解析不到结果时判定，避免搜索结果正文误伤） */
const CAPTCHA_BODY_PATTERN = /anomaly-modal|anomaly_modal|anomaly_js|challenge-form|bots use duckduckgo|are you a robot|captcha/i
const RATE_LIMIT_BODY_PATTERN = /too many requests|rate limit|请求过于频繁/i

/**
 * DuckDuckGo 的跳转链接形如 `//duckduckgo.com/l/?uddg=<encoded>&rut=...`，
 * 需要解出真实地址；直链原样返回。
 */
export function resolveDuckDuckGoHref(href: string): string | null {
  const value = decodeHtmlEntities(href.trim())
  if (!value) return null
  const absolute = value.startsWith('//') ? `https:${value}` : value
  try {
    const url = new URL(absolute, 'https://duckduckgo.com')
    if (url.pathname === '/l/' || url.pathname === '/l') {
      const target = url.searchParams.get('uddg')
      return target ? normalizeFetchUrl(target)?.toString() ?? null : null
    }
    return normalizeFetchUrl(url.toString())?.toString() ?? null
  } catch {
    return null
  }
}

interface ParsedResult {
  title: string
  url: string
  snippet?: string
}

function isUsableResult(item: ParsedResult | undefined): item is ParsedResult {
  return Boolean(item && item.title && item.url)
}

/** 解析 html.duckduckgo.com 结果块。 */
function parseDuckDuckGoResultBlocks(html: string): ParsedResult[] {
  const blocks = extractHtmlElements(html, { tags: ['div'], classPattern: /(^|\s)result(\s|$)/ })
  const results: ParsedResult[] = []

  for (const block of blocks) {
    const anchors = extractHtmlElements(block.innerHtml, { tags: ['a'] })
    const link = anchors.find((anchor) => /(^|\s)result__a(\s|$)/.test(anchor.attributes.class ?? '')) ?? anchors[0]
    if (!link) continue
    const url = resolveDuckDuckGoHref(link.attributes.href ?? '')
    if (!url) continue
    const title = elementText(link)
    if (!title) continue

    const snippetElement = extractHtmlElements(block.innerHtml, {
      tags: ['a', 'div', 'span'],
      classPattern: /(^|\s)result__snippet(\s|$)/,
    })[0]
    const snippet = snippetElement ? elementText(snippetElement) : undefined

    results.push({ title, url, ...(snippet ? { snippet } : {}) })
  }

  return results
}

/** 解析 lite.duckduckgo.com 结果（result-link 锚点 + result-snippet 单元格按序配对）。 */
function parseDuckDuckGoLiteBlocks(html: string): ParsedResult[] {
  const links = extractHtmlElements(html, { tags: ['a'], classPattern: /(^|\s)result-link(\s|$)/ })
  const snippets = extractHtmlElements(html, { tags: ['td'], classPattern: /(^|\s)result-snippet(\s|$)/ })
  const results: ParsedResult[] = []

  links.forEach((link, index) => {
    const url = resolveDuckDuckGoHref(link.attributes.href ?? '')
    const title = elementText(link)
    if (!url || !title) return
    const snippet = snippets[index] ? elementText(snippets[index]) : undefined
    results.push({ title, url, ...(snippet ? { snippet } : {}) })
  })

  return results
}

/** 解析 DuckDuckGo HTML/Lite 结果页（自动识别两种结构并按 URL 去重截断）。 */
export function parseDuckDuckGoHtml(html: string, count: number): WebSearchItem[] {
  const parsed = parseDuckDuckGoResultBlocks(html)
  const candidates = parsed.length > 0 ? parsed : parseDuckDuckGoLiteBlocks(html)

  const results: WebSearchItem[] = []
  const seen = new Set<string>()
  for (const item of candidates) {
    if (!isUsableResult(item) || seen.has(item.url)) continue
    seen.add(item.url)
    results.push({ title: item.title, url: item.url, ...(item.snippet ? { snippet: item.snippet } : {}) })
    if (results.length >= count) break
  }
  return results
}

/** 判定响应是否命中反爬/验证码/限流特征（调用方仅在解析不到结果时使用）。 */
export function detectDuckDuckGoChallenge(
  status: number,
  html: string,
): { errorCode: 'captcha_challenge' | 'rate_limited'; detail: string } | undefined {
  if (status === 202) {
    return { errorCode: 'captcha_challenge', detail: 'DuckDuckGo 返回 HTTP 202 反爬/验证码页' }
  }
  if (status === 429) {
    return { errorCode: 'rate_limited', detail: 'DuckDuckGo 返回 HTTP 429 限流' }
  }
  if (RATE_LIMIT_BODY_PATTERN.test(html)) {
    return { errorCode: 'rate_limited', detail: 'DuckDuckGo 返回限流提示页' }
  }
  if (CAPTCHA_BODY_PATTERN.test(html)) {
    return { errorCode: 'captcha_challenge', detail: 'DuckDuckGo 返回反爬/验证码页（captcha/challenge）' }
  }
  return undefined
}

function buildDuckDuckGoUrl(endpoint: string, context: WebSearchProviderContext): string {
  const query = buildQueryWithSiteFilters(
    context.request.query,
    context.request.includeDomains,
    context.request.excludeDomains,
  )
  const params = new URLSearchParams({ q: query })
  const df = mapTimeRangeToDuckDuckGo(context.request.timeRange)
  if (df) params.set('df', df)
  if (context.request.topic === 'news') params.set('ia', 'news')
  return `${endpoint}?${params.toString()}`
}

async function discardResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch {
    // 释放连接失败不影响主流程。
  }
}

/** DuckDuckGo 适配器主体：先 html 端点，结构异常时再试 lite 端点。 */
async function searchDuckDuckGo(context: WebSearchProviderContext): Promise<WebSearchProviderOutcome> {
  const endpoints = context.legacyHtmlFetcher
    ? [DUCKDUCKGO_HTML_ENDPOINT]
    : [DUCKDUCKGO_HTML_ENDPOINT, DUCKDUCKGO_LITE_ENDPOINT]

  for (const endpoint of endpoints) {
    const url = buildDuckDuckGoUrl(endpoint, context)

    if (context.legacyHtmlFetcher) {
      let html: string
      try {
        html = await context.legacyHtmlFetcher(url, context.signal)
      } catch (error) {
        const classified = classifyThrownError(error)
        return { ok: false, errorCode: classified.errorCode, detail: classified.detail }
      }
      const items = parseDuckDuckGoHtml(html, context.request.count)
      if (items.length > 0) return { ok: true, items }
      const challenge = detectDuckDuckGoChallenge(200, html)
      if (challenge) return { ok: false, errorCode: challenge.errorCode, detail: challenge.detail }
      // 页面结构正常但没有结果：返回空列表，由 router 统一转成「确实没有结果」提示。
      return { ok: true, items: [] }
    }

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

    // HTTP 202 是 DuckDuckGo 典型的反爬/验证码响应：response.ok 为 true，必须显式识别。
    if (response.status === 202) {
      await discardResponseBody(response)
      return { ok: false, errorCode: 'captcha_challenge', detail: 'DuckDuckGo 返回 HTTP 202 反爬/验证码页' }
    }
    if (response.status === 429) {
      await discardResponseBody(response)
      return { ok: false, errorCode: 'rate_limited', detail: 'DuckDuckGo 返回 HTTP 429 限流' }
    }
    if (!response.ok) {
      await discardResponseBody(response)
      const errorCode = response.status === 403 ? 'captcha_challenge' : classifyHttpStatus(response.status)
      return { ok: false, errorCode, detail: `DuckDuckGo 返回 HTTP ${response.status}` }
    }

    let html: string
    try {
      html = await readResponseText(response)
    } catch (error) {
      const classified = classifyThrownError(error)
      return { ok: false, errorCode: classified.errorCode, detail: classified.detail }
    }

    const items = parseDuckDuckGoHtml(html, context.request.count)
    if (items.length > 0) return { ok: true, items }

    const challenge = detectDuckDuckGoChallenge(response.status, html)
    if (challenge) return { ok: false, errorCode: challenge.errorCode, detail: challenge.detail }
  }

  // 两个端点都能访问但都没解析到结果：交给 router 做空结果提示。
  return { ok: true, items: [] }
}

export const duckDuckGoAdapter: WebSearchProviderAdapter = {
  id: 'duckduckgo',
  search: searchDuckDuckGo,
}

/**
 * 默认抓取实现（兼容旧版 facade 导出，也供需要原始 HTML 的调用方使用）。
 *
 * 走全局代理并在 finally 中释放代理通道；超过 2 MiB 立即截断并取消剩余下载。
 */
export async function defaultFetcher(url: string, signal?: AbortSignal): Promise<string> {
  // 调用方传入的 signal 可能已经 aborted，此时 addEventListener 不会再触发，
  // 必须在发起 fetch 前直接早退，避免搜索照常下载。
  if (signal?.aborted) throw new Error('检索已取消')

  let proxyUrl: string | undefined
  try {
    proxyUrl = await getEffectiveProxyUrl()
  } catch {
    proxyUrl = undefined
  }
  const managed = createManagedProxyFetch(proxyUrl)

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS)
  const onAbort = (): void => controller.abort()
  if (signal) attachAbort(signal, onAbort)

  try {
    const response = await managed.fetch(url, {
      signal: controller.signal,
      headers: {
        'user-agent': nextBrowserUserAgent(),
        accept: 'text/html,application/xhtml+xml',
        'accept-language': BROWSER_ACCEPT_LANGUAGE,
      },
    })
    if (!response.ok) {
      throw new Error(`搜索服务返回 HTTP ${response.status}`)
    }
    // 边读边停：超过 2 MiB 立即切尾并取消 reader，不再完整缓冲整页。
    const body = await readBoundedBody(response, WEB_SEARCH_MAX_RESPONSE_BYTES)
    return new TextDecoder('utf-8').decode(body.bytes)
  } finally {
    clearTimeout(timeout)
    signal?.removeEventListener('abort', onAbort)
    await managed.close()
  }
}
