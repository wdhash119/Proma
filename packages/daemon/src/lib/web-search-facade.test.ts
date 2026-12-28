import { describe, expect, test } from 'bun:test'
import { formatWebSearchOutcome, searchWeb } from './web-search-service'
import { resetWebSearchRuntimeStateForTests } from './web-search/router'
import { readAppFile } from './test-support/read-app-file'

function ddgPage(items: Array<{ title: string; href: string; snippet?: string }>): string {
  return items
    .map((item) => `
      <div class="result results_links web-result">
        <div class="links_main result__body">
          <h2 class="result__title"><a class="result__a" href="${item.href}">${item.title}</a></h2>
          ${item.snippet ? `<a class="result__snippet" href="${item.href}">${item.snippet}</a>` : ''}
        </div>
      </div>`)
    .join('\n')
}

describe('query 长度边界（128 → 512）', () => {
  test('Given 512 字符 query When 通过 facade 检索 Then 接受并返回结果', async () => {
    resetWebSearchRuntimeStateForTests()
    const query = 'a'.repeat(512)
    const outcome = await searchWeb(query, {
      fetcher: async () => ddgPage([{ title: '长查询', href: 'https://example.com/long', snippet: '摘要' }]),
    })

    expect(outcome.ok).toBe(true)
    if (outcome.ok) {
      expect(outcome.resultCount).toBe(1)
      expect(outcome.provider).toBe('duckduckgo')
      expect(outcome.triedProviders.map((entry) => entry.status)).toEqual(['ok'])
    }
  })

  test('Given 513 字符 query When 通过 facade 检索 Then 拒绝并保持 invalid_query', async () => {
    resetWebSearchRuntimeStateForTests()
    const outcome = await searchWeb('a'.repeat(513), {
      fetcher: async () => ddgPage([{ title: '不应调用', href: 'https://example.com/never' }]),
    })

    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.errorCode).toBe('invalid_query')
      expect(outcome.error).toContain('512')
      expect(outcome.triedProviders).toEqual([])
    }
  })
})

describe('格式化输出：引擎标注与降级说明', () => {
  test('Given 注入 fetcher 成功 When 格式化 Then 带来源引擎与耗时', async () => {
    resetWebSearchRuntimeStateForTests()
    const outcome = await searchWeb('format success', {
      fetcher: async () => ddgPage([{ title: '标题', href: 'https://example.com/a', snippet: '摘要' }]),
    })

    const text = formatWebSearchOutcome(outcome)
    expect(text).toMatch(/\[来源引擎: DuckDuckGo · 耗时 \d+ms\]/)
    expect(text).toContain('1. 标题')
    expect(text).toContain('https://example.com/a')
    expect(text).toContain('摘要')
  })

  test('Given 降级后成功 When 格式化 Then 标注来源引擎与降级说明', () => {
    const text = formatWebSearchOutcome({
      ok: true,
      query: 'fallback',
      provider: 'bing_html',
      fallbackUsed: true,
      triedProviders: [
        { provider: 'duckduckgo', status: 'rate_limited', detail: 'HTTP 429', durationMs: 120 },
        { provider: 'bing_html', status: 'ok', durationMs: 320 },
      ],
      resultCount: 1,
      results: [{
        title: '兜底标题',
        url: 'https://example.com/f',
        snippet: '兜底摘要',
        source: 'example.com',
        publishedAt: '2026-12-01',
      }],
    })

    expect(text).toContain('[来源引擎: Bing · 耗时 320ms]')
    expect(text).toContain('[降级说明]')
    expect(text).toContain('DuckDuckGo 限流（rate_limited）：HTTP 429 · 120ms')
    expect(text).toContain('来源: example.com')
    expect(text).toContain('发布: 2026-12-01')
  })

  test('Given 全部引擎失败 When 格式化 Then 列出尝试引擎、原因与浏览器建议', () => {
    const text = formatWebSearchOutcome({
      ok: false,
      query: 'fail',
      errorCode: 'captcha_challenge',
      error: '检索失败：Bing 返回验证码/反爬页',
      triedProviders: [
        { provider: 'duckduckgo', status: 'captcha_challenge', detail: 'HTTP 202', durationMs: 90 },
        { provider: 'bing_html', status: 'captcha_challenge', detail: 'Bing 返回验证码/反爬页', durationMs: 150 },
      ],
      hint: '公开搜索端点可能被限流或不可达；改用受管浏览器打开搜索引擎或来源页核对。',
    })

    expect(text).toContain('检索失败：Bing 返回验证码/反爬页')
    expect(text).toContain('[尝试引擎]')
    expect(text).toContain('DuckDuckGo 反爬验证（captcha_challenge）：HTTP 202 · 90ms')
    expect(text).toContain('Bing 反爬验证（captcha_challenge）')
    expect(text).toContain('受管浏览器')
  })
})

describe('WebSearch 工具契约', () => {
  test('Given Pi 工具源码 When 检查 Then query 上限为 512 并声明新增可选参数', () => {
    const tools = readAppFile('src/main/lib/adapters/pi-builtin-tools.ts')

    expect(tools).toContain('1-512 个字符')
    expect(tools).not.toContain('1-128 个字符')
    expect(tools).toContain('timeRange: Type.Optional')
    expect(tools).toContain('domains: Type.Optional')
    expect(tools).toContain('excludeDomains: Type.Optional')
    expect(tools).toContain('topic: Type.Optional')
    expect(tools).toContain('provider: Type.Optional')
  })
})
