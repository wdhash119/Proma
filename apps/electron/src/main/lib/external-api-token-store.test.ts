import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createSessionApiToken,
  DEFAULT_EXTERNAL_API_HOST,
  DEFAULT_EXTERNAL_API_PORT,
  getExternalApiConfig,
  hasAnyExternalApiTokens,
  hashApiToken,
  listGlobalApiTokens,
  listSessionApiTokens,
  removeTokensForDeletedSession,
  revokeSessionApiToken,
  updateExternalApiConfig,
  verifySessionApiToken,
} from './external-api-token-store'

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
    expect(listGlobalApiTokens(configDir)).toHaveLength(1)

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
