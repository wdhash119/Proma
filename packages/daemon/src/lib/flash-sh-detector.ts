/**
 * flash-sh 内置运行时检测模块（Windows 平台）
 *
 * flash-sh 随 Proma 一起分发，不再依赖用户安装 Git for Windows：
 * - 定位打包资源或开发目录中的 flash-sh.exe
 * - 执行 --version 验证二进制可运行
 * - 任何缺失或执行失败都返回 unavailable，不向外抛错
 */

import { existsSync } from 'node:fs'
import type { FlashShStatus } from '@proma/shared'
import { execFileAsync } from './async-command'
import { getFlashShBinaryCandidatePaths, getFlashShShimDir } from './config-paths'
import { ensureFlashShShims, type EnsureFlashShShimsResult } from './flash-sh-shim'

interface DetectFlashShOptions {
  /** 目标平台；默认取 process.platform */
  platform?: NodeJS.Platform
  /** 候选二进制路径；默认使用内置资源路径解析 */
  candidatePaths?: string[]
  /** 文件存在性检测；测试可注入 */
  pathExists?: (path: string) => boolean
  /** 版本探测；测试可注入 */
  readVersion?: (path: string) => Promise<string | null>
  /** 运行时 shim 输出目录；默认使用 config-paths 的 getFlashShShimDir() */
  shimDir?: string
  /** 确保 bash.exe / sh.exe shim 就绪；测试可注入 */
  ensureShims?: (binaryPath: string, shimDir: string) => Promise<EnsureFlashShShimsResult | void>
}

/** 从 --version 输出中提取版本号；格式未知时退回首个非空行。 */
function parseFlashShVersion(output: string): string | null {
  const trimmed = output.trim()
  if (!trimmed) return null

  const semverMatch = trimmed.match(/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/)
  if (semverMatch?.[0]) return semverMatch[0]

  return trimmed.split(/\r?\n/)[0]?.trim() || null
}

/** 执行 flash-sh --version，验证二进制可运行并取得版本。 */
async function readFlashShVersion(path: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(path, ['--version'], {
      encoding: 'utf-8',
      timeout: 5000,
    })
    const output = typeof stdout === 'string' ? stdout : stdout.toString('utf-8')
    return parseFlashShVersion(output)
  } catch {
    return null
  }
}

/**
 * 在用户可写目录准备 bash.exe / sh.exe shim。
 *
 * 失败只记录警告，不改变 flash-sh 可用性判定：shim 不可写不影响直接执行 flash-sh.exe。
 */
async function prepareRuntimeShims(
  binaryPath: string,
  options: Pick<DetectFlashShOptions, 'shimDir' | 'ensureShims'>,
): Promise<void> {
  try {
    const shimDir = options.shimDir ?? getFlashShShimDir()
    const ensure = options.ensureShims
    const result = await (ensure
      ? ensure(binaryPath, shimDir)
      : ensureFlashShShims({ binaryPath, shimDir }))
    if (result && !result.ok) {
      console.warn(
        `[flash-sh 检测] 运行时 shim 准备失败（${result.dir || shimDir}）：${result.error ?? '未知错误'}`,
      )
      return
    }
    if (result) {
      const changed = result.entries.filter(
        (entry) => entry.action === 'linked' || entry.action === 'copied',
      )
      if (changed.length > 0) {
        console.log(
          `[flash-sh 检测] 已准备运行时 shim：${changed
            .map((entry) => `${entry.name}（${entry.action === 'linked' ? '硬链接' : '复制'}）`)
            .join('、')} → ${result.dir}`,
        )
      }
    }
  } catch (error) {
    console.warn('[flash-sh 检测] 运行时 shim 准备异常（不影响 flash-sh 可用性）：', error)
  }
}

/**
 * 检测内置 flash-sh 运行时。
 *
 * 非 Windows 平台或候选路径均不存在时返回 unavailable：调用方（runtime-init）
 * 必须仍能完成初始化，不能因为缺少内置二进制让整个运行时启动失败。
 */
export async function detectFlashSh(options: DetectFlashShOptions = {}): Promise<FlashShStatus> {
  const platform = options.platform ?? process.platform
  const pathExists = options.pathExists ?? existsSync
  const versionReader = options.readVersion ?? readFlashShVersion
  const candidatePaths = options.candidatePaths ?? getFlashShBinaryCandidatePaths()

  if (platform !== 'win32') {
    return {
      available: false,
      path: null,
      version: null,
      error: '非 Windows 平台',
    }
  }

  for (const candidatePath of candidatePaths) {
    if (!pathExists(candidatePath)) continue

    let version: string | null = null
    try {
      version = await versionReader(candidatePath)
    } catch {
      version = null
    }
    if (version) {
      console.log(`[flash-sh 检测] 找到内置 flash-sh: ${candidatePath} (${version})`)
      await prepareRuntimeShims(candidatePath, options)
      return {
        available: true,
        path: candidatePath,
        version,
        error: null,
      }
    }
  }

  const error = candidatePaths.length === 0
    ? '未找到内置 flash-sh 资源路径'
    : '内置 flash-sh 不存在或无法运行，请重新安装 Proma'

  console.warn(`[flash-sh 检测] ${error}`)
  return {
    available: false,
    path: null,
    version: null,
    error,
  }
}