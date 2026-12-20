import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GLOBAL_EXTERNAL_API_SESSION_ID } from '@proma/shared'
import {
  createSessionApiToken,
  DEFAULT_EXTERNAL_API_HOST,
  DEFAULT_EXTERNAL_API_PORT,
  getExternalApiConfig,
  hasAnyExternalApiTokens,
  hashApiToken,
  listSessionApiTokens,
  removeTokensForDeletedSession,
  revokeSessionApiToken,
  sweepOrphanSessionApiTokens,
  updateExternalApiConfig,
  verifySessionApiToken,
} from './external-api-token-store'

describe('外部 API 存储可靠性', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'proma-token-store-corrupt-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  test('新 Token 默认权限策略为 inherit，不再默认 bypassPermissions', () => {
    const { record } = createSessionApiToken({ sessionId: 'sess-default-policy', name: '默认策略' }, dir)
    expect(record.permissionPolicy).toBe('inherit')
  })

  test('配置中的非回环监听地址一律回落 127.0.0.1', () => {
    const saved = updateExternalApiConfig({ host: '0.0.0.0' as never }, dir)
    expect(saved.host).toBe('127.0.0.1')
  })

  test('存储文件损坏时：读降级为禁用默认配置、写入拒绝覆盖、鉴权失败关闭', () => {
    const storePath = join(dir, 'external-api.json')
    const corrupt = '{not-valid-json'
    writeFileSync(storePath, corrupt, 'utf-8')

    const config = getExternalApiConfig(dir)
    expect(config.enabled).toBe(false)
    expect(() => updateExternalApiConfig({ enabled: true }, dir)).toThrow('损坏')
    expect(() => createSessionApiToken({ sessionId: 'sess-1', name: 'x' }, dir)).toThrow('损坏')
    expect(verifySessionApiToken('pm_sess_invalid', undefined, dir)).toBeNull()
    // 原损坏文件保持不变，未被空配置覆盖
    expect(readFileSync(storePath, 'utf-8')).toBe(corrupt)
  })
})

describe('启动孤儿 Token 清扫与删除失败补偿', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'proma-token-orphan-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  test('移除已删除会话的单会话 Key，保留有效会话与全局编排 Key', () => {
    createSessionApiToken({ sessionId: 'sess-valid', name: '有效会话' }, dir)
    createSessionApiToken({ sessionId: 'sess-deleted', name: '已删除会话' }, dir)
    createSessionApiToken({ scope: 'global', name: '全局' }, dir)
    writeFileSync(join(dir, 'agent-sessions.json'), JSON.stringify({ sessions: [{ id: 'sess-valid' }] }), 'utf-8')

    const result = sweepOrphanSessionApiTokens(dir)
    expect(result).toEqual({ removed: 1, aborted: false })
    expect(listSessionApiTokens('sess-valid', dir)).toHaveLength(1)
    expect(listSessionApiTokens('sess-deleted', dir)).toHaveLength(0)
    expect(listSessionApiTokens(GLOBAL_EXTERNAL_API_SESSION_ID, dir)).toHaveLength(1)
  })

  test('会话索引损坏时保守中止，不误删任何单会话 Key', () => {
    createSessionApiToken({ sessionId: 'sess-1', name: '会话 1' }, dir)
    writeFileSync(join(dir, 'agent-sessions.json'), '{broken-index', 'utf-8')

    const result = sweepOrphanSessionApiTokens(dir)
    expect(result.aborted).toBe(true)
    expect(result.removed).toBe(0)
    expect(listSessionApiTokens('sess-1', dir)).toHaveLength(1)
  })
})

describe('external-api-token-store', () => {
  let configDir: string

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), 'proma-ext-api-store-'))
  })

  afterEach(() => {
    rmSync(configDir, { recursive: true, force: true })
  })

  test('returns default config when store file does not exist', () => {
    const config = getExternalApiConfig(configDir)
    expect(config).toEqual({
      enabled: true,
      host: DEFAULT_EXTERNAL_API_HOST,
      port: DEFAULT_EXTERNAL_API_PORT,
    })
    expect(hasAnyExternalApiTokens(configDir)).toBe(false)
  })

  test('updates and persists server config with port validation', () => {
    const updated = updateExternalApiConfig({ enabled: false, port: 19000 }, configDir)
    expect(updated).toEqual({
      enabled: false,
      host: DEFAULT_EXTERNAL_API_HOST,
      port: 19000,
    })

    // Invalid port falls back to default
    const fallback = updateExternalApiConfig({ port: 80 }, configDir)
    expect(fallback.port).toBe(DEFAULT_EXTERNAL_API_PORT)
  })

  test('creates token, stores only sha256 hash on disk, and verifies scope', () => {
    const { token, record } = createSessionApiToken({
      sessionId: 'sess-alpha',
      name: 'CI Agent',
      permissionPolicy: 'plan',
      concurrencyPolicy: 'reject',
    }, configDir)

    expect(token.startsWith('pm_sess_')).toBe(true)
    expect(record.scope).toBe('session')
    expect(record.sessionId).toBe('sess-alpha')
    expect(record.name).toBe('CI Agent')
    expect(record.permissionPolicy).toBe('plan')
    expect(record.concurrencyPolicy).toBe('reject')
    expect(record.requestCount).toBe(0)
    expect(hasAnyExternalApiTokens(configDir)).toBe(true)

    // Disk file must NOT contain plaintext token
    const rawDisk = readFileSync(join(configDir, 'external-api.json'), 'utf-8')
    expect(rawDisk).not.toContain(token)
    expect(rawDisk).toContain(hashApiToken(token))

    // Valid token + matching session
    const ok = verifySessionApiToken(token, 'sess-alpha', configDir)
    expect(ok).not.toBeNull()
    expect(ok?.scopeMismatch).toBe(false)
    expect(ok?.record.requestCount).toBe(1)
    expect(typeof ok?.record.lastUsedAt).toBe('number')

    // Valid token + mismatched session
    const mismatch = verifySessionApiToken(token, 'sess-beta', configDir)
    expect(mismatch).not.toBeNull()
    expect(mismatch?.scopeMismatch).toBe(true)
    // Scope mismatch should not increment requestCount
    const listed = listSessionApiTokens('sess-alpha', configDir)
    expect(listed).toHaveLength(1)
    expect(listed[0]?.requestCount).toBe(1)

    // Invalid token
    expect(verifySessionApiToken('pm_sess_invalid_token', 'sess-alpha', configDir)).toBeNull()
  })

  test('creates global orchestration token that accesses any session', () => {
    const { token, record } = createSessionApiToken({
      scope: 'global',
      name: 'Orchestrator',
    }, configDir)

    expect(token.startsWith('pm_glob_')).toBe(true)
    expect(record.scope).toBe('global')
    expect(record.sessionId).toBe('*')
    expect(listSessionApiTokens(GLOBAL_EXTERNAL_API_SESSION_ID, configDir)).toHaveLength(1)

    const v1 = verifySessionApiToken(token, 'sess-alpha', configDir)
    expect(v1?.scopeMismatch).toBe(false)
    const v2 = verifySessionApiToken(token, 'sess-beta', configDir)
    expect(v2?.scopeMismatch).toBe(false)
    expect(v2?.record.requestCount).toBe(2)
  })

  test('revokes single token and cleans up tokens for deleted session', () => {
    const t1 = createSessionApiToken({ sessionId: 'sess-1', name: 'k1' }, configDir)
    const t2 = createSessionApiToken({ sessionId: 'sess-1', name: 'k2' }, configDir)
    const t3 = createSessionApiToken({ sessionId: 'sess-2', name: 'k3' }, configDir)

    expect(listSessionApiTokens('sess-1', configDir)).toHaveLength(2)

    expect(revokeSessionApiToken(t1.record.id, configDir)).toBe(true)
    expect(revokeSessionApiToken(t1.record.id, configDir)).toBe(false)
    expect(verifySessionApiToken(t1.token, 'sess-1', configDir)).toBeNull()
    expect(verifySessionApiToken(t2.token, 'sess-1', configDir)?.scopeMismatch).toBe(false)

    expect(removeTokensForDeletedSession('sess-1', configDir)).toBe(1)
    expect(listSessionApiTokens('sess-1', configDir)).toHaveLength(0)
    expect(listSessionApiTokens('sess-2', configDir)).toHaveLength(1)
    expect(verifySessionApiToken(t3.token, 'sess-2', configDir)?.scopeMismatch).toBe(false)
  })
})
