/**
 * 联网搜索（WebSearch）公共类型与 IPC 契约。
 *
 * 这里只放主进程 / daemon / renderer 共享的数据形状与通道常量：
 * - 引擎清单、错误码与请求/结果结构（与《搜索能力优化方案》§3.1 对齐）；
 * - 设置视图（永不包含明文密钥，只暴露 hasApiKey 与脱敏后缀）；
 * - 连通性诊断结果。
 *
 * 运行期实现位于 packages/daemon/src/lib/web-search/。
 */

/** 内置搜索引擎 ID */
export const WEB_SEARCH_PROVIDER_IDS = [
  'tavily',
  'brave',
  'exa',
  'serper',
  'bocha',
  'searxng',
  'duckduckgo',
  'bing_html',
] as const

export type WebSearchProviderId = (typeof WEB_SEARCH_PROVIDER_IDS)[number]

/** 主引擎选择：auto 表示完全按降级顺序执行 */
export type WebSearchPrimaryProvider = WebSearchProviderId | 'auto'

/** 引擎展示名 */
export const WEB_SEARCH_PROVIDER_LABELS: Record<WebSearchProviderId, string> = {
  tavily: 'Tavily',
  brave: 'Brave Search',
  exa: 'Exa',
  serper: 'Serper',
  bocha: '博查',
  searxng: 'SearXNG',
  duckduckgo: 'DuckDuckGo',
  bing_html: 'Bing',
}

/** 需要 API Key 的引擎 */
export const WEB_SEARCH_API_KEY_PROVIDER_IDS: readonly WebSearchProviderId[] = [
  'tavily',
  'brave',
  'exa',
  'serper',
  'bocha',
]

export type WebSearchErrorCode =
  | 'invalid_query'
  | 'missing_credentials'
  | 'auth_failed'
  | 'rate_limited'
  | 'captcha_challenge'
  | 'network_error'
  | 'timeout'
  | 'parse_empty'
  | 'provider_error'

/** 错误码的中文短标签（给模型与设置页诊断用） */
export const WEB_SEARCH_ERROR_CODE_LABELS: Record<WebSearchErrorCode, string> = {
  invalid_query: '查询非法',
  missing_credentials: '未配置凭据',
  auth_failed: '鉴权失败',
  rate_limited: '限流',
  captcha_challenge: '反爬验证',
  network_error: '网络错误',
  timeout: '超时',
  parse_empty: '未解析到结果',
  provider_error: '服务异常',
}

export type WebSearchTimeRange = 'day' | 'week' | 'month' | 'year'

export type WebSearchTopic = 'general' | 'news' | 'docs'

export interface WebSearchRequest {
  query: string
  /** 返回条数，默认 10，最多 50 */
  count?: number
  timeRange?: WebSearchTimeRange
  topic?: WebSearchTopic
  includeDomains?: string[]
  excludeDomains?: string[]
  language?: string
  /** 指定单个引擎（不再走降级链）；不传按设置里的降级顺序 */
  provider?: WebSearchProviderId
  signal?: AbortSignal
}

export interface WebSearchItem {
  title: string
  url: string
  snippet?: string
  publishedAt?: string
  source?: string
  score?: number
}

/** 单个引擎在一次检索中的尝试记录 */
export interface WebSearchTriedProvider {
  provider: WebSearchProviderId
  status: WebSearchErrorCode | 'ok'
  detail?: string
  durationMs: number
}

export interface WebSearchOutcomeSuccess {
  ok: true
  query: string
  provider: WebSearchProviderId
  /** 是否经历过降级（主引擎失败后由后续引擎完成） */
  fallbackUsed?: boolean
  triedProviders: WebSearchTriedProvider[]
  resultCount: number
  results: WebSearchItem[]
  /** 是否命中进程内查询缓存 */
  cached?: boolean
  note?: string
}

export interface WebSearchOutcomeFailure {
  ok: false
  query: string
  errorCode: WebSearchErrorCode
  error: string
  triedProviders: WebSearchTriedProvider[]
  hint?: string
}

export type WebSearchOutcome = WebSearchOutcomeSuccess | WebSearchOutcomeFailure

/** 引擎代理策略：inherit 继承全局代理 / direct 直连 / custom 独立代理 */
export type WebSearchProxyMode = 'inherit' | 'direct' | 'custom'

/** 返回给渲染进程的单个引擎配置视图（不含明文密钥） */
export interface WebSearchProviderView {
  id: WebSearchProviderId
  /** 是否参与降级链 */
  enabled: boolean
  /** 是否已保存 API Key */
  hasApiKey: boolean
  /** API Key 脱敏后缀（仅末 4 位） */
  apiKeySuffix?: string
  /** SearXNG 等自建服务的基础地址 */
  baseUrl?: string
  /** 可选鉴权 Header 名 */
  headerName?: string
  /** 是否已保存 Header 值 */
  hasHeaderValue: boolean
  /** Header 值脱敏后缀 */
  headerValueSuffix?: string
  proxyMode: WebSearchProxyMode
  proxyUrl?: string
}

export interface WebSearchSettingsView {
  primaryProvider: WebSearchPrimaryProvider
  fallbackOrder: WebSearchProviderId[]
  providers: Record<WebSearchProviderId, WebSearchProviderView>
}

/** 更新单个引擎配置；apiKey/headerValue 不传表示保持不变，传空串表示清除 */
export interface WebSearchProviderPatch {
  enabled?: boolean
  apiKey?: string
  baseUrl?: string
  headerName?: string
  headerValue?: string
  proxyMode?: WebSearchProxyMode
  proxyUrl?: string
}

export interface WebSearchSettingsUpdate {
  primaryProvider?: WebSearchPrimaryProvider
  fallbackOrder?: WebSearchProviderId[]
  providers?: Partial<Record<WebSearchProviderId, WebSearchProviderPatch>>
}

/** 设置页「测试搜索」诊断结果 */
export interface WebSearchTestResult {
  ok: boolean
  query: string
  provider?: WebSearchProviderId
  durationMs: number
  resultCount: number
  fallbackUsed: boolean
  cached?: boolean
  triedProviders: WebSearchTriedProvider[]
  errorCode?: WebSearchErrorCode
  error?: string
  sampleResults: WebSearchItem[]
}

/** 联网搜索设置 IPC 通道 */
export const WEB_SEARCH_IPC_CHANNELS = {
  /** 获取联网搜索设置（不含明文密钥） */
  GET_SETTINGS: 'web-search:get-settings',
  /** 更新联网搜索设置 */
  UPDATE_SETTINGS: 'web-search:update-settings',
  /** 一键测试搜索连通性 */
  TEST_SEARCH: 'web-search:test-search',
} as const
