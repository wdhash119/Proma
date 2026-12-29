/**
 * 联网搜索设置页的纯函数与常量（便于单测，不依赖 React / electronAPI）。
 */

import {
  WEB_SEARCH_API_KEY_PROVIDER_IDS,
  WEB_SEARCH_ERROR_CODE_LABELS,
  WEB_SEARCH_PROVIDER_IDS,
  WEB_SEARCH_PROVIDER_LABELS,
  type WebSearchProviderId,
  type WebSearchProviderView,
  type WebSearchProxyMode,
  type WebSearchTestResult,
  type WebSearchTriedProvider,
} from '@proma/shared'

/** 主引擎下拉选项（auto = 按降级顺序自动选择） */
export const PRIMARY_PROVIDER_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'auto', label: '自动（按降级顺序选择已配置引擎）' },
  ...WEB_SEARCH_PROVIDER_IDS.map((id) => ({ value: id, label: WEB_SEARCH_PROVIDER_LABELS[id] })),
]

/** 单引擎代理策略选项 */
export const PROXY_MODE_OPTIONS: Array<{ value: WebSearchProxyMode; label: string }> = [
  { value: 'inherit', label: '继承全局代理（默认）' },
  { value: 'direct', label: '直连（不经过代理）' },
  { value: 'custom', label: '自定义代理地址' },
]

/** 引擎用途说明（设置页展示） */
export const PROVIDER_DESCRIPTIONS: Record<WebSearchProviderId, string> = {
  tavily: 'AI Agent 检索质量最佳，支持时间范围、主题与域名过滤。',
  brave: '独立索引、免费额度友好，支持时间过滤与语言设置。',
  exa: '语义/神经检索，适合技术文档、论文与开源项目。',
  serper: 'Google SERP 质量，支持时间过滤与中文结果。',
  bocha: '中文互联网高质量检索，国内直连稳定（通常无需代理）。',
  searxng: '自建聚合搜索，需要填写服务地址并按需配置鉴权 Header。',
  duckduckgo: '免密钥内置引擎，零配置默认兜底。',
  bing_html: '免密钥内置兜底引擎，国内无代理环境下更稳定。',
}

export function providerLabel(id: WebSearchProviderId): string {
  return WEB_SEARCH_PROVIDER_LABELS[id] ?? id
}

/** 在上移/下移降级顺序中的某个引擎；越界时返回原顺序副本。 */
export function moveFallbackProvider(
  order: readonly WebSearchProviderId[],
  provider: WebSearchProviderId,
  direction: 'up' | 'down',
): WebSearchProviderId[] {
  const index = order.indexOf(provider)
  const target = direction === 'up' ? index - 1 : index + 1
  if (index < 0 || target < 0 || target >= order.length) return [...order]
  const next = [...order]
  const current = next[index]
  const swap = next[target]
  if (!current || !swap) return [...order]
  next[index] = swap
  next[target] = current
  return next
}

/** 引擎凭据配置状态（只暴露脱敏信息，绝不包含明文密钥）。 */
export function describeProviderStatus(provider: WebSearchProviderView): string {
  if (!provider.enabled) return '已停用（不参与降级链）'
  if (provider.id === 'searxng') {
    if (!provider.baseUrl) return '未配置服务地址'
    const header = provider.hasHeaderValue
      ? provider.headerValueSuffix ? `含鉴权 Header（尾号 ${provider.headerValueSuffix}）` : '含鉴权 Header'
      : '未配置鉴权 Header'
    return `已配置地址：${provider.baseUrl} · ${header}`
  }
  if (provider.id === 'duckduckgo' || provider.id === 'bing_html') {
    return '免密钥内置引擎'
  }
  if (!provider.hasApiKey) return '未配置 API Key'
  return provider.apiKeySuffix ? `已配置 API Key（尾号 ${provider.apiKeySuffix}）` : '已配置 API Key'
}

/** 单条引擎尝试记录 → 诊断文案 */
export function formatTriedProvider(entry: WebSearchTriedProvider): string {
  const label = providerLabel(entry.provider)
  const status = entry.status === 'ok'
    ? '成功'
    : `${WEB_SEARCH_ERROR_CODE_LABELS[entry.status] ?? entry.status}（${entry.status}）`
  const detail = entry.detail ? `：${entry.detail}` : ''
  return `${label} ${status}${detail} · ${entry.durationMs}ms`
}

/** 判断引擎是否需要配置 API Key。 */
export function isApiKeyProvider(id: WebSearchProviderId): boolean {
  return (WEB_SEARCH_API_KEY_PROVIDER_IDS as readonly string[]).includes(id)
}

/** 引擎行代理策略按钮的精简状态标签。 */
export function formatProxyModeBadge(provider: Pick<WebSearchProviderView, 'proxyMode' | 'proxyUrl'>): string {
  switch (provider.proxyMode) {
    case 'direct':
      return '直连'
    case 'custom':
      return provider.proxyUrl?.trim() ? '自定义代理' : '自定义（未填）'
    case 'inherit':
    default:
      return '继承全局'
  }
}

/** 测试搜索结果概述：耗时 / 命中条数 / 是否触发降级。 */
export function summarizeTestResult(result: WebSearchTestResult): string {
  if (result.ok) {
    const provider = result.provider ? providerLabel(result.provider) : '未知引擎'
    const fallback = result.fallbackUsed ? '，已触发降级' : ''
    return `搜索成功：${provider} 命中 ${result.resultCount} 条，耗时 ${result.durationMs}ms${fallback}`
  }
  const tried = result.fallbackUsed ? `，已尝试 ${result.triedProviders.length} 个引擎` : ''
  return `搜索失败：${result.error ?? '未知错误'}（耗时 ${result.durationMs}ms${tried}）`
}
