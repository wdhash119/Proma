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

import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { MemorySearchResultItem } from '@proma/shared'
import { getConfigDir } from './config-paths'
import { extractWikiLinks } from './memory-audit'
import {
  GLOBAL_PROFILE_TARGET,
  PROJECT_INDEX_TARGET,
  getGlobalMemoryFilePath,
  listProjectThemeNames,
  peekWorkspaceMemoryDirectory,
  searchMemory,
} from './memory-service'
import {
  buildCjkBigrams,
  buildFts5MatchQuery,
  type TranscriptSqliteDatabase,
} from './transcript-index-service'

const RRF_K = 60
const MAX_SECTION_CHUNK_CHARS = 3000
const WATCHER_REINDEX_DEBOUNCE_MS = 300
const SECTION_HEADING_RE = /^(#{2,3})\s+(.+?)\s*$/

export interface MemorySectionChunk {
  heading: string
  startLine: number
  content: string
  linkedTargets: string[]
}

export interface MemoryHybridSearchHit extends MemorySearchResultItem {
  heading?: string
  linkedTargets?: string[]
}

export interface MemorySemanticScorerInput {
  query: string
  chunks: Array<{
    workspaceSlug: string
    target: string
    heading: string
    startLine: number
    content: string
  }>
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

// Electron 主进程打包为 CJS 时 import.meta.url 为 undefined；优先使用 CJS 的 __filename，
// 仅在 Bun/ESM 测试环境回退到 import.meta.url。
const nodeRequire = createRequire(typeof __filename === 'string' ? __filename : import.meta.url)
const pendingReindexTimers = new Map<string, ReturnType<typeof setTimeout>>()
/** 已成功探测 FTS5 并建表的 dbPath；后续检索跳过重复探测与 DDL。 */
const initializedIndexDbPaths = new Set<string>()

function defaultMemoryIndexDbPath(): string {
  return join(getConfigDir(), 'cache', 'memory-index.sqlite')
}

function openDefaultSqliteDatabase(dbPath: string): TranscriptSqliteDatabase {
  mkdirSync(dirname(dbPath), { recursive: true })

  let nodeError: unknown
  try {
    const mod = nodeRequire('node:sqlite') as {
      DatabaseSync: new (path: string) => TranscriptSqliteDatabase
    }
    if (mod && typeof mod.DatabaseSync === 'function') {
      return new mod.DatabaseSync(dbPath)
    }
  } catch (error) {
    nodeError = error
  }

  try {
    const bunMod = nodeRequire('bun:sqlite') as {
      Database: new (path: string) => {
        exec(sql: string): void
        query(sql: string): { all(...p: unknown[]): unknown[]; get(...p: unknown[]): unknown; run(...p: unknown[]): unknown }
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
    // ignore bun fallback failure in Node/Electron
  }

  const reason = nodeError instanceof Error ? nodeError.message : String(nodeError ?? 'sqlite unavailable')
  throw new Error(`node:sqlite 不可用: ${reason}`)
}

function openReadyMemoryIndexDb(
  dbPath: string,
  openDatabase: (path: string) => TranscriptSqliteDatabase = openDefaultSqliteDatabase,
): TranscriptSqliteDatabase | null {
  let db: TranscriptSqliteDatabase | null = null
  try {
    db = openDatabase(dbPath)
    if (initializedIndexDbPaths.has(dbPath)) return db
    db.exec('CREATE VIRTUAL TABLE temp._fts5_probe USING fts5(x);')
    db.exec('DROP TABLE temp._fts5_probe;')
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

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
    `)
    initializedIndexDbPaths.add(dbPath)
    return db
  } catch (error) {
    initializedIndexDbPaths.delete(dbPath)
    try { db?.close?.() } catch { /* ignore */ }
    console.warn('[MemoryIndex] 派生 FTS5 记忆索引不可用，自动降级为词法检索:', error)
    return null
  }
}

/**
 * 按 Markdown 二级/三级标题将记忆文件切分为结构化小节块，并提取 1-hop 双向链接目标。
 */
/** 在小节内容中定位与查询匹配的行，使 FTS 命中的行号与词法命中的行号尽量对齐、便于融合去重。 */
function locateMatchingLine(content: string, queryLower: string, tokens: string[]): { offset: number; text: string } {
  const lines = content.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    const lower = line.toLowerCase()
    if (lower.includes(queryLower) || tokens.some((token) => lower.includes(token))) {
      const text = line.trim()
      if (text) return { offset: i, text }
    }
  }
  const first = lines.find((line) => line.trim())?.trim() ?? ''
  return { offset: 0, text: first }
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

  const deleteChunksStmt = db.prepare('DELETE FROM memory_chunks WHERE file_key = ?')
  const deleteFileStmt = db.prepare('DELETE FROM indexed_memory_files WHERE file_key = ?')
  const insertChunkStmt = db.prepare(
    `INSERT INTO memory_chunks
      (file_key, workspace_slug, target, heading, start_line, content, tokens_cjk, linked_targets)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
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

  // 清理已删除或已归档的文件索引
  for (const existing of existingRows) {
    if (!activeKeys.has(existing.file_key)) {
      db.exec('BEGIN')
      try {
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
      deleteChunksStmt.run(file.fileKey)
      for (const chunk of chunks) {
        const cjk = buildCjkBigrams(`${chunk.heading} ${chunk.content}`)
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

  // 路 2：FTS5 小节检索（自动惰性比对 mtime/size；失败则自动降级为空数组）
  const ftsHits: Array<{
    workspaceSlug: string
    target: string
    heading: string
    line: number
    text: string
    linkedTargets: string[]
  }> = []

  const matchQuery = buildFts5MatchQuery(trimmed)
  const queryLower = trimmed.toLowerCase()
  const queryTokens = queryLower.split(/[\s,，。；;、]+/).filter((token) => token.length > 0)
  const dbPath = options?.dbPath ?? defaultMemoryIndexDbPath()
  if (matchQuery) {
    const db = openReadyMemoryIndexDb(dbPath, options?.openDatabase)
    if (db) {
      try {
        syncScopedFilesWithDb(db, slug)
        const rows = db
          .prepare(
            slug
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
                 LIMIT ?`,
          )
          .all(...(slug ? [matchQuery, slug, maxHits * 2] : [matchQuery, maxHits * 2])) as MemoryFtsRow[]

        for (const row of rows) {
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
      } catch (error) {
        // 索引损坏/被外部删除时重置初始化标记，下次调用重新探测并建表。
        initializedIndexDbPaths.delete(dbPath)
        console.warn('[MemoryIndex] FTS5 小节检索异常，自动降级为词法检索:', error)
      } finally {
        try { db.close?.() } catch { /* ignore */ }
      }
    }
  }

  // 1-hop 双向链接映射（确保降级路径同样支持关联主题提示）；无命中时跳过读取全部主题文件。
  const linkMap = (lexicalHits.length > 0 || ftsHits.length > 0)
    ? buildTargetLinkMap(slug)
    : new Map<string, string[]>()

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
        ...(hit.heading ? { heading: hit.heading } : {}),
        ...(links?.length ? { linkedTargets: links } : {}),
        rrf: rrfDelta,
      })
    }
  })

  // 路 3：可选语义打分器（默认不触发）
  if (options?.semanticScorer && ftsHits.length > 0) {
    try {
      const semanticScores = options.semanticScorer({
        query: trimmed,
        chunks: ftsHits.map((h) => ({
          workspaceSlug: h.workspaceSlug,
          target: h.target,
          heading: h.heading,
          startLine: h.line,
          content: h.text,
        })),
      })
      semanticScores
        .sort((a, b) => b.score - a.score)
        .forEach((item, idx) => {
          const key = makeKey(item.workspaceSlug || undefined, item.target, item.startLine)
          const existing = fused.get(key)
          if (existing) existing.rrf += 1 / (RRF_K + idx + 1)
        })
    } catch (error) {
      console.warn('[MemoryIndex] 可选语义检索异常，已忽略该路:', error)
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
    const db = openReadyMemoryIndexDb(dbPath ?? defaultMemoryIndexDbPath())
    if (!db) return
    try {
      syncScopedFilesWithDb(db, slug)
    } catch (error) {
      console.warn(`[MemoryIndex] 工作区 ${slug} 后台增量重索引失败:`, error)
    } finally {
      try { db.close?.() } catch { /* ignore */ }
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
  initializedIndexDbPaths.delete(targetPath)
  for (const suffix of ['', '-wal', '-shm']) {
    const file = `${targetPath}${suffix}`
    if (!existsSync(file)) continue
    try { rmSync(file, { force: true }) } catch { /* ignore */ }
  }
}
