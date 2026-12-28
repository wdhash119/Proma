/**
 * 可选的派生 Transcript FTS5 索引服务（Memory v2 P1-b，搜索优化 P1 升级）。
 *
 * 设计约束（遵循 docs/memory-architecture-v2.md §5.2 与 2026-12-29 搜索优化方案 P1）：
 * 1. 纯派生缓存：存储于 `<configDir>/cache/transcript-index.sqlite`，绝不承载记忆真相；
 *    随时可清空、可删除、可从 JSONL 会话全量重建。
 * 2. 运行时能力探测与自动降级：SQLite 打开、连接池、FTS5 探测与 schema 版本管理统一收口到
 *    `search-fts-core.ts`；不支持的运行时或缓存损坏时返回 `null`，由调用方无缝回退到流式扫描。
 * 3. schema_version=2：`transcript_chunks` 增加 `chunk_index` 与 `char_offset`，长消息使用重叠滑窗分块
 *    （1200 字符 / 150 重叠 / 最多 32 块），旧版本缓存检测到版本不一致时直接清空并重建。
 * 4. 外部内容表 + 全套触发器同步：`transcript_chunks_fts` 使用 `content='transcript_chunks'`，
 *    配齐 `AFTER INSERT / AFTER DELETE / AFTER UPDATE` 同步触发器，确保主表与 FTS5 索引永不漂移。
 * 5. 写时增量队列：会话消息追加、标题修改、归档、删除会标记脏会话，500ms 防抖后只同步变更会话；
 *    查询期仅在索引库为空或距上次全量校验超过 5 分钟时做一次轻量增量巡检，避免全量 statSync 风暴。
 * 6. 分级查询：多词查询先严格 AND，命中不足时补宽松 OR 并对降级命中乘以 0.6 权重；
 *    精确短语与近期时间（指数衰减）获得加权；支持 `"精确短语"`、`-排除词`、`role:`、`ws:` 操作符。
 * 7. 跨工作区检索：导出 `searchAllTranscriptsIndex`，同一 message_id 多块命中时只取最高分块。
 */

import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type {
  AgentSessionMeta,
  AgentWorkspace,
  TranscriptGlobalSearchHit,
  TranscriptGlobalSearchInput,
  TranscriptIndexRebuildResult,
  TranscriptIndexStatus,
} from '@proma/shared'
import { getAgentSessionMeta, listAgentSessions } from './agent-session-manager'
import {
  getAgentWorkspace,
  getAgentWorkspaceBySlug,
  listAgentWorkspaces,
} from './agent-workspace-manager'
import { getAgentSessionMessagesPath, getConfigDir } from './config-paths'
import {
  acquireSearchFtsConnection,
  buildCjkTokens,
  buildGradedFtsQuery,
  chunkTextForIndex,
  FTS_WEAK_QUERY_WEIGHT,
  invalidateSearchFtsConnection,
  readSearchFtsSchemaVersion,
  removeSqliteDatabaseFiles,
  type FtsSqliteDatabase,
  type GradedFtsQuery,
  type SearchFtsLease,
} from './search-fts-core'
import {
  registerTranscriptDirtyHandler,
} from './transcript-index-dirty-queue'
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

export {
  buildCjkBigrams,
  buildFts5MatchQuery,
  closeSearchFtsConnections,
  resetSearchFtsPoolForTesting,
} from './search-fts-core'
export {
  flushTranscriptDirtySessionsNow,
  getPendingTranscriptDirtySessionIds,
  markTranscriptSessionDirty,
  resetTranscriptDirtyQueueForTesting,
} from './transcript-index-dirty-queue'

export type TranscriptSqliteDatabase = FtsSqliteDatabase

/** Transcript 索引 schema 版本：v2 增加 chunk_index / char_offset 与 archived 元数据列 */
export const TRANSCRIPT_INDEX_SCHEMA_VERSION = 2

const DEFAULT_SEARCH_LIMIT = 10
const MAX_SEARCH_LIMIT = 30
/** 跨工作区全局面板一次最多取回的命中数（需覆盖 100 会话 × 每会话 3 命中） */
const MAX_GLOBAL_SEARCH_LIMIT = 500
const MAX_HITS_PER_SESSION = 3
const MAX_SNIPPET_CHARS = 1000
/** 查询期全量校验的最小间隔（5 分钟） */
const TRANSCRIPT_FULL_SYNC_INTERVAL_MS = 5 * 60 * 1000
/** 近期时间权重衰减时常数（30 天） */
const RECENCY_DECAY_MS = 30 * 24 * 60 * 60 * 1000

export interface TranscriptIndexDeps {
  dbPath?: string
  listSessions?: () => AgentSessionMeta[]
  getSessionMeta?: (sessionId: string) => AgentSessionMeta | undefined
  getWorkspaceBySlug?: (slug: string) => AgentWorkspace | undefined
  getWorkspaceById?: (id: string) => AgentWorkspace | undefined
  listWorkspaces?: () => AgentWorkspace[]
  getMessagesPath?: (sessionId: string) => string
  openDatabase?: (dbPath: string) => TranscriptSqliteDatabase
  /** 覆盖全量校验间隔（仅测试使用；默认 5 分钟） */
  fullSyncIntervalMs?: number
}

interface ResolvedIndexDeps {
  dbPath: string
  listSessions: () => AgentSessionMeta[]
  getSessionMeta: (sessionId: string) => AgentSessionMeta | undefined
  getWorkspaceBySlug: (slug: string) => AgentWorkspace | undefined
  getWorkspaceById: (id: string) => AgentWorkspace | undefined
  listWorkspaces: () => AgentWorkspace[]
  getMessagesPath: (sessionId: string) => string
  openDatabase?: (dbPath: string) => TranscriptSqliteDatabase
  fullSyncIntervalMs: number
}

interface IndexedSessionRow {
  session_id: string
  workspace_slug: string
  title: string
  archived: number
  mtime_ms: number
  size_bytes: number
}

interface FtsSearchRow {
  session_id: string
  workspace_slug: string
  title: string
  archived: number
  message_id: string
  role: string
  created_at: number
  chunk_index: number
  char_offset: number
  content: string
  rank: number
}

interface CountRow {
  count?: number
  latest?: number | null
}

interface TranscriptIndexDiagnostics {
  /** 全量/增量巡检同步执行次数 */
  fullSyncCount: number
  /** 脏会话增量同步批次内处理的会话数 */
  incrementalSyncCount: number
  /** 同步过程中对会话 JSONL 执行 statSync 的次数 */
  sessionStatCount: number
  /** 索引检索调用次数 */
  queryCount: number
}

const diagnostics: TranscriptIndexDiagnostics = {
  fullSyncCount: 0,
  incrementalSyncCount: 0,
  sessionStatCount: 0,
  queryCount: 0,
}

export function getTranscriptIndexDiagnostics(): TranscriptIndexDiagnostics {
  return { ...diagnostics }
}

export function resetTranscriptIndexDiagnosticsForTesting(): void {
  diagnostics.fullSyncCount = 0
  diagnostics.incrementalSyncCount = 0
  diagnostics.sessionStatCount = 0
  diagnostics.queryCount = 0
}

/** 记录每个 dbPath + 作用域上次全量校验完成时间（内存态，重启后首次查询自然触发一次） */
const lastFullSyncAt = new Map<string, number>()

function fullSyncScopeKey(dbPath: string, scope: string): string {
  return `${dbPath}\u0000${scope}`
}

function isFullSyncDue(scopeKey: string, intervalMs: number): boolean {
  const last = lastFullSyncAt.get(scopeKey)
  if (last === undefined) return true
  return Date.now() - last >= intervalMs
}

function markFullSyncDone(scopeKey: string): void {
  lastFullSyncAt.set(scopeKey, Date.now())
}

function clearFullSyncScopes(dbPath: string, workspaceSlug?: string): void {
  const prefix = `${dbPath}\u0000`
  for (const key of [...lastFullSyncAt.keys()]) {
    if (!key.startsWith(prefix)) continue
    if (!workspaceSlug) {
      lastFullSyncAt.delete(key)
      continue
    }
    if (key === fullSyncScopeKey(dbPath, `ws:${workspaceSlug}`)) lastFullSyncAt.delete(key)
  }
}

function defaultDbPath(): string {
  return join(getConfigDir(), 'cache', 'transcript-index.sqlite')
}

function resolveDeps(overrides?: TranscriptIndexDeps): ResolvedIndexDeps {
  return {
    dbPath: overrides?.dbPath ?? defaultDbPath(),
    listSessions: overrides?.listSessions ?? listAgentSessions,
    getSessionMeta: overrides?.getSessionMeta ?? getAgentSessionMeta,
    getWorkspaceBySlug: overrides?.getWorkspaceBySlug ?? getAgentWorkspaceBySlug,
    getWorkspaceById: overrides?.getWorkspaceById ?? getAgentWorkspace,
    listWorkspaces: overrides?.listWorkspaces ?? listAgentWorkspaces,
    getMessagesPath: overrides?.getMessagesPath ?? getAgentSessionMessagesPath,
    fullSyncIntervalMs: overrides?.fullSyncIntervalMs ?? TRANSCRIPT_FULL_SYNC_INTERVAL_MS,
    ...(overrides?.openDatabase ? { openDatabase: overrides.openDatabase } : {}),
  }
}

function initializeSchema(db: TranscriptSqliteDatabase): void {
  db.exec(`
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS indexed_sessions (
      session_id TEXT PRIMARY KEY,
      workspace_slug TEXT NOT NULL,
      title TEXT NOT NULL,
      archived INTEGER NOT NULL DEFAULT 0,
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
      chunk_index INTEGER NOT NULL DEFAULT 0,
      char_offset INTEGER NOT NULL DEFAULT 0,
      content TEXT NOT NULL,
      tokens_cjk TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_transcript_chunks_ws_session
      ON transcript_chunks(workspace_slug, session_id);
    CREATE INDEX IF NOT EXISTS idx_transcript_chunks_ws_created
      ON transcript_chunks(workspace_slug, created_at);
    CREATE INDEX IF NOT EXISTS idx_transcript_chunks_message
      ON transcript_chunks(session_id, message_id);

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

/** 检测到旧版本缓存时清空旧表并重建，避免缺少新列导致查询失败 */
function resetTranscriptSchema(db: TranscriptSqliteDatabase): void {
  db.exec(`
    DROP TRIGGER IF EXISTS transcript_chunks_ai;
    DROP TRIGGER IF EXISTS transcript_chunks_ad;
    DROP TRIGGER IF EXISTS transcript_chunks_au;
    DROP TABLE IF EXISTS transcript_chunks_fts;
    DROP TABLE IF EXISTS transcript_chunks;
    DROP TABLE IF EXISTS indexed_sessions;
  `)
}

function openTranscriptLease(deps: ResolvedIndexDeps): SearchFtsLease {
  return acquireSearchFtsConnection({
    dbPath: deps.dbPath,
    ...(deps.openDatabase ? { openDatabase: deps.openDatabase } : {}),
    initialize: initializeSchema,
    schemaVersion: TRANSCRIPT_INDEX_SCHEMA_VERSION,
    resetSchema: resetTranscriptSchema,
  })
}

function normalizeWorkspaceSlug(workspaceSlug: string, deps: ResolvedIndexDeps): string {
  const trimmed = workspaceSlug.trim()
  if (!trimmed) return ''
  const workspace = deps.getWorkspaceBySlug(trimmed) ?? deps.getWorkspaceById(trimmed)
  return workspace?.slug?.trim() || trimmed
}

/** 根据会话元数据解析其归属的规范工作区 slug */
function resolveSessionWorkspaceSlug(session: AgentSessionMeta, deps: ResolvedIndexDeps): string {
  const raw = session.workspaceId?.trim()
  if (!raw) return ''
  return normalizeWorkspaceSlug(raw, deps)
}

function resolveMatchIdsForSlug(slug: string, deps: ResolvedIndexDeps): Set<string> {
  const ids = resolveWorkspaceSessionMatchIds(slug, deps.getWorkspaceBySlug)
  const workspace = deps.getWorkspaceBySlug(slug) ?? deps.getWorkspaceById(slug)
  if (workspace?.id) ids.add(workspace.id)
  if (workspace?.slug) ids.add(workspace.slug)
  return ids
}

function getDbFileSizeBytes(dbPath: string): number {
  let total = 0
  for (const suffix of ['', '-wal', '-shm']) {
    const file = `${dbPath}${suffix}`
    if (!existsSync(file)) continue
    try {
      total += statSync(file).size
    } catch {
      // 忽略 stat 失败
    }
  }
  return total
}

function statSessionFile(filePath: string): { mtimeMs: number; sizeBytes: number } | null {
  try {
    const stats = statSync(filePath)
    diagnostics.sessionStatCount += 1
    return { mtimeMs: Math.floor(stats.mtimeMs), sizeBytes: stats.size }
  } catch {
    return null
  }
}

/** 将单条消息的滑窗分块写入 transcript_chunks，返回写入块数 */
function insertMessageChunks(
  insertChunkStmt: ReturnType<TranscriptSqliteDatabase['prepare']>,
  params: {
    workspaceSlug: string
    sessionId: string
    messageId: string
    role: string
    createdAt: number
    text: string
  },
): number {
  const chunks = chunkTextForIndex(params.text)
  let inserted = 0
  for (const chunk of chunks) {
    if (!chunk.text.trim()) continue
    const cjk = buildCjkTokens(chunk.text)
    insertChunkStmt.run(
      params.workspaceSlug,
      params.sessionId,
      params.messageId,
      params.role,
      params.createdAt,
      chunk.index,
      chunk.offset,
      chunk.text,
      cjk,
    )
    inserted += 1
  }
  return inserted
}

function syncWorkspaceWithDb(
  db: TranscriptSqliteDatabase,
  workspaceSlug: string,
  deps: ResolvedIndexDeps,
): { indexedSessions: number; indexedChunks: number; removedSessions: number } {
  diagnostics.fullSyncCount += 1
  const canonicalSlug = normalizeWorkspaceSlug(workspaceSlug, deps)
  if (!canonicalSlug) {
    return { indexedSessions: 0, indexedChunks: 0, removedSessions: 0 }
  }

  const matchIds = resolveMatchIdsForSlug(canonicalSlug, deps)
  const eligibleSessions = deps.listSessions().filter((session) =>
    isEligibleTranscriptSession(session, matchIds),
  )

  const eligibleMap = new Map<string, AgentSessionMeta>()
  for (const session of eligibleSessions) {
    eligibleMap.set(session.id, session)
  }

  const existingRows = db
    .prepare('SELECT session_id, workspace_slug, title, archived, mtime_ms, size_bytes FROM indexed_sessions WHERE workspace_slug = ?')
    .all(canonicalSlug) as IndexedSessionRow[]
  const existingMap = new Map<string, IndexedSessionRow>()
  for (const row of existingRows) {
    existingMap.set(row.session_id, row)
  }

  // 按 session_id 删除全部旧 chunk（不限定 workspace）：会话归属工作区变化时避免旧工作区残留孤儿片段。
  const deleteChunksStmt = db.prepare('DELETE FROM transcript_chunks WHERE session_id = ?')
  const deleteSessionStmt = db.prepare('DELETE FROM indexed_sessions WHERE workspace_slug = ? AND session_id = ?')
  const insertChunkStmt = db.prepare(
    `INSERT INTO transcript_chunks
      (workspace_slug, session_id, message_id, role, created_at, chunk_index, char_offset, content, tokens_cjk)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const upsertSessionStmt = db.prepare(
    `INSERT INTO indexed_sessions
      (session_id, workspace_slug, title, archived, mtime_ms, size_bytes, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
      workspace_slug = excluded.workspace_slug,
      title = excluded.title,
      archived = excluded.archived,
      mtime_ms = excluded.mtime_ms,
      size_bytes = excluded.size_bytes,
      updated_at = excluded.updated_at`,
  )
  const updateSessionMetaStmt = db.prepare(
    'UPDATE indexed_sessions SET title = ?, archived = ?, updated_at = ? WHERE session_id = ?',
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

    const stat = statSessionFile(filePath)
    if (!stat) continue
    const { mtimeMs, sizeBytes } = stat
    const title = session.title || session.id
    const archivedFlag = session.archived ? 1 : 0

    const prev = existingMap.get(session.id)
    if (prev && prev.mtime_ms === mtimeMs && prev.size_bytes === sizeBytes) {
      // 文件未变化但标题/归档状态变化时仅更新会话元数据，不重解析 JSONL
      if (prev.title !== title || Number(prev.archived ?? 0) !== archivedFlag) {
        updateSessionMetaStmt.run(title, archivedFlag, Date.now(), session.id)
      }
      continue
    }

    const messages = parseTranscriptMessagesFromFile(filePath, session.updatedAt)
    const now = Date.now()

    db.exec('BEGIN')
    try {
      deleteChunksStmt.run(session.id)
      for (const msg of messages) {
        indexedChunks += insertMessageChunks(insertChunkStmt, {
          workspaceSlug: canonicalSlug,
          sessionId: session.id,
          messageId: msg.messageId,
          role: msg.role,
          createdAt: msg.createdAt,
          text: msg.text,
        })
      }
      upsertSessionStmt.run(
        session.id,
        canonicalSlug,
        title,
        archivedFlag,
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

/** 仅同步发生变更的脏会话（含跨工作区迁移与删除清理），不遍历其他会话文件 */
function syncDirtySessionsWithDb(
  db: TranscriptSqliteDatabase,
  sessionIds: string[],
  deps: ResolvedIndexDeps,
): { processedSessions: number; indexedChunks: number } {
  let processedSessions = 0
  let indexedChunks = 0
  if (sessionIds.length === 0) return { processedSessions, indexedChunks }

  const deleteChunksStmt = db.prepare('DELETE FROM transcript_chunks WHERE session_id = ?')
  const deleteSessionStmt = db.prepare('DELETE FROM indexed_sessions WHERE session_id = ?')
  const insertChunkStmt = db.prepare(
    `INSERT INTO transcript_chunks
      (workspace_slug, session_id, message_id, role, created_at, chunk_index, char_offset, content, tokens_cjk)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const upsertSessionStmt = db.prepare(
    `INSERT INTO indexed_sessions
      (session_id, workspace_slug, title, archived, mtime_ms, size_bytes, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
      workspace_slug = excluded.workspace_slug,
      title = excluded.title,
      archived = excluded.archived,
      mtime_ms = excluded.mtime_ms,
      size_bytes = excluded.size_bytes,
      updated_at = excluded.updated_at`,
  )

  for (const sessionId of sessionIds) {
    const session = deps.getSessionMeta(sessionId)
    let canonicalSlug = ''
    if (session?.workspaceId) canonicalSlug = resolveSessionWorkspaceSlug(session, deps)
    const eligible = Boolean(
      session
      && canonicalSlug
      && isEligibleTranscriptSession(session, resolveMatchIdsForSlug(canonicalSlug, deps)),
    )
    const filePath = eligible && session ? deps.getMessagesPath(session.id) : ''
    const stat = eligible && filePath && existsSync(filePath) ? statSessionFile(filePath) : null

    db.exec('BEGIN')
    try {
      deleteChunksStmt.run(sessionId)
      deleteSessionStmt.run(sessionId)
      if (eligible && session && filePath && stat) {
        const messages = parseTranscriptMessagesFromFile(filePath, session.updatedAt)
        for (const msg of messages) {
          indexedChunks += insertMessageChunks(insertChunkStmt, {
            workspaceSlug: canonicalSlug,
            sessionId: session.id,
            messageId: msg.messageId,
            role: msg.role,
            createdAt: msg.createdAt,
            text: msg.text,
          })
        }
        upsertSessionStmt.run(
          session.id,
          canonicalSlug,
          session.title || session.id,
          session.archived ? 1 : 0,
          stat.mtimeMs,
          stat.sizeBytes,
          Date.now(),
        )
      }
      db.exec('COMMIT')
      diagnostics.incrementalSyncCount += 1
      processedSessions += 1
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    }
  }

  return { processedSessions, indexedChunks }
}

function collectWorkspaceSlugs(deps: ResolvedIndexDeps): string[] {
  const slugs = new Set<string>()
  for (const session of deps.listSessions()) {
    if (!session.workspaceId) continue
    const slug = resolveSessionWorkspaceSlug(session, deps)
    if (slug) slugs.add(slug)
  }
  return [...slugs]
}

function syncAllWorkspacesWithDb(db: TranscriptSqliteDatabase, deps: ResolvedIndexDeps): void {
  const slugs = collectWorkspaceSlugs(deps)
  for (const slug of slugs) {
    syncWorkspaceWithDb(db, slug, deps)
  }
}

function computeRecencyFactor(createdAt: number): number {
  if (!Number.isFinite(createdAt) || createdAt <= 0) return 0.7
  const age = Math.max(0, Date.now() - createdAt)
  // 指数时间衰减：越近的消息权重越高，但保留 0.7 基础权重避免旧消息完全不可见
  return 0.7 + 0.3 * Math.exp(-age / RECENCY_DECAY_MS)
}

function buildNormalizedQuery(graded: GradedFtsQuery, rawQuery: string): {
  normalizedQuery: string
  tokens: string[]
  phraseNeedles: string[]
} {
  const combined = [...graded.parsed.terms, ...graded.parsed.phrases].join(' ').trim()
  const normalizedQuery = (combined || rawQuery.trim()).toLowerCase()
  const tokens = tokenizeTranscriptQuery(normalizedQuery)
  const needles = new Set<string>()
  for (const phrase of graded.parsed.phrases) {
    const lower = phrase.toLowerCase()
    if (lower) needles.add(lower)
  }
  if (graded.parsed.terms.length > 1) {
    const joined = graded.parsed.terms.join(' ').toLowerCase()
    if (joined) needles.add(joined)
  }
  if (normalizedQuery) needles.add(normalizedQuery)
  return { normalizedQuery, tokens, phraseNeedles: [...needles] }
}

function locateMatchInSnippet(
  snippet: string,
  normalizedQuery: string,
  tokens: string[],
): { matchStart: number; matchLength: number } {
  const lower = snippet.toLowerCase()
  if (normalizedQuery) {
    const idx = lower.indexOf(normalizedQuery)
    if (idx !== -1) {
      return { matchStart: idx, matchLength: Math.max(1, normalizedQuery.length) }
    }
  }
  for (const token of tokens) {
    const idx = lower.indexOf(token)
    if (idx !== -1) {
      return { matchStart: idx, matchLength: Math.max(1, token.length) }
    }
  }
  return { matchStart: 0, matchLength: 0 }
}

interface ScoredRow {
  snippet: string
  score: number
  matchStart: number
  matchLength: number
}

function scoreFtsRow(
  row: FtsSearchRow,
  queryContext: { normalizedQuery: string; tokens: string[]; phraseNeedles: string[] },
  weakTier: boolean,
): ScoredRow {
  const scored = scoreTranscriptSnippet(row.content, queryContext.normalizedQuery, queryContext.tokens)
  const snippet = scored?.snippet ?? sanitizeTranscriptText(row.content, MAX_SNIPPET_CHARS)
  const bm25Bonus = Number.isFinite(row.rank) ? Math.max(0, Math.min(5, -row.rank)) : 0
  let score = (scored?.score ?? 2) + bm25Bonus
  // 降级（宽松 OR）命中乘以 0.6 权重，确保严格 AND 命中始终排在前面
  if (weakTier) score *= FTS_WEAK_QUERY_WEIGHT
  if (queryContext.phraseNeedles.length > 0) {
    const contentLower = row.content.toLowerCase()
    if (queryContext.phraseNeedles.some((needle) => includesNeedle(contentLower, needle))) {
      // 精确短语命中加权
      score *= 1.2
    }
  }
  score *= computeRecencyFactor(Number(row.created_at) || 0)
  const located = locateMatchInSnippet(snippet, queryContext.normalizedQuery, queryContext.tokens)
  return {
    snippet,
    score: Number(score.toFixed(2)),
    matchStart: located.matchStart,
    matchLength: located.matchLength,
  }
}

function includesNeedle(haystack: string, needle: string): boolean {
  return needle.length > 0 && haystack.includes(needle)
}

function clampSearchLimit(value: number | undefined, maxLimit = MAX_SEARCH_LIMIT): number {
  return Math.max(1, Math.min(Math.floor(value ?? DEFAULT_SEARCH_LIMIT), maxLimit))
}

/** 当前会话索引中应被 Transcript 索引覆盖的会话 ID 集合 */
function collectCurrentEligibleSessionIds(deps: ResolvedIndexDeps): Set<string> {
  const ids = new Set<string>()
  for (const session of deps.listSessions()) {
    if (!session.workspaceId) continue
    const canonicalSlug = resolveSessionWorkspaceSlug(session, deps)
    if (!canonicalSlug) continue
    if (!isEligibleTranscriptSession(session, resolveMatchIdsForSlug(canonicalSlug, deps))) continue
    ids.add(session.id)
  }
  return ids
}

/**
 * 跨工作区查询前的轻量成员校验：只对比会话 ID 集合，不 statSync 文件。
 * 发现索引缺少新会话或残留已删除会话时，仅增量同步差异会话。
 */
function reconcileGlobalIndexSessionSet(db: TranscriptSqliteDatabase, deps: ResolvedIndexDeps): void {
  const indexedRows = db.prepare('SELECT session_id FROM indexed_sessions').all() as Array<{ session_id?: string }>
  const indexedIds = new Set<string>()
  for (const row of indexedRows) {
    if (row.session_id) indexedIds.add(row.session_id)
  }
  const currentIds = collectCurrentEligibleSessionIds(deps)
  const diffIds: string[] = []
  for (const id of currentIds) {
    if (!indexedIds.has(id)) diffIds.push(id)
  }
  for (const id of indexedIds) {
    if (!currentIds.has(id)) diffIds.push(id)
  }
  if (diffIds.length > 0) syncDirtySessionsWithDb(db, diffIds, deps)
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

  rememberExplicitDeps(overrides)
  const deps = resolveDeps(overrides)
  const canonicalSlug = normalizeWorkspaceSlug(input.workspaceSlug, deps)
  if (!canonicalSlug) return []

  const graded = buildGradedFtsQuery(query)
  if (!graded.strict && !graded.loose) return []

  // 查询中携带 ws:<slug> 操作符且与当前工作区不一致时，当前工作区范围内无命中
  if (graded.parsed.workspaceSlug) {
    const operatorSlug = normalizeWorkspaceSlug(graded.parsed.workspaceSlug, deps)
    if (operatorSlug && operatorSlug !== canonicalSlug) return []
  }

  diagnostics.queryCount += 1
  const lease = openTranscriptLease(deps)
  if (!lease.db) {
    console.warn('[TranscriptIndex] FTS5 索引不可用，自动降级为流式扫描:', lease.unavailableReason)
    return null
  }

  const db = lease.db
  try {
    const scopeKey = fullSyncScopeKey(deps.dbPath, `ws:${canonicalSlug}`)
    const countRow = db
      .prepare('SELECT COUNT(*) AS count FROM indexed_sessions WHERE workspace_slug = ?')
      .get(canonicalSlug) as CountRow | undefined
    const indexedCount = Number(countRow?.count ?? 0)
    if (indexedCount === 0 || isFullSyncDue(scopeKey, deps.fullSyncIntervalMs)) {
      syncWorkspaceWithDb(db, canonicalSlug, deps)
      markFullSyncDone(scopeKey)
    }

    const limit = clampSearchLimit(input.limit)
    const sinceMs = parseTranscriptBoundaryMs(input.since) ?? null
    const untilMs = parseTranscriptBoundaryMs(input.until) ?? null
    const excludeSessionId = input.excludeSessionId?.trim() || null
    const roleFilter = graded.parsed.role ?? null
    const candidateLimit = Math.max(limit * 8, 60)

    const queryContext = buildNormalizedQuery(graded, query)
    const fetchRows = (matchQuery: string): FtsSearchRow[] => db
      .prepare(
        `SELECT
          c.session_id,
          c.workspace_slug,
          COALESCE(s.title, c.session_id) AS title,
          COALESCE(s.archived, 0) AS archived,
          c.message_id,
          c.role,
          c.created_at,
          c.chunk_index,
          c.char_offset,
          c.content,
          bm25(transcript_chunks_fts) AS rank
        FROM transcript_chunks_fts
        JOIN transcript_chunks c ON c.id = transcript_chunks_fts.rowid
        LEFT JOIN indexed_sessions s ON s.session_id = c.session_id
        WHERE transcript_chunks_fts MATCH ?
          AND c.workspace_slug = ?
          AND (? IS NULL OR c.role = ?)
          AND (? IS NULL OR c.session_id != ?)
          AND (? IS NULL OR c.created_at >= ?)
          AND (? IS NULL OR c.created_at <= ?)
        ORDER BY rank ASC, c.created_at DESC
        LIMIT ?`,
      )
      .all(
        matchQuery,
        canonicalSlug,
        roleFilter,
        roleFilter,
        excludeSessionId,
        excludeSessionId,
        sinceMs,
        sinceMs,
        untilMs,
        untilMs,
        candidateLimit,
      ) as FtsSearchRow[]

    interface RankedHit {
      hit: WorkspaceTranscriptSearchHit
      tier: number
    }

    const bestByMessage = new Map<string, RankedHit>()
    const ingest = (row: FtsSearchRow, tier: number): void => {
      const scored = scoreFtsRow(row, queryContext, tier === 1)
      const key = `${row.session_id}\u0000${row.message_id}`
      const existing = bestByMessage.get(key)
      if (existing) {
        // 严格命中永远优先于宽松命中；同一层级内保留得分最高的分块
        if (tier > existing.tier) return
        if (tier === existing.tier && scored.score <= existing.hit.score) return
      }
      bestByMessage.set(key, {
        tier,
        hit: {
          sessionId: row.session_id,
          title: row.title || row.session_id,
          messageId: row.message_id,
          role: row.role === 'user' ? 'user' : 'assistant',
          createdAt: Number(row.created_at) || 0,
          snippet: scored.snippet,
          score: scored.score,
        },
      })
    }

    if (graded.strict) {
      for (const row of fetchRows(graded.strict)) ingest(row, 0)
    }
    if (bestByMessage.size < limit && graded.loose && graded.loose !== graded.strict) {
      for (const row of fetchRows(graded.loose)) ingest(row, 1)
    }

    const ranked = [...bestByMessage.values()].sort(
      (a, b) => a.tier - b.tier || b.hit.score - a.hit.score || b.hit.createdAt - a.hit.createdAt,
    )

    const perSessionCount = new Map<string, number>()
    const hits: WorkspaceTranscriptSearchHit[] = []
    for (const entry of ranked) {
      const count = perSessionCount.get(entry.hit.sessionId) ?? 0
      if (count >= MAX_HITS_PER_SESSION) continue
      perSessionCount.set(entry.hit.sessionId, count + 1)
      hits.push(entry.hit)
      if (hits.length >= limit) break
    }
    return hits
  } catch (error) {
    console.warn('[TranscriptIndex] FTS5 检索失败，自动降级为流式扫描:', error)
    return null
  } finally {
    lease.release()
  }
}

/**
 * 跨工作区会话全文检索（派生 FTS5 索引）。
 * 返回 `null` 表示 FTS5 不可用或索引异常，调用方应降级为流式扫描。
 */
export function searchAllTranscriptsIndex(
  input: TranscriptGlobalSearchInput,
  overrides?: TranscriptIndexDeps,
): TranscriptGlobalSearchHit[] | null {
  const query = input.query.trim()
  if (!query) return []

  const graded = buildGradedFtsQuery(query)
  if (!graded.strict && !graded.loose) return []

  rememberExplicitDeps(overrides)
  const deps = resolveDeps(overrides)
  const requestedSlug = input.workspaceSlug?.trim() || graded.parsed.workspaceSlug?.trim()
  const workspaceFilter = requestedSlug ? normalizeWorkspaceSlug(requestedSlug, deps) : null
  const roleFilter = input.role ?? graded.parsed.role ?? null
  const includeArchived = input.includeArchived === true

  diagnostics.queryCount += 1
  const lease = openTranscriptLease(deps)
  if (!lease.db) {
    console.warn('[TranscriptIndex] FTS5 索引不可用，无法执行跨工作区索引检索:', lease.unavailableReason)
    return null
  }

  const db = lease.db
  try {
    const scopeKey = fullSyncScopeKey(deps.dbPath, 'all')
    const totalRow = db.prepare('SELECT COUNT(*) AS count FROM indexed_sessions').get() as CountRow | undefined
    if (Number(totalRow?.count ?? 0) === 0 || isFullSyncDue(scopeKey, deps.fullSyncIntervalMs)) {
      syncAllWorkspacesWithDb(db, deps)
      markFullSyncDone(scopeKey)
    }
    reconcileGlobalIndexSessionSet(db, deps)

    const limit = clampSearchLimit(input.limit, MAX_GLOBAL_SEARCH_LIMIT)
    const sinceMs = parseTranscriptBoundaryMs(input.since) ?? null
    const untilMs = parseTranscriptBoundaryMs(input.until) ?? null
    const candidateLimit = Math.max(limit * 8, 60)
    const queryContext = buildNormalizedQuery(graded, query)

    const fetchRows = (matchQuery: string): FtsSearchRow[] => db
      .prepare(
        `SELECT
          c.session_id,
          c.workspace_slug,
          COALESCE(s.title, c.session_id) AS title,
          COALESCE(s.archived, 0) AS archived,
          c.message_id,
          c.role,
          c.created_at,
          c.chunk_index,
          c.char_offset,
          c.content,
          bm25(transcript_chunks_fts) AS rank
        FROM transcript_chunks_fts
        JOIN transcript_chunks c ON c.id = transcript_chunks_fts.rowid
        LEFT JOIN indexed_sessions s ON s.session_id = c.session_id
        WHERE transcript_chunks_fts MATCH ?
          AND (? IS NULL OR c.workspace_slug = ?)
          AND (? IS NULL OR c.role = ?)
          AND (? = 1 OR COALESCE(s.archived, 0) = 0)
          AND (? IS NULL OR c.created_at >= ?)
          AND (? IS NULL OR c.created_at <= ?)
        ORDER BY rank ASC, c.created_at DESC
        LIMIT ?`,
      )
      .all(
        matchQuery,
        workspaceFilter,
        workspaceFilter,
        roleFilter,
        roleFilter,
        includeArchived ? 1 : 0,
        sinceMs,
        sinceMs,
        untilMs,
        untilMs,
        candidateLimit,
      ) as FtsSearchRow[]

    interface RankedGlobalHit {
      hit: TranscriptGlobalSearchHit
      tier: number
    }

    const bestByMessage = new Map<string, RankedGlobalHit>()
    const ingest = (row: FtsSearchRow, tier: number): void => {
      const meta = deps.getSessionMeta(row.session_id)
      const archived = meta?.archived === true || Boolean(Number(row.archived))
      if (!includeArchived && archived) return
      const workspace = deps.getWorkspaceBySlug(row.workspace_slug) ?? deps.getWorkspaceById(row.workspace_slug)
      const scored = scoreFtsRow(row, queryContext, tier === 1)
      const key = `${row.session_id}\u0000${row.message_id}`
      const existing = bestByMessage.get(key)
      if (existing) {
        if (tier > existing.tier) return
        if (tier === existing.tier && scored.score <= existing.hit.score) return
      }
      bestByMessage.set(key, {
        tier,
        hit: {
          sessionId: row.session_id,
          sessionTitle: meta?.title || row.title || row.session_id,
          workspaceId: workspace?.id ?? meta?.workspaceId ?? row.workspace_slug,
          workspaceSlug: workspace?.slug ?? row.workspace_slug,
          messageId: row.message_id,
          role: row.role === 'user' ? 'user' : 'assistant',
          snippet: scored.snippet,
          matchStart: scored.matchStart,
          matchLength: scored.matchLength,
          score: scored.score,
          archived,
          createdAt: Number(row.created_at) || 0,
          chunkIndex: Number(row.chunk_index) || 0,
          charOffset: Number(row.char_offset) || 0,
        },
      })
    }

    if (graded.strict) {
      for (const row of fetchRows(graded.strict)) ingest(row, 0)
    }
    if (bestByMessage.size < limit && graded.loose && graded.loose !== graded.strict) {
      for (const row of fetchRows(graded.loose)) ingest(row, 1)
    }

    return [...bestByMessage.values()]
      .sort((a, b) => a.tier - b.tier || b.hit.score - a.hit.score || b.hit.createdAt - a.hit.createdAt)
      .slice(0, limit)
      .map((entry) => entry.hit)
  } catch (error) {
    console.warn('[TranscriptIndex] 跨工作区 FTS5 检索失败:', error)
    return null
  } finally {
    lease.release()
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
    const lease = openTranscriptLease(probeDeps)
    lease.release()
    return {
      available: lease.fts5Supported,
      fts5Supported: lease.fts5Supported,
      exists: false,
      dbSizeBytes: 0,
      indexedSessions: 0,
      indexedChunks: 0,
      ...(workspaceSlug ? { workspaceIndexedSessions: 0, workspaceIndexedChunks: 0 } : {}),
      ...(lease.unavailableReason ? { unavailableReason: lease.unavailableReason } : {}),
    }
  }

  const lease = openTranscriptLease(deps)
  if (!lease.db) {
    return {
      available: false,
      fts5Supported: false,
      exists,
      dbSizeBytes,
      indexedSessions: 0,
      indexedChunks: 0,
      ...(workspaceSlug ? { workspaceIndexedSessions: 0, workspaceIndexedChunks: 0 } : {}),
      ...(lease.unavailableReason ? { unavailableReason: lease.unavailableReason } : {}),
    }
  }

  const db = lease.db
  try {
    const totalSessions = db
      .prepare('SELECT COUNT(*) AS count, MAX(updated_at) AS latest FROM indexed_sessions')
      .get() as CountRow | undefined
    const totalChunks = db
      .prepare('SELECT COUNT(*) AS count FROM transcript_chunks')
      .get() as CountRow | undefined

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
      schemaVersion: readSearchFtsSchemaVersion(db),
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
    lease.release()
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
    removeSqliteDatabaseFiles(deps.dbPath)
    clearFullSyncScopes(deps.dbPath)
    return getTranscriptIndexStatus(undefined, overrides)
  }

  if (!existsSync(deps.dbPath)) {
    clearFullSyncScopes(deps.dbPath, normalizeWorkspaceSlug(trimmedSlug, deps))
    return getTranscriptIndexStatus(trimmedSlug, overrides)
  }

  const lease = openTranscriptLease(deps)
  if (!lease.db) {
    // 损坏时直接删除派生缓存文件
    lease.release()
    removeSqliteDatabaseFiles(deps.dbPath)
    clearFullSyncScopes(deps.dbPath)
    return getTranscriptIndexStatus(trimmedSlug, overrides)
  }

  const db = lease.db
  try {
    const canonicalSlug = normalizeWorkspaceSlug(trimmedSlug, deps)
    db.exec('BEGIN')
    try {
      db.prepare('DELETE FROM transcript_chunks WHERE workspace_slug = ?').run(canonicalSlug)
      db.prepare('DELETE FROM indexed_sessions WHERE workspace_slug = ?').run(canonicalSlug)
      db.exec('COMMIT')
      clearFullSyncScopes(deps.dbPath, canonicalSlug)
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    }
  } catch {
    lease.release()
    removeSqliteDatabaseFiles(deps.dbPath)
    clearFullSyncScopes(deps.dbPath)
    return getTranscriptIndexStatus(trimmedSlug, overrides)
  } finally {
    lease.release()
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
  rememberExplicitDeps(overrides)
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

  let lease = openTranscriptLease(deps)
  if (!lease.db && existsSync(deps.dbPath)) {
    // 若磁盘缓存损坏，先清理再尝试重建
    removeSqliteDatabaseFiles(deps.dbPath)
    lease = openTranscriptLease(deps)
  }

  if (!lease.db) {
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
        ...(lease.unavailableReason ? { unavailableReason: lease.unavailableReason } : {}),
      },
    }
  }

  const db = lease.db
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
    clearFullSyncScopes(deps.dbPath, canonicalSlug)
    stats = syncWorkspaceWithDb(db, canonicalSlug, deps)
    markFullSyncDone(fullSyncScopeKey(deps.dbPath, `ws:${canonicalSlug}`))
  } finally {
    lease.release()
  }

  return {
    indexedSessions: stats.indexedSessions,
    indexedChunks: stats.indexedChunks,
    removedSessions: stats.removedSessions,
    durationMs: Date.now() - startedAt,
    status: getTranscriptIndexStatus(canonicalSlug, overrides),
  }
}

/**
 * 全量重建所有已知工作区的派生 Transcript FTS5 索引缓存。
 * 供数据管理设置页「重建会话索引」入口使用：逐个工作区清空并重新同步，返回聚合统计与全局状态。
 */
export function rebuildAllTranscriptIndex(
  overrides?: TranscriptIndexDeps,
): TranscriptIndexRebuildResult {
  const startedAt = Date.now()
  rememberExplicitDeps(overrides)
  const deps = resolveDeps(overrides)

  const slugs: string[] = []
  const seen = new Set<string>()
  for (const workspace of deps.listWorkspaces()) {
    const canonicalSlug = normalizeWorkspaceSlug(workspace.slug, deps)
    if (!canonicalSlug || seen.has(canonicalSlug)) continue
    seen.add(canonicalSlug)
    slugs.push(canonicalSlug)
  }

  let indexedSessions = 0
  let indexedChunks = 0
  let removedSessions = 0
  for (const slug of slugs) {
    const result = rebuildWorkspaceTranscriptIndex(slug, deps)
    indexedSessions += result.indexedSessions
    indexedChunks += result.indexedChunks
    removedSessions += result.removedSessions
    // 运行时不支持 FTS5 时后续工作区结果必然一致，直接停止避免重复探测
    if (!result.status.fts5Supported) break
  }

  // 清理已删除工作区或无工作区归属的孤儿索引行，保持全量重建后索引与当前工作区一致
  const cleanupLease = openTranscriptLease(deps)
  if (cleanupLease.db) {
    try {
      const db = cleanupLease.db
      const existingRows = db
        .prepare('SELECT DISTINCT workspace_slug FROM indexed_sessions')
        .all() as Array<{ workspace_slug?: string }>
      const orphanSlugs = existingRows
        .map((row) => row.workspace_slug ?? '')
        .filter((slug) => !seen.has(slug))
      if (orphanSlugs.length > 0) {
        db.exec('BEGIN')
        try {
          const deleteChunks = db.prepare('DELETE FROM transcript_chunks WHERE workspace_slug = ?')
          const deleteSessions = db.prepare('DELETE FROM indexed_sessions WHERE workspace_slug = ?')
          const countSessions = db.prepare('SELECT COUNT(*) AS count FROM indexed_sessions WHERE workspace_slug = ?')
          for (const orphanSlug of orphanSlugs) {
            const countRow = countSessions.get(orphanSlug) as CountRow | undefined
            removedSessions += Number(countRow?.count ?? 0)
            deleteChunks.run(orphanSlug)
            deleteSessions.run(orphanSlug)
          }
          db.exec('COMMIT')
        } catch (error) {
          try { db.exec('ROLLBACK') } catch { /* ignore */ }
          throw error
        }
      }
      clearFullSyncScopes(deps.dbPath)
    } finally {
      cleanupLease.release()
    }
  }

  return {
    indexedSessions,
    indexedChunks,
    removedSessions,
    durationMs: Date.now() - startedAt,
    status: getTranscriptIndexStatus(undefined, overrides),
  }
}

/** 测试可注入的脏会话同步依赖覆盖 */
let dirtySyncDepsOverride: TranscriptIndexDeps | null = null
/** 最近一次显式传入的检索依赖，供写时增量队列在测试/多实例场景复用 */
let lastExplicitDeps: TranscriptIndexDeps | null = null

function rememberExplicitDeps(overrides?: TranscriptIndexDeps): void {
  if (overrides) lastExplicitDeps = overrides
}

export function setTranscriptDirtySyncDepsForTesting(overrides: TranscriptIndexDeps | null): void {
  dirtySyncDepsOverride = overrides
  if (overrides) lastExplicitDeps = overrides
}

/**
 * 立即增量同步指定脏会话（供写时增量队列回调与测试直接调用）。
 */
export function syncTranscriptSessionsIncremental(
  sessionIds: string[],
  overrides?: TranscriptIndexDeps,
): { processedSessions: number; indexedChunks: number } | null {
  const ids = [...new Set(sessionIds.map((id) => id.trim()).filter((id) => id.length > 0))]
  if (ids.length === 0) return { processedSessions: 0, indexedChunks: 0 }

  const deps = resolveDeps(overrides)
  const lease = openTranscriptLease(deps)
  if (!lease.db) {
    console.warn('[TranscriptIndex] 脏会话增量同步不可用，索引保持惰性重建:', lease.unavailableReason)
    return null
  }
  try {
    return syncDirtySessionsWithDb(lease.db, ids, deps)
  } catch (error) {
    console.warn('[TranscriptIndex] 脏会话增量同步失败，等待下次全量校验恢复:', error)
    if (!deps.openDatabase) invalidateSearchFtsConnection(deps.dbPath)
    return null
  } finally {
    lease.release()
  }
}

// 写时增量队列的默认处理器：500ms 防抖后只同步发生变更的会话
registerTranscriptDirtyHandler((sessionIds) => {
  syncTranscriptSessionsIncremental(sessionIds, dirtySyncDepsOverride ?? lastExplicitDeps ?? undefined)
})
