#!/usr/bin/env bun
/**
 * 准备随 Proma Windows 安装包分发的 flash-sh 二进制与第三方许可文本。
 *
 * flash-sh 是 Windows 上的 bash 兼容 shell，命令结束时用独立 Job Object
 * 回收整棵进程树。本脚本从 dsh-flash-presets 固定 tag 的 raw.githubusercontent.com
 * 取得 Windows x64 二进制，流式校验文件大小与 SHA-256 后原子写入
 * resources/flash-sh/，再把同一份二进制复制为 bash.exe / sh.exe，供 flash-sh 模式
 * 下的 PATH shim 使用（仅在 flash-sh 模式前置到 PATH，避免遮蔽 Git Bash）。
 *
 * 该目录被 gitignore 覆盖，避免把第三方二进制提交进源码仓库。
 * 只在 Windows x64 主机执行：其他平台打印跳过，Windows 非 x64 直接失败。
 */

import { createHash } from 'node:crypto'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { copyFile, mkdir, open, readdir, rename, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'

/** 上游固定 tag 与二进制实际版本；升级时同步更新 URL、大小与哈希。 */
const FLASH_SH_TAG = 'v0.3.4'
const FLASH_SH_VERSION = '0.1.9'
const ASSET_BASE_URL = `https://raw.githubusercontent.com/LarryE135/dsh-flash-presets/${FLASH_SH_TAG}`
/** 单文件下载上限，二进制约 1.65 MB，许可文本远小于该值。 */
const MAX_DOWNLOAD_SIZE = 8 * 1024 * 1024
const OUTPUT_DIR = join(resolve(import.meta.dir, '..'), 'resources', 'flash-sh')
const TEMP_PREFIX = '.tmp-'

interface Asset {
  /** 相对 tag 根目录的远程路径 */
  remotePath: string
  /** 写入 resources/flash-sh/ 的文件名 */
  fileName: string
  sha256: string
  sizeBytes: number
}

/** 唯一需要下载的可执行文件；bash.exe / sh.exe 由它复制而来。 */
const BINARY: Asset = {
  remotePath: 'vendor/win32-x64/flash-sh.exe',
  fileName: 'flash-sh.exe',
  sha256: '04c44cee9ad5ebbf8726fc11269f70c9b7f6bcf5d5f55ecb6ba09cac13a60cd1',
  sizeBytes: 1_725_952,
}

/** PATH shim 文件名：同一份二进制以这两个名字出现在 flash-sh 模式的前置目录。 */
const SHIM_NAMES = ['bash.exe', 'sh.exe']

/**
 * 随二进制一并分发的许可与声明文件。
 * LICENSE 来自插件目录，NOTICE 与两份第三方声明位于二进制同级目录。
 */
const LICENSES: Asset[] = [
  {
    remotePath: 'plugins/flash-sh/LICENSE',
    fileName: 'LICENSE',
    sha256: 'bef3fa4eccb0c2ffdff885942e143584bf94c5fa30cd1130268150edb528c5ad',
    sizeBytes: 1_065,
  },
  {
    remotePath: 'vendor/win32-x64/NOTICE',
    fileName: 'NOTICE',
    sha256: 'f23457826c7b018ab10cdffe9ee85241d61d4b4f61fa8923623788c9a2f5dc00',
    sizeBytes: 855,
  },
  {
    remotePath: 'vendor/win32-x64/THIRD_PARTY_LICENSES.md',
    fileName: 'THIRD_PARTY_LICENSES.md',
    sha256: '493ea0b18b6ff09977337c91e8187153696d1fbeb5134c86cf2b54c02819cf3c',
    sizeBytes: 2_169,
  },
  {
    remotePath: 'vendor/win32-x64/THIRD_PARTY_LICENSE_TEXTS.txt',
    fileName: 'THIRD_PARTY_LICENSE_TEXTS.txt',
    sha256: '499aa18759adbc515d18193e87be7cb79bf8f3a88050a423f072840fb0640864',
    sizeBytes: 15_653,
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
  const response = await fetchOfficialAsset(`${ASSET_BASE_URL}/${asset.remotePath}`)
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

/** 下载并校验单个资产；已存在的文件只做校验。 */
async function ensureAsset(asset: Asset): Promise<'verified' | 'downloaded'> {
  const outputPath = join(OUTPUT_DIR, asset.fileName)
  if (await verifyExisting(outputPath, asset)) return 'verified'

  const temporaryPath = temporaryPathFor(asset.fileName)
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
    `[prepare:flash-sh] ${binaryState === 'downloaded' ? '下载并校验' : '已校验'} `
    + `flash-sh ${FLASH_SH_VERSION}（${FLASH_SH_TAG}，Windows x64）`,
  )

  const binaryPath = join(OUTPUT_DIR, BINARY.fileName)
  for (const shimName of SHIM_NAMES) {
    const state = await ensureShim(shimName, binaryPath)
    console.log(`[prepare:flash-sh] ${state === 'copied' ? '生成' : '已校验'} shim ${shimName}`)
  }

  for (const license of LICENSES) {
    const state = await ensureAsset(license)
    console.log(`[prepare:flash-sh] ${state === 'downloaded' ? '下载并校验' : '已校验'} ${license.fileName}`)
  }
}

if (import.meta.main) {
  await main()
}