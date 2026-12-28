/**
 * Agent 会话管理器
 *
 * 负责 Agent 会话的 CRUD 操作和消息持久化。
 * - 会话索引：~/.proma/agent-sessions.json（轻量元数据）
 * - 消息存储：~/.proma/agent-sessions/{id}.jsonl（JSONL 格式，逐行追加）
 *
 * 沿用旧的 JSONL 追加写入模式。
 */

import { readFileSync, appendFileSync, existsSync, unlinkSync, readdirSync, createReadStream, createWriteStream, statSync, openSync, readSync, closeSync, type Stats, type WriteStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { writeJsonFileAtomic, writeTextFileAtomic, readJsonFileSafe } from './safe-file'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { rmSyncWithRetry, renameWithRetry } from './fs-retry'
import { SessionTreeStore, isLegacyPiSessionFile, readLegacyPiSession } from '@proma/agent-kernel'
import { retirePiSessionArtifact } from './pi-artifact-retirement'
import { isAbsolute, join } from 'node:path'
import {
  getAgentSessionsIndexPath,
  getAgentSessionsDir,
  getAgentSessionMessagesPath,
  getAgentSessionWorkspacePath,
  resolveAgentSessionWorkspacePath,
  getAgentWorkspacePath,
  getSdkConfigDir,
} from './config-paths'
import {
  getAgentWorkspace,
  getAgentWorkspaceBySlug,
  getProjectFilesPath,
  listAgentWorkspaces,
} from './agent-workspace-manager'
import { appendCheckoutEntry, checkoutFromActiveWorktree, defaultCheckout, isCurrentCheckout, resolveSessionCheckout } from './session-checkout'
import { resolvePiThinkingLevel } from './agent-thinking-level'
import { getSettings } from './settings-service'
import type {
  AgentSessionMeta,
  AgentMessage,
  SDKMessage,
  SDKUserMessage,
  SkillActivation,
  AgentWorkspace,
  ForkSessionInput,
  AgentMessageSearchInput,
  AgentMessageSearchResult,
  AgentSessionReferenceSearchInput,
  AgentSessionReferenceSearchResult,
  AgentCwdMode,
  AgentActiveWorktree,
  SessionWorkbenchLayout,
  SessionCheckoutEntry,
  AgentSdkMessagesResponse,
  AgentSdkMessagesDelta,
  DeleteAgentSessionOptions,
  NormalizedSearchText,
  TranscriptGlobalSearchHit,
} from '@proma/shared'
import {
  migratePermissionMode,
  mergeSkillActivations,
  createSearchSnippet,
  insertTopSearchResult,
  isSearchQueryLongEnough,
  normalizeSearchText,
} from '@proma/shared'
// 旧格式 → SDKMessage 的转换逻辑下沉到 @proma/session-core 作为唯一真源，避免主进程与渲染层各存一份。
import { convertLegacyMessage } from '@proma/session-core'
import { assertEnabledModelForChannel } from './agent-model-selection'
import { markTranscriptSessionDirty } from './transcript-index-dirty-queue'
import { searchAllTranscriptsIndex } from './transcript-index-service'
import { copyForkWorkspaceFiles } from './agent-fork-workspace-copy'
import { clearCollaborationBoard } from './agent-collaboration-board'
import { removeTokensForDeletedSession } from './external-api-token-store'
import { SdkMessagesJsonlCache, buildSdkMessagesFileRevision, type SdkMessagesJsonlGeneration } from './sdk-messages-jsonl-cache'
import { parseJsonlBytesLenientAsync } from './sdk-messages-jsonl-parse-async'

/**
 * 会话索引文件格式
 */
interface AgentSessionsIndex {
  /** 配置版本号 */
  version: number
  /** 会话元数据列表 */
  sessions: AgentSessionMeta[]
  /** 是否已将旧版默认关闭的 OpenAI 推理会话升级为默认开启。 */
  openAIThinkingDefaultEnabledMigrationCompleted?: boolean
}

/** 当前索引版本：v2 将 Claude runtime 退役为 Pi-only。 */
const INDEX_VERSION = 2

// 删除中的会话 ID 在应用生命周期内不可复用。先写入墓碑可让尚在异步预检、
// 终止或持久化阶段的旧运行安全收束，而不会在文件删除后重新创建该会话。
const deletingAgentSessionIds = new Set<string>()

export function markAgentSessionDeleting(id: string): void {
  deletingAgentSessionIds.add(id)
}

export function isAgentSessionDeleting(id: string): boolean {
  return deletingAgentSessionIds.has(id)
}

/**
 * 会话引用最大返回数。
 *
 * 无搜索词时只返回索引中的轻量元数据，200 条可以显著扩大可选范围，
 * 同时避免极端会话数量下向渲染进程传输过大列表。
 */
const MAX_SESSION_REFERENCE_LIMIT = 200

/** 全局 Agent 会话正文搜索的结果预算。 */
const MAX_SEARCH_SESSIONS = 100
const MAX_SEARCH_HITS_PER_SESSION = 2

/**
 * 会话引用的正文搜索是输入框补全路径，必须有独立 I/O 预算。
 * 标题检索仍覆盖全部会话；仅正文 JSONL 检索优先服务最近会话。
 */
const MAX_SESSION_REFERENCE_BODY_SCANS = 50
const MAX_SESSION_REFERENCE_BODY_BYTES_PER_FILE = 256 * 1024

interface JsonlParseError {
  lineNumber: number
  message: string
}

/**
 * 逐行解析 JSONL，调用方按业务场景决定容错或严格失败。
 */
function parseJsonlLines<T>(lines: string[]): { records: T[]; errors: JsonlParseError[] } {
  const records: T[] = []
  const errors: JsonlParseError[] = []
  for (let i = 0; i < lines.length; i++) {
    try {
      records.push(JSON.parse(lines[i]!) as T)
    } catch (err) {
      errors.push({
        lineNumber: i + 1,
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }
  return { records, errors }
}

/**
 * 展示/检索类读取：跳过损坏行，保留其它可读消息。
 */
function parseJsonlLenient<T>(lines: string[], context: string): T[] {
  const { records, errors } = parseJsonlLines<T>(lines)
  for (const error of errors) {
    console.warn(`[Agent 会话] ${context} — JSONL 第 ${error.lineNumber} 行解析失败，已跳过:`, error.message)
  }
  return records
}

/**
 * 回退/文件恢复类读取：任何损坏行都可能破坏消息顺序或快照完整性，必须停止。
 */
function parseJsonlStrict<T>(lines: string[], context: string): T[] {
  const { records, errors } = parseJsonlLines<T>(lines)
  if (errors.length > 0) {
    const first = errors[0]!
    throw new Error(`${context} 失败：JSONL 第 ${first.lineNumber} 行解析失败: ${first.message}`)
  }
  return records
}

function normalizePersistedSDKMessage(parsed: unknown): SDKMessage {
  // 旧格式检测：AgentMessage 有 `role` 字段，SDKMessage 有 `type` 字段
  if (parsed && typeof parsed === 'object' && 'role' in parsed && !('type' in parsed)) {
    return convertLegacyMessage(parsed as AgentMessage)
  }
  return parsed as SDKMessage
}

function migrateLegacyPermissionMode(index: AgentSessionsIndex): boolean {
  let changed = false
  for (const session of index.sessions) {
    const rawMode = session.permissionMode as string | undefined
    if (!rawMode) continue
    const nextMode = migratePermissionMode(rawMode)
    if (nextMode !== rawMode) {
      session.permissionMode = nextMode
      changed = true
    }
  }
  return changed
}

/**
 * 在此版本前，所有新建 OpenAI Agent 会话都会写入 off，无法与用户主动关闭区分。
 * 因此仅执行一次历史升级；之后用户手动关闭会保留 off。
 */
function migrateLegacyOpenAIThinkingDefault(index: AgentSessionsIndex): boolean {
  if (index.openAIThinkingDefaultEnabledMigrationCompleted) return false

  for (const session of index.sessions) {
    if (session.openAIThinkingLevel === 'off') {
      session.openAIThinkingLevel = 'high'
    }
  }
  index.openAIThinkingDefaultEnabledMigrationCompleted = true
  return true
}

/**
 * Claude runtime 已退役。历史 transcript 仍由 Proma JSONL 展示，但 Claude session
 * artifact 不能交给 Pi SessionManager 恢复，否则会被误识别为 Pi JSONL。
 */
function migrateRetiredClaudeRuntime(index: AgentSessionsIndex): boolean {
  let changed = false
  const treatMissingRuntimeAsLegacy = index.version < INDEX_VERSION
  for (const session of index.sessions) {
    const raw = session as AgentSessionMeta & { agentRuntime?: unknown }
    const runtime = raw.agentRuntime

    // Pi records written by the previous dual-runtime version keep their artifact.
    if (runtime === 'pi') {
      delete raw.agentRuntime
      changed = true
      continue
    }
    if (session.legacyTranscript?.sourceRuntime === 'claude') continue
    // New Pi-only records intentionally have no runtime field. Only pre-v2 absence means
    // legacy Claude, whose artifacts are not interoperable with Pi.
    if (runtime === undefined && !treatMissingRuntimeAsLegacy) continue

    session.legacyTranscript = { sourceRuntime: 'claude', continuationRequired: true }
    delete raw.agentRuntime
    session.sdkSessionId = undefined
    session.piSessionFile = undefined
    session.piEntryBindings = undefined
    delete (raw as { forkSourceSdkSessionId?: unknown }).forkSourceSdkSessionId
    delete (raw as { resumeAtMessageUuid?: unknown }).resumeAtMessageUuid
    changed = true
  }
  return changed
}

/**
 * 会话索引的内存缓存。
 *
 * 重度使用后索引可达数 MB（实测 3600 个会话约 6.4MB），单次 JSON.parse 约 11ms。
 * 一轮 Agent 会多次读写索引，累计上百毫秒全部同步阻塞主进程，而键盘事件需要经主进程
 * IPC 转发到 renderer，因此表现为“renderer 内无长任务但输入延迟尖尖”。
 * 用 mtime+size 校验缓存：既避免重复解析，也允许测试与外部直接改写索引文件后被正确感知。
 *
 * 合批写入期间（pendingIndexFlush 存在）内存数据是权威：文件 stat 仍停留在待写前的基线，
 * 读取直接返回内存数据；一旦磁盘 stat 偏离基线，说明索引被外部改写或路径切换，
 * 此时放弃挂起写入并以磁盘为准，避免用旧内存覆盖外部更新。
 */
interface IndexDiskSignature {
  mtimeMs: number
  size: number
}

interface IndexCacheEntry {
  indexPath: string
  data: AgentSessionsIndex
  /** 缓存数据对应的磁盘基线；null 表示文件当时不存在。 */
  disk: IndexDiskSignature | null
}

interface PendingIndexFlush {
  indexPath: string
  data: AgentSessionsIndex
  /** 首次挂起时的磁盘基线，用于写入前检测外部改写。 */
  baseline: IndexDiskSignature | null
  firstScheduledAt: number
  timer: ReturnType<typeof setTimeout> | null
}

/** 写盘合批窗口：减少多子代理生命周期内反复整份写入的同步阻塞。 */
const INDEX_WRITE_DEBOUNCE_MS = 80
const INDEX_WRITE_MAX_WAIT_MS = 240

let indexCache: IndexCacheEntry | null = null
let pendingIndexFlush: PendingIndexFlush | null = null

function readIndexDiskSignature(indexPath: string): IndexDiskSignature | null {
  try {
    const stat = statSync(indexPath)
    return { mtimeMs: stat.mtimeMs, size: stat.size }
  } catch {
    return null
  }
}

function isSameDiskSignature(
  a: IndexDiskSignature | null,
  b: IndexDiskSignature | null,
): boolean {
  if (a === null || b === null) return a === b
  return a.mtimeMs === b.mtimeMs && a.size === b.size
}

/** 按当前索引文件状态记录缓存；stat 失败时丢弃缓存而不是保留可疑数据。 */
function cacheIndex(indexPath: string, data: AgentSessionsIndex): void {
  indexCache = { indexPath, data, disk: readIndexDiskSignature(indexPath) }
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  // 定时器不应阻止测试或主进程退出。
  const maybeUnref = timer as unknown as { unref?: () => void }
  maybeUnref.unref?.()
}

function discardPendingIndexFlush(): void {
  if (pendingIndexFlush?.timer) clearTimeout(pendingIndexFlush.timer)
  pendingIndexFlush = null
}

/**
 * 读取会话索引文件
 */
function readIndex(): AgentSessionsIndex {
  const indexPath = getAgentSessionsIndexPath()

  // 索引路径切换（测试隔离/数据根切换）：旧路径的挂起数据不再属于当前路径。
  if (pendingIndexFlush && pendingIndexFlush.indexPath !== indexPath) {
    discardPendingIndexFlush()
  }

  const cache = indexCache
  if (cache && cache.indexPath === indexPath) {
    const disk = readIndexDiskSignature(indexPath)
    if (isSameDiskSignature(cache.disk, disk)) {
      return cache.data
    }
    // 磁盘与缓存基线不一致：外部改写或文件被删除/替换，以磁盘为准并放弃挂起写。
    if (pendingIndexFlush && pendingIndexFlush.indexPath === indexPath) {
      discardPendingIndexFlush()
    }
    indexCache = null
  }

  const data = readJsonFileSafe<AgentSessionsIndex>(indexPath)
  if (data) {
    const permissionModeMigrated = migrateLegacyPermissionMode(data)
    const thinkingDefaultMigrated = migrateLegacyOpenAIThinkingDefault(data)
    const retiredClaudeRuntimeMigrated = migrateRetiredClaudeRuntime(data)
    if (permissionModeMigrated || thinkingDefaultMigrated || retiredClaudeRuntimeMigrated || data.version < INDEX_VERSION) {
      data.version = INDEX_VERSION
      // writeIndex 会把迁移结果挂起到合批队列并立即更新内存权威状态。
      writeIndex(data)
      if (permissionModeMigrated) {
        console.log('[Agent 会话] 已迁移历史权限模式 auto → bypassPermissions')
      }
      if (thinkingDefaultMigrated) {
        console.log('[Agent 会话] 已将历史 OpenAI 会话的思考深度默认值升级为高')
      }
      if (retiredClaudeRuntimeMigrated) {
        console.log('[Agent 会话] 已将历史 Claude 会话迁移为 Pi transcript-only 会话')
      }
    } else {
      cacheIndex(indexPath, data)
    }
    return data
  }
  return {
    version: INDEX_VERSION,
    sessions: [],
    openAIThinkingDefaultEnabledMigrationCompleted: true,
  }
}

/**
 * 写入会话索引（合批）：内存缓存立即权威，磁盘写入按 debounce + max wait 合并。
 *
 * 原子写与 .bak 语义由 writeJsonFileAtomic 承担；真正的同步落盘发生在定时器触发、
 * 显式 flush 或进程退出前。
 */
function writeIndex(index: AgentSessionsIndex): void {
  const indexPath = getAgentSessionsIndexPath()

  // 路径切换后旧路径挂起数据直接丢弃，避免测试或数据根切换时写旧路径。
  if (pendingIndexFlush && pendingIndexFlush.indexPath !== indexPath) {
    discardPendingIndexFlush()
  }

  const baseline = indexCache && indexCache.indexPath === indexPath
    ? indexCache.disk
    : readIndexDiskSignature(indexPath)
  indexCache = { indexPath, data: index, disk: baseline }

  const now = Date.now()
  const existing = pendingIndexFlush
  const pending: PendingIndexFlush = existing ?? {
    indexPath,
    data: index,
    baseline,
    firstScheduledAt: now,
    timer: null,
  }
  if (existing?.timer) clearTimeout(existing.timer)
  pending.indexPath = indexPath
  pending.data = index
  pending.baseline = existing ? existing.baseline : baseline
  const dueAt = existing
    ? Math.min(now + INDEX_WRITE_DEBOUNCE_MS, existing.firstScheduledAt + INDEX_WRITE_MAX_WAIT_MS)
    : now + INDEX_WRITE_DEBOUNCE_MS
  const timer = setTimeout(() => {
    if (pendingIndexFlush !== pending) return
    // 定时器触发时若路径已切换，直接丢弃，不写旧路径。
    if (getAgentSessionsIndexPath() !== pending.indexPath) {
      discardPendingIndexFlush()
      return
    }
    try {
      flushPendingIndexSyncInternal()
    } catch (error) {
      console.error('[Agent 会话] 写入索引文件失败:', error)
    }
  }, Math.max(0, dueAt - now))
  unrefTimer(timer)
  pending.timer = timer
  pendingIndexFlush = pending
}

/**
 * 同步落盘当前挂起的索引写入；若期间磁盘被外部改写则放弃挂起数据。
 * 调用方负责处理异常与日志。
 */
function flushPendingIndexSyncInternal(): void {
  const pending = pendingIndexFlush
  if (!pending) return

  if (pending.timer) {
    clearTimeout(pending.timer)
    pending.timer = null
  }
  pendingIndexFlush = null

  // 写入前再次校验基线：外部改写优先，避免用旧内存覆盖外部内容。
  const diskNow = readIndexDiskSignature(pending.indexPath)
  if (!isSameDiskSignature(pending.baseline, diskNow)) {
    if (indexCache?.indexPath === pending.indexPath) indexCache = null
    return
  }

  try {
    // 索引文件体积大、活跃期每 240ms 重写一次且无需人读，紧凑 JSON 可减半写盘量。
    writeJsonFileAtomic(pending.indexPath, pending.data, false, true)
  } catch (error) {
    // 写失败时恢复挂起状态，等待后续写入或显式 flush 重试。
    pendingIndexFlush = pending
    throw error
  }

  if (getAgentSessionsIndexPath() === pending.indexPath) {
    indexCache = {
      indexPath: pending.indexPath,
      data: pending.data,
      disk: readIndexDiskSignature(pending.indexPath),
    }
  }
}

/**
 * 立即同步落盘挂起的会话索引写入（供退出前与测试使用）。
 *
 * 索引路径已切换时丢弃旧路径挂起数据，不写入旧路径或新路径，避免跨测试/数据根污染。
 */
export function flushAgentSessionIndexSync(): void {
  const pending = pendingIndexFlush
  if (!pending) return
  if (getAgentSessionsIndexPath() !== pending.indexPath) {
    discardPendingIndexFlush()
    return
  }
  try {
    flushPendingIndexSyncInternal()
  } catch (error) {
    console.error('[Agent 会话] 写入索引文件失败:', error)
    throw new Error('写入 Agent 会话索引失败')
  }
}

/** 按最近更新时间排序会话副本，避免修改索引数组本身。 */
function sortSessionsByUpdatedAtDesc(sessions: AgentSessionMeta[]): AgentSessionMeta[] {
  return [...sessions].sort((a, b) => b.updatedAt - a.updatedAt)
}

/** 获取所有会话（按 updatedAt 降序） */
export function listAgentSessions(): AgentSessionMeta[] {
  const index = readIndex()
  return sortSessionsByUpdatedAtDesc(index.sessions)
}

/** 获取未归档会话，供侧栏 active 视图按需读取。 */
export function listActiveAgentSessions(): AgentSessionMeta[] {
  const index = readIndex()
  return sortSessionsByUpdatedAtDesc(index.sessions.filter((session) => !session.archived && !session.memoryDreamMode))
}

/** 获取归档会话，只有用户进入归档视图时才调用。 */
export function listArchivedAgentSessions(): AgentSessionMeta[] {
  const index = readIndex()
  return sortSessionsByUpdatedAtDesc(index.sessions.filter((session) => session.archived && !session.isDraft && !session.memoryDreamMode))
}

/** 获取归档数量，不把归档会话元数据传到 renderer。 */
export function countArchivedAgentSessions(): number {
  const index = readIndex()
  return index.sessions.reduce((count, session) => count + (session.archived && !session.isDraft && !session.memoryDreamMode ? 1 : 0), 0)
}

/**
 * 获取单个会话的元数据
 */
export function getAgentSessionMeta(id: string): AgentSessionMeta | undefined {
  const index = readIndex()
  return index.sessions.find((s) => s.id === id)
}

/** 缺少标记的存量会话必须保持升级前的私有 workbench cwd。 */
export function getAgentCwdMode(meta?: Pick<AgentSessionMeta, 'agentCwdMode'>): AgentCwdMode {
  return meta?.agentCwdMode ?? 'session'
}

/** 只接受仍存在的绝对目录；Git 归属校验由调用主进程在启动 Agent 前完成。 */
export function getActiveWorktreePath(
  meta?: Pick<AgentSessionMeta, 'activeWorktree'>,
): string | undefined {
  const activeWorktree = meta?.activeWorktree
  if (!activeWorktree?.path || !isAbsolute(activeWorktree.path)) return undefined
  try {
    return statSync(activeWorktree.path).isDirectory() ? activeWorktree.path : undefined
  } catch {
    return undefined
  }
}

function isExistingDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

/** 缺少标记的历史会话继续使用 `.context/`，避免失效的计划和工具历史路径。 */
export function getSessionWorkbenchLayout(
  meta?: Pick<AgentSessionMeta, 'sessionWorkbenchLayout'>,
): SessionWorkbenchLayout {
  return meta?.sessionWorkbenchLayout ?? 'legacy-context'
}

/** Agent 运行 cwd 与 Proma 会话 sidecar 工作台目录解析。 */
export function resolveAgentCwd(
  workspace: Pick<AgentWorkspace, 'slug'> | undefined,
  sessionId: string,
  agentCwdMode?: AgentCwdMode,
  activeWorktree?: AgentActiveWorktree,
): string | undefined {
  if (!workspace) return undefined
  const meta = getAgentSessionMeta(sessionId)
  const effectiveWorktree = activeWorktree ?? meta?.activeWorktree
  // 显式传入但尚未写入日志时补一条，保证「选择后立即生效」与日志一致。
  const history = effectiveWorktree && !isCurrentCheckout(meta?.checkoutHistory, effectiveWorktree.path)
    ? appendCheckoutEntry(meta?.checkoutHistory, checkoutFromActiveWorktree(effectiveWorktree))
    : meta?.checkoutHistory
  const checkout = resolveSessionCheckout({
    history,
    activeWorktree: effectiveWorktree,
    agentCwdMode: getAgentCwdMode({ agentCwdMode: agentCwdMode ?? meta?.agentCwdMode }),
    projectPath: getProjectFilesPath(workspace.slug),
    workbenchPath: getAgentSessionWorkspacePath(workspace.slug, sessionId),
    isDirectory: isExistingDirectory,
  })
  return checkout?.path
}

/** 按指定工作区与会话计算默认检出（项目根或会话工作台）。 */
function defaultCheckoutForWorkspace(
  workspace: Pick<AgentWorkspace, 'slug'>,
  sessionId: string,
  agentCwdMode: AgentCwdMode,
): SessionCheckoutEntry | null {
  return defaultCheckout(
    agentCwdMode,
    getProjectFilesPath(workspace.slug),
    getAgentSessionWorkspacePath(workspace.slug, sessionId),
  )
}

/**
 * 清除活动 worktree 时要写入的元数据。
 *
 * 只清 `activeWorktree` 不够：检出历史末尾仍是旧 worktree，目录尚未删除时
 * `resolveSessionCheckout` 会继续从历史里选中它，出现「界面已清除、cwd 未变」。
 * 这里把默认检出追加到历史末尾，保证解析回到项目根或会话工作台。
 */
export function buildWorktreeClearUpdates(
  meta: AgentSessionMeta,
): Pick<AgentSessionMeta, 'activeWorktree' | 'checkoutHistory'> {
  const workspace = meta.workspaceId ? getAgentWorkspace(meta.workspaceId) : undefined
  if (!workspace) return { activeWorktree: undefined, checkoutHistory: meta.checkoutHistory }
  const fallback = defaultCheckoutForWorkspace(workspace, meta.id, getAgentCwdMode(meta))
  return {
    activeWorktree: undefined,
    checkoutHistory: fallback ? appendCheckoutEntry(meta.checkoutHistory, fallback) : meta.checkoutHistory,
  }
}

/** 会话检出日志的只读快照；供「恢复已删除的 worktree」入口展示。 */
export function getSessionCheckoutHistory(sessionId: string): SessionCheckoutEntry[] {
  return getAgentSessionMeta(sessionId)?.checkoutHistory ?? []
}

function resolveAgentWorkbenchDir(
  workspace: Pick<AgentWorkspace, 'slug' | 'projectRootPath'> | undefined,
  sessionId: string,
): string | undefined {
  if (!workspace) return undefined
  return getAgentSessionWorkspacePath(workspace.slug, sessionId)
}

const DEFAULT_AGENT_SESSION_TITLE = '新 Agent 会话'
const DEFAULT_STEWARD_SESSION_TITLE = '新智能会话'

/** 判断标题是否仍为未自动更名的默认标题。 */
export function isDefaultAgentSessionTitle(title: string | undefined): boolean {
  return title === DEFAULT_AGENT_SESSION_TITLE || title === DEFAULT_STEWARD_SESSION_TITLE
}

/**
 * 创建新会话
 */
export function createAgentSession(
  title?: string,
  channelId?: string,
  workspaceId?: string,
  modelId?: string,
  agentCwdMode?: AgentCwdMode,
  sessionWorkbenchLayout?: SessionWorkbenchLayout,
  isDraft?: boolean,
): AgentSessionMeta {
  const index = readIndex()
  const now = Date.now()
  const ws = workspaceId ? getAgentWorkspace(workspaceId) : undefined
  const defaultTitle = ws?.kind === 'steward'
    ? DEFAULT_STEWARD_SESSION_TITLE
    : DEFAULT_AGENT_SESSION_TITLE

  const settings = getSettings()
  const defaultThinkingLevel = settings.defaultOpenAIThinkingLevel
    ?? resolvePiThinkingLevel(settings, undefined, 'openai-codex')
  const meta: AgentSessionMeta = {
    id: randomUUID(),
    title: title || defaultTitle,
    channelId,
    modelId,
    workspaceId,
    agentCwdMode: workspaceId ? agentCwdMode ?? 'project' : undefined,
    sessionWorkbenchLayout: workspaceId ? sessionWorkbenchLayout ?? 'root' : undefined,
    // 仅由会话入口显式创建的临时输入会话设置；必须跨重启保留。
    isDraft: isDraft || undefined,
    // 新会话继承已持久化的全局思考偏好，之后仍可按会话单独调整。
    reasoningLevel: defaultThinkingLevel,
    createdAt: now,
    updatedAt: now,
  }

  index.sessions.push(meta)
  writeIndex(index)

  // 确保消息目录存在
  getAgentSessionsDir()

  // 若有工作区，创建 session 级别子文件夹和 Proma 工作台目录。
  if (ws) {
    // sessionDir 已由 getAgentSessionWorkspacePath 创建。新会话将私有资料直接
    // 放在 workbench 根；计划和附件目录按需创建，避免每个会话都有空 `.context/`。
    getAgentSessionWorkspacePath(ws.slug, meta.id)
  }

  console.log(`[Agent 会话] 已创建会话: ${meta.title} (${meta.id})`)
  return meta
}

/**
 * 以源会话的会话级设定为模板创建空会话。
 *
 * 「从此处重新问」在首条 user 消息上没有 Pi 锚点，只能新建空会话；但同一个入口在
 * 有锚点时走 `forkAgentSession`，会继承源会话的人设、委派策略、cwd 模式与工作台布局
 * （见 forkAgentSession 中的继承逻辑）。为了让两个入口表现一致，新建路径也必须继承
 * 这些设置，否则同一操作会因为消息位置不同而产生不同的会话形态。
 *
 * 未显式传入的参数一律沿用源会话（标题带 `(重新问)` 后缀与 fork 语义对齐）。
 */
export function createAgentSessionLikeSource(
  sourceSessionId: string,
  title?: string,
  channelId?: string,
  workspaceId?: string,
  modelId?: string,
): AgentSessionMeta {
  const source = getAgentSessionMeta(sourceSessionId)
  if (!source) throw new Error('Agent 会话不存在')

  const targetWorkspaceId = workspaceId ?? source.workspaceId
  // cwd 模式与工作台布局只在有工作区时生效，直接沿用源会话已解析的取值。
  const cwdMode = source.workspaceId ? getAgentCwdMode(source) : undefined
  const workbenchLayout = source.workspaceId ? getSessionWorkbenchLayout(source) : undefined
  const meta = createAgentSession(
    title ?? `${source.title} (重新问)`,
    channelId ?? source.channelId,
    targetWorkspaceId,
    modelId ?? source.modelId,
    cwdMode,
    workbenchLayout,
  )

  // 人设与委派策略是会话级用户设定：fork 会继承，新建分支也必须继承。
  const inheritedSettings = {
    ...(source.personaId ? { personaId: source.personaId } : {}),
    ...(source.delegationPolicy ? { delegationPolicy: source.delegationPolicy } : {}),
  }
  if (Object.keys(inheritedSettings).length === 0) return meta

  updateAgentSessionMeta(meta.id, inheritedSettings)
  // 返回给 renderer 的 meta 也要带上继承字段，避免侧栏/输入框读到旧值。
  Object.assign(meta, inheritedSettings)
  return meta
}

/**
 * 读取会话的所有消息
 */
export function getAgentSessionMessages(id: string): AgentMessage[] {
  const filePath = getAgentSessionMessagesPath(id)

  if (!existsSync(filePath)) {
    return []
  }

  try {
    const raw = readFileSync(filePath, 'utf-8')
    const lines = raw.split('\n').filter((line) => line.trim())
    return parseJsonlLenient<AgentMessage>(lines, `读取会话消息 (${id})`)
  } catch (error) {
    console.error(`[Agent 会话] 读取消息失败 (${id}):`, error)
    return []
  }
}


/** 单条 SDKMessage 序列化后最大长度（UTF-16 code units，超出则截断内容） */
export const MAX_SDK_MESSAGE_LENGTH = 256 * 1024 // ~256K chars
/** 截断后保留的预览文本长度 */
const TRUNCATED_PREVIEW_LENGTH = 2000

/**
 * 追加 SDKMessage 到会话的 JSONL 文件（Phase 4 新持久化格式）
 *
 * 每条 SDKMessage 单独一行 JSON。读取时通过 `type` 字段区分新旧格式。
 * 超过 256K chars 的消息会被自动截断以防止存储膨胀。
 */
export function appendSDKMessages(id: string, messages: SDKMessage[]): void {
  if (messages.length === 0) return
  // `appendFileSync` creates a missing file. Do not let late runtime output
  // recreate a transcript after DELETE_SESSION removed its metadata/files.
  if (isAgentSessionDeleting(id) || !getAgentSessionMeta(id)) return

  const filePath = getAgentSessionMessagesPath(id)

  try {
    // 整批只做一次同步追写：逐条 appendFileSync 会为每条消息各做一次 open/write/close，
    // 一轮输出常见几十条消息，在多 Agent 并发下会持续阶段性阻塞主进程，
    // 进而延迟键盘事件的 IPC 转发（表现为 renderer 内无长任务但输入延迟高）。
    let payload = ''
    for (const message of messages) {
      payload += serializeSDKMessageForStorage(message) + '\n'
    }
    appendFileSync(filePath, payload, 'utf-8')
    // 写时增量索引：标记脏会话，后台 500ms 防抖后只同步该会话
    markTranscriptSessionDirty(id)
    // 追加只扩展文件尾部：保留缓存里已解析的前缀，下一次读取在 size 增大且前缀指纹
    // 一致时只解析新增尾部完整行并合并；截断/回写/外部改写/末行不完整会自动回退全量解析。
    // 不能在这里硬失效：每轮对话结束都会追加，硬失效会让长会话每轮都重解析整份 JSONL。
  } catch (error) {
    // 追写可能已部分落盘，失败后保守失效缓存，下一次读取全量重建。
    invalidateSdkMessagesCache(filePath)
    console.error(`[Agent 会话] 追加 SDKMessage 失败 (${id}):`, error)
    throw new Error('追加 SDKMessage 失败')
  }
}

/** 可遍历的 JSON 对象形状（sanitize 内部只按字段名读写，不依赖具体 SDK 类型） */
type JsonRecord = Record<string, unknown>

function isJsonRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 读取 image 块内嵌的 base64 数据长度。
 * Pi 运行时把 base64 直接写在块顶层 `data`；Anthropic 形状放在 `source.data`。
 * 两种形状都不含数据时返回 undefined（视为无需剥离）。
 */
function getImageDataLength(block: JsonRecord): number | undefined {
  if (typeof block.data === 'string') return block.data.length
  if (isJsonRecord(block.source) && typeof block.source.data === 'string') {
    return block.source.data.length
  }
  return undefined
}

/** 把 image 块替换为紧凑占位，只保留原始长度与 MIME 类型等非 base64 元数据。 */
function createTruncatedImagePlaceholder(block: JsonRecord, originalLength: number): JsonRecord {
  const mimeType = typeof block.mimeType === 'string'
    ? block.mimeType
    : isJsonRecord(block.source) && typeof block.source.media_type === 'string'
      ? block.source.media_type
      : undefined
  return {
    type: 'image',
    _truncated: true,
    _originalLength: originalLength,
    ...(mimeType ? { mimeType } : {}),
  }
}

/** 超长文本截断为预览；未超过阈值时原样返回。 */
function truncateOversizedText(text: string, threshold: number, truncationNote: string): string {
  if (text.length <= threshold) return text
  return text.slice(0, TRUNCATED_PREVIEW_LENGTH) + truncationNote
}

/**
 * 截断超大 SDKMessage 的内容，保留元数据结构。
 * 处理三类膨胀源：超长 text block、超大 tool_result、内嵌 base64 图片。
 *
 * 导出供单测与一次性迁移脚本复用；调用方必须保持「序列化长度 > MAX_SDK_MESSAGE_LENGTH
 * 才裁剪」的触发语义（见 serializeSDKMessageForStorage）。
 */
export function sanitizeOversizedMessage(msg: SDKMessage, originalLength: number): SDKMessage {
  const truncationNote = `\n[内容已截断: 原始 ${(originalLength / 1024).toFixed(0)}K chars 超出存储限制]`
  const truncationThreshold = MAX_SDK_MESSAGE_LENGTH / 2

  const clone = JSON.parse(JSON.stringify(msg)) as JsonRecord
  const content: unknown = isJsonRecord(clone.message) ? clone.message.content : undefined
  if (Array.isArray(content)) {
    for (let i = 0; i < content.length; i++) {
      const block: unknown = content[i]
      if (!isJsonRecord(block)) continue

      // 顶层 image 块（如用户附图）：剥离 base64，保留占位
      if (block.type === 'image') {
        const dataLength = getImageDataLength(block)
        if (dataLength !== undefined) {
          content[i] = createTruncatedImagePlaceholder(block, dataLength)
        }
        continue
      }

      // 截断超长 text block
      if (block.type === 'text' && typeof block.text === 'string') {
        block.text = truncateOversizedText(block.text, truncationThreshold, truncationNote)
        continue
      }

      // 截断超大 tool_result
      if (block.type === 'tool_result') {
        if (typeof block.content === 'string') {
          block.content = truncateOversizedText(block.content, truncationThreshold, truncationNote)
        } else if (Array.isArray(block.content)) {
          block.content = block.content.map((item: unknown) => {
            if (!isJsonRecord(item)) return item
            // 剥离数组项里的 base64 图片（Pi 写在同一 tool_result 的 content 数组内）
            if (item.type === 'image') {
              const dataLength = getImageDataLength(item)
              return dataLength === undefined ? item : createTruncatedImagePlaceholder(item, dataLength)
            }
            // 截断数组项里超长的 text 内容
            if (item.type === 'text' && typeof item.text === 'string') {
              return { ...item, text: truncateOversizedText(item.text, truncationThreshold, truncationNote) }
            }
            return item
          })
        }
      }
    }
  }

  // 截断 error.message
  if (isJsonRecord(clone.error) && typeof clone.error.message === 'string') {
    clone.error.message = truncateOversizedText(clone.error.message, truncationThreshold, truncationNote)
  }

  return clone as unknown as SDKMessage
}

/**
 * SDKMessage 解析缓存上限。
 * 每个条目可能持有长会话的完整消息数组，必须有界避免主进程内存无限增长。
 */
const SDK_MESSAGES_CACHE_MAX = 16
/** 缓存总字节预算（按解析后消息体积估算记账），防止长会话数组累计占用数百 MB。 */
const SDK_MESSAGES_CACHE_MAX_TOTAL_BYTES = 64 * 1024 * 1024

/** 文件不存在时的稳定 revision；文件出现后 revision 会变化并触发重新读取。 */
const MISSING_SDK_MESSAGES_REVISION = 'missing'

/** 版本化读取的可选参数；缺省行为与旧接口完全一致（只返回 notModified 或完整快照）。 */
export interface SdkMessagesVersionedOptions {
  /** 调用方声明支持增量响应；为 true 且基线世代校验通过时才返回 delta。 */
  acceptDelta?: boolean
  /** 调用方对应 knownRevision 的服务器快照消息条数；与主进程世代不一致时回退完整快照。 */
  knownMessageCount?: number
}

/** 从世代列表解析调用方基线；条数不一致或未命中返回 undefined。 */
function findSeedGeneration(
  generations: SdkMessagesJsonlGeneration[],
  knownRevision: string,
  knownMessageCount: number | undefined,
): SdkMessagesJsonlGeneration | undefined {
  const match = generations.find((generation) => generation.revision === knownRevision)
  if (!match) return undefined
  if (knownMessageCount !== undefined && knownMessageCount !== match.messageCount) return undefined
  return match
}

/** 构造只携带基线之后追加尾部的增量响应。 */
function buildDeltaSdkMessagesResponse(
  revision: string,
  baseRevision: string,
  messages: SDKMessage[],
  base: SdkMessagesJsonlGeneration,
): AgentSdkMessagesResponse {
  const delta: AgentSdkMessagesDelta = {
    baseRevision,
    baseMessageCount: base.messageCount,
    totalMessageCount: messages.length,
  }
  return {
    revision,
    notModified: false,
    // 只复制新增尾部引用，不重新解析，也不序列化历史消息。
    messages: messages.slice(base.messageCount),
    delta,
  }
}

function parseStoredSdkMessageLines(lines: string[], id: string): SDKMessage[] {
  return parseJsonlLenient<unknown>(lines, `读取 SDKMessage (${id})`).map(normalizePersistedSDKMessage)
}

/**
 * 异步按字节解析会话 JSONL：切行与容错 JSON.parse 在 worker_threads 中执行，
 * 主线程仅复用同一份 normalizePersistedSDKMessage/convertLegacyMessage 做归一，
 * 保证 worker 路径与同步路径的解析规则一致。
 */
async function parseStoredSdkMessageBytesAsync(bytes: Buffer, id: string): Promise<SDKMessage[]> {
  const { records, errors } = await parseJsonlBytesLenientAsync(bytes)
  for (const error of errors) {
    console.warn(`[Agent 会话] 读取 SDKMessage (${id}) — JSONL 第 ${error.lineNumber} 行解析失败，已跳过:`, error.message)
  }
  return records.map(normalizePersistedSDKMessage)
}

const sdkMessagesCache = new SdkMessagesJsonlCache({
  maxEntries: SDK_MESSAGES_CACHE_MAX,
  maxTotalBytes: SDK_MESSAGES_CACHE_MAX_TOTAL_BYTES,
  parseLines: parseStoredSdkMessageLines,
  parseBytesAsync: parseStoredSdkMessageBytesAsync,
})

/** 会话消息文件被本进程改写或删除后调用，确保下一次读取不会命中旧缓存。 */
function invalidateSdkMessagesCache(filePath: string): void {
  sdkMessagesCache.invalidate(filePath)
}

/**
 * 读取会话的所有 SDKMessage（兼容旧 AgentMessage 格式）
 *
 * 旧格式（有 `role` 字段）会被转换为近似的 SDKMessage。
 * 新格式（有 `type` 字段）直接返回。
 *
 * 保留同步签名供主进程内部调用；解析结果按文件路径 + mtimeMs + size 缓存，
 * 追加后若前缀指纹一致则只解析新增尾部行并合并，外部改写等情况回退全量解析，
 * 缓存完全命中时不重复读盘与解析。
 */
export function getAgentSessionSDKMessages(id: string): SDKMessage[] {
  const filePath = getAgentSessionMessagesPath(id)

  let stats: Stats
  try {
    stats = statSync(filePath)
  } catch {
    invalidateSdkMessagesCache(filePath)
    return []
  }

  const cached = sdkMessagesCache.lookup(filePath, stats)
  if (cached) return cached

  try {
    return sdkMessagesCache.readSync(filePath, stats, id).messages
  } catch (error) {
    invalidateSdkMessagesCache(filePath)
    console.error(`[Agent 会话] 读取 SDKMessage 失败 (${id}):`, error)
    return []
  }
}

/**
 * 异步读取会话的所有 SDKMessage。
 *
 * IPC 路径使用：缓存未命中时通过 fs/promises 读盘，避免 readFileSync
 * 阻塞主进程事件循环；缓存命中时仅一次异步 stat。
 */
export async function getAgentSessionSDKMessagesAsync(id: string): Promise<SDKMessage[]> {
  return (await getAgentSessionSDKMessagesVersioned(id)).messages ?? []
}

/**
 * 版本化异步读取会话 SDKMessage。
 *
 * 当 knownRevision 与当前文件 revision 一致时返回 notModified 且不携带 messages；
 * 否则默认返回完整消息数组与最新 revision（文件不存在时 revision 为 missing）。
 * 仅在调用方显式传入 acceptDelta 且 knownRevision 仍处于缓存追加链的世代历史上时，
 * 才只返回基线之后的追加尾部并在响应中附带 delta；任何不满足条件的情况一律回退完整快照。
 */
export async function getAgentSessionSDKMessagesVersioned(
  id: string,
  knownRevision?: string,
  options?: SdkMessagesVersionedOptions,
): Promise<AgentSdkMessagesResponse> {
  const filePath = getAgentSessionMessagesPath(id)

  let stats: Stats
  try {
    stats = await stat(filePath)
  } catch {
    invalidateSdkMessagesCache(filePath)
    const revision = MISSING_SDK_MESSAGES_REVISION
    if (knownRevision === revision) {
      return { revision, notModified: true }
    }
    return { revision, notModified: false, messages: [] }
  }

  const revision = buildSdkMessagesFileRevision(stats)
  if (knownRevision && knownRevision === revision) {
    return { revision, notModified: true }
  }

  // 只有显式 acceptDelta 且基线是真实文件 revision 时才尝试增量；missing 基线无世代可言。
  const wantsDelta = options?.acceptDelta === true
    && typeof knownRevision === 'string'
    && knownRevision.length > 0
    && knownRevision !== MISSING_SDK_MESSAGES_REVISION
  const knownMessageCount = typeof options?.knownMessageCount === 'number'
    && Number.isInteger(options.knownMessageCount)
    && options.knownMessageCount >= 0
    ? options.knownMessageCount
    : undefined

  const cachedState = sdkMessagesCache.lookupState(filePath, stats)
  if (cachedState) {
    const base = wantsDelta
      ? findSeedGeneration(cachedState.generations, knownRevision!, knownMessageCount)
      : undefined
    if (base && base.messageCount <= cachedState.messages.length) {
      return buildDeltaSdkMessagesResponse(revision, knownRevision!, cachedState.messages, base)
    }
    return { revision, notModified: false, messages: cachedState.messages }
  }

  try {
    const { messages, baseGeneration } = await sdkMessagesCache.readAsync(filePath, stats, id, {
      revision,
      knownRevision: wantsDelta ? knownRevision : undefined,
      knownMessageCount: wantsDelta ? knownMessageCount : undefined,
    })
    if (baseGeneration && baseGeneration.messageCount <= messages.length) {
      return buildDeltaSdkMessagesResponse(revision, knownRevision!, messages, baseGeneration)
    }
    return { revision, notModified: false, messages }
  } catch (error) {
    console.error(`[Agent 会话] 异步读取 SDKMessage 失败 (${id}):`, error)
    invalidateSdkMessagesCache(filePath)
    return { revision, notModified: false, messages: [] }
  }
}

/**
 * 提取持久化 SDK 消息的纯文本正文。
 *
 * 正文在 `message.content`：可能是字符串（旧格式转换后的 user 消息），
 * 也可能是内容块数组（只取 text 块，tool_result / thinking 等忽略）。
 * 调用方自行按 `type` 过滤角色；无正文时返回空串。
 */
export function extractSdkMessageText(message: SDKMessage): string {
  const record = message as Record<string, unknown>
  const outer = record.message
  if (!outer || typeof outer !== 'object') return ''
  const content = (outer as Record<string, unknown>).content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const item = block as { type?: unknown; text?: unknown }
    if (item.type === 'text' && typeof item.text === 'string') parts.push(item.text)
  }
  return parts.join('\n')
}

/**
 * convertLegacyMessage 已迁移至 @proma/session-core（本文件从该包 import 使用）。
 */

/**
 * 从会话 JSONL 尾部读取最近的可展示消息。
 *
 * 不先把整个文件读入内存再 slice：按块从文件末尾倒读，累计到 limit+1 条
 * 符合条件（默认 assistant/user 且正文非空）的消息即停止，据此准确判断是否截断。
 * 大工具输出行跨块时只保留当前行前缀，内存上界为该行本身。
 */
interface TailSdkMessagePage {
  messages: SDKMessage[]
  /** 是否还有更早的可展示消息被省略。 */
  truncated: boolean
}

export function readTailSdkMessages(
  id: string,
  options: {
    limit: number
    /** 默认只接受 assistant/user 且文本非空的消息。 */
    accept?: (message: SDKMessage) => boolean
    chunkBytes?: number
  },
): TailSdkMessagePage {
  const filePath = getAgentSessionMessagesPath(id)
  const limit = Math.max(1, Math.trunc(options.limit))
  if (!existsSync(filePath)) return { messages: [], truncated: false }
  const accept = options.accept ?? ((message: SDKMessage) => {
    const record = message as Record<string, unknown>
    const role = record.type === 'assistant' ? 'assistant' : record.type === 'user' ? 'user' : undefined
    return (role === 'assistant' || role === 'user') && extractSdkMessageText(message).trim().length > 0
  })
  const chunkBytes = Math.max(4_096, options.chunkBytes ?? 64 * 1024)

  let fd: number | null = null
  try {
    const size = statSync(filePath).size
    if (size <= 0) return { messages: [], truncated: false }
    fd = openSync(filePath, 'r')
    let position = size
    let pending = ''
    const collected: SDKMessage[] = []
    let truncated = false

    while (position > 0) {
      let start = position - Math.min(chunkBytes, position)
      // 起点必须落在 UTF-8 字符边界：块边界落在中文字符中间时，直接 toString
      // 会在块首产生替换字符，进而污染跨块的 JSON 行。向前最多回退 3 个续字节。
      if (start > 0) {
        const probe = Buffer.alloc(1)
        while (start > 0) {
          readSync(fd, probe, 0, 1, start)
          if ((probe[0]! & 0xc0) !== 0x80) break
          start -= 1
        }
      }
      const length = position - start
      const buffer = Buffer.alloc(length)
      readSync(fd, buffer, 0, length, start)
      position = start
      // 拼接后按行切分；首段可能是半行，留到下一次迭代与更早的块拼接。
      const text = buffer.toString('utf-8') + pending
      const lines = text.split('\n')
      pending = position > 0 ? lines.shift() ?? '' : ''
      // 文件末尾可能没有换行：最后一段就是完整行；从后往前解析。
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        const line = lines[index]!.trim()
        if (!line) continue
        let parsed: unknown
        try {
          parsed = JSON.parse(line)
        } catch {
          continue
        }
        const message = normalizePersistedSDKMessage(parsed)
        if (!accept(message)) continue
        collected.push(message)
        if (collected.length > limit) {
          truncated = true
          break
        }
      }
      if (truncated) break
    }

    // 文件首行可能没有前导换行；position 归零后 pending 即第一行。
    if (!truncated && pending.trim()) {
      try {
        const message = normalizePersistedSDKMessage(JSON.parse(pending))
        if (accept(message)) collected.push(message)
      } catch { /* 半行或损坏行忽略 */ }
    }

    if (collected.length > limit) truncated = true
    return {
      messages: collected.slice(0, limit).reverse(),
      truncated,
    }
  } catch (error) {
    console.warn('[Agent 会话] 尾部读取消息失败:', error)
    return { messages: [], truncated: false }
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

/**
 * 更新会话元数据
 */
export function updateAgentSessionMeta(
  id: string,
  updates: Partial<Pick<AgentSessionMeta, 'title' | 'channelId' | 'modelId' | 'sdkSessionId' | 'piSessionFile' | 'piEntryBindings' | 'projectInstructionState' | 'codexFastMode' | 'liveCompact' | 'liveCompactFrozen' | 'liveCompactPreset' | 'liveCompactState' | 'reasoningLevel' | 'personaId' | 'delegationPolicy' | 'openAIThinkingLevel' | 'workspaceId' | 'activeWorktree' | 'checkoutHistory' | 'changeRequests' | 'pullRequest' | 'pinned' | 'starred' | 'archived' | 'isDraft' | 'attachedDirectories' | 'attachedFiles' | 'forkSourceDir' | 'explorationParentSessionId' | 'explorationSourceMessageId' | 'explorationSourceLabel' | 'explorationTitleInitializedAt' | 'stoppedByUser' | 'permissionMode' | 'completedButUnconfirmed' | 'sourceAutomationId' | 'sourceStewardAssignmentId' | 'automationGraduated' | 'parentSessionId' | 'rootSessionId' | 'sourceDelegationId' | 'delegationRole' | 'delegationAgentName' | 'delegationStatus' | 'delegationDepth' | 'delegationGoal' | 'memoryDreamMode'>>,
): AgentSessionMeta {
  const index = readIndex()
  const idx = index.sessions.findIndex((s) => s.id === id)

  if (idx === -1) {
    throw new Error(`Agent 会话不存在: ${id}`)
  }

  const existing = index.sessions[idx]!
  const updateKeys = Object.keys(updates)
  // 星标只是侧栏的视觉标记，不应改变会话的新鲜度或归档状态。
  const isStarredOnly = updateKeys.every((key) => key === 'starred')
  // PR 状态与检出日志是后台元数据：更新它们不能让会话在侧栏里跳到最前。
  const isBackgroundMetadataOnly = updateKeys.length > 0 && updateKeys.every((key) => (
    key === 'changeRequests' || key === 'pullRequest' || key === 'checkoutHistory' || key === 'projectInstructionState' || key === 'liveCompactState'
  ))
  // 仅后台元数据且值完全一致时无需更新：保持归档、updatedAt 等语义不变，同时跳过一次整索引写盘。
  if (isBackgroundMetadataOnly) {
    const existingRecord = existing as unknown as Record<string, unknown>
    const updatesRecord = updates as unknown as Record<string, unknown>
    const unchanged = updateKeys.every((key) => isDeepStrictEqual(existingRecord[key], updatesRecord[key]))
    if (unchanged) return existing
  }
  // 非手动归档操作时，若会话已归档则自动恢复为活跃。
  // 仅更新 stoppedByUser / starred / PR 状态等后台元数据不触发解归档。
  const isStoppedByUserOnly = updateKeys.every((key) => key === 'stoppedByUser')
  const autoUnarchive = existing.archived
    && !('archived' in updates)
    && !isStoppedByUserOnly
    && !isStarredOnly
    && !isBackgroundMetadataOnly
  const updated: AgentSessionMeta = {
    ...existing,
    ...updates,
    ...(autoUnarchive ? { archived: false } : {}),
    updatedAt: isStarredOnly || isBackgroundMetadataOnly ? existing.updatedAt : Date.now(),
  }

  index.sessions[idx] = updated
  writeIndex(index)

  // 标题、归档状态或归属工作区变更时同步刷新全文索引，不触发查询期 stat 风暴
  if (updateKeys.some((key) => key === 'title' || key === 'archived' || key === 'workspaceId')) {
    markTranscriptSessionDirty(id)
  }

  console.log(`[Agent 会话] 已更新会话: ${updated.title} (${updated.id})`)
  return updated
}

/**
 * 删除会话。
 *
 * 默认保持完整清理语义（含 Proma 工作区下的会话目录）；传入
 * `{ deleteSessionData: false }` 时保留该目录与文件，供删除弹窗默认不勾选时使用。
 */
export function deleteAgentSession(id: string, options?: DeleteAgentSessionOptions): void {
  const index = readIndex()
  const idx = index.sessions.findIndex((s) => s.id === id)

  if (idx === -1) {
    console.warn(`[Agent 会话] 会话不存在，跳过删除: ${id}`)
    return
  }

  const removed = index.sessions.splice(idx, 1)[0]!
  writeIndex(index)
  // 标记脏会话，让派生全文索引在后台移除已删除会话的片段
  markTranscriptSessionDirty(id)

  // 删除消息文件
  const filePath = getAgentSessionMessagesPath(id)
  if (existsSync(filePath)) {
    try {
      unlinkSync(filePath)
    } catch (error) {
      console.warn(`[Agent 会话] 删除消息文件失败 (${id}):`, error)
    }
  }
  invalidateSdkMessagesCache(filePath)

  // Live Compact 存档随会话一起清：否则 Pi artifact 保留会让 sidecar 永远悬空。
  removeLiveCompactSidecar(removed.piSessionFile)

  // 协同模式共享看板持久化文件随会话一起清理。
  clearCollaborationBoard(id)

  // 外部 API 会话级 Token 随会话一起清理，避免孤儿 Key 残留。
  try {
    const removedTokens = removeTokensForDeletedSession(id)
    if (removedTokens > 0) {
      console.log(`[Agent 会话] 已清理关联的外部 API Key (${removedTokens} 个): ${id}`)
    }
  } catch (error) {
    // 写盘失败时残留的孤儿 Key 会在下次应用启动的 sweepOrphanSessionApiTokens 中按现存会话清单回收。
    console.warn(`[Agent 会话] 清理关联外部 API Key 失败 (${id}):`, error)
  }

  // 清理 session 工作目录（仅在需要清理会话数据时；默认保留由调用方显式控制）
  if (options?.deleteSessionData !== false && removed.workspaceId) {
    const ws = getAgentWorkspace(removed.workspaceId)
    if (ws) {
      try {
        const sessionDir = resolveAgentSessionWorkspacePath(ws.slug, id)
        if (existsSync(sessionDir)) {
          rmSyncWithRetry(sessionDir, { recursive: true, force: true })
          console.log(`[Agent 会话] 已清理 session 工作目录: ${sessionDir}`)
        }
      } catch (error) {
        console.warn(`[Agent 会话] 清理 session 工作目录失败 (${id}):`, error)
      }
    }
  }

  console.log(`[Agent 会话] 已删除会话: ${removed.title} (${removed.id})`)

}

/**
 * 删除 Live Compact 的 sidecar 存档（`<piSessionFile>.spine.jsonl`）。
 *
 * 现状：Pi session artifact 本身不随会话删除（只删 Proma 消息文件与可选的 session 工作目录），
 * 所以这里只清 Proma 自己写在 artifact 旁边的存档文件，不动 artifact。
 * 存档是可选衍生物：不存在就跳过，删除失败只告警，不影响会话删除主流程。
 */
function removeLiveCompactSidecar(piSessionFile: string | undefined): void {
  if (!piSessionFile) return
  const sidecar = `${piSessionFile}.spine.jsonl`
  if (!existsSync(sidecar)) return
  try {
    unlinkSync(sidecar)
  } catch (error) {
    console.warn(`[Agent 会话] 删除 Live Compact sidecar 失败: ${sidecar}`, error)
  }
}

/**
 * 收集会话及其全部委派子会话。
 */
/** 收集会话及其全部委派子会话（按 sourceDelegationId + parent/root 关系递归）。 */
export function collectSessionTreeIds(sessions: AgentSessionMeta[], sessionId: string): Set<string> {
  const ids = new Set<string>([sessionId])
  let changed = true

  while (changed) {
    changed = false
    for (const session of sessions) {
      if (ids.has(session.id)) continue
      // 仅收集协作委派子会话。parent/root 负责维护树结构，sourceDelegationId 负责限定来源。
      if (!session.sourceDelegationId) continue
      if (session.parentSessionId && ids.has(session.parentSessionId)) {
        ids.add(session.id)
        changed = true
        continue
      }
      if (session.rootSessionId === sessionId) {
        ids.add(session.id)
        changed = true
      }
    }
  }

  return ids
}

/** 返回指定会话的全部委派子会话 ID（不含会话自身）。 */
export function listDelegatedDescendantSessionIds(sessionId: string): string[] {
  const index = readIndex()
  const ids = collectSessionTreeIds(index.sessions, sessionId)
  ids.delete(sessionId)
  return [...ids]
}

function moveSessionWorkspaceDir(session: AgentSessionMeta, targetWorkspaceSlug: string): void {
  if (!session.workspaceId) return

  const sourceWs = getAgentWorkspace(session.workspaceId)
  if (!sourceWs || sourceWs.slug === targetWorkspaceSlug) return

  const srcDir = join(getAgentWorkspacePath(sourceWs.slug), session.id)
  if (!existsSync(srcDir)) return

  const destDir = join(getAgentWorkspacePath(targetWorkspaceSlug), session.id)
  // 清理已存在的目标目录，防止 renameSync 抛出 ENOTEMPTY/EEXIST。
  if (existsSync(destDir)) {
    try {
      const contents = readdirSync(destDir)
      rmSyncWithRetry(destDir, { recursive: true, force: true })
      const reason = contents.length === 0 ? '空目标目录' : '非空目标目录（以源目录为准）'
      console.log(`[Agent 会话] 已清理${reason}: ${destDir}`)
    } catch (cleanupError) {
      console.warn('[Agent 会话] 清理目标目录失败，跳过目录迁移:', cleanupError)
      throw cleanupError
    }
  }

  // renameWithRetry：优先 renameSync（原子），跨设备或句柄占用时自动降级 cpSync + rmSyncWithRetry。
  renameWithRetry(srcDir, destDir)
  console.log(`[Agent 会话] 已移动工作目录: ${srcDir} → ${destDir}`)
}

/**
 * 迁移 Agent 会话到另一个工作区
 *
 * 操作步骤：
 * 1. 验证会话和目标工作区存在
 * 2. 收集目标会话及其委派子会话
 * 3. 移动会话工作目录到目标工作区
 * 4. 更新元数据，并清空与旧 cwd 绑定的 Pi artifact / entry bindings
 * 5. JSONL 消息文件保持原位（全局目录）
 */
export function moveSessionToWorkspace(sessionId: string, targetWorkspaceId: string): AgentSessionMeta {
  const index = readIndex()
  const idx = index.sessions.findIndex((s) => s.id === sessionId)
  if (idx === -1) {
    throw new Error(`Agent 会话不存在: ${sessionId}`)
  }

  const session = index.sessions[idx]!

  const targetWs = getAgentWorkspace(targetWorkspaceId)
  if (!targetWs) {
    throw new Error(`目标项目不存在: ${targetWorkspaceId}`)
  }

  const sessionTreeIds = collectSessionTreeIds(index.sessions, sessionId)
  const sessionsToMove = index.sessions.filter((item) => sessionTreeIds.has(item.id) && item.workspaceId !== targetWorkspaceId)
  if (sessionsToMove.length === 0) return session

  const now = Date.now()
  let updatedRoot = session
  let movedCount = 0

  for (let i = 0; i < index.sessions.length; i++) {
    const current = index.sessions[i]!
    if (!sessionTreeIds.has(current.id) || current.workspaceId === targetWorkspaceId) continue

    moveSessionWorkspaceDir(current, targetWs.slug)
    // 确保目标工作区下有 session 目录。
    getAgentSessionWorkspacePath(targetWs.slug, current.id)

    const fallbackCheckout = defaultCheckoutForWorkspace(targetWs, current.id, getAgentCwdMode(current))
    const updated: AgentSessionMeta = {
      ...current,
      workspaceId: targetWorkspaceId,
      // Pi artifact 与 entry bindings 都以原 cwd 为根；跨工作区复用会造成错误 resume/fork/rewind。
      sdkSessionId: undefined,
      piSessionFile: undefined,
      piEntryBindings: undefined,
      // 已切换到另一项目，不能沿用旧项目授权下选择的 worktree。
      activeWorktree: undefined,
      // 旧检出历史同样指向旧项目 worktree；目录仍在时会让 cwd 解析回旧项目。
      // 迁移后只保留新工作区的默认检出，保证工作区隔离。
      checkoutHistory: fallbackCheckout ? [fallbackCheckout] : undefined,
      updatedAt: now,
    }
    index.sessions[i] = updated
    writeIndex(index)
    movedCount++
    if (current.id === sessionId) {
      updatedRoot = updated
    }
  }

  console.log(`[Agent 会话] 已迁移会话及子会话到工作区: ${updatedRoot.title}（${movedCount} 个）→ ${targetWs.name}`)
  return updatedRoot
}

/**
 * 分叉 Pi Agent 会话。
 *
 * 退役 Claude transcript 仅可阅读，不能映射为 Pi session artifact 后续执行。
 */
export async function forkAgentSession(input: ForkSessionInput): Promise<AgentSessionMeta> {
  const sourceMeta = getAgentSessionMeta(input.sessionId)
  if (!sourceMeta) throw new Error(`源 Agent 会话不存在: ${input.sessionId}`)
  if (sourceMeta.legacyTranscript) {
    throw new Error('历史 Claude transcript 为只读，不能分叉；请新建 Pi 会话继续')
  }
  return forkPiAgentSession(sourceMeta, input)
}

/** 打开单源会话树；旧 Pi JSONL 先只读升级为同目录 .proma-v2.jsonl，绝不修改源文件。 */
function openKernelSessionStore(filePath: string, cwd: string): SessionTreeStore {
  if (!isLegacyPiSessionFile(filePath)) return SessionTreeStore.open(filePath)
  const upgradedPath = filePath.replace(/\.jsonl$/i, '') + '.proma-v2.jsonl'
  if (existsSync(upgradedPath)) return SessionTreeStore.open(upgradedPath)
  return readLegacyPiSession(filePath).exportAsV2(upgradedPath, { cwd })
}

function resolveKernelBranchEntryId(
  store: SessionTreeStore,
  meta: AgentSessionMeta,
  messageUuid: string,
): string | undefined {
  const mapped = meta.piEntryBindings?.[messageUuid]
  if (mapped && store.getEntries().some((entry) => entry.id === mapped)) return mapped
  return store.findEntryByMessageUuid(messageUuid)?.id
}

function createForkedSessionFilePath(sessionDir: string, suffix: string): string {
  return join(sessionDir, `${Date.now()}_${suffix}_${randomUUID().slice(0, 8)}.jsonl`)
}

function collectKernelEntryBindings(store: SessionTreeStore): Record<string, string> {
  const bindings: Record<string, string> = {}
  for (const entry of store.getEntries()) {
    if (entry.type !== 'message') continue
    if (entry.message.role === 'assistant' || entry.message.role === 'toolResult') {
      bindings[entry.uuid] = entry.id
    }
  }
  return bindings
}

/**
 * Pi 的 session 是 append-only tree。分叉必须由 SessionManager 导出目标 branch，
 * 不能只复制 Proma 的展示 JSONL，否则下一轮 resume 仍会看到被截断的上下文。
 */
async function forkPiAgentSession(sourceMeta: AgentSessionMeta, input: ForkSessionInput): Promise<AgentSessionMeta> {
  const targetUuid = input.upToMessageUuid
  if (!targetUuid) throw new Error('Pi 分叉需要指定一条已完成的 assistant 消息')
  if (!sourceMeta.piSessionFile || !existsSync(sourceMeta.piSessionFile)) {
    throw new Error('未找到 Pi session artifact，无法安全分叉')
  }

  const forkModelId = input.modelId !== undefined
    ? assertEnabledModelForChannel({ channelId: sourceMeta.channelId, modelId: input.modelId, purpose: '分叉 Pi Agent 会话' })
    : sourceMeta.modelId
  const workspace = sourceMeta.workspaceId ? getAgentWorkspace(sourceMeta.workspaceId) : undefined
  const sourceCwdMode = getAgentCwdMode(sourceMeta)
  const sourceWorkbenchLayout = getSessionWorkbenchLayout(sourceMeta)
  const sourceActiveWorktree = getActiveWorktreePath(sourceMeta) ? sourceMeta.activeWorktree : undefined
  const sourceDir = resolveAgentCwd(workspace, sourceMeta.id, sourceCwdMode, sourceActiveWorktree)
  const sourceWorkbenchDir = resolveAgentWorkbenchDir(workspace, sourceMeta.id)
  // 标题后缀区分用途：retry = 从此处重新问；其余（explore 或未指定）保持既有 fork 语义。
  const forkTitleSuffix = input.forkKind === 'retry' ? '(重新问)' : '(fork)'
  const newMeta = createAgentSession(
    `${sourceMeta.title} ${forkTitleSuffix}`,
    sourceMeta.channelId,
    sourceMeta.workspaceId,
    forkModelId,
    sourceCwdMode,
    sourceWorkbenchLayout,
  )
  const destDir = resolveAgentCwd(workspace, newMeta.id, newMeta.agentCwdMode, sourceActiveWorktree)
  const destWorkbenchDir = resolveAgentWorkbenchDir(workspace, newMeta.id)

  try {
    const sessionDir = join(getSdkConfigDir(), 'sessions')
    const sourceStore = openKernelSessionStore(sourceMeta.piSessionFile, sourceDir ?? process.cwd())
    const targetEntryId = resolveKernelBranchEntryId(sourceStore, sourceMeta, targetUuid)
    if (!targetEntryId) {
      throw new Error('该 Pi 历史消息尚无 entry ID 映射，无法安全分叉；请在新版 Proma 中继续一次对话后再试')
    }
    const piSessionFile = createForkedSessionFilePath(sessionDir, newMeta.id)
    const forkedStore = sourceStore.forkBranch(targetEntryId, piSessionFile, {
      cwd: destDir ?? sourceDir ?? process.cwd(),
    })
    if (!existsSync(piSessionFile)) throw new Error('Pi 分叉 artifact 校验失败')
    // 新 branch 只包含分叉点之前的 entry；不能把源树后续 turn 的映射带入 metadata。
    const forkedEntryIds = new Set(forkedStore.getEntries().map((entry) => entry.id))
    const sourceBindings = sourceMeta.piEntryBindings ?? {}
    const branchBindings = Object.keys(sourceBindings).length > 0
      ? Object.fromEntries(Object.entries(sourceBindings).filter(([, mappedEntryId]) => forkedEntryIds.has(mappedEntryId)))
      : collectKernelEntryBindings(forkedStore)
    const forkedSessionId = forkedStore.getHeader().sessionId

    const explorationMeta = input.explorationSourceLabel ? {
      explorationParentSessionId: sourceMeta.id,
      explorationSourceMessageId: targetUuid,
      explorationSourceLabel: input.explorationSourceLabel,
    } : {}
    updateAgentSessionMeta(newMeta.id, {
      sdkSessionId: forkedSessionId,
      piSessionFile,
      piEntryBindings: branchBindings,
      activeWorktree: sourceActiveWorktree,
      forkSourceDir: sourceDir,
      // 分叉继承源会话的人设选择，保持同一对话风格延续。
      ...(sourceMeta.personaId ? { personaId: sourceMeta.personaId } : {}),
      // 委派策略属于会话级用户设定，分叉后保持同一委派行为。
      ...(sourceMeta.delegationPolicy ? { delegationPolicy: sourceMeta.delegationPolicy } : {}),
      ...explorationMeta,
    })
    newMeta.sdkSessionId = forkedSessionId
    newMeta.piSessionFile = piSessionFile
    newMeta.piEntryBindings = branchBindings
    newMeta.activeWorktree = sourceActiveWorktree
    if (sourceMeta.personaId) newMeta.personaId = sourceMeta.personaId
    if (sourceMeta.delegationPolicy) newMeta.delegationPolicy = sourceMeta.delegationPolicy
    Object.assign(newMeta, explorationMeta)

    if (sourceWorkbenchDir && destWorkbenchDir) await copyForkWorkspaceFiles(sourceWorkbenchDir, destWorkbenchDir)
    await copyForkStoredSDKMessages({
      sourceSessionId: sourceMeta.id,
      destSessionId: newMeta.id,
      upToMessageUuid: targetUuid,
      sourceDir,
      destDir,
    })
    return newMeta
  } catch (error) {
    // 尚未对外返回的新 session 可安全清理，避免留下会被侧栏打开的半成品。
    try { deleteAgentSession(newMeta.id) } catch { /* 保留原始错误 */ }
    throw error
  }
}

/**
 * 将当前 Pi 会话切换到指定 assistant turn 的新 branch artifact（持久化回退）。
 *
 * Proma JSONL 和 Pi branch artifact 是两个事实源：先完整校验 JSONL，再创建 branch；
 * JSONL 写入成功后才提交 metadata。metadata 写入失败时会恢复原 JSONL，避免两边分叉。
 */
export async function rewindPiAgentSession(sessionId: string, assistantMessageUuid?: string): Promise<number> {
  const meta = getAgentSessionMeta(sessionId)
  if (!meta) throw new Error('Agent 会话不存在')
  if (meta.legacyTranscript) throw new Error('历史 Claude transcript 为只读，不能回退；请新建 Pi 会话继续')

  const filePath = getAgentSessionMessagesPath(sessionId)

  // 回退到首条用户消息之前（无前置 assistant 锚点）：清空当前会话消息并重置 Pi session 绑定。
  if (!assistantMessageUuid) {
    const previousPiSessionFile = meta.piSessionFile
    const originalContent = existsSync(filePath) ? readFileSync(filePath, 'utf-8') : null
    if (originalContent !== null) {
      writeTextFileAtomic(filePath, '')
      invalidateSdkMessagesCache(filePath)
    }
    try {
      updateAgentSessionMeta(sessionId, {
        sdkSessionId: undefined,
        piSessionFile: undefined,
        piEntryBindings: {},
        // 消息已清空，旧的 Live Compact 续跑状态不再属于本会话。
        liveCompactState: undefined,
      })
    } catch (error) {
      if (originalContent !== null) {
        try {
          writeTextFileAtomic(filePath, originalContent)
          invalidateSdkMessagesCache(filePath)
        } catch { /* 保留原始 metadata 错误 */ }
      }
      throw error
    }
    // metadata 提交成功后才清理/登记旧 artifact；旧 Pi JSONL 只读保留，绝不删除或改写。
    if (previousPiSessionFile && !isLegacyPiSessionFile(previousPiSessionFile)) {
      removeLiveCompactSidecar(previousPiSessionFile)
      retirePiSessionArtifact(previousPiSessionFile)
    }
    console.log(`[Agent 会话] Pi 会话已回退至初始空状态: sessionId=${sessionId}`)
    return 0
  }

  if (!meta.piSessionFile || !existsSync(meta.piSessionFile)) throw new Error('未找到 Pi session artifact，无法安全回退')

  if (!existsSync(filePath)) throw new Error(`[Agent 会话] 截断失败: 会话消息文件不存在, sessionId=${sessionId}`)
  const originalContent = readFileSync(filePath, 'utf-8')
  const originalMessages = parseJsonlStrict<unknown>(originalContent.split('\n').filter((line) => line.trim()), `截断读取 SDKMessage (${sessionId})`).map(normalizePersistedSDKMessage)
  const cutIndex = originalMessages.findIndex((message) => 'uuid' in message && (message as { uuid?: string }).uuid === assistantMessageUuid)
  if (cutIndex < 0) throw new Error(`[Agent 会话] 截断失败: 未找到 uuid=${assistantMessageUuid}, sessionId=${sessionId}`)
  const kept = originalMessages.slice(0, cutIndex + 1)
  const truncatedContent = kept.map((message) => JSON.stringify(message)).join('\n') + (kept.length > 0 ? '\n' : '')

  const workspace = meta.workspaceId ? getAgentWorkspace(meta.workspaceId) : undefined
  const cwd = resolveAgentCwd(workspace, meta.id, meta.agentCwdMode, meta.activeWorktree) ?? process.cwd()
  const sessionDir = join(getSdkConfigDir(), 'sessions')
  const sourceStore = openKernelSessionStore(meta.piSessionFile, cwd)
  const targetEntryId = resolveKernelBranchEntryId(sourceStore, meta, assistantMessageUuid)
  if (!targetEntryId) throw new Error('该 Pi 历史消息尚无 entry ID 映射，无法安全回退')
  const branchFile = createForkedSessionFilePath(sessionDir, sessionId)
  const rewindStore = sourceStore.forkBranch(targetEntryId, branchFile, { cwd })
  if (!existsSync(branchFile)) throw new Error('Pi 未能生成回退 session artifact')
  const retainedAssistantUuids = new Set(
    kept.flatMap((message) => {
      const candidate = message as { uuid?: unknown; type?: unknown }
      return candidate.type === 'assistant' && typeof candidate.uuid === 'string' ? [candidate.uuid] : []
    }),
  )
  const branchEntryIds = new Set(rewindStore.getEntries().map((entry) => entry.id))
  const sourceBindings = meta.piEntryBindings ?? {}
  const retainedBindings = Object.keys(sourceBindings).length > 0
    ? Object.fromEntries(
        Object.entries(sourceBindings).filter(([messageUuid, mappedEntryId]) =>
          retainedAssistantUuids.has(messageUuid) && branchEntryIds.has(mappedEntryId)),
      )
    : Object.fromEntries(
        Object.entries(collectKernelEntryBindings(rewindStore)).filter(([messageUuid]) => retainedAssistantUuids.has(messageUuid)),
      )

  const previousPiSessionFile = meta.piSessionFile
  writeTextFileAtomic(filePath, truncatedContent)
  invalidateSdkMessagesCache(filePath)
  try {
    updateAgentSessionMeta(sessionId, {
      sdkSessionId: rewindStore.getHeader().sessionId,
      piSessionFile: branchFile,
      piEntryBindings: retainedBindings,
    })
  } catch (error) {
    try {
      writeTextFileAtomic(filePath, originalContent)
      invalidateSdkMessagesCache(filePath)
    } catch { /* 保留原始 metadata 错误 */ }
    throw error
  }

  // 新 branch artifact 已被 metadata 引用；旧 artifact 先删 Proma sidecar，再登记延迟回收。
  if (previousPiSessionFile && previousPiSessionFile !== branchFile) {
    if (!isLegacyPiSessionFile(previousPiSessionFile)) {
      removeLiveCompactSidecar(previousPiSessionFile)
      retirePiSessionArtifact(previousPiSessionFile)
    }
  }

  console.log(`[Agent 会话] 内核会话已回退: sessionId=${sessionId}, 保留 ${kept.length}/${originalMessages.length} 条`)
  return kept.length
}

interface CopyForkStoredSDKMessagesInput {
  sourceSessionId: string
  destSessionId: string
  upToMessageUuid?: string
  sourceDir?: string
  destDir?: string
}

async function copyForkStoredSDKMessages({
  sourceSessionId,
  destSessionId,
  upToMessageUuid,
  sourceDir,
  destDir,
}: CopyForkStoredSDKMessagesInput): Promise<number> {
  const sourcePath = getAgentSessionMessagesPath(sourceSessionId)
  if (!existsSync(sourcePath)) return 0

  const destPath = getAgentSessionMessagesPath(destSessionId)
  const out = createWriteStream(destPath, { flags: 'a', encoding: 'utf-8' })
  let copiedCount = 0

  try {
    for await (const msg of readStoredSDKMessages(sourcePath)) {
      await writeJsonlLine(out, serializeSDKMessageForStorage(msg, sourceDir, destDir))
      copiedCount += 1

      if (upToMessageUuid && getStoredMessageUuid(msg) === upToMessageUuid) {
        break
      }
    }
    await endWriteStream(out)
    invalidateSdkMessagesCache(destPath)
  } catch (err) {
    out.destroy()
    invalidateSdkMessagesCache(destPath)
    throw err
  }

  return copiedCount
}

async function* readStoredSDKMessages(filePath: string): AsyncGenerator<SDKMessage> {
  const rl = createInterface({
    input: createReadStream(filePath),
    crlfDelay: Infinity,
  })

  for await (const line of rl) {
    if (!line.trim()) continue
    try {
      const parsed = JSON.parse(line)
      if ('role' in parsed && !('type' in parsed)) {
        yield convertLegacyMessage(parsed as AgentMessage)
      } else {
        yield parsed as SDKMessage
      }
    } catch (err) {
      console.warn(`[Agent 会话] 跳过无法解析的 SDKMessage 行 (${filePath}):`, err)
    }
  }
}

function getStoredMessageUuid(msg: SDKMessage): string | undefined {
  return 'uuid' in msg ? (msg as { uuid?: string }).uuid : undefined
}

/**
 * 把单条 SDKMessage 序列化为 JSONL 行内容；仅当序列化长度超过 MAX_SDK_MESSAGE_LENGTH
 * 时调用 sanitizeOversizedMessage 裁剪。导出供一次性迁移脚本复用同一判定。
 */
export function serializeSDKMessageForStorage(
  msg: SDKMessage,
  sourceDir?: string,
  destDir?: string,
): string {
  let serialized = JSON.stringify(msg)
  if (sourceDir && destDir) {
    serialized = rewriteSourceToDest(serialized, sourceDir, destDir)
  }
  if (serialized.length <= MAX_SDK_MESSAGE_LENGTH) return serialized

  let sanitized = JSON.stringify(sanitizeOversizedMessage(msg, serialized.length))
  if (sourceDir && destDir) {
    sanitized = rewriteSourceToDest(sanitized, sourceDir, destDir)
  }
  if (sanitized.length > MAX_SDK_MESSAGE_LENGTH) {
    console.warn(`[Agent 会话] 消息截断后仍超限 (${(sanitized.length / 1024).toFixed(0)}K chars)`)
  }
  return sanitized
}

async function writeJsonlLine(stream: WriteStream, line: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    stream.write(line + '\n', (err) => {
      if (err) reject(err)
      else resolve()
    })
  })
}

async function endWriteStream(stream: WriteStream): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    stream.once('error', reject)
    stream.end(resolve)
  })
}

/**
 * 将一段字符串中所有出现的 sourceDir 替换为 destDir。
 *
 * 用于 fork 会话时把历史中嵌入的源会话绝对路径迁移到新会话目录。
 * 处理 JSON 字符串中可能出现的两种编码形式：
 * 1. 原始路径（如 /Users/a/b）
 * 2. JSON 字符串编码后的形式（路径中的 `/` JSON 标准下不会转义，所以通常与 1 一致；
 *    但保留对反斜杠的处理以兼容 Windows 路径）
 *
 * sourceDir 和 destDir 都会规范化去除末尾斜杠，避免不同形式导致漏替换。
 */
function rewriteSourceToDest(content: string, sourceDir: string, destDir: string): string {
  const normalizedSource = sourceDir.replace(/[\\/]+$/, '')
  const normalizedDest = destDir.replace(/[\\/]+$/, '')
  if (!normalizedSource || normalizedSource === normalizedDest) return content
  let rewritten = content.split(normalizedSource).join(normalizedDest)
  // Windows 路径在 JSON 中会被转义为双反斜杠，单独处理一次
  if (normalizedSource.includes('\\')) {
    const sourceEscaped = normalizedSource.replace(/\\/g, '\\\\')
    const destEscaped = normalizedDest.replace(/\\/g, '\\\\')
    rewritten = rewritten.split(sourceEscaped).join(destEscaped)
  }
  return rewritten
}


/**
 * 删除指定 UUID 的持久化错误消息。
 *
 * 仅删除 assistant error，避免调用方误删普通回复；找不到时保持幂等。
 */
export function removeSDKErrorMessage(id: string, errorUuid: string): boolean {
  const filePath = getAgentSessionMessagesPath(id)
  if (!existsSync(filePath)) return false

  const raw = readFileSync(filePath, 'utf-8')
  const lines = raw.split('\n').filter((line) => line.trim())
  const messages = parseJsonlStrict<unknown>(lines, `删除错误消息 (${id})`).map(normalizePersistedSDKMessage)
  const targetIndex = messages.findIndex((message) =>
    message.type === 'assistant'
      && (message as { uuid?: string }).uuid === errorUuid
      && Boolean((message as { error?: unknown }).error),
  )
  if (targetIndex < 0) return false

  const kept = messages.filter((_, index) => index !== targetIndex)
  const content = kept.map((message) => JSON.stringify(message)).join('\n') + (kept.length > 0 ? '\n' : '')
  writeTextFileAtomic(filePath, content)
  invalidateSdkMessagesCache(filePath)
  markTranscriptSessionDirty(id)
  console.log(`[Agent 会话] 已删除重试前错误: sessionId=${id}, uuid=${errorUuid}`)
  return true
}

/**
 * Persist successful Skill loading on the human input that Pi actually consumed.
 * This is intentionally a targeted JSONL rewrite: native Pi queues can produce
 * several logical user turns before a single terminal result arrives.
 */
export function updateSDKUserMessageSkillActivations(
  id: string,
  userMessageUuid: string,
  activations: SkillActivation[],
): boolean {
  if (activations.length === 0) return false
  const filePath = getAgentSessionMessagesPath(id)
  if (!existsSync(filePath)) return false

  const raw = readFileSync(filePath, 'utf-8')
  const lines = raw.split('\n').filter((line) => line.trim())
  const messages = parseJsonlStrict<unknown>(lines, `更新用户 Skill metadata (${id})`)
    .map(normalizePersistedSDKMessage)
  const targetIndex = messages.findIndex((message) => (
    message.type === 'user'
    && (message as SDKUserMessage).uuid === userMessageUuid
  ))
  if (targetIndex < 0) return false

  const target = messages[targetIndex] as SDKUserMessage
  const merged = mergeSkillActivations(target.skill_activations ?? [], activations)
  if (JSON.stringify(merged) === JSON.stringify(target.skill_activations ?? [])) return true

  messages[targetIndex] = { ...target, skill_activations: merged }
  const content = messages.map((message) => JSON.stringify(message)).join('\n') + '\n'
  writeTextFileAtomic(filePath, content)
  invalidateSdkMessagesCache(filePath)
  markTranscriptSessionDirty(id)
  return true
}

/**
 * 自动归档超过指定天数未更新的 Agent 会话
 *
 * 置顶会话不会被归档。
 *
 * @param daysThreshold 天数阈值
 * @returns 本次归档的会话数量
 */
export function autoArchiveAgentSessions(daysThreshold: number): number {
  const index = readIndex()
  const threshold = Date.now() - daysThreshold * 86_400_000
  let count = 0

  for (const session of index.sessions) {
    // 草稿没有侧栏入口；自动归档后无法由 Welcome 恢复，会变成不可达记录。
    if (!session.isDraft && !session.pinned && !session.archived && session.updatedAt < threshold) {
      session.archived = true
      markTranscriptSessionDirty(session.id)
      count++
    }
  }

  if (count > 0) {
    writeIndex(index)
    console.log(`[Agent 会话] 自动归档 ${count} 个会话（阈值: ${daysThreshold} 天）`)
  }

  return count
}

/**
 * 启动时收敛遗留的委派子会话状态
 *
 * 委派子会话的运行态只在主进程内存中维护，应用退出后无法续跑。
 * 若上次退出时仍有 delegationStatus 为 'running' 的子会话，本次启动需要
 * 把它们标记为 'interrupted'，避免状态永久卡在 running、父会话也无法收敛。
 *
 * @returns 被标记为中断的子会话数量
 */
export function markRunningDelegationsAsInterrupted(): number {
  const index = readIndex()
  let count = 0

  for (const session of index.sessions) {
    if (session.sourceDelegationId && session.delegationStatus === 'running') {
      session.delegationStatus = 'interrupted'
      session.updatedAt = Date.now()
      count++
    }
  }

  if (count > 0) {
    writeIndex(index)
    console.log(`[Agent 会话] 启动收敛 ${count} 个遗留的运行中委派子会话为 interrupted`)
  }

  return count
}

/**
 * 清理所有会话中不存在的附加目录和附加文件
 * @returns 清理的条目总数
 */
export function cleanupStaleAttachedPaths(): number {
  const index = readIndex()
  let count = 0

  for (const session of index.sessions) {
    let changed = false

    if (session.attachedDirectories?.length) {
      const valid = session.attachedDirectories.filter((d) => existsSync(d))
      if (valid.length < session.attachedDirectories.length) {
        count += session.attachedDirectories.length - valid.length
        session.attachedDirectories = valid.length > 0 ? valid : undefined
        changed = true
      }
    }

    if (session.attachedFiles?.length) {
      const valid = session.attachedFiles.filter((f) => existsSync(f))
      if (valid.length < session.attachedFiles.length) {
        count += session.attachedFiles.length - valid.length
        session.attachedFiles = valid.length > 0 ? valid : undefined
        changed = true
      }
    }

    if (changed) {
      session.updatedAt = Date.now()
    }
  }

  if (count > 0) {
    writeIndex(index)
    console.log(`[Agent 会话] 清理了 ${count} 个不存在的附加路径`)
  }

  return count
}

/** 全局搜索默认返回上限：100 个命中会话 × 每会话 2 条命中 */
const DEFAULT_AGENT_SEARCH_LIMIT = MAX_SEARCH_SESSIONS * MAX_SEARCH_HITS_PER_SESSION
/** 跨工作区 FTS5 预取上限：索引侧每会话最多返回 3 条，预取后裁剪到每会话 2 条 */
const MAX_AGENT_SEARCH_FTS_PREFETCH = 500

/** 将旧版单字符串入参与对象入参统一为规范化对象 */
export function normalizeAgentMessageSearchInput(input: string | AgentMessageSearchInput): AgentMessageSearchInput {
  if (typeof input === 'string') return { query: input }
  const workspaceId = typeof input.workspaceId === 'string' ? input.workspaceId.trim() : ''
  return {
    query: typeof input.query === 'string' ? input.query : '',
    ...(workspaceId ? { workspaceId } : {}),
    ...(input.includeArchived === true ? { includeArchived: true } : {}),
    ...(input.role === 'user' || input.role === 'assistant' ? { role: input.role } : {}),
    ...(input.since !== undefined ? { since: input.since } : {}),
    ...(input.until !== undefined ? { until: input.until } : {}),
    ...(typeof input.limit === 'number' && Number.isFinite(input.limit) ? { limit: Math.floor(input.limit) } : {}),
  }
}

function clampAgentSearchLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_AGENT_SEARCH_LIMIT
  return Math.max(1, Math.min(Math.floor(limit), DEFAULT_AGENT_SEARCH_LIMIT))
}

/**
 * 搜索 Agent 会话正文。
 * 优先使用跨工作区派生 FTS5 索引；索引不可用（返回 null）时降级为 JSONL 流式扫描。
 * 每个会话最多返回 2 个用户/助手正文命中，最多返回 100 个命中会话。
 */
export async function searchAgentSessionMessages(
  rawInput: string | AgentMessageSearchInput,
): Promise<AgentMessageSearchResult[]> {
  const input = normalizeAgentMessageSearchInput(rawInput)
  const query = input.query.trim()
  if (!isSearchQueryLongEnough(query)) return []
  const normalizedInput: AgentMessageSearchInput = { ...input, query }

  const indexedResults = searchAgentSessionMessagesViaIndex(normalizedInput)
  if (indexedResults !== null) return indexedResults

  return searchAgentSessionMessagesByScan(normalizedInput)
}

/** FTS5 索引检索；索引不可用或异常时返回 null 由调用方降级 */
function searchAgentSessionMessagesViaIndex(input: AgentMessageSearchInput): AgentMessageSearchResult[] | null {
  const limit = clampAgentSearchLimit(input.limit)
  const prefetchLimit = Math.min(MAX_AGENT_SEARCH_FTS_PREFETCH, Math.max(limit * 2, 60))
  const hits = searchAllTranscriptsIndex({
    query: input.query,
    ...(input.workspaceId ? { workspaceSlug: input.workspaceId } : {}),
    ...(input.role ? { role: input.role } : {}),
    ...(input.includeArchived ? { includeArchived: true } : {}),
    ...(input.since !== undefined ? { since: input.since } : {}),
    ...(input.until !== undefined ? { until: input.until } : {}),
    limit: prefetchLimit,
  })
  if (hits === null) return null
  return shapeIndexedAgentSearchHits(hits, input, limit)
}

interface AgentIndexedHitEntry {
  hit: TranscriptGlobalSearchHit
  order: number
}

/**
 * 将跨工作区 FTS5 命中收口为 Agent 搜索契约：
 * 会话按命中相关度顺序保留（最多 100 个会话、每会话最多 2 条），
 * 同一会话同分命中优先展示用户消息。
 */
export function shapeIndexedAgentSearchHits(
  hits: readonly TranscriptGlobalSearchHit[],
  filters: Pick<AgentMessageSearchInput, 'includeArchived' | 'role'>,
  maxResults = DEFAULT_AGENT_SEARCH_LIMIT,
): AgentMessageSearchResult[] {
  const sessionIndex = new Map<string, AgentSessionMeta>()
  for (const session of readIndex().sessions) {
    sessionIndex.set(session.id, session)
  }

  const grouped = new Map<string, { meta: AgentSessionMeta; entries: AgentIndexedHitEntry[] }>()
  hits.forEach((hit, order) => {
    const meta = sessionIndex.get(hit.sessionId)
    if (!meta || meta.memoryDreamMode === true) return
    const archived = meta.archived === true || hit.archived
    if (!filters.includeArchived && archived) return
    if (filters.role && hit.role !== filters.role) return
    const existing = grouped.get(hit.sessionId)
    if (existing) {
      existing.entries.push({ hit, order })
      return
    }
    grouped.set(hit.sessionId, { meta, entries: [{ hit, order }] })
  })

  const results: AgentMessageSearchResult[] = []
  let matchedSessionCount = 0
  for (const [sessionId, group] of grouped) {
    if (matchedSessionCount >= MAX_SEARCH_SESSIONS || results.length >= maxResults) break
    matchedSessionCount += 1
    const entries = [...group.entries].sort((a, b) => {
      if (b.hit.score !== a.hit.score) return b.hit.score - a.hit.score
      const roleDelta = (a.hit.role === 'user' ? 0 : 1) - (b.hit.role === 'user' ? 0 : 1)
      if (roleDelta !== 0) return roleDelta
      return a.order - b.order
    })
    for (const entry of entries.slice(0, MAX_SEARCH_HITS_PER_SESSION)) {
      if (results.length >= maxResults) return results
      results.push({
        sessionId,
        sessionTitle: group.meta.title || entry.hit.sessionTitle || sessionId,
        messageId: entry.hit.messageId,
        role: entry.hit.role,
        snippet: entry.hit.snippet,
        matchStart: entry.hit.matchStart,
        matchLength: entry.hit.matchLength,
        archived: group.meta.archived ?? entry.hit.archived,
      })
    }
  }
  return results
}

/** 降级流式扫描：规范化子串 + 多词覆盖度打分，不再做字符级编辑距离模糊匹配 */
async function searchAgentSessionMessagesByScan(input: AgentMessageSearchInput): Promise<AgentMessageSearchResult[]> {
  const index = readIndex()
  const limit = clampAgentSearchLimit(input.limit)
  const targetWorkspaceIds = buildWorkspaceMatchIds(input.workspaceId)
  const sinceMs = parseAgentSearchBoundary(input.since)
  const untilMs = parseAgentSearchBoundary(input.until)
  const results: AgentMessageSearchResult[] = []
  let matchedSessionCount = 0

  const sortedSessions = [...index.sessions]
    .filter((session) => session.memoryDreamMode !== true)
    .filter((session) => (targetWorkspaceIds ? targetWorkspaceIds.has(session.workspaceId ?? '') : true))
    .filter((session) => (input.includeArchived ? true : session.archived !== true))
    .filter((session) => (sinceMs === undefined ? true : session.updatedAt >= sinceMs))
    .filter((session) => (untilMs === undefined ? true : session.updatedAt <= untilMs))
    .sort((a, b) => b.updatedAt - a.updatedAt)
  for (const session of sortedSessions) {
    if (matchedSessionCount >= MAX_SEARCH_SESSIONS || results.length >= limit) break

    const filePath = getAgentSessionMessagesPath(session.id)
    if (!existsSync(filePath)) continue

    const hits = await findMatchesInAgentJsonl(filePath, input.query, input.role)
    if (hits.length === 0) continue
    matchedSessionCount++

    for (const hit of hits.slice(0, MAX_SEARCH_HITS_PER_SESSION)) {
      if (results.length >= limit) break
      results.push({
        sessionId: session.id,
        sessionTitle: session.title,
        messageId: hit.messageId,
        role: hit.role,
        snippet: hit.snippet,
        matchStart: hit.matchStart,
        matchLength: hit.matchLength,
        archived: session.archived,
      })
    }
  }

  return results
}

function buildWorkspaceMatchIds(workspaceId: string | undefined): Set<string> | null {
  if (!workspaceId) return null
  const ids = new Set<string>([workspaceId])
  const workspace = getAgentWorkspace(workspaceId) ?? getAgentWorkspaceBySlug(workspaceId)
  if (workspace) {
    ids.add(workspace.id)
    ids.add(workspace.slug)
  }
  return ids
}

function parseAgentSearchBoundary(value: string | number | undefined): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  const numeric = Number(trimmed)
  if (Number.isFinite(numeric) && /^\d+$/.test(trimmed)) return numeric
  const parsed = Date.parse(trimmed)
  return Number.isFinite(parsed) ? parsed : undefined
}

interface AgentSearchHit {
  messageId: string
  role: Extract<AgentMessageSearchResult['role'], 'user' | 'assistant'>
  snippet: string
  matchStart: number
  matchLength: number
  score: number
}

interface PreparedAgentSearchQuery {
  normalizedFull: string
  terms: string[]
}

/** 准备查询：整体规范化串用于连续子串精确命中，拆出的多词词项用于覆盖度打分 */
function prepareAgentSearchQuery(query: string): PreparedAgentSearchQuery {
  const normalizedFull = normalizeSearchText(query).chars.join('')
  const rawTerms = query.split(/[\s,，。；;、!！?？:：()（）【】\[\]]+/u)
  const terms: string[] = []
  for (const raw of rawTerms) {
    const term = normalizeSearchText(raw).chars.join('')
    if (term && !terms.includes(term)) terms.push(term)
  }
  if (terms.length === 0 && normalizedFull) terms.push(normalizedFull)
  return { normalizedFull, terms }
}

function findCharsSequence(haystack: readonly string[], needle: readonly string[]): number {
  if (needle.length === 0 || haystack.length < needle.length) return -1
  const lastStart = haystack.length - needle.length
  for (let start = 0; start <= lastStart; start++) {
    let matched = true
    for (let offset = 0; offset < needle.length; offset++) {
      if (haystack[start + offset] !== needle[offset]) {
        matched = false
        break
      }
    }
    if (matched) return start
  }
  return -1
}

interface AgentFallbackMatch {
  score: number
  matchStart: number
  matchLength: number
}

/**
 * 在规范化文本中做精确子串与多词覆盖度打分：
 * 连续全短语命中得最高分；多词按覆盖比例与最长词项加分，不做编辑距离模糊。
 */
export function findNormalizedAgentSearchMatch(
  normalizedText: NormalizedSearchText,
  query: string,
): AgentFallbackMatch | null {
  if (normalizedText.chars.length === 0) return null
  const prepared = prepareAgentSearchQuery(query)
  const toOriginalRange = (startCharIndex: number, charLength: number): { matchStart: number; matchLength: number } => {
    const endCharIndex = startCharIndex + charLength - 1
    const matchStart = normalizedText.starts[startCharIndex] ?? 0
    const matchEnd = normalizedText.ends[endCharIndex] ?? matchStart
    return { matchStart, matchLength: Math.max(0, matchEnd - matchStart) }
  }

  const fullChars = Array.from(prepared.normalizedFull)
  if (fullChars.length > 0) {
    const fullIndex = findCharsSequence(normalizedText.chars, fullChars)
    if (fullIndex >= 0) {
      return { score: 1000, ...toOriginalRange(fullIndex, fullChars.length) }
    }
  }

  let matchedTerms = 0
  let bestTermIndex = -1
  let bestTermLength = 0
  for (const term of prepared.terms) {
    const termChars = Array.from(term)
    const termIndex = findCharsSequence(normalizedText.chars, termChars)
    if (termIndex < 0) continue
    matchedTerms += 1
    if (bestTermIndex < 0 || termChars.length > bestTermLength || (termChars.length === bestTermLength && termIndex < bestTermIndex)) {
      bestTermIndex = termIndex
      bestTermLength = termChars.length
    }
  }
  if (matchedTerms === 0 || bestTermIndex < 0 || bestTermLength <= 0) return null

  const totalTerms = Math.max(1, prepared.terms.length)
  const coverageScore = Math.round(600 * (matchedTerms / totalTerms))
  const lengthBonus = Math.min(120, bestTermLength * 4)
  const allTermsBonus = matchedTerms === totalTerms ? 160 : 0
  return {
    score: coverageScore + lengthBonus + allTermsBonus,
    ...toOriginalRange(bestTermIndex, bestTermLength),
  }
}

/** 在单个 Agent JSONL 中收集用户文本和助手 text block 的命中。 */
async function findMatchesInAgentJsonl(
  filePath: string,
  query: string,
  roleFilter?: AgentMessageSearchInput['role'],
): Promise<AgentSearchHit[]> {
  const stream = createReadStream(filePath, { encoding: 'utf-8' })
  const rl = createInterface({ input: stream, crlfDelay: Infinity })
  const hitsByMessageId = new Map<string, AgentSearchHit>()
  const anonymousHits: AgentSearchHit[] = []

  try {
    for await (const line of rl) {
      if (!line.trim()) continue
      let parsed: {
        role?: string
        id?: string
        uuid?: string
        content?: unknown
        type?: string
        message?: {
          role?: string
          id?: string
          content?: Array<{ type: string; text?: string }>
        }
      }
      try {
        parsed = JSON.parse(line)
      } catch {
        continue
      }

      let role: AgentSearchHit['role'] | null = null
      let messageId = parsed.id ?? parsed.uuid ?? parsed.message?.id ?? ''
      let textContent = ''

      // 兼容旧 AgentMessage：只接受 user/assistant 的顶层 content。
      if (!parsed.type && typeof parsed.content === 'string') {
        if (parsed.role !== 'user' && parsed.role !== 'assistant') continue
        role = parsed.role
        textContent = parsed.content
      } else if (parsed.type === 'user' || parsed.type === 'assistant') {
        role = parsed.type
        if (Array.isArray(parsed.message?.content)) {
          textContent = parsed.message.content
            .filter((block) => block.type === 'text' && typeof block.text === 'string')
            .map((block) => block.text!)
            .join('\n')
        }
      }

      if (!role || !textContent) continue
      if (roleFilter && role !== roleFilter) continue
      const match = findNormalizedAgentSearchMatch(normalizeSearchText(textContent), query)
      if (!match) continue

      const snippet = createSearchSnippet(textContent, match.matchStart, match.matchLength, 40)
      const hit = {
        messageId,
        role,
        snippet: snippet.snippet,
        matchStart: snippet.matchStart,
        matchLength: snippet.matchLength,
        score: match.score,
      }
      if (messageId) {
        const existingHit = hitsByMessageId.get(messageId)
        if (!existingHit) {
          hitsByMessageId.set(messageId, hit)
        } else {
          const bestHit = [existingHit]
          insertTopSearchResult(bestHit, hit, 1)
          hitsByMessageId.set(messageId, bestHit[0]!)
        }
      } else {
        insertTopSearchResult(anonymousHits, hit, MAX_SEARCH_HITS_PER_SESSION)
      }
    }
  } finally {
    rl.close()
    stream.destroy()
  }

  const hits: AgentSearchHit[] = []
  for (const hit of hitsByMessageId.values()) {
    insertTopSearchResult(hits, hit, MAX_SEARCH_HITS_PER_SESSION)
  }
  for (const hit of anonymousHits) {
    insertTopSearchResult(hits, hit, MAX_SEARCH_HITS_PER_SESSION)
  }
  return hits
}

/**
 * 在单个 Agent 会话 JSONL 中按行流式查找第一条匹配。
 *
 * Agent 消息存在两种历史格式（旧 AgentMessage 与新 SDKMessage），都要兼容。
 */
async function findFirstMatchInAgentJsonl(
  filePath: string,
  queryLower: string,
  queryLength: number,
  maxBytes?: number,
): Promise<{ messageId: string; role: AgentMessageSearchResult['role']; snippet: string; matchStart: number } | null> {
  const stream = createReadStream(filePath, {
    encoding: 'utf-8',
    ...(maxBytes ? { end: maxBytes - 1 } : {}),
  })
  const rl = createInterface({ input: stream, crlfDelay: Infinity })

  try {
    for await (const line of rl) {
      if (!line.trim()) continue
      let parsed: {
        role?: string
        id?: string
        uuid?: string
        content?: unknown
        message?: { role?: string; id?: string; content?: Array<{ type: string; text?: string }> }
      }
      try {
        parsed = JSON.parse(line)
      } catch {
        continue
      }

      const rawRole = parsed.role ?? parsed.message?.role ?? 'assistant'
      // 收窄到 AgentMessageSearchResult.role 允许的联合类型；不在白名单的退化为 assistant
      const role: AgentMessageSearchResult['role'] =
        rawRole === 'user' || rawRole === 'assistant' || rawRole === 'tool' || rawRole === 'status'
          ? rawRole
          : 'assistant'
      const messageId = parsed.id ?? parsed.uuid ?? parsed.message?.id ?? ''

      let textContent = ''
      if (typeof parsed.content === 'string') {
        textContent = parsed.content
      } else if (Array.isArray(parsed.message?.content)) {
        textContent = parsed.message.content
          .filter((b) => b.type === 'text' && b.text)
          .map((b) => b.text!)
          .join('\n')
      }
      if (!textContent) continue

      const contentLower = textContent.toLowerCase()
      const matchIndex = contentLower.indexOf(queryLower)
      if (matchIndex === -1) continue

      const snippetStart = Math.max(0, matchIndex - 40)
      const snippetEnd = Math.min(textContent.length, matchIndex + queryLength + 40)
      const snippet = (snippetStart > 0 ? '...' : '') +
        textContent.slice(snippetStart, snippetEnd) +
        (snippetEnd < textContent.length ? '...' : '')
      const matchStart = matchIndex - snippetStart + (snippetStart > 0 ? 3 : 0)

      return { messageId, role, snippet, matchStart }
    }
    return null
  } finally {
    rl.close()
    stream.destroy()
  }
}

async function findSessionMessageSnippet(
  sessionId: string,
  query: string,
  maxBytes?: number,
): Promise<string | undefined> {
  if (!query || query.length < 2) return undefined

  const filePath = getAgentSessionMessagesPath(sessionId)
  if (!existsSync(filePath)) return undefined

  try {
    const hit = await findFirstMatchInAgentJsonl(filePath, query.toLowerCase(), query.length, maxBytes)
    return hit?.snippet
  } catch {
    return undefined
  }
}

function createSessionReferenceSearchResult(
  session: AgentSessionMeta,
  workspacesById: ReadonlyMap<string, { name: string; slug: string }>,
  fields: Pick<AgentSessionReferenceSearchResult, 'matchSource' | 'snippet'>,
): AgentSessionReferenceSearchResult {
  const workspace = session.workspaceId ? workspacesById.get(session.workspaceId) : undefined

  return {
    sessionId: session.id,
    title: session.title,
    ...(workspace ? {
      workspaceName: workspace.name,
      workspaceSlug: workspace.slug,
    } : {}),
    updatedAt: session.updatedAt,
    ...fields,
  }
}

/**
 * 搜索可引用的 Agent 会话。
 *
 * 指定工作区时仅返回该工作区；省略工作区时跨工作区搜索。两种模式都排除已归档和当前会话；无关键词时返回最近更新的会话。
 */
export async function searchAgentSessionReferences(input: AgentSessionReferenceSearchInput): Promise<AgentSessionReferenceSearchResult[]> {
  const workspaceId = input?.workspaceId?.trim()

  const query = (input?.query ?? '').trim()
  const queryLower = query.toLowerCase()
  const requestedLimit = Number.isFinite(input?.limit) ? input.limit! : 20
  const limit = Math.min(Math.max(requestedLimit, 1), MAX_SESSION_REFERENCE_LIMIT)
  const workspacesById = new Map(
    listAgentWorkspaces().map((workspace) => [workspace.id, workspace]),
  )

  const candidates = listAgentSessions()
    .filter((session) => !workspaceId || session.workspaceId === workspaceId)
    .filter((session) => !session.archived)
    .filter((session) => !session.memoryDreamMode)
    .filter((session) => session.id !== input?.excludeSessionId)

  const results: AgentSessionReferenceSearchResult[] = []
  let bodyScanCount = 0

  for (const session of candidates) {
    if (results.length >= limit) break

    if (!queryLower) {
      results.push(createSessionReferenceSearchResult(session, workspacesById, {
        matchSource: 'recent',
      }))
      continue
    }

    if (session.title.toLowerCase().includes(queryLower)) {
      results.push(createSessionReferenceSearchResult(session, workspacesById, {
        matchSource: 'title',
      }))
      continue
    }

    // 即使正文预算耗尽，仍继续遍历，确保较旧但标题命中的会话不会漏掉。
    if (bodyScanCount >= MAX_SESSION_REFERENCE_BODY_SCANS) continue
    bodyScanCount += 1

    const snippet = await findSessionMessageSnippet(
      session.id,
      query,
      MAX_SESSION_REFERENCE_BODY_BYTES_PER_FILE,
    )
    if (snippet) {
      results.push(createSessionReferenceSearchResult(session, workspacesById, {
        snippet,
        matchSource: 'message',
      }))
    }
  }

  return results
}
