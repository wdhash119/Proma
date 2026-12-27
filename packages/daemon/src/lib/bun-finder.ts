/**
 * Bun 运行时路径检测模块
 *
 * Bun 是 Proma 的可选组件（不影响核心 Agent 功能，SDK 自带编译好的 claude 二进制）。
 * 已解耦 Electron 直接依赖，运行时信息统一通过 `@proma/host-platform` 获取。
 *
 * 检测顺序（统一逻辑，开发/打包一致）：
 * 1. 打包产物内 vendor/bun/（当前默认不打包，留给未来可选打包扩展）
 * 2. 系统 PATH（which bun / where bun）
 * 3. 开发仓库 apps/electron/vendor/bun/{platform-arch}/（dev 用）
 */

import { existsSync } from 'fs'
import { join } from 'path'
import { tryGetHostPlatform } from '@proma/host-platform'
import { execFileAsync } from './async-command'
import type { BunRuntimeStatus, PlatformArch } from '@proma/shared'

function isAppPackaged(): boolean {
  return tryGetHostPlatform()?.runtime.isPackaged ?? false
}

function getResourcesDir(): string | undefined {
  return tryGetHostPlatform()?.runtime.resourcesDir || process.resourcesPath || undefined
}

function getCurrentPlatformArch(): PlatformArch {
  const platform = process.platform as 'darwin' | 'linux' | 'win32'
  const arch = process.arch as 'arm64' | 'x64'
  const platformArch = `${platform}-${arch}` as PlatformArch

  const supportedCombinations: PlatformArch[] = [
    'darwin-arm64',
    'darwin-x64',
    'linux-arm64',
    'linux-x64',
    'win32-x64',
  ]

  if (!supportedCombinations.includes(platformArch)) {
    throw new Error(`不支持的平台架构组合: ${platformArch}`)
  }

  return platformArch
}

function getBunBinaryName(): string {
  return process.platform === 'win32' ? 'bun.exe' : 'bun'
}

function getBundledBunPath(): string | null {
  if (!isAppPackaged()) {
    return null
  }
  const resourcesDir = getResourcesDir()
  if (!resourcesDir) return null
  const bunPath = join(resourcesDir, 'vendor', 'bun', getBunBinaryName())
  return existsSync(bunPath) ? bunPath : null
}

function getVendorBunPath(): string | null {
  if (isAppPackaged()) {
    return null
  }
  try {
    const platformArch = getCurrentPlatformArch()
    const vendorDir = join(__dirname, '..', 'vendor', 'bun', platformArch)
    const bunPath = join(vendorDir, getBunBinaryName())
    return existsSync(bunPath) ? bunPath : null
  } catch {
    return null
  }
}

async function getSystemBunPath(): Promise<string | null> {
  try {
    const command = process.platform === 'win32' ? 'where' : 'which'
    const { stdout } = await execFileAsync(command, ['bun'], {
      timeout: 3000,
    })
    const firstLine = String(stdout)
      .split(/\r?\n/)
      .map((line: string) => line.trim())
      .find(Boolean)
    return firstLine && existsSync(firstLine) ? firstLine : null
  } catch {
    return null
  }
}

async function getBunVersion(bunPath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(bunPath, ['--version'], {
      timeout: 3000,
    })
    const version = String(stdout).trim()
    return version || null
  } catch {
    return null
  }
}

export async function detectBunRuntime(): Promise<BunRuntimeStatus> {
  const candidates: Array<{ path: string | null; source: 'bundled' | 'system' | 'vendor' }> = [
    { path: getBundledBunPath(), source: 'bundled' },
    { path: await getSystemBunPath(), source: 'system' },
    { path: getVendorBunPath(), source: 'vendor' },
  ]

  for (const candidate of candidates) {
    if (!candidate.path) continue
    const version = await getBunVersion(candidate.path)
    // 候选必须能正常响应 `--version`；无法执行（损坏/无权限/非 Bun 二进制）则继续下一个
    if (!version) continue
    return {
      available: true,
      path: candidate.path,
      source: candidate.source,
      version,
      error: null,
    }
  }

  return {
    available: false,
    path: null,
    source: null,
    version: null,
    error: null,
  }
}
