import { beforeEach, describe, expect, test } from 'bun:test'
import {
  WEB_SEARCH_PROVIDER_IDS,
  type WebSearchProviderId,
} from '@proma/shared'
import { normalizeWebSearchRequest } from './normalize'
import {
  WEB_SEARCH_CACHE_TTL_MS,
  WEB_SEARCH_CIRCUIT_OPEN_MS,
  buildProviderChain,
  resetWebSearchRuntimeStateForTests,
  runWebSearch,
  type WebSearchFetchFactory,
} from './router'
import type {
  WebSearchProviderRuntimeConfig,
  WebSearchRuntimeConfig,
} from './types'

type FetchHandler = (url: string, init?: RequestInit) => Response | Promise<Response>

function ddgPage(items: Array<{ title: string; href: string; snippet?: string }>): string {
  return items
    .map((item) => `
      <div class="result results_links results_links_deep web-result">
        <div class="links_main links_deep result__body">
          <h2 class="result__title">
            <a rel="nofollow" class="result__a" href="${item.href}">${item.title}</a>
          </h2>
          ${item.snippet ? `<a class="result__snippet" href="${item.href}">${item.snippet}</a>` : ''}
        </div>
      </div>`)
    .join('\n')
}

function bingPage(items: Array<{ title: string; href: string; snippet?: string }>): string {
  return `<html><body><ol id="b_results">${items
    .map((item) => `
      <li class="b_algo">
        <h2><a href="${item.href}">${item.title}</a></h2>
        <div class="b_caption"><p>${item.snippet ?? ''}</p></div>
      </li>`)
    .join('\n')}</ol></body></html>`
}

function htmlResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8' } })
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
}

/** 默认配置：API 引擎未配置密钥，仅启用零密钥内置引擎。 */
function baseConfig(): WebSearchRuntimeConfig {
  const providers = {} as Record<WebSearchProviderId, WebSearchProviderRuntimeConfig>
  for (const id of WEB_SEARCH_PROVIDER_IDS) {
    providers[id] = {
      enabled: id === 'duckduckgo' || id === 'bing_html',
      credentials: {},
      proxyMode: 'inherit',
    }
  }
  return {
    primaryProvider: 'auto',
    fallbackOrder: [...WEB_SEARCH_PROVIDER_IDS],
    providers,
  }
}

interface Harness {
  factory: WebSearchFetchFactory
  calls: string[]
  proxyArgs: Array<string | undefined>
  closed: number
}

function createHarness(handler: FetchHandler): Harness {
  const calls: string[] = []
  const proxyArgs: Array<string | undefined> = []
  let closed = 0

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    calls.push(url)
    return await handler(url, init)
  }) as unknown as typeof fetch

  return {
    calls,
    proxyArgs,
    factory: (proxyUrl) => {
      proxyArgs.push(proxyUrl)
      return {
        fetch: fetchImpl,
        close: async () => { closed += 1 },
      }
    },
    get closed() { return closed },
  }
}

beforeEach(() => {
  resetWebSearchRuntimeStateForTests()
})

describe('降级链与反爬识别', () => {
  test('Given DuckDuckGo 返回 HTTP 202 When 检索 Then 归类 captcha_challenge 并立即降级到 Bing', async () => {
    const harness = createHarness((url) => {
      if (url.includes('duckduckgo.com')) return htmlResponse('<html><body><div class="anomaly-modal">verify</div></body></html>', 202)
      return htmlResponse(bingPage([{ title: 'Bing 结果', href: 'https://example.com/bing', snippet: '来自 Bing' }]))
    })

    const outcome = await runWebSearch(normalizeWebSearchRequest({ query: 'proma agent' }), {
      runtimeConfig: baseConfig(),
      fetchFactory: harness.factory,
    })

    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.provider).toBe('bing_html')
    expect(outcome.fallbackUsed).toBe(true)
    expect(outcome.results[0]).toMatchObject({ title: 'Bing 结果', url: 'https://example.com/bing', source: 'example.com' })
    expect(outcome.triedProviders.map((entry) => [entry.provider, entry.status])).toEqual([
      ['duckduckgo', 'captcha_challenge'],
      ['bing_html', 'ok'],
    ])
    // 202 是明确的反爬信号：不再尝试 lite 端点，立即交给下一个引擎。
    expect(harness.calls.filter((url) => url.includes('duckduckgo.com'))).toHaveLength(1)
  })

  test('Given DuckDuckGo 返回含验证码特征的 200 页面 When 检索 Then 不再静默返回 0 条而是降级', async () => {
    const harness = createHarness((url) => {
      if (url.includes('duckduckgo.com')) return htmlResponse('<html><body><form id="challenge-form"></form></body></html>')
      return htmlResponse(bingPage([{ title: '兜底结果', href: 'https://example.org/fallback' }]))
    })

    const outcome = await runWebSearch(normalizeWebSearchRequest({ query: 'captcha page' }), {
      runtimeConfig: baseConfig(),
      fetchFactory: harness.factory,
    })

    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.triedProviders[0]).toMatchObject({ provider: 'duckduckgo', status: 'captcha_challenge' })
    expect(outcome.provider).toBe('bing_html')
  })

  test('Given DuckDuckGo 返回 429 且 Bing 也限流 When 检索 Then 失败结果列出尝试过的引擎与原因', async () => {
    const harness = createHarness((url) => {
      if (url.includes('duckduckgo.com')) return htmlResponse('too many requests', 429)
      return htmlResponse('too many requests', 429)
    })

    const outcome = await runWebSearch(normalizeWebSearchRequest({ query: 'rate limited query' }), {
      runtimeConfig: baseConfig(),
      fetchFactory: harness.factory,
    })

    expect(outcome.ok).toBe(false)
    if (outcome.ok) return
    expect(outcome.errorCode).toBe('rate_limited')
    expect(outcome.error).toContain('429')
    expect(outcome.hint).toContain('受管浏览器')
    expect(outcome.triedProviders.map((entry) => [entry.provider, entry.status])).toEqual([
      ['duckduckgo', 'rate_limited'],
      ['bing_html', 'rate_limited'],
    ])
  })
})

describe('代理策略', () => {
  test('Given 全局代理已启用且引擎策略为 inherit When 检索 Then 通过代理通道并在 finally 关闭', async () => {
    const config = baseConfig()
    config.providers.tavily = {
      enabled: true,
      credentials: { apiKey: 'tvly-secret' },
      proxyMode: 'inherit',
    }
    config.primaryProvider = 'tavily'

    let seenInit: RequestInit | undefined
    const harness = createHarness((url, init) => {
      seenInit = init
      if (url.includes('api.tavily.com')) {
        return jsonResponse({ results: [{ title: 'Tavily 结果', url: 'https://example.com/tavily', content: '摘要' }] })
      }
      return htmlResponse(bingPage([{ title: '不应命中', href: 'https://example.com/bing' }]))
    })

    const outcome = await runWebSearch(normalizeWebSearchRequest({ query: 'proxy tavily' }), {
      runtimeConfig: config,
      globalProxyUrl: 'http://127.0.0.1:7890',
      fetchFactory: harness.factory,
    })

    expect(outcome.ok).toBe(true)
    if (outcome.ok) {
      expect(outcome.provider).toBe('tavily')
      expect(outcome.results[0]?.title).toBe('Tavily 结果')
    }
    expect(harness.proxyArgs).toEqual(['http://127.0.0.1:7890'])
    expect(harness.closed).toBe(1)
    expect(new URL(harness.calls[0] ?? '').host).toBe('api.tavily.com')
    const headers = seenInit?.headers as Record<string, string> | undefined
    expect(headers?.authorization).toBe('Bearer tvly-secret')
  })

  test('Given 引擎策略为 direct 或 custom When 解析代理 Then 分别直连与使用独立代理地址', async () => {
    const config = baseConfig()
    config.providers.bocha = {
      enabled: true,
      credentials: { apiKey: 'bocha-key' },
      proxyMode: 'direct',
    }
    config.providers.searxng = {
      enabled: true,
      credentials: { baseUrl: 'http://127.0.0.1:8080' },
      proxyMode: 'custom',
      proxyUrl: 'http://127.0.0.1:8888',
    }
    config.primaryProvider = 'bocha'

    const harness = createHarness((url) => {
      if (url.includes('api.bochaai.com')) {
        return jsonResponse({
          code: 200,
          data: { webPages: { value: [{ name: '博查结果', url: 'https://example.cn/bocha', snippet: '摘要' }] } },
        })
      }
      return jsonResponse({ results: [{ title: 'SearXNG 结果', url: 'https://example.org/searx', content: '摘要' }] })
    })

    const bochaOutcome = await runWebSearch(normalizeWebSearchRequest({ query: 'bocha direct' }), {
      runtimeConfig: config,
      globalProxyUrl: 'http://127.0.0.1:7890',
      fetchFactory: harness.factory,
    })
    expect(bochaOutcome.ok).toBe(true)
    expect(harness.proxyArgs).toEqual([undefined])

    const searxOutcome = await runWebSearch(
      normalizeWebSearchRequest({ query: 'searx custom', provider: 'searxng' }),
      {
        runtimeConfig: config,
        globalProxyUrl: 'http://127.0.0.1:7890',
        fetchFactory: harness.factory,
      },
    )
    expect(searxOutcome.ok).toBe(true)
    expect(harness.proxyArgs).toEqual([undefined, 'http://127.0.0.1:8888'])
  })
})

describe('熔断与缓存', () => {
  test('Given 同一引擎连续失败 2 次 When 第三次检索 Then 处于短熔断并被跳过', async () => {
    let clock = 1_000_000
    const harness = createHarness((url) => {
      if (url.includes('duckduckgo.com')) return htmlResponse('rate limited', 429)
      return htmlResponse(bingPage([{ title: '备用结果', href: 'https://example.com/bing' }]))
    })
    const options = {
      runtimeConfig: baseConfig(),
      fetchFactory: harness.factory,
      now: () => clock,
    }

    await runWebSearch(normalizeWebSearchRequest({ query: 'circuit a' }), options)
    await runWebSearch(normalizeWebSearchRequest({ query: 'circuit b' }), options)
    const ddgCallsBefore = harness.calls.filter((url) => url.includes('duckduckgo.com')).length
    expect(ddgCallsBefore).toBe(2)

    const third = await runWebSearch(normalizeWebSearchRequest({ query: 'circuit c' }), options)
    expect(third.ok).toBe(true)
    if (third.ok) {
      expect(third.triedProviders[0]).toMatchObject({ provider: 'duckduckgo', durationMs: 0 })
      expect(third.triedProviders[0]?.detail).toContain('熔断')
      expect(third.provider).toBe('bing_html')
    }
    expect(harness.calls.filter((url) => url.includes('duckduckgo.com'))).toHaveLength(2)

    // 熔断窗口过期后重新尝试 DuckDuckGo。
    clock += WEB_SEARCH_CIRCUIT_OPEN_MS + 1
    const fourth = await runWebSearch(normalizeWebSearchRequest({ query: 'circuit d' }), options)
    expect(fourth.ok).toBe(true)
    expect(harness.calls.filter((url) => url.includes('duckduckgo.com'))).toHaveLength(3)
  })

  test('Given 同一查询重复调用 When 缓存有效 Then 第二次命中缓存且 TTL 过期后重新请求', async () => {
    let clock = 5_000_000
    const harness = createHarness(() => htmlResponse(ddgPage([
      { title: '缓存结果', href: 'https://example.com/cached', snippet: '摘要' },
    ])))
    const options = {
      runtimeConfig: baseConfig(),
      fetchFactory: harness.factory,
      now: () => clock,
    }

    const first = await runWebSearch(normalizeWebSearchRequest({ query: 'Cache  Query' }), options)
    expect(first.ok).toBe(true)
    if (first.ok) expect(first.cached).not.toBe(true)
    const callsAfterFirst = harness.calls.length

    const second = await runWebSearch(normalizeWebSearchRequest({ query: '  cache query ' }), options)
    expect(second.ok).toBe(true)
    if (second.ok) {
      expect(second.cached).toBe(true)
      expect(second.results[0]?.title).toBe('缓存结果')
    }
    expect(harness.calls.length).toBe(callsAfterFirst)

    // 过滤器不同 → 缓存键不同，不命中。
    const filtered = await runWebSearch(
      normalizeWebSearchRequest({ query: 'cache query', timeRange: 'week' }),
      options,
    )
    expect(filtered.ok).toBe(true)
    if (filtered.ok) expect(filtered.cached).not.toBe(true)
    expect(harness.calls.length).toBeGreaterThan(callsAfterFirst)

    // TTL 过期后重新请求。
    clock += WEB_SEARCH_CACHE_TTL_MS + 1
    const expired = await runWebSearch(normalizeWebSearchRequest({ query: 'cache query' }), options)
    expect(expired.ok).toBe(true)
    if (expired.ok) expect(expired.cached).not.toBe(true)
  })
})

describe('降级链构造', () => {
  test('Given 未配置任何密钥 When 构造降级链 Then 只保留零密钥内置引擎', () => {
    const chain = buildProviderChain(normalizeWebSearchRequest({ query: 'q' }), baseConfig())
    expect(chain).toEqual(['duckduckgo', 'bing_html'])
  })

  test('Given 配置了 Tavily 与主引擎 Brave When 构造降级链 Then 主引擎与已配置引擎排在前面', () => {
    const config = baseConfig()
    config.providers.tavily = { enabled: true, credentials: { apiKey: 'tvly' }, proxyMode: 'inherit' }
    config.providers.brave = { enabled: true, credentials: { apiKey: 'brave' }, proxyMode: 'inherit' }
    config.primaryProvider = 'brave'

    const chain = buildProviderChain(normalizeWebSearchRequest({ query: 'q' }), config)
    expect(chain.slice(0, 2)).toEqual(['brave', 'tavily'])
    expect(chain.slice(-2)).toEqual(['duckduckgo', 'bing_html'])
  })

  test('Given 显式指定 provider When 构造降级链 Then 仅在该引擎可用时返回该引擎', () => {
    const chain = buildProviderChain(normalizeWebSearchRequest({ query: 'q', provider: 'bing_html' }), baseConfig())
    expect(chain).toEqual(['bing_html'])

    // 未配置凭据或已禁用的显式 provider 应返回空链，避免跳过 missing_credentials 或污染熔断状态
    const unavailable = buildProviderChain(normalizeWebSearchRequest({ query: 'q', provider: 'tavily' }), baseConfig())
    expect(unavailable).toEqual([])
  })
})
