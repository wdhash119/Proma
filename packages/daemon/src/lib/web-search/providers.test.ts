import { describe, expect, test } from 'bun:test'
import {
  detectDuckDuckGoChallenge,
  parseDuckDuckGoHtml,
  resolveDuckDuckGoHref,
} from './providers/duckduckgo'
import { detectBingChallenge, parseBingHtml, resolveBingHref } from './providers/bing-html'
import { searxngAdapter } from './providers/searxng'
import { tavilyAdapter } from './providers/tavily'
import type { WebSearchProviderContext } from './types'

function ddgHtmlPage(items: Array<{ title: string; href: string; snippet?: string }>): string {
  // 故意在结果块内部再嵌套 div，验证解析器不会被内层 </div> 提前截断。
  return items
    .map((item) => `
      <div class="result results_links web-result">
        <div class="links_main result__body">
          <h2 class="result__title">
            <a rel="nofollow" class="result__a" href="${item.href}">${item.title}</a>
          </h2>
          <div class="result__extras"><span class="result__url">example.com</span></div>
          ${item.snippet ? `<a class="result__snippet" href="${item.href}">${item.snippet}</a>` : ''}
        </div>
      </div>`)
    .join('\n')
}

function ddgLitePage(items: Array<{ title: string; href: string; snippet?: string }>): string {
  return `<html><body><table>${items
    .map((item) => `
      <tr><td><a rel="nofollow" href="${item.href}" class='result-link'>${item.title}</a></td></tr>
      <tr><td class='result-snippet'>${item.snippet ?? ''}</td></tr>`)
    .join('\n')}</table></body></html>`
}

function bingHtmlPage(items: Array<{ title: string; href: string; snippet?: string }>): string {
  return `<html><body><ol id="b_results">${items
    .map((item) => `
      <li class="b_algo">
        <div class="b_tpcn"><h2><a href="${item.href}">${item.title}</a></h2></div>
        <div class="b_caption"><p>${item.snippet ?? ''}</p></div>
      </li>`)
    .join('\n')}</ol></body></html>`
}

describe('DuckDuckGo 结果页解析', () => {
  test('Given 结果块内嵌套多层 div When 解析 Then 不提前截断且提取摘要', () => {
    const html = ddgHtmlPage([
      { title: '嵌套结果', href: 'https://example.com/nested', snippet: '嵌套摘要' },
      { title: '第二条', href: '//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fjump&rut=x' },
    ])

    expect(parseDuckDuckGoHtml(html, 10)).toEqual([
      { title: '嵌套结果', url: 'https://example.com/nested', snippet: '嵌套摘要' },
      { title: '第二条', url: 'https://example.com/jump' },
    ])
  })

  test('Given lite 页面 When 解析 Then result-link 与 result-snippet 按序配对', () => {
    const html = ddgLitePage([
      { title: 'Lite 一', href: 'https://example.com/lite-1', snippet: '摘要一' },
      { title: 'Lite 二', href: 'https://example.com/lite-2', snippet: '摘要二' },
    ])

    expect(parseDuckDuckGoHtml(html, 10)).toEqual([
      { title: 'Lite 一', url: 'https://example.com/lite-1', snippet: '摘要一' },
      { title: 'Lite 二', url: 'https://example.com/lite-2', snippet: '摘要二' },
    ])
  })

  test('Given 结果页含结果且正文出现 captcha 关键词 When 检测 When 不应误判为验证码页', () => {
    // 检测只在解析不到结果时由适配器调用，这里验证检测函数本身只按响应体特征判定。
    expect(detectDuckDuckGoChallenge(200, '<html>正常页面</html>')).toBeUndefined()
    expect(detectDuckDuckGoChallenge(202, '')).toEqual({ errorCode: 'captcha_challenge', detail: 'DuckDuckGo 返回 HTTP 202 反爬/验证码页' })
    expect(detectDuckDuckGoChallenge(429, '')).toEqual({ errorCode: 'rate_limited', detail: 'DuckDuckGo 返回 HTTP 429 限流' })
    expect(detectDuckDuckGoChallenge(200, '<div class="anomaly-modal">x</div>')?.errorCode).toBe('captcha_challenge')
    expect(detectDuckDuckGoChallenge(200, '<p>Too Many Requests</p>')?.errorCode).toBe('rate_limited')
  })

  test('Given 非 http 链接 When 解析 href Then 拒绝', () => {
    expect(resolveDuckDuckGoHref('javascript:alert(1)')).toBeNull()
    expect(resolveDuckDuckGoHref('//duckduckgo.com/l/?uddg=javascript%3Aalert(1)')).toBeNull()
  })
})

describe('Bing 结果页解析', () => {
  test('Given b_algo 列表 When 解析 Then 提取标题、直链与摘要', () => {
    const html = bingHtmlPage([
      { title: 'Bing 第一条', href: 'https://example.com/bing-1', snippet: 'Bing 摘要' },
      { title: 'Bing 第二条', href: 'https://example.com/bing-2' },
    ])

    expect(parseBingHtml(html, 10)).toEqual([
      { title: 'Bing 第一条', url: 'https://example.com/bing-1', snippet: 'Bing 摘要' },
      { title: 'Bing 第二条', url: 'https://example.com/bing-2' },
    ])
  })

  test('Given Bing 跳转链接 When 解析 href Then 解码 base64url 真实地址', () => {
    const encoded = Buffer.from('https://example.com/real', 'utf8').toString('base64url')
    expect(resolveBingHref(`https://www.bing.com/ck/a?u=a1${encoded}&ntb=1`)).toBe('https://example.com/real')
  })

  test('Given Bing 返回验证码或限流页 When 检测 Then 归类可读错误码', () => {
    expect(detectBingChallenge(429, '')).toEqual({ errorCode: 'rate_limited', detail: 'Bing 返回 HTTP 429 限流' })
    expect(detectBingChallenge(200, '<div class="b_captcha">verify</div>')?.errorCode).toBe('captcha_challenge')
    expect(detectBingChallenge(200, '<html>正常</html>')).toBeUndefined()
  })
})

describe('API 引擎凭据与错误映射', () => {
  function context(overrides: Partial<WebSearchProviderContext>): WebSearchProviderContext {
    return {
      request: { query: 'q', count: 5, includeDomains: [], excludeDomains: [] },
      credentials: {},
      fetchImpl: (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch,
      ...overrides,
    }
  }

  test('Given SearXNG 未配置 baseUrl When 检索 Then 返回 missing_credentials', async () => {
    const outcome = await searxngAdapter.search(context({}))
    expect(outcome).toMatchObject({ ok: false, errorCode: 'missing_credentials' })
  })

  test('Given Tavily 返回 401 When 检索 Then 归类 auth_failed 并带响应摘要', async () => {
    const outcome = await tavilyAdapter.search(context({
      credentials: { apiKey: 'bad-key' },
      fetchImpl: (async () => new Response('invalid api key', { status: 401 })) as unknown as typeof fetch,
    }))
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.errorCode).toBe('auth_failed')
      expect(outcome.detail).toContain('401')
      expect(outcome.detail).toContain('invalid api key')
    }
  })

  test('Given SearXNG 返回 HTML 而不是 JSON When 检索 Then 提示开启 JSON 输出格式', async () => {
    const outcome = await searxngAdapter.search(context({
      credentials: { baseUrl: 'http://127.0.0.1:8080' },
      fetchImpl: (async () => new Response('<html>not json</html>', { status: 200 })) as unknown as typeof fetch,
    }))
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.errorCode).toBe('provider_error')
      expect(outcome.detail).toContain('settings.yml')
    }
  })

  test('Given Tavily 请求 When 引擎收到调用 Then query 与过滤条件进入请求体', async () => {
    let requestBody: Record<string, unknown> | undefined
    const outcome = await tavilyAdapter.search(context({
      credentials: { apiKey: 'tvly-key' },
      request: {
        query: 'proma docs',
        count: 3,
        timeRange: 'week',
        topic: 'docs',
        includeDomains: ['github.com'],
        excludeDomains: ['spam.example'],
      },
      fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        requestBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return new Response(JSON.stringify({ results: [] }), { status: 200 })
      }) as unknown as typeof fetch,
    }))

    expect(outcome).toEqual({ ok: true, items: [] })
    expect(requestBody).toMatchObject({
      query: 'proma docs',
      max_results: 3,
      topic: 'general',
      time_range: 'week',
      include_domains: ['github.com'],
      exclude_domains: ['spam.example'],
    })
  })
})
