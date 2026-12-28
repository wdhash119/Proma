import { describe, expect, test } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { WebSearchResultRenderer, buildWebSearchView } from './web-search-result'

describe('WebSearch 渲染视图构建', () => {
  test('Given 结构化 details 只有 1 条结果 When 构建视图 Then 正常保留该结果与引擎/耗时元信息', () => {
    const view = buildWebSearchView('略', false, {
      ok: true,
      query: 'proma',
      provider: 'tavily',
      triedProviders: [{ provider: 'tavily', status: 'ok', durationMs: 420 }],
      resultCount: 1,
      results: [{ title: '唯一结果', url: 'https://example.com/only', snippet: '摘要', publishedAt: '2026-12-01' }],
    })

    expect(view).not.toBeNull()
    expect(view?.ok).toBe(true)
    expect(view?.engineLabel).toBe('Tavily')
    expect(view?.durationMs).toBe(420)
    expect(view?.resultCount).toBe(1)
    expect(view?.results[0]).toMatchObject({
      title: '唯一结果',
      url: 'https://example.com/only',
      snippet: '摘要',
      source: 'example.com',
      publishedAt: '2026-12-01',
    })
  })

  test('Given 降级成功 details When 构建视图 Then 标记降级并保留失败引擎原因', () => {
    const view = buildWebSearchView('略', false, {
      ok: true,
      query: 'proma',
      provider: 'bing_html',
      fallbackUsed: true,
      triedProviders: [
        { provider: 'duckduckgo', status: 'rate_limited', detail: 'HTTP 429', durationMs: 120 },
        { provider: 'bing_html', status: 'ok', durationMs: 300 },
      ],
      resultCount: 1,
      results: [{ title: '兜底', url: 'https://example.org/x' }],
    })

    expect(view?.fallbackUsed).toBe(true)
    expect(view?.triedProviders[0]).toMatchObject({
      provider: 'duckduckgo',
      label: 'DuckDuckGo',
      status: 'rate_limited',
      statusLabel: '限流',
      detail: 'HTTP 429',
    })
  })

  test('Given 失败 details When 构建视图 Then 返回失败视图与尝试引擎列表', () => {
    const view = buildWebSearchView('略', true, {
      ok: false,
      query: 'proma',
      errorCode: 'captcha_challenge',
      error: '检索失败：DuckDuckGo 返回 HTTP 202 反爬/验证码页',
      triedProviders: [{ provider: 'duckduckgo', status: 'captcha_challenge', durationMs: 88 }],
      hint: '改用受管浏览器打开来源页核对。',
    })

    expect(view).toBeNull()
    const detailsView = buildWebSearchView('略', false, {
      ok: false,
      query: 'proma',
      errorCode: 'captcha_challenge',
      error: '检索失败：DuckDuckGo 返回 HTTP 202 反爬/验证码页',
      triedProviders: [{ provider: 'duckduckgo', status: 'captcha_challenge', durationMs: 88 }],
      hint: '改用受管浏览器打开来源页核对。',
    })
    expect(detailsView?.ok).toBe(false)
    expect(detailsView?.error).toContain('检索失败')
    expect(detailsView?.triedProviders[0]).toMatchObject({ label: 'DuckDuckGo', statusLabel: '反爬验证' })
    expect(detailsView?.hint).toContain('受管浏览器')
  })

  test('Given 只有文本且仅 1 条结果 When 回退解析 Then 不再因 blocks 少于 2 而丢弃', () => {
    const text = [
      '[来源引擎: DuckDuckGo · 耗时 120ms]',
      '',
      '1. 单条标题',
      '   https://example.com/single',
      '   单条摘要',
    ].join('\n')

    const view = buildWebSearchView(text, false, undefined)
    expect(view).not.toBeNull()
    expect(view?.ok).toBe(true)
    expect(view?.engineLabel).toBe('DuckDuckGo')
    expect(view?.durationMs).toBe(120)
    expect(view?.resultCount).toBe(1)
    expect(view?.results[0]).toMatchObject({
      title: '单条标题',
      url: 'https://example.com/single',
      source: 'example.com',
    })
    expect(view?.results[0]?.snippet).toContain('单条摘要')
  })

  test('Given 旧格式文本（无来源引擎头）When 回退解析 Then 仍能解析单条结果', () => {
    const view = buildWebSearchView('1. 标题\n   https://example.com/a\n   摘要', false, undefined)
    expect(view?.resultCount).toBe(1)
    expect(view?.results[0]?.url).toBe('https://example.com/a')
  })
})

describe('WebSearchResultRenderer 渲染', () => {
  test('Given 1 条结果 details When 渲染 Then 展示结果、引擎标签、来源域名与可点击外链', () => {
    const html = renderToStaticMarkup(
      React.createElement(WebSearchResultRenderer, {
        result: '略',
        isError: false,
        details: {
          ok: true,
          query: 'proma',
          provider: 'tavily',
          triedProviders: [{ provider: 'tavily', status: 'ok', durationMs: 420 }],
          resultCount: 1,
          results: [{
            title: '唯一结果',
            url: 'https://example.com/only',
            snippet: '摘要',
            source: 'example.com',
            publishedAt: '2026-12-01',
          }],
        },
      }),
    )

    expect(html).toContain('1 条结果')
    expect(html).toContain('唯一结果')
    expect(html).toContain('https://example.com/only')
    expect(html).toContain('来源引擎：Tavily')
    expect(html).toContain('420ms')
    expect(html).toContain('example.com')
    expect(html).toContain('2026-12-01')
    // 标题与 URL 都是可点击按钮（点击后走 openExternal）。
    expect(html.match(/<button/g)?.length).toBeGreaterThanOrEqual(2)
  })

  test('Given 降级成功 details When 渲染 Then 展示降级/限流提示条与失败引擎原因', () => {
    const html = renderToStaticMarkup(
      React.createElement(WebSearchResultRenderer, {
        result: '略',
        isError: false,
        details: {
          ok: true,
          query: 'proma',
          provider: 'bing_html',
          fallbackUsed: true,
          triedProviders: [
            { provider: 'duckduckgo', status: 'captcha_challenge', detail: 'HTTP 202', durationMs: 120 },
            { provider: 'bing_html', status: 'ok', durationMs: 300 },
          ],
          resultCount: 1,
          results: [{ title: '兜底结果', url: 'https://example.org/x' }],
        },
      }),
    )

    expect(html).toContain('部分引擎限流或触发验证码')
    expect(html).toContain('DuckDuckGo')
    expect(html).toContain('HTTP 202')
    expect(html).toContain('已降级')
    expect(html).toContain('兜底结果')
  })

  test('Given 失败 details When 渲染 Then 展示错误、尝试引擎与替代建议', () => {
    const html = renderToStaticMarkup(
      React.createElement(WebSearchResultRenderer, {
        result: '略',
        isError: false,
        details: {
          ok: false,
          query: 'proma',
          errorCode: 'rate_limited',
          error: '检索失败：DuckDuckGo 返回 HTTP 429 限流',
          triedProviders: [
            { provider: 'duckduckgo', status: 'rate_limited', detail: 'HTTP 429', durationMs: 90 },
            { provider: 'bing_html', status: 'network_error', detail: 'connect ECONNREFUSED', durationMs: 60 },
          ],
          hint: '改用受管浏览器打开搜索引擎或来源页核对。',
        },
      }),
    )

    expect(html).toContain('检索失败：DuckDuckGo 返回 HTTP 429 限流')
    expect(html).toContain('DuckDuckGo')
    expect(html).toContain('限流')
    expect(html).toContain('Bing')
    expect(html).toContain('connect ECONNREFUSED')
    expect(html).toContain('受管浏览器')
  })
})
