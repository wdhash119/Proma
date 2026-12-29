import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { WebSearchProviderView, WebSearchTestResult } from '@proma/shared'
import {
  PRIMARY_PROVIDER_OPTIONS,
  PROXY_MODE_OPTIONS,
  describeProviderStatus,
  formatProxyModeBadge,
  formatTriedProvider,
  isApiKeyProvider,
  moveFallbackProvider,
  summarizeTestResult,
} from './search-settings-ui'

function providerView(overrides: Partial<WebSearchProviderView> & { id: WebSearchProviderView['id'] }): WebSearchProviderView {
  return {
    enabled: true,
    hasApiKey: false,
    hasHeaderValue: false,
    proxyMode: 'inherit',
    ...overrides,
  }
}

function testResult(overrides: Partial<WebSearchTestResult>): WebSearchTestResult {
  return {
    ok: true,
    query: 'Proma 桌面 Agent',
    durationMs: 420,
    resultCount: 3,
    fallbackUsed: false,
    triedProviders: [],
    sampleResults: [],
    ...overrides,
  }
}

describe('联网搜索设置页纯函数', () => {
  test('Given 主引擎与代理模式选项 When 构建 Then 包含自动选项与三种代理策略', () => {
    expect(PRIMARY_PROVIDER_OPTIONS[0]).toEqual({ value: 'auto', label: '自动（按降级顺序选择已配置引擎）' })
    expect(PRIMARY_PROVIDER_OPTIONS).toHaveLength(9)
    expect(PROXY_MODE_OPTIONS.map((option) => option.value)).toEqual(['inherit', 'direct', 'custom'])
  })

  test('Given 降级顺序 When 上移或下移 Then 交换相邻项且越界不变', () => {
    const order = ['duckduckgo', 'bing_html', 'tavily'] as const
    expect(moveFallbackProvider(order, 'bing_html', 'up')).toEqual(['bing_html', 'duckduckgo', 'tavily'])
    expect(moveFallbackProvider(order, 'bing_html', 'down')).toEqual(['duckduckgo', 'tavily', 'bing_html'])
    expect(moveFallbackProvider(order, 'duckduckgo', 'up')).toEqual([...order])
    expect(moveFallbackProvider(order, 'tavily', 'down')).toEqual([...order])
  })

  test('Given 已保存 API Key When 描述状态 Then 只显示尾号脱敏信息', () => {
    const status = describeProviderStatus(providerView({ id: 'tavily', hasApiKey: true, apiKeySuffix: '9876' }))
    expect(status).toBe('已配置 API Key（尾号 9876）')
    expect(status).not.toContain('tvly-')
    expect(describeProviderStatus(providerView({ id: 'brave' }))).toBe('未配置 API Key')
    expect(describeProviderStatus(providerView({ id: 'duckduckgo' }))).toBe('免密钥内置引擎')
  })

  test('Given SearXNG 配置 When 描述状态 Then 展示地址与鉴权 Header 脱敏态', () => {
    expect(describeProviderStatus(providerView({ id: 'searxng' }))).toBe('未配置服务地址')
    const status = describeProviderStatus(providerView({
      id: 'searxng',
      baseUrl: 'http://127.0.0.1:8080',
      hasHeaderValue: true,
      headerValueSuffix: '5566',
    }))
    expect(status).toContain('http://127.0.0.1:8080')
    expect(status).toContain('尾号 5566')
  })

  test('Given 诊断结果 When 概述 Then 包含耗时、命中条数与是否降级', () => {
    expect(summarizeTestResult(testResult({ provider: 'tavily' }))).toBe('搜索成功：Tavily 命中 3 条，耗时 420ms')
    expect(summarizeTestResult(testResult({ provider: 'bing_html', fallbackUsed: true })))
      .toBe('搜索成功：Bing 命中 3 条，耗时 420ms，已触发降级')
    const failed = summarizeTestResult(testResult({
      ok: false,
      resultCount: 0,
      error: '检索失败：限流',
      fallbackUsed: true,
      triedProviders: [
        { provider: 'duckduckgo', status: 'rate_limited', durationMs: 120 },
        { provider: 'bing_html', status: 'rate_limited', durationMs: 90 },
      ],
    }))
    expect(failed).toContain('搜索失败')
    expect(failed).toContain('已尝试 2 个引擎')
    expect(failed).toContain('耗时 420ms')
  })

  test('Given 单引擎尝试记录 When 格式化 Then 带引擎名与中文状态', () => {
    expect(formatTriedProvider({ provider: 'duckduckgo', status: 'rate_limited', detail: 'HTTP 429', durationMs: 120 }))
      .toBe('DuckDuckGo 限流（rate_limited）：HTTP 429 · 120ms')
    expect(formatTriedProvider({ provider: 'bing_html', status: 'ok', durationMs: 300 })).toBe('Bing 成功 · 300ms')
  })

  test('Given 引擎代理策略与类型 When 格式化 Then 正确区分 API Key 引擎与代理标签', () => {
    expect(isApiKeyProvider('tavily')).toBe(true)
    expect(isApiKeyProvider('bocha')).toBe(true)
    expect(isApiKeyProvider('searxng')).toBe(false)
    expect(isApiKeyProvider('duckduckgo')).toBe(false)
    expect(formatProxyModeBadge({ proxyMode: 'inherit' })).toBe('继承全局')
    expect(formatProxyModeBadge({ proxyMode: 'direct' })).toBe('直连')
    expect(formatProxyModeBadge({ proxyMode: 'custom', proxyUrl: 'http://127.0.0.1:7890' })).toBe('自定义代理')
    expect(formatProxyModeBadge({ proxyMode: 'custom' })).toBe('自定义（未填）')
  })
})

describe('SearchSettings 组件契约', () => {
  const source = readFileSync(join(import.meta.dir, 'SearchSettings.tsx'), 'utf-8')

  test('Given SearchSettings 源码 When 检查 Then 复用设置 primitives 且覆盖全部配置区', () => {
    expect(source).toContain('SettingsSecretInput')
    expect(source).toContain('SettingsSelect')
    expect(source).toContain('SettingsCard')
    expect(source).toContain('SettingsSection')
    expect(source).toContain('测试搜索')
    expect(source).toContain('主引擎')
    expect(source).toContain('降级顺序')
    expect(source).toContain('SearXNG 服务地址')
    expect(source).toContain('代理策略')
  })

  test('Given SearchSettings 源码 When 检查 Then 具备加载态、空态与错误重试入口', () => {
    expect(source).toContain('正在加载联网搜索设置')
    expect(source).toContain('重新加载')
    expect(source).toContain('尚未获取到联网搜索设置')
    expect(source).toContain('toast.error')
  })

  test('Given SearchSettings 源码 When 检查 Then 使用主题语义色而不是写死浅色', () => {
    expect(source).not.toContain('bg-white')
    expect(source).not.toContain('text-black')
    expect(source).toContain('text-muted-foreground')
    expect(source).toContain('bg-muted/')
    expect(source).toContain('dark:text-emerald-400')
  })

  test('Given SearchSettings 源码 When 检查 Then 通过 IPC 读取/保存/测试搜索且不读取明文密钥', () => {
    expect(source).toContain('window.electronAPI.getWebSearchSettings')
    expect(source).toContain('window.electronAPI.updateWebSearchSettings')
    expect(source).toContain('window.electronAPI.testWebSearchConnection')
    expect(source).toContain('provider.hasApiKey')
    expect(source).not.toContain('apiKey: provider')
  })

  test('Given 合并后的布局结构 When 检查 Then 密钥/端点/代理收拢到弹窗且全局代理位于连通性诊断上方', () => {
    expect(source).toContain('ApiKeyDialog')
    expect(source).toContain('SearxngDialog')
    expect(source).toContain('ProviderProxyDialog')
    expect(source).toContain('<ProxySettings />')
    const proxyIndex = source.lastIndexOf('<ProxySettings />')
    const diagnosticIndex = source.indexOf('title="连通性诊断"')
    expect(proxyIndex).toBeGreaterThan(-1)
    expect(diagnosticIndex).toBeGreaterThan(proxyIndex)
  })

  test('Given 设置页注册 When 检查 Then SettingsPanel 与 settings-tab 合并 proxy 到 search 标签页', () => {
    const tabSource = readFileSync(join(import.meta.dir, '../../atoms/settings-tab.ts'), 'utf-8')
    const panelSource = readFileSync(join(import.meta.dir, 'SettingsPanel.tsx'), 'utf-8')
    expect(tabSource).toContain("'search'")
    expect(tabSource).toMatch(/'voice-input',\s+'search',/)
    expect(tabSource).toContain("proxy: 'search'")
    expect(panelSource).toContain("import('./SearchSettings')")
    expect(panelSource).toContain('SEARCH_TAB')
    expect(panelSource).toContain('case "search":')
    expect(panelSource).not.toContain('case "proxy":')
  })
})
