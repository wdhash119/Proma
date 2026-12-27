/**
 * flash-sh 运行时 shim 管理（Windows）
 *
 * 安装包只分发一份 flash-sh.exe；flash-sh 模式下脚本里的 bash / sh 需要解析到
 * 同一份二进制。安装目录（如 Program Files）可能只读，因此在用户可写目录生成
 * bash.exe / sh.exe：
 * - 优先硬链接到 flash-sh.exe（零额外磁盘占用）；
 * - 硬链接不可用（跨卷、文件系统不支持或权限限制）时回退复制，并保留源 mtime，
 *   使后续启动能按大小 + mtime 判定无需重写；
 * - 目标缺失或与源不一致（大小 / mtime）时先写临时文件再 rename 替换，避免半成品；
 * - 任何失败都返回 ok:false 而不抛错，调用方降级记录警告，不影响 flash-sh 检测语义。
 */

import {
  copyFile as fsCopyFile,
  link as fsLink,
  mkdir as fsMkdir,
  rename as fsRename,
  rm as fsRm,
  stat as fsStat,
  utimes as fsUtimes,
} from 'node:fs/promises'
import { join } from 'node:path'

/** 需要生成的 shim 文件名：与 flash-sh.exe 同内容。 */
export const FLASH_SH_SHIM_NAMES = ['bash.exe', 'sh.exe'] as const

export type FlashShShimName = (typeof FLASH_SH_SHIM_NAMES)[number]

export type FlashShShimAction = 'unchanged' | 'linked' | 'copied' | 'failed'

export interface FlashShShimStats {
  isFile(): boolean
  size: number
  mtimeMs: number
  mtime: Date
  atime: Date
}

/** 可注入的最小文件系统契约，默认使用 node:fs/promises。 */
export interface FlashShShimFs {
  mkdir(path: string, options: { recursive: true }): Promise<string | undefined>
  stat(path: string): Promise<FlashShShimStats>
  link(existingPath: string, newPath: string): Promise<void>
  copyFile(sourcePath: string, destinationPath: string): Promise<void>
  rename(oldPath: string, newPath: string): Promise<void>
  rm(path: string, options?: { force?: boolean }): Promise<void>
  utimes(path: string, atime: Date, mtime: Date): Promise<void>
}

export interface EnsureFlashShShimsOptions {
  /** flash-sh.exe 路径（打包资源目录或开发目录中的主二进制） */
  binaryPath: string
  /** 用户可写的 shim 输出目录（通常来自 config-paths 的 getFlashShShimDir） */
  shimDir: string
  /** 测试可注入文件系统实现 */
  fs?: Partial<FlashShShimFs>
}

export interface FlashShShimEntryResult {
  name: FlashShShimName
  path: string
  action: FlashShShimAction
  error?: string
}

export interface EnsureFlashShShimsResult {
  ok: boolean
  dir: string
  entries: FlashShShimEntryResult[]
  error: string | null
}

const DEFAULT_FS: FlashShShimFs = {
  mkdir: (path, options) => fsMkdir(path, options),
  stat: (path) => fsStat(path),
  link: (existingPath, newPath) => fsLink(existingPath, newPath),
  copyFile: (sourcePath, destinationPath) => fsCopyFile(sourcePath, destinationPath),
  rename: (oldPath, newPath) => fsRename(oldPath, newPath),
  rm: (path, options) => fsRm(path, options),
  utimes: (path, atime, mtime) => fsUtimes(path, atime, mtime),
}

let tempSequence = 0

function resolveFs(overrides: Partial<FlashShShimFs> | undefined): FlashShShimFs {
  return overrides ? { ...DEFAULT_FS, ...overrides } : DEFAULT_FS
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 临时文件与目标同目录，保证 rename 原子；使用独立的 `.shim-` 前缀避免与目标名冲突。 */
function temporaryShimPath(shimDir: string, name: string): string {
  tempSequence += 1
  return join(shimDir, `.shim-${name}-${process.pid}-${Date.now()}-${tempSequence}`)
}

function timestampsMatch(a: number, b: number): boolean {
  // 复制路径用 utimes 回写源时间；截断到毫秒避免不同文件系统的亚毫秒精度差异。
  return Math.floor(a) === Math.floor(b)
}

async function existingShimMatches(
  targetPath: string,
  sourceStat: FlashShShimStats,
  fs: FlashShShimFs,
): Promise<boolean> {
  try {
    const targetStat = await fs.stat(targetPath)
    return targetStat.isFile()
      && targetStat.size === sourceStat.size
      && timestampsMatch(targetStat.mtimeMs, sourceStat.mtimeMs)
  } catch {
    return false
  }
}

/** 写临时 shim：硬链接优先，失败时复制并校验大小；返回实际采用的方式。 */
async function writeTemporaryShim(input: {
  sourcePath: string
  sourceStat: FlashShShimStats
  tempPath: string
  fs: FlashShShimFs
}): Promise<'linked' | 'copied'> {
  const { sourcePath, sourceStat, tempPath, fs } = input

  try {
    await fs.link(sourcePath, tempPath)
    return 'linked'
  } catch {
    // 跨卷（EXDEV）、文件系统不支持硬链接或权限限制时回退复制。
  }

  try {
    await fs.copyFile(sourcePath, tempPath)
    const copiedStat = await fs.stat(tempPath)
    if (!copiedStat.isFile() || copiedStat.size !== sourceStat.size) {
      throw new Error(`shim 复制后大小不一致：预期 ${sourceStat.size}，实际 ${copiedStat.size}`)
    }
    try {
      await fs.utimes(tempPath, sourceStat.atime, sourceStat.mtime)
    } catch {
      // 保留时间戳失败不影响内容正确性，后续最多多一次刷新。
    }
    return 'copied'
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {})
    throw error
  }
}

/** 用临时文件替换目标；Windows 上目标被占用/不允许直接覆盖时先移除再重试一次。 */
async function replaceShimTarget(
  tempPath: string,
  targetPath: string,
  fs: FlashShShimFs,
): Promise<void> {
  try {
    await fs.rename(tempPath, targetPath)
  } catch {
    await fs.rm(targetPath, { force: true }).catch(() => {})
    try {
      await fs.rename(tempPath, targetPath)
    } catch (retryError) {
      await fs.rm(tempPath, { force: true }).catch(() => {})
      throw retryError
    }
  }
}

async function ensureSingleShim(input: {
  name: FlashShShimName
  sourcePath: string
  sourceStat: FlashShShimStats
  shimDir: string
  fs: FlashShShimFs
}): Promise<FlashShShimEntryResult> {
  const { name, sourcePath, sourceStat, shimDir, fs } = input
  const targetPath = join(shimDir, name)

  if (await existingShimMatches(targetPath, sourceStat, fs)) {
    return { name, path: targetPath, action: 'unchanged' }
  }

  const tempPath = temporaryShimPath(shimDir, name)
  try {
    const action = await writeTemporaryShim({ sourcePath, sourceStat, tempPath, fs })
    await replaceShimTarget(tempPath, targetPath, fs)
    return { name, path: targetPath, action }
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {})
    return { name, path: targetPath, action: 'failed', error: errorMessage(error) }
  }
}

/**
 * 确保 shim 目录中存在与 flash-sh.exe 一致的 bash.exe / sh.exe。
 *
 * 返回 ok:false 表示源文件不可用、目录不可写或单个 shim 创建失败；
 * 本函数不抛错，由调用方决定降级日志（检测仍按原语义返回可用）。
 */
export async function ensureFlashShShims(
  options: EnsureFlashShShimsOptions,
): Promise<EnsureFlashShShimsResult> {
  const { binaryPath, shimDir } = options
  const fs = resolveFs(options.fs)

  let sourceStat: FlashShShimStats
  try {
    sourceStat = await fs.stat(binaryPath)
    if (!sourceStat.isFile()) {
      throw new Error('不是常规文件')
    }
  } catch (error) {
    return {
      ok: false,
      dir: shimDir,
      entries: [],
      error: `flash-sh 源文件不可用（${binaryPath}）：${errorMessage(error)}`,
    }
  }

  try {
    await fs.mkdir(shimDir, { recursive: true })
  } catch (error) {
    return {
      ok: false,
      dir: shimDir,
      entries: [],
      error: `创建 shim 目录失败（${shimDir}）：${errorMessage(error)}`,
    }
  }

  const entries: FlashShShimEntryResult[] = []
  for (const name of FLASH_SH_SHIM_NAMES) {
    entries.push(await ensureSingleShim({ name, sourcePath: binaryPath, sourceStat, shimDir, fs }))
  }

  const failed = entries.filter((entry) => entry.action === 'failed')
  return {
    ok: failed.length === 0,
    dir: shimDir,
    entries,
    error: failed.length === 0
      ? null
      : failed.map((entry) => `${entry.name}: ${entry.error ?? '未知错误'}`).join('；'),
  }
}
