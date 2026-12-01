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
import { getFlashShBinaryCandidatePaths } from './config-paths'

interface DetectFlashShOptions {
  /** 目标平台；默认取 process.platform */
  platform?: NodeJS.Platform
  /** 候选二进制路径；默认使用内置资源路径解析 */
  candidatePaths?: string[]
  /** 文件存在性检测；测试可注入 */
  pathExists?: (path: string) => boolean
  /** 版本探测；测试可注入 */
  readVersion?: (path: string) => Promise<string | null>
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