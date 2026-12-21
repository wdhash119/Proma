#!/usr/bin/env bun
/**
 * 准备随 Proma Windows 安装包分发的 flash-sh 二进制与第三方许可文本。
 *
 * flash-sh 是 Windows 上的 bash 兼容 shell，命令结束时用独立 Job Object
 * 回收整棵进程树。本脚本支持两种来源（均严格校验文件大小与 SHA-256 后原子写入
 * resources/flash-sh/）：
 * 1. 本地源码构建产物（`fl-bash` 仓库的 target/release 与仓库根文本文件）；
 * 2. 上游固定 tag 的 HTTPS GitHub 资产。
 *
 * 本地源探测顺序（确定性，重复目录会被去重）：
 * a. `PROMA_FLASH_SH_LOCAL_DIR` 环境变量——优先级最高，指向本地 fl-bash 仓库根；
 *    该目录下的资产校验失败时直接终止，不静默回落下载（用户意图明确）。
 * b. git 主检出同级的 `fl-bash`：用 `git rev-parse --git-common-dir` 拿到主仓库的
 *    `.git`，其父目录即主检出根。worktree（`Proma/.worktrees/<name>`）与主检出共享
 *    common dir，因此在这里开发时仍能定位到主检出旁边的 `fl-bash`；git 不可用或
 *    命令失败时静默跳过该候选。
 * c. 脚本相对路径 `../../../../fl-bash`：只在主检出（`Proma/` 与 `fl-bash/` 同级）
 *    成立，worktree 下会解析到 `.worktrees` 而必然落空，仅作为最后的兜底。
 * 全部候选都未命中时才回落到 HTTPS 下载；下载失败会打印上游未发布提示与
 * `PROMA_FLASH_SH_LOCAL_DIR` 的用法，本地候选校验失败会先打印路径与期望/实际哈希。
 * 安装包只保留一份 flash-sh.exe：bash.exe / sh.exe 不再在资源目录复制，改由运行时在
 * 用户可写目录生成硬链接/副本 shim（见 main/lib/flash-sh-shim.ts），flash-sh 模式下
 * 仅把该 shim 目录前置到 PATH，避免遮蔽 Git Bash。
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
const RELEASE_BASE_URL = `https://github.com/wdhash119/fl-bash/releases/download/${FLASH_SH_TAG}`
const RAW_BASE_URL = `https://raw.githubusercontent.com/wdhash119/fl-bash/${FLASH_SH_TAG}`
/** 单文件下载上限，二进制约 2.5 MB，许可文本远小于该值。 */
const MAX_DOWNLOAD_SIZE = 8 * 1024 * 1024
const OUTPUT_DIR = join(resolve(import.meta.dir, '..'), 'resources', 'flash-sh')
/** Proma 仓库根：scripts → apps/electron → apps → 根。 */
const REPO_ROOT = resolve(import.meta.dir, '../../..')
/** 兜底候选：仅在主检出成立（Proma/ 与 fl-bash/ 同级），worktree 下必然落空。 */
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

/** 唯一需要准备的可执行文件；bash.exe / sh.exe shim 由运行时在用户可写目录创建。 */
const BINARY: Asset = {
  remoteUrl: `${RELEASE_BASE_URL}/flash-sh-windows-x64.exe`,
  localPath: join('target', 'release', 'flash-sh.exe'),
  fileName: 'flash-sh.exe',
  sha256: '3d4f75f9a623ea6699a8d7ca562c51f8ce279d1173c5f19807faacf57b525879',
  sizeBytes: 2_819_584,
}

/** 旧版 prepare 生成的 shim 文件名；现在只在运行时创建，资源目录残留需要清理。 */
const LEGACY_SHIM_NAMES = ['bash.exe', 'sh.exe']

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
    sha256: 'c5a5fe74b0142e9672c713cc2783693e8d488822a6231a5eec772bd7b0f346ce',
    sizeBytes: 880,
  },
  {
    remoteUrl: `${RAW_BASE_URL}/THIRD_PARTY_LICENSES.md`,
    localPath: 'THIRD_PARTY_LICENSES.md',
    fileName: 'THIRD_PARTY_LICENSES.md',
    sha256: '3e1587a961c06f140d72613b804a0579612330392cc6603a7e56fe9c94afe47a',
    sizeBytes: 2_233,
  },
  {
    remoteUrl: `${RAW_BASE_URL}/THIRD_PARTY_LICENSE_TEXTS.txt`,
    localPath: 'THIRD_PARTY_LICENSE_TEXTS.txt',
    fileName: 'THIRD_PARTY_LICENSE_TEXTS.txt',
    sha256: 'f891a1f6bf51b24682cf2e67b4f65f9b592a81169234c713a3a2e07bdffa6af3',
    sizeBytes: 16_983,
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
    if (!response.ok) {
      fail(
        `下载失败：HTTP ${response.status}（${target}）\n`
        + `上游 release 可能尚未发布 ${FLASH_SH_TAG}；可设置 PROMA_FLASH_SH_LOCAL_DIR `
        + '指向本地 fl-bash 仓库根（含 target/release 构建产物）后重试。',
      )
    }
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

/** 本地 fl-bash 目录候选的来源，取值决定校验失败时的处理方式。 */
type LocalSourceOrigin = 'env' | 'git-common-dir' | 'relative'

/** 一个本地 fl-bash 目录候选。 */
interface LocalSourceProbe {
  /** 候选 fl-bash 仓库根目录（绝对路径） */
  dir: string
  /** 候选来源，用于日志与排障 */
  origin: LocalSourceOrigin
}

/**
 * 解析 git 主检出的仓库根。
 *
 * `git rev-parse --git-common-dir` 在普通检出与 worktree 下都返回主仓库的 `.git`
 * （worktree 与主检出共享 common dir），其父目录即主检出根，于是
 * `Proma/.worktrees/<name>` 里的开发也能定位到主检出同级的 `fl-bash`。
 * 非 git 环境、git 未安装或命令失败时返回 null，由调用方静默跳过。
 */
function detectMainCheckoutRoot(repoDir: string = REPO_ROOT): string | null {
  try {
    const result = Bun.spawnSync(
      ['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'],
      { cwd: repoDir, stdout: 'pipe', stderr: 'ignore' },
    )
    if (!result.success) return null
    const commonDir = new TextDecoder().decode(result.stdout).trim()
    if (!commonDir) return null
    // `.git` 的父目录即主检出根；worktree 下它指向主仓库而非 worktree 自身。
    return resolve(commonDir, '..')
  } catch {
    return null
  }
}

/** 目录比较键：Windows 路径大小写不敏感，去重时统一小写。 */
function pathKey(dir: string): string {
  const normalized = resolve(dir)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

/**
 * 按优先级规划本地源候选目录，纯函数便于测试（不触达文件系统与 git）。
 *
 * 顺序固定为：`PROMA_FLASH_SH_LOCAL_DIR` → git 主检出同级 `fl-bash` → 脚本相对路径兜底。
 * 完全相同的目录只保留首次出现的候选，因此主检出场景下 git 候选与相对路径候选会合并。
 */
export function planLocalSourceDirs(options: {
  /** 显式指定的本地 fl-bash 目录（通常来自环境变量），空白值忽略 */
  envDir?: string | undefined
  /** 脚本相对路径兜底候选 */
  relativeDir: string
  /** git 解析出的主检出根；解析失败传 null/undefined */
  mainCheckoutDir?: string | null
}): LocalSourceProbe[] {
  const probes: LocalSourceProbe[] = []
  const seen = new Set<string>()
  const push = (dir: string, origin: LocalSourceOrigin): void => {
    if (!dir.trim()) return
    const key = pathKey(dir)
    if (seen.has(key)) return
    seen.add(key)
    probes.push({ dir: resolve(dir), origin })
  }

  push(options.envDir ?? '', 'env')
  if (options.mainCheckoutDir) {
    push(resolve(options.mainCheckoutDir, '..', 'fl-bash'), 'git-common-dir')
  }
  push(options.relativeDir, 'relative')
  return probes
}

/**
 * 解析本地 fl-bash 资产路径。
 *
 * 只回答「这个目录下有没有该资产」，目录本身是否值得尝试由 {@link planLocalSourceDirs} 决定。
 */
export function resolveLocalAssetPath(
  asset: Pick<Asset, 'localPath'>,
  localSourceDir: string,
): string | null {
  const candidate = join(resolve(localSourceDir), asset.localPath)
  return existsSync(candidate) ? candidate : null
}

/** 按候选顺序返回第一个命中的本地资产及其来源。 */
export function findLocalAssetPath(
  asset: Pick<Asset, 'localPath'>,
  probes: LocalSourceProbe[],
): { path: string; probe: LocalSourceProbe } | null {
  for (const probe of probes) {
    const path = resolveLocalAssetPath(asset, probe.dir)
    if (path) return { path, probe }
  }
  return null
}

/** 说明本地候选校验失败的具体原因，供回落到下载前打印，避免最终只剩一句 HTTP 404。 */
export async function describeVerificationFailure(filePath: string, asset: Asset): Promise<string> {
  try {
    if (!existsSync(filePath)) return '文件不存在'
    const actualSize = statSync(filePath).size
    if (actualSize !== asset.sizeBytes) {
      return `大小不匹配：预期 ${asset.sizeBytes} 字节，实际 ${actualSize} 字节`
    }
    const actual = await sha256File(filePath)
    if (actual !== asset.sha256) {
      return `SHA-256 不匹配：预期 ${asset.sha256}，实际 ${actual}`
    }
    return '内容与清单一致'
  } catch (error) {
    return `读取失败：${error instanceof Error ? error.message : String(error)}`
  }
}

/** 候选来源的中文说明，用于日志。 */
function formatProbeOrigin(origin: LocalSourceOrigin): string {
  if (origin === 'env') return 'PROMA_FLASH_SH_LOCAL_DIR'
  if (origin === 'git-common-dir') return 'git 主检出同级'
  return '脚本相对路径'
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

/** 准备并校验单个资产：已校验直接复用；否则按候选顺序尝试本地 fl-bash，最后走 HTTPS 下载。 */
async function ensureAsset(
  asset: Asset,
  probes: LocalSourceProbe[],
): Promise<'verified' | 'copied' | 'downloaded'> {
  const outputPath = join(OUTPUT_DIR, asset.fileName)
  if (await verifyExisting(outputPath, asset)) return 'verified'

  const temporaryPath = temporaryPathFor(asset.fileName)
  const localHit = findLocalAssetPath(asset, probes)
  if (localHit) {
    if (await copyLocalAssetVerified(localHit.path, asset, outputPath, temporaryPath)) {
      return 'copied'
    }
    const reason = await describeVerificationFailure(localHit.path, asset)
    const originLabel = formatProbeOrigin(localHit.probe.origin)
    if (localHit.probe.origin === 'env') {
      fail(`本地资产校验失败（${localHit.path}，来自 ${originLabel}）：${reason}`)
    }
    // 自动探测到的候选可能是过期构建或另一个版本的产物：先说明原因，再回落下载。
    console.warn(
      `[prepare:flash-sh] 本地资产校验失败（${localHit.path}，来自 ${originLabel}）：${reason}；回落到下载`,
    )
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

/** 清理旧版留在资源目录的 bash.exe / sh.exe shim，返回实际删除的文件名。 */
export async function removeLegacyShims(outputDir: string = OUTPUT_DIR): Promise<string[]> {
  const removed: string[] = []
  for (const shimName of LEGACY_SHIM_NAMES) {
    const target = join(outputDir, shimName)
    if (!existsSync(target)) continue
    try {
      await rm(target, { force: true })
      removed.push(shimName)
    } catch (error) {
      // 旧文件可能被占用或只读；清理失败不应阻断本次准备流程。
      console.warn(
        `[prepare:flash-sh] 清理旧版 shim 失败（${target}）：${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
  }
  return removed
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
  const removedLegacyShimsOnStart = await removeLegacyShims()
  if (removedLegacyShimsOnStart.length > 0) {
    console.log(`[prepare:flash-sh] 已清理旧版 shim：${removedLegacyShimsOnStart.join('、')}`)
  }

  const probes = planLocalSourceDirs({
    envDir: process.env.PROMA_FLASH_SH_LOCAL_DIR,
    relativeDir: DEFAULT_LOCAL_SOURCE_DIR,
    mainCheckoutDir: detectMainCheckoutRoot(),
  })
  console.log(
    `[prepare:flash-sh] 本地源探测顺序：${probes
      .map((probe) => `${probe.dir}（${formatProbeOrigin(probe.origin)}）`)
      .join(' → ')}`,
  )

  const binaryState = await ensureAsset(BINARY, probes)
  console.log(
    `[prepare:flash-sh] ${formatAssetState(binaryState)} `
    + `flash-sh ${FLASH_SH_VERSION}（${FLASH_SH_TAG}，Windows x64）`,
  )

  for (const license of LICENSES) {
    const state = await ensureAsset(license, probes)
    console.log(`[prepare:flash-sh] ${formatAssetState(state)} ${license.fileName}`)
  }
}

if (import.meta.main) {
  await main()
}