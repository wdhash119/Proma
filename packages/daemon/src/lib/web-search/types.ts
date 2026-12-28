/**
 * 联网搜索模块内部类型（daemon 专用）。
 *
 * 公共请求 / 结果 / 设置视图类型来自 @proma/shared；这里只补充：
 * - 归一化后的请求与 provider 运行时配置（含解密后的凭据）；
 * - provider 适配器接口与上下文。
 */

import type {
  WebSearchErrorCode,
  WebSearchItem,
  WebSearchProviderId,
  WebSearchPrimaryProvider,
  WebSearchProxyMode,
  WebSearchTimeRange,
  WebSearchTopic,
} from '@proma/shared'

export type {
  WebSearchErrorCode,
  WebSearchItem,
  WebSearchOutcome,
  WebSearchOutcomeFailure,
  WebSearchOutcomeSuccess,
  WebSearchPrimaryProvider,
  WebSearchProviderId,
  WebSearchProviderPatch,
  WebSearchProviderView,
  WebSearchProxyMode,
  WebSearchRequest,
  WebSearchSettingsUpdate,
  WebSearchSettingsView,
  WebSearchTestResult,
  WebSearchTimeRange,
  WebSearchTriedProvider,
  WebSearchTopic,
} from '@proma/shared'

/** 默认返回条数 */
export const DEFAULT_WEB_SEARCH_COUNT = 10
/** 返回条数上限 */
export const MAX_WEB_SEARCH_COUNT = 50
/** query 长度上限（工具契约：128 → 512） */
export const MAX_WEB_SEARCH_QUERY_CHARS = 512
/** 单次引擎请求超时 */
export const WEB_SEARCH_PROVIDER_TIMEOUT_MS = 15_000
/** 单次响应体读取上限（2 MiB） */
export const WEB_SEARCH_MAX_RESPONSE_BYTES = 2 * 1024 * 1024

/** 归一化后的检索请求（router 与 provider 共用） */
export interface NormalizedWebSearchRequest {
  query: string
  count: number
  timeRange?: WebSearchTimeRange
  topic?: WebSearchTopic
  includeDomains: string[]
  excludeDomains: string[]
  language?: string
  /** 用户显式指定引擎：只尝试该引擎，不走降级链 */
  provider?: WebSearchProviderId
  /** 外部取消信号 */
  signal?: AbortSignal
}

/** 单个引擎的运行时凭据（已解密） */
export interface WebSearchProviderCredentials {
  apiKey?: string
  baseUrl?: string
  headerName?: string
  headerValue?: string
}

/** 单个引擎的运行时配置 */
export interface WebSearchProviderRuntimeConfig {
  enabled: boolean
  credentials: WebSearchProviderCredentials
  proxyMode: WebSearchProxyMode
  proxyUrl?: string
}

/** 一次检索使用的完整运行时配置 */
export interface WebSearchRuntimeConfig {
  primaryProvider: WebSearchPrimaryProvider
  fallbackOrder: WebSearchProviderId[]
  providers: Record<WebSearchProviderId, WebSearchProviderRuntimeConfig>
}

/** provider 适配器收到的上下文 */
export interface WebSearchProviderContext {
  request: NormalizedWebSearchRequest
  credentials: WebSearchProviderCredentials
  /** 超时与外部取消合并后的信号 */
  signal?: AbortSignal
  /** 已按代理策略解析好的 fetch（无代理时就是全局 fetch） */
  fetchImpl: typeof globalThis.fetch
  /** 兼容旧版测试注入：仅 DuckDuckGo 支持（返回 HTML 字符串，没有状态码） */
  legacyHtmlFetcher?: (url: string, signal?: AbortSignal) => Promise<string>
}

export type WebSearchProviderOutcome =
  | { ok: true; items: WebSearchItem[] }
  | { ok: false; errorCode: WebSearchErrorCode; detail: string }

export interface WebSearchProviderAdapter {
  id: WebSearchProviderId
  /** 需要 API Key 才能使用 */
  requiresApiKey?: boolean
  /** 需要 baseUrl（如自建 SearXNG） */
  requiresBaseUrl?: boolean
  search(context: WebSearchProviderContext): Promise<WebSearchProviderOutcome>
}
