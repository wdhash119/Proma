import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentSessionMeta, AgentWorkspace } from '@proma/shared'
import {
  acquireSearchFtsConnection,
  buildCjkBigrams,
  buildCjkTokens,
  buildGradedFtsQuery,
  chunkTextForIndex,
  openDefaultSqliteDatabase,
  resetSearchFtsPoolForTesting,
} from './search-fts-core'
import {
  resetTranscriptDirtyQueueForTesting,
} from './transcript-index-dirty-queue'
import {
  flushTranscriptDirtySessionsNow,
  getTranscriptIndexDiagnostics,
  getPendingTranscriptDirtySessionIds,
  markTranscriptSessionDirty,
  resetTranscriptIndexDiagnosticsForTesting,
  searchAllTranscriptsIndex,
  searchWorkspaceTranscriptIndex,
  setTranscriptDirtySyncDepsForTesting,
  type TranscriptIndexDeps,
} from './transcript-index-service'

describe('搜索能力优化 P1：统一全文检索底座与分级查询', () => {
  test('Given 中文文本 When 生成 CJK 词元 Then 同时写入 2-gram 与去重 1-gram 且不做 600 bigram 硬截断', () => {
    const tokens = buildCjkTokens('分布式锁')
    expect(tokens).toContain('分布')
    expect(tokens).toContain('布式')
    expect(tokens).toContain('式锁')
    // 去重 1-gram 便于单字查询
    expect(tokens.split(' ')).toContain('锁')
    expect(tokens.split(' ').filter((token) => token === '式').length).toBe(1)

    const bigrams = buildCjkBigrams('增量同步机制')
    expect(bigrams).toBe('增量 量同 同步 步机 机制')

    // 超过 600 个 bigram 时不再被截断
    const longCjk = Array.from({ length: 700 }, (_, index) => String.fromCharCode(0x4e00 + index)).join('')
    const bigramCount = buildCjkBigrams(longCjk).split(' ').length
    expect(bigramCount).toBeGreaterThan(600)
  })

  test('Given 5000 字长消息 When 滑窗分块 Then 第 4200 字附近的关键词落在分块内且最多保留 32 块头尾', () => {
    const marker = '远端关键字ZZZ'
    const text = `${'前'.repeat(4200)}${marker}${'尾'.repeat(5000 - 4200 - marker.length)}`
    expect(text.length).toBe(5000)
    const chunks = chunkTextForIndex(text)
    const hitChunk = chunks.find((chunk) => chunk.text.includes(marker))
    expect(hitChunk).toBeDefined()
    expect(chunks.some((chunk) => chunk.offset === 4200)).toBe(true)

    const huge = `头标记START${'中'.repeat(40_000)}尾标记END`
    const hugeChunks = chunkTextForIndex(huge)
    expect(hugeChunks.length).toBe(32)
    expect(hugeChunks.some((chunk) => chunk.text.includes('头标记START'))).toBe(true)
    expect(hugeChunks.some((chunk) => chunk.text.includes('尾标记END'))).toBe(true)
  })

  test('Given 含操作符的多词查询 When 构造分级查询 Then 严格 AND 与宽松 OR 分离并支持短语/排除/role/ws', () => {
    const graded = buildGradedFtsQuery('"electron build error" -timeout role:user ws:alpha')
    expect(graded.parsed.phrases).toEqual(['electron build error'])
    expect(graded.parsed.excludedTerms).toEqual(['timeout'])
    expect(graded.parsed.role).toBe('user')
    expect(graded.parsed.workspaceSlug).toBe('alpha')
    expect(graded.strict).not.toBeNull()
    expect(graded.strict).toContain('content:"electron build error"')
    expect(graded.strict).toContain('NOT (')
    expect(graded.loose).toBeNull()

    const multi = buildGradedFtsQuery('electron build error')
    expect(multi.strict).toContain(' AND ')
    expect(multi.loose).toContain(' OR ')
    expect(multi.strict).not.toBe(multi.loose)

    // 中文单字查询走 tokens_cjk
    const single = buildGradedFtsQuery('锁')
    expect(single.strict).toContain('tokens_cjk:"锁"')
    expect(single.loose).toBeNull()
  })

  test('Given 同一 dbPath When 重复获取连接 Then 复用连接池单例并在 reset 后重建', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'proma-fts-core-pool-'))
    const dbPath = join(tempDir, 'pool.sqlite')
    try {
      const initialize = (db: ReturnType<typeof openDefaultSqliteDatabase>): void => {
        db.exec('CREATE TABLE IF NOT EXISTS t_probe (id INTEGER PRIMARY KEY, value TEXT);')
      }
      const first = acquireSearchFtsConnection({ dbPath, initialize })
      expect(first.db).not.toBeNull()
      const firstDb = first.db
      first.release()

      const second = acquireSearchFtsConnection({ dbPath, initialize })
      expect(second.db).toBe(firstDb)
      second.release()

      resetSearchFtsPoolForTesting()
      const third = acquireSearchFtsConnection({ dbPath, initialize })
      expect(third.db).not.toBeNull()
      expect(third.db).not.toBe(firstDb)
      third.release()
    } finally {
      resetSearchFtsPoolForTesting()
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  test('Given 并发租约或 WAL 写入改变主库文件 When 再次获取连接 Then 复用连接且不误删数据库', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'proma-fts-core-concurrent-'))
    const dbPath = join(tempDir, 'concurrent.sqlite')
    try {
      const initialize = (db: ReturnType<typeof openDefaultSqliteDatabase>): void => {
        db.exec('CREATE TABLE IF NOT EXISTS t_items (id INTEGER PRIMARY KEY, value TEXT);')
      }
      const leaseA = acquireSearchFtsConnection({ dbPath, initialize })
      expect(leaseA.db).not.toBeNull()
      leaseA.db!.prepare('INSERT INTO t_items (value) VALUES (?)').run('alpha')
      leaseA.db!.exec('PRAGMA wal_checkpoint(TRUNCATE);')

      // 在 leaseA 尚未 release 前并发获取 leaseB，不应因主库 mtime/size 变化误删库
      const leaseB = acquireSearchFtsConnection({ dbPath, initialize })
      expect(leaseB.db).toBe(leaseA.db)
      const row = leaseB.db!.prepare('SELECT COUNT(*) AS count FROM t_items').get() as { count?: number } | undefined
      expect(Number(row?.count)).toBe(1)
      expect(existsSync(dbPath)).toBe(true)

      leaseB.release()
      leaseA.release()
    } finally {
      resetSearchFtsPoolForTesting()
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  test('Given 中英混合带标点词元 When 构造 FTS 查询 Then 独立 ASCII 词保留前缀匹配且不强制整段黏连前缀', () => {
    const graded = buildGradedFtsQuery('配置.env')
    expect(graded.strict).toContain('tokens_cjk:"配置"')
    expect(graded.strict).toContain('content:"env"*')
    expect(graded.strict).not.toContain('content:"配置.env"*')
  })
})

describe('搜索能力优化 P1：Transcript 索引升级（滑窗、分级查询、跨工作区与增量队列）', () => {
  const LONG_MARKER = '远端关键字ZZZ'
  let tempDir: string
  let dbPath: string
  let workspaces: AgentWorkspace[]
  let workspaceAlpha: AgentWorkspace
  let workspaceBeta: AgentWorkspace
  let sessions: AgentSessionMeta[]

  const writeSessionJsonl = (sessionId: string, lines: Record<string, unknown>[]): string => {
    const filePath = join(tempDir, `${sessionId}.jsonl`)
    writeFileSync(filePath, `${lines.map((item) => JSON.stringify(item)).join('\n')}\n`, 'utf-8')
    return filePath
  }

  const createDeps = (extra?: Partial<TranscriptIndexDeps>): TranscriptIndexDeps => ({
    dbPath,
    listSessions: () => sessions,
    getSessionMeta: (id) => sessions.find((session) => session.id === id),
    getWorkspaceBySlug: (slug) => workspaces.find((ws) => ws.slug === slug || ws.id === slug),
    getWorkspaceById: (id) => workspaces.find((ws) => ws.id === id || ws.slug === id),
    listWorkspaces: () => workspaces,
    getMessagesPath: (id) => join(tempDir, `${id}.jsonl`),
    ...extra,
  })

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'proma-search-p1-'))
    dbPath = join(tempDir, 'cache', 'transcript-index.sqlite')
    workspaceAlpha = {
      id: 'ws-alpha-id',
      name: 'Alpha',
      slug: 'alpha',
      createdAt: 1000,
      updatedAt: 1000,
    }
    workspaceBeta = {
      id: 'ws-beta-id',
      name: 'Beta',
      slug: 'beta',
      createdAt: 1000,
      updatedAt: 1000,
    }
    workspaces = [workspaceAlpha, workspaceBeta]

    const longText = `${'前'.repeat(4200)}${LONG_MARKER}${'尾'.repeat(5000 - 4200 - LONG_MARKER.length)}`
    sessions = [
      {
        id: 'sess-long',
        title: '长消息报告',
        workspaceId: 'ws-alpha-id',
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_100_000,
      },
      {
        id: 'sess-cjk',
        title: '分布式锁设计',
        workspaceId: 'alpha',
        createdAt: 1_700_000_200_000,
        updatedAt: 1_700_000_300_000,
      },
      {
        id: 'sess-and',
        title: '严格全命中',
        workspaceId: 'ws-alpha-id',
        createdAt: 1_700_000_400_000,
        updatedAt: 1_700_000_500_000,
      },
      {
        id: 'sess-partial',
        title: '部分命中',
        workspaceId: 'ws-alpha-id',
        createdAt: 1_700_000_600_000,
        updatedAt: 1_700_000_700_000,
      },
      {
        id: 'sess-beta',
        title: 'Beta 工作区',
        workspaceId: 'ws-beta-id',
        createdAt: 1_700_000_800_000,
        updatedAt: 1_700_000_900_000,
      },
      {
        id: 'sess-archived',
        title: 'Beta 已归档',
        workspaceId: 'ws-beta-id',
        archived: true,
        createdAt: 1_700_001_000_000,
        updatedAt: 1_700_001_100_000,
      },
    ]

    writeSessionJsonl('sess-long', [
      {
        uuid: 'msg-long-1',
        type: 'assistant',
        _createdAt: 1_700_000_010_000,
        message: { role: 'assistant', content: longText },
      },
    ])
    writeSessionJsonl('sess-cjk', [
      {
        uuid: 'msg-cjk-1',
        type: 'user',
        _createdAt: 1_700_000_210_000,
        message: { role: 'user', content: '分布式锁实现方案：使用 Redis 锁与本地锁队列' },
      },
    ])
    writeSessionJsonl('sess-and', [
      {
        uuid: 'msg-and-1',
        type: 'assistant',
        _createdAt: 1_700_000_410_000,
        message: { role: 'assistant', content: 'electron build error: 缺少依赖导致编译失败' },
      },
    ])
    writeSessionJsonl('sess-partial', [
      {
        uuid: 'msg-partial-1',
        type: 'user',
        _createdAt: 1_700_000_610_000,
        message: { role: 'user', content: 'another error log 记录了一次失败' },
      },
    ])
    writeSessionJsonl('sess-beta', [
      {
        uuid: 'msg-beta-1',
        type: 'user',
        _createdAt: 1_700_000_810_000,
        message: { role: 'user', content: 'beta error only 的排查记录' },
      },
    ])
    writeSessionJsonl('sess-archived', [
      {
        uuid: 'msg-arch-1',
        type: 'user',
        _createdAt: 1_700_001_010_000,
        message: { role: 'user', content: 'electron build error archived copy' },
      },
    ])
  })

  afterEach(() => {
    resetTranscriptDirtyQueueForTesting()
    setTranscriptDirtySyncDepsForTesting(null)
    resetTranscriptIndexDiagnosticsForTesting()
    resetSearchFtsPoolForTesting()
    rmSync(tempDir, { recursive: true, force: true })
  })

  test('Given 5000 字长消息 When 查询第 4200 字处关键词 Then 稳定命中且同一消息多块只返回最高分块', () => {
    const deps = createDeps()
    const workspaceHits = searchWorkspaceTranscriptIndex({ workspaceSlug: 'alpha', query: LONG_MARKER }, deps)
    expect(workspaceHits).not.toBeNull()
    const longHits = workspaceHits!.filter((hit) => hit.sessionId === 'sess-long')
    expect(longHits).toHaveLength(1)
    expect(longHits[0]!.messageId).toBe('msg-long-1')
    expect(longHits[0]!.snippet).toContain(LONG_MARKER)

    const globalHits = searchAllTranscriptsIndex({ query: LONG_MARKER, limit: 10 }, deps)
    expect(globalHits).not.toBeNull()
    const globalLongHits = globalHits!.filter((hit) => hit.sessionId === 'sess-long')
    expect(globalLongHits).toHaveLength(1)
    expect(globalLongHits[0]!.charOffset).toBeGreaterThanOrEqual(3000)
    expect(globalLongHits[0]!.snippet).toContain(LONG_MARKER)
    expect(globalLongHits[0]!.matchLength).toBeGreaterThan(0)
  })

  test('Given 中文单字查询 When 搜索「锁」Then 通过 2-gram 与 1-gram 双写命中', () => {
    const deps = createDeps()
    const hits = searchWorkspaceTranscriptIndex({ workspaceSlug: 'alpha', query: '锁' }, deps)
    expect(hits).not.toBeNull()
    expect(hits!.some((hit) => hit.sessionId === 'sess-cjk' && hit.messageId === 'msg-cjk-1')).toBe(true)

    const globalHits = searchAllTranscriptsIndex({ query: '锁', limit: 10 }, deps)
    expect(globalHits).not.toBeNull()
    expect(globalHits!.some((hit) => hit.sessionId === 'sess-cjk')).toBe(true)
  })

  test('Given 多词查询 When 同时存在全命中与部分命中 Then AND 全命中排在 OR 降级命中之前且降级分数被加权', () => {
    const deps = createDeps()
    const hits = searchWorkspaceTranscriptIndex({ workspaceSlug: 'alpha', query: 'electron build error' }, deps)
    expect(hits).not.toBeNull()
    const strictHit = hits!.find((hit) => hit.sessionId === 'sess-and')
    const looseHit = hits!.find((hit) => hit.sessionId === 'sess-partial')
    expect(strictHit).toBeDefined()
    expect(looseHit).toBeDefined()
    expect(hits!.indexOf(strictHit!)).toBeLessThan(hits!.indexOf(looseHit!))
    expect(strictHit!.score).toBeGreaterThan(looseHit!.score)

    const globalHits = searchAllTranscriptsIndex({ query: 'electron build error', includeArchived: true, limit: 10 }, deps)
    expect(globalHits).not.toBeNull()
    const globalStrictIdx = globalHits!.findIndex((hit) => hit.sessionId === 'sess-and')
    const globalLooseIdx = globalHits!.findIndex((hit) => hit.sessionId === 'sess-partial')
    expect(globalStrictIdx).toBeGreaterThanOrEqual(0)
    expect(globalLooseIdx).toBeGreaterThan(globalStrictIdx)
  })

  test('Given 跨工作区检索 When 应用归档/角色/工作区过滤 Then 返回统一命中结构与正确过滤结果', () => {
    const deps = createDeps()
    const allActive = searchAllTranscriptsIndex({ query: 'electron build error', limit: 20 }, deps)
    expect(allActive).not.toBeNull()
    expect(allActive!.some((hit) => hit.sessionId === 'sess-archived')).toBe(false)
    expect(allActive!.some((hit) => hit.sessionId === 'sess-beta')).toBe(true)

    const withArchived = searchAllTranscriptsIndex({ query: 'electron build error', includeArchived: true, limit: 20 }, deps)
    expect(withArchived).not.toBeNull()
    expect(withArchived!.some((hit) => hit.sessionId === 'sess-archived' && hit.archived)).toBe(true)

    const roleOnlyUser = searchAllTranscriptsIndex({ query: 'electron build error', role: 'user', limit: 20 }, deps)
    expect(roleOnlyUser).not.toBeNull()
    expect(roleOnlyUser!.length).toBeGreaterThan(0)
    expect(roleOnlyUser!.every((hit) => hit.role === 'user')).toBe(true)
    expect(roleOnlyUser!.some((hit) => hit.sessionId === 'sess-and')).toBe(false)

    const betaOnly = searchAllTranscriptsIndex({ query: 'electron build error', workspaceSlug: 'beta', includeArchived: true, limit: 20 }, deps)
    expect(betaOnly).not.toBeNull()
    expect(betaOnly!.length).toBeGreaterThan(0)
    expect(betaOnly!.every((hit) => hit.workspaceSlug === 'beta' && hit.workspaceId === 'ws-beta-id')).toBe(true)
    const betaPartial = betaOnly!.find((hit) => hit.sessionId === 'sess-beta')
    expect(betaPartial).toBeDefined()
    expect(betaPartial!.sessionTitle).toBe('Beta 工作区')
    expect(betaPartial!.snippet.toLowerCase()).toContain('error')
    expect(betaPartial!.matchStart).toBeGreaterThanOrEqual(0)
    expect(betaPartial!.matchLength).toBeGreaterThan(0)
  })

  test('Given 旧版 schema 缓存 When 检索 Then 检测版本不一致后清空重建并写入 chunk_index/char_offset', () => {
    const deps = createDeps()
    const raw = openDefaultSqliteDatabase(dbPath)
    raw.exec(`
      CREATE TABLE transcript_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_slug TEXT NOT NULL,
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        role TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        content TEXT NOT NULL,
        tokens_cjk TEXT NOT NULL
      );
      INSERT INTO transcript_chunks (workspace_slug, session_id, message_id, role, created_at, content, tokens_cjk)
      VALUES ('alpha', 'legacy-session', 'legacy-msg', 'user', 1, 'legacy electron build error', '');
    `)
    raw.close?.()

    const hits = searchWorkspaceTranscriptIndex({ workspaceSlug: 'alpha', query: 'electron build error' }, deps)
    expect(hits).not.toBeNull()
    expect(hits!.some((hit) => hit.sessionId === 'sess-and')).toBe(true)
    expect(hits!.some((hit) => hit.sessionId === 'legacy-session')).toBe(false)

    resetSearchFtsPoolForTesting()
    const inspect = openDefaultSqliteDatabase(dbPath)
    const columns = inspect.prepare('PRAGMA table_info(transcript_chunks)').all() as Array<{ name?: string }>
    const columnNames = columns.map((column) => column.name)
    expect(columnNames).toContain('chunk_index')
    expect(columnNames).toContain('char_offset')
    const versionRow = inspect.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
    expect(Number(versionRow?.user_version)).toBe(2)
    inspect.close?.()
  })

  test('Given 索引库被删除 When 再次检索 Then 自动降级并在后续调用安全重建', () => {
    const deps = createDeps()
    const first = searchWorkspaceTranscriptIndex({ workspaceSlug: 'alpha', query: '分布式锁' }, deps)
    expect(first).not.toBeNull()
    expect(first!.length).toBeGreaterThan(0)

    resetSearchFtsPoolForTesting()
    expect(existsSync(dbPath)).toBe(true)
    rmSync(dbPath, { force: true })
    for (const suffix of ['-wal', '-shm']) {
      if (existsSync(`${dbPath}${suffix}`)) rmSync(`${dbPath}${suffix}`, { force: true })
    }
    expect(existsSync(dbPath)).toBe(false)

    const recovered = searchWorkspaceTranscriptIndex({ workspaceSlug: 'alpha', query: '分布式锁' }, deps)
    expect(recovered).not.toBeNull()
    expect(recovered!.some((hit) => hit.sessionId === 'sess-cjk')).toBe(true)
  })

  test('Given 已建立索引 When 连续查询与脏会话增量同步 Then 查询期不再全量 statSync 且仅同步变更会话', () => {
    const deps = createDeps()
    const initial = searchWorkspaceTranscriptIndex({ workspaceSlug: 'alpha', query: '分布式锁' }, deps)
    expect(initial).not.toBeNull()
    expect(getTranscriptIndexDiagnostics().sessionStatCount).toBeGreaterThan(0)

    resetTranscriptIndexDiagnosticsForTesting()
    const repeated = searchWorkspaceTranscriptIndex({ workspaceSlug: 'alpha', query: '分布式锁' }, deps)
    expect(repeated).not.toBeNull()
    expect(getTranscriptIndexDiagnostics().sessionStatCount).toBe(0)
    expect(getTranscriptIndexDiagnostics().fullSyncCount).toBe(0)

    // 修改单个会话文件后经写时增量队列同步，不触碰其他会话
    writeSessionJsonl('sess-partial', [
      {
        uuid: 'msg-partial-1',
        type: 'user',
        _createdAt: 1_700_000_610_000,
        message: { role: 'user', content: 'another error log 增量刷新标记 QuantumDirtyToken77' },
      },
    ])
    setTranscriptDirtySyncDepsForTesting(deps)
    markTranscriptSessionDirty('sess-partial')
    expect(getPendingTranscriptDirtySessionIds()).toEqual(['sess-partial'])
    expect(flushTranscriptDirtySessionsNow()).toBe(1)
    setTranscriptDirtySyncDepsForTesting(null)
    expect(getTranscriptIndexDiagnostics().sessionStatCount).toBe(1)
    expect(getTranscriptIndexDiagnostics().incrementalSyncCount).toBe(1)

    const refreshed = searchWorkspaceTranscriptIndex({ workspaceSlug: 'alpha', query: 'QuantumDirtyToken77' }, deps)
    expect(refreshed).not.toBeNull()
    expect(refreshed!.some((hit) => hit.sessionId === 'sess-partial')).toBe(true)
    // 查询期没有再次 stat 全量会话
    expect(getTranscriptIndexDiagnostics().sessionStatCount).toBe(1)
  })
})
