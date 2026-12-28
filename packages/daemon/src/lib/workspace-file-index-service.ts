/**
 * 工作区文件索引服务（零 Electron 依赖）
 *
 * 供 Electron IPC 与 control-rpc-handlers 复用，提供：
 * - 异步文件索引：优先 `rg --files --hidden --glob !.git`（天然遵守 .gitignore/.ignore）；
 *   rg 不可用时降级为异步 readdir 并发限流扫描 + 根 .gitignore 规则 + 扩充默认忽略目录集。
 * - 60s SWR 缓存：过期旧缓存先立即返回，后台静默刷新；支持按根目录精确失效。
 * - fzf 风格路径模糊评分与命中下标（见 workspace-path-fuzzy.ts）。
 * - 文件内容搜索（Grep 模式）：异步 rg `--json`；rg 不可用时降级为异步逐文件扫描。
 */

import { spawn, spawnSync } from 'node:child_process'
import { readFile, readdir, stat } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type { WorkspaceFileIndexCacheStatus } from '@proma/shared'
import { scorePathMatch } from './workspace-path-fuzzy'

/** 条目来源：会话目录或工作区（附加目录） */
export type WorkspaceFileSource = 'session' | 'workspace'

/** 文件索引条目（与 shared FileIndexEntry 结构兼容，附带评分字段） */
export interface WorkspaceFileSearchEntry {
  name: string
  path: string
  type: 'file' | 'dir'
  source: WorkspaceFileSource
  /** 模糊匹配命中字符在 name 中的下标 */
  matchIndices?: number[]
  /** 模糊匹配命中字符在 path 中的下标（路径匹配时有值） */
  pathMatchIndices?: number[]
  /** 模糊评分（越大越靠前；浏览模式无评分） */
  score?: number
}

/** 文件搜索返回（与 shared FileSearchResult 结构兼容） */
export interface WorkspaceFileSearchResult {
  entries: WorkspaceFileSearchEntry[]
  total: number
  sessionEntries: WorkspaceFileSearchEntry[]
  workspaceEntries: WorkspaceFileSearchEntry[]
}

/** 文件搜索入参 */
export interface WorkspaceFileSearchInput {
  rootPath: string
  query: string
  limit?: number
  additionalPaths?: string[]
  sessionPaths?: string[]
}

/** 内容搜索命中项 */
export interface WorkspaceFileContentHit {
  name: string
  path: string
  /** 1 起始的行号 */
  line: number
  snippet: string
  source: WorkspaceFileSource
}

/** 内容搜索返回 */
export interface WorkspaceFileContentSearchResult {
  hits: WorkspaceFileContentHit[]
  total: number
  truncated: boolean
}

/** 内容搜索入参 */
export interface WorkspaceFileContentSearchInput {
  rootPath: string
  query: string
  limit?: number
  additionalPaths?: string[]
  sessionPaths?: string[]
  /** 是否区分大小写；默认 false（不区分） */
  caseSensitive?: boolean
  /** 是否按字面量匹配；默认 true */
  literal?: boolean
}

/** 运行时可注入依赖（便于测试） */
export interface WorkspaceFileIndexRuntimeOptions {
  /** 指定 rg 路径；null 强制禁用 rg 走降级路径；省略则自动探测 */
  rgPath?: string | null
  /** 注入时钟（毫秒）；默认 Date.now */
  now?: () => number
  /** 缓存 TTL；默认 60s */
  ttlMs?: number
  /** 陈旧缓存最大可复用时长；默认 10 分钟 */
  staleMaxAgeMs?: number
  /** 单组条目上限；默认 10,000 */
  maxEntries?: number
  /** 子进程运行器（测试可注入假 rg） */
  runProcess?: ProcessRunner
}

/** 运行时实例 */
export interface WorkspaceFileIndexRuntime {
  searchFiles(input: WorkspaceFileSearchInput): Promise<WorkspaceFileSearchResult>
  searchContents(input: WorkspaceFileContentSearchInput): Promise<WorkspaceFileContentSearchResult>
  /** 失效缓存：传根路径只失效相关条目，省略则全部失效 */
  invalidate(rootPath?: string): void
  /** 只读诊断：返回当前缓存条目、扫描中任务与最近一次扫描耗时（不触发扫描） */
  getCacheStatus(): WorkspaceFileIndexCacheStatus
}

/** 默认缓存的 TTL（60s） */
export const WORKSPACE_FILE_INDEX_TTL_MS = 60_000
/** 陈旧缓存仍可立即返回的最大年龄（10 分钟） */
export const WORKSPACE_FILE_INDEX_STALE_MAX_AGE_MS = 10 * 60_000
/** 缓存条目上限 */
const CACHE_MAX_ENTRIES = 20
/** 默认单组索引条目上限 */
const DEFAULT_INDEX_ENTRY_CAP = 10_000
/** 浏览模式单组截断 */
const BROWSE_LIMIT_PER_GROUP = 2000
/** 浏览模式总量上限 */
const BROWSE_TOTAL_CAP = 3000
/** 浏览模式扫描深度上限 */
const MAX_SCAN_DEPTH = 10
/** 降级扫描并发度 */
const FALLBACK_CONCURRENCY = 8
/** rg 列文件超时与输出上限 */
const RG_LIST_TIMEOUT_MS = 15_000
const RG_LIST_MAX_OUTPUT_BYTES = 32 * 1024 * 1024
/** rg 内容搜索超时与输出上限 */
const RG_CONTENT_TIMEOUT_MS = 10_000
const RG_CONTENT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024
/** 降级内容扫描：最多检查文件数与单文件字节上限 */
const FALLBACK_CONTENT_MAX_FILES = 3000
const FALLBACK_CONTENT_MAX_FILE_BYTES = 512 * 1024
/** 摘要片段最大长度 */
const SNIPPET_MAX_LENGTH = 200

/** 默认忽略目录集（降级扫描使用；rg 路径天然遵守 .gitignore） */
export const DEFAULT_IGNORE_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  'dist',
  '.next',
  '__pycache__',
  '.venv',
  'venv',
  'build',
  '.cache',
  '.worktrees',
  'target',
  'coverage',
  'out',
  'vendor',
  '.turbo',
  '.parcel-cache',
])

/** 默认忽略文件名 */
export const DEFAULT_IGNORE_FILES: ReadonlySet<string> = new Set([
  '.DS_Store',
  '.Spotlight-V100',
  '.Trashes',
  'Thumbs.db',
  'desktop.ini',
])

// ===== .gitignore 解析（降级扫描使用） =====

/** 单条 .gitignore 规则 */
export interface GitignoreRule {
  /** 原始规则文本 */
  pattern: string
  /** 是否为否定规则（! 前缀） */
  negated: boolean
  /** 是否仅匹配目录（尾随 /） */
  dirOnly: boolean
  /** 匹配用正则（针对 '/' 分隔的相对路径） */
  regex: RegExp
}

/** 转义正则特殊字符（保留 * ? 供后续替换） */
function escapeRegexLiteral(text: string): string {
  return text.replace(/[.+^${}()|[\]\\]/g, '\\$&')
}

/** 将单个 gitignore 模式转换为正则字符串 */
function gitignorePatternToRegexBody(pattern: string, anchored: boolean): string {
  let body = ''
  let i = 0
  while (i < pattern.length) {
    const ch = pattern[i] ?? ''
    if (ch === '*') {
      if ((pattern[i + 1] ?? '') === '*') {
        // '**' 处理：**/ 匹配任意层级目录；其他位置匹配任意字符
        if (pattern[i + 2] === '/') {
          body += '(?:.*/)?'
          i += 3
          continue
        }
        body += '.*'
        i += 2
        continue
      }
      body += '[^/]*'
      i++
      continue
    }
    if (ch === '?') {
      body += '[^/]'
      i++
      continue
    }
    body += escapeRegexLiteral(ch)
    i++
  }
  return anchored ? `^${body}$` : `(?:^|/)${body}$`
}

/**
 * 解析根 .gitignore 内容。
 * 支持注释、空行、取反（!）、目录规则（尾随 /）、锚定（前导 / 或中间含 /）、通配符 * ** ?。
 */
export function parseGitignore(content: string): GitignoreRule[] {
  const rules: GitignoreRule[] = []
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    let pattern = line
    let negated = false
    if (pattern.startsWith('!')) {
      negated = true
      pattern = pattern.slice(1)
    }
    if (pattern.startsWith('\\#') || pattern.startsWith('\\!')) {
      pattern = pattern.slice(1)
    }
    if (!pattern) continue
    const dirOnly = pattern.endsWith('/')
    if (dirOnly) pattern = pattern.replace(/\/+$/, '')
    if (!pattern) continue
    const anchored = pattern.startsWith('/') || pattern.slice(0, -1).includes('/')
    if (pattern.startsWith('/')) pattern = pattern.slice(1)
    try {
      rules.push({
        pattern: line,
        negated,
        dirOnly,
        regex: new RegExp(gitignorePatternToRegexBody(pattern, anchored)),
      })
    } catch {
      // 非法正则直接忽略该条规则
    }
  }
  return rules
}

/**
 * 判断相对路径是否被 .gitignore 规则忽略（后者优先，支持取反）。
 * 扫描器在目录层剪枝，因此这里只按「当前路径本身」匹配。
 */
export function isIgnoredByGitignore(relativePath: string, isDir: boolean, rules: readonly GitignoreRule[]): boolean {
  if (rules.length === 0) return false
  const normalized = relativePath.replace(/\\/g, '/')
  let ignored = false
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue
    if (rule.regex.test(normalized)) {
      ignored = !rule.negated
    }
  }
  return ignored
}

// ===== 子进程调用（rg） =====

/** 子进程调用选项 */
export interface ProcessRunOptions {
  cwd?: string
  timeoutMs: number
  maxOutputBytes: number
}

/** 子进程调用结果 */
export interface ProcessRunResult {
  stdout: string
  stderr: string
  code: number | null
  timedOut: boolean
  outputTruncated: boolean
  error?: Error
}

/** 子进程运行器（默认使用 spawn；测试可注入假实现模拟 rg） */
export type ProcessRunner = (executable: string, args: string[], options: ProcessRunOptions) => Promise<ProcessRunResult>

/** 运行子进程：参数数组调用（不经 shell），带超时、输出上限与进程清理 */
function runProcess(
  executable: string,
  args: string[],
  options: ProcessRunOptions,
): Promise<ProcessRunResult> {
  return new Promise((resolvePromise) => {
    const stdoutDecoder = new StringDecoder('utf8')
    const stderrDecoder = new StringDecoder('utf8')
    let stdout = ''
    let stderr = ''
    let stdoutBytes = 0
    let timedOut = false
    let outputTruncated = false
    let settled = false
    let killTimer: ReturnType<typeof setTimeout> | null = null

    const finish = (result: ProcessRunResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timeoutTimer)
      if (killTimer) clearTimeout(killTimer)
      resolvePromise(result)
    }

    let child: ReturnType<typeof spawn>
    try {
      child = spawn(executable, args, {
        cwd: options.cwd,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      resolvePromise({
        stdout: '',
        stderr: '',
        code: null,
        timedOut: false,
        outputTruncated: false,
        error: error instanceof Error ? error : new Error(String(error)),
      })
      return
    }

    const timeoutTimer = setTimeout(() => {
      timedOut = true
      try { child.kill('SIGTERM') } catch { /* 忽略 */ }
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* 忽略 */ }
      }, 500)
    }, options.timeoutMs)

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (stdoutBytes >= options.maxOutputBytes) {
        outputTruncated = true
        return
      }
      const byteLength = typeof chunk === 'string' ? Buffer.byteLength(chunk, 'utf-8') : chunk.length
      const text = typeof chunk === 'string' ? chunk : stdoutDecoder.write(chunk)
      stdoutBytes += byteLength
      stdout += text
      if (stdoutBytes > options.maxOutputBytes) {
        outputTruncated = true
        try { child.kill('SIGTERM') } catch { /* 忽略 */ }
      }
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length > 8192) return
      stderr += typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk)
    })
    child.on('error', (error: Error) => {
      stdout += stdoutDecoder.end()
      stderr += stderrDecoder.end()
      finish({
        stdout,
        stderr,
        code: null,
        timedOut,
        outputTruncated,
        error,
      })
    })
    child.on('close', (code: number | null) => {
      stdout += stdoutDecoder.end()
      stderr += stderrDecoder.end()
      finish({ stdout, stderr, code, timedOut, outputTruncated })
    })
  })
}

/** 自动探测 rg：优先环境变量 PROMA_RG_PATH，其次 PATH 中的 rg */
export function detectRipgrepPath(): string | null {
  const envOverride = process.env.PROMA_RG_PATH
  if (typeof envOverride === 'string' && envOverride.trim().length > 0) {
    const override = envOverride.trim()
    try {
      const probe = spawnSync(override, ['--version'], { stdio: 'ignore', windowsHide: true, timeout: 3000 })
      return !probe.error && probe.status === 0 ? override : null
    } catch {
      return null
    }
  }
  try {
    const probe = spawnSync('rg', ['--version'], { stdio: 'ignore', windowsHide: true, timeout: 3000 })
    return !probe.error && probe.status === 0 ? 'rg' : null
  } catch {
    return null
  }
}

// ===== 文件列表扫描 =====

/** 扫描结果：文件与目录的相对路径（统一 '/' 分隔） */
interface ScannedEntries {
  files: string[]
  dirs: string[]
}

/** 把相对路径中的反斜杠统一为 '/' */
function normalizeRelative(path: string): string {
  return path.replace(/\\/g, '/')
}

/** 收集相对路径的全部祖先目录（不含空串） */
function collectAncestorDirs(relativePath: string, target: Set<string>): void {
  const parts = relativePath.split('/')
  let current = ''
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i] ?? ''
    current = current ? `${current}/${part}` : part
    if (current) target.add(current)
  }
}

/** 在已收集的列表中补充祖先目录条目 */
function ensureDirEntries(
  relativeFiles: string[],
  knownDirs: Iterable<string>,
  toEntry: (relativePath: string, type: 'file' | 'dir') => WorkspaceFileSearchEntry,
  target: WorkspaceFileSearchEntry[],
  cap: number,
): void {
  const dirs = new Set<string>()
  for (const dir of knownDirs) dirs.add(dir)
  for (const file of relativeFiles) collectAncestorDirs(file, dirs)
  // 目录条目先按层级顺序输出，便于截断时保留上层目录
  const sortedDirs = [...dirs].sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))
  for (const dir of sortedDirs) {
    if (target.length >= cap) return
    target.push(toEntry(dir, 'dir'))
  }
  for (const file of relativeFiles) {
    if (target.length >= cap) return
    target.push(toEntry(file, 'file'))
  }
}

/** 使用 rg --files 列出目录下全部文件（相对路径，'/' 分隔） */
async function listFilesWithRg(
  rootDir: string,
  rgPath: string,
  cap: number,
  runner: ProcessRunner,
): Promise<{ ok: boolean; files: string[] }> {
  // --no-require-git：临时目录/非 Git 仓库下也遵守 .gitignore
  const args = ['--files', '--hidden', '--no-require-git', '--glob', '!.git', '--null']
  const result = await runner(rgPath, args, {
    cwd: rootDir,
    timeoutMs: RG_LIST_TIMEOUT_MS,
    maxOutputBytes: RG_LIST_MAX_OUTPUT_BYTES,
  })
  // rg 退出码：0 有输出，1 无匹配/无文件，2 出错；因输出上限主动 SIGTERM 截断时 code 为 null，但已产出有效前缀
  const truncatedCleanly = result.outputTruncated && !result.error && !result.timedOut
  if (!truncatedCleanly && (result.error || result.timedOut || (result.code !== 0 && result.code !== 1))) {
    return { ok: false, files: [] }
  }
  const files: string[] = []
  for (const raw of result.stdout.split('\0')) {
    if (!raw) continue
    const normalized = normalizeRelative(raw).replace(/^\.\//, '')
    if (!normalized) continue
    if (DEFAULT_IGNORE_FILES.has(basename(normalized))) continue
    if (normalized.split('/').length > MAX_SCAN_DEPTH + 1) continue
    files.push(normalized)
    if (files.length >= cap) break
  }
  return { ok: true, files }
}

/** 降级扫描：异步 readdir + 并发限流 + 默认忽略集 + 根 .gitignore */
async function scanDirectoryFallback(
  rootDir: string,
  options: { cap: number; ignoreRules: readonly GitignoreRule[] },
): Promise<ScannedEntries> {
  const files: string[] = []
  const dirs: string[] = []
  const queue: Array<{ abs: string; rel: string; depth: number }> = [{ abs: rootDir, rel: '', depth: 0 }]
  let cursor = 0

  const worker = async (): Promise<void> => {
    while (cursor < queue.length) {
      if (files.length >= options.cap) return
      const current = queue[cursor++]
      if (!current) return
      let items: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>
      try {
        items = await readdir(current.abs, { withFileTypes: true })
      } catch {
        continue
      }
      for (const item of items) {
        if (files.length >= options.cap) return
        const name = item.name
        const rel = current.rel ? `${current.rel}/${name}` : name
        if (DEFAULT_IGNORE_FILES.has(name)) continue
        if (item.isDirectory()) {
          if (DEFAULT_IGNORE_DIRS.has(name)) continue
          if (isIgnoredByGitignore(rel, true, options.ignoreRules)) continue
          dirs.push(rel)
          if (current.depth + 1 < MAX_SCAN_DEPTH) {
            queue.push({ abs: resolve(current.abs, name), rel, depth: current.depth + 1 })
          }
          continue
        }
        if (!item.isFile()) continue
        if (isIgnoredByGitignore(rel, false, options.ignoreRules)) continue
        files.push(rel)
      }
    }
  }

  const workers: Promise<void>[] = []
  for (let i = 0; i < FALLBACK_CONCURRENCY; i++) workers.push(worker())
  await Promise.all(workers)
  return { files, dirs }
}

/** 读取根目录 .gitignore 规则（不存在或失败时返回空数组） */
async function readRootGitignore(rootDir: string): Promise<GitignoreRule[]> {
  try {
    const content = await readFile(resolve(rootDir, '.gitignore'), 'utf-8')
    return parseGitignore(content)
  } catch {
    return []
  }
}

/** 覆盖全部条目的索引快照（缓存值） */
interface IndexSnapshot {
  sessionEntries: WorkspaceFileSearchEntry[]
  workspaceEntries: WorkspaceFileSearchEntry[]
}

/** 缓存条目 */
interface CacheEntry {
  roots: string[]
  createdAt: number
  expiresAt: number
  data: IndexSnapshot
}

/** 每个运行时的扫描选项 */
interface ResolvedOptions {
  rgPath: string | null | undefined
  now: () => number
  ttlMs: number
  staleMaxAgeMs: number
  maxEntries: number
  runner: ProcessRunner
}

/** 对根目录条目打分并按分数排序 */
function scoreAndSort(entries: WorkspaceFileSearchEntry[], query: string): WorkspaceFileSearchEntry[] {
  const scored: WorkspaceFileSearchEntry[] = []
  for (const entry of entries) {
    const match = scorePathMatch(query, entry.name, entry.path)
    if (!match) continue
    scored.push({
      ...entry,
      matchIndices: match.matchIndices,
      pathMatchIndices: match.pathMatchIndices,
      score: match.score,
    })
  }
  scored.sort(compareScoredEntries)
  return scored
}

/** 评分排序：分数降序 → 目录优先 → 路径更短 → 名称 → 路径 */
function compareScoredEntries(a: WorkspaceFileSearchEntry, b: WorkspaceFileSearchEntry): number {
  const byScore = (b.score ?? 0) - (a.score ?? 0)
  if (byScore !== 0) return byScore
  if (a.type === 'dir' && b.type !== 'dir') return -1
  if (a.type !== 'dir' && b.type === 'dir') return 1
  const byPathLength = a.path.length - b.path.length
  if (byPathLength !== 0) return byPathLength
  const byName = a.name.localeCompare(b.name)
  if (byName !== 0) return byName
  return a.path.localeCompare(b.path)
}

/** 浏览模式排序：目录优先 → 路径更短 → 名称 */
function sortDirsFirst(entries: WorkspaceFileSearchEntry[]): void {
  entries.sort((a, b) => {
    if (a.type === 'dir' && b.type !== 'dir') return -1
    if (a.type !== 'dir' && b.type === 'dir') return 1
    return a.path.length - b.path.length || a.name.localeCompare(b.name) || a.path.localeCompare(b.path)
  })
}

/** 选择排序引擎：rg 或降级扫描 */
async function scanRootEntries(
  rootDir: string,
  options: ResolvedOptions,
  resolveRgPath: () => string | null,
): Promise<ScannedEntries> {
  const rgPath = resolveRgPath()
  if (rgPath) {
    const rgFiles = await listFilesWithRg(rootDir, rgPath, options.maxEntries, options.runner)
    if (rgFiles.ok) {
      const dirs = new Set<string>()
      for (const file of rgFiles.files) collectAncestorDirs(file, dirs)
      return { files: rgFiles.files, dirs: [...dirs] }
    }
    // rg 执行失败（非未安装原因，如超时/权限）也走降级扫描，保证可用性
  }
  const ignoreRules = await readRootGitignore(rootDir)
  return scanDirectoryFallback(rootDir, { cap: options.maxEntries, ignoreRules })
}

// ===== 内容搜索 =====

/** rg --json 解析出的原始命中 */
export interface RawContentHit {
  path: string
  line: number
  snippet: string
}

/** 规范化摘要片段：去首尾空白并截断 */
function normalizeSnippet(text: string): string {
  const trimmed = text.trim()
  return trimmed.length > SNIPPET_MAX_LENGTH ? `${trimmed.slice(0, SNIPPET_MAX_LENGTH)}…` : trimmed
}

/**
 * 解析 `rg --json` 输出为命中列表（纯函数，便于测试）。
 * 只消费 type=match 的事件；命中数超过 limit 时截断。
 */
export function parseRgContentJson(stdout: string, limit: number): { hits: RawContentHit[]; truncated: boolean } {
  const hits: RawContentHit[] = []
  let truncated = false
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object') continue
    const event = parsed as Record<string, unknown>
    if (event.type !== 'match') continue
    const data = event.data
    if (!data || typeof data !== 'object') continue
    const dataRecord = data as Record<string, unknown>
    const pathField = dataRecord.path as { text?: unknown } | undefined
    const linesField = dataRecord.lines as { text?: unknown } | undefined
    const pathText = pathField && typeof pathField.text === 'string' ? pathField.text : ''
    const lineNumber = typeof dataRecord.line_number === 'number' ? dataRecord.line_number : 0
    const lineText = linesField && typeof linesField.text === 'string' ? linesField.text : ''
    if (!pathText || lineNumber <= 0) continue
    if (hits.length >= limit) {
      truncated = true
      break
    }
    hits.push({
      path: normalizeRelative(pathText),
      line: lineNumber,
      snippet: normalizeSnippet(lineText.replace(/\r?\n$/, '')),
    })
  }
  return { hits, truncated }
}

/** 使用 rg --json 搜索单个目录中的内容 */
async function searchContentWithRg(
  dir: string,
  query: string,
  options: { limit: number; rgPath: string; caseSensitive: boolean; literal: boolean; runner: ProcessRunner },
): Promise<{ ok: boolean; hits: RawContentHit[]; truncated: boolean }> {
  const args = ['--json', '--color', 'never', '--hidden', '--no-require-git', '--glob', '!.git', '--max-count', String(Math.min(options.limit, 50))]
  if (options.literal) args.push('--fixed-strings')
  if (options.caseSensitive) args.push('--case-sensitive')
  else args.push('--ignore-case')
  args.push('--', query)
  const result = await options.runner(options.rgPath, args, {
    cwd: dir,
    timeoutMs: RG_CONTENT_TIMEOUT_MS,
    maxOutputBytes: RG_CONTENT_MAX_OUTPUT_BYTES,
  })
  const truncatedCleanly = result.outputTruncated && !result.error && !result.timedOut
  if (!truncatedCleanly && (result.error || result.timedOut || (result.code !== 0 && result.code !== 1))) {
    return { ok: false, hits: [], truncated: false }
  }
  const parsed = parseRgContentJson(result.stdout, options.limit)
  return {
    ok: true,
    hits: parsed.hits,
    truncated: parsed.truncated || result.outputTruncated,
  }
}

/** 降级内容搜索：异步扫描文本文件并逐行匹配 */
async function searchContentFallback(
  rootDir: string,
  query: string,
  options: { limit: number; caseSensitive: boolean; literal: boolean; ignoreRules: readonly GitignoreRule[] },
): Promise<{ hits: RawContentHit[]; truncated: boolean }> {
  // 多扫 1 个文件以准确判断目录文件总数是否超过上限
  const scanned = await scanDirectoryFallback(rootDir, {
    cap: FALLBACK_CONTENT_MAX_FILES + 1,
    ignoreRules: options.ignoreRules,
  })
  let truncated = scanned.files.length > FALLBACK_CONTENT_MAX_FILES
  const filesToScan = truncated ? scanned.files.slice(0, FALLBACK_CONTENT_MAX_FILES) : scanned.files
  const needle = options.caseSensitive ? query : query.toLowerCase()
  let compiledRegex: RegExp | null = null
  if (!options.literal) {
    try {
      compiledRegex = new RegExp(query, options.caseSensitive ? '' : 'i')
    } catch {
      compiledRegex = null
    }
  }
  const hits: RawContentHit[] = []
  let cursor = 0

  const matchesLine = (line: string): boolean => {
    if (compiledRegex) return compiledRegex.test(line)
    return options.caseSensitive ? line.includes(needle) : line.toLowerCase().includes(needle)
  }

  const worker = async (): Promise<void> => {
    while (cursor < filesToScan.length && hits.length < options.limit) {
      const rel = filesToScan[cursor++]
      if (!rel) return
      const abs = resolve(rootDir, rel)
      try {
        const stats = await stat(abs)
        if (!stats.isFile() || stats.size > FALLBACK_CONTENT_MAX_FILE_BYTES) continue
        const buffer = await readFile(abs)
        // 简单二进制判定：前 1KB 出现 NUL 字节则跳过
        const probeLength = Math.min(buffer.length, 1024)
        let binary = false
        for (let i = 0; i < probeLength; i++) {
          if (buffer[i] === 0) {
            binary = true
            break
          }
        }
        if (binary) continue
        const lines = buffer.toString('utf-8').split(/\r?\n/)
        for (let i = 0; i < lines.length; i++) {
          const lineText = lines[i] ?? ''
          if (!matchesLine(lineText)) continue
          if (hits.length >= options.limit) {
            truncated = true
            return
          }
          hits.push({ path: rel, line: i + 1, snippet: normalizeSnippet(lineText) })
        }
      } catch {
        // 忽略不可读文件
      }
    }
  }

  const workers: Promise<void>[] = []
  for (let i = 0; i < FALLBACK_CONCURRENCY; i++) workers.push(worker())
  await Promise.all(workers)
  return { hits, truncated }
}

// ===== 运行时工厂 =====

/** 组内扫描目标描述 */
interface ContentTarget {
  dir: string
  source: WorkspaceFileSource
  /** true 表示命中路径返回相对路径（根目录），false 返回绝对路径（附加目录） */
  relative: boolean
}

/** 解析附加路径条目：支持单文件与目录 */
function buildAttachedEntries(
  pathValue: string,
  source: WorkspaceFileSource,
  options: { kind: 'file' | 'dir'; files?: string[]; dirs?: string[] },
): WorkspaceFileSearchEntry[] {
  const entries: WorkspaceFileSearchEntry[] = []
  const attachedPath = resolve(pathValue)
  if (options.kind === 'file') {
    entries.push({
      name: basename(attachedPath),
      path: attachedPath,
      type: 'file',
      source,
    })
    return entries
  }
  const dirName = basename(attachedPath)
  entries.push({
    name: dirName === 'workspace-files' ? '项目文件' : dirName,
    path: attachedPath,
    type: 'dir',
    source,
  })
  const files = options.files ?? []
  for (const file of files) {
    entries.push({
      name: basename(file),
      path: resolve(attachedPath, file),
      type: 'file',
      source,
    })
  }
  for (const dir of options.dirs ?? []) {
    entries.push({
      name: basename(dir),
      path: resolve(attachedPath, dir),
      type: 'dir',
      source,
    })
  }
  return entries
}

/** 构造一个工作区文件索引运行时 */
export function createWorkspaceFileIndexRuntime(options: WorkspaceFileIndexRuntimeOptions = {}): WorkspaceFileIndexRuntime {
  const resolved: ResolvedOptions = {
    rgPath: options.rgPath,
    now: options.now ?? (() => Date.now()),
    ttlMs: options.ttlMs ?? WORKSPACE_FILE_INDEX_TTL_MS,
    staleMaxAgeMs: options.staleMaxAgeMs ?? WORKSPACE_FILE_INDEX_STALE_MAX_AGE_MS,
    maxEntries: options.maxEntries ?? DEFAULT_INDEX_ENTRY_CAP,
    runner: options.runProcess ?? runProcess,
  }
  const cache = new Map<string, CacheEntry>()
  const inflight = new Map<string, Promise<IndexSnapshot>>()
  /** 健康态诊断字段：最近一次扫描耗时/完成时间与最近一次缓存失效时间 */
  let lastScanDurationMs: number | undefined
  let lastScanCompletedAt: number | undefined
  let lastInvalidatedAt: number | undefined
  /** 供健康态探测的 rg 路径缓存（未探测前为 undefined） */
  let probeRgPath: string | null | undefined

  const resolveProbeRgPath = (): string | null => {
    if (resolved.rgPath !== undefined) return resolved.rgPath
    if (probeRgPath === undefined) probeRgPath = detectRipgrepPath()
    return probeRgPath
  }

  /** 执行一次完整索引扫描（根目录 + 会话级附加路径 + 工作区级附加路径） */
  const scanSnapshot = async (
    safeRoot: string,
    sessionPaths: string[],
    additionalPaths: string[],
  ): Promise<IndexSnapshot> => {
    const sessionEntries: WorkspaceFileSearchEntry[] = []
    const workspaceEntries: WorkspaceFileSearchEntry[] = []

    // 根目录（session 来源，相对路径）
    const rootScanned = await scanRootEntries(safeRoot, resolved, resolveProbeRgPath)
    ensureDirEntries(
      rootScanned.files,
      rootScanned.dirs,
      (relativePath, type) => ({
        name: basename(relativePath),
        path: relativePath,
        type,
        source: 'session',
      }),
      sessionEntries,
      resolved.maxEntries,
    )

    // 会话级附加路径（绝对路径，计入 session 分组）
    for (const sessionPath of sessionPaths) {
      if (sessionEntries.length >= resolved.maxEntries) break
      await appendAttachedPath(sessionPath, 'session', sessionEntries)
    }

    // 工作区级附加路径（绝对路径，计入 workspace 分组）
    for (const additionalPath of additionalPaths) {
      if (workspaceEntries.length >= resolved.maxEntries) break
      await appendAttachedPath(additionalPath, 'workspace', workspaceEntries)
    }

    return { sessionEntries, workspaceEntries }
  }

  /** 读取并追加单个附加路径（文件直接加入；目录扫描其下文件与子目录） */
  const appendAttachedPath = async (
    pathValue: string,
    source: WorkspaceFileSource,
    target: WorkspaceFileSearchEntry[],
  ): Promise<void> => {
    const attachedPath = resolve(pathValue)
    const name = basename(attachedPath)
    if (DEFAULT_IGNORE_FILES.has(name)) return
    let stats
    try {
      stats = await stat(attachedPath)
    } catch {
      return
    }
    if (stats.isFile()) {
      target.push(...buildAttachedEntries(pathValue, source, { kind: 'file' }))
      return
    }
    if (!stats.isDirectory()) return
    if (DEFAULT_IGNORE_DIRS.has(name)) return
    const remaining = resolved.maxEntries - target.length
    if (remaining <= 0) return
    const rgPath = resolveProbeRgPath()
    let scanned: ScannedEntries
    if (rgPath) {
      const rgFiles = await listFilesWithRg(attachedPath, rgPath, remaining, resolved.runner)
      if (rgFiles.ok) {
        const dirs = new Set<string>()
        for (const file of rgFiles.files) collectAncestorDirs(file, dirs)
        scanned = { files: rgFiles.files, dirs: [...dirs] }
      } else {
        const ignoreRules = await readRootGitignore(attachedPath)
        scanned = await scanDirectoryFallback(attachedPath, { cap: remaining, ignoreRules })
      }
    } else {
      const ignoreRules = await readRootGitignore(attachedPath)
      scanned = await scanDirectoryFallback(attachedPath, { cap: remaining, ignoreRules })
    }
    const built = buildAttachedEntries(pathValue, source, {
      kind: 'dir',
      files: scanned.files,
      dirs: scanned.dirs,
    })
    for (const entry of built) {
      if (target.length >= resolved.maxEntries) break
      target.push(entry)
    }
  }

  /** 写入缓存并做简单容量淘汰 */
  const writeCache = (key: string, roots: string[], data: IndexSnapshot): void => {
    const nowMs = resolved.now()
    cache.delete(key)
    cache.set(key, {
      roots,
      createdAt: nowMs,
      expiresAt: nowMs + resolved.ttlMs,
      data,
    })
    while (cache.size > CACHE_MAX_ENTRIES) {
      const oldestKey = cache.keys().next().value
      if (typeof oldestKey !== 'string') break
      cache.delete(oldestKey)
    }
  }

  /** 发起（或复用）一次索引扫描 */
  const requestScan = (
    key: string,
    safeRoot: string,
    sessionPaths: string[],
    additionalPaths: string[],
    roots: string[],
  ): Promise<IndexSnapshot> => {
    const existing = inflight.get(key)
    if (existing) return existing
    const scanStartedAt = resolved.now()
    const task = scanSnapshot(safeRoot, sessionPaths, additionalPaths)
      .then((data) => {
        writeCache(key, roots, data)
        lastScanCompletedAt = resolved.now()
        lastScanDurationMs = lastScanCompletedAt - scanStartedAt
        return data
      })
      .finally(() => {
        inflight.delete(key)
      })
    inflight.set(key, task)
    return task
  }

  /** 后台静默刷新（忽略错误，已有旧数据可继续服务） */
  const refreshInBackground = (
    key: string,
    safeRoot: string,
    sessionPaths: string[],
    additionalPaths: string[],
    roots: string[],
  ): void => {
    void requestScan(key, safeRoot, sessionPaths, additionalPaths, roots).catch(() => {
      // 后台刷新失败不影响当前返回，下次查询会重试
    })
  }

  const searchFiles = async (input: WorkspaceFileSearchInput): Promise<WorkspaceFileSearchResult> => {
    const safeRoot = resolve(input.rootPath)
    const additionalPaths = (input.additionalPaths ?? []).map((entry) => resolve(entry))
    const sessionPaths = (input.sessionPaths ?? []).map((entry) => resolve(entry))
    const limit = Math.max(1, Math.min(500, Math.floor(input.limit ?? 20)))
    const key = JSON.stringify([safeRoot, additionalPaths, sessionPaths])
    const roots = [safeRoot, ...additionalPaths, ...sessionPaths]
    const nowMs = resolved.now()

    let snapshot: IndexSnapshot | null = null
    const cached = cache.get(key)
    if (cached && nowMs < cached.expiresAt) {
      snapshot = cached.data
    } else if (cached && nowMs - cached.createdAt < resolved.staleMaxAgeMs) {
      // Stale-While-Revalidate：先返回旧缓存，后台静默刷新
      snapshot = cached.data
      refreshInBackground(key, safeRoot, sessionPaths, additionalPaths, roots)
    } else {
      snapshot = await requestScan(key, safeRoot, sessionPaths, additionalPaths, roots)
    }

    // 缓存数据只读复用：每次返回构造新数组与新对象（评分字段写入副本）
    const rootEntries = [...snapshot.sessionEntries]
    const workspaceEntries = [...snapshot.workspaceEntries]
    const query = input.query.trim().toLowerCase()

    if (!query) {
      // 空 query：目录优先排序后再截断，保证文件夹结构完整可见
      sortDirsFirst(rootEntries)
      sortDirsFirst(workspaceEntries)
      const maxPerGroup = Math.max(limit, BROWSE_LIMIT_PER_GROUP)
      const sessionSlice = rootEntries.slice(0, maxPerGroup)
      const workspaceSlice = workspaceEntries.slice(0, maxPerGroup)
      const combined = [...sessionSlice, ...workspaceSlice]
      sortDirsFirst(combined)
      const capped = combined.length > BROWSE_TOTAL_CAP ? combined.slice(0, BROWSE_TOTAL_CAP) : combined
      return {
        entries: capped,
        total: rootEntries.length + workspaceEntries.length,
        sessionEntries: sessionSlice,
        workspaceEntries: workspaceSlice,
      }
    }

    const sessionMatched = scoreAndSort(rootEntries, query)
    const workspaceMatched = scoreAndSort(workspaceEntries, query)
    const totalMatched = sessionMatched.length + workspaceMatched.length

    let sessionSlice: WorkspaceFileSearchEntry[]
    let workspaceSlice: WorkspaceFileSearchEntry[]
    if (totalMatched <= limit) {
      sessionSlice = sessionMatched
      workspaceSlice = workspaceMatched
    } else {
      const sessionQuota = Math.max(
        sessionMatched.length > 0 ? 1 : 0,
        Math.round(limit * sessionMatched.length / totalMatched),
      )
      const workspaceQuota = Math.max(
        workspaceMatched.length > 0 ? 1 : 0,
        limit - sessionQuota,
      )
      sessionSlice = sessionMatched.slice(0, sessionQuota)
      workspaceSlice = workspaceMatched.slice(0, workspaceQuota)
    }

    const entries = [...sessionSlice, ...workspaceSlice]
    entries.sort(compareScoredEntries)
    return {
      entries,
      total: totalMatched,
      sessionEntries: sessionSlice,
      workspaceEntries: workspaceSlice,
    }
  }

  const searchContents = async (input: WorkspaceFileContentSearchInput): Promise<WorkspaceFileContentSearchResult> => {
    const query = input.query.trim()
    if (!query) return { hits: [], total: 0, truncated: false }
    const limit = Math.max(1, Math.min(200, Math.floor(input.limit ?? 50)))
    const caseSensitive = input.caseSensitive ?? false
    const literal = input.literal ?? true
    const safeRoot = resolve(input.rootPath)
    const targets: ContentTarget[] = [{ dir: safeRoot, source: 'session', relative: true }]
    for (const sessionPath of input.sessionPaths ?? []) {
      targets.push({ dir: resolve(sessionPath), source: 'session', relative: false })
    }
    for (const additionalPath of input.additionalPaths ?? []) {
      targets.push({ dir: resolve(additionalPath), source: 'workspace', relative: false })
    }

    const rgPath = resolveProbeRgPath()
    const hits: WorkspaceFileContentHit[] = []
    let truncated = false

    for (const target of targets) {
      if (hits.length >= limit) {
        truncated = true
        break
      }
      let stats
      try {
        stats = await stat(target.dir)
      } catch {
        continue
      }
      if (!stats.isDirectory()) continue
      const remaining = limit - hits.length
      let rawHits: RawContentHit[] = []
      let groupTruncated = false
      let handled = false
      if (rgPath) {
        const rgResult = await searchContentWithRg(target.dir, query, {
          limit: remaining,
          rgPath,
          caseSensitive,
          literal,
          runner: resolved.runner,
        })
        if (rgResult.ok) {
          rawHits = rgResult.hits
          groupTruncated = rgResult.truncated
          handled = true
        }
      }
      if (!handled) {
        const ignoreRules = await readRootGitignore(target.dir)
        const fallback = await searchContentFallback(target.dir, query, {
          limit: remaining,
          caseSensitive,
          literal,
          ignoreRules,
        })
        rawHits = fallback.hits
        groupTruncated = fallback.truncated
      }
      for (const hit of rawHits) {
        if (hits.length >= limit) {
          truncated = true
          break
        }
        const hitPath = target.relative ? hit.path : resolve(target.dir, hit.path)
        hits.push({
          name: basename(hit.path),
          path: hitPath,
          line: hit.line,
          snippet: hit.snippet,
          source: target.source,
        })
      }
      if (groupTruncated) truncated = true
    }

    return { hits, total: hits.length, truncated }
  }

  const invalidate = (rootPath?: string): void => {
    lastInvalidatedAt = resolved.now()
    if (!rootPath) {
      cache.clear()
      return
    }
    const target = resolve(rootPath)
    for (const [key, entry] of cache) {
      if (entry.roots.includes(target)) cache.delete(key)
    }
  }

  const getCacheStatus = (): WorkspaceFileIndexCacheStatus => {
    const rgPath = resolveProbeRgPath()
    return {
      rgAvailable: rgPath !== null,
      ...(rgPath !== null ? { rgPath } : {}),
      cacheEntries: cache.size,
      activeScans: inflight.size,
      ttlMs: resolved.ttlMs,
      staleMaxAgeMs: resolved.staleMaxAgeMs,
      ...(lastScanDurationMs !== undefined ? { lastScanDurationMs } : {}),
      ...(lastScanCompletedAt !== undefined ? { lastScanCompletedAt } : {}),
      ...(lastInvalidatedAt !== undefined ? { lastInvalidatedAt } : {}),
    }
  }

  return { searchFiles, searchContents, invalidate, getCacheStatus }
}

// ===== 默认单例（IPC 与 control-rpc 共用） =====

let defaultRuntime: WorkspaceFileIndexRuntime | null = null

/** 获取默认运行时（惰性创建） */
function getDefaultRuntime(): WorkspaceFileIndexRuntime {
  if (!defaultRuntime) defaultRuntime = createWorkspaceFileIndexRuntime()
  return defaultRuntime
}

/** 搜索工作区文件（索引 + 路径模糊评分） */
export function searchWorkspaceFiles(input: WorkspaceFileSearchInput): Promise<WorkspaceFileSearchResult> {
  return getDefaultRuntime().searchFiles(input)
}

/** 搜索工作区文件内容（Grep 模式） */
export function searchWorkspaceFileContents(input: WorkspaceFileContentSearchInput): Promise<WorkspaceFileContentSearchResult> {
  return getDefaultRuntime().searchContents(input)
}

/** 失效默认运行时的文件索引缓存（由工作区 watcher 变更事件调用） */
export function invalidateWorkspaceFileIndex(rootPath?: string): void {
  defaultRuntime?.invalidate(rootPath)
}

/**
 * 只读诊断默认运行时的文件索引缓存状态（未创建过的运行时返回零态，不触发任何扫描）。
 */
export function getWorkspaceFileIndexCacheStatus(): WorkspaceFileIndexCacheStatus {
  if (defaultRuntime) return defaultRuntime.getCacheStatus()
  const rgPath = detectRipgrepPath()
  return {
    rgAvailable: rgPath !== null,
    ...(rgPath !== null ? { rgPath } : {}),
    cacheEntries: 0,
    activeScans: 0,
    ttlMs: WORKSPACE_FILE_INDEX_TTL_MS,
    staleMaxAgeMs: WORKSPACE_FILE_INDEX_STALE_MAX_AGE_MS,
  }
}
