/**
 * 共享全文检索底座（Search FTS Core）。
 *
 * 设计约束：
 * 1. 纯派生缓存：Transcript 与 Memory 索引均为 `<configDir>/cache/` 下的可重建 SQLite 派生缓存，
 *    本模块只负责连接复用、FTS5 探测、CJK 分词、长文本滑窗分块与分级 MATCH 查询构造，不承载业务真相。
 * 2. 连接池单例：按 dbPath 复用连接（WAL + busy_timeout=3000 + cache_size=-8000），闲置 60s 自动回收；
 *    每次复用前比对数据库文件指纹，检测到库被删除/外部改写（损坏）时主动失效并安全重建。
 * 3. 运行时兼容：优先 `node:sqlite`（Node/Electron 主进程），在 Bun 测试环境下回退 `bun:sqlite`。
 * 4. CJK 完整性：同一列同时写入 2-gram 与去重 1-gram，支持单字中文查询；取消无区分的 bigram 硬截断。
 * 5. 长消息分块：使用重叠滑窗替代固定长度截断，单条消息最多 32 块，超出后保留头尾。
 */

import { closeSync, existsSync, mkdirSync, openSync, readSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'

/** 分块大小（字符） */
export const FTS_CHUNK_SIZE = 1200
/** 相邻分块重叠字符数 */
export const FTS_CHUNK_OVERLAP = 150
/** 单条消息最大分块数；超出后保留头尾分块 */
export const FTS_MAX_CHUNKS_PER_MESSAGE = 32
/** 降级（宽松 OR/Quorum）命中的分数权重 */
export const FTS_WEAK_QUERY_WEIGHT = 0.6
/** 连接闲置自动回收时间 */
export const FTS_CONNECTION_IDLE_MS = 60_000

const CJK_RUN_RE = /[\u3400-\u9FFF\uF900-\uFAFF]+/g
const ASCII_TOKEN_RE = /[a-zA-Z0-9_]+/g
const CJK_CHAR_RE = /[\u3400-\u9FFF\uF900-\uFAFF]/

export interface FtsSqliteStatement {
  all(...params: unknown[]): unknown[]
  get(...params: unknown[]): unknown
  run(...params: unknown[]): unknown
}

export interface FtsSqliteDatabase {
  exec(sql: string): void
  prepare(sql: string): FtsSqliteStatement
  close?(): void
}

// Electron 主进程打包为 CJS 时 import.meta.url 为 undefined；优先使用 CJS 的 __filename，
// 仅在 Bun/ESM 测试环境回退到 import.meta.url。
const nodeRequire = createRequire(typeof __filename === 'string' ? __filename : import.meta.url)

/**
 * 优先打开 Node 22 / Electron 主进程内置的 `node:sqlite`，
 * 在 Bun 测试环境下自动兼容 `bun:sqlite`。
 */
export function openDefaultSqliteDatabase(dbPath: string): FtsSqliteDatabase {
  if (dbPath !== ':memory:' && !dbPath.startsWith('file::memory:')) {
    mkdirSync(dirname(dbPath), { recursive: true })
  }

  let nodeSqliteError: unknown
  try {
    const mod = nodeRequire('node:sqlite') as {
      DatabaseSync: new (path: string) => FtsSqliteDatabase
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
        query(sql: string): FtsSqliteStatement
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
    // 忽略 bun 回退失败：纯 Node/Electron 环境只依赖 node:sqlite
  }

  const reason = nodeSqliteError instanceof Error ? nodeSqliteError.message : String(nodeSqliteError ?? 'sqlite unavailable')
  throw new Error(`node:sqlite 不可用: ${reason}`)
}

function closeQuietly(db: FtsSqliteDatabase | null): void {
  if (!db) return
  try {
    db.close?.()
  } catch {
    // 忽略关闭异常
  }
}

function isMemoryDbPath(dbPath: string): boolean {
  return dbPath === ':memory:' || dbPath.startsWith('file::memory:') || dbPath.trim() === ''
}

interface PooledConnection {
  db: FtsSqliteDatabase
  idleTimer: ReturnType<typeof setTimeout> | null
}

/** 按 dbPath 缓存的连接池 */
const pooledConnections = new Map<string, PooledConnection>()

const SQLITE_HEADER_MAGIC = Buffer.from('SQLite format 3\0', 'ascii')

function isSqliteCorruptionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /SQLITE_CORRUPT|SQLITE_NOTADB|database disk image is malformed|file is not a database/i.test(message)
}

/**
 * 校验磁盘文件前 16 字节是否为合法 SQLite 魔数。
 * 相比 mtimeMs:size 指纹：WAL checkpoint / 跨进程读不会改变魔数（零误杀），
 * 但文件被外部覆盖为损坏字节时能立即检出，不受连接内存页缓存掩盖。
 */
function hasValidSqliteHeader(dbPath: string): boolean {
  let fd: number | null = null
  try {
    fd = openSync(dbPath, 'r')
    const header = Buffer.alloc(SQLITE_HEADER_MAGIC.length)
    const bytesRead = readSync(fd, header, 0, header.length, 0)
    // 新建尚未落页的 0 字节文件放行；非空但魔数不匹配判定为损坏
    if (bytesRead === 0) return true
    if (bytesRead < SQLITE_HEADER_MAGIC.length) return false
    return header.equals(SQLITE_HEADER_MAGIC)
  } catch {
    return false
  } finally {
    if (fd !== null) {
      try { closeSync(fd) } catch { /* 忽略 */ }
    }
  }
}

function armIdleTimer(dbPath: string, entry: PooledConnection): void {
  if (entry.idleTimer) clearTimeout(entry.idleTimer)
  const timer = setTimeout(() => {
    if (pooledConnections.get(dbPath) === entry) {
      pooledConnections.delete(dbPath)
      closeQuietly(entry.db)
    }
  }, FTS_CONNECTION_IDLE_MS)
  timer.unref?.()
  entry.idleTimer = timer
}

/**
 * 失效并关闭指定 dbPath 的连接池单例（清空/重建索引或检测到损坏时调用）。
 */
export function invalidateSearchFtsConnection(dbPath: string): void {
  const entry = pooledConnections.get(dbPath)
  if (!entry) return
  pooledConnections.delete(dbPath)
  if (entry.idleTimer) clearTimeout(entry.idleTimer)
  closeQuietly(entry.db)
}

/** 关闭全部连接池连接（测试/进程退出时使用）。 */
export function resetSearchFtsPoolForTesting(): void {
  for (const dbPath of [...pooledConnections.keys()]) {
    invalidateSearchFtsConnection(dbPath)
  }
}

/** resetSearchFtsPoolForTesting 的可读别名 */
export const closeSearchFtsConnections = resetSearchFtsPoolForTesting

/** 删除派生 SQLite 缓存文件（含 WAL/SHM 附属文件），并先回收对应连接。 */
export function removeSqliteDatabaseFiles(dbPath: string): void {
  invalidateSearchFtsConnection(dbPath)
  if (isMemoryDbPath(dbPath)) return
  for (const suffix of ['', '-wal', '-shm']) {
    const target = `${dbPath}${suffix}`
    if (!existsSync(target)) continue
    try {
      rmSync(target, { force: true })
    } catch {
      // 忽略删除失败：派生缓存可稍后重建
    }
  }
}

export function probeFts5Support(db: FtsSqliteDatabase): { ok: boolean; reason?: string } {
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

/** 读取派生缓存当前的 schema 版本（PRAGMA user_version），供健康态诊断展示。 */
export function readSearchFtsSchemaVersion(db: FtsSqliteDatabase): number {
  const row = db.prepare('PRAGMA user_version').get() as Record<string, unknown> | undefined
  if (!row) return 0
  const raw = row.user_version ?? row['PRAGMA user_version'] ?? 0
  const value = Number(raw)
  return Number.isFinite(value) ? Math.trunc(value) : 0
}

export interface SearchFtsOpenOptions {
  dbPath: string
  /** 覆盖默认 SQLite 打开器（测试注入）；注入时禁用连接池，以免污染真实缓存连接。 */
  openDatabase?: (dbPath: string) => FtsSqliteDatabase
  /** 首次打开或重建后执行 schema 初始化。 */
  initialize?: (db: FtsSqliteDatabase) => void
  /** 期望的 schema 版本（PRAGMA user_version）；不一致时调用 resetSchema 后重建。 */
  schemaVersion?: number
  /** schema 版本不一致时清空旧表的回调。 */
  resetSchema?: (db: FtsSqliteDatabase) => void
}

export interface SearchFtsLease {
  db: FtsSqliteDatabase | null
  fts5Supported: boolean
  unavailableReason?: string
  /** 归还连接（池化连接会重置闲置计时，非池化连接会直接关闭）。 */
  release(): void
}

function createUnavailableLease(reason: string): SearchFtsLease {
  return {
    db: null,
    fts5Supported: false,
    unavailableReason: reason,
    release: () => {},
  }
}

/**
 * 获取一个已探测 FTS5、已初始化 schema 的连接租约。
 * 返回 db 为 null 时调用方应无缝降级为词法/流式检索。
 */
export function acquireSearchFtsConnection(options: SearchFtsOpenOptions): SearchFtsLease {
  const { dbPath, openDatabase } = options
  const poolable = !openDatabase && !isMemoryDbPath(dbPath)

  if (poolable) {
    const existing = pooledConnections.get(dbPath)
    if (existing) {
      if (existsSync(dbPath)) {
        if (!hasValidSqliteHeader(dbPath)) {
          invalidateSearchFtsConnection(dbPath)
          removeSqliteDatabaseFiles(dbPath)
          return createUnavailableLease('索引数据库文件头已损坏，已丢弃派生缓存，下次检索将自动重建')
        }
        try {
          // 轻量健康探活：允许 WAL checkpoint / 跨进程读造成的 mtime 与 size 正常变化，
          // 仅在实际损坏时才丢弃缓存文件。
          existing.db.prepare('SELECT 1').get()
          armIdleTimer(dbPath, existing)
          let released = false
          return {
            db: existing.db,
            fts5Supported: true,
            release: () => {
              if (released) return
              released = true
              const current = pooledConnections.get(dbPath)
              if (current === existing) {
                armIdleTimer(dbPath, existing)
              }
            },
          }
        } catch (error) {
          invalidateSearchFtsConnection(dbPath)
          if (isSqliteCorruptionError(error)) {
            removeSqliteDatabaseFiles(dbPath)
            return createUnavailableLease('索引数据库已损坏，已丢弃派生缓存，下次检索将自动重建')
          }
          // 非损坏型瞬态错误（如连接异常关闭）：回收后走下方重新打开
        }
      } else {
        // 主库文件在外部被删除：回收旧句柄并直接按下方流程安全重建
        invalidateSearchFtsConnection(dbPath)
        removeSqliteDatabaseFiles(dbPath)
      }
    }
  }

  let db: FtsSqliteDatabase | null = null
  try {
    db = (openDatabase ?? openDefaultSqliteDatabase)(dbPath)
    const probe = probeFts5Support(db)
    if (!probe.ok) {
      closeQuietly(db)
      return createUnavailableLease(`FTS5 不可用: ${probe.reason ?? 'unknown'}`)
    }

    // 基础连接参数统一在底座设置；各索引服务只负责建业务表
    db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000; PRAGMA cache_size = -8000; PRAGMA synchronous = NORMAL;')

    if (options.schemaVersion !== undefined) {
      const currentVersion = readSearchFtsSchemaVersion(db)
      if (currentVersion !== options.schemaVersion) {
        options.resetSchema?.(db)
        db.exec(`PRAGMA user_version = ${Math.trunc(options.schemaVersion)};`)
      }
    }

    options.initialize?.(db)

    if (poolable) {
      const entry: PooledConnection = {
        db,
        idleTimer: null,
      }
      pooledConnections.set(dbPath, entry)
      armIdleTimer(dbPath, entry)
      let released = false
      return {
        db,
        fts5Supported: true,
        release: () => {
          if (released) return
          released = true
          const current = pooledConnections.get(dbPath)
          if (current === entry) {
            armIdleTimer(dbPath, entry)
          }
        },
      }
    }

    let released = false
    return {
      db,
      fts5Supported: true,
      release: () => {
        if (released) return
        released = true
        closeQuietly(db)
      },
    }
  } catch (error) {
    closeQuietly(db)
    const reason = error instanceof Error ? error.message : String(error)
    return createUnavailableLease(reason)
  }
}

/**
 * 为中文片段生成去重 CJK 2-gram 词元，弥补 SQLite `unicode61` 不切分连续中文的问题。
 * 已取消固定数量的硬截断：长文本交由滑窗分块控制单块体量。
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
      }
    }
  }

  return tokens.join(' ')
}

/**
 * 写入 tokens_cjk 列的完整 CJK 词元：先写 2-gram，再写去重 1-gram，保证单字中文查询可命中。
 */
export function buildCjkTokens(text: string): string {
  const bigrams: string[] = []
  const unigrams: string[] = []
  const seenBigrams = new Set<string>()
  const seenUnigrams = new Set<string>()
  const matches = text.match(CJK_RUN_RE)
  if (!matches) return ''

  for (const run of matches) {
    for (let i = 0; i < run.length - 1; i += 1) {
      const bigram = run.slice(i, i + 2)
      if (!seenBigrams.has(bigram)) {
        seenBigrams.add(bigram)
        bigrams.push(bigram)
      }
    }
    for (const ch of run) {
      if (!seenUnigrams.has(ch)) {
        seenUnigrams.add(ch)
        unigrams.push(ch)
      }
    }
  }

  return [...bigrams, ...unigrams].join(' ')
}

export function escapeFtsPhrase(term: string): string {
  return `"${term.replace(/"/g, '""')}"`
}

export interface ParsedSearchQuery {
  /** 原始查询串 */
  raw: string
  /** 去除操作符后的普通检索词 */
  terms: string[]
  /** 精确短语（双引号包裹） */
  phrases: string[]
  /** 排除词（- 前缀） */
  excludedTerms: string[]
  /** 排除短语（-"..." 形式） */
  excludedPhrases: string[]
  /** role:user / role:assistant 操作符 */
  role?: 'user' | 'assistant'
  /** ws:<slug> 操作符 */
  workspaceSlug?: string
}

export interface GradedFtsQuery {
  parsed: ParsedSearchQuery
  /** 严格 AND 查询（多词全命中） */
  strict: string | null
  /** 宽松 OR 查询（部分命中补足）；单一检索词或与 strict 等价时为 null */
  loose: string | null
  /** 是否包含排除条件 */
  hasExclusion: boolean
}

/** 构造单个检索词片段的 FTS 条件（CJK 走 2-gram AND，ASCII 走前缀匹配）。 */
function buildTermClause(part: string): string | null {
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

  const asciiMatches = [...part.matchAll(ASCII_TOKEN_RE)]
  if (cjkRuns.length > 0 && asciiMatches.length > 0) {
    // 中英混合片段中：与 CJK 字符之间有标点/分隔符隔开的 ASCII 词元（如「配置.env」中的 env）
    // 在 unicode61 下是独立词元，可直接前缀匹配；与 CJK 紧邻黏连的 ASCII（如「关键字ZZZ」）
    // 在正文前置中文时会与前缀黏连成单个词元，交由上面的 tokens_cjk bigram 召回再由精排过滤。
    for (const match of asciiMatches) {
      const word = match[0]
      const start = match.index ?? 0
      const end = start + word.length
      const prevChar = start > 0 ? part[start - 1]! : ''
      const nextChar = end < part.length ? part[end]! : ''
      const gluedToCjk = CJK_CHAR_RE.test(prevChar) || CJK_CHAR_RE.test(nextChar)
      if (!gluedToCjk && word.length > 0) {
        subTerms.push(`content:${escapeFtsPhrase(word)}*`)
      }
    }
  } else {
    for (const match of asciiMatches) {
      const word = match[0]
      if (word.length > 0) {
        subTerms.push(`content:${escapeFtsPhrase(word)}*`)
      }
    }
  }

  if (subTerms.length === 0) return null
  return subTerms.length === 1 ? subTerms[0]! : `(${subTerms.join(' AND ')})`
}

/** 构造精确短语条件：纯 ASCII 走 content 短语匹配，含 CJK 时退化为 2-gram AND + ASCII 词。 */
function buildPhraseClause(phrase: string): string | null {
  const trimmed = phrase.trim()
  if (!trimmed) return null
  if (!CJK_CHAR_RE.test(trimmed)) {
    const words = trimmed.match(ASCII_TOKEN_RE) ?? []
    if (words.length === 0) return null
    return `content:${escapeFtsPhrase(words.join(' ').toLowerCase())}`
  }
  return buildTermClause(trimmed)
}

function tokenizeRawQuery(raw: string): string[] {
  const matches = raw.match(/"[^"]*"|-"[^"]*"|[^\s,，。；;、]+/g) ?? []
  return matches.map((token) => token.trim()).filter((token) => token.length > 0)
}

/**
 * 解析轻量搜索操作符：`"精确短语"`、`-排除词`、`role:user` / `role:assistant`、`ws:<slug>`。
 */
export function parseSearchQuery(rawQuery: string): ParsedSearchQuery {
  const parsed: ParsedSearchQuery = {
    raw: rawQuery,
    terms: [],
    phrases: [],
    excludedTerms: [],
    excludedPhrases: [],
  }
  const tokens = tokenizeRawQuery(rawQuery.trim())
  for (const token of tokens) {
    if (token.startsWith('"') && token.endsWith('"') && token.length >= 2) {
      const inner = token.slice(1, -1).trim()
      if (inner) parsed.phrases.push(inner)
      continue
    }
    if (token.startsWith('-"') && token.endsWith('"') && token.length >= 3) {
      const inner = token.slice(2, -1).trim()
      if (inner) parsed.excludedPhrases.push(inner)
      continue
    }
    if (token.startsWith('-') && token.length > 1) {
      const inner = token.slice(1).trim()
      if (inner) parsed.excludedTerms.push(inner)
      continue
    }
    const roleMatch = /^role:(user|assistant)$/i.exec(token)
    if (roleMatch) {
      parsed.role = roleMatch[1]!.toLowerCase() === 'user' ? 'user' : 'assistant'
      continue
    }
    const wsMatch = /^ws:(.+)$/i.exec(token)
    if (wsMatch) {
      const slug = wsMatch[1]!.trim()
      if (slug) parsed.workspaceSlug = slug
      continue
    }
    parsed.terms.push(token)
  }
  return parsed
}

function appendExclusions(base: string | null, parsed: ParsedSearchQuery): string | null {
  if (!base) return null
  const excludedClauses: string[] = []
  for (const term of parsed.excludedTerms) {
    const clause = buildTermClause(term)
    if (clause) excludedClauses.push(clause)
  }
  for (const phrase of parsed.excludedPhrases) {
    const clause = buildPhraseClause(phrase)
    if (clause) excludedClauses.push(clause)
  }
  if (excludedClauses.length === 0) return base
  const exclusion = excludedClauses.length === 1 ? excludedClauses[0]! : `(${excludedClauses.join(' OR ')})`
  return `${base} NOT (${exclusion})`
}

/**
 * 构造分级 FTS5 MATCH 查询：多词查询先严格 AND，命中不足时再由调用方补宽松 OR/Quorum。
 */
export function buildGradedFtsQuery(rawQuery: string): GradedFtsQuery {
  const parsed = parseSearchQuery(rawQuery)
  const termClauses: string[] = []
  for (const term of parsed.terms) {
    const clause = buildTermClause(term)
    if (clause) termClauses.push(clause)
  }
  const phraseClauses: string[] = []
  for (const phrase of parsed.phrases) {
    const clause = buildPhraseClause(phrase)
    if (clause) phraseClauses.push(clause)
  }
  const components = [...termClauses, ...phraseClauses]
  const hasExclusion = parsed.excludedTerms.length > 0 || parsed.excludedPhrases.length > 0
  if (components.length === 0) {
    return { parsed, strict: null, loose: null, hasExclusion }
  }

  const strictPositive = components.length === 1 ? components[0]! : `(${components.join(' AND ')})`
  const strict = appendExclusions(strictPositive, parsed)

  let loose: string | null = null
  if (components.length > 1) {
    const loosePositive = `(${components.join(' OR ')})`
    loose = appendExclusions(loosePositive, parsed)
    if (loose === strict) loose = null
  }

  return { parsed, strict, loose, hasExclusion }
}

/**
 * 兼容单查询入口：返回严格 AND 查询（无检索词时返回 null）。
 * 需要宽松回退的调用方请使用 buildGradedFtsQuery。
 */
export function buildFts5MatchQuery(rawQuery: string): string | null {
  const graded = buildGradedFtsQuery(rawQuery)
  return graded.strict ?? graded.loose
}

export interface TextChunk {
  /** 块序号（0 起始，按消息内顺序） */
  index: number
  /** 块起始字符偏移（相对于原始消息文本） */
  offset: number
  /** 块文本 */
  text: string
}

export interface ChunkTextOptions {
  chunkSize?: number
  overlap?: number
  maxChunks?: number
}

/**
 * 将长文本按重叠滑窗切分为多个索引块（替代固定长度截断）。
 * 单条消息超过 maxChunks 时保留头部与尾部块，避免长尾内容静默丢失。
 */
export function chunkTextForIndex(text: string, options?: ChunkTextOptions): TextChunk[] {
  if (!text) return []
  const chunkSize = Math.max(1, Math.floor(options?.chunkSize ?? FTS_CHUNK_SIZE))
  const overlap = Math.max(0, Math.min(Math.floor(options?.overlap ?? FTS_CHUNK_OVERLAP), chunkSize - 1))
  const maxChunks = Math.max(1, Math.floor(options?.maxChunks ?? FTS_MAX_CHUNKS_PER_MESSAGE))
  const total = text.length
  if (total <= chunkSize) {
    return [{ index: 0, offset: 0, text }]
  }

  const step = chunkSize - overlap
  const starts: number[] = []
  for (let offset = 0; offset < total; offset += step) {
    starts.push(offset)
    if (offset + chunkSize >= total) break
  }

  let selectedStarts = starts
  if (starts.length > maxChunks) {
    const headCount = Math.ceil(maxChunks / 2)
    const tailCount = maxChunks - headCount
    selectedStarts = [...starts.slice(0, headCount), ...starts.slice(starts.length - tailCount)]
  }

  return selectedStarts.map((offset, index) => ({
    index,
    offset,
    text: text.slice(offset, Math.min(total, offset + chunkSize)),
  }))
}
