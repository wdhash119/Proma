#!/usr/bin/env bun
/**
 * 准备随 Proma Windows 安装包分发的 flash-sh 二进制与第三方许可文本。
 *
 * flash-sh 是 Windows 上的 bash 兼容 shell，命令结束时用独立 Job Object
 * 回收整棵进程树。本脚本支持两种来源（均严格校验文件大小与 SHA-256 后原子写入
 * resources/flash-sh/）：
 * 1. 本地源码构建产物（通过 PROMA_FLASH_SH_LOCAL_DIR 指定，或自动探测同级 ../fl-bash 目录）；
 * 2. 上游固定 tag 的 HTTPS GitHub 资产。
 * 落盘后再把同一份二进制复制为 bash.exe / sh.exe，供 flash-sh 模式下的 PATH shim 使用
 * （仅在 flash-sh 模式前置到 PATH，避免遮蔽 Git Bash）。
 *
 * 该目录被 gitignore 覆盖，避免把第三方二进制提交进源码仓库。
 * 只在 Windows x64 主机执行：其他平台打印跳过，Windows 非 x64 直接失败。
 */

import { createHash } from 'node:crypto'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { copyFile, mkdir, open, readdir, rename, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'

/** 上游固定 tag 与二进制实际版本；升级时同步更新 URL、大小与哈希。 */
const FLASH_SH_TAG = 'v1.1.0'
const FLASH_SH_VERSION = '1.1.0'
const RELEASE_BASE_URL = `https://github.com/LarryE135/fl-bash/releases/download/${FLASH_SH_TAG}`
const RAW_BASE_URL = `https://raw.githubusercontent.com/LarryE135/fl-bash/${FLASH_SH_TAG}`
/** 单文件下载上限，二进制约 2.5 MB，许可文本远小于该值。 */
const MAX_DOWNLOAD_SIZE = 8 * 1024 * 1024
const OUTPUT_DIR = join(resolve(import.meta.dir, '..'), 'resources', 'flash-sh')
const DEFAULT_LOCAL_SOURCE_DIR = resolve(import.meta.dir, '../../../..', 'fl-bash')
const TEMP_PREFIX = '.tmp-'

export interface Asset {
  /** 远程完整下载地址（仅允许 HTTPS GitHub 主机） */
  remoteUrl: string
  /** 相对本地 fl-bash 仓库根目录的路径 */
  localPath: string
  /** 写入 resources/flash-sh/ 的文件名 */
  fileName: string
  sha256: string
  sizeBytes: number
}

/** 唯一需要准备的可执行文件；bash.exe / sh.exe 由它复制而来。 */
const BINARY: Asset = {
  remoteUrl: `${RELEASE_BASE_URL}/flash-sh-windows-x64.exe`,
  localPath: join('target', 'release', 'flash-sh.exe'),
  fileName: 'flash-sh.exe',
  sha256: 'c2a74b3e2d4aefe6679c563a0e7ba19714012a2b5ef14b258cb102a4fbfb24fc',
  sizeBytes: 2_527_744,
}

/** PATH shim 文件名：同一份二进制以这两个名字出现在 flash-sh 模式的前置目录。 */
const SHIM_NAMES = ['bash.exe', 'sh.exe']

/**
 * 随二进制一并分发的许可与声明文件。
 */
const LICENSES: Asset[] = [
  {
    remoteUrl: `${RAW_BASE_URL}/LICENSE`,
    localPath: 'LICENSE',
    fileName: 'LICENSE',
    sha256: '58cdc997b1b313cfd9b2a39eb21bda709208d05fee6dacd805a02c3fea5ad308',
    sizeBytes: 1_066,
  },
  {
    remoteUrl: `${RAW_BASE_URL}/NOTICE`,
    localPath: 'NOTICE',
    fileName: 'NOTICE',
    sha256: 'e2641cd3751cc41114b8342d02e9b1f8c319d384661e31f598608fb4cc6ca200',
    sizeBytes: 880,
  },
  {
    remoteUrl: `${RAW_BASE_URL}/THIRD_PARTY_LICENSES.md`,
    localPath: 'THIRD_PARTY_LICENSES.md',
    fileName: 'THIRD_PARTY_LICENSES.md',
    sha256: 'dc5f98a848bf8c083201a13ef6b61d31f2f7925840b1b386d6d2a67053706ca1',
    sizeBytes: 2_316,
  },
  {
    remoteUrl: `${RAW_BASE_URL}/THIRD_PARTY_LICENSE_TEXTS.txt`,
    localPath: 'THIRD_PARTY_LICENSE_TEXTS.txt',
    fileName: 'THIRD_PARTY_LICENSE_TEXTS.txt',
    sha256: 'df1d9a964990869eef93528bf0725f5127db217773ff70e7fdb90b3b877c207b',
    sizeBytes: 17_001,
  },
]

function fail(message: string): never {
  console.error(`[prepare:flash-sh] ${message}`)
  process.exit(1)
}

/** 只允许 HTTPS 的 GitHub / GitHubusercontent 主机，兼容 raw 与 release 的安全重定向。 */
export function isAllowedDownloadUrl(url: URL): boolean {
  return url.protocol === 'https:' && (
    url.hostname === 'github.com'
    || url.hostname === 'raw.githubusercontent.com'
    || url.hostname === 'github-releases.githubusercontent.com'
    || url.hostname === 'objects.githubusercontent.com'
    || url.hostname === 'release-assets.githubusercontent.com'
    || url.hostname.endsWith('.githubusercontent.com')
  )
}

/** 手动跟随重定向，每一跳都重新校验来源主机，避免被引向任意站点。 */
async function fetchOfficialAsset(url: string): Promise<Response> {
  let target = new URL(url)
  for (let redirectsLeft = 5; redirectsLeft >= 0; redirectsLeft--) {
    if (!isAllowedDownloadUrl(target)) fail(`下载地址不受信任：${target.hostname}`)
    const response = await fetch(target, { redirect: 'manual' })
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      if (!location || redirectsLeft === 0) fail('下载重定向无效或次数过多')
      target = new URL(location, target)
      continue
    }
    if (!response.ok) fail(`下载失败：HTTP ${response.status}`)
    return response
  }
  fail('下载重定向次数过多')
}

/** 流式计算文件 SHA-256，避免把大文件整体读进内存。 */
export async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk as Buffer)
  }
  return hash.digest('hex')
}

/** 已有文件必须重新校验大小与哈希，不因为存在就跳过。 */
export async function verifyExisting(filePath: string, asset: Asset): Promise<boolean> {
  try {
    if (!existsSync(filePath) || statSync(filePath).size !== asset.sizeBytes) return false
    return (await sha256File(filePath)) === asset.sha256
  } catch {
    return false
  }
}

async function downloadAndVerify(asset: Asset, destination: string): Promise<void> {
  const response = await fetchOfficialAsset(asset.remoteUrl)
  if (!response.body) fail('下载响应为空')
  const declaredLength = Number(response.headers.get('content-length') ?? 0)
  if (declaredLength > MAX_DOWNLOAD_SIZE) fail('下载文件超过安全大小上限')

  const file = await open(destination, 'w', 0o700)
  const hash = createHash('sha256')
  let downloaded = 0
  try {
    const reader = response.body.getReader()
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      downloaded += value.byteLength
      if (downloaded > MAX_DOWNLOAD_SIZE) fail('下载文件超过安全大小上限')
      hash.update(value)
      await file.write(value)
    }
  } finally {
    await file.close()
  }

  if (downloaded !== asset.sizeBytes) {
    fail(`下载文件大小不匹配：预期 ${asset.sizeBytes}，实际 ${downloaded}`)
  }
  const actual = hash.digest('hex')
  if (actual !== asset.sha256) {
    fail(`SHA-256 校验失败（${asset.fileName}）：预期 ${asset.sha256}，实际 ${actual}`)
  }
}

/**
 * 解析本地 fl-bash 资产路径。
 *
 * 优先读取 `PROMA_FLASH_SH_LOCAL_DIR` 环境变量；未设置时自动探测与 Proma 同级的 `../fl-bash`。
 */
export function resolveLocalAssetPath(
  asset: Pick<Asset, 'localPath'>,
  localSourceDir: string | undefined = process.env.PROMA_FLASH_SH_LOCAL_DIR || DEFAULT_LOCAL_SOURCE_DIR,
): string | null {
  if (!localSourceDir) return null
  const candidate = join(resolve(localSourceDir), asset.localPath)
  return existsSync(candidate) ? candidate : null
}

/** 从本地文件复制到临时路径并做大小 + SHA-256 校验，通过后再原子覆盖目标路径。 */
export async function copyLocalAssetVerified(
  sourcePath: string,
  asset: Asset,
  destination: string,
  tempPath: string,
): Promise<boolean> {
  if (!(await verifyExisting(sourcePath, asset))) return false
  try {
    await copyFile(sourcePath, tempPath)
    if (!(await verifyExisting(tempPath, asset))) {
      await rm(tempPath, { force: true }).catch(() => {})
      return false
    }
    await rename(tempPath, destination)
    return true
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {})
    throw error
  }
}

function temporaryPathFor(fileName: string): string {
  return join(OUTPUT_DIR, `${TEMP_PREFIX}${fileName}-${process.pid}-${Date.now()}`)
}

/** 清掉上次异常中断留下的临时文件，保证重复运行后目录干净。 */
async function cleanupStaleTemps(): Promise<void> {
  try {
    const entries = await readdir(OUTPUT_DIR)
    await Promise.all(
      entries
        .filter((entry) => entry.startsWith(TEMP_PREFIX))
        .map((entry) => rm(join(OUTPUT_DIR, entry), { force: true })),
    )
  } catch {
    // 目录尚不存在时无需清理。
  }
}

/** 准备并校验单个资产：已校验直接复用；否则优先从本地 fl-bash 目录校验复制，最后走 HTTPS 下载。 */
async function ensureAsset(asset: Asset): Promise<'verified' | 'copied' | 'downloaded'> {
  const outputPath = join(OUTPUT_DIR, asset.fileName)
  if (await verifyExisting(outputPath, asset)) return 'verified'

  const temporaryPath = temporaryPathFor(asset.fileName)
  const localSourcePath = resolveLocalAssetPath(asset)
  if (localSourcePath) {
    if (await copyLocalAssetVerified(localSourcePath, asset, outputPath, temporaryPath)) {
      return 'copied'
    }
    if (process.env.PROMA_FLASH_SH_LOCAL_DIR) {
      fail(`本地资产校验失败（${localSourcePath}）：文件大小或 SHA-256 与清单不匹配`)
    }
  }

  try {
    await downloadAndVerify(asset, temporaryPath)
    await rename(temporaryPath, outputPath)
    return 'downloaded'
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => {})
    throw error
  }
}

/** 从已校验的主二进制复制 shim，复制后按同一哈希再校验一次。 */
async function ensureShim(shimName: string, sourcePath: string): Promise<'verified' | 'copied'> {
  const outputPath = join(OUTPUT_DIR, shimName)
  if (await verifyExisting(outputPath, BINARY)) return 'verified'

  const temporaryPath = temporaryPathFor(shimName)
  try {
    await copyFile(sourcePath, temporaryPath)
    if (!(await verifyExisting(temporaryPath, BINARY))) {
      fail(`shim 复制后校验失败：${shimName}`)
    }
    await rename(temporaryPath, outputPath)
    return 'copied'
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => {})
    throw error
  }
}

function formatAssetState(state: 'verified' | 'copied' | 'downloaded'): string {
  if (state === 'downloaded') return '下载并校验'
  if (state === 'copied') return '本地复制并校验'
  return '已校验'
}

async function main(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log(`[prepare:flash-sh] 跳过：flash-sh 仅在 Windows 分发（当前 ${process.platform}）`)
    return
  }
  if (process.arch !== 'x64') {
    fail(`flash-sh 目前只提供 Windows x64 二进制，当前架构为 ${process.arch}`)
  }

  await mkdir(OUTPUT_DIR, { recursive: true })
  await cleanupStaleTemps()

  const binaryState = await ensureAsset(BINARY)
  console.log(
    `[prepare:flash-sh] ${formatAssetState(binaryState)} `
    + `flash-sh ${FLASH_SH_VERSION}（${FLASH_SH_TAG}，Windows x64）`,
  )

  const binaryPath = join(OUTPUT_DIR, BINARY.fileName)
  for (const shimName of SHIM_NAMES) {
    const state = await ensureShim(shimName, binaryPath)
    console.log(`[prepare:flash-sh] ${state === 'copied' ? '生成' : '已校验'} shim ${shimName}`)
  }

  for (const license of LICENSES) {
    const state = await ensureAsset(license)
    console.log(`[prepare:flash-sh] ${formatAssetState(state)} ${license.fileName}`)
  }
}

if (import.meta.main) {
  await main()
}