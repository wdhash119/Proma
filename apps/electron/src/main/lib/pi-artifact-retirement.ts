/**
 * Pi session artifact 退役回收。
 *
 * 背景：回退（rewind）会替换会话的 `piSessionFile`，旧 artifact 与 Proma 自己的
 * `.spine.jsonl` sidecar 不再被任何会话引用。按照“删除会话不立即删 Pi artifact”的保守策略，
 * 这里不直接同步删除，而是写入退役清单，经宽限期后由定时 GC 在确认未被任何会话引用、
 * 且路径仍位于数据根内时回收。只有在显式登记退役的路径才会被自动删除，不扫描未知孤儿。
 */

import { existsSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { AgentSessionMeta } from '@proma/shared'
import { getAgentSessionsIndexPath, getConfigDir } from './config-paths'
import { rmSyncWithRetry } from './fs-retry'
import { readJsonFileSafe, writeJsonFileAtomic } from './safe-file'

/** 退役 artifact 的默认宽限期（7 天）。 */
export const PI_ARTIFACT_RETIREMENT_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** 清理周期（6 小时）。 */
export const PI_ARTIFACT_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000
const PI_ARTIFACT_SWEEP_INITIAL_DELAY_MS = 10_000
const RETIRED_MANIFEST_VERSION = 1
const MAX_RETIRED_ENTRIES = 500
const MAX_RETIREMENT_ATTEMPTS = 5
const SPINE_SIDECAR_SUFFIX = '.spine.jsonl'

interface RetiredPiArtifactEntry {
  path: string
  retiredAt: number
  attempts: number
}

interface RetiredPiArtifactManifest {
  version: number
  entries: RetiredPiArtifactEntry[]
}

export interface PiArtifactRetirementPaths {
  manifestPath?: string
  sdkSessionsDir?: string
  sessionsIndexPath?: string
}

export interface SweepRetiredPiSessionArtifactsOptions extends PiArtifactRetirementPaths {
  now?: number
  ttlMs?: number
}

export interface SweepRetiredPiSessionArtifactsResult {
  scanned: number
  deletedArtifacts: number
  deletedSidecars: number
  skippedReferenced: number
  skippedInvalid: number
  failed: number
  /** 会话索引存在但无法解析时保守中止本次扫描。 */
  aborted?: boolean
}

function defaultSdkSessionsDir(): string {
  return join(getConfigDir(), 'sdk-config', 'sessions')
}

function defaultManifestPath(): string {
  return join(getConfigDir(), 'pi-session-retired.json')
}

function resolvePaths(options?: PiArtifactRetirementPaths): {
  manifestPath: string
  sdkSessionsDir: string
  sessionsIndexPath: string
} {
  return {
    manifestPath: options?.manifestPath ?? defaultManifestPath(),
    sdkSessionsDir: options?.sdkSessionsDir ?? defaultSdkSessionsDir(),
    sessionsIndexPath: options?.sessionsIndexPath ?? getAgentSessionsIndexPath(),
  }
}

function normalizePathKey(targetPath: string): string {
  const normalized = resolve(targetPath)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

/** 候选路径必须严格位于 sessions 数据根内（拒绝根目录本身、`..` 与跨盘符）。 */
function isInsideSessionsDir(targetPath: string, sdkSessionsDir: string): boolean {
  const rel = relative(resolve(sdkSessionsDir), resolve(targetPath))
  return rel.length > 0
    && !rel.startsWith('..')
    && !isAbsolute(rel)
    && !rel.split(/[\\/]/).includes('..')
}

function readManifest(manifestPath: string): RetiredPiArtifactManifest {
  const raw = readJsonFileSafe<Partial<RetiredPiArtifactManifest>>(manifestPath)
  if (!raw || !Array.isArray(raw.entries)) {
    return { version: RETIRED_MANIFEST_VERSION, entries: [] }
  }
  const entries: RetiredPiArtifactEntry[] = []
  const seen = new Set<string>()
  for (const item of raw.entries) {
    if (!item || typeof item !== 'object') continue
    const candidate = item as Partial<RetiredPiArtifactEntry>
    if (typeof candidate.path !== 'string' || !candidate.path.trim()) continue
    const key = normalizePathKey(candidate.path)
    if (seen.has(key)) continue
    seen.add(key)
    entries.push({
      path: candidate.path,
      retiredAt: typeof candidate.retiredAt === 'number' && Number.isFinite(candidate.retiredAt)
        ? candidate.retiredAt
        : Date.now(),
      attempts: typeof candidate.attempts === 'number' && Number.isFinite(candidate.attempts) && candidate.attempts >= 0
        ? Math.floor(candidate.attempts)
        : 0,
    })
  }
  return { version: RETIRED_MANIFEST_VERSION, entries }
}

function writeManifest(manifestPath: string, entries: RetiredPiArtifactEntry[]): void {
  try {
    writeJsonFileAtomic(manifestPath, {
      version: RETIRED_MANIFEST_VERSION,
      entries,
    } satisfies RetiredPiArtifactManifest)
  } catch (error) {
    console.warn(`[Pi 会话回收] 写入退役清单失败 (${manifestPath}):`, error)
  }
}

/**
 * 登记一个不再被当前会话引用的旧 Pi artifact，等待 TTL 后由 GC 回收。
 * 路径不在 sessions 数据根内、文件不存在或重复登记时直接跳过。
 */
export function retirePiSessionArtifact(
  artifactPath: string | undefined,
  options?: Pick<PiArtifactRetirementPaths, 'manifestPath' | 'sdkSessionsDir'>,
): boolean {
  if (!artifactPath || !artifactPath.trim()) return false
  const { manifestPath, sdkSessionsDir } = resolvePaths(options)
  const normalizedPath = resolve(artifactPath)
  if (!isInsideSessionsDir(normalizedPath, sdkSessionsDir)) return false
  if (!existsSync(normalizedPath)) return false

  const manifest = readManifest(manifestPath)
  const key = normalizePathKey(normalizedPath)
  if (manifest.entries.some((entry) => normalizePathKey(entry.path) === key)) {
    return false
  }
  manifest.entries.push({ path: normalizedPath, retiredAt: Date.now(), attempts: 0 })
  if (manifest.entries.length > MAX_RETIRED_ENTRIES) {
    manifest.entries.splice(0, manifest.entries.length - MAX_RETIRED_ENTRIES)
  }
  writeManifest(manifestPath, manifest.entries)
  return true
}

/**
 * 读取当前会话索引中所有被引用的 piSessionFile。
 * 索引文件不存在视为空引用集；索引存在但无法解析时返回 null（调用方必须保守跳过回收）。
 */
function readReferencedArtifactKeys(sessionsIndexPath: string): Set<string> | null {
  if (!existsSync(sessionsIndexPath) && !existsSync(`${sessionsIndexPath}.bak`)) {
    return new Set()
  }
  const data = readJsonFileSafe<{ sessions?: AgentSessionMeta[] }>(sessionsIndexPath)
  if (!data || !Array.isArray(data.sessions)) return null
  const references = new Set<string>()
  for (const session of data.sessions) {
    if (session && typeof session.piSessionFile === 'string' && session.piSessionFile.trim()) {
      references.add(normalizePathKey(session.piSessionFile))
    }
  }
  return references
}

/**
 * 清理已过宽限期且未被任何会话引用的退役 artifact 与其 Proma sidecar。
 * 所有引用检查与删除在同一同步 tick 内完成，避免等待期间产生新引用被误删。
 */
export function sweepRetiredPiSessionArtifacts(
  options: SweepRetiredPiSessionArtifactsOptions = {},
): SweepRetiredPiSessionArtifactsResult {
  const result: SweepRetiredPiSessionArtifactsResult = {
    scanned: 0,
    deletedArtifacts: 0,
    deletedSidecars: 0,
    skippedReferenced: 0,
    skippedInvalid: 0,
    failed: 0,
  }
  const { manifestPath, sdkSessionsDir, sessionsIndexPath } = resolvePaths(options)
  const manifest = readManifest(manifestPath)
  result.scanned = manifest.entries.length
  if (manifest.entries.length === 0) return result

  const references = readReferencedArtifactKeys(sessionsIndexPath)
  if (references === null) {
    console.warn(`[Pi 会话回收] 会话索引无法解析，跳过本次回收: ${sessionsIndexPath}`)
    return { ...result, aborted: true }
  }

  const now = options.now ?? Date.now()
  const ttlMs = options.ttlMs ?? PI_ARTIFACT_RETIREMENT_TTL_MS
  const kept: RetiredPiArtifactEntry[] = []

  for (const entry of manifest.entries) {
    const age = now - entry.retiredAt
    if (age < ttlMs) {
      kept.push(entry)
      continue
    }
    const normalizedPath = resolve(entry.path)
    if (!isInsideSessionsDir(normalizedPath, sdkSessionsDir)) {
      result.skippedInvalid += 1
      continue
    }
    if (references.has(normalizePathKey(normalizedPath))) {
      // 宽限期内又被引用（例如恢复/分叉重建索引）：剔除清单项，不删除。
      result.skippedReferenced += 1
      continue
    }

    const sidecarPath = `${normalizedPath}${SPINE_SIDECAR_SUFFIX}`
    const artifactExists = existsSync(normalizedPath)
    const sidecarExists = existsSync(sidecarPath)
    if (!artifactExists && !sidecarExists) continue

    try {
      if (sidecarExists) {
        rmSyncWithRetry(sidecarPath, { force: true })
        result.deletedSidecars += 1
      }
      if (artifactExists) {
        rmSyncWithRetry(normalizedPath, { force: true })
        result.deletedArtifacts += 1
      }
    } catch (error) {
      console.warn(`[Pi 会话回收] 删除退役 artifact 失败 (${normalizedPath}):`, error)
      result.failed += 1
      const attempts = entry.attempts + 1
      if (attempts < MAX_RETIREMENT_ATTEMPTS) {
        kept.push({ ...entry, attempts })
      }
    }
  }

  if (existsSync(manifestPath) || kept.length > 0) {
    writeManifest(manifestPath, kept)
  }
  return result
}

function unrefTimer(timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>): void {
  const maybeUnref = timer as unknown as { unref?: () => void }
  maybeUnref.unref?.()
}

/** 应用启动后延迟执行一次，此后按固定周期清理；返回停止函数。 */
export function startRetiredPiSessionArtifactSweep(): () => void {
  let disposed = false
  const run = (): void => {
    if (disposed) return
    try {
      sweepRetiredPiSessionArtifacts()
    } catch (error) {
      console.warn('[Pi 会话回收] 定时清理失败:', error)
    }
  }
  const initialTimer = setTimeout(run, PI_ARTIFACT_SWEEP_INITIAL_DELAY_MS)
  unrefTimer(initialTimer)
  const intervalTimer = setInterval(run, PI_ARTIFACT_SWEEP_INTERVAL_MS)
  unrefTimer(intervalTimer)
  return () => {
    disposed = true
    clearTimeout(initialTimer)
    clearInterval(intervalTimer)
  }
}
