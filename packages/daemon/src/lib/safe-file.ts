/**
 * 崩溃安全的 JSON 文件读写工具
 *
 * 解决系统强制关机/崩溃时 JSON 索引文件被截断导致数据丢失的问题。
 * - 写入：独占创建不可预测的临时文件 → rename（POSIX 原子操作）+ .bak 备份
 * - 读取：主文件 → 临时文件残留 → .bak 回退，多层容错
 *
 * 临时文件名绝不使用可预测的 `<target>.tmp`：同目录的攻击者可以预先把该路径
 * 做成符号链接，让写入跟随链接覆盖任意文件。这里统一用 `wx` 独占创建
 * `.<stem>.proma-<随机>.tmp`，rename 只替换目标自身而不跟随链接。
 */

import {
  closeSync,
  copyFileSync,
  existsSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { randomBytes } from 'node:crypto'
import { basename, dirname, join } from 'node:path'

/** 临时文件名中的固定标记：读回时用「目标名 + 标记」前缀扫描识别残留。 */
const TEMP_MARKER = '.proma-'
const TEMP_SUFFIX = '.tmp'

/**
 * rename 重试退避（毫秒）。
 *
 * Windows 上 fs.watch 递归监听、杀软扫描会短暂占用文件句柄，rename 抛 EPERM/EBUSY；
 * 短退避重试即可跨过这个毫秒级窗口。最坏累计 300ms 同步阻塞。
 */
const RENAME_RETRY_DELAYS_MS = [20, 40, 80, 160] as const

/**
 * 临时文件「陈旧」阈值。
 *
 * 恢复时只清理超过该年龄的其它候选，避免误删另一个进程正在写入的临时文件。
 */
const STALE_TEMP_AGE_MS = 60_000

/** 该错误码是否可能由 Windows 的文件句柄占用引起（可重试）。 */
function isRetryableRenameCode(code: string | undefined): boolean {
  if (!code) return false
  if (code === 'EBUSY') return true
  // 其它平台的 EPERM/EACCES 是真实权限问题，重试没有意义。
  return process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')
}

/** 同步等待（优先 Atomics.wait，不占 CPU）。 */
function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    const start = Date.now()
    while (Date.now() - start < ms) { /* busy-wait fallback */ }
  }
}

/**
 * 带短退避重试的 renameSync。
 *
 * 与 fs-retry 的 renameWithRetry 不同：这里绝不做 cpSync 降级，
 * 因为降级需要先删除已存在的目标，会在「备份/主文件」上留下非原子的空窗。
 *
 * @public — 供读回路径提升临时文件与写入路径共用；测试可注入自定义 rename。
 */
export function renameFileWithRetry(
  from: string,
  to: string,
  rename: (from: string, to: string) => void = renameSync,
): void {
  const maxAttempts = RENAME_RETRY_DELAYS_MS.length + 1
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      rename(from, to)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      const delay = RENAME_RETRY_DELAYS_MS[attempt]
      if (delay === undefined || !isRetryableRenameCode(code)) throw error
      sleepSync(delay)
    }
  }
}

/** 在目标同目录独占创建不可预测的临时文件，返回路径与描述符。 */
function openTempSibling(filePath: string): { tmpPath: string; descriptor: number } {
  const parent = dirname(filePath)
  const stem = basename(filePath)
  for (let attempt = 0; attempt < 16; attempt++) {
    const candidate = join(parent, `.${stem}${TEMP_MARKER}${randomBytes(12).toString('hex')}${TEMP_SUFFIX}`)
    try {
      return { tmpPath: candidate, descriptor: openSync(candidate, 'wx', 0o600) }
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'EEXIST') continue
      throw error
    }
  }
  throw new Error(`无法为原子写入创建临时文件: ${filePath}`)
}

/** 独占创建临时文件 → 写入内容 → rename 覆盖目标。失败时清理临时文件。 */
function writeFileAtomically(filePath: string, writeContent: (descriptor: number) => void): void {
  const { tmpPath, descriptor } = openTempSibling(filePath)
  let descriptorOpen = true
  try {
    writeContent(descriptor)
    closeSync(descriptor)
    descriptorOpen = false
    renameFileWithRetry(tmpPath, filePath)
  } catch (error) {
    if (descriptorOpen) {
      try { closeSync(descriptor) } catch { /* best-effort cleanup */ }
    }
    try { unlinkSync(tmpPath) } catch { /* best-effort cleanup */ }
    throw error
  }
}

/** 以原子方式把 sourcePath 的字节复制到 destPath（替换语义）。 */
function copyFileAtomically(sourcePath: string, destPath: string): void {
  const { tmpPath, descriptor } = openTempSibling(destPath)
  closeSync(descriptor)
  try {
    copyFileSync(sourcePath, tmpPath)
    renameFileWithRetry(tmpPath, destPath)
  } catch (error) {
    try { unlinkSync(tmpPath) } catch { /* best-effort cleanup */ }
    throw error
  }
}

/**
 * 原子写入 JSON 文件：备份 → write-to-temp → rename
 *
 * 写入前自动保留 .bak 备份；备份本身也走 tmp+rename，避免备份过程中崩溃
 * 把唯一的回退源截断成半截 JSON。
 * `compact` 为 true 时写紧凑 JSON（无缩进），用于体积大、写入频率高且无需人读的索引文件。
 */
export function writeJsonFileAtomic(filePath: string, data: object, skipBackup = false, compact = false): void {
  const bakPath = filePath + '.bak'

  // 备份当前文件（如果存在且可读）；失败不阻塞主写入
  if (!skipBackup && existsSync(filePath)) {
    try {
      copyFileAtomically(filePath, bakPath)
    } catch {
      // 备份失败不阻塞写入
    }
  }

  writeTextFileAtomic(filePath, compact ? JSON.stringify(data) : JSON.stringify(data, null, 2))
}

/**
 * 原子重写文本文件（用于 JSONL 会话等非单个 JSON 文档）。
 *
 * Never use a predictable `<target>.tmp`: an attacker with access to the
 * directory could pre-create it as a symlink. `wx` creates a private sibling
 * exclusively, and rename replaces the target itself rather than following it.
 */
export function writeTextFileAtomic(filePath: string, content: string): void {
  writeFileAtomically(filePath, (descriptor) => {
    writeFileSync(descriptor, content, 'utf-8')
  })
}

interface TempCandidate {
  path: string
  mtimeMs: number
}

function readMtimeMs(filePath: string): number {
  try {
    return statSync(filePath).mtimeMs
  } catch {
    return 0
  }
}

/**
 * 列出该目标可能残留的临时文件，按写入时间从新到旧排序。
 *
 * 同时兼容两种命名：
 *   - 历史格式 `<target>.tmp`（旧版本写入留下的）；
 *   - 当前格式 `.<stem>.proma-<随机>.tmp`（不可预测，需要前缀扫描）。
 */
function listTempCandidates(filePath: string): TempCandidate[] {
  const candidates: TempCandidate[] = []

  const legacyPath = filePath + TEMP_SUFFIX
  if (existsSync(legacyPath)) {
    candidates.push({ path: legacyPath, mtimeMs: readMtimeMs(legacyPath) })
  }

  const parent = dirname(filePath)
  const prefix = `.${basename(filePath)}${TEMP_MARKER}`
  let entries: string[] = []
  try {
    entries = readdirSync(parent)
  } catch {
    entries = []
  }
  for (const entry of entries) {
    if (!entry.startsWith(prefix) || !entry.endsWith(TEMP_SUFFIX)) continue
    const candidatePath = join(parent, entry)
    candidates.push({ path: candidatePath, mtimeMs: readMtimeMs(candidatePath) })
  }

  return candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
}

function removeQuietly(filePath: string): void {
  try { unlinkSync(filePath) } catch { /* ignore */ }
}

/**
 * 从临时文件恢复：取最新的可解析候选提升为主文件，返回解析结果。
 * 解析失败的候选直接清除；其余陈旧候选在安全年龄之外才清除，避免误删在途写入。
 */
function recoverFromTempFiles<T>(filePath: string): T | null {
  const candidates = listTempCandidates(filePath)
  for (const candidate of candidates) {
    let parsed: T | null = null
    try {
      const raw = readFileSync(candidate.path, 'utf-8')
      if (raw.trim().length > 0) parsed = JSON.parse(raw) as T
    } catch {
      parsed = null
    }

    if (parsed === null) {
      removeQuietly(candidate.path)
      continue
    }

    try {
      renameFileWithRetry(candidate.path, filePath)
      console.log(`[数据恢复] 从临时文件恢复: ${filePath}`)
    } catch (error) {
      // 提升失败不影响本次读取，临时文件留待下次再试
      console.warn(`[数据恢复] 提升临时文件失败: ${candidate.path}`, error)
    }

    const now = Date.now()
    for (const rest of candidates) {
      if (rest.path === candidate.path) continue
      if (now - rest.mtimeMs > STALE_TEMP_AGE_MS) removeQuietly(rest.path)
    }
    return parsed
  }
  return null
}

/**
 * 安全读取 JSON 索引文件
 * 优先读主文件，损坏则尝试临时文件 / .bak，都失败返回 null
 */
export function readJsonFileSafe<T>(filePath: string): T | null {
  const bakPath = filePath + '.bak'

  // 1. 尝试读取主文件
  if (existsSync(filePath)) {
    try {
      const raw = readFileSync(filePath, 'utf-8')
      if (raw.trim().length > 0) {
        return JSON.parse(raw) as T
      }
    } catch {
      console.warn(`[数据恢复] 主索引文件损坏: ${filePath}`)
    }
  }

  // 2. 检查未完成的临时文件（上次 rename 前崩溃）
  const recovered = recoverFromTempFiles<T>(filePath)
  if (recovered !== null) return recovered

  // 3. Fallback 到 .bak
  if (existsSync(bakPath)) {
    try {
      const raw = readFileSync(bakPath, 'utf-8')
      if (raw.trim().length > 0) {
        const parsed = JSON.parse(raw) as T
        // 用 .bak 恢复主文件（跳过备份，避免用损坏的主文件覆盖好的 .bak）
        writeJsonFileAtomic(filePath, parsed as object, true)
        console.log(`[数据恢复] 从 .bak 文件恢复: ${filePath}`)
        return parsed
      }
    } catch {
      console.error(`[数据恢复] .bak 文件也损坏: ${bakPath}`)
    }
  }

  return null // 全部失败，需要上层从 JSONL 重建
}
