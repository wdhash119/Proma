/**
 * 跨工具共享记忆的离线降级引擎（纯 Node、零 Electron 依赖、零 Bun 专有 API）。
 *
 * 边界：
 * - 只读：listWorkspaces / getContext / search / inspect；
 * - 受控候选追加：propose 仅原子追加单条 JSONL 候选到
 *   `<configDir>/agent-workspaces/<slug>/memory/.candidates/external-mcp.jsonl`，
 *   与主进程 `memory-candidate-service.ts` 格式 100% 兼容；
 * - 绝不修改任何主记忆 `.md` 文件（受控写入必须通过在线 Local API）。
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { MemoryCandidateRecord } from '@proma/shared'
import {
  getGlobalMemoryFilePath,
  getWorkspaceMemoryDir,
  getWorkspacesIndexPath,
  resolveConfigDir,
  type PathOptions,
} from './paths'

const GLOBAL_PROFILE_TARGET = 'global-profile'
const PROJECT_INDEX_TARGET = 'MEMORY.md'
const CANDIDATES_DIR_NAME = '.candidates'
const EXTERNAL_MCP_SESSION_ID = 'external-mcp'
const MAX_MEMORY_FILE_BYTES = 512 * 1024
const MAX_RULE_CHARS = 800
const MAX_EVIDENCE_CHARS = 800
const MAX_PITFALL_CHARS = 600
const MAX_TARGET_CHARS = 120

const HIDDEN_THEME_NAME_KEYS = new Set([
  'memory.md',
  'user-profile.md',
  'user_profile.md',
  'project-preferences.md',
])

const TARGET_BUDGET_CHARS: Record<string, number> = {
  'global-profile': 5000,
  'MEMORY.md': 3500,
}

export type OfflineMemoryTier = 'main' | 'subagent' | 'headless'

const TIER_BUDGETS: Record<OfflineMemoryTier, { profileBudgetChars: number; indexBudgetChars: number }> = {
  main: { profileBudgetChars: 1200, indexBudgetChars: 1500 },
  subagent: { profileBudgetChars: 0, indexBudgetChars: 600 },
  headless: { profileBudgetChars: 400, indexBudgetChars: 600 },
}

const SCAFFOLD_PLACEHOLDER_PREFIXES = [
  '此文件记录换个新项目也成立的个人背景',
  '此文件维护主题入口和适用条件',
  '暂无已确认的项目记忆',
] as const

const OFFLINE_CONTEXT_NOTICE =
  '当前为离线静态快照（Proma 未启动或未配置 API Token），仅供只读参考；如需 FTS5 混合检索或受控写入请启动 Proma 并配置 Token。'

interface WorkspaceIndexEntry {
  id: string
  name: string
  slug: string
  projectRootPath?: string
  archivedAt?: number
  updatedAt?: number
}

interface WorkspacesIndexFile {
  version?: number
  workspaces?: WorkspaceIndexEntry[]
}

export interface OfflineWorkspaceSummary {
  slug: string
  name: string
  projectRootPath?: string
  themeCount: number
  totalChars: number
  updatedAt?: number
}

export interface OfflineMemoryContextResult {
  mode: 'offline'
  workspaceSlug: string | null
  tier: OfflineMemoryTier
  profileBlock?: string
  indexBlock?: string
  profileTruncated: boolean
  indexTruncated: boolean
  themeCount: number
  notice: string
}

export interface OfflineMemorySearchHit {
  source: string
  target: string
  line: number
  text: string
  score: number
  workspaceSlug?: string
  projectName?: string
}

export interface OfflineMemorySearchResult {
  mode: 'offline'
  query: string
  workspaceSlug: string | null
  results: OfflineMemorySearchHit[]
}

export interface OfflineMemoryDocument {
  mode: 'offline'
  target: string
  kind: 'global-profile' | 'project-index' | 'project-theme'
  content: string
  revision: string
  chars: number
  path: string
  budgetChars?: number
}

export interface OfflineProposeInput {
  workspaceSlug: string
  rule: string
  evidence: string
  pitfall?: string
  target?: string
  source?: string
}

function hashContent(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

const EMPTY_CONTENT_REVISION = hashContent('')

function countChars(content: string): number {
  return content.replace(/\s/g, '').length
}

function memoryNameKey(name: string): string {
  return basename(name).trim().normalize('NFC').toLowerCase()
}

function isSafeWorkspaceSlug(slug: string): boolean {
  return Boolean(slug)
    && slug !== '.'
    && slug !== '..'
    && !slug.startsWith('.')
    && !slug.includes('/')
    && !slug.includes('\\')
    && !slug.includes('\0')
}

function assertSafeWorkspaceSlug(rawSlug: string): string {
  const slug = rawSlug.trim()
  if (!isSafeWorkspaceSlug(slug)) {
    throw new Error(`非法的工作区 slug：${rawSlug}`)
  }
  return slug
}

function readWorkspacesIndex(pathOpts: PathOptions = {}): WorkspaceIndexEntry[] {
  const indexPath = getWorkspacesIndexPath(pathOpts)
  if (!existsSync(indexPath)) return []
  try {
    const parsed = JSON.parse(readFileSync(indexPath, 'utf-8')) as WorkspacesIndexFile | null
    if (!parsed || !Array.isArray(parsed.workspaces)) return []
    return parsed.workspaces.filter(
      (item): item is WorkspaceIndexEntry =>
        Boolean(item)
        && typeof item.slug === 'string'
        && isSafeWorkspaceSlug(item.slug)
        && typeof item.name === 'string',
    )
  } catch {
    return []
  }
}

function normalizePathForMatch(rawPath: string): string {
  const resolved = resolve(rawPath)
  let real = resolved
  try {
    real = realpathSync.native(resolved)
  } catch {
    real = resolved
  }
  let normalized = real.replace(/\\/g, '/')
  // 去掉末尾斜杠（保留根目录 `/` 或盘符根 `C:/`）
  if (normalized.length > 1 && !/^[a-zA-Z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, '')
  }
  if (process.platform === 'win32') {
    normalized = normalized.toLowerCase()
  }
  return normalized
}

/**
 * 根据项目根目录或当前 cwd 自动匹配绑定的 Proma 工作区 slug。
 * 支持 Windows 大小写归一化、realpath 解析与最长前缀匹配。
 */
export function resolveWorkspaceSlugByProjectRoot(
  projectRootOrCwd: string,
  pathOpts: PathOptions = {},
): string | undefined {
  const input = projectRootOrCwd.trim()
  if (!input) return undefined
  const targetNorm = normalizePathForMatch(input)
  const workspaces = readWorkspacesIndex(pathOpts)

  let bestSlug: string | undefined
  let bestLength = -1
  let bestArchived = true

  for (const ws of workspaces) {
    if (!ws.projectRootPath || typeof ws.projectRootPath !== 'string') continue
    const rootNorm = normalizePathForMatch(ws.projectRootPath)
    if (!rootNorm) continue
    const rootPrefix = rootNorm.endsWith('/') ? rootNorm : `${rootNorm}/`
    const isMatch = targetNorm === rootNorm || targetNorm.startsWith(rootPrefix)
    if (!isMatch) continue

    const isArchived = typeof ws.archivedAt === 'number' && ws.archivedAt > 0
    // 优先最长前缀匹配；同长度时优先未归档工作区。
    if (
      rootNorm.length > bestLength
      || (rootNorm.length === bestLength && bestArchived && !isArchived)
    ) {
      bestSlug = ws.slug
      bestLength = rootNorm.length
      bestArchived = isArchived
    }
  }

  return bestSlug
}

function safeReadMemoryFile(filePath: string): { content: string; chars: number; revision: string; mtimeMs: number } | null {
  let stats: ReturnType<typeof lstatSync>
  try {
    stats = lstatSync(filePath)
  } catch {
    return null
  }
  if (stats.isSymbolicLink()) {
    throw new Error(`记忆符号链接不被接受：${filePath}`)
  }
  if (!stats.isFile()) {
    throw new Error(`记忆目标不是普通文件：${filePath}`)
  }
  if (stats.size > MAX_MEMORY_FILE_BYTES) {
    throw new Error(`记忆文件超过 512 KiB，请先按主题拆分：${filePath}`)
  }
  const content = readFileSync(filePath, 'utf-8')
  return {
    content,
    chars: countChars(content),
    revision: hashContent(content),
    mtimeMs: Math.round(stats.mtimeMs),
  }
}

function listThemeFiles(memoryDir: string): string[] {
  if (!existsSync(memoryDir)) return []
  try {
    return readdirSync(memoryDir)
      .filter((name) => name.endsWith('.md') && !name.startsWith('.'))
      .filter((name) => !HIDDEN_THEME_NAME_KEYS.has(memoryNameKey(name)))
      .sort()
  } catch {
    return []
  }
}

/** 列出离线工作区记忆概况。 */
export function listOfflineMemoryWorkspaces(pathOpts: PathOptions = {}): {
  mode: 'offline'
  workspaces: OfflineWorkspaceSummary[]
} {
  const workspaces = readWorkspacesIndex(pathOpts).map((ws): OfflineWorkspaceSummary => {
    const memoryDir = getWorkspaceMemoryDir(ws.slug, pathOpts)
    const themes = listThemeFiles(memoryDir)
    let totalChars = 0
    let latestMtime = typeof ws.updatedAt === 'number' ? ws.updatedAt : undefined

    for (const fileName of [PROJECT_INDEX_TARGET, ...themes]) {
      try {
        const file = safeReadMemoryFile(join(memoryDir, fileName))
        if (!file) continue
        totalChars += file.chars
        if (latestMtime === undefined || file.mtimeMs > latestMtime) {
          latestMtime = file.mtimeMs
        }
      } catch {
        // 跳过符号链接或超限文件，避免单个异常阻断概况列表。
      }
    }

    return {
      slug: ws.slug,
      name: ws.name,
      ...(ws.projectRootPath ? { projectRootPath: ws.projectRootPath } : {}),
      themeCount: themes.length,
      totalChars,
      ...(latestMtime !== undefined ? { updatedAt: latestMtime } : {}),
    }
  })

  workspaces.sort((left, right) => {
    const leftHas = left.totalChars > 0 ? 1 : 0
    const rightHas = right.totalChars > 0 ? 1 : 0
    if (leftHas !== rightHas) return rightHas - leftHas
    return (right.updatedAt ?? 0) - (left.updatedAt ?? 0)
  })

  return { mode: 'offline', workspaces }
}

function isMeaningfulInjectedContent(content: string): boolean {
  const lines = content.replace(/\r\n/g, '\n').split('\n')
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    if (SCAFFOLD_PLACEHOLDER_PREFIXES.some((prefix) => line.startsWith(prefix))) continue
    return true
  }
  return false
}

function truncateMemoryByLines(content: string, budgetChars: number): { text: string; truncated: boolean } {
  const normalized = content.replace(/\r\n/g, '\n').trim()
  if (budgetChars <= 0 || !normalized) return { text: '', truncated: false }
  if (normalized.length <= budgetChars) return { text: normalized, truncated: false }

  const lines = normalized.split('\n')
  const kept: string[] = []
  let totalChars = 0
  for (const line of lines) {
    const nextLength = kept.length === 0 ? line.length : totalChars + 1 + line.length
    if (nextLength > budgetChars) break
    kept.push(line)
    totalChars = nextLength
  }
  if (kept.length === 0) {
    return { text: lines[0]!.slice(0, budgetChars), truncated: true }
  }
  return { text: kept.join('\n').trimEnd(), truncated: true }
}

/** 读取离线分档有界上下文快照（Layer 4）。 */
export function getOfflineMemoryContext(
  workspaceSlug: string | undefined,
  tier: OfflineMemoryTier = 'main',
  pathOpts: PathOptions = {},
): OfflineMemoryContextResult {
  const budget = TIER_BUDGETS[tier]
  const safeSlug = workspaceSlug ? assertSafeWorkspaceSlug(workspaceSlug) : undefined

  let profileBlock: string | undefined
  let profileTruncated = false
  if (budget.profileBudgetChars > 0) {
    try {
      const profile = safeReadMemoryFile(getGlobalMemoryFilePath(pathOpts))
      if (profile && isMeaningfulInjectedContent(profile.content)) {
        const sliced = truncateMemoryByLines(profile.content, budget.profileBudgetChars)
        if (sliced.text) {
          profileBlock = sliced.text
          profileTruncated = sliced.truncated
        }
      }
    } catch {
      // 离线快照忽略异常文件
    }
  }

  let indexBlock: string | undefined
  let indexTruncated = false
  let themeCount = 0
  if (safeSlug) {
    const memoryDir = getWorkspaceMemoryDir(safeSlug, pathOpts)
    themeCount = listThemeFiles(memoryDir).length
    if (budget.indexBudgetChars > 0) {
      try {
        const index = safeReadMemoryFile(join(memoryDir, PROJECT_INDEX_TARGET))
        if (index && isMeaningfulInjectedContent(index.content)) {
          const sliced = truncateMemoryByLines(index.content, budget.indexBudgetChars)
          if (sliced.text) {
            indexBlock = sliced.text
            indexTruncated = sliced.truncated
          }
        }
      } catch {
        // 离线快照忽略异常文件
      }
    }
  }

  return {
    mode: 'offline',
    workspaceSlug: safeSlug ?? null,
    tier,
    ...(profileBlock ? { profileBlock } : {}),
    ...(indexBlock ? { indexBlock } : {}),
    profileTruncated,
    indexTruncated,
    themeCount,
    notice: OFFLINE_CONTEXT_NOTICE,
  }
}

// ===== 轻量中英词法检索（与 memory-service.ts 打分口径一致） =====

const CJK_BIGRAM_WEIGHT = 1.2
const CJK_SINGLE_WEIGHT = 0.8
const CJK_DOUBLE_WEIGHT = 1.6
const CJK_PHRASE_WEIGHT = 3
const ASCII_FULL_TOKEN_WEIGHT = 5
const ASCII_SUB_TOKEN_WEIGHT = 1.2
const OTHER_WORD_WEIGHT = 5
const ASCII_RUN_PATTERN = /[a-z0-9][a-z0-9._:/\\-]*/g
const ASCII_SEPARATOR_PATTERN = /[._:/\\-]+/
const ASCII_TRAILING_SEPARATOR_PATTERN = /[._:/\\-]+$/

interface QueryTerm {
  kind: 'cjk' | 'ascii-full' | 'ascii-sub' | 'word'
  text: string
  weight: number
}

interface ParsedQuery {
  terms: QueryTerm[]
  phrases: string[]
  totalWeight: number
}

function isCjkChar(char: string): boolean {
  const code = char.codePointAt(0) ?? 0
  return (code >= 0x3400 && code <= 0x4dbf)
    || (code >= 0x4e00 && code <= 0x9fff)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0x3040 && code <= 0x30ff)
    || (code >= 0xac00 && code <= 0xd7af)
}

function extractCjkRuns(text: string): string[] {
  const runs: string[] = []
  let current = ''
  for (const char of text) {
    if (isCjkChar(char)) {
      current += char
    } else if (current) {
      runs.push(current)
      current = ''
    }
  }
  if (current) runs.push(current)
  return runs
}

function extractAsciiTokens(text: string): string[] {
  const tokens: string[] = []
  for (const match of text.matchAll(ASCII_RUN_PATTERN)) {
    const token = match[0].replace(ASCII_TRAILING_SEPARATOR_PATTERN, '')
    if (token) tokens.push(token)
  }
  return tokens
}

function extractAsciiSubTokens(token: string): string[] {
  return token.split(ASCII_SEPARATOR_PATTERN).filter((seg) => seg.length >= 2 && seg !== token)
}

function extractOtherWords(text: string): string[] {
  const stripped = Array.from(text)
    .map((ch) => (isCjkChar(ch) || /[a-z0-9]/.test(ch) ? ' ' : ch))
    .join('')
  return stripped.split(/[\s\p{P}]+/u).map((w) => w.trim()).filter(Boolean)
}

function buildQuery(query: string): ParsedQuery {
  const normalized = query.toLowerCase().trim()
  const terms: QueryTerm[] = []
  const phrases: string[] = []
  const seen = new Set<string>()

  const pushTerm = (kind: QueryTerm['kind'], text: string, weight: number): void => {
    const key = `${kind}:${text}`
    if (seen.has(key)) return
    seen.add(key)
    terms.push({ kind, text, weight })
  }

  for (const run of extractCjkRuns(normalized)) {
    if (run.length === 1) pushTerm('cjk', run, CJK_SINGLE_WEIGHT)
    else if (run.length === 2) pushTerm('cjk', run, CJK_DOUBLE_WEIGHT)
    else {
      for (let i = 0; i + 1 < run.length; i += 1) {
        pushTerm('cjk', run.slice(i, i + 2), CJK_BIGRAM_WEIGHT)
      }
      if (!phrases.includes(run)) phrases.push(run)
    }
  }

  for (const token of extractAsciiTokens(normalized)) {
    pushTerm('ascii-full', token, ASCII_FULL_TOKEN_WEIGHT)
    for (const seg of extractAsciiSubTokens(token)) pushTerm('ascii-sub', seg, ASCII_SUB_TOKEN_WEIGHT)
  }

  for (const word of extractOtherWords(normalized)) pushTerm('word', word, OTHER_WORD_WEIGHT)

  const totalWeight = terms.reduce((sum, t) => sum + t.weight, 0) + phrases.length * CJK_PHRASE_WEIGHT
  return { terms, phrases, totalWeight }
}

function scoreLine(parsed: ParsedQuery, loweredLine: string): number {
  if (parsed.totalWeight <= 0) return 0
  let matched = 0
  let lineTokens: Set<string> | undefined

  for (const term of parsed.terms) {
    if (term.kind === 'ascii-sub') {
      if (!lineTokens) {
        lineTokens = new Set<string>()
        for (const tok of extractAsciiTokens(loweredLine)) {
          lineTokens.add(tok)
          for (const seg of extractAsciiSubTokens(tok)) lineTokens.add(seg)
        }
      }
      if (lineTokens.has(term.text)) matched += term.weight
      continue
    }
    if (loweredLine.includes(term.text)) matched += term.weight
  }

  for (const phrase of parsed.phrases) {
    if (loweredLine.includes(phrase)) matched += CJK_PHRASE_WEIGHT
  }

  if (matched <= 0) return 0
  const coverage = Math.min(1, matched / parsed.totalWeight)
  return Math.round(matched * (0.35 + 0.65 * coverage) * 10000) / 10000
}

function collectHitsFromFile(
  filePath: string,
  meta: { source: string; target: string; workspaceSlug?: string; projectName?: string },
  parsed: ParsedQuery,
  hits: OfflineMemorySearchHit[],
): void {
  let file: ReturnType<typeof safeReadMemoryFile>
  try {
    file = safeReadMemoryFile(filePath)
  } catch {
    return
  }
  if (!file) return
  const lines = file.content.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i] ?? ''
    const score = scoreLine(parsed, rawLine.toLowerCase())
    if (score <= 0) continue
    hits.push({
      source: meta.source,
      target: meta.target,
      line: i + 1,
      text: rawLine.trim(),
      score,
      ...(meta.workspaceSlug ? { workspaceSlug: meta.workspaceSlug } : {}),
      ...(meta.projectName ? { projectName: meta.projectName } : {}),
    })
  }
}

/** 离线轻量词法检索。 */
export function searchOfflineMemory(
  query: string,
  workspaceSlug?: string,
  limit = 20,
  pathOpts: PathOptions = {},
): OfflineMemorySearchResult {
  const trimmed = query.trim()
  const safeSlug = workspaceSlug ? assertSafeWorkspaceSlug(workspaceSlug) : undefined
  const parsed = buildQuery(trimmed)
  if (parsed.totalWeight <= 0) {
    return { mode: 'offline', query: trimmed, workspaceSlug: safeSlug ?? null, results: [] }
  }
  const maxHits = Math.min(Math.max(1, Number.isFinite(limit) ? Math.floor(limit) : 20), 50)
  const hits: OfflineMemorySearchHit[] = []

  collectHitsFromFile(
    getGlobalMemoryFilePath(pathOpts),
    { source: '全局画像', target: GLOBAL_PROFILE_TARGET },
    parsed,
    hits,
  )

  const workspaces = readWorkspacesIndex(pathOpts)
  if (safeSlug) {
    const ws = workspaces.find((item) => item.slug === safeSlug)
    const memoryDir = getWorkspaceMemoryDir(safeSlug, pathOpts)
    for (const fileName of [PROJECT_INDEX_TARGET, ...listThemeFiles(memoryDir)]) {
      collectHitsFromFile(
        join(memoryDir, fileName),
        {
          source: `项目记忆/${fileName}`,
          target: fileName,
          workspaceSlug: safeSlug,
          ...(ws?.name ? { projectName: ws.name } : {}),
        },
        parsed,
        hits,
      )
    }
  } else {
    for (const ws of workspaces) {
      const memoryDir = getWorkspaceMemoryDir(ws.slug, pathOpts)
      for (const fileName of [PROJECT_INDEX_TARGET, ...listThemeFiles(memoryDir)]) {
        collectHitsFromFile(
          join(memoryDir, fileName),
          {
            source: `${ws.name}/项目记忆/${fileName}`,
            target: fileName,
            workspaceSlug: ws.slug,
            projectName: ws.name,
          },
          parsed,
          hits,
        )
      }
    }
  }

  hits.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score
    if (left.text.length !== right.text.length) return left.text.length - right.text.length
    if (left.source !== right.source) return left.source < right.source ? -1 : 1
    return left.line - right.line
  })

  return {
    mode: 'offline',
    query: trimmed,
    workspaceSlug: safeSlug ?? null,
    results: hits.slice(0, maxHits),
  }
}

function resolveOfflineTargetPath(
  target: string,
  workspaceSlug: string | undefined,
  pathOpts: PathOptions,
): { filePath: string; kind: OfflineMemoryDocument['kind']; baseDir: string } {
  const trimmedTarget = target.trim()
  if (!trimmedTarget) {
    throw new Error('target 不能为空')
  }
  if (trimmedTarget === GLOBAL_PROFILE_TARGET) {
    const filePath = getGlobalMemoryFilePath(pathOpts)
    return { filePath, kind: 'global-profile', baseDir: dirname(filePath) }
  }
  if (!workspaceSlug) {
    throw new Error(`项目记忆需要指定工作区：${trimmedTarget}`)
  }
  const safeSlug = assertSafeWorkspaceSlug(workspaceSlug)
  const memoryDir = getWorkspaceMemoryDir(safeSlug, pathOpts)
  if (trimmedTarget === PROJECT_INDEX_TARGET) {
    return { filePath: join(memoryDir, PROJECT_INDEX_TARGET), kind: 'project-index', baseDir: memoryDir }
  }
  if (memoryNameKey(trimmedTarget) === 'memory.md') {
    throw new Error(`记忆目标 ${trimmedTarget} 与项目索引 MEMORY.md 冲突，请改用 MEMORY.md`)
  }
  if (
    !trimmedTarget.endsWith('.md')
    || trimmedTarget.includes('/')
    || trimmedTarget.includes('\\')
    || trimmedTarget.includes('\0')
    || trimmedTarget.startsWith('.')
    || trimmedTarget.includes('..')
  ) {
    throw new Error(`非法的记忆目标：${trimmedTarget}`)
  }
  const filePath = resolve(memoryDir, trimmedTarget)
  if (dirname(filePath) !== resolve(memoryDir)) {
    throw new Error(`非法的记忆目标（路径越界）：${trimmedTarget}`)
  }
  return { filePath, kind: 'project-theme', baseDir: memoryDir }
}

/** 读取单个记忆文件正文与 64 位 sha256 revision（严格防路径穿越与符号链接）。 */
export function inspectOfflineMemory(
  target: string,
  workspaceSlug?: string,
  pathOpts: PathOptions = {},
): OfflineMemoryDocument {
  const { filePath, kind, baseDir } = resolveOfflineTargetPath(target, workspaceSlug, pathOpts)
  const file = safeReadMemoryFile(filePath)
  if (file) {
    // 真实路径双保险：防止父目录为符号链接导致越界读取。
    const realFile = realpathSync.native(filePath)
    const realBase = realpathSync.native(baseDir)
    if (dirname(realFile) !== realBase) {
      throw new Error(`非法的记忆目标（符号链接越界）：${target}`)
    }
  }
  return {
    mode: 'offline',
    target: target.trim(),
    kind,
    content: file?.content ?? '',
    revision: file?.revision ?? EMPTY_CONTENT_REVISION,
    chars: file?.chars ?? 0,
    path: filePath,
    ...(TARGET_BUDGET_CHARS[target.trim()] !== undefined ? { budgetChars: TARGET_BUDGET_CHARS[target.trim()] } : {}),
  }
}

function clipText(raw: string | undefined, maxChars: number): string {
  const value = (raw ?? '').trim().replace(/\r\n/g, '\n')
  if (value.length <= maxChars) return value
  return `${value.slice(0, Math.max(0, maxChars - 1))}…`
}

/**
 * 受控离线候选追加：仅允许原子追加单条 `MemoryCandidateRecord` 到
 * `<configDir>/agent-workspaces/<slug>/memory/.candidates/external-mcp.jsonl`。
 * 绝不修改任何 `.md` 主记忆文件。
 */
export function proposeOfflineMemory(
  input: OfflineProposeInput,
  pathOpts: PathOptions = {},
): { mode: 'offline'; ok: true; candidate: MemoryCandidateRecord; filePath: string } {
  const workspaceSlug = assertSafeWorkspaceSlug(input.workspaceSlug)
  const rule = clipText(input.rule, MAX_RULE_CHARS)
  if (!rule) throw new Error('rule 不能为空')
  const evidence = clipText(input.evidence, MAX_EVIDENCE_CHARS)
  if (!evidence) throw new Error('evidence 不能为空')
  const target = clipText(input.target, MAX_TARGET_CHARS) || undefined
  const pitfall = clipText(input.pitfall, MAX_PITFALL_CHARS) || undefined
  const childSessionId = (input.source ?? '').trim() || EXTERNAL_MCP_SESSION_ID

  const workspaces = readWorkspacesIndex(pathOpts)
  const workspaceDir = join(resolveConfigDir(pathOpts), 'agent-workspaces', workspaceSlug)
  const known = workspaces.some((ws) => ws.slug === workspaceSlug) || existsSync(workspaceDir)
  if (!known) {
    throw new Error(`工作区不存在：${workspaceSlug}`)
  }

  const record: MemoryCandidateRecord = {
    candidateId: `cand_${randomUUID().slice(0, 12)}`,
    parentSessionId: EXTERNAL_MCP_SESSION_ID,
    workspaceSlug,
    childSessionId,
    ...(target ? { target } : {}),
    rule,
    evidence,
    ...(pitfall ? { pitfall } : {}),
    createdAt: Date.now(),
    status: 'pending',
  }

  const memoryDir = getWorkspaceMemoryDir(workspaceSlug, pathOpts)
  const candidatesDir = join(memoryDir, CANDIDATES_DIR_NAME)
  mkdirSync(candidatesDir, { recursive: true })
  const filePath = join(candidatesDir, `${EXTERNAL_MCP_SESSION_ID}.jsonl`)

  let existingContent = ''
  if (existsSync(filePath)) {
    const stats = lstatSync(filePath)
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new Error(`候选队列文件异常（符号链接或非普通文件）：${filePath}`)
    }
    existingContent = readFileSync(filePath, 'utf-8')
    if (existingContent.length > 0 && !existingContent.endsWith('\n')) {
      existingContent += '\n'
    }
  }

  const nextContent = `${existingContent}${JSON.stringify(record)}\n`
  const tmpPath = join(candidatesDir, `.${EXTERNAL_MCP_SESSION_ID}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`)
  try {
    writeFileSync(tmpPath, nextContent, 'utf-8')
    renameSync(tmpPath, filePath)
  } catch (error) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath)
    } catch {
      /* ignore */
    }
    throw error
  }

  return { mode: 'offline', ok: true, candidate: record, filePath }
}
