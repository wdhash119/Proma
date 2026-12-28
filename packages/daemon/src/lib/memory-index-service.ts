/**
 * 记忆混合检索与派生小节索引服务（Memory v2 P2 §6.2）。
 *
 * 设计约束：
 * 1. 纯派生缓存：存储于 `<configDir>/cache/memory-index.sqlite`，绝不承载记忆真相，
 *    可随时删除、重建，损坏或缺少 FTS5 时自动降级回现有精确词法检索。
 * 2. 外部内容表 + 全套同步触发器（AFTER INSERT / DELETE / UPDATE）。
 * 3. 双重失效策略：
 *    - 订阅 `workspace-memory-change-watcher.ts` 变更后 300ms 防抖增量重索引；
 *    - 每次检索前轻量比对 `mtime_ms + size_bytes`，覆盖 watcher 未启动或外部离线编辑场景。
 * 4. 三路召回 + RRF 融合 + 1-hop 图谱扩展：
 *    - 路 1：现有 `searchMemory` 逐行精确词法（保障版本号、路径、符号精准命中）；
 *    - 路 2：FTS5 Markdown 小节分块检索（适配结构化经验块）；
 *    - 路 3：可选 Embedding 语义打分插槽（默认关闭、本地优先，绝不私自外发记忆正文）；
 *    - 融合：`score = Σ 1 / (60 + rank_i)`，命中附带 1-hop `linkedTargets`。
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { MemoryIndexStatus, MemorySearchResultItem } from '@proma/shared'
import { getConfigDir } from './config-paths'
import { extractLinkTargetsByKind, extractWikiLinks } from './memory-audit'
import {
  buildSymbolAnchorEdges,
  runLocalGraphDiffusion,
  type GraphDiffusionConfig,
  type GraphDiffusionSeed,
  type MemoryGraphChunkNode,
  type MemoryGraphEdge,
} from './memory-graph-diffusion'
import {
  GLOBAL_PROFILE_TARGET,
  PROJECT_INDEX_TARGET,
  getGlobalMemoryFilePath,
  listProjectThemeNames,
  peekWorkspaceMemoryDirectory,
  searchMemory,
} from './memory-service'
import {
  acquireSearchFtsConnection,
  buildCjkTokens,
  buildGradedFtsQuery,
  invalidateSearchFtsConnection,
  readSearchFtsSchemaVersion,
  removeSqliteDatabaseFiles,
  type FtsSqliteDatabase as TranscriptSqliteDatabase,
} from './search-fts-core'

const RRF_K = 60
const MAX_SECTION_CHUNK_CHARS = 3000
const WATCHER_REINDEX_DEBOUNCE_MS = 300
const SECTION_HEADING_RE = /^(#{2,3})\s+(.+?)\s*$/
/** 向量缓存 IN 查询的分批大小，避免超过 SQLite 绑定参数上限。 */
const EMBEDDING_CACHE_QUERY_BATCH = 400
/** 派生向量缓存最多保留的行数，超出后按最近更新时间淘汰最旧记录。 */
export const MEMORY_EMBEDDING_CACHE_MAX_ROWS = 20000

interface MemorySectionChunk {
  heading: string
  startLine: number
  content: string
  linkedTargets: string[]
}

export interface MemoryHybridSearchHit extends MemorySearchResultItem {
  heading?: string
  linkedTargets?: string[]
}

export interface MemoryIndexEmbeddingChunk {
  workspaceSlug: string
  target: string
  heading: string
  startLine: number
  content: string
}

export interface MemorySemanticScorerInput {
  query: string
  chunks: MemoryIndexEmbeddingChunk[]
}

export interface MemorySemanticScore {
  workspaceSlug: string
  target: string
  startLine: number
  score: number
}

export interface MemoryHybridSearchOptions {
  dbPath?: string
  openDatabase?: (dbPath: string) => TranscriptSqliteDatabase
  /** 可选语义打分器（默认关闭，仅在用户显式启用且已校验通道支持 Embedding 时注入）。 */
  semanticScorer?: (input: MemorySemanticScorerInput) => MemorySemanticScore[]
  /** 是否启用局部图扩散重排与二跳桥接物化（默认 true）。 */
  enableGraphDiffusion?: boolean
  /** 局部图扩散与 Hub 惩罚参数覆盖。 */
  diffusionConfig?: GraphDiffusionConfig
}

interface IndexedMemoryFileRow {
  file_key: string
  mtime_ms: number
  size_bytes: number
}

interface MemoryFtsRow {
  workspace_slug: string
  target: string
  heading: string
  start_line: number
  content: string
  linked_targets: string
  rank: number
}

interface MemoryGraphChunkRow {
  id: number
  workspace_slug: string
  target: string
  heading: string
  start_line: number
  content: string
  linked_targets: string
}

interface MemoryGraphEdgeRow {
  source_chunk_id: number
  target_file: string
  edge_kind: string
  weight: number
}

const pendingReindexTimers = new Map<string, ReturnType<typeof setTimeout>>()

function defaultMemoryIndexDbPath(): string {
  return join(getConfigDir(), 'cache', 'memory-index.sqlite')
}

/** 记忆索引 schema 版本：v1 起 tokens_cjk 同时写入 2-gram 与去重 1-gram */
const MEMORY_INDEX_SCHEMA_VERSION = 1

/** 旧版本缓存（例如仅含 2-gram 的索引）清空重建 */
function resetMemoryIndexSchema(db: TranscriptSqliteDatabase): void {
  db.exec(`
    DROP TRIGGER IF EXISTS memory_chunks_ai;
    DROP TRIGGER IF EXISTS memory_chunks_ad;
    DROP TRIGGER IF EXISTS memory_chunks_au;
    DROP TABLE IF EXISTS memory_chunks_fts;
    DROP TABLE IF EXISTS memory_chunks;
    DROP TABLE IF EXISTS indexed_memory_files;
    DROP TABLE IF EXISTS memory_graph_edges;
    DROP TABLE IF EXISTS memory_chunk_embeddings;
  `)
}

/** 记忆索引业务表初始化（连接打开、FTS5 探测与连接池由 search-fts-core 统一管理） */
function initializeMemoryIndexSchema(db: TranscriptSqliteDatabase): void {
  db.exec(`
      CREATE TABLE IF NOT EXISTS indexed_memory_files (
        file_key TEXT PRIMARY KEY,
        workspace_slug TEXT NOT NULL,
        target TEXT NOT NULL,
        file_path TEXT NOT NULL,
        mtime_ms INTEGER NOT NULL,
        size_bytes INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_indexed_memory_files_ws
        ON indexed_memory_files(workspace_slug);

      CREATE TABLE IF NOT EXISTS memory_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        file_key TEXT NOT NULL,
        workspace_slug TEXT NOT NULL,
        target TEXT NOT NULL,
        heading TEXT NOT NULL,
        start_line INTEGER NOT NULL,
        content TEXT NOT NULL,
        tokens_cjk TEXT NOT NULL,
        linked_targets TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memory_chunks_file_key
        ON memory_chunks(file_key);
      CREATE INDEX IF NOT EXISTS idx_memory_chunks_ws
        ON memory_chunks(workspace_slug);

      CREATE VIRTUAL TABLE IF NOT EXISTS memory_chunks_fts USING fts5(
        heading,
        content,
        tokens_cjk,
        content='memory_chunks',
        content_rowid='id',
        tokenize='unicode61 remove_diacritics 2'
      );

      CREATE TRIGGER IF NOT EXISTS memory_chunks_ai AFTER INSERT ON memory_chunks BEGIN
        INSERT INTO memory_chunks_fts(rowid, heading, content, tokens_cjk)
        VALUES (new.id, new.heading, new.content, new.tokens_cjk);
      END;

      CREATE TRIGGER IF NOT EXISTS memory_chunks_ad AFTER DELETE ON memory_chunks BEGIN
        INSERT INTO memory_chunks_fts(memory_chunks_fts, rowid, heading, content, tokens_cjk)
        VALUES ('delete', old.id, old.heading, old.content, old.tokens_cjk);
      END;

      CREATE TRIGGER IF NOT EXISTS memory_chunks_au AFTER UPDATE ON memory_chunks BEGIN
        INSERT INTO memory_chunks_fts(memory_chunks_fts, rowid, heading, content, tokens_cjk)
        VALUES ('delete', old.id, old.heading, old.content, old.tokens_cjk);
        INSERT INTO memory_chunks_fts(rowid, heading, content, tokens_cjk)
        VALUES (new.id, new.heading, new.content, new.tokens_cjk);
      END;

      CREATE TABLE IF NOT EXISTS memory_graph_edges (
        workspace_slug TEXT NOT NULL,
        source_chunk_id INTEGER NOT NULL,
        target_file TEXT NOT NULL,
        edge_kind TEXT NOT NULL,
        weight REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memory_graph_edges_ws
        ON memory_graph_edges(workspace_slug);
      CREATE INDEX IF NOT EXISTS idx_memory_graph_edges_src
        ON memory_graph_edges(source_chunk_id);

      CREATE TABLE IF NOT EXISTS memory_chunk_embeddings (
        model_id TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        dimensions INTEGER NOT NULL,
        vector_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (model_id, content_hash)
      );
      CREATE INDEX IF NOT EXISTS idx_memory_chunk_embeddings_model
        ON memory_chunk_embeddings(model_id);
    `)
}

interface MemoryIndexDbHandle {
  db: TranscriptSqliteDatabase
  release: () => void
}

function acquireReadyMemoryIndexDb(
  dbPath: string,
  openDatabase?: (path: string) => TranscriptSqliteDatabase,
): MemoryIndexDbHandle | null {
  const lease = acquireSearchFtsConnection({
    dbPath,
    ...(openDatabase ? { openDatabase } : {}),
    initialize: initializeMemoryIndexSchema,
    schemaVersion: MEMORY_INDEX_SCHEMA_VERSION,
    resetSchema: resetMemoryIndexSchema,
  })
  if (!lease.db) {
    console.warn('[MemoryIndex] 派生 FTS5 记忆索引不可用，自动降级为词法检索:', lease.unavailableReason)
    return null
  }
  return { db: lease.db, release: lease.release }
}

/**
 * 按 Markdown 二级/三级标题将记忆文件切分为结构化小节块，并提取 1-hop 双向链接目标。
 */
/** 在小节内容中定位与查询匹配度最高的行（优先正文事实行而非标题行），使 FTS 命中与词法命中对齐并便于 RRF 融合。 */
function locateMatchingLine(content: string, queryLower: string, tokens: string[]): { offset: number; text: string } {
  const lines = content.split('\n')
  let bestOffset = -1
  let bestText = ''
  let bestScore = -1

  for (let i = 0; i < lines.length; i += 1) {
    const text = (lines[i] ?? '').trim()
    if (!text) continue
    const lower = text.toLowerCase()
    let matchedTokens = 0
    for (const token of tokens) {
      if (lower.includes(token)) matchedTokens += 1
    }
    const exactPhrase = queryLower.length > 0 && lower.includes(queryLower)
    if (!exactPhrase && matchedTokens === 0) continue

    const isHeading = /^#{1,6}\s/.test(text)
    // 精确短语匹配加权最高，其次按命中词元数，同分时优先具体事实正文行而非标题行
    const score = (exactPhrase ? 100 : 0) + matchedTokens * 10 + (isHeading ? 0 : 1)
    if (score > bestScore) {
      bestScore = score
      bestOffset = i
      bestText = text
    }
  }

  if (bestOffset >= 0) {
    return { offset: bestOffset, text: bestText }
  }
  const firstIdx = lines.findIndex((line) => line.trim().length > 0)
  return {
    offset: firstIdx >= 0 ? firstIdx : 0,
    text: firstIdx >= 0 ? (lines[firstIdx] ?? '').trim() : '',
  }
}

export function splitMarkdownSections(content: string): MemorySectionChunk[] {
  const normalized = content.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  const chunks: MemorySectionChunk[] = []
  let currentHeading = ''
  let currentStartLine = 1
  let currentLines: string[] = []
  let inFence = false

  const flush = (): void => {
    const rawText = currentLines.join('\n').trim()
    if (!rawText) return
    const text = rawText.length > MAX_SECTION_CHUNK_CHARS
      ? `${rawText.slice(0, MAX_SECTION_CHUNK_CHARS - 1)}…`
      : rawText
    chunks.push({
      heading: currentHeading,
      startLine: currentStartLine,
      content: text,
      linkedTargets: extractWikiLinks(rawText),
    })
  }

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    const trimmed = line.trim()
    if (trimmed.startsWith('```')) {
      inFence = !inFence
      currentLines.push(line)
      continue
    }
    if (!inFence) {
      const headingMatch = trimmed.match(SECTION_HEADING_RE)
      if (headingMatch) {
        flush()
        currentHeading = headingMatch[2]!.trim()
        currentStartLine = i + 1
        currentLines = [line]
        continue
      }
    }
    if (currentLines.length === 0 && !trimmed) {
      currentStartLine = i + 2
      continue
    }
    currentLines.push(line)
  }
  flush()

  return chunks
}

interface ScopedMemoryFile {
  fileKey: string
  workspaceSlug: string
  target: string
  filePath: string
}

function collectScopedMemoryFiles(workspaceSlug?: string): ScopedMemoryFile[] {
  const files: ScopedMemoryFile[] = []
  const globalPath = getGlobalMemoryFilePath()
  if (existsSync(globalPath)) {
    files.push({
      fileKey: `global:${GLOBAL_PROFILE_TARGET}`,
      workspaceSlug: '',
      target: GLOBAL_PROFILE_TARGET,
      filePath: globalPath,
    })
  }

  const slug = workspaceSlug?.trim()
  if (slug) {
    const projectDir = peekWorkspaceMemoryDirectory(slug)
    const indexPath = join(projectDir, PROJECT_INDEX_TARGET)
    if (existsSync(indexPath)) {
      files.push({
        fileKey: `ws:${slug}:${PROJECT_INDEX_TARGET}`,
        workspaceSlug: slug,
        target: PROJECT_INDEX_TARGET,
        filePath: indexPath,
      })
    }
    for (const theme of listProjectThemeNames(projectDir)) {
      const themePath = join(projectDir, theme)
      if (existsSync(themePath)) {
        files.push({
          fileKey: `ws:${slug}:${theme}`,
          workspaceSlug: slug,
          target: theme,
          filePath: themePath,
        })
      }
    }
  }

  return files
}

function syncScopedFilesWithDb(
  db: TranscriptSqliteDatabase,
  workspaceSlug?: string,
): void {
  const slug = workspaceSlug?.trim() ?? ''
  const files = collectScopedMemoryFiles(slug || undefined)
  const activeKeys = new Set(files.map((f) => f.fileKey))

  const existingRows = db
    .prepare(
      slug
        ? 'SELECT file_key, mtime_ms, size_bytes FROM indexed_memory_files WHERE workspace_slug = ? OR workspace_slug = ?'
        : 'SELECT file_key, mtime_ms, size_bytes FROM indexed_memory_files WHERE workspace_slug = ?',
    )
    .all(...(slug ? ['', slug] : [''])) as IndexedMemoryFileRow[]

  const existingMap = new Map<string, IndexedMemoryFileRow>()
  for (const row of existingRows) existingMap.set(row.file_key, row)

  const deleteEdgesByFileStmt = db.prepare(
    'DELETE FROM memory_graph_edges WHERE source_chunk_id IN (SELECT id FROM memory_chunks WHERE file_key = ?)',
  )
  const deleteChunksStmt = db.prepare('DELETE FROM memory_chunks WHERE file_key = ?')
  const deleteFileStmt = db.prepare('DELETE FROM indexed_memory_files WHERE file_key = ?')
  const insertChunkStmt = db.prepare(
    `INSERT INTO memory_chunks
      (file_key, workspace_slug, target, heading, start_line, content, tokens_cjk, linked_targets)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const selectFileChunksStmt = db.prepare(
    'SELECT id, target, content FROM memory_chunks WHERE file_key = ?',
  )
  const insertEdgeStmt = db.prepare(
    `INSERT INTO memory_graph_edges
      (workspace_slug, source_chunk_id, target_file, edge_kind, weight)
     VALUES (?, ?, ?, ?, ?)`,
  )
  const upsertFileStmt = db.prepare(
    `INSERT INTO indexed_memory_files
      (file_key, workspace_slug, target, file_path, mtime_ms, size_bytes, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(file_key) DO UPDATE SET
      mtime_ms = excluded.mtime_ms,
      size_bytes = excluded.size_bytes,
      updated_at = excluded.updated_at`,
  )

  const insertChunkEdges = (ws: string, sourceChunkId: number, selfTarget: string, chunkContent: string): void => {
    if (!ws) return
    const selfLower = selfTarget.toLowerCase()
    const { wikilinks, markdownLinks } = extractLinkTargetsByKind(chunkContent)
    const seenTargets = new Set<string>()
    // 显式双向链接优先，权重高于普通 Markdown 索引式链接。
    for (const targetFile of wikilinks) {
      const key = targetFile.toLowerCase()
      if (key === selfLower || seenTargets.has(key)) continue
      seenTargets.add(key)
      insertEdgeStmt.run(ws, sourceChunkId, targetFile, 'wikilink', 1.0)
    }
    for (const targetFile of markdownLinks) {
      const key = targetFile.toLowerCase()
      if (key === selfLower || seenTargets.has(key)) continue
      seenTargets.add(key)
      insertEdgeStmt.run(ws, sourceChunkId, targetFile, 'mdlink', 0.85)
    }
  }

  // 清理已删除或已归档的文件索引
  for (const existing of existingRows) {
    if (!activeKeys.has(existing.file_key)) {
      db.exec('BEGIN')
      try {
        deleteEdgesByFileStmt.run(existing.file_key)
        deleteChunksStmt.run(existing.file_key)
        deleteFileStmt.run(existing.file_key)
        db.exec('COMMIT')
      } catch (error) {
        try { db.exec('ROLLBACK') } catch { /* ignore */ }
        throw error
      }
    }
  }

  // 增量同步 mtime/size 发生变化的记忆文件
  for (const file of files) {
    let mtimeMs = 0
    let sizeBytes = 0
    try {
      const stat = statSync(file.filePath)
      mtimeMs = Math.floor(stat.mtimeMs)
      sizeBytes = stat.size
    } catch {
      continue
    }

    const prev = existingMap.get(file.fileKey)
    if (prev && prev.mtime_ms === mtimeMs && prev.size_bytes === sizeBytes) {
      continue
    }

    let content = ''
    try {
      content = readFileSync(file.filePath, 'utf-8')
    } catch {
      continue
    }

    const chunks = splitMarkdownSections(content)
    const now = Date.now()

    db.exec('BEGIN')
    try {
      deleteEdgesByFileStmt.run(file.fileKey)
      deleteChunksStmt.run(file.fileKey)
      for (const chunk of chunks) {
        const cjk = buildCjkTokens(`${chunk.heading} ${chunk.content}`)
        insertChunkStmt.run(
          file.fileKey,
          file.workspaceSlug,
          file.target,
          chunk.heading,
          chunk.startLine,
          chunk.content,
          cjk,
          JSON.stringify(chunk.linkedTargets),
        )
      }
      if (file.workspaceSlug) {
        const insertedChunks = selectFileChunksStmt.all(file.fileKey) as Array<{
          id: number
          target: string
          content: string
        }>
        for (const row of insertedChunks) {
          insertChunkEdges(file.workspaceSlug, Number(row.id), row.target, row.content)
        }
      }
      upsertFileStmt.run(
        file.fileKey,
        file.workspaceSlug,
        file.target,
        file.filePath,
        mtimeMs,
        sizeBytes,
        now,
      )
      db.exec('COMMIT')
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    }
  }

  // 兼容旧版缓存平滑升级：若工作区已有分块但尚无图谱边记录，则一次性回填边表
  if (slug) {
    const edgeCountRow = db
      .prepare('SELECT COUNT(*) AS cnt FROM memory_graph_edges WHERE workspace_slug = ?')
      .get(slug) as { cnt?: number } | undefined
    if (Number(edgeCountRow?.cnt ?? 0) === 0) {
      const wsChunks = db
        .prepare('SELECT id, target, content FROM memory_chunks WHERE workspace_slug = ?')
        .all(slug) as Array<{ id: number; target: string; content: string }>
      if (wsChunks.length > 0) {
        db.exec('BEGIN')
        try {
          for (const row of wsChunks) {
            insertChunkEdges(slug, Number(row.id), row.target, row.content)
          }
          db.exec('COMMIT')
        } catch (error) {
          try { db.exec('ROLLBACK') } catch { /* ignore */ }
          throw error
        }
      }
    }
    // 清理由已删除/改名目标文件或已移除源小节造成的残留边，避免图谱噪声累积
    try {
      db.prepare(
        `DELETE FROM memory_graph_edges
         WHERE workspace_slug = ?
           AND (
             NOT EXISTS (
               SELECT 1 FROM memory_chunks c
               WHERE c.workspace_slug = memory_graph_edges.workspace_slug
                 AND lower(c.target) = lower(memory_graph_edges.target_file)
             )
             OR NOT EXISTS (
               SELECT 1 FROM memory_chunks c WHERE c.id = memory_graph_edges.source_chunk_id
             )
           )`,
      ).run(slug)
    } catch {
      // 派生边表清理失败不影响主检索流程
    }
  }
}

function buildTargetLinkMap(workspaceSlug?: string): Map<string, string[]> {
  const linkMap = new Map<string, string[]>()
  const slug = workspaceSlug?.trim()
  if (!slug) return linkMap
  const projectDir = peekWorkspaceMemoryDirectory(slug)
  for (const theme of listProjectThemeNames(projectDir)) {
    const filePath = join(projectDir, theme)
    if (!existsSync(filePath)) continue
    try {
      const links = extractWikiLinks(readFileSync(filePath, 'utf-8')).filter(
        (target) => target.toLowerCase() !== theme.toLowerCase(),
      )
      if (links.length > 0) linkMap.set(theme, links)
    } catch {
      // ignore read failure
    }
  }
  return linkMap
}

/**
 * 三路混合记忆检索 + RRF 融合 + 1-hop 双向链接扩展。
 * 当 FTS5 不可用或派生索引损坏时，自动无缝降级为精确词法检索 + 1-hop 链接扩展。
 */
export function searchMemoryHybrid(
  query: string,
  workspaceSlug?: string,
  limit = 20,
  options?: MemoryHybridSearchOptions,
): MemoryHybridSearchHit[] {
  const trimmed = query.trim()
  if (!trimmed) return []
  const maxHits = Math.min(Math.max(1, Number.isFinite(limit) ? Math.floor(limit) : 20), 50)
  const slug = workspaceSlug?.trim() || undefined

  // 路 1：精确词法检索（保留版本号、路径、符号的高精度命中）
  const lexicalHits = searchMemory(trimmed, slug, maxHits * 2)

  // 路 2：FTS5 小节检索 + 局部图谱快照读取（自动惰性比对 mtime/size；失败则自动降级为空数组）
  const ftsHits: Array<{
    workspaceSlug: string
    target: string
    heading: string
    line: number
    text: string
    linkedTargets: string[]
  }> = []
  let graphChunkRows: MemoryGraphChunkRow[] = []
  let semanticChunkRows: MemoryGraphChunkRow[] = []
  let graphEdgeRows: MemoryGraphEdgeRow[] = []
  const shouldDiffuse = Boolean(slug) && options?.enableGraphDiffusion !== false
  const hasSemanticScorer = typeof options?.semanticScorer === 'function'

  const graded = buildGradedFtsQuery(trimmed)
  const hasMatchQuery = Boolean(graded.strict || graded.loose)
  const normalizedQuery = [...graded.parsed.terms, ...graded.parsed.phrases].join(' ').trim() || trimmed
  const queryLower = normalizedQuery.toLowerCase()
  const queryTokens = queryLower.split(/[\s,，。；;、]+/).filter((token) => token.length > 0)
  const dbPath = options?.dbPath ?? defaultMemoryIndexDbPath()
  if (hasMatchQuery || hasSemanticScorer) {
    const handle = acquireReadyMemoryIndexDb(dbPath, options?.openDatabase)
    if (handle) {
      const db = handle.db
      try {
        syncScopedFilesWithDb(db, slug)
        if (hasMatchQuery) {
          const selectSql = slug
            ? `SELECT c.workspace_slug, c.target, c.heading, c.start_line, c.content, c.linked_targets, bm25(memory_chunks_fts) AS rank
               FROM memory_chunks_fts
               JOIN memory_chunks c ON c.id = memory_chunks_fts.rowid
               WHERE memory_chunks_fts MATCH ?
                 AND (c.workspace_slug = '' OR c.workspace_slug = ?)
               ORDER BY rank ASC
               LIMIT ?`
            : `SELECT c.workspace_slug, c.target, c.heading, c.start_line, c.content, c.linked_targets, bm25(memory_chunks_fts) AS rank
               FROM memory_chunks_fts
               JOIN memory_chunks c ON c.id = memory_chunks_fts.rowid
               WHERE memory_chunks_fts MATCH ?
                 AND c.workspace_slug = ''
               ORDER BY rank ASC
               LIMIT ?`
          const ftsRows: MemoryFtsRow[] = []
          const seenChunkKeys = new Set<string>()
          const runFtsQuery = (matchQuery: string): void => {
            const rows = db
              .prepare(selectSql)
              .all(...(slug ? [matchQuery, slug, maxHits * 2] : [matchQuery, maxHits * 2])) as MemoryFtsRow[]
            for (const row of rows) {
              const key = `${row.workspace_slug}\u0000${row.target}\u0000${row.start_line}\u0000${row.heading}`
              if (seenChunkKeys.has(key)) continue
              seenChunkKeys.add(key)
              ftsRows.push(row)
            }
          }
          // 先严格 AND，命中不足时补宽松 OR，保持与 Transcript 底座一致的分级策略
          if (graded.strict) runFtsQuery(graded.strict)
          if (ftsRows.length < maxHits * 2 && graded.loose && graded.loose !== graded.strict) {
            runFtsQuery(graded.loose)
          }

          for (const row of ftsRows) {
            let linkedTargets: string[] = []
            try {
              const parsed = JSON.parse(row.linked_targets) as unknown
              if (Array.isArray(parsed)) {
                linkedTargets = parsed.filter((item): item is string => typeof item === 'string')
              }
            } catch {
              // ignore malformed JSON
            }
            const located = locateMatchingLine(row.content, queryLower, queryTokens)
            const line = (Number(row.start_line) || 1) + located.offset
            ftsHits.push({
              workspaceSlug: row.workspace_slug,
              target: row.target,
              heading: row.heading,
              line,
              text: (located.text || row.heading).slice(0, 300),
              linkedTargets,
            })
          }
        }

        if (hasSemanticScorer) {
          semanticChunkRows = db
            .prepare(
              slug
                ? `SELECT id, workspace_slug, target, heading, start_line, content, linked_targets
                   FROM memory_chunks
                   WHERE workspace_slug = '' OR workspace_slug = ?
                   ORDER BY target ASC, start_line ASC`
                : `SELECT id, workspace_slug, target, heading, start_line, content, linked_targets
                   FROM memory_chunks
                   WHERE workspace_slug = ''
                   ORDER BY target ASC, start_line ASC`,
            )
            .all(...(slug ? [slug] : [])) as MemoryGraphChunkRow[]
        }

        if (shouldDiffuse && slug) {
          graphChunkRows = hasSemanticScorer
            ? semanticChunkRows.filter((row) => row.workspace_slug === slug)
            : (db
                .prepare(
                  `SELECT id, workspace_slug, target, heading, start_line, content, linked_targets
                   FROM memory_chunks
                   WHERE workspace_slug = ?
                   ORDER BY target ASC, start_line ASC`,
                )
                .all(slug) as MemoryGraphChunkRow[])
          graphEdgeRows = db
            .prepare(
              `SELECT source_chunk_id, target_file, edge_kind, weight
               FROM memory_graph_edges
               WHERE workspace_slug = ?`,
            )
            .all(slug) as MemoryGraphEdgeRow[]
        }
      } catch (error) {
        // 索引损坏/被外部删除时失效池化连接，下次调用重新探测并建表。
        if (!options?.openDatabase) invalidateSearchFtsConnection(dbPath)
        graphChunkRows = []
        semanticChunkRows = []
        graphEdgeRows = []
        console.warn('[MemoryIndex] FTS5 小节检索异常，自动降级为词法检索:', error)
      } finally {
        handle.release()
      }
    }
  }

  // 1-hop 双向链接映射（确保降级路径同样支持关联主题提示）；无命中时跳过读取全部主题文件。
  const linkMap = (lexicalHits.length > 0 || ftsHits.length > 0 || hasSemanticScorer)
    ? buildTargetLinkMap(slug)
    : new Map<string, string[]>()

  const workspaceProjectName = slug
    ? lexicalHits.find((h) => h.workspaceSlug === slug && h.projectName)?.projectName
    : undefined

  // RRF 融合：Σ 1 / (60 + rank_i)
  const fused = new Map<string, MemoryHybridSearchHit & { rrf: number }>()
  const makeKey = (ws: string | undefined, target: string, line: number): string =>
    `${ws ?? ''}\u0000${target}\u0000${line}`

  lexicalHits.forEach((hit, idx) => {
    const key = makeKey(hit.workspaceSlug, hit.target, hit.line)
    const rrfDelta = 1 / (RRF_K + idx + 1)
    const links = linkMap.get(hit.target)
    fused.set(key, {
      ...hit,
      ...(links?.length ? { linkedTargets: links } : {}),
      rrf: rrfDelta,
    })
  })

  ftsHits.forEach((hit, idx) => {
    const ws = hit.workspaceSlug || undefined
    const key = makeKey(ws, hit.target, hit.line)
    const rrfDelta = 1 / (RRF_K + idx + 1)
    const existing = fused.get(key)
    const links = hit.linkedTargets.length > 0 ? hit.linkedTargets : linkMap.get(hit.target)
    if (existing) {
      existing.rrf += rrfDelta
      if (hit.heading && !existing.heading) existing.heading = hit.heading
      if (links?.length && !existing.linkedTargets?.length) existing.linkedTargets = links
    } else {
      fused.set(key, {
        source: ws ? `项目记忆/${hit.target}` : '全局画像',
        target: hit.target,
        line: hit.line,
        text: hit.text,
        score: Number((rrfDelta * 100).toFixed(4)),
        ...(ws ? { workspaceSlug: ws } : {}),
        ...(ws && workspaceProjectName ? { projectName: workspaceProjectName } : {}),
        ...(hit.heading ? { heading: hit.heading } : {}),
        ...(links?.length ? { linkedTargets: links } : {}),
        rrf: rrfDelta,
      })
    }
  })

  // 路 3：可选本地 Embedding 语义打分器（默认不触发；支持零词法重叠语义召回并作为图扩散种子）
  if (options?.semanticScorer) {
    try {
      const candidateLookup = new Map<string, {
        workspaceSlug: string
        target: string
        heading: string
        startLine: number
        content: string
        linkedTargets: string[]
      }>()
      const semanticCandidates: MemoryIndexEmbeddingChunk[] = []
      const sourceRows = semanticChunkRows.length > 0 ? semanticChunkRows : []
      for (const row of sourceRows) {
        const startLine = Number(row.start_line) || 1
        const key = makeKey(row.workspace_slug || undefined, row.target, startLine)
        if (candidateLookup.has(key)) continue
        let linkedTargets: string[] = []
        try {
          const parsed = JSON.parse(row.linked_targets) as unknown
          if (Array.isArray(parsed)) {
            linkedTargets = parsed.filter((item): item is string => typeof item === 'string')
          }
        } catch {
          // ignore malformed JSON
        }
        candidateLookup.set(key, {
          workspaceSlug: row.workspace_slug,
          target: row.target,
          heading: row.heading,
          startLine,
          content: row.content,
          linkedTargets,
        })
        semanticCandidates.push({
          workspaceSlug: row.workspace_slug,
          target: row.target,
          heading: row.heading,
          startLine,
          content: row.content,
        })
      }
      if (semanticCandidates.length === 0 && ftsHits.length > 0) {
        for (const h of ftsHits) {
          const key = makeKey(h.workspaceSlug || undefined, h.target, h.line)
          if (candidateLookup.has(key)) continue
          candidateLookup.set(key, {
            workspaceSlug: h.workspaceSlug,
            target: h.target,
            heading: h.heading,
            startLine: h.line,
            content: h.text,
            linkedTargets: h.linkedTargets,
          })
          semanticCandidates.push({
            workspaceSlug: h.workspaceSlug,
            target: h.target,
            heading: h.heading,
            startLine: h.line,
            content: h.text,
          })
        }
      }
      if (semanticCandidates.length > 0) {
        const semanticScores = options.semanticScorer({
          query: trimmed,
          chunks: semanticCandidates,
        })
        semanticScores
          .filter((item) => Number.isFinite(item.score) && item.score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, maxHits * 2)
          .forEach((item, idx) => {
            const ws = item.workspaceSlug || undefined
            const key = makeKey(ws, item.target, item.startLine)
            const rrfDelta = 1 / (RRF_K + idx + 1)
            const existing = fused.get(key)
            if (existing) {
              existing.rrf += rrfDelta
              return
            }
            const candidate = candidateLookup.get(key)
            if (!candidate) return
            const links = candidate.linkedTargets.length > 0 ? candidate.linkedTargets : linkMap.get(candidate.target)
            fused.set(key, {
              source: ws ? `项目记忆/${candidate.target}` : '全局画像',
              target: candidate.target,
              line: candidate.startLine,
              text: candidate.content.replace(/\s*\n+\s*/g, ' ').trim().slice(0, 300),
              score: Number((rrfDelta * 100).toFixed(4)),
              ...(ws ? { workspaceSlug: ws } : {}),
              ...(ws && workspaceProjectName ? { projectName: workspaceProjectName } : {}),
              ...(candidate.heading ? { heading: candidate.heading } : {}),
              ...(links?.length ? { linkedTargets: links } : {}),
              rrf: rrfDelta,
            })
          })
      }
    } catch (error) {
      console.warn('[MemoryIndex] 可选语义检索异常，已忽略该路:', error)
    }
  }

  // 局部图扩散重排 + Hub 惩罚二跳桥接物化（仅在工作区派生图谱可用时触发，异常自动回退纯 RRF）
  if (shouldDiffuse && slug && graphChunkRows.length > 0 && fused.size > 0) {
    try {
      const nodes: MemoryGraphChunkNode[] = []
      const chunksByTarget = new Map<string, MemoryGraphChunkNode[]>()
      const nodeById = new Map<number, MemoryGraphChunkNode>()

      for (const row of graphChunkRows) {
        let linkedTargets: string[] = []
        try {
          const parsed = JSON.parse(row.linked_targets) as unknown
          if (Array.isArray(parsed)) {
            linkedTargets = parsed.filter((item): item is string => typeof item === 'string')
          }
        } catch {
          // ignore malformed JSON
        }
        const node: MemoryGraphChunkNode = {
          id: Number(row.id),
          workspaceSlug: row.workspace_slug,
          target: row.target,
          heading: row.heading,
          startLine: Number(row.start_line) || 1,
          content: row.content,
          linkedTargets,
        }
        nodes.push(node)
        nodeById.set(node.id, node)
        const key = node.target.toLowerCase()
        const list = chunksByTarget.get(key) ?? []
        list.push(node)
        chunksByTarget.set(key, list)
      }

      const graphEdges: MemoryGraphEdge[] = []
      for (const edgeRow of graphEdgeRows) {
        const targetNodes = chunksByTarget.get(edgeRow.target_file.toLowerCase())
        if (!targetNodes || targetNodes.length === 0) continue
        const edgeKind: MemoryGraphEdge['kind'] = edgeRow.edge_kind === 'mdlink' ? 'mdlink' : 'wikilink'
        for (const dst of targetNodes) {
          graphEdges.push({
            sourceChunkId: Number(edgeRow.source_chunk_id),
            targetChunkId: dst.id,
            weight: Number(edgeRow.weight) || 1.0,
            kind: edgeKind,
          })
        }
      }
      for (const list of chunksByTarget.values()) {
        for (let i = 0; i + 1 < list.length; i += 1) {
          graphEdges.push({
            sourceChunkId: list[i]!.id,
            targetChunkId: list[i + 1]!.id,
            weight: 0.45,
            kind: 'same_file',
          })
        }
      }
      // 阶段 2：DF 有界稀疏技术符号锚点边（无 [[wikilink]] 时仍可跨主题桥接，自动拒斥泛化符号）
      graphEdges.push(
        ...buildSymbolAnchorEdges(nodes, {
          excludedTargets: options?.diffusionConfig?.excludedBridgeTargets,
        }),
      )

      const resolveChunkId = (hit: MemoryHybridSearchHit): number | undefined => {
        if (hit.workspaceSlug !== slug) return undefined
        const list = chunksByTarget.get(hit.target.toLowerCase())
        if (!list || list.length === 0) return undefined
        let matched = list[0]!
        for (const chunk of list) {
          if (chunk.startLine <= hit.line) matched = chunk
          else break
        }
        return matched.id
      }

      const seedScoreByChunk = new Map<number, number>()
      const hitChunkMap = new Map<string, number>()
      let maxRrf = 0
      for (const [key, hit] of fused.entries()) {
        if (hit.rrf > maxRrf) maxRrf = hit.rrf
        const chunkId = resolveChunkId(hit)
        if (chunkId !== undefined) {
          hitChunkMap.set(key, chunkId)
          const prev = seedScoreByChunk.get(chunkId) ?? 0
          if (hit.rrf > prev) seedScoreByChunk.set(chunkId, hit.rrf)
        }
      }

      const seeds: GraphDiffusionSeed[] = [...seedScoreByChunk.entries()].map(([chunkId, seedScore]) => ({
        chunkId,
        seedScore,
      }))

      if (seeds.length > 0 && maxRrf > 0) {
        const diffusion = runLocalGraphDiffusion(nodes, graphEdges, seeds, options?.diffusionConfig)
        let maxPrimaryFinal = 0
        for (const ps of diffusion.primaryScores.values()) {
          if (ps.finalScore > maxPrimaryFinal) maxPrimaryFinal = ps.finalScore
        }

        // 同小节多行命中按 RRF 排序并做轻度多样性衰减，避免单一枢纽小节挤占 Top-3
        const sortedEntries = [...fused.entries()].sort(
          (a, b) => b[1].rrf - a[1].rrf || b[1].score - a[1].score || a[1].line - b[1].line,
        )
        const seenPerChunk = new Map<number, number>()
        const chunkBestRankScore = new Map<number, number>()
        const primaryTargets = new Set<string>()
        const ranked: Array<{ item: MemoryHybridSearchHit; rankScore: number }> = []

        for (const [key, entry] of sortedEntries) {
          const { rrf, ...rest } = entry
          const chunkId = hitChunkMap.get(key)
          const normRrf = rrf / maxRrf
          let rankScore = normRrf

          if (chunkId !== undefined) {
            const ps = diffusion.primaryScores.get(chunkId)
            const dupIdx = seenPerChunk.get(chunkId) ?? 0
            seenPerChunk.set(chunkId, dupIdx + 1)
            const diversityDecay = Math.pow(0.7, dupIdx)
            if (ps) {
              const normDiffused = maxPrimaryFinal > 0 ? ps.finalScore / maxPrimaryFinal : 0
              rankScore = (normRrf * 0.45 * ps.hubFactor * ps.indexFactor + normDiffused * 0.55) * diversityDecay
            } else {
              rankScore = normRrf * diversityDecay
            }
            const prevBest = chunkBestRankScore.get(chunkId) ?? 0
            if (rankScore > prevBest) chunkBestRankScore.set(chunkId, rankScore)
          }

          primaryTargets.add(rest.target.toLowerCase())
          ranked.push({
            item: {
              ...rest,
              matchRole: 'primary',
              score: Number((rankScore * 100).toFixed(4)),
            },
            rankScore,
          })
        }

        // 物化 Hub 惩罚二跳桥接小节（仅补充尚未出现在主命中中的主题小节）
        for (const bridge of diffusion.bridges) {
          const node = nodeById.get(bridge.chunkId)
          if (!node) continue
          if (primaryTargets.has(node.target.toLowerCase())) continue
          const [cA, cB] = bridge.bridgedChunkIds
          const scoreA = chunkBestRankScore.get(cA) ?? 0.5
          const scoreB = chunkBestRankScore.get(cB) ?? 0.5
          const bridgeRankScore = Math.min(scoreA, scoreB) * 0.85
          const links = node.linkedTargets.length > 0 ? node.linkedTargets : linkMap.get(node.target)
          ranked.push({
            item: {
              source: `项目记忆/${node.target}`,
              target: node.target,
              line: node.startLine,
              text: node.content.replace(/\s*\n+\s*/g, ' ').trim().slice(0, 300),
              score: Number((bridgeRankScore * 100).toFixed(4)),
              workspaceSlug: slug,
              ...(workspaceProjectName ? { projectName: workspaceProjectName } : {}),
              ...(node.heading ? { heading: node.heading } : {}),
              ...(links?.length ? { linkedTargets: links } : {}),
              matchRole: 'bridge',
              bridgedTargets: bridge.bridgedTargets,
            },
            rankScore: bridgeRankScore,
          })
        }

        return ranked
          .sort((a, b) => b.rankScore - a.rankScore || a.item.line - b.item.line)
          .slice(0, maxHits)
          .map((entry) => entry.item)
      }
    } catch (error) {
      console.warn('[MemoryIndex] 局部图扩散重排异常，自动回退纯 RRF 排序:', error)
    }
  }

  return [...fused.values()]
    .sort((a, b) => b.rrf - a.rrf || b.score - a.score || a.line - b.line)
    .slice(0, maxHits)
    .map(({ rrf, ...rest }) => ({
      ...rest,
      score: Number((rrf * 100).toFixed(4)),
    }))
}

/**
 * 供 `workspace-memory-change-watcher.ts` 订阅调用的防抖（300ms）增量重索引。
 */
export function scheduleWorkspaceMemoryReindex(workspaceSlug: string, dbPath?: string): void {
  const slug = workspaceSlug.trim()
  if (!slug) return
  const prev = pendingReindexTimers.get(slug)
  if (prev) clearTimeout(prev)
  const timer = setTimeout(() => {
    pendingReindexTimers.delete(slug)
    const handle = acquireReadyMemoryIndexDb(dbPath ?? defaultMemoryIndexDbPath())
    if (!handle) return
    try {
      syncScopedFilesWithDb(handle.db, slug)
    } catch (error) {
      console.warn(`[MemoryIndex] 工作区 ${slug} 后台增量重索引失败:`, error)
    } finally {
      handle.release()
    }
  }, WATCHER_REINDEX_DEBOUNCE_MS)
  timer.unref?.()
  pendingReindexTimers.set(slug, timer)
}

/**
 * 清空派生记忆索引缓存文件（不触碰任何 Markdown 记忆真相）。
 */
export function clearMemoryIndex(dbPath?: string): void {
  const targetPath = dbPath ?? defaultMemoryIndexDbPath()
  removeSqliteDatabaseFiles(targetPath)
}

/** 计算 SQLite 缓存文件（含 WAL/SHM 附属文件）占用字节数 */
function getMemoryIndexDbSizeBytes(dbPath: string): number {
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

/** 记忆索引健康态只读诊断的依赖注入选项 */
export interface MemoryIndexStatusOptions {
  dbPath?: string
  openDatabase?: (dbPath: string) => TranscriptSqliteDatabase
}

/**
 * 只读诊断派生记忆 FTS5 索引缓存状态。
 * 缓存文件不存在时仅用内存库探测 FTS5 能力，不创建空缓存文件，不触发同步。
 */
export function getMemoryIndexStatus(options?: MemoryIndexStatusOptions): MemoryIndexStatus {
  const dbPath = options?.dbPath ?? defaultMemoryIndexDbPath()
  const exists = existsSync(dbPath)
  const dbSizeBytes = getMemoryIndexDbSizeBytes(dbPath)
  const openDatabase = options?.openDatabase

  const lease = acquireSearchFtsConnection({
    dbPath: exists ? dbPath : ':memory:',
    ...(openDatabase ? { openDatabase } : {}),
    initialize: initializeMemoryIndexSchema,
    schemaVersion: MEMORY_INDEX_SCHEMA_VERSION,
    resetSchema: resetMemoryIndexSchema,
  })
  if (!lease.db) {
    return {
      available: false,
      fts5Supported: false,
      exists,
      dbSizeBytes,
      indexedChunks: 0,
      indexedFiles: 0,
      ...(lease.unavailableReason ? { unavailableReason: lease.unavailableReason } : {}),
    }
  }

  const db = lease.db
  try {
    const chunkRow = db.prepare('SELECT COUNT(*) AS count FROM memory_chunks').get() as { count?: number } | undefined
    const fileRow = db
      .prepare('SELECT COUNT(*) AS count, MAX(updated_at) AS latest FROM indexed_memory_files')
      .get() as { count?: number; latest?: number } | undefined
    return {
      available: true,
      fts5Supported: true,
      exists,
      dbSizeBytes: exists ? getMemoryIndexDbSizeBytes(dbPath) : 0,
      indexedChunks: Number(chunkRow?.count ?? 0),
      indexedFiles: Number(fileRow?.count ?? 0),
      ...(exists ? { schemaVersion: readSearchFtsSchemaVersion(db) } : {}),
      ...(typeof fileRow?.latest === 'number' ? { lastUpdatedAt: fileRow.latest } : {}),
    }
  } catch (error) {
    return {
      available: false,
      fts5Supported: false,
      exists,
      dbSizeBytes,
      indexedChunks: 0,
      indexedFiles: 0,
      unavailableReason: error instanceof Error ? error.message : String(error),
    }
  } finally {
    lease.release()
  }
}

/**
 * 同步并返回当前作用域内的全部已分块记忆小节，供可选本地 Embedding 语义路计算向量。
 */
export function listMemoryChunksForEmbedding(
  workspaceSlug?: string,
  options?: { dbPath?: string; openDatabase?: (dbPath: string) => TranscriptSqliteDatabase },
): MemoryIndexEmbeddingChunk[] {
  const slug = workspaceSlug?.trim() || undefined
  const dbPath = options?.dbPath ?? defaultMemoryIndexDbPath()
  const handle = acquireReadyMemoryIndexDb(dbPath, options?.openDatabase)
  if (!handle) return []
  const db = handle.db
  try {
    syncScopedFilesWithDb(db, slug)
    const rows = db
      .prepare(
        slug
          ? `SELECT workspace_slug, target, heading, start_line, content
             FROM memory_chunks
             WHERE workspace_slug = '' OR workspace_slug = ?
             ORDER BY target ASC, start_line ASC`
          : `SELECT workspace_slug, target, heading, start_line, content
             FROM memory_chunks
             WHERE workspace_slug = ''
             ORDER BY target ASC, start_line ASC`,
      )
      .all(...(slug ? [slug] : [])) as Array<{
        workspace_slug: string
        target: string
        heading: string
        start_line: number
        content: string
      }>
    return rows.map((row) => ({
      workspaceSlug: row.workspace_slug,
      target: row.target,
      heading: row.heading,
      startLine: Number(row.start_line) || 1,
      content: row.content,
    }))
  } catch (error) {
    console.warn('[MemoryIndex] 读取待嵌入小节失败:', error)
    return []
  } finally {
    handle.release()
  }
}

/**
 * 从派生 SQLite 缓存中批量读取指定模型与内容指纹的已有向量。
 */
export function loadCachedChunkEmbeddings(
  modelId: string,
  contentHashes: string[],
  options?: { dbPath?: string; openDatabase?: (dbPath: string) => TranscriptSqliteDatabase },
): Map<string, number[]> {
  const result = new Map<string, number[]>()
  const uniqueHashes = [...new Set(contentHashes.filter((h) => h.length > 0))]
  if (!modelId.trim() || uniqueHashes.length === 0) return result

  const dbPath = options?.dbPath ?? defaultMemoryIndexDbPath()
  const handle = acquireReadyMemoryIndexDb(dbPath, options?.openDatabase)
  if (!handle) return result
  const db = handle.db
  try {
    for (let offset = 0; offset < uniqueHashes.length; offset += EMBEDDING_CACHE_QUERY_BATCH) {
      const batch = uniqueHashes.slice(offset, offset + EMBEDDING_CACHE_QUERY_BATCH)
      const placeholders = batch.map(() => '?').join(', ')
      try {
        const rows = db
          .prepare(
            `SELECT content_hash, vector_json
             FROM memory_chunk_embeddings
             WHERE model_id = ? AND content_hash IN (${placeholders})`,
          )
          .all(modelId, ...batch) as Array<{ content_hash: string; vector_json: string }>
        for (const row of rows) {
          try {
            const parsed = JSON.parse(row.vector_json) as unknown
            if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((n) => typeof n === 'number' && Number.isFinite(n))) {
              result.set(row.content_hash, parsed)
            }
          } catch {
            // ignore corrupted cache row
          }
        }
      } catch (batchError) {
        console.warn('[MemoryIndex] 读取向量缓存分批查询异常，跳过该批:', batchError)
      }
    }
    return result
  } finally {
    handle.release()
  }
}

/**
 * 将新计算出的小节向量批量写入派生 SQLite 缓存。
 */
export function saveCachedChunkEmbeddings(
  modelId: string,
  entries: Array<{ contentHash: string; vector: number[] }>,
  options?: { dbPath?: string; openDatabase?: (dbPath: string) => TranscriptSqliteDatabase },
): void {
  if (!modelId.trim() || entries.length === 0) return
  const dbPath = options?.dbPath ?? defaultMemoryIndexDbPath()
  const handle = acquireReadyMemoryIndexDb(dbPath, options?.openDatabase)
  if (!handle) return
  const db = handle.db
  try {
    const now = Date.now()
    const upsertStmt = db.prepare(
      `INSERT INTO memory_chunk_embeddings (model_id, content_hash, dimensions, vector_json, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(model_id, content_hash) DO UPDATE SET
         dimensions = excluded.dimensions,
         vector_json = excluded.vector_json,
         updated_at = excluded.updated_at`,
    )
    db.exec('BEGIN')
    try {
      for (const entry of entries) {
        if (!entry.contentHash || entry.vector.length === 0) continue
        upsertStmt.run(modelId, entry.contentHash, entry.vector.length, JSON.stringify(entry.vector), now)
      }
      // 派生缓存有界化：超过上限后淘汰最旧的向量行
      db.prepare(
        `DELETE FROM memory_chunk_embeddings
         WHERE rowid IN (
           SELECT rowid FROM memory_chunk_embeddings
           ORDER BY updated_at DESC, rowid DESC
           LIMIT -1 OFFSET ?
         )`,
      ).run(MEMORY_EMBEDDING_CACHE_MAX_ROWS)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  } catch (error) {
    console.warn('[MemoryIndex] 写入向量缓存失败:', error)
  } finally {
    handle.release()
  }
}
