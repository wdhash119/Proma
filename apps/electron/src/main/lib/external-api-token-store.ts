/**
 * 外部 API 配置与会话级 Scoped Token 存储
 *
 * 持久化路径：~/.proma/external-api.json
 * 安全设计：
 * - 鉴权使用 SHA-256 哈希 + timingSafeEqual 常量时间比较，防止时序侧信道；
 * - 完整 Token 经 Electron safeStorage 加密后保存在本地，供已签发 Key 再次显示与复制
 *   （safeStorage 不可用时明文回退并告警，与其它 bot 配置一致）；
 * - 每个 Token 强绑定单一 sessionId，无法跨会话调用。
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  GLOBAL_EXTERNAL_API_SESSION_ID,
  type CreateSessionApiTokenInput,
  type ExternalApiConcurrencyPolicy,
  type ExternalApiPermissionPolicy,
  type ExternalApiServerConfig,
  type ExternalApiTokenScope,
  type SessionApiTokenRecord,
  type SessionApiTokenSummary,
  type UpdateExternalApiConfigInput,
} from '@proma/shared'
import { getAgentSessionsIndexPath, getConfigDir } from './config-paths'
import { createSecretCipher } from './bot-config-store'
import { readJsonFileSafe, writeJsonFileAtomic } from './safe-file'

export const DEFAULT_EXTERNAL_API_HOST = '127.0.0.1'
export const DEFAULT_EXTERNAL_API_PORT = 18765
/** Token 使用统计写盘节流间隔：高频鉴权不逐请求整文件重写，增量在内存累积后合并写回。 */
const TOKEN_USAGE_PERSIST_INTERVAL_MS = 30_000
const tokenUsageFlushAt = new Map<string, number>()
const pendingTokenUsage = new Map<string, { countDelta: number; lastUsedAt: number }>()

/** 已签发 Token 的静态加密器：本地可逆，用于再次显示与复制 */
const apiTokenCipher = createSecretCipher({
  label: '外部 API Key',
  secretLabel: 'API Key',
  tag: 'safeStorage:v1:',
  plaintextFallback: true,
})

interface ExternalApiStoreFile {
  version: 1
  server: ExternalApiServerConfig
  tokens: SessionApiTokenRecord[]
}

const DEFAULT_SERVER_CONFIG: ExternalApiServerConfig = {
  enabled: true,
  host: DEFAULT_EXTERNAL_API_HOST,
  port: DEFAULT_EXTERNAL_API_PORT,
}

function getStorePath(configDir?: string): string {
  return join(configDir ?? getConfigDir(), 'external-api.json')
}

export function hashApiToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf-8').digest('hex')
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  const bufA = Buffer.from(a, 'hex')
  const bufB = Buffer.from(b, 'hex')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

function normalizePermissionPolicy(value: unknown): ExternalApiPermissionPolicy {
  if (value === 'plan' || value === 'inherit' || value === 'bypassPermissions') return value
  // 默认跟随会话权限，不再默认自动放行工具；显式 bypassPermissions 仍尊重调用方配置。
  return 'inherit'
}

function normalizeConcurrencyPolicy(value: unknown): ExternalApiConcurrencyPolicy {
  if (value === 'reject' || value === 'queue') return value
  return 'queue'
}

function normalizeTokenScope(scope: unknown, sessionId?: string): ExternalApiTokenScope {
  if (scope === 'global' || sessionId === GLOBAL_EXTERNAL_API_SESSION_ID) return 'global'
  return 'session'
}

function normalizePort(value: unknown): number {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1024 && value <= 65535) {
    return value
  }
  return DEFAULT_EXTERNAL_API_PORT
}

const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])

/** 外部 API 仅允许监听本机回环地址；其它值（0.0.0.0/::/局域网 IP）一律回落默认回环。 */
export function normalizeExternalApiHost(value: unknown): string {
  if (typeof value === 'string') {
    const host = value.trim().toLowerCase().replace(/^\[|\]$/g, '')
    if (ALLOWED_LOOPBACK_HOSTS.has(host)) return host
  }
  return DEFAULT_EXTERNAL_API_HOST
}

function normalizeHost(value: unknown): string {
  return normalizeExternalApiHost(value)
}

function toSummary(record: SessionApiTokenRecord): SessionApiTokenSummary {
  const { tokenHash: _ignored, tokenCipher, ...summary } = record
  let token: string | undefined
  if (tokenCipher) {
    try {
      token = apiTokenCipher.decrypt(tokenCipher)
    } catch (error) {
      console.warn('[ExternalAPI] 解密已签发 API Key 失败，将不支持回显:', error)
    }
  }
  return token ? { ...summary, token } : summary
}

function readStore(configDir?: string, options: { forWrite?: boolean } = {}): ExternalApiStoreFile {
  const filePath = getStorePath(configDir)
  if (!existsSync(filePath) && !existsSync(`${filePath}.bak`)) {
    return {
      version: 1,
      server: { ...DEFAULT_SERVER_CONFIG },
      tokens: [],
    }
  }

  // readJsonFileSafe 会依次尝试主文件、已清理临时文件与 .bak；全部不可读时返回 null。
  const parsed = readJsonFileSafe<Partial<ExternalApiStoreFile>>(filePath)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    if (options.forWrite) {
      throw new Error('外部 API 存储文件损坏，已拒绝写入以保护现有 Token 与配置')
    }
    console.warn('[ExternalAPI] 读取 external-api.json 失败，只读降级为空配置（保留原文件不覆盖）')
    return {
      version: 1,
      server: { ...DEFAULT_SERVER_CONFIG, enabled: false },
      tokens: [],
    }
  }

  const server = parsed.server
  const tokens = Array.isArray(parsed.tokens) ? parsed.tokens : []
  return {
    version: 1,
    server: {
      enabled: typeof server?.enabled === 'boolean' ? server.enabled : DEFAULT_SERVER_CONFIG.enabled,
      host: normalizeHost(server?.host),
      port: normalizePort(server?.port),
    },
    tokens: tokens.filter((item): item is SessionApiTokenRecord => (
      Boolean(item)
      && typeof item.id === 'string'
      && typeof item.sessionId === 'string'
      && typeof item.tokenHash === 'string'
      && typeof item.tokenPrefix === 'string'
    )).map((item) => {
      const scope = normalizeTokenScope(item.scope, item.sessionId)
      return {
        id: item.id,
        scope,
        sessionId: scope === 'global' ? GLOBAL_EXTERNAL_API_SESSION_ID : item.sessionId,
        name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : '外部调用 Key',
        tokenHash: item.tokenHash,
        tokenPrefix: item.tokenPrefix,
        ...(typeof item.tokenCipher === 'string' && item.tokenCipher ? { tokenCipher: item.tokenCipher } : {}),
        permissionPolicy: normalizePermissionPolicy(item.permissionPolicy),
        concurrencyPolicy: normalizeConcurrencyPolicy(item.concurrencyPolicy),
        createdAt: typeof item.createdAt === 'number' ? item.createdAt : Date.now(),
        ...(typeof item.lastUsedAt === 'number' ? { lastUsedAt: item.lastUsedAt } : {}),
        requestCount: typeof item.requestCount === 'number' && Number.isFinite(item.requestCount) ? item.requestCount : 0,
      }
    }),
  }
}

function writeStore(store: ExternalApiStoreFile, configDir?: string): void {
  const filePath = getStorePath(configDir)
  mkdirSync(dirname(filePath), { recursive: true })
  writeJsonFileAtomic(filePath, store)
  // 尽量收紧权限：主文件与 .bak 仅当前用户可读写（Windows 上 chmod 可能无效果）。
  for (const candidate of [filePath, `${filePath}.bak`]) {
    if (!existsSync(candidate)) continue
    try { chmodSync(candidate, 0o600) } catch { /* ignore */ }
  }
}

export function getExternalApiConfig(configDir?: string): ExternalApiServerConfig {
  return readStore(configDir).server
}

export function updateExternalApiConfig(
  updates: UpdateExternalApiConfigInput,
  configDir?: string,
): ExternalApiServerConfig {
  const store = readStore(configDir, { forWrite: true })
  const nextServer: ExternalApiServerConfig = {
    enabled: typeof updates.enabled === 'boolean' ? updates.enabled : store.server.enabled,
    host: updates.host !== undefined ? normalizeHost(updates.host) : store.server.host,
    port: updates.port !== undefined ? normalizePort(updates.port) : store.server.port,
  }
  store.server = nextServer
  writeStore(store, configDir)
  return nextServer
}

export function hasAnyExternalApiTokens(configDir?: string): boolean {
  return readStore(configDir).tokens.length > 0
}

export function listSessionApiTokens(sessionId: string, configDir?: string): SessionApiTokenSummary[] {
  return readStore(configDir).tokens
    .filter((item) => item.sessionId === sessionId)
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(toSummary)
}

/** 列出全部已签发 Token（含会话级与全局编排），按创建时间倒序 */
export function listAllSessionApiTokens(configDir?: string): SessionApiTokenSummary[] {
  return readStore(configDir).tokens
    .slice()
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(toSummary)
}

export function createSessionApiToken(
  input: CreateSessionApiTokenInput,
  configDir?: string,
): { token: string; record: SessionApiTokenSummary } {
  const scope = normalizeTokenScope(input.scope, input.sessionId)
  const sessionId = scope === 'global'
    ? GLOBAL_EXTERNAL_API_SESSION_ID
    : (input.sessionId ?? '').trim()
  if (!sessionId) throw new Error('sessionId 不能为空')

  const store = readStore(configDir, { forWrite: true })
  const prefix = scope === 'global' ? 'pm_glob_' : 'pm_sess_'
  const rawToken = `${prefix}${randomBytes(24).toString('base64url')}`
  const record: SessionApiTokenRecord = {
    id: randomUUID(),
    scope,
    sessionId,
    name: input.name?.trim() || (scope === 'global' ? '全局编排 Key' : '外部 Agent 调用'),
    tokenHash: hashApiToken(rawToken),
    tokenPrefix: `${rawToken.slice(0, 14)}...`,
    tokenCipher: apiTokenCipher.encrypt(rawToken),
    permissionPolicy: normalizePermissionPolicy(input.permissionPolicy),
    concurrencyPolicy: normalizeConcurrencyPolicy(input.concurrencyPolicy),
    createdAt: Date.now(),
    requestCount: 0,
  }

  store.tokens.push(record)
  writeStore(store, configDir)
  return { token: rawToken, record: toSummary(record) }
}

export function revokeSessionApiToken(tokenId: string, configDir?: string): boolean {
  const store = readStore(configDir, { forWrite: true })
  const before = store.tokens.length
  store.tokens = store.tokens.filter((item) => item.id !== tokenId)
  if (store.tokens.length === before) return false
  writeStore(store, configDir)
  return true
}

export function removeTokensForDeletedSession(sessionId: string, configDir?: string): number {
  const store = readStore(configDir, { forWrite: true })
  const before = store.tokens.length
  store.tokens = store.tokens.filter((item) => item.sessionId !== sessionId)
  const removed = before - store.tokens.length
  if (removed > 0) writeStore(store, configDir)
  return removed
}

interface OrphanTokenSweepResult {
  removed: number
  aborted: boolean
}

/**
 * 启动时清扫已删除会话遗留的单会话 Token（全局 Key 与有效会话 Key 保留）。
 * 会话索引损坏或 Token 存储损坏时保守中止，不误删任何 Key。
 */
export function sweepOrphanSessionApiTokens(configDir?: string): OrphanTokenSweepResult {
  const sessionsIndexPath = configDir
    ? join(configDir, 'agent-sessions.json')
    : getAgentSessionsIndexPath()
  const existingSessionIds = new Set<string>()
  if (existsSync(sessionsIndexPath) || existsSync(`${sessionsIndexPath}.bak`)) {
    const indexData = readJsonFileSafe<{ sessions?: unknown }>(sessionsIndexPath)
    if (!indexData || !Array.isArray(indexData.sessions)) {
      console.warn(`[ExternalAPI] 会话索引无法解析，跳过孤儿 Token 清扫: ${sessionsIndexPath}`)
      return { removed: 0, aborted: true }
    }
    for (const item of indexData.sessions) {
      if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') {
        existingSessionIds.add((item as { id: string }).id)
      }
    }
  }

  let store: ExternalApiStoreFile
  try {
    store = readStore(configDir, { forWrite: true })
  } catch (error) {
    console.warn('[ExternalAPI] Token 存储损坏，跳过孤儿 Token 清扫:', error)
    return { removed: 0, aborted: true }
  }
  const kept = store.tokens.filter((token) => token.scope !== 'session' || existingSessionIds.has(token.sessionId))
  const removed = store.tokens.length - kept.length
  if (removed === 0) return { removed: 0, aborted: false }
  try {
    writeStore({ ...store, tokens: kept }, configDir)
  } catch (error) {
    console.warn('[ExternalAPI] 写入孤儿 Token 清扫结果失败:', error)
    return { removed: 0, aborted: true }
  }
  return { removed, aborted: false }
}

export interface VerifyTokenResult {
  record: SessionApiTokenRecord
  scopeMismatch: boolean
}

/**
 * 校验 Bearer Token；若校验通过且作用域匹配，则记录最近调用时间与次数。
 */
export function verifySessionApiToken(
  rawToken: string,
  expectedSessionId?: string,
  configDir?: string,
): VerifyTokenResult | null {
  const trimmed = rawToken.trim()
  if (!trimmed) return null

  const candidateHash = hashApiToken(trimmed)
  let store: ExternalApiStoreFile
  try {
    store = readStore(configDir, { forWrite: true })
  } catch (error) {
    console.warn('[ExternalAPI] 存储损坏，鉴权失败关闭:', error)
    return null
  }
  const matched = store.tokens.find((item) => constantTimeHexEqual(item.tokenHash, candidateHash))
  if (!matched) return null

  if (expectedSessionId && matched.scope !== 'global' && matched.sessionId !== expectedSessionId) {
    return { record: matched, scopeMismatch: true }
  }

  const now = Date.now()
  const throttleKey = `${configDir ?? getConfigDir()}\u0000${matched.id}`
  const pending = pendingTokenUsage.get(throttleKey)
  matched.lastUsedAt = Math.max(now, pending?.lastUsedAt ?? 0)
  matched.requestCount += (pending?.countDelta ?? 0) + 1
  pendingTokenUsage.delete(throttleKey)

  const lastFlushAt = tokenUsageFlushAt.get(throttleKey) ?? 0
  if (now - lastFlushAt >= TOKEN_USAGE_PERSIST_INTERVAL_MS) {
    try {
      writeStore(store, configDir)
      tokenUsageFlushAt.set(throttleKey, now)
      return { record: matched, scopeMismatch: false }
    } catch (error) {
      console.warn('[ExternalAPI] 更新 Token 使用统计失败:', error)
    }
  }

  // 未到写盘间隔：把本次增量累积到内存，等下一次允许写盘时一次性写回。
  pendingTokenUsage.set(throttleKey, {
    countDelta: (pending?.countDelta ?? 0) + 1,
    lastUsedAt: now,
  })
  return { record: matched, scopeMismatch: false }
}
