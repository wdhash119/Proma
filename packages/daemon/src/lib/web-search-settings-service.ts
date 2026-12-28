/**
 * 联网搜索设置服务（~/.proma/web-search-settings.json）。
 *
 * 安全约定：
 * - 写入统一走 safe-file 原子写；
 * - API Key 与 SearXNG 鉴权 Header 值通过 host-secret-codec 加密落盘；
 * - 对外暴露给渲染进程的视图只包含 hasApiKey / 脱敏后缀，绝不含明文；
 * - 供 daemon 运行时使用的 `getWebSearchRuntimeConfig()` 才解密凭据。
 */

import { existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  WEB_SEARCH_PROVIDER_IDS,
  type WebSearchPrimaryProvider,
  type WebSearchProviderId,
  type WebSearchProviderPatch,
  type WebSearchProviderView,
  type WebSearchProxyMode,
  type WebSearchSettingsUpdate,
  type WebSearchSettingsView,
} from '@proma/shared'
import { getWebSearchSettingsPath } from './config-paths'
import { decodeSecretString, encodeSecretString, encodeSecretStringV2 } from './host-secret-codec'
import { readJsonFileSafe, writeJsonFileAtomic } from './safe-file'
import { clearWebSearchRuntimeState, DEFAULT_WEB_SEARCH_FALLBACK_ORDER } from './web-search/router'
import type {
  WebSearchProviderCredentials,
  WebSearchProviderRuntimeConfig,
  WebSearchRuntimeConfig,
} from './web-search/types'

const SETTINGS_VERSION = 1

const PROXY_MODES: readonly WebSearchProxyMode[] = ['inherit', 'direct', 'custom']

/** 落盘的单个引擎配置（密钥字段保存的是密文） */
interface StoredProviderConfig {
  enabled?: boolean
  apiKey?: string
  baseUrl?: string
  headerName?: string
  headerValue?: string
  proxyMode?: WebSearchProxyMode
  proxyUrl?: string
}

interface StoredWebSearchSettings {
  version?: number
  primaryProvider?: string
  fallbackOrder?: string[]
  providers?: Record<string, StoredProviderConfig>
}

function isProviderId(value: unknown): value is WebSearchProviderId {
  return typeof value === 'string' && (WEB_SEARCH_PROVIDER_IDS as readonly string[]).includes(value)
}

function normalizePrimaryProvider(raw: unknown): WebSearchPrimaryProvider {
  if (raw === 'auto') return 'auto'
  return isProviderId(raw) ? raw : 'auto'
}

/** 降级顺序归一：过滤未知值、去重，并补全缺失引擎（保持全部 8 个引擎可调整）。 */
export function normalizeFallbackOrder(raw: unknown): WebSearchProviderId[] {
  const order: WebSearchProviderId[] = []
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (isProviderId(item) && !order.includes(item)) order.push(item)
    }
  }
  for (const id of DEFAULT_WEB_SEARCH_FALLBACK_ORDER) {
    if (!order.includes(id)) order.push(id)
  }
  return order
}

export function normalizeProxyMode(raw: unknown): WebSearchProxyMode {
  return typeof raw === 'string' && (PROXY_MODES as readonly string[]).includes(raw)
    ? raw as WebSearchProxyMode
    : 'inherit'
}

/** 脱敏后缀：只保留末 4 位；过短的密钥不暴露任何字符。 */
export function secretSuffix(secret: string | undefined): string | undefined {
  if (!secret || secret.length < 4) return undefined
  return secret.slice(-4)
}

function encryptSearchSecret(plain: string): string {
  try {
    return encodeSecretString(plain)
  } catch {
    // 宿主 legacy 密钥存储不可用时强制走 proma-enc:v2（0600 主密钥文件），避免明文落盘。
    try {
      return encodeSecretStringV2(plain)
    } catch {
      throw new Error('无法加密保存搜索凭据：宿主密钥存储不可用')
    }
  }
}

function decryptSearchSecret(encoded: string | undefined): string | undefined {
  if (!encoded) return undefined
  try {
    const plain = decodeSecretString(encoded)
    return plain.length > 0 ? plain : undefined
  } catch {
    return undefined
  }
}

function readStoredSettings(): StoredWebSearchSettings {
  const path = getWebSearchSettingsPath()
  if (!existsSync(path)) return {}
  try {
    const parsed = readJsonFileSafe<StoredWebSearchSettings>(path)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch (error) {
    console.error('[联网搜索设置] 读取配置失败，使用默认配置:', error)
    return {}
  }
}

function writeStoredSettings(settings: StoredWebSearchSettings): void {
  const path = getWebSearchSettingsPath()
  mkdirSync(dirname(path), { recursive: true })
  writeJsonFileAtomic(path, settings)
}

function buildProviderView(id: WebSearchProviderId, stored: StoredProviderConfig | undefined): WebSearchProviderView {
  const apiKey = decryptSearchSecret(stored?.apiKey)
  const headerValue = decryptSearchSecret(stored?.headerValue)
  const apiKeySuffix = secretSuffix(apiKey)
  const headerValueSuffix = secretSuffix(headerValue)

  return {
    id,
    enabled: stored?.enabled !== false,
    hasApiKey: Boolean(apiKey),
    ...(apiKeySuffix ? { apiKeySuffix } : {}),
    ...(stored?.baseUrl?.trim() ? { baseUrl: stored.baseUrl.trim() } : {}),
    ...(stored?.headerName?.trim() ? { headerName: stored.headerName.trim() } : {}),
    hasHeaderValue: Boolean(headerValue),
    ...(headerValueSuffix ? { headerValueSuffix } : {}),
    proxyMode: normalizeProxyMode(stored?.proxyMode),
    ...(stored?.proxyUrl?.trim() ? { proxyUrl: stored.proxyUrl.trim() } : {}),
  }
}

/** 读取联网搜索设置视图（不含明文密钥）。 */
export function getWebSearchSettings(): WebSearchSettingsView {
  const stored = readStoredSettings()
  const providers = {} as Record<WebSearchProviderId, WebSearchProviderView>
  for (const id of WEB_SEARCH_PROVIDER_IDS) {
    providers[id] = buildProviderView(id, stored.providers?.[id])
  }
  return {
    primaryProvider: normalizePrimaryProvider(stored.primaryProvider),
    fallbackOrder: normalizeFallbackOrder(stored.fallbackOrder),
    providers,
  }
}

function applyProviderPatch(
  current: StoredProviderConfig | undefined,
  patch: WebSearchProviderPatch,
): StoredProviderConfig {
  const next: StoredProviderConfig = { ...(current ?? {}) }

  if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled

  if (typeof patch.apiKey === 'string') {
    const trimmed = patch.apiKey.trim()
    if (trimmed) next.apiKey = encryptSearchSecret(trimmed)
    else delete next.apiKey
  }

  if (typeof patch.baseUrl === 'string') {
    const trimmed = patch.baseUrl.trim()
    if (trimmed) next.baseUrl = trimmed
    else delete next.baseUrl
  }

  if (typeof patch.headerName === 'string') {
    const trimmed = patch.headerName.trim()
    if (trimmed) next.headerName = trimmed
    else delete next.headerName
  }

  if (typeof patch.headerValue === 'string') {
    const trimmed = patch.headerValue.trim()
    if (trimmed) next.headerValue = encryptSearchSecret(trimmed)
    else delete next.headerValue
  }

  if (patch.proxyMode !== undefined) next.proxyMode = normalizeProxyMode(patch.proxyMode)

  if (typeof patch.proxyUrl === 'string') {
    const trimmed = patch.proxyUrl.trim()
    if (trimmed) next.proxyUrl = trimmed
    else delete next.proxyUrl
  }

  return next
}

/** 更新联网搜索设置并返回最新视图；密钥只写不回显。 */
export function updateWebSearchSettings(update: WebSearchSettingsUpdate): WebSearchSettingsView {
  const stored = readStoredSettings()
  const next: StoredWebSearchSettings = {
    version: SETTINGS_VERSION,
    primaryProvider: update.primaryProvider !== undefined
      ? normalizePrimaryProvider(update.primaryProvider)
      : normalizePrimaryProvider(stored.primaryProvider),
    fallbackOrder: update.fallbackOrder !== undefined
      ? normalizeFallbackOrder(update.fallbackOrder)
      : normalizeFallbackOrder(stored.fallbackOrder),
    providers: { ...(stored.providers ?? {}) },
  }

  if (update.providers) {
    for (const [key, patch] of Object.entries(update.providers)) {
      if (!isProviderId(key) || !patch) continue
      next.providers = next.providers ?? {}
      next.providers[key] = applyProviderPatch(next.providers[key], patch)
    }
  }

  writeStoredSettings(next)
  clearWebSearchRuntimeState()
  return getWebSearchSettings()
}

function resolveCredentials(stored: StoredProviderConfig | undefined): WebSearchProviderCredentials {
  const apiKey = decryptSearchSecret(stored?.apiKey)
  const headerValue = decryptSearchSecret(stored?.headerValue)
  return {
    ...(apiKey ? { apiKey } : {}),
    ...(stored?.baseUrl?.trim() ? { baseUrl: stored.baseUrl.trim() } : {}),
    ...(stored?.headerName?.trim() ? { headerName: stored.headerName.trim() } : {}),
    ...(headerValue ? { headerValue } : {}),
  }
}

/**
 * 供 daemon 运行时使用的配置（含解密后的凭据）。
 *
 * 读取失败或未配置时回落到默认链：duckduckgo → bing_html，保证零配置可用。
 */
export function getWebSearchRuntimeConfig(): WebSearchRuntimeConfig {
  const stored = readStoredSettings()
  const providers = {} as Record<WebSearchProviderId, WebSearchProviderRuntimeConfig>
  for (const id of WEB_SEARCH_PROVIDER_IDS) {
    const storedProvider = stored.providers?.[id]
    providers[id] = {
      enabled: storedProvider?.enabled !== false,
      credentials: resolveCredentials(storedProvider),
      proxyMode: normalizeProxyMode(storedProvider?.proxyMode),
      ...(storedProvider?.proxyUrl?.trim() ? { proxyUrl: storedProvider.proxyUrl.trim() } : {}),
    }
  }
  const runtime: WebSearchRuntimeConfig = {
    primaryProvider: normalizePrimaryProvider(stored.primaryProvider),
    fallbackOrder: normalizeFallbackOrder(stored.fallbackOrder),
    providers,
  }
  return runtime
}
