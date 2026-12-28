/**
 * 联网搜索路由器：降级链 + 短熔断 + 查询缓存 + 逐引擎代理策略。
 *
 * 关键行为：
 * - 降级链：主引擎（非 auto 时）→ fallbackOrder → 内置零密钥引擎（duckduckgo / bing_html）；
 *   只保留「已配置凭据且启用」的引擎，显式指定 provider 时只尝试该引擎；
 * - 任一引擎返回 rate_limited / captcha_challenge / timeout / network_error 等失败时自动切下一个；
 * - 连续失败 2 次的引擎熔断 120s（进程内），避免并行查询反复撞限流；
 * - 成功结果进入 5 分钟 TTL、最多 100 条的 LRU 缓存（键 = 规范化 query + 过滤条件 + provider）；
 * - 每个引擎按自己的代理策略（inherit / direct / custom）创建 managed fetch 并在 finally 中 close。
 */

import {
  WEB_SEARCH_ERROR_CODE_LABELS,
  WEB_SEARCH_PROVIDER_IDS,
  WEB_SEARCH_PROVIDER_LABELS,
  type WebSearchErrorCode,
  type WebSearchOutcome,
  type WebSearchOutcomeFailure,
  type WebSearchOutcomeSuccess,
  type WebSearchProviderId,
  type WebSearchTriedProvider,
} from '@proma/shared'
import { onAbort as attachAbort } from '../abort-utils'
import { createManagedProxyFetch, type ManagedProxyFetch } from '../proxy-fetch'
import { WEB_SEARCH_PROVIDER_ADAPTERS } from './providers'
import { SEARCH_FALLBACK_HINT, classifyThrownError, finalizeItems } from './providers/common'
import {
  WEB_SEARCH_PROVIDER_TIMEOUT_MS,
  type NormalizedWebSearchRequest,
  type WebSearchProviderOutcome,
  type WebSearchProviderRuntimeConfig,
  type WebSearchRuntimeConfig,
} from './types'

/** 查询缓存 TTL：5 分钟 */
export const WEB_SEARCH_CACHE_TTL_MS = 5 * 60 * 1000
/** 查询缓存最大条数 */
export const WEB_SEARCH_CACHE_MAX_ENTRIES = 100
/** 连续失败达到该次数后短熔断 */
export const WEB_SEARCH_CIRCUIT_FAILURE_THRESHOLD = 2
/** 短熔断时长：120s */
export const WEB_SEARCH_CIRCUIT_OPEN_MS = 120_000

/** 注入点：按代理地址创建 fetch 通道（默认 createManagedProxyFetch；测试可注入 spy） */
export type WebSearchFetchFactory = (proxyUrl: string | undefined) => ManagedProxyFetch

export interface WebSearchRunOptions {
  runtimeConfig: WebSearchRuntimeConfig
  /** 全局生效代理地址（inherit 策略使用）；未启用代理时为 undefined */
  globalProxyUrl?: string
  fetchFactory?: WebSearchFetchFactory
  /** 兼容旧版注入：仅 DuckDuckGo 使用的 HTML 抓取实现（此时不读缓存、不查全局代理） */
  legacyDuckDuckGoFetcher?: (url: string, signal?: AbortSignal) => Promise<string>
  /** 跳过查询缓存（连通性诊断用） */
  bypassCache?: boolean
  /** 仅供测试：替换时钟（缓存 TTL 与熔断计时） */
  now?: () => number
}

interface CacheEntry {
  expiresAt: number
  outcome: WebSearchOutcomeSuccess
}

interface CircuitState {
  consecutiveFailures: number
  openUntil: number
  lastErrorCode: WebSearchErrorCode
}

const queryCache = new Map<string, CacheEntry>()
const circuitStates = new Map<WebSearchProviderId, CircuitState>()

/** 清空进程内查询缓存与短熔断状态（设置变更或测试隔离时调用）。 */
export function clearWebSearchRuntimeState(): void {
  queryCache.clear()
  circuitStates.clear()
}

/** 仅供测试：清空进程内缓存与熔断状态。 */
export function resetWebSearchRuntimeStateForTests(): void {
  clearWebSearchRuntimeState()
}

/** 仅供测试：读取当前缓存条目数。 */
export function getWebSearchCacheSizeForTests(): number {
  return queryCache.size
}

/** 解析单个引擎生效的代理地址。 */
export function resolveProviderProxyUrl(
  mode: WebSearchProviderRuntimeConfig['proxyMode'],
  customProxyUrl: string | undefined,
  globalProxyUrl: string | undefined,
): string | undefined {
  if (mode === 'direct') return undefined
  if (mode === 'custom') return customProxyUrl?.trim() || undefined
  return globalProxyUrl?.trim() || undefined
}

/** 引擎是否可用（启用且凭据齐全）。 */
export function isProviderUsable(
  providerId: WebSearchProviderId,
  config: WebSearchProviderRuntimeConfig | undefined,
): boolean {
  if (!config?.enabled) return false
  const adapter = WEB_SEARCH_PROVIDER_ADAPTERS[providerId]
  if (adapter.requiresApiKey && !config.credentials.apiKey) return false
  if (adapter.requiresBaseUrl && !config.credentials.baseUrl) return false
  return true
}

/** 构建本次检索的降级链（已去重并过滤不可用引擎）。 */
export function buildProviderChain(
  request: NormalizedWebSearchRequest,
  config: WebSearchRuntimeConfig,
): WebSearchProviderId[] {
  if (request.provider) {
    return isProviderUsable(request.provider, config.providers[request.provider]) ? [request.provider] : []
  }

  const ordered: WebSearchProviderId[] = []
  const push = (id: WebSearchProviderId): void => {
    if (!ordered.includes(id)) ordered.push(id)
  }
  if (config.primaryProvider !== 'auto') push(config.primaryProvider)
  for (const id of config.fallbackOrder) push(id)
  // 零密钥内置引擎永远是最后兜底（除非用户显式停用）。
  push('duckduckgo')
  push('bing_html')

  return ordered.filter((id) => isProviderUsable(id, config.providers[id]))
}

/** 规范化查询缓存键：query + 过滤条件 + 指定引擎。 */
export function buildWebSearchCacheKey(request: NormalizedWebSearchRequest): string {
  const normalizedQuery = request.query.trim().replace(/\s+/g, ' ').toLowerCase()
  return JSON.stringify({
    q: normalizedQuery,
    n: request.count,
    t: request.timeRange ?? '',
    topic: request.topic ?? '',
    in: [...request.includeDomains].sort(),
    ex: [...request.excludeDomains].sort(),
    l: request.language ?? '',
    p: request.provider ?? 'auto',
  })
}

function readCache(key: string, at: number): WebSearchOutcomeSuccess | undefined {
  const entry = queryCache.get(key)
  if (!entry) return undefined
  if (entry.expiresAt <= at) {
    queryCache.delete(key)
    return undefined
  }
  // LRU：命中后刷新到队尾
  queryCache.delete(key)
  queryCache.set(key, entry)
  return entry.outcome
}

function writeCache(key: string, outcome: WebSearchOutcomeSuccess, at: number): void {
  if (queryCache.has(key)) queryCache.delete(key)
  queryCache.set(key, { expiresAt: at + WEB_SEARCH_CACHE_TTL_MS, outcome })
  while (queryCache.size > WEB_SEARCH_CACHE_MAX_ENTRIES) {
    const oldest = queryCache.keys().next().value
    if (oldest === undefined) break
    queryCache.delete(oldest)
  }
}

function recordProviderFailure(providerId: WebSearchProviderId, errorCode: WebSearchErrorCode, at: number): void {
  const current = circuitStates.get(providerId) ?? {
    consecutiveFailures: 0,
    openUntil: 0,
    lastErrorCode: errorCode,
  }
  current.consecutiveFailures += 1
  current.lastErrorCode = errorCode
  if (current.consecutiveFailures >= WEB_SEARCH_CIRCUIT_FAILURE_THRESHOLD) {
    current.openUntil = at + WEB_SEARCH_CIRCUIT_OPEN_MS
    // 熔断冷却结束后重新计数，避免冷却后的第一次失败立即再次熔断。
    current.consecutiveFailures = 0
  }
  circuitStates.set(providerId, current)
}

function clearProviderCircuit(providerId: WebSearchProviderId): void {
  circuitStates.delete(providerId)
}

/** 某个引擎当前是否处于短熔断中（供测试与诊断）。 */
export function isProviderCircuitOpen(providerId: WebSearchProviderId, at = Date.now()): boolean {
  return (circuitStates.get(providerId)?.openUntil ?? 0) > at
}

interface ProviderAttempt {
  outcome: WebSearchProviderOutcome
  timedOut: boolean
  aborted: boolean
}

async function runProviderAttempt(
  providerId: WebSearchProviderId,
  request: NormalizedWebSearchRequest,
  providerConfig: WebSearchProviderRuntimeConfig,
  proxyUrl: string | undefined,
  options: WebSearchRunOptions,
): Promise<ProviderAttempt> {
  const adapter = WEB_SEARCH_PROVIDER_ADAPTERS[providerId]
  const fetchFactory = options.fetchFactory ?? createManagedProxyFetch

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), WEB_SEARCH_PROVIDER_TIMEOUT_MS)
  const onOuterAbort = (): void => controller.abort()
  if (request.signal) attachAbort(request.signal, onOuterAbort)

  let managed: ManagedProxyFetch | undefined
  try {
    managed = fetchFactory(proxyUrl)
    const outcome = await adapter.search({
      request,
      credentials: providerConfig.credentials,
      signal: controller.signal,
      fetchImpl: managed.fetch,
      ...(providerId === 'duckduckgo' && options.legacyDuckDuckGoFetcher
        ? { legacyHtmlFetcher: options.legacyDuckDuckGoFetcher }
        : {}),
    })
    const outerAborted = request.signal?.aborted === true
    const timedOut = controller.signal.aborted && !outerAborted && !outcome.ok
    return { outcome, timedOut, aborted: outerAborted }
  } catch (error) {
    const classified = classifyThrownError(error)
    const outerAborted = request.signal?.aborted === true
    return {
      outcome: { ok: false, errorCode: classified.errorCode, detail: classified.detail },
      timedOut: controller.signal.aborted && !outerAborted,
      aborted: outerAborted,
    }
  } finally {
    clearTimeout(timeout)
    request.signal?.removeEventListener('abort', onOuterAbort)
    if (managed) await managed.close().catch(() => undefined)
  }
}

/** 单条 tried 记录的可读描述（模型文本与诊断共用）。 */
export function describeTriedProvider(entry: WebSearchTriedProvider): string {
  const label = WEB_SEARCH_PROVIDER_LABELS[entry.provider]
  const statusLabel = entry.status === 'ok'
    ? '成功'
    : `${WEB_SEARCH_ERROR_CODE_LABELS[entry.status] ?? entry.status}（${entry.status}）`
  const detail = entry.detail ? `：${entry.detail}` : ''
  return `${label} ${statusLabel}${detail} · ${entry.durationMs}ms`
}

/**
 * 执行一次联网检索（路由入口）。
 *
 * 调用方负责 query 非空与长度校验（facade 里统一做，保证错误文案一致）。
 */
export async function runWebSearch(
  request: NormalizedWebSearchRequest,
  options: WebSearchRunOptions,
): Promise<WebSearchOutcome> {
  const clock = options.now ?? Date.now
  const config = options.runtimeConfig
  const cacheable = options.bypassCache !== true && !options.legacyDuckDuckGoFetcher
  const cacheKey = buildWebSearchCacheKey(request)

  if (cacheable) {
    const cached = readCache(cacheKey, clock())
    if (cached) return { ...cached, cached: true }
  }

  const chain = buildProviderChain(request, config)
  if (chain.length === 0) {
    return {
      ok: false,
      query: request.query,
      errorCode: 'missing_credentials',
      error: '检索失败：没有可用的搜索引擎，请在设置中配置至少一个引擎的 API Key 或 SearXNG 地址。',
      triedProviders: [],
      hint: SEARCH_FALLBACK_HINT,
    }
  }

  const tried: WebSearchTriedProvider[] = []
  let lastFailure: { errorCode: WebSearchErrorCode; detail: string } | undefined
  let emptyProvider: WebSearchProviderId | undefined

  for (const providerId of chain) {
    if (request.signal?.aborted) {
      lastFailure = { errorCode: 'timeout', detail: '检索已取消' }
      break
    }

    const circuit = circuitStates.get(providerId)
    if (circuit && circuit.openUntil > clock()) {
      tried.push({
        provider: providerId,
        status: circuit.lastErrorCode,
        detail: '连续失败后的短熔断中，已跳过',
        durationMs: 0,
      })
      lastFailure = { errorCode: circuit.lastErrorCode, detail: '短熔断中，已跳过' }
      continue
    }

    const providerConfig = config.providers[providerId]
    const proxyUrl = resolveProviderProxyUrl(providerConfig.proxyMode, providerConfig.proxyUrl, options.globalProxyUrl)
    const startedAt = clock()
    const attempt = await runProviderAttempt(providerId, request, providerConfig, proxyUrl, options)
    const durationMs = Math.max(0, clock() - startedAt)

    if (attempt.outcome.ok) {
      // 统一补齐来源域名并限制条数（各引擎适配器无需重复处理）。
      const items = finalizeItems(attempt.outcome.items, request.count)
      if (items.length > 0) {
        clearProviderCircuit(providerId)
        tried.push({ provider: providerId, status: 'ok', durationMs })
        const success: WebSearchOutcomeSuccess = {
          ok: true,
          query: request.query,
          provider: providerId,
          ...(tried.length > 1 ? { fallbackUsed: true } : {}),
          triedProviders: tried,
          resultCount: items.length,
          results: items,
        }
        if (cacheable) writeCache(cacheKey, success, clock())
        return success
      }
      // 引擎正常返回但 0 条：不算故障、不触发熔断，记录后继续尝试后续引擎。
      emptyProvider = providerId
      tried.push({ provider: providerId, status: 'parse_empty', detail: '没有解析到结果', durationMs })
      continue
    }

    let errorCode = attempt.outcome.errorCode
    let detail = attempt.outcome.detail
    if (attempt.timedOut) {
      errorCode = 'timeout'
      detail = `请求超时（${WEB_SEARCH_PROVIDER_TIMEOUT_MS}ms）`
    }
    if (attempt.aborted) {
      errorCode = 'timeout'
      detail = '检索已取消'
    }

    if (!attempt.aborted) recordProviderFailure(providerId, errorCode, clock())
    tried.push({ provider: providerId, status: errorCode, detail, durationMs })
    lastFailure = { errorCode, detail }
    if (attempt.aborted) break
  }

  if (emptyProvider) {
    return {
      ok: true,
      query: request.query,
      provider: emptyProvider,
      ...(tried.length > 1 ? { fallbackUsed: true } : {}),
      triedProviders: tried,
      resultCount: 0,
      results: [],
      note: '没有解析到结果。可以换更宽的查询词、去掉过严的运算符，或改用受管浏览器打开来源页。',
    }
  }

  const failure = lastFailure ?? { errorCode: 'provider_error' as WebSearchErrorCode, detail: '所有引擎均未返回结果' }
  const failureOutcome: WebSearchOutcomeFailure = {
    ok: false,
    query: request.query,
    errorCode: failure.errorCode,
    error: `检索失败：${failure.detail}`,
    triedProviders: tried,
    hint: SEARCH_FALLBACK_HINT,
  }
  return failureOutcome
}

/** 供设置页/测试参考的默认降级顺序（与默认设置一致）。 */
export const DEFAULT_WEB_SEARCH_FALLBACK_ORDER: readonly WebSearchProviderId[] = WEB_SEARCH_PROVIDER_IDS
