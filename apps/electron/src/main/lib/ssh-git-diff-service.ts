/**
 * SSH 远端 Git Diff 服务
 *
 * 为绑定了 `sshTarget` 的项目提供与本地 `git-diff-service` 同构的变更列表、
 * 新旧内容对比及单文件还原能力，使右侧 Diff 面板与对比视图零改造支持 SSH 项目。
 */

import { randomBytes } from 'node:crypto'
import type {
  ChangedFileEntry,
  ChangedFileStatus,
  SshProjectTarget,
  UnstagedChangesResult,
  UntrackedFileEntry,
} from '@proma/shared'
import { quotePosixShellArg } from './ssh-config-parser'
import { execRemoteCommand } from './ssh-service'

const SECTION_ROOT = '__PROMA_SSH_GIT_ROOT__'
const SECTION_STATUS = '__PROMA_SSH_GIT_STATUS__'
const SECTION_DIFF = '__PROMA_SSH_GIT_DIFF__'
const SECTION_CACHED = '__PROMA_SSH_GIT_CACHED__'

export interface ParsedPorcelainEntry {
  filePath: string
  status: ChangedFileStatus
}

export interface ParsedPorcelainStatus {
  tracked: ParsedPorcelainEntry[]
  untracked: string[]
}

/**
 * 校验相对 Git 仓库根目录的文件路径，防止目录穿越与选项注入。
 */
export function assertSafeGitRelativePath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/').trim()
  if (!normalized) throw new Error('Git 文件路径不能为空')
  if (normalized.startsWith('/') || normalized.startsWith('-')) {
    throw new Error(`非法的 Git 相对路径: ${filePath}`)
  }
  if (normalized.includes('\0') || normalized.includes('\r') || normalized.includes('\n')) {
    throw new Error('Git 文件路径包含非法控制字符')
  }
  const segments = normalized.split('/')
  if (segments.some((seg) => seg === '..')) {
    throw new Error(`Git 文件路径不允许包含上级目录穿越: ${filePath}`)
  }
  return normalized
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
  }
  return trimmed
}

/**
 * 解析 `git status --porcelain=v1 -uall` 输出。
 */
export function parseGitPorcelainStatus(stdout: string): ParsedPorcelainStatus {
  const tracked: ParsedPorcelainEntry[] = []
  const untracked: string[] = []
  const seenTracked = new Set<string>()
  const seenUntracked = new Set<string>()

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine.length < 4) continue
    const code = rawLine.slice(0, 2)
    const rest = rawLine.slice(3)
    if (!rest) continue

    if (code === '??') {
      const filePath = unquoteGitPath(rest)
      if (filePath && !seenUntracked.has(filePath)) {
        seenUntracked.add(filePath)
        untracked.push(filePath)
      }
      continue
    }

    if (code === '!!') continue

    // 重命名或复制格式：`old -> new`
    const arrowIndex = rest.indexOf(' -> ')
    const targetRaw = (code.includes('R') || code.includes('C')) && arrowIndex >= 0
      ? rest.slice(arrowIndex + 4)
      : rest
    const filePath = unquoteGitPath(targetRaw)
    if (!filePath || seenTracked.has(filePath)) continue

    const isDeleted = code[0] === 'D' || code[1] === 'D'
    const status: ChangedFileStatus = isDeleted ? 'deleted' : 'modified'
    seenTracked.add(filePath)
    tracked.push({ filePath, status })
  }

  return { tracked, untracked }
}

/**
 * 解析 `git diff --numstat` 输出，返回 `filePath -> { additions, deletions }` 映射。
 */
export function parseGitNumstat(stdout: string): Map<string, { additions: number; deletions: number }> {
  const map = new Map<string, { additions: number; deletions: number }>()

  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue
    const parts = line.split('\t')
    if (parts.length < 3) continue
    const addRaw = parts[0] ?? ''
    const delRaw = parts[1] ?? ''
    const pathRaw = parts.slice(2).join('\t')
    const filePath = unquoteGitPath(pathRaw)
    if (!filePath) continue

    const additions = addRaw === '-' ? 0 : (Number.parseInt(addRaw, 10) || 0)
    const deletions = delRaw === '-' ? 0 : (Number.parseInt(delRaw, 10) || 0)
    const existing = map.get(filePath)
    if (existing) {
      existing.additions += additions
      existing.deletions += deletions
    } else {
      map.set(filePath, { additions, deletions })
    }
  }

  return map
}

function getBasename(remotePath: string): string {
  const cleaned = remotePath.replace(/\/+$/, '')
  if (!cleaned || cleaned === '/') return '/'
  const idx = cleaned.lastIndexOf('/')
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned
}

/**
 * 将远端 git status 与 numstat 输出拼装为标准的 `UnstagedChangesResult`。
 */
export function buildSshUnstagedChangesResult(
  gitRoot: string,
  statusStdout: string,
  diffNumstatStdout: string,
  cachedNumstatStdout: string,
): UnstagedChangesResult {
  const normalizedRoot = gitRoot.trim().replace(/\/+$/, '') || '/'
  const parsed = parseGitPorcelainStatus(statusStdout)
  const unstagedStats = parseGitNumstat(diffNumstatStdout)
  const stagedStats = parseGitNumstat(cachedNumstatStdout)

  const files: ChangedFileEntry[] = parsed.tracked.map((entry) => {
    const unstaged = unstagedStats.get(entry.filePath)
    const staged = stagedStats.get(entry.filePath)
    return {
      filePath: entry.filePath,
      status: entry.status,
      additions: (unstaged?.additions ?? 0) + (staged?.additions ?? 0),
      deletions: (unstaged?.deletions ?? 0) + (staged?.deletions ?? 0),
      source: 'workspace',
      gitRoot: normalizedRoot,
    }
  })

  const untrackedFiles: UntrackedFileEntry[] = parsed.untracked.map((filePath) => ({
    filePath,
    additions: 0,
    deletions: 0,
    gitRoot: normalizedRoot,
  }))

  return {
    isGitRepo: true,
    files,
    untrackedFiles,
    gitRootNames: [getBasename(normalizedRoot)],
  }
}

function extractSection(stdout: string, marker: string, nextMarker?: string): string {
  const startToken = `${marker}\n`
  const startIdx = stdout.indexOf(startToken)
  if (startIdx < 0) return ''
  const contentStart = startIdx + startToken.length
  if (!nextMarker) return stdout.slice(contentStart)
  const endIdx = stdout.indexOf(nextMarker, contentStart)
  return endIdx >= 0 ? stdout.slice(contentStart, endIdx) : stdout.slice(contentStart)
}

/**
 * 获取 SSH 远端项目的 Git 变更列表（单次 SSH 往返完成）。
 */
export async function getSshUnstagedChanges(
  target: SshProjectTarget,
): Promise<UnstagedChangesResult> {
  const script = [
    'git rev-parse --is-inside-work-tree >/dev/null 2>&1 || exit 42',
    `printf '%s\\n' '${SECTION_ROOT}'`,
    'git rev-parse --show-toplevel',
    `printf '%s\\n' '${SECTION_STATUS}'`,
    'git -c core.quotepath=false status --porcelain=v1 -uall',
    `printf '%s\\n' '${SECTION_DIFF}'`,
    'git -c core.quotepath=false diff --numstat',
    `printf '%s\\n' '${SECTION_CACHED}'`,
    'git -c core.quotepath=false diff --cached --numstat',
  ].join('\n')

  try {
    const result = await execRemoteCommand(target, script, { timeoutMs: 20_000 })
    if (result.exitCode === 42 || result.exitCode !== 0) {
      return { isGitRepo: false, files: [], untrackedFiles: [], gitRootNames: [] }
    }
    const gitRoot = extractSection(result.stdout, SECTION_ROOT, SECTION_STATUS).trim()
    if (!gitRoot) {
      return { isGitRepo: false, files: [], untrackedFiles: [], gitRootNames: [] }
    }
    const statusStdout = extractSection(result.stdout, SECTION_STATUS, SECTION_DIFF)
    const diffStdout = extractSection(result.stdout, SECTION_DIFF, SECTION_CACHED)
    const cachedStdout = extractSection(result.stdout, SECTION_CACHED)
    return buildSshUnstagedChangesResult(gitRoot, statusStdout, diffStdout, cachedStdout)
  } catch (error) {
    console.warn('[ssh-git-diff-service] 获取远端 Git 变更失败:', error)
    return { isGitRepo: false, files: [], untrackedFiles: [], gitRootNames: [] }
  }
}

/**
 * 获取 SSH 远端 Git 仓库中单个文件的新旧版本内容，供 DiffTabContent 渲染对比。
 */
export async function getSshDiffContents(
  target: SshProjectTarget,
  filePath: string,
  baseRef?: string,
): Promise<{ oldContent: string; newContent: string } | null> {
  const safePath = assertSafeGitRelativePath(filePath)
  const safeRef = (baseRef?.trim() || 'HEAD').replace(/[^a-zA-Z0-9._/@~^-]/g, '') || 'HEAD'
  const nonce = randomBytes(8).toString('hex')
  const oldMarker = `__PROMA_SSH_OLD_${nonce}__`
  const newMarker = `__PROMA_SSH_NEW_${nonce}__`

  const refSpec = quotePosixShellArg(`${safeRef}:${safePath}`)
  const quotedPath = quotePosixShellArg(safePath)

  const script = [
    'git_root=$(git rev-parse --show-toplevel 2>/dev/null) || exit 42',
    'cd "$git_root" || exit 42',
    `printf '%s\\n' '${oldMarker}'`,
    `git show ${refSpec} 2>/dev/null || true`,
    `printf '\\n%s\\n' '${newMarker}'`,
    `if [ -f ${quotedPath} ]; then cat ${quotedPath}; fi`,
  ].join('\n')

  try {
    const result = await execRemoteCommand(target, script, { timeoutMs: 20_000 })
    if (result.exitCode !== 0) return null

    const oldStart = result.stdout.indexOf(`${oldMarker}\n`)
    const newToken = `\n${newMarker}\n`
    const newStart = result.stdout.indexOf(newToken)
    if (oldStart < 0 || newStart < 0 || newStart < oldStart) return null

    const oldContent = result.stdout.slice(oldStart + oldMarker.length + 1, newStart)
    const newContent = result.stdout.slice(newStart + newToken.length)
    return { oldContent, newContent }
  } catch (error) {
    console.warn('[ssh-git-diff-service] 读取远端 Diff 内容失败:', error)
    return null
  }
}

/**
 * 还原 SSH 远端 Git 仓库中的单个文件变更。
 */
export async function revertSshFile(
  target: SshProjectTarget,
  filePath: string,
): Promise<void> {
  const safePath = assertSafeGitRelativePath(filePath)
  const quotedPath = quotePosixShellArg(safePath)
  const script = [
    'git_root=$(git rev-parse --show-toplevel) || exit 1',
    'cd "$git_root" || exit 1',
    `git restore --staged --worktree -- ${quotedPath} 2>/dev/null || git checkout -- ${quotedPath}`,
  ].join('\n')

  const result = await execRemoteCommand(target, script, { timeoutMs: 20_000 })
  if (result.exitCode !== 0) {
    throw new Error(`还原远端文件失败: ${result.stderr.trim() || `退出码 ${result.exitCode}`}`)
  }
}
