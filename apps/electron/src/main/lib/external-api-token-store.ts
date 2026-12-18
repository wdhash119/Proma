/**
 * 外部 API 配置与会话级 Scoped Token 存储
 *
 * 持久化路径：~/.proma/external-api.json
 * 安全设计：
 * - 明文 Token 仅在创建时返回一次，磁盘仅存储 SHA-256 哈希；
 * - 校验时使用 timingSafeEqual 防止时序侧信道；
 * - 每个 Token 强绑定单一 sessionId，无法跨会话调用。
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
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
import { getConfigDir } from './config-paths'

export const DEFAULT_EXTERNAL_API_HOST = '127.0.0.1'
export const DEFAULT_EXTERNAL_API_PORT = 18765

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
  return 'bypassPermissions'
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

function normalizeHost(value: unknown): string {
  if (typeof value === 'string' && value.trim().length > 0) {
    return value.trim()
  }
  return DEFAULT_EXTERNAL_API_HOST
}

function toSummary(record: SessionApiTokenRecord): SessionApiTokenSummary {
  const { tokenHash: _ignored, ...summary } = record
  return summary
}

function readStore(configDir?: string): ExternalApiStoreFile {
  const filePath = getStorePath(configDir)
  if (!existsSync(filePath)) {
    return {
      version: 1,
      server: { ...DEFAULT_SERVER_CONFIG },
      tokens: [],
    }
  }

  try {
    const raw = readFileSync(filePath, 'utf-8')
    const parsed = JSON.parse(raw) as Partial<ExternalApiStoreFile> | null
    const server = parsed?.server
    const tokens = Array.isArray(parsed?.tokens) ? parsed.tokens : []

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
          permissionPolicy: normalizePermissionPolicy(item.permissionPolicy),
          concurrencyPolicy: normalizeConcurrencyPolicy(item.concurrencyPolicy),
          createdAt: typeof item.createdAt === 'number' ? item.createdAt : Date.now(),
          ...(typeof item.lastUsedAt === 'number' ? { lastUsedAt: item.lastUsedAt } : {}),
          requestCount: typeof item.requestCount === 'number' && Number.isFinite(item.requestCount) ? item.requestCount : 0,
        }
      }),
    }
  } catch (error) {
    console.warn('[ExternalAPI] 读取 external-api.json 失败，使用默认配置:', error)
    return {
      version: 1,
      server: { ...DEFAULT_SERVER_CONFIG },
      tokens: [],
    }
  }
}

function writeStore(store: ExternalApiStoreFile, configDir?: string): void {
  const filePath = getStorePath(configDir)
  mkdirSync(dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tempPath, `${JSON.stringify(store, null, 2)}\n`, 'utf-8')
  renameSync(tempPath, filePath)
}

export function getExternalApiConfig(configDir?: string): ExternalApiServerConfig {
  return readStore(configDir).server
}

export function updateExternalApiConfig(
  updates: UpdateExternalApiConfigInput,
  configDir?: string,
): ExternalApiServerConfig {
  const store = readStore(configDir)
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

export function listGlobalApiTokens(configDir?: string): SessionApiTokenSummary[] {
  return listSessionApiTokens(GLOBAL_EXTERNAL_API_SESSION_ID, configDir)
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

  const store = readStore(configDir)
  const prefix = scope === 'global' ? 'pm_glob_' : 'pm_sess_'
  const rawToken = `${prefix}${randomBytes(24).toString('base64url')}`
  const record: SessionApiTokenRecord = {
    id: randomUUID(),
    scope,
    sessionId,
    name: input.name?.trim() || (scope === 'global' ? '全局编排 Key' : '外部 Agent 调用'),
    tokenHash: hashApiToken(rawToken),
    tokenPrefix: `${rawToken.slice(0, 14)}...`,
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
  const store = readStore(configDir)
  const before = store.tokens.length
  store.tokens = store.tokens.filter((item) => item.id !== tokenId)
  if (store.tokens.length === before) return false
  writeStore(store, configDir)
  return true
}

export function removeTokensForDeletedSession(sessionId: string, configDir?: string): number {
  const store = readStore(configDir)
  const before = store.tokens.length
  store.tokens = store.tokens.filter((item) => item.sessionId !== sessionId)
  const removed = before - store.tokens.length
  if (removed > 0) writeStore(store, configDir)
  return removed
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
  const store = readStore(configDir)
  const matched = store.tokens.find((item) => constantTimeHexEqual(item.tokenHash, candidateHash))
  if (!matched) return null

  if (expectedSessionId && matched.scope !== 'global' && matched.sessionId !== expectedSessionId) {
    return { record: matched, scopeMismatch: true }
  }

  matched.lastUsedAt = Date.now()
  matched.requestCount += 1
  try {
    writeStore(store, configDir)
  } catch (error) {
    console.warn('[ExternalAPI] 更新 Token 使用统计失败:', error)
  }

  return { record: matched, scopeMismatch: false }
}
