/**
 * 可选的派生 Transcript FTS5 索引服务（Memory v2 P1-b）。
 *
 * 设计约束（遵循 docs/memory-architecture-v2.md §5.2）：
 * 1. 纯派生缓存：存储于 `<configDir>/cache/transcript-index.sqlite`，绝不承载记忆真相；
 *    随时可清空、可删除、可从 JSONL 会话全量重建。
 * 2. 运行时能力探测与自动降级：首次打开执行 `CREATE TEMP VIRTUAL TABLE _fts5_probe USING fts5(x)`，
 *    若当前运行时不支持 `node:sqlite` / FTS5，或数据库损坏，自动记录告警并返回 `null`，
 *    由调用方无缝回退到 P1-a 流式扫描。
 * 3. 外部内容表 + 全套触发器同步：`transcript_chunks_fts` 使用 `content='transcript_chunks'`，
 *    配齐 `AFTER INSERT / AFTER DELETE / AFTER UPDATE` 同步触发器，确保主表与 FTS5 索引永不漂移。
 * 4. 工作区隔离与防自我污染：入库前通过 `resolveWorkspaceSessionMatchIds` 归一化 `workspace_slug`，
 *    跳过 `memoryDreamMode === true` 与委派子会话（`parentSessionId` / `sourceDelegationId`）。
 * 5. 中英文双语检索：中文片段生成 CJK 2-gram 写入 `tokens_cjk` 列，英文走 `unicode61` 分词。
 */

import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type {
  AgentSessionMeta,
  AgentWorkspace,
  TranscriptIndexRebuildResult,
  TranscriptIndexStatus,
} from '@proma/shared'
import { getAgentSessionMeta, listAgentSessions } from './agent-session-manager'
import { getAgentWorkspaceBySlug } from './agent-workspace-manager'
import { getAgentSessionMessagesPath, getConfigDir } from './config-paths'
import {
  isEligibleTranscriptSession,
  parseTranscriptBoundaryMs,
  parseTranscriptMessagesFromFile,
  resolveWorkspaceSessionMatchIds,
  sanitizeTranscriptText,
  scoreTranscriptSnippet,
  tokenizeTranscriptQuery,
  type WorkspaceTranscriptSearchHit,
  type WorkspaceTranscriptSearchInput,
} from './transcript-search-service'

const MAX_CHUNK_CHARS = 1000
const MAX_CJK_BIGRAMS_PER_CHUNK = 600
const DEFAULT_SEARCH_LIMIT = 10
const MAX_SEARCH_LIMIT = 30
const MAX_HITS_PER_SESSION = 3
const CJK_RUN_RE = /[\u3400-\u9FFF\uF900-\uFAFF]+/g
const ASCII_TOKEN_RE = /[a-zA-Z0-9_]+/g

export interface TranscriptSqliteStatement {
  all(...params: unknown[]): unknown[]
  get(...params: unknown[]): unknown
  run(...params: unknown[]): unknown
}

export interface TranscriptSqliteDatabase {
  exec(sql: string): void
  prepare(sql: string): TranscriptSqliteStatement
  close?(): void
}

export interface TranscriptIndexDeps {
  dbPath?: string
  listSessions?: () => AgentSessionMeta[]
  getSessionMeta?: (sessionId: string) => AgentSessionMeta | undefined
  getWorkspaceBySlug?: (slug: string) => AgentWorkspace | undefined
  getMessagesPath?: (sessionId: string) => string
  openDatabase?: (dbPath: string) => TranscriptSqliteDatabase
}

interface ResolvedIndexDeps {
  dbPath: string
  listSessions: () => AgentSessionMeta[]
  getSessionMeta: (sessionId: string) => AgentSessionMeta | undefined
  getWorkspaceBySlug: (slug: string) => AgentWorkspace | undefined
  getMessagesPath: (sessionId: string) => string
  openDatabase: (dbPath: string) => TranscriptSqliteDatabase
}

interface IndexedSessionRow {
  session_id: string
  mtime_ms: number
  size_bytes: number
}

interface FtsSearchRow {
  session_id: string
  title: string
  message_id: string
  role: string
  created_at: number
  content: string
  rank: number
}

interface CountRow {
  count?: number
  latest?: number | null
}

// Electron 主进程打包为 CJS 时 import.meta.url 为 undefined；优先使用 CJS 的 __filename，
// 仅在 Bun/ESM 测试环境回退到 import.meta.url。
const nodeRequire = createRequire(typeof __filename === 'string' ? __filename : import.meta.url)

function defaultDbPath(): string {
  return join(getConfigDir(), 'cache', 'transcript-index.sqlite')
}

/**
 * 优先打开 Node 22 / Electron 主进程内置的 `node:sqlite`，
 * 在 Bun 测试环境下自动兼容 `bun:sqlite`。
 */
function openDefaultSqliteDatabase(dbPath: string): TranscriptSqliteDatabase {
  mkdirSync(dirname(dbPath), { recursive: true })

  let nodeSqliteError: unknown
  try {
    const mod = nodeRequire('node:sqlite') as {
      DatabaseSync: new (path: string) => TranscriptSqliteDatabase
    }
    if (mod && typeof mod.DatabaseSync === 'function') {
      return new mod.DatabaseSync(dbPath)
    }
  } catch (error) {
    nodeSqliteError = error
  }

  try {
    const bunMod = nodeRequire('bun:sqlite') as {
      Database: new (path: string) => {
        exec(sql: string): void
        query(sql: string): TranscriptSqliteStatement
        close?(): void
      }
    }
    if (bunMod && typeof bunMod.Database === 'function') {
      const db = new bunMod.Database(dbPath)
      return {
        exec: (sql: string) => db.exec(sql),
        prepare: (sql: string) => db.query(sql),
        close: () => db.close?.(),
      }
    }
  } catch {
    // ignore bun fallback failure in pure Node/Electron
  }

  const reason = nodeSqliteError instanceof Error ? nodeSqliteError.message : String(nodeSqliteError ?? 'sqlite unavailable')
  throw new Error(`node:sqlite 不可用: ${reason}`)
}

function resolveDeps(overrides?: TranscriptIndexDeps): ResolvedIndexDeps {
  return {
    dbPath: overrides?.dbPath ?? defaultDbPath(),
    listSessions: overrides?.listSessions ?? listAgentSessions,
    getSessionMeta: overrides?.getSessionMeta ?? getAgentSessionMeta,
    getWorkspaceBySlug: overrides?.getWorkspaceBySlug ?? getAgentWorkspaceBySlug,
    getMessagesPath: overrides?.getMessagesPath ?? getAgentSessionMessagesPath,
    openDatabase: overrides?.openDatabase ?? openDefaultSqliteDatabase,
  }
}

/**
 * 为中文片段生成 CJK 2-gram 词元，弥补 SQLite `unicode61` 不切分连续中文的问题。
 */
export function buildCjkBigrams(text: string): string {
  const tokens: string[] = []
  const seen = new Set<string>()
  const matches = text.match(CJK_RUN_RE)
  if (!matches) return ''

  for (const run of matches) {
    if (run.length === 1) {
      if (!seen.has(run)) {
        seen.add(run)
        tokens.push(run)
      }
      continue
    }
    for (let i = 0; i < run.length - 1; i += 1) {
      const bigram = run.slice(i, i + 2)
      if (!seen.has(bigram)) {
        seen.add(bigram)
        tokens.push(bigram)
        if (tokens.length >= MAX_CJK_BIGRAMS_PER_CHUNK) {
          return tokens.join(' ')
        }
      }
    }
  }

  return tokens.join(' ')
}

function escapeFtsPhrase(term: string): string {
  return `"${term.replace(/"/g, '""')}"`
}

/**
 * 将用户输入查询转为安全的 FTS5 MATCH 表达式（免疫特殊标点导致的 FTS5 语法错误）。
 */
export function buildFts5MatchQuery(rawQuery: string): string | null {
  const trimmed = rawQuery.trim()
  if (!trimmed) return null

  const groups: string[] = []
  const rawParts = trimmed.split(/[\s,，。；;、]+/).filter((part) => part.length > 0)
  const parts = rawParts.length > 0 ? rawParts : [trimmed]

  for (const part of parts) {
    const subTerms: string[] = []

    const cjkRuns = part.match(CJK_RUN_RE) ?? []
    for (const run of cjkRuns) {
      if (run.length === 1) {
        subTerms.push(`tokens_cjk:${escapeFtsPhrase(run)}`)
      } else {
        const bigrams: string[] = []
        for (let i = 0; i < run.length - 1; i += 1) {
          bigrams.push(`tokens_cjk:${escapeFtsPhrase(run.slice(i, i + 2))}`)
        }
        if (bigrams.length > 0) {
          subTerms.push(bigrams.length === 1 ? bigrams[0]! : `(${bigrams.join(' AND ')})`)
        }
      }
    }

    const asciiWords = part.match(ASCII_TOKEN_RE) ?? []
    for (const word of asciiWords) {
      if (word.length > 0) {
        subTerms.push(`content:${escapeFtsPhrase(word)}*`)
      }
    }

    if (subTerms.length === 1) {
      groups.push(subTerms[0]!)
    } else if (subTerms.length > 1) {
      groups.push(`(${subTerms.join(' AND ')})`)
    }
  }

  if (groups.length === 0) return null
  return groups.length === 1 ? groups[0]! : groups.join(' OR ')
}

function probeFts5Support(db: TranscriptSqliteDatabase): { ok: boolean; reason?: string } {
  try {
    db.exec('CREATE VIRTUAL TABLE temp._fts5_probe USING fts5(x);')
    db.exec('DROP TABLE temp._fts5_probe;')
    return { ok: true }
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    }
  }
}

function initializeSchema(db: TranscriptSqliteDatabase): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS indexed_sessions (
      session_id TEXT PRIMARY KEY,
      workspace_slug TEXT NOT NULL,
      title TEXT NOT NULL,
      mtime_ms INTEGER NOT NULL,
      size_bytes INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_indexed_sessions_ws
      ON indexed_sessions(workspace_slug);

    CREATE TABLE IF NOT EXISTS transcript_chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_slug TEXT NOT NULL,
      session_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      role TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      content TEXT NOT NULL,
      tokens_cjk TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_transcript_chunks_ws_session
      ON transcript_chunks(workspace_slug, session_id);
    CREATE INDEX IF NOT EXISTS idx_transcript_chunks_ws_created
      ON transcript_chunks(workspace_slug, created_at);

    CREATE VIRTUAL TABLE IF NOT EXISTS transcript_chunks_fts USING fts5(
      content,
      tokens_cjk,
      content='transcript_chunks',
      content_rowid='id',
      tokenize='unicode61 remove_diacritics 2'
    );

    CREATE TRIGGER IF NOT EXISTS transcript_chunks_ai AFTER INSERT ON transcript_chunks BEGIN
      INSERT INTO transcript_chunks_fts(rowid, content, tokens_cjk)
      VALUES (new.id, new.content, new.tokens_cjk);
    END;

    CREATE TRIGGER IF NOT EXISTS transcript_chunks_ad AFTER DELETE ON transcript_chunks BEGIN
      INSERT INTO transcript_chunks_fts(transcript_chunks_fts, rowid, content, tokens_cjk)
      VALUES ('delete', old.id, old.content, old.tokens_cjk);
    END;

    CREATE TRIGGER IF NOT EXISTS transcript_chunks_au AFTER UPDATE ON transcript_chunks BEGIN
      INSERT INTO transcript_chunks_fts(transcript_chunks_fts, rowid, content, tokens_cjk)
      VALUES ('delete', old.id, old.content, old.tokens_cjk);
      INSERT INTO transcript_chunks_fts(rowid, content, tokens_cjk)
      VALUES (new.id, new.content, new.tokens_cjk);
    END;
  `)
}

function openReadyDatabase(deps: ResolvedIndexDeps): {
  db: TranscriptSqliteDatabase | null
  fts5Supported: boolean
  unavailableReason?: string
} {
  let db: TranscriptSqliteDatabase | null = null
  try {
    db = deps.openDatabase(deps.dbPath)
    const probe = probeFts5Support(db)
    if (!probe.ok) {
      db.close?.()
      return {
        db: null,
        fts5Supported: false,
        unavailableReason: `FTS5 不可用: ${probe.reason ?? 'unknown'}`,
      }
    }
    initializeSchema(db)
    return { db, fts5Supported: true }
  } catch (error) {
    try {
      db?.close?.()
    } catch {
      // ignore close error
    }
    const reason = error instanceof Error ? error.message : String(error)
    return {
      db: null,
      fts5Supported: false,
      unavailableReason: reason,
    }
  }
}

function normalizeWorkspaceSlug(workspaceSlug: string, deps: ResolvedIndexDeps): string {
  const trimmed = workspaceSlug.trim()
  if (!trimmed) return ''
  const workspace = deps.getWorkspaceBySlug(trimmed)
  return workspace?.slug?.trim() || trimmed
}

function getDbFileSizeBytes(dbPath: string): number {
  let total = 0
  for (const suffix of ['', '-wal', '-shm']) {
    const file = `${dbPath}${suffix}`
    if (!existsSync(file)) continue
    try {
      total += statSync(file).size
    } catch {
      // ignore stat failure
    }
  }
  return total
}

function syncWorkspaceWithDb(
  db: TranscriptSqliteDatabase,
  workspaceSlug: string,
  deps: ResolvedIndexDeps,
): { indexedSessions: number; indexedChunks: number; removedSessions: number } {
  const canonicalSlug = normalizeWorkspaceSlug(workspaceSlug, deps)
  if (!canonicalSlug) {
    return { indexedSessions: 0, indexedChunks: 0, removedSessions: 0 }
  }

  const matchIds = resolveWorkspaceSessionMatchIds(canonicalSlug, deps.getWorkspaceBySlug)
  const eligibleSessions = deps.listSessions().filter((session) =>
    isEligibleTranscriptSession(session, matchIds),
  )

  const eligibleMap = new Map<string, AgentSessionMeta>()
  for (const session of eligibleSessions) {
    eligibleMap.set(session.id, session)
  }

  const existingRows = db
    .prepare('SELECT session_id, mtime_ms, size_bytes FROM indexed_sessions WHERE workspace_slug = ?')
    .all(canonicalSlug) as IndexedSessionRow[]
  const existingMap = new Map<string, IndexedSessionRow>()
  for (const row of existingRows) {
    existingMap.set(row.session_id, row)
  }

  // 按 session_id 删除全部旧 chunk（不限定 workspace）：会话归属工作区变化时避免旧工作区残留孤儿片段。
  const deleteChunksStmt = db.prepare(
    'DELETE FROM transcript_chunks WHERE session_id = ?',
  )
  const deleteSessionStmt = db.prepare(
    'DELETE FROM indexed_sessions WHERE workspace_slug = ? AND session_id = ?',
  )
  const insertChunkStmt = db.prepare(
    `INSERT INTO transcript_chunks
      (workspace_slug, session_id, message_id, role, created_at, content, tokens_cjk)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
  const upsertSessionStmt = db.prepare(
    `INSERT INTO indexed_sessions
      (session_id, workspace_slug, title, mtime_ms, size_bytes, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
      workspace_slug = excluded.workspace_slug,
      title = excluded.title,
      mtime_ms = excluded.mtime_ms,
      size_bytes = excluded.size_bytes,
      updated_at = excluded.updated_at`,
  )

  let removedSessions = 0
  let indexedSessions = 0
  let indexedChunks = 0

  // 1. 清理不再符合条件或磁盘已删除的会话索引
  for (const existing of existingRows) {
    const meta = eligibleMap.get(existing.session_id)
    const filePath = meta ? deps.getMessagesPath(meta.id) : ''
    if (!meta || !filePath || !existsSync(filePath)) {
      db.exec('BEGIN')
      try {
        deleteChunksStmt.run(existing.session_id)
        deleteSessionStmt.run(canonicalSlug, existing.session_id)
        db.exec('COMMIT')
        removedSessions += 1
      } catch (error) {
        try { db.exec('ROLLBACK') } catch { /* ignore */ }
        throw error
      }
    }
  }

  // 2. 增量同步新增或变更的 JSONL 会话
  for (const session of eligibleSessions) {
    const filePath = deps.getMessagesPath(session.id)
    if (!existsSync(filePath)) continue

    let mtimeMs = 0
    let sizeBytes = 0
    try {
      const stat = statSync(filePath)
      mtimeMs = Math.floor(stat.mtimeMs)
      sizeBytes = stat.size
    } catch {
      continue
    }

    const prev = existingMap.get(session.id)
    if (prev && prev.mtime_ms === mtimeMs && prev.size_bytes === sizeBytes) {
      continue
    }

    const messages = parseTranscriptMessagesFromFile(filePath, session.updatedAt)
    const now = Date.now()

    db.exec('BEGIN')
    try {
      deleteChunksStmt.run(session.id)
      for (const msg of messages) {
        const clean = sanitizeTranscriptText(msg.text, MAX_CHUNK_CHARS)
        if (!clean) continue
        const cjk = buildCjkBigrams(clean)
        insertChunkStmt.run(
          canonicalSlug,
          session.id,
          msg.messageId,
          msg.role,
          msg.createdAt,
          clean,
          cjk,
        )
        indexedChunks += 1
      }
      upsertSessionStmt.run(
        session.id,
        canonicalSlug,
        session.title || session.id,
        mtimeMs,
        sizeBytes,
        now,
      )
      db.exec('COMMIT')
      indexedSessions += 1
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    }
  }

  return { indexedSessions, indexedChunks, removedSessions }
}

/**
 * 使用派生 FTS5 索引检索当前工作区历史会话。
 * 返回 `null` 表示 FTS5 不可用或索引异常，调用方应无缝降级至 P1-a 流式扫描。
 */
export function searchWorkspaceTranscriptIndex(
  input: WorkspaceTranscriptSearchInput,
  overrides?: TranscriptIndexDeps,
): WorkspaceTranscriptSearchHit[] | null {
  const query = input.query.trim()
  if (!query) return []

  const deps = resolveDeps(overrides)
  const canonicalSlug = normalizeWorkspaceSlug(input.workspaceSlug, deps)
  if (!canonicalSlug) return []

  const matchQuery = buildFts5MatchQuery(query)
  if (!matchQuery) return []

  const opened = openReadyDatabase(deps)
  if (!opened.db) {
    console.warn('[TranscriptIndex] FTS5 索引不可用，自动降级为流式扫描:', opened.unavailableReason)
    return null
  }

  const db = opened.db
  try {
    syncWorkspaceWithDb(db, canonicalSlug, deps)

    const limit = Math.max(1, Math.min(Math.floor(input.limit ?? DEFAULT_SEARCH_LIMIT), MAX_SEARCH_LIMIT))
    const sinceMs = parseTranscriptBoundaryMs(input.since) ?? null
    const untilMs = parseTranscriptBoundaryMs(input.until) ?? null
    const excludeSessionId = input.excludeSessionId?.trim() || null
    const candidateLimit = Math.max(limit * 8, 60)

    const rows = db
      .prepare(
        `SELECT
          c.session_id,
          COALESCE(s.title, c.session_id) AS title,
          c.message_id,
          c.role,
          c.created_at,
          c.content,
          bm25(transcript_chunks_fts) AS rank
        FROM transcript_chunks_fts
        JOIN transcript_chunks c ON c.id = transcript_chunks_fts.rowid
        LEFT JOIN indexed_sessions s ON s.session_id = c.session_id
        WHERE transcript_chunks_fts MATCH ?
          AND c.workspace_slug = ?
          AND (? IS NULL OR c.session_id != ?)
          AND (? IS NULL OR c.created_at >= ?)
          AND (? IS NULL OR c.created_at <= ?)
        ORDER BY rank ASC, c.created_at DESC
        LIMIT ?`,
      )
      .all(
        matchQuery,
        canonicalSlug,
        excludeSessionId,
        excludeSessionId,
        sinceMs,
        sinceMs,
        untilMs,
        untilMs,
        candidateLimit,
      ) as FtsSearchRow[]

    const queryLower = query.toLowerCase()
    const tokens = tokenizeTranscriptQuery(query)
    const perSessionCount = new Map<string, number>()
    const hits: WorkspaceTranscriptSearchHit[] = []

    for (const row of rows) {
      const scored = scoreTranscriptSnippet(row.content, queryLower, tokens)
      const snippet = scored?.snippet ?? sanitizeTranscriptText(row.content, MAX_CHUNK_CHARS)
      const bm25Bonus = Number.isFinite(row.rank) ? Math.max(0, Math.min(5, -row.rank)) : 0
      const score = Number(((scored?.score ?? 2) + bm25Bonus).toFixed(2))

      const count = perSessionCount.get(row.session_id) ?? 0
      if (count >= MAX_HITS_PER_SESSION) continue
      perSessionCount.set(row.session_id, count + 1)

      hits.push({
        sessionId: row.session_id,
        title: row.title || row.session_id,
        messageId: row.message_id,
        role: row.role === 'user' ? 'user' : 'assistant',
        createdAt: Number(row.created_at) || 0,
        snippet,
        score,
      })
    }

    return hits
      .sort((a, b) => b.score - a.score || b.createdAt - a.createdAt)
      .slice(0, limit)
  } catch (error) {
    console.warn('[TranscriptIndex] FTS5 检索失败，自动降级为流式扫描:', error)
    return null
  } finally {
    try {
      db.close?.()
    } catch {
      // ignore close error
    }
  }
}

/**
 * 查询派生 Transcript FTS5 索引缓存状态（只读，不主动创建空数据库文件）。
 */
export function getTranscriptIndexStatus(
  workspaceSlug?: string,
  overrides?: TranscriptIndexDeps,
): TranscriptIndexStatus {
  const deps = resolveDeps(overrides)
  const exists = existsSync(deps.dbPath)
  const dbSizeBytes = getDbFileSizeBytes(deps.dbPath)

  // 文件不存在时，用内存库探测当前运行时是否支持 FTS5，不留空文件
  if (!exists) {
    const probeDeps: ResolvedIndexDeps = { ...deps, dbPath: ':memory:' }
    const probe = openReadyDatabase(probeDeps)
    try {
      probe.db?.close?.()
    } catch {
      // ignore
    }
    return {
      available: probe.fts5Supported,
      fts5Supported: probe.fts5Supported,
      exists: false,
      dbSizeBytes: 0,
      indexedSessions: 0,
      indexedChunks: 0,
      ...(workspaceSlug ? { workspaceIndexedSessions: 0, workspaceIndexedChunks: 0 } : {}),
      ...(probe.unavailableReason ? { unavailableReason: probe.unavailableReason } : {}),
    }
  }

  const opened = openReadyDatabase(deps)
  if (!opened.db) {
    return {
      available: false,
      fts5Supported: false,
      exists,
      dbSizeBytes,
      indexedSessions: 0,
      indexedChunks: 0,
      ...(workspaceSlug ? { workspaceIndexedSessions: 0, workspaceIndexedChunks: 0 } : {}),
      ...(opened.unavailableReason ? { unavailableReason: opened.unavailableReason } : {}),
    }
  }

  const db = opened.db
  try {
    const totalSessions = (db.prepare('SELECT COUNT(*) AS count, MAX(updated_at) AS latest FROM indexed_sessions').get() as CountRow | undefined)
    const totalChunks = (db.prepare('SELECT COUNT(*) AS count FROM transcript_chunks').get() as CountRow | undefined)

    let workspaceIndexedSessions: number | undefined
    let workspaceIndexedChunks: number | undefined
    if (workspaceSlug?.trim()) {
      const canonicalSlug = normalizeWorkspaceSlug(workspaceSlug, deps)
      const wsSessions = db
        .prepare('SELECT COUNT(*) AS count FROM indexed_sessions WHERE workspace_slug = ?')
        .get(canonicalSlug) as CountRow | undefined
      const wsChunks = db
        .prepare('SELECT COUNT(*) AS count FROM transcript_chunks WHERE workspace_slug = ?')
        .get(canonicalSlug) as CountRow | undefined
      workspaceIndexedSessions = Number(wsSessions?.count ?? 0)
      workspaceIndexedChunks = Number(wsChunks?.count ?? 0)
    }

    return {
      available: true,
      fts5Supported: true,
      exists: true,
      dbSizeBytes: getDbFileSizeBytes(deps.dbPath),
      indexedSessions: Number(totalSessions?.count ?? 0),
      indexedChunks: Number(totalChunks?.count ?? 0),
      ...(workspaceIndexedSessions !== undefined ? { workspaceIndexedSessions } : {}),
      ...(workspaceIndexedChunks !== undefined ? { workspaceIndexedChunks } : {}),
      ...(typeof totalSessions?.latest === 'number' ? { lastUpdatedAt: totalSessions.latest } : {}),
    }
  } catch (error) {
    return {
      available: false,
      fts5Supported: false,
      exists,
      dbSizeBytes,
      indexedSessions: 0,
      indexedChunks: 0,
      unavailableReason: error instanceof Error ? error.message : String(error),
    }
  } finally {
    try {
      db.close?.()
    } catch {
      // ignore
    }
  }
}

function removeDbFiles(dbPath: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    const target = `${dbPath}${suffix}`
    if (!existsSync(target)) continue
    try {
      rmSync(target, { force: true })
    } catch {
      // ignore unlink error
    }
  }
}

/**
 * 清空指定工作区或全部派生 Transcript FTS5 索引缓存。
 */
export function clearTranscriptIndex(
  workspaceSlug?: string,
  overrides?: TranscriptIndexDeps,
): TranscriptIndexStatus {
  const deps = resolveDeps(overrides)
  const trimmedSlug = workspaceSlug?.trim()

  if (!trimmedSlug) {
    removeDbFiles(deps.dbPath)
    return getTranscriptIndexStatus(undefined, overrides)
  }

  if (!existsSync(deps.dbPath)) {
    return getTranscriptIndexStatus(trimmedSlug, overrides)
  }

  const opened = openReadyDatabase(deps)
  if (!opened.db) {
    // 损坏时直接删除派生缓存文件
    removeDbFiles(deps.dbPath)
    return getTranscriptIndexStatus(trimmedSlug, overrides)
  }

  const db = opened.db
  try {
    const canonicalSlug = normalizeWorkspaceSlug(trimmedSlug, deps)
    db.exec('BEGIN')
    try {
      db.prepare('DELETE FROM transcript_chunks WHERE workspace_slug = ?').run(canonicalSlug)
      db.prepare('DELETE FROM indexed_sessions WHERE workspace_slug = ?').run(canonicalSlug)
      db.exec('COMMIT')
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    }
  } catch {
    try { db.close?.() } catch { /* ignore */ }
    removeDbFiles(deps.dbPath)
    return getTranscriptIndexStatus(trimmedSlug, overrides)
  } finally {
    try {
      db.close?.()
    } catch {
      // ignore
    }
  }

  return getTranscriptIndexStatus(trimmedSlug, overrides)
}

/**
 * 全量重建指定工作区的派生 Transcript FTS5 索引缓存。
 * 若原缓存已损坏，自动删除损坏文件并重新初始化。
 */
export function rebuildWorkspaceTranscriptIndex(
  workspaceSlug: string,
  overrides?: TranscriptIndexDeps,
): TranscriptIndexRebuildResult {
  const startedAt = Date.now()
  const deps = resolveDeps(overrides)
  const canonicalSlug = normalizeWorkspaceSlug(workspaceSlug, deps)

  if (!canonicalSlug) {
    return {
      indexedSessions: 0,
      indexedChunks: 0,
      removedSessions: 0,
      durationMs: Date.now() - startedAt,
      status: getTranscriptIndexStatus(undefined, overrides),
    }
  }

  let opened = openReadyDatabase(deps)
  if (!opened.db && existsSync(deps.dbPath)) {
    // 若磁盘缓存损坏，先清理再尝试重建
    removeDbFiles(deps.dbPath)
    opened = openReadyDatabase(deps)
  }

  if (!opened.db) {
    return {
      indexedSessions: 0,
      indexedChunks: 0,
      removedSessions: 0,
      durationMs: Date.now() - startedAt,
      status: {
        available: false,
        fts5Supported: false,
        exists: existsSync(deps.dbPath),
        dbSizeBytes: getDbFileSizeBytes(deps.dbPath),
        indexedSessions: 0,
        indexedChunks: 0,
        workspaceIndexedSessions: 0,
        workspaceIndexedChunks: 0,
        ...(opened.unavailableReason ? { unavailableReason: opened.unavailableReason } : {}),
      },
    }
  }

  const db = opened.db
  let stats = { indexedSessions: 0, indexedChunks: 0, removedSessions: 0 }
  try {
    db.exec('BEGIN')
    try {
      db.prepare('DELETE FROM transcript_chunks WHERE workspace_slug = ?').run(canonicalSlug)
      db.prepare('DELETE FROM indexed_sessions WHERE workspace_slug = ?').run(canonicalSlug)
      db.exec('COMMIT')
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    }
    stats = syncWorkspaceWithDb(db, canonicalSlug, deps)
  } finally {
    try {
      db.close?.()
    } catch {
      // ignore
    }
  }

  return {
    indexedSessions: stats.indexedSessions,
    indexedChunks: stats.indexedChunks,
    removedSessions: stats.removedSessions,
    durationMs: Date.now() - startedAt,
    status: getTranscriptIndexStatus(canonicalSlug, overrides),
  }
}
