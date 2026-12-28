/**
 * Agent 工作区管理器
 *
 * 负责 Agent 工作区的 CRUD 操作。
 * - 工作区索引：~/.proma/agent-workspaces.json（轻量元数据）
 * - 工作区目录：~/.proma/agent-workspaces/{slug}/（Agent 的 cwd）
 */

import { readFileSync, writeFileSync, existsSync, readdirSync, cpSync, mkdirSync, statSync, lstatSync, openSync, readSync, closeSync, realpathSync } from 'node:fs'
import { cp as cpAsync, readFile as readFileAsync, realpath as realpathAsync, writeFile as writeFileAsync } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { writeExistingSkillFile } from './skill-file-write'
import { rmSyncWithRetry, renameIfDestinationAbsentWithRetry, renameWithRetry } from './fs-retry'
import { getLocalProjectRootStatus } from './project-root-health'
import { normalizeSshProjectTarget } from './ssh-config-parser'
import { writeJsonFileAtomic, readJsonFileSafe, writeTextFileAtomic } from './safe-file'
import { randomUUID } from 'node:crypto'
import { join, resolve, relative, isAbsolute, dirname, basename } from 'node:path'
import {
  getAgentWorkspacesIndexPath,
  getAgentWorkspacesDir,
  getAgentWorkspacePath,
  getWorkspaceMcpPath,
  getWorkspaceSkillsDir,
  getWorkspaceFilesDir,
  getInactiveSkillsDir,
  getBundledDefaultSkillsDir,
  getLegacyDefaultSkillsCacheDir,
  getDefaultSkillsMigrationStatePath,
  parseSkillVersion,
  isRetiredDefaultSkill,
} from './config-paths'
import { getMainRepoRoot, normalizeGitRoot } from './git-diff-service'
import { collectRepoRootsFromDirs } from './worktree-authorization'
import { listBuiltinMcpServers } from './builtin-mcp/catalog'
import { RESERVED_BUILTIN_KEYS } from './builtin-mcp/baseline'
import {
  assertWorkspaceArchivable,
  assertWorkspaceDeletable,
  migrateStewardWorkspaceNameAndOrder,
  migrateWorkspaceKinds,
  pinStewardWorkspacesFirst,
  STEWARD_WORKSPACE_NAME,
} from './workspace-kind-policy'
export {
  assertWorkspaceArchivable,
  assertWorkspaceDeletable,
  migrateStewardWorkspaceNameAndOrder,
  migrateWorkspaceKinds,
  pinStewardWorkspacesFirst,
  STEWARD_WORKSPACE_NAME,
} from './workspace-kind-policy'
import { inferMcpTransportType, normalizeMcpTransportType } from '@proma/shared'
import type { AgentWorkspace, AgentWorkspaceKind, CreateAgentWorkspaceInput, SshProjectTarget, WorkspaceMcpConfig, SkillMeta, SkillImportSource, OtherWorkspaceSkillsGroup, WorkspaceCapabilities, SkillFileNode, SkillFileContent, WorkspaceMemorySummary, BulkImportSkillItemResult, BulkImportSkillsResult, BulkImportWorkspaceSelection } from '@proma/shared'

interface AgentWorkspacesIndex {
  version: number
  workspaces: AgentWorkspace[]
}

const INDEX_VERSION = 4
const WINDOWS_RESERVED_SLUGS = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9',
])

/** 读取工作区索引文件，自动执行版本迁移 */
function readIndex(): AgentWorkspacesIndex {
  const indexPath = getAgentWorkspacesIndexPath()
  const data = readJsonFileSafe<AgentWorkspacesIndex>(indexPath)

  if (data) {
    // 版本迁移
    if ((data.version ?? 1) < INDEX_VERSION) {
      migrateIndex(data)
    }
    return data
  }

  return { version: INDEX_VERSION, workspaces: [] }
}

function migrateIndex(index: AgentWorkspacesIndex): void {
  const oldVersion = index.version ?? 1

  // v1 → v2: 为所有工作区默认启用 skill-creator
  if (oldVersion < 2) {
    activateSkillCreatorInAllWorkspaces(index)
  }

  // v2 → v3: 补齐工作区类型；旧数据一律视为普通项目
  if (oldVersion < 3) {
    migrateWorkspaceKinds(index)
  }

  // v3 → v4: 「管家」更名为「智能会话」并确保置顶
  if (oldVersion < 4) {
    migrateStewardWorkspaceNameAndOrder(index)
  }

  index.version = INDEX_VERSION
  writeIndex(index)
  console.log(`[Agent 工作区] 索引已迁移: v${oldVersion} → v${INDEX_VERSION}`)
}

/** v1→v2 迁移：将 skills-inactive/skill-creator 移到 skills/ */
function activateSkillCreatorInAllWorkspaces(index: AgentWorkspacesIndex): void {
  for (const workspace of index.workspaces) {
    const activeDir = getWorkspaceSkillsDir(workspace.slug)
    const inactiveDir = getInactiveSkillsDir(workspace.slug)

    const inactivePath = join(inactiveDir, 'skill-creator')
    const activePath = join(activeDir, 'skill-creator')

    if (existsSync(activePath) || !existsSync(inactivePath)) continue

    try {
      if (!existsSync(activeDir)) {
        mkdirSync(activeDir, { recursive: true })
      }
      renameWithRetry(inactivePath, activePath)
      console.log(`[Agent 工作区] 已为 ${workspace.slug} 启用 skill-creator`)
    } catch (err) {
      console.warn(`[Agent 工作区] 启用 skill-creator 失败 (${workspace.slug}):`, err)
    }
  }
}

function writeIndex(index: AgentWorkspacesIndex): void {
  const indexPath = getAgentWorkspacesIndexPath()

  try {
    writeJsonFileAtomic(indexPath, index)
  } catch (error) {
    console.error('[Agent 工作区] 写入索引文件失败:', error)
    throw new Error('写入项目配置索引失败')
  }
}

/** 名称转 URL-safe slug，非 ASCII 名称 fallback 为 workspace-{timestamp} */
function slugify(name: string, existingSlugs: Set<string>): string {
  let base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')

  if (!base) {
    base = `workspace-${Date.now()}`
  }
  if (WINDOWS_RESERVED_SLUGS.has(base)) {
    base = `workspace-${base}`
  }

  let slug = base
  let counter = 1
  while (existingSlugs.has(slug)) {
    slug = `${base}-${counter}`
    counter++
  }

  return slug
}

/** 返回索引中的存储顺序（与 UI 拖拽顺序一致）；返回副本，避免调用方 sort 等操作误改索引数组 */

export function listAgentWorkspaces(): AgentWorkspace[] {
  const index = readIndex()
  // 根目录状态只能通过异步 I/O 取得；这里保持索引读取的纯同步语义，供
  // 不需要展示状态的内部调用复用，避免一次列表操作扫描所有外部项目根。
  return pinStewardWorkspacesFirst(index.workspaces).map((workspace) => ({ ...workspace }))
}

/** 按 updatedAt 降序（桥接/飞书列表等与旧版内联 sort 一致；渲染进程仍用 listAgentWorkspaces） */
export function listAgentWorkspacesByUpdatedAt(): AgentWorkspace[] {
  return listAgentWorkspaces().sort((a, b) => b.updatedAt - a.updatedAt)
}

const PROJECT_ROOT_STATUS_CONCURRENCY = 4

async function mapWithConcurrency<T, U>(
  items: T[],
  concurrency: number,
  mapper: (item: T) => Promise<U>,
): Promise<U[]> {
  const results = new Array<U>(items.length)
  let nextIndex = 0
  const workerCount = Math.min(concurrency, items.length)

  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (true) {
      const currentIndex = nextIndex++
      if (currentIndex >= items.length) return
      results[currentIndex] = await mapper(items[currentIndex]!)
    }
  }))

  return results
}

/** 为 IPC/展示调用异步附加即时状态，绝不修改磁盘索引中的工作区记录。 */
export async function listAgentWorkspacesWithProjectRootStatus(): Promise<AgentWorkspace[]> {
  const workspaces = listAgentWorkspaces()
  return mapWithConcurrency(workspaces, PROJECT_ROOT_STATUS_CONCURRENCY, async (workspace) => {
    const projectRootStatus = await getLocalProjectRootStatus(workspace.projectRootPath)
    return projectRootStatus ? { ...workspace, projectRootStatus } : workspace
  })
}

/** 按指定 ID 顺序重排工作区，未列出的追加到末尾；管家固定置顶且不参与排序 */
export function reorderAgentWorkspaces(orderedIds: string[]): AgentWorkspace[] {
  const index = readIndex()
  const stewardWorkspaces = index.workspaces.filter((w) => w.kind === 'steward')
  const projectWorkspaces = index.workspaces.filter((w) => w.kind !== 'steward')
  const byId = new Map(projectWorkspaces.map((w) => [w.id, w]))
  const reordered: AgentWorkspace[] = []
  for (const id of orderedIds) {
    const ws = byId.get(id)
    if (ws) {
      reordered.push(ws)
      byId.delete(id)
    }
  }
  for (const ws of byId.values()) reordered.push(ws)
  index.workspaces = [...stewardWorkspaces, ...reordered]
  writeIndex(index)
  return index.workspaces
}

export function getAgentWorkspace(id: string): AgentWorkspace | undefined {
  const index = readIndex()
  return index.workspaces.find((w) => w.id === id)
}

/** 按 slug 查找项目，供项目文件根解析使用。 */
export function getAgentWorkspaceBySlug(slug: string): AgentWorkspace | undefined {
  const index = readIndex()
  return index.workspaces.find((w) => w.slug === slug)
}

/**
 * 返回项目文件根。本地目录项目直接使用用户选择的目录；空白项目继续
 * 使用 Proma 托管的 workspace-files/，以保持历史项目完全兼容。
 */
export function getProjectFilesPath(workspaceSlug: string): string {
  return getAgentWorkspaceBySlug(workspaceSlug)?.projectRootPath ?? getWorkspaceFilesDir(workspaceSlug)
}

type InternalCreateWorkspaceInput = CreateAgentWorkspaceInput & { kind?: AgentWorkspaceKind }

interface CreateWorkspaceInternalOptions {
  /** 指定固定 slug；用于管家等保留工作区。 */
  slugOverride?: string
  /** 跳过名称唯一性检查；仅内部保留工作区使用。 */
  skipDuplicateNameCheck?: boolean
}

async function createWorkspaceInternal(
  input: string | InternalCreateWorkspaceInput,
  options: CreateWorkspaceInternalOptions = {},
): Promise<AgentWorkspace> {
  const { name, projectRootPath, sshTarget, kind } = typeof input === 'string'
    ? { name: input, projectRootPath: undefined, sshTarget: undefined, kind: undefined }
    : input
  if (projectRootPath && sshTarget) {
    throw new Error('本地项目根目录与 SSH 远端项目配置不能同时设置')
  }
  let normalizedProjectRootPath: string | undefined
  let normalizedSshTarget: SshProjectTarget | undefined

  if (sshTarget) {
    normalizedSshTarget = normalizeSshProjectTarget(sshTarget)
  }

  if (projectRootPath) {
    try {
      normalizedProjectRootPath = await realpathAsync(resolve(projectRootPath))
      const status = await getLocalProjectRootStatus(normalizedProjectRootPath)
      if (status === 'not_directory') {
        throw new Error('选择的路径不是文件夹')
      }
      if (status !== 'available') {
        throw new Error('选择的文件夹不可访问')
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : '无法访问选择的文件夹'
      throw new Error(`项目文件夹无效: ${message}`)
    }
  }

  // 路径校验包含 await，必须在完成后才读取索引并进入无 await 的写入临界区。
  // 这样并发创建/重连不会用过期索引覆盖其他工作区变更。
  const index = readIndex()
  const duplicate = options.skipDuplicateNameCheck
    ? undefined
    : index.workspaces.find((w) => w.name === name)
  if (duplicate) {
    throw new Error(`项目名称「${name}」已存在`)
  }

  const existingSlugs = new Set(index.workspaces.map((w) => w.slug))
  if (options.slugOverride && existingSlugs.has(options.slugOverride)) {
    throw new Error(`工作区目录名「${options.slugOverride}」已被占用`)
  }
  const slug = options.slugOverride ?? slugify(name, existingSlugs)
  const now = Date.now()
  const workspace: AgentWorkspace = {
    id: randomUUID(),
    name,
    slug,
    kind: kind ?? 'project',
    ...(normalizedProjectRootPath ? { projectRootPath: normalizedProjectRootPath } : {}),
    ...(normalizedSshTarget ? { sshTarget: normalizedSshTarget } : {}),
    createdAt: now,
    updatedAt: now,
  }

  try {
    getAgentWorkspacePath(slug)
  } catch (error) {
    const workspacesRoot = resolve(getAgentWorkspacesDir())
    const workspaceDir = resolve(join(workspacesRoot, slug))
    const relativePath = relative(workspacesRoot, workspaceDir)
    if (relativePath && !relativePath.startsWith('..') && !isAbsolute(relativePath) && existsSync(workspaceDir)) {
      try {
        rmSyncWithRetry(workspaceDir, { recursive: true, force: true })
      } catch (cleanupError) {
        console.warn(`[Agent 工作区] 创建失败后清理目录失败 (${slug}):`, cleanupError)
      }
    }
    console.error(`[Agent 工作区] 创建工作区失败 (${name}, slug: ${slug}):`, error)
    throw new Error(`创建项目失败: ${(error as Error)?.message ?? '初始化项目目录失败'}`)
  }

  // 新建普通项目排在普通项目最前，但始终位于智能会话工作区之后，避免把智能会话推下去。
  index.workspaces = pinStewardWorkspacesFirst([workspace, ...index.workspaces])
  writeIndex(index)

  console.log(`[Agent 工作区] 已创建工作区: ${name} (slug: ${slug})`)
  return normalizedProjectRootPath ? { ...workspace, projectRootStatus: 'available' } : workspace
}

export async function createAgentWorkspace(input: string | CreateAgentWorkspaceInput): Promise<AgentWorkspace> {
  return createWorkspaceInternal(input)
}

const STEWARD_WORKSPACE_SLUG = 'steward'

/** 读取管家工作区；不存在时返回 undefined。 */
export function getStewardWorkspace(): AgentWorkspace | undefined {
  return readIndex().workspaces.find((w) => w.kind === 'steward')
}

/**
 * 确保管家工作区存在。
 *
 * 已存在时直接返回，不重复创建；slug 固定为 `steward`，若被普通项目占用则
 * 明确报错而不是自动改名，避免管家到底指向哪个目录变得不可预测。
 */
export async function ensureStewardWorkspace(): Promise<AgentWorkspace> {
  const existing = getStewardWorkspace()
  if (existing) return existing

  return createWorkspaceInternal(
    { name: STEWARD_WORKSPACE_NAME, kind: 'steward' },
    { slugOverride: STEWARD_WORKSPACE_SLUG, skipDuplicateNameCheck: true },
  )
}

/** 更新工作区名称（slug 和目录不变） */
export async function updateAgentWorkspace(
  id: string,
  updates: { name: string },
): Promise<AgentWorkspace> {
  const index = readIndex()
  const idx = index.workspaces.findIndex((w) => w.id === id)

  if (idx === -1) {
    throw new Error(`项目不存在: ${id}`)
  }

  const existing = index.workspaces[idx]!

  const duplicate = index.workspaces.find((w) => w.id !== id && w.name === updates.name)
  if (duplicate) {
    throw new Error(`项目名称「${updates.name}」已存在`)
  }

  const updated: AgentWorkspace = {
    ...existing,
    name: updates.name,
    updatedAt: Date.now(),
  }

  index.workspaces[idx] = updated
  writeIndex(index)

  console.log(`[Agent 工作区] 已更新工作区: ${updated.name} (${updated.id})`)
  const projectRootStatus = await getLocalProjectRootStatus(updated.projectRootPath)
  return projectRootStatus ? { ...updated, projectRootStatus } : updated
}

/** 将本地项目重新关联到一个已有文件夹，保留项目、会话与配置。 */
export async function relinkAgentWorkspaceProjectRoot(id: string, projectRootPath: string): Promise<AgentWorkspace> {
  let normalizedProjectRootPath: string
  try {
    normalizedProjectRootPath = await realpathAsync(resolve(projectRootPath))
    const status = await getLocalProjectRootStatus(normalizedProjectRootPath)
    if (status === 'not_directory') {
      throw new Error('选择的路径不是文件夹')
    }
    if (status !== 'available') {
      throw new Error('选择的文件夹不可访问')
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : '无法访问选择的文件夹'
    throw new Error(`项目文件夹无效: ${message}`)
  }

  // 与创建同理：根路径检查完成后重新读取索引，避免异步等待期间的其他
  // 工作区写入被旧快照覆盖。
  const index = readIndex()
  const idx = index.workspaces.findIndex((workspace) => workspace.id === id)
  if (idx === -1) throw new Error(`项目不存在: ${id}`)

  const updated: AgentWorkspace = {
    ...index.workspaces[idx]!,
    projectRootPath: normalizedProjectRootPath,
    updatedAt: Date.now(),
  }
  index.workspaces[idx] = updated
  writeIndex(index)
  console.log(`[Agent 工作区] 已重新关联项目根: ${updated.name} → ${normalizedProjectRootPath}`)
  return { ...updated, projectRootStatus: 'available' }
}

/** 在本地项目原路径恢复一个空目录。仅允许路径确实缺失时执行。 */
export async function restoreAgentWorkspaceProjectRoot(id: string): Promise<AgentWorkspace> {
  const initialIndex = readIndex()
  const initialWorkspace = initialIndex.workspaces.find((workspace) => workspace.id === id)
  if (!initialWorkspace) throw new Error(`项目不存在: ${id}`)
  if (!initialWorkspace.projectRootPath) throw new Error('该项目不是本地项目')

  const projectRootPath = initialWorkspace.projectRootPath
  const status = await getLocalProjectRootStatus(projectRootPath)
  if (status !== 'missing') {
    throw new Error('只能恢复已缺失的本地项目根目录')
  }

  // 根状态检查会让出事件循环；恢复前重新读取索引，拒绝对等待期间已删除
  // 或已重新关联的项目根产生副作用。mkdir 保持原有同步语义，避免检查后
  // 再次让出事件循环而在旧路径创建目录。
  const latestIndex = readIndex()
  const latestWorkspace = latestIndex.workspaces.find((workspace) => workspace.id === id)
  if (!latestWorkspace) throw new Error('项目已删除，无法恢复原项目根目录')
  if (latestWorkspace.projectRootPath !== projectRootPath) {
    throw new Error('项目根目录已变更，请重试恢复操作')
  }

  mkdirSync(projectRootPath, { recursive: true })
  console.log(`[Agent 工作区] 已在原路径恢复空项目根: ${projectRootPath}`)
  return { ...latestWorkspace, projectRootStatus: 'available' }
}

/**
 * 归档项目：只写 archivedAt，保留目录、会话、记忆与技能。
 * 归档不等于删除，恢复时不需要重建任何数据。
 */
export function archiveAgentWorkspace(id: string): AgentWorkspace {
  const index = readIndex()
  const workspace = index.workspaces.find((item) => item.id === id)
  if (!workspace) throw new Error(`项目不存在: ${id}`)
  assertWorkspaceArchivable(workspace)
  if (workspace.archivedAt) return workspace

  const now = Date.now()
  workspace.archivedAt = now
  workspace.updatedAt = now
  writeIndex(index)
  console.log(`[Agent 工作区] 已归档项目: ${workspace.name} (${workspace.slug})`)
  return workspace
}

/** 恢复归档项目；目录与会话保持不变。 */
export function restoreAgentWorkspace(id: string): AgentWorkspace {
  const index = readIndex()
  const workspace = index.workspaces.find((item) => item.id === id)
  if (!workspace) throw new Error(`项目不存在: ${id}`)
  if (!workspace.archivedAt) return workspace

  delete workspace.archivedAt
  workspace.updatedAt = Date.now()
  writeIndex(index)
  console.log(`[Agent 工作区] 已恢复项目: ${workspace.name} (${workspace.slug})`)
  return workspace
}

/** 删除工作区索引条目及其本地目录 */
export function deleteAgentWorkspace(id: string): void {
  const index = readIndex()
  const idx = index.workspaces.findIndex((w) => w.id === id)

  if (idx === -1) {
    throw new Error(`项目不存在: ${id}`)
  }

  const target = index.workspaces[idx]!
  assertWorkspaceDeletable(target)
  if (index.workspaces.length <= 1) {
    throw new Error('至少需要保留一个项目')
  }

  const workspacesRoot = resolve(getAgentWorkspacesDir())
  const workspaceDir = resolve(join(workspacesRoot, target.slug))
  const relativePath = relative(workspacesRoot, workspaceDir)
  if (!relativePath || relativePath.startsWith('..') || isAbsolute(relativePath)) {
    throw new Error(`项目配置目录路径异常，已跳过删除: ${workspaceDir}`)
  }

  // 先移除索引条目并落盘，再删目录：
  // 即使随后 rmSync 失败，也只会残留一个无引用目录（无害，可被同 slug 重建覆盖），
  // 而不会留下指向已删目录的孤儿索引条目导致 UI 状态不一致
  const removed = index.workspaces.splice(idx, 1)[0]!
  writeIndex(index)

  if (existsSync(workspaceDir)) {
    try {
      rmSyncWithRetry(workspaceDir, { recursive: true, force: true })
      console.log(`[Agent 工作区] 已删除工作区目录: ${workspaceDir}`)
    } catch (error) {
      console.warn(`[Agent 工作区] 删除工作区目录失败，已残留无引用目录 (${target.slug}):`, error)
    }
  }

  console.log(`[Agent 工作区] 已删除工作区: ${removed.name} (slug: ${removed.slug})`)
}

/** 确保默认工作区存在，首次启动时自动创建（slug: default） */
export function ensureDefaultWorkspace(): AgentWorkspace {
  const index = readIndex()
  let defaultWs = index.workspaces.find((w) => w.slug === 'default')

  if (!defaultWs) {
    const now = Date.now()
    defaultWs = {
      id: randomUUID(),
      name: '默认项目',
      slug: 'default',
      kind: 'project',
      createdAt: now,
      updatedAt: now,
    }

    getAgentWorkspacePath('default')

    index.workspaces.push(defaultWs)
    writeIndex(index)

    console.log('[Agent 工作区] 已创建默认项目')
  }

  migrateWorkspaceInstructionFiles()
  migrateWorkspaceAutoMemoryDirectories()
  return defaultWs
}

// ===== 内置 Skills（应用 bundle 共享只读根） =====

/** 内置 Skill 只读时的统一错误文案。 */
export const BUNDLED_SKILL_READ_ONLY_MESSAGE = 'PROMA 内置 Skill 为共享只读，请先复制为项目副本后再编辑'

function isSafeSkillSlug(value: string): boolean {
  return value.length > 0
    && value !== '.'
    && value !== '..'
    && !value.includes('/')
    && !value.includes('\\')
    && !value.includes('\u0000')
}

/** 获取某个内置 Skill 在应用 bundle 内的目录；不存在时返回 null。 */
export function getBundledDefaultSkillFolder(skillSlug: string): string | null {
  if (!isSafeSkillSlug(skillSlug) || isRetiredDefaultSkill(skillSlug)) return null
  const root = getBundledDefaultSkillsDir()
  if (!root) return null
  const skillDir = join(root, skillSlug)
  return existsSync(join(skillDir, 'SKILL.md')) ? skillDir : null
}

export function isBundledDefaultSkill(skillSlug: string): boolean {
  return getBundledDefaultSkillFolder(skillSlug) !== null
}

/** 扫描应用内置 Skills，并按当前工作区的禁用名单设置 enabled。 */
function getBundledDefaultSkills(workspaceSlug: string): SkillMeta[] {
  const root = getBundledDefaultSkillsDir()
  if (!root) return []
  const disabled = getDisabledDefaultSkillSlugs(workspaceSlug)
  return scanSkillsInDir(root, true)
    .filter((skill) => !isRetiredDefaultSkill(skill.slug))
    .map((skill) => ({
      ...skill,
      source: 'builtin' as const,
      enabled: !disabled.has(skill.slug),
    }))
}

export function readBundledSkillContent(skillSlug: string): string | undefined {
  const folder = getBundledDefaultSkillFolder(skillSlug)
  if (!folder) return undefined
  const mdPath = join(folder, 'SKILL.md')
  if (!existsSync(mdPath)) return undefined
  return readFileSync(mdPath, 'utf-8')
}

// ===== 旧版内置 Skills 副本迁移（一次性） =====

const DEFAULT_SKILLS_MIGRATION_VERSION = 2

interface DefaultSkillsMigrationState {
  version: number
  migratedAt: string
}

function hasCompletedDefaultSkillsMigration(): boolean {
  const statePath = getDefaultSkillsMigrationStatePath()
  if (!existsSync(statePath)) return false
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf-8')) as Partial<DefaultSkillsMigrationState>
    return parsed.version === DEFAULT_SKILLS_MIGRATION_VERSION
  } catch {
    return false
  }
}

/** 旧副本与基准比对时忽略的运行时生成目录/文件（不属于用户对 Skill 的修改）。 */
const SKILL_COMPARISON_IGNORE_NAMES = new Set([
  '.git',
  '.DS_Store',
  'node_modules',
  'dist',
  '.next',
  '.cache',
  '.turbo',
  '__pycache__',
  '__pypackages__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.hypothesis',
  '.gradle',
])

const SKILL_COMPARISON_MAX_FILE_BYTES = 16 * 1024 * 1024

/** 对比文本文件时统一换行（旧版 Windows 副本可能是 CRLF），二进制按原始字节。 */
function normalizeSkillFileContent(buffer: Buffer): Buffer {
  if (buffer.includes(0)) return buffer
  const text = buffer.toString('utf8')
  // 非合法 UTF-8（二进制）按原始字节比较，避免替换字符把不同内容折叠成相同值。
  if (!Buffer.from(text, 'utf8').equals(buffer)) return buffer
  return Buffer.from(text.replace(/\r\n/g, '\n'), 'utf8')
}

/** 读取 Skill 目录下可比对的文件集；过大文件保守视为已修改，避免迁移时大内存读取。 */
function collectComparableSkillFiles(rootDir: string): Map<string, Buffer> | null {
  const files = new Map<string, Buffer>()
  const walk = (dir: string): boolean => {
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return false
    }
    for (const entry of entries) {
      if (SKILL_COMPARISON_IGNORE_NAMES.has(entry.name)) continue
      if (entry.isFile() && entry.name.endsWith('.pyc')) continue
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!walk(fullPath)) return false
        continue
      }
      if (!entry.isFile()) return false
      try {
        if (statSync(fullPath).size > SKILL_COMPARISON_MAX_FILE_BYTES) return false
        files.set(
          relative(rootDir, fullPath).replace(/\\/g, '/'),
          normalizeSkillFileContent(readFileSync(fullPath)),
        )
      } catch {
        return false
      }
    }
    return true
  }
  return walk(rootDir) ? files : null
}

/** 判断旧工作区副本与基准目录是否内容一致（忽略换行差异与运行噪声）。 */
function areSkillDirectoriesIdentical(aDir: string, bDir: string): boolean {
  const aFiles = collectComparableSkillFiles(aDir)
  const bFiles = collectComparableSkillFiles(bDir)
  if (!aFiles || !bFiles || aFiles.size !== bFiles.size) return false
  for (const [relativePath, aContent] of aFiles) {
    const bContent = bFiles.get(relativePath)
    if (!bContent || !aContent.equals(bContent)) return false
  }
  return true
}

function migrateWorkspaceLegacyDefaultSkills(
  workspace: AgentWorkspace,
  bundleRoot: string,
  defaultSlugs: ReadonlySet<string>,
  legacyCacheRoot: string | null,
  legacyCacheSlugs: ReadonlySet<string>,
): void {
  const workspaceDir = getAgentWorkspacePath(workspace.slug)
  const skillDirs = [
    { state: 'active', dir: join(workspaceDir, 'skills') },
    { state: 'inactive', dir: join(workspaceDir, 'skills-inactive') },
  ]
  const disabled = new Set(getDisabledDefaultSkillSlugs(workspace.slug))
  let disabledChanged = false

  for (const { state, dir } of skillDirs) {
    if (!existsSync(dir)) continue
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (err) {
      console.warn(`[Agent 工作区] 读取旧 Skill 目录失败 (${workspace.slug}/${state}):`, err)
      continue
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const slug = entry.name
      const legacyPath = join(dir, slug)
      try {
        if (isRetiredDefaultSkill(slug)) {
          rmSyncWithRetry(legacyPath, { recursive: true, force: true })
          console.log(`[Agent 工作区] 已清理退役内置 Skill 副本: ${workspace.slug}/${slug} (${state})`)
          continue
        }
        const isBundleDefault = defaultSlugs.has(slug)
        const isLegacyCachedDefault = legacyCacheRoot !== null && legacyCacheSlugs.has(slug)
        if (!isBundleDefault && !isLegacyCachedDefault) continue

        // 以当前 bundle 与旧版缓存模板任一一致作为“未修改旧副本”的判据：
        // 旧缓存可能落后于当前 bundle（甚至含已退役 slug），但其副本仍是自动复制的旧默认 Skill。
        const referencePaths: string[] = []
        if (isBundleDefault) referencePaths.push(join(bundleRoot, slug))
        if (isLegacyCachedDefault && legacyCacheRoot) referencePaths.push(join(legacyCacheRoot, slug))
        const identical = referencePaths.some((reference) => areSkillDirectoriesIdentical(legacyPath, reference))
        if (state === 'inactive') {
          if (!disabled.has(slug)) {
            disabled.add(slug)
            disabledChanged = true
          }
          if (identical) {
            rmSyncWithRetry(legacyPath, { recursive: true, force: true })
            console.log(`[Agent 工作区] 已移除旧内置 Skill 副本并保留停用状态: ${workspace.slug}/${slug}`)
          } else {
            console.log(`[Agent 工作区] 保留用户修改过的停用 Skill 副本: ${workspace.slug}/${slug}`)
          }
        } else if (identical) {
          rmSyncWithRetry(legacyPath, { recursive: true, force: true })
          console.log(`[Agent 工作区] 已移除旧内置 Skill 副本: ${workspace.slug}/${slug}`)
        } else {
          if (disabled.delete(slug)) disabledChanged = true
          console.log(`[Agent 工作区] 保留用户修改过的 Skill 作为项目覆盖: ${workspace.slug}/${slug}`)
        }
      } catch (err) {
        console.warn(`[Agent 工作区] 迁移旧内置 Skill 副本失败 (${workspace.slug}/${slug}):`, err)
      }
    }
  }

  if (disabledChanged) {
    const config = readWorkspaceConfig(workspace.slug)
    writeWorkspaceConfig(workspace.slug, {
      ...config,
      disabledDefaultSkillSlugs: [...disabled].sort(),
    })
  }
}

/**
 * 一次性迁移旧版默认 Skills 副本到共享只读根模型。
 *
 * - 工作区中与当前 bundle 或旧版缓存模板一致的内置副本：删除；位于 skills-inactive/ 时写入该工作区禁用名单
 *   （比对忽略 CRLF 换行差异与 __pycache__ / .pyc 等运行噪声）
 * - 工作区中被用户修改过的内置副本：保留为项目级覆盖，不加入禁用名单（停用副本仍保留停用状态）
 * - 退役内置副本（含闭源版遗留默认 Skill）与旧版 ~/.proma/default-skills 缓存：清理
 * - 完成后写入版本标记，后续启动直接跳过
 */
export function migrateLegacyDefaultSkills(): void {
  if (hasCompletedDefaultSkillsMigration()) return

  const bundleRoot = getBundledDefaultSkillsDir()
  if (!bundleRoot) {
    console.warn('[Agent 工作区] 未找到内置 default-skills 目录，跳过旧内置 Skill 迁移')
    return
  }

  const defaultSlugs = new Set(
    scanSkillsInDir(bundleRoot, true)
      .map((skill) => skill.slug)
      .filter((slug) => !isRetiredDefaultSkill(slug)),
  )

  const legacyCacheDir = getLegacyDefaultSkillsCacheDir()
  const legacyCacheRoot = existsSync(legacyCacheDir) ? legacyCacheDir : null
  const legacyCacheSlugs = new Set(
    legacyCacheRoot
      ? scanSkillsInDir(legacyCacheRoot, true).map((skill) => skill.slug)
      : [],
  )

  const index = readIndex()
  for (const workspace of index.workspaces) {
    migrateWorkspaceLegacyDefaultSkills(workspace, bundleRoot, defaultSlugs, legacyCacheRoot, legacyCacheSlugs)
  }

  if (legacyCacheRoot) {
    try {
      rmSyncWithRetry(legacyCacheDir, { recursive: true, force: true })
      console.log(`[Agent 工作区] 已清理旧版默认 Skills 缓存: ${legacyCacheDir}`)
    } catch (err) {
      console.warn('[Agent 工作区] 清理旧版默认 Skills 缓存失败:', err)
    }
  }

  try {
    writeJsonFileAtomic(getDefaultSkillsMigrationStatePath(), {
      version: DEFAULT_SKILLS_MIGRATION_VERSION,
      migratedAt: new Date().toISOString(),
    } satisfies DefaultSkillsMigrationState)
  } catch (err) {
    console.warn('[Agent 工作区] 写入内置 Skills 迁移标记失败，将在下次启动重试:', err)
    throw err
  }
  console.log(`[Agent 工作区] 内置 Skills 共享根迁移完成（检查工作区 ${index.workspaces.length} 个）`)
}

// ===== MCP 配置管理 =====

function normalizeWorkspaceMcpConfig(config: Partial<WorkspaceMcpConfig>): WorkspaceMcpConfig {
  const servers: WorkspaceMcpConfig['servers'] = {}
  const rawServers = config.servers ?? {}

  for (const [name, rawEntry] of Object.entries(rawServers)) {
    if (!rawEntry || typeof rawEntry !== 'object') continue
    if (RESERVED_BUILTIN_KEYS.has(name)) {
      console.warn(`[Agent 工作区] MCP 服务器 "${name}" 与内置 MCP 保留名冲突，已忽略（内置 MCP 不写入 mcp.json）`)
      continue
    }

    const entryRecord = { ...(rawEntry as unknown as Record<string, unknown>) }
    const entry = entryRecord as unknown as WorkspaceMcpConfig['servers'][string] & { type?: unknown }
    const normalizedType = normalizeMcpTransportType(entry.type)

    if (normalizedType) {
      if (entry.type !== normalizedType) {
        console.log(`[Agent 工作区] MCP 服务器 "${name}" 的 type "${String(entry.type)}" 已规范化为 "${normalizedType}"`)
      }
      entry.type = normalizedType
    } else if (!entry.type) {
      entry.type = inferMcpTransportType(entry)
      console.log(`[Agent 工作区] MCP 服务器 "${name}" 缺少 type 字段，已自动推断为 "${entry.type}"`)
    }

    servers[name] = entry as WorkspaceMcpConfig['servers'][string]
  }

  return { servers }
}

export function getWorkspaceMcpConfig(workspaceSlug: string): WorkspaceMcpConfig {
  const mcpPath = getWorkspaceMcpPath(workspaceSlug)

  if (!existsSync(mcpPath)) {
    return { servers: {} }
  }

  try {
    const raw = readFileSync(mcpPath, 'utf-8')
    const parsed = JSON.parse(raw) as Partial<WorkspaceMcpConfig>
    return normalizeWorkspaceMcpConfig(parsed)
  } catch (error) {
    console.error('[Agent 工作区] 读取 MCP 配置失败:', error)
    return { servers: {} }
  }
}

export function saveWorkspaceMcpConfig(workspaceSlug: string, config: WorkspaceMcpConfig): void {
  const mcpPath = getWorkspaceMcpPath(workspaceSlug)

  try {
    writeJsonFileAtomic(mcpPath, normalizeWorkspaceMcpConfig(config))
    console.log(`[Agent 工作区] 已保存 MCP 配置: ${workspaceSlug}`)
  } catch (error) {
    console.error('[Agent 工作区] 保存 MCP 配置失败:', error)
    throw new Error('保存 MCP 配置失败')
  }
}

// ===== Skill 目录扫描 =====

/** 解析 SKILL.md 的 YAML frontmatter，支持单行值、block scalar（`|` / `>`）和多行缩进 */
function parseSkillFrontmatter(content: string, slug: string, enabled: boolean): SkillMeta {
  const meta: SkillMeta = { slug, name: slug, enabled }

  // 移除 UTF-8 BOM（﻿），确保 YAML frontmatter 匹配不受 BOM 干扰
  if (content.charCodeAt(0) === 0xFEFF) content = content.slice(1)

  const fmMatch = content.match(/^---\s*\n([\s\S]*?)\n---/)
  if (!fmMatch) return meta

  const yaml = fmMatch[1]
  if (!yaml) return meta

  const validKeys = new Set(['name', 'description', 'group', 'icon', 'version'])
  const entries: Record<string, string> = {}
  let currentKey = ''
  let isFolded = false

  for (const line of yaml.split('\n')) {
    const indented = /^\s/.test(line)

    if (!indented) {
      const colonIdx = line.indexOf(':')
      if (colonIdx === -1) { currentKey = ''; continue }

      const key = line.slice(0, colonIdx).trim()
      const raw = line.slice(colonIdx + 1).trim()

      if (!validKeys.has(key)) { currentKey = ''; isFolded = false; continue }

      if (raw === '|' || raw === '>') {
        currentKey = key
        isFolded = raw === '>'
        entries[key] = ''
        continue
      }

      currentKey = key
      isFolded = false
      entries[key] = raw.replace(/^["']|["']$/g, '')
    } else if (currentKey) {
      const text = line.trim()
      if (!text) { if (entries[currentKey]) entries[currentKey] += '\n'; continue }
      const sep = isFolded ? ' ' : '\n'
      entries[currentKey] = entries[currentKey] ? entries[currentKey] + sep + text : text
    }
  }

  if (entries.name) meta.name = entries.name.trim()
  if (entries.description) meta.description = entries.description.trim()
  if (entries.group) meta.group = entries.group.trim()
  if (entries.icon) meta.icon = entries.icon.trim()
  if (entries.version) meta.version = entries.version.trim()

  return meta
}

// ===== 工作区能力摘要 =====

export function getWorkspaceCapabilities(workspaceSlug: string): WorkspaceCapabilities {
  const mcpConfig = getWorkspaceMcpConfig(workspaceSlug)
  // 能力摘要供 UI 状态展示和变更提示使用；保留 inactive Skill 才能将
  // skills/ ↔ skills-inactive/ 的移动识别为启用/关闭，而非移除/新增。
  // 同时合并共享内置根并按工作区禁用名单计算 enabled（Agent 运行时同源过滤）。
  const skills = getAllWorkspaceSkills(workspaceSlug)
  const builtinMcpServers = listBuiltinMcpServers()
  const memory = getWorkspaceMemorySummary(workspaceSlug)

  const mcpServers = Object.entries(mcpConfig.servers ?? {}).map(([name, entry]) => ({
    name,
    enabled: entry.enabled,
    type: entry.type,
    // Do not cross the IPC boundary with the server-provided diagnostic message:
    // it may contain endpoint details. The success bit and timestamp are enough
    // for catalog status and # MCP eligibility.
    ...(entry.lastTestResult ? {
      lastTestResult: {
        success: entry.lastTestResult.success,
        timestamp: entry.lastTestResult.timestamp,
      },
    } : {}),
  }))

  return { mcpServers, builtinMcpServers, skills, memory }
}

export function deleteWorkspaceSkill(workspaceSlug: string, skillSlug: string): void {
  const skillPath = resolveSkillDir(workspaceSlug, skillSlug)
  if (!skillPath) {
    throw new Error(`Skill 不存在: ${skillSlug}`)
  }

  rmSyncWithRetry(skillPath, { recursive: true, force: true })
  console.log(`[Agent 工作区] 已删除 Skill: ${workspaceSlug}/${skillSlug}`)
}

/** 扫描指定目录下的 Skills，供 getAllWorkspaceSkills 等上层复用 */
function isSkillDirectoryEntry(dir: string, entry: Dirent): boolean {
  if (entry.isDirectory()) return true
  if (!entry.isSymbolicLink()) return false

  try {
    return statSync(join(dir, entry.name)).isDirectory()
  } catch {
    return false
  }
}

export function scanSkillsInDir(dir: string, enabled: boolean): SkillMeta[] {
  const skills: SkillMeta[] = []

  try {
    const entries = readdirSync(dir, { withFileTypes: true })

    for (const entry of entries) {
      if (!isSkillDirectoryEntry(dir, entry)) continue

      const skillMdPath = join(dir, entry.name, 'SKILL.md')
      if (!existsSync(skillMdPath)) continue

      try {
        const content = readFileSync(skillMdPath, 'utf-8')
        const meta = parseSkillFrontmatter(content, entry.name, enabled)

        // 如果是导入的 Skill，读取来源信息并检测更新
        const importSource = readSkillImportSource(join(dir, entry.name))
        if (importSource) {
          meta.importSource = importSource
          const sourceSkillDir = resolveSkillDir(importSource.sourceWorkspaceSlug, entry.name)
          if (sourceSkillDir) {
            const currentSourceVersion = parseSkillVersion(sourceSkillDir)
            meta.hasUpdate = isNewerVersion(currentSourceVersion, importSource.sourceVersion)
          }
        }

        skills.push(meta)
      } catch {
        console.warn(`[Agent 工作区] 解析 Skill 失败: ${entry.name}`)
      }
    }
  } catch {
    // 目录可能不存在
  }

  return skills
}

/** 扫描工作区自身 skills/ 与 skills-inactive/（不含应用内置共享根）。 */
export function getWorkspaceLocalSkills(workspaceSlug: string): SkillMeta[] {
  const activeSkills = scanSkillsInDir(getWorkspaceSkillsDir(workspaceSlug), true)
  const inactiveSkills = scanSkillsInDir(getInactiveSkillsDir(workspaceSlug), false)
  return [...activeSkills, ...inactiveSkills]
}

/** 工作区是否已有同名本地 Skill（active 或 inactive，含覆盖内置的副本）。 */
export function hasWorkspaceLocalSkill(workspaceSlug: string, skillSlug: string): boolean {
  return resolveSkillDir(workspaceSlug, skillSlug) !== null
}

/** 当前工作区已停用（skills-inactive/）的本地 Skill slug 列表，用于运行时遮蔽同名共享 Skill。 */
export function getInactiveWorkspaceSkillSlugs(workspaceSlug: string): string[] {
  return scanSkillsInDir(getInactiveSkillsDir(workspaceSlug), false).map((skill) => skill.slug)
}

/**
 * 获取工作区可见的全部 Skills：
 * - 工作区自身 skills/（active + inactive）优先；
 * - 其后是应用内置共享只读根中的 Skill（被工作区同名项遮罩，并按工作区禁用名单设置 enabled）。
 */
export function getAllWorkspaceSkills(workspaceSlug: string): SkillMeta[] {
  const localSkills = getWorkspaceLocalSkills(workspaceSlug)
  const localSlugs = new Set(localSkills.map((skill) => skill.slug))
  const bundledSkills = getBundledDefaultSkills(workspaceSlug)
    .filter((skill) => !localSlugs.has(skill.slug))
  return [...localSkills, ...bundledSkills]
}

/** 在 skills/ 和 skills-inactive/ 之间移动来切换启用/禁用 */
export function toggleWorkspaceSkill(workspaceSlug: string, skillSlug: string, enabled: boolean): void {
  const activeDir = getWorkspaceSkillsDir(workspaceSlug)
  const inactiveDir = getInactiveSkillsDir(workspaceSlug)

  const srcDir = enabled ? inactiveDir : activeDir
  const destDir = enabled ? activeDir : inactiveDir

  const srcPath = join(srcDir, skillSlug)
  const destPath = join(destDir, skillSlug)

  if (!existsSync(srcPath)) {
    throw new Error(`Skill 不存在: ${skillSlug}`)
  }

  if (existsSync(destPath)) {
    throw new Error(`目标目录已存在同名 Skill: ${skillSlug}`)
  }

  renameWithRetry(srcPath, destPath)
  console.log(`[Agent 工作区] Skill ${enabled ? '启用' : '禁用'}: ${workspaceSlug}/${skillSlug}`)
}

/**
 * 获取其他工作区的 Skill 列表，按工作区分组返回。
 */
export function getOtherWorkspaceSkills(currentSlug: string): OtherWorkspaceSkillsGroup[] {
  const workspaces = listAgentWorkspaces()
  const result: OtherWorkspaceSkillsGroup[] = []

  for (const workspace of workspaces) {
    if (workspace.slug === currentSlug) continue

    const skills = getWorkspaceLocalSkills(workspace.slug)
    if (skills.length === 0) continue

    result.push({
      workspaceName: workspace.name,
      workspaceSlug: workspace.slug,
      skills,
    })
  }

  return result
}

class SkillAlreadyExistsError extends Error {
  readonly code = 'SKILL_ALREADY_EXISTS' as const

  constructor(skillSlug: string) {
    super(`当前项目已存在同名 Skill: ${skillSlug}`)
    this.name = 'SkillAlreadyExistsError'
  }
}

// Async copying allows IPC requests to interleave. Serialize commits for a target
// Skill so duplicate imports remain skips rather than replacing each other.
const pendingSkillImports = new Map<string, Promise<void>>()

async function withSkillImportLock<T>(targetPath: string, operation: () => Promise<T>): Promise<T> {
  const previous = pendingSkillImports.get(targetPath) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  pendingSkillImports.set(targetPath, current)

  await previous
  try {
    return await operation()
  } finally {
    release()
    if (pendingSkillImports.get(targetPath) === current) {
      pendingSkillImports.delete(targetPath)
    }
  }
}

/**
 * 将应用内置 Skill 复制为当前工作区的可编辑副本（fork）。
 *
 * 副本始终落在 skills/（active）并成为项目级 Skill，遮蔽同名内置版本；
 * 不写 .source.json，因此不会参与“从源工作区更新”的导入同步流程。
 */
export async function forkBundledDefaultSkill(workspaceSlug: string, skillSlug: string): Promise<SkillMeta> {
  const sourcePath = getBundledDefaultSkillFolder(skillSlug)
  if (!sourcePath) {
    throw new Error(`PROMA 内置 Skill 不存在: ${skillSlug}`)
  }

  const targetSkillsDir = getWorkspaceSkillsDir(workspaceSlug)
  const targetPath = join(targetSkillsDir, skillSlug)
  const inactivePath = join(getInactiveSkillsDir(workspaceSlug), skillSlug)

  return withSkillImportLock(targetPath, async () => {
    if (existsSync(targetPath) || existsSync(inactivePath)) {
      throw new SkillAlreadyExistsError(skillSlug)
    }

    const tempPath = join(targetSkillsDir, `.${skillSlug}.forking-${randomUUID()}`)
    try {
      await cpAsync(sourcePath, tempPath, { recursive: true })
      if (existsSync(inactivePath) || !renameIfDestinationAbsentWithRetry(tempPath, targetPath)) {
        throw new SkillAlreadyExistsError(skillSlug)
      }
      const content = await readFileAsync(join(targetPath, 'SKILL.md'), 'utf-8')
      const meta = parseSkillFrontmatter(content, skillSlug, true)
      console.log(`[Agent 工作区] 已复制内置 Skill 为项目副本: ${workspaceSlug}/${skillSlug}`)
      return meta
    } catch (error) {
      if (existsSync(tempPath)) {
        try {
          rmSyncWithRetry(tempPath, { recursive: true, force: true })
        } catch (cleanupError) {
          console.warn(`[Agent 工作区] 清理内置 Skill 副本临时目录失败: ${tempPath}`, cleanupError)
        }
      }
      throw error
    }
  })
}

/**
 * 从其他工作区导入 Skill 到当前工作区。
 *
 * 复制目录并记录来源元数据（.source.json），支持后续版本检测和同步更新。
 * 导入过程在临时目录中完成，成功后再原子移动到目标目录，避免失败留下残缺 Skill。
 */
async function importSkillFromWorkspace(
  targetSlug: string,
  sourceSlug: string,
  skillSlug: string,
): Promise<SkillMeta> {
  const sourcePath = resolveSkillDir(sourceSlug, skillSlug)

  if (!sourcePath) {
    throw new Error(`来源项目中不存在 Skill: ${skillSlug}`)
  }

  // P0 修复：复制前校验源 SKILL.md 存在，避免产生孤立目录
  const sourceSkillMdPath = join(sourcePath, 'SKILL.md')
  if (!existsSync(sourceSkillMdPath)) {
    throw new Error(`源 Skill 缺少 SKILL.md: ${skillSlug}`)
  }

  const targetSkillsDir = getWorkspaceSkillsDir(targetSlug)
  const targetPath = join(targetSkillsDir, skillSlug)
  const targetInactivePath = join(getInactiveSkillsDir(targetSlug), skillSlug)

  return withSkillImportLock(targetPath, async () => {
    if (existsSync(targetPath) || existsSync(targetInactivePath)) {
      throw new SkillAlreadyExistsError(skillSlug)
    }

    const sourceWorkspace = listAgentWorkspaces().find((w) => w.slug === sourceSlug)
    const importSource: SkillImportSource = {
      sourceWorkspaceSlug: sourceSlug,
      sourceWorkspaceName: sourceWorkspace?.name ?? sourceSlug,
      importedAt: new Date().toISOString(),
      sourceVersion: parseSkillVersion(sourcePath),
    }
    const tempPath = join(targetSkillsDir, `.${skillSlug}.importing-${randomUUID()}`)

    try {
      await cpAsync(sourcePath, tempPath, { recursive: true })

      // 先在临时目录写入来源元数据并解析内容，确保目标目录完整后再移动。
      await writeFileAsync(join(tempPath, SOURCE_META_FILE), JSON.stringify(importSource, null, 2), 'utf-8')
      const content = await readFileAsync(join(tempPath, 'SKILL.md'), 'utf-8')
      const meta = parseSkillFrontmatter(content, skillSlug, true)
      meta.importSource = importSource

      if (existsSync(targetInactivePath) || !renameIfDestinationAbsentWithRetry(tempPath, targetPath)) {
        throw new SkillAlreadyExistsError(skillSlug)
      }
      console.log(`[Agent 工作区] 已从 ${sourceSlug} 导入 Skill: ${targetSlug}/${skillSlug}`)
      return meta
    } catch (error) {
      if (existsSync(tempPath)) {
        try {
          rmSyncWithRetry(tempPath, { recursive: true, force: true })
        } catch (cleanupError) {
          console.warn(`[Agent 工作区] 清理 Skill 临时目录失败: ${tempPath}`, cleanupError)
        }
      }
      throw error
    }
  })
}

// ===== Skill 批量导入 =====

/** 从其他工作区批量导入多个 Skill 到目标工作区（复用单 skill 导入逻辑） */
export async function batchImportSkillsFromWorkspaces(
  targetSlug: string,
  selections: BulkImportWorkspaceSelection[],
): Promise<BulkImportSkillsResult> {
  const items: BulkImportSkillItemResult[] = []
  for (const { sourceSlug, skillSlug } of selections) {
    try {
      const imported = await importSkillFromWorkspace(targetSlug, sourceSlug, skillSlug)
      items.push({ slug: skillSlug, name: imported.name, status: 'imported' })
    } catch (error) {
      const message = error instanceof Error ? error.message : '未知错误'
      items.push({
        slug: skillSlug,
        name: skillSlug,
        status: error instanceof SkillAlreadyExistsError ? 'skipped' : 'failed',
        reason: message,
      })
    }
  }
  return summarizeBulkImport(items)
}

function summarizeBulkImport(items: BulkImportSkillItemResult[]): BulkImportSkillsResult {
  let imported = 0
  let skipped = 0
  let failed = 0
  for (const item of items) {
    if (item.status === 'imported') imported += 1
    else if (item.status === 'skipped') skipped += 1
    else failed += 1
  }
  return { imported, skipped, failed, items }
}

/**
 * 从源工作区同步更新已导入的 Skill（覆盖更新）。
 *
 * - 源不存在：抛出错误，不修改目标
 * - 本地已禁用（skills-inactive）：在 inactive 目录中原地更新，保留 enabled 状态
 */
export function updateSkillFromSource(
  targetSlug: string,
  skillSlug: string,
): SkillMeta {
  const activeDir = getWorkspaceSkillsDir(targetSlug)
  const inactiveDir = getInactiveSkillsDir(targetSlug)

  const targetPath = existsSync(join(activeDir, skillSlug))
    ? join(activeDir, skillSlug)
    : existsSync(join(inactiveDir, skillSlug))
      ? join(inactiveDir, skillSlug)
      : null

  if (!targetPath) {
    throw new Error(`当前项目中不存在 Skill: ${skillSlug}`)
  }

  const existingSource = readSkillImportSource(targetPath)
  if (!existingSource) {
    throw new Error(`Skill ${skillSlug} 不是从其他项目导入的，无法从源更新`)
  }

  const sourcePath = resolveSkillDir(existingSource.sourceWorkspaceSlug, skillSlug)
  if (!sourcePath) {
    throw new Error(`来源项目中不再存在 Skill: ${skillSlug}（来源: ${existingSource.sourceWorkspaceName}）`)
  }

  if (!existsSync(join(sourcePath, 'SKILL.md'))) {
    throw new Error(`源 Skill 缺少 SKILL.md: ${skillSlug}`)
  }

  // 先复制到临时目录，成功后再替换旧目录，确保原子性
  const parentDir = join(targetPath, '..')
  const tmpPath = join(parentDir, `.${skillSlug}.updating`)
  try {
    cpSync(sourcePath, tmpPath, { recursive: true })
  } catch (err) {
    // 复制失败时清理临时目录，保留原目录不变
    if (existsSync(tmpPath)) rmSyncWithRetry(tmpPath, { recursive: true, force: true })
    throw err
  }
  rmSyncWithRetry(targetPath, { recursive: true, force: true })
  renameWithRetry(tmpPath, targetPath)

  // 更新来源元数据（保留原始 importedAt）
  const sourceWorkspace = listAgentWorkspaces().find((w) => w.slug === existingSource.sourceWorkspaceSlug)
  const updatedSource: SkillImportSource = {
    sourceWorkspaceSlug: existingSource.sourceWorkspaceSlug,
    sourceWorkspaceName: sourceWorkspace?.name ?? existingSource.sourceWorkspaceName,
    importedAt: existingSource.importedAt,
    sourceVersion: parseSkillVersion(sourcePath),
  }
  writeSkillImportSource(targetPath, updatedSource)

  const enabled = targetPath === join(activeDir, skillSlug)
  const content = readFileSync(join(targetPath, 'SKILL.md'), 'utf-8')
  const meta = parseSkillFrontmatter(content, skillSlug, enabled)
  meta.importSource = updatedSource
  meta.hasUpdate = false

  console.log(`[Agent 工作区] 已从源更新 Skill: ${targetSlug}/${skillSlug}`)
  return meta
}

// ===== Skill 来源追踪 helpers =====

const SOURCE_META_FILE = '.source.json'

function readSkillImportSource(skillDir: string): SkillImportSource | undefined {
  const p = join(skillDir, SOURCE_META_FILE)
  if (!existsSync(p)) return undefined
  try {
    return readJsonFileSafe<SkillImportSource>(p) ?? undefined
  } catch {
    return undefined
  }
}

function writeSkillImportSource(skillDir: string, source: SkillImportSource): void {
  writeJsonFileAtomic(join(skillDir, SOURCE_META_FILE), source)
}

/** 解析 Skill 所在目录（active 或 inactive），不存在则返回 null */
function resolveSkillDir(workspaceSlug: string, skillSlug: string): string | null {
  const active = join(getWorkspaceSkillsDir(workspaceSlug), skillSlug)
  if (existsSync(active)) return active
  const inactive = join(getInactiveSkillsDir(workspaceSlug), skillSlug)
  if (existsSync(inactive)) return inactive
  return null
}

/** 返回 Skill 的实际目录，避免 renderer 使用可能过期的 Skills 根路径。 */
export function getWorkspaceSkillFolder(workspaceSlug: string, skillSlug: string): string {
  const dir = resolveSkillDir(workspaceSlug, skillSlug)
  if (!dir) throw new Error(`Skill 不存在: ${workspaceSlug}/${skillSlug}`)
  return dir
}

export function readWorkspaceSkillContent(workspaceSlug: string, skillSlug: string): string {
  const dir = getWorkspaceSkillFolder(workspaceSlug, skillSlug)
  const mdPath = join(dir, 'SKILL.md')
  if (!existsSync(mdPath)) throw new Error(`SKILL.md 不存在: ${mdPath}`)
  return readFileSync(mdPath, 'utf-8')
}


export function writeWorkspaceSkillContent(workspaceSlug: string, skillSlug: string, content: string): void {
  const dir = resolveSkillDir(workspaceSlug, skillSlug)
  if (!dir) throw new Error(`Skill 不存在: ${workspaceSlug}/${skillSlug}`)
  writeFileSync(join(dir, 'SKILL.md'), content, 'utf-8')
  console.log(`[Agent 工作区] 已更新 SKILL.md: ${workspaceSlug}/${skillSlug}`)
}

// ===== Skill 子文件管理 =====

/** 单个子文件大小上限（10 MB），超过则拒绝读入到编辑器 */
const SKILL_FILE_SIZE_LIMIT = 10 * 1024 * 1024
/** 文件树递归深度上限，防止异常深嵌套 */
const SKILL_TREE_MAX_DEPTH = 8

const WORKSPACE_AGENTS_MD = 'AGENTS.md'
const LEGACY_WORKSPACE_CLAUDE_MD = 'CLAUDE.md'
const AUTO_MEMORY_DIR = 'memory'
const LEGACY_AUTO_MEMORY_DIR = '.claude/memory'
const AUTO_MEMORY_INDEX = 'MEMORY.md'

function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile()
  } catch {
    return false
  }
}

function isRegularDirectory(path: string): boolean {
  try {
    const stat = lstatSync(path)
    return stat.isDirectory() && !stat.isSymbolicLink()
  } catch {
    return false
  }
}

/**
 * 将 Proma 受管工作区的旧指令文件安全地迁移到 AGENTS.md。
 *
 * 迁移按工作区独立且幂等执行：绝不合并或覆盖内容不同的双文件，
 * 确保升级过程中每条既有规则始终至少保留一份完整副本。
 */
function migrateWorkspaceInstructionFiles(): void {
  const index = readIndex()

  for (const workspace of index.workspaces) {
    const workspaceRoot = getAgentWorkspacePath(workspace.slug)
    const legacyPath = join(workspaceRoot, LEGACY_WORKSPACE_CLAUDE_MD)
    const agentsPath = join(workspaceRoot, WORKSPACE_AGENTS_MD)
    const legacyExists = existsSync(legacyPath)
    const agentsExists = existsSync(agentsPath)

    if (!legacyExists) continue
    if (!isRegularFile(legacyPath)) {
      console.warn(`[Agent 工作区] 跳过非普通 legacy 指令文件: ${legacyPath}`)
      continue
    }
    if (agentsExists && !isRegularFile(agentsPath)) {
      console.warn(`[Agent 工作区] AGENTS.md 不是普通文件，保留 legacy 指令文件: ${agentsPath}`)
      continue
    }

    try {
      if (!agentsExists) {
        if (renameIfDestinationAbsentWithRetry(legacyPath, agentsPath)) {
          console.log(`[Agent 工作区] 已迁移工作区指令: ${workspace.slug}/${LEGACY_WORKSPACE_CLAUDE_MD} → ${WORKSPACE_AGENTS_MD}`)
        } else {
          console.warn(`[Agent 工作区] 迁移期间目标已出现，保留 legacy 指令文件下次重试: ${workspace.slug}`)
        }
        continue
      }

      const legacyContent = readFileSync(legacyPath)
      const agentsContent = readFileSync(agentsPath)
      if (legacyContent.equals(agentsContent)) {
        rmSyncWithRetry(legacyPath, { force: true })
        console.log(`[Agent 工作区] 已清理重复 legacy 指令文件: ${workspace.slug}/${LEGACY_WORKSPACE_CLAUDE_MD}`)
      } else {
        console.warn(`[Agent 工作区] 检测到指令文件冲突，已保留两份文件等待用户处理: ${workspace.slug}`)
      }
    } catch (error) {
      console.warn(`[Agent 工作区] 迁移工作区指令失败，已保留原文件 (${workspace.slug}):`, error)
    }
  }
}

interface WorkspaceAutoMemoryMigrationResult {
  conflictingPaths: string[]
  issue?: NonNullable<WorkspaceMemorySummary['legacyAutoMemory']>['migrationIssue']
  symbolicLinkPath?: string
}

function findSymbolicLinkInDirectory(rootDir: string, currentDir = rootDir): string | undefined {
  const entries = readdirSync(currentDir, { withFileTypes: true })

  for (const entry of entries) {
    const entryPath = join(currentDir, entry.name)
    if (entry.isSymbolicLink()) {
      return relative(rootDir, entryPath).split(/[\\/]/).join('/')
    }
    if (entry.isDirectory()) {
      const nested = findSymbolicLinkInDirectory(rootDir, entryPath)
      if (nested) return nested
    }
  }
  return undefined
}

/**
 * 将旧版 `.claude/memory/` 迁移到工作区根的 `memory/`。
 *
 * 目标目录不存在时使用目录 rename，确保同一卷内迁移原子完成。若用户已经
 * 创建了新目录，则仅移动不冲突的顶层条目；冲突内容继续保留在旧目录，交给
 * 能力中心提示用户处理，绝不覆盖或悄悄合并长期记忆。检测到符号链接或文件
 * 系统错误时安全中止，避免将受管根目录扩展到工作区外。
 */
function migrateWorkspaceAutoMemoryDirectory(workspaceSlug: string): WorkspaceAutoMemoryMigrationResult | undefined {
  const workspaceRoot = getAgentWorkspacePath(workspaceSlug)
  const legacyDir = join(workspaceRoot, LEGACY_AUTO_MEMORY_DIR)
  const memoryDir = join(workspaceRoot, AUTO_MEMORY_DIR)

  if (!existsSync(legacyDir)) return undefined
  if (!isRegularDirectory(legacyDir)) {
    console.warn(`[Agent 工作区] 旧记忆路径不是普通目录，已跳过迁移: ${legacyDir}`)
    return { conflictingPaths: [], issue: 'legacy_path_invalid' }
  }

  let symbolicLinkPath: string | undefined
  try {
    symbolicLinkPath = findSymbolicLinkInDirectory(legacyDir)
  } catch (error) {
    console.warn(`[Agent 工作区] 无法安全扫描旧长期记忆目录，已跳过迁移 (${workspaceSlug}):`, error)
    return { conflictingPaths: [], issue: 'migration_failed' }
  }
  if (symbolicLinkPath) {
    console.warn(`[Agent 工作区] 旧长期记忆包含符号链接，已跳过迁移: ${legacyDir}/${symbolicLinkPath}`)
    return { conflictingPaths: [], issue: 'contains_symbolic_link', symbolicLinkPath }
  }

  if (!existsSync(memoryDir)) {
    try {
      if (renameIfDestinationAbsentWithRetry(legacyDir, memoryDir)) {
        console.log(`[Agent 工作区] 已迁移长期记忆目录: ${workspaceSlug}/${LEGACY_AUTO_MEMORY_DIR} → ${AUTO_MEMORY_DIR}`)
        return undefined
      }
    } catch (error) {
      console.warn(`[Agent 工作区] 迁移长期记忆目录失败，已保留旧目录 (${workspaceSlug}):`, error)
      return { conflictingPaths: [], issue: 'migration_failed' }
    }
  }

  if (!isRegularDirectory(memoryDir)) {
    console.warn(`[Agent 工作区] 新记忆路径不是普通目录，已保留旧目录: ${memoryDir}`)
    return { conflictingPaths: [], issue: 'target_path_invalid' }
  }

  const conflicts: string[] = []
  try {
    for (const entry of readdirSync(legacyDir)) {
      const source = join(legacyDir, entry)
      const target = join(memoryDir, entry)
      if (existsSync(target)) {
        conflicts.push(entry)
        continue
      }
      try {
        if (!renameIfDestinationAbsentWithRetry(source, target)) {
          conflicts.push(entry)
        }
      } catch (error) {
        console.warn(`[Agent 工作区] 迁移长期记忆条目失败，已保留旧条目 (${workspaceSlug}/${entry}):`, error)
        return { conflictingPaths: conflicts.sort(), issue: 'migration_failed' }
      }
    }

    if (readdirSync(legacyDir).length === 0) {
      rmSyncWithRetry(legacyDir, { recursive: true, force: true })
      console.log(`[Agent 工作区] 已清理空的旧长期记忆目录: ${workspaceSlug}/${LEGACY_AUTO_MEMORY_DIR}`)
      return undefined
    }
  } catch (error) {
    console.warn(`[Agent 工作区] 扫描旧长期记忆目录失败，已保留旧目录 (${workspaceSlug}):`, error)
    return { conflictingPaths: conflicts.sort(), issue: 'migration_failed' }
  }

  return { conflictingPaths: conflicts.sort() }
}

/** 在应用启动时迁移全部已知工作区；重复调用不会覆盖新目录内容。 */
function migrateWorkspaceAutoMemoryDirectories(): void {
  const index = readIndex()
  for (const workspace of index.workspaces) {
    migrateWorkspaceAutoMemoryDirectory(workspace.slug)
  }
}

function fileSummary(absPath: string): WorkspaceMemorySummary['agentsMd'] {
  if (!existsSync(absPath)) {
    return { exists: false, path: absPath, size: 0 }
  }
  const st = statSync(absPath)
  return {
    exists: st.isFile(),
    path: absPath,
    size: st.isFile() ? st.size : 0,
    updatedAt: st.mtimeMs,
  }
}

export function getWorkspaceAgentsMdPath(workspaceSlug: string): string {
  return join(getAgentWorkspacePath(workspaceSlug), WORKSPACE_AGENTS_MD)
}

function getWorkspaceAutoMemoryPath(workspaceSlug: string): string {
  migrateWorkspaceAutoMemoryDirectory(workspaceSlug)
  return join(getAgentWorkspacePath(workspaceSlug), AUTO_MEMORY_DIR)
}

/**
 * 只解析工作区记忆目录，不创建目录。
 * 设置页概览需要遍历全部项目，不能因为打开页面就给每个项目建 memory/。
 */
export function resolveWorkspaceAutoMemoryDir(workspaceSlug: string): string {
  return getWorkspaceAutoMemoryPath(workspaceSlug)
}

export function getWorkspaceAutoMemoryDir(workspaceSlug: string): string {
  const dir = getWorkspaceAutoMemoryPath(workspaceSlug)
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  } else if (!isRegularDirectory(dir)) {
    throw new Error(`长期记忆路径不是目录: ${dir}`)
  }
  return dir
}

function resolveAutoMemoryFilePath(memoryDir: string, relativePath: string): string {
  if (typeof relativePath !== 'string' || relativePath.length === 0) {
    throw new Error('相对路径不能为空')
  }
  if (isAbsolute(relativePath)) {
    throw new Error('禁止传入绝对路径')
  }
  const normalized = relativePath.replace(/\\/g, '/')
  const resolved = resolve(memoryDir, normalized)
  const rel = relative(memoryDir, resolved)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('非法路径：禁止访问 auto memory 目录外')
  }
  // 防御 symlink 逃逸：字符串层面的 relative 检查无法识别目录内指向外部的软链接。
  // 对真实存在的最近祖先做 realpath 校验，确保解析后仍落在 memoryDir 之内。
  const memoryRealDir = existsSync(memoryDir) ? realpathSync(memoryDir) : memoryDir
  let probe = resolved
  while (probe !== memoryDir && !existsSync(probe)) {
    const parent = dirname(probe)
    if (parent === probe) break
    probe = parent
  }
  if (existsSync(probe)) {
    const realProbe = realpathSync(probe)
    const realRel = relative(memoryRealDir, realProbe)
    if (realRel.startsWith('..') || isAbsolute(realRel)) {
      throw new Error('非法路径：禁止通过软链接访问 auto memory 目录外')
    }
  }
  return resolved
}

function collectAutoMemorySummary(memoryDir: string): WorkspaceMemorySummary['autoMemory'] {
  let fileCount = 0
  let totalSize = 0
  let updatedAt: number | undefined

  const walk = (dir: string, depth: number): void => {
    if (depth > SKILL_TREE_MAX_DEPTH) return
    let entries: import('node:fs').Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const absPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(absPath, depth + 1)
      } else if (entry.isFile()) {
        const st = statSync(absPath)
        if (isLikelyBinaryFile(absPath, st.size)) continue
        fileCount += 1
        totalSize += st.size
        updatedAt = updatedAt == null ? st.mtimeMs : Math.max(updatedAt, st.mtimeMs)
      }
    }
  }

  walk(memoryDir, 0)
  return {
    directory: memoryDir,
    memoryMdExists: existsSync(join(memoryDir, AUTO_MEMORY_INDEX)),
    fileCount,
    totalSize,
    updatedAt,
  }
}

function buildMemoryFileTree(rootDir: string, currentDir: string, depth: number): SkillFileNode[] {
  if (depth > SKILL_TREE_MAX_DEPTH) return []
  let entries: import('node:fs').Dirent[]
  try {
    entries = readdirSync(currentDir, { withFileTypes: true })
  } catch {
    return []
  }

  const nodes: SkillFileNode[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const absPath = join(currentDir, entry.name)
    const rel = relative(rootDir, absPath).split(/[\\/]/).join('/')

    if (entry.isDirectory()) {
      nodes.push({
        relativePath: rel,
        name: entry.name,
        type: 'directory',
        children: buildMemoryFileTree(rootDir, absPath, depth + 1),
      })
    } else if (entry.isFile()) {
      let size = 0
      let modifiedAt: number | undefined
      try {
        const stat = statSync(absPath)
        size = stat.size
        modifiedAt = stat.mtimeMs
      } catch {
        // ignore
      }
      nodes.push({
        relativePath: rel,
        name: entry.name,
        type: 'file',
        size,
        modifiedAt,
        isText: !isLikelyBinaryFile(absPath, size),
      })
    }
  }

  nodes.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1
    if (a.relativePath === AUTO_MEMORY_INDEX) return -1
    if (b.relativePath === AUTO_MEMORY_INDEX) return 1
    return a.name.localeCompare(b.name)
  })
  return nodes
}

function getWorkspaceInstructionConflict(workspaceSlug: string): WorkspaceMemorySummary['instructionConflict'] {
  const workspaceRoot = getAgentWorkspacePath(workspaceSlug)
  const legacyPath = join(workspaceRoot, LEGACY_WORKSPACE_CLAUDE_MD)
  const agentsPath = join(workspaceRoot, WORKSPACE_AGENTS_MD)
  if (!isRegularFile(legacyPath) || !isRegularFile(agentsPath)) return undefined

  try {
    return readFileSync(legacyPath).equals(readFileSync(agentsPath))
      ? undefined
      : { legacyPath, agentsPath }
  } catch (error) {
    console.warn(`[Agent 工作区] 读取指令迁移冲突状态失败 (${workspaceSlug}):`, error)
    return undefined
  }
}

export function getWorkspaceMemorySummary(workspaceSlug: string): WorkspaceMemorySummary {
  const workspaceRoot = getAgentWorkspacePath(workspaceSlug)
  const memoryDir = getWorkspaceAutoMemoryPath(workspaceSlug)
  const legacyDir = join(workspaceRoot, LEGACY_AUTO_MEMORY_DIR)
  const legacyMigration = existsSync(legacyDir) ? migrateWorkspaceAutoMemoryDirectory(workspaceSlug) : undefined
  const instructionConflict = getWorkspaceInstructionConflict(workspaceSlug)
  return {
    agentsMd: fileSummary(getWorkspaceAgentsMdPath(workspaceSlug)),
    ...(instructionConflict && { instructionConflict }),
    ...(legacyMigration && {
      legacyAutoMemory: {
        directory: legacyDir,
        conflictingPaths: legacyMigration.conflictingPaths,
        ...(legacyMigration.issue && { migrationIssue: legacyMigration.issue }),
        ...(legacyMigration.symbolicLinkPath && { symbolicLinkPath: legacyMigration.symbolicLinkPath }),
      },
    }),
    autoMemory: collectAutoMemorySummary(memoryDir),
  }
}

export function readWorkspaceAgentsMd(workspaceSlug: string): SkillFileContent {
  const abs = getWorkspaceAgentsMdPath(workspaceSlug)
  if (!existsSync(abs)) {
    return { relativePath: WORKSPACE_AGENTS_MD, isText: true, size: 0, content: '' }
  }
  const st = statSync(abs)
  if (!st.isFile()) throw new Error(`${WORKSPACE_AGENTS_MD} 不是文件`)
  if (st.size > SKILL_FILE_SIZE_LIMIT) {
    throw new Error(`文件过大（${(st.size / 1024 / 1024).toFixed(2)} MB），超过 10 MB 限制`)
  }
  const binary = isLikelyBinaryFile(abs, st.size)
  return {
    relativePath: WORKSPACE_AGENTS_MD,
    isText: !binary,
    size: st.size,
    content: binary ? undefined : readFileSync(abs, 'utf-8'),
  }
}

export function writeWorkspaceAgentsMd(workspaceSlug: string, content: string, expectedContent?: string): void {
  const path = getWorkspaceAgentsMdPath(workspaceSlug)
  const currentContent = existsSync(path) ? readFileSync(path, 'utf-8') : ''
  if (expectedContent !== undefined && currentContent !== expectedContent) {
    throw new Error('文件已被外部更新。请刷新后再处理你的修改。')
  }
  const byteLen = Buffer.byteLength(content, 'utf-8')
  if (byteLen > SKILL_FILE_SIZE_LIMIT) {
    throw new Error(`内容过大（${(byteLen / 1024 / 1024).toFixed(2)} MB），超过 10 MB 限制`)
  }
  writeTextFileAtomic(path, content)
  console.log(`[Agent 工作区] 已更新工作区 AGENTS.md: ${workspaceSlug}`)
}

export function listWorkspaceAutoMemoryFiles(workspaceSlug: string): SkillFileNode[] {
  const dir = getWorkspaceAutoMemoryDir(workspaceSlug)
  return buildMemoryFileTree(dir, dir, 0)
}

export function readWorkspaceAutoMemoryFile(workspaceSlug: string, relativePath: string): SkillFileContent {
  const dir = getWorkspaceAutoMemoryDir(workspaceSlug)
  const abs = resolveAutoMemoryFilePath(dir, relativePath)
  if (!existsSync(abs) && relativePath === AUTO_MEMORY_INDEX) {
    return { relativePath: AUTO_MEMORY_INDEX, isText: true, size: 0, content: '' }
  }
  if (!existsSync(abs)) throw new Error(`文件不存在: ${relativePath}`)

  const st = statSync(abs)
  if (!st.isFile()) throw new Error(`目标不是文件: ${relativePath}`)
  if (st.size > SKILL_FILE_SIZE_LIMIT) {
    throw new Error(`文件过大（${(st.size / 1024 / 1024).toFixed(2)} MB），超过 10 MB 限制`)
  }

  const binary = isLikelyBinaryFile(abs, st.size)
  return {
    relativePath: relative(dir, abs).split(/[\\/]/).join('/'),
    isText: !binary,
    size: st.size,
    content: binary ? undefined : readFileSync(abs, 'utf-8'),
  }
}

export function writeWorkspaceAutoMemoryFile(workspaceSlug: string, relativePath: string, content: string, expectedContent?: string): void {
  const dir = getWorkspaceAutoMemoryDir(workspaceSlug)
  const abs = resolveAutoMemoryFilePath(dir, relativePath)
  const currentContent = existsSync(abs) ? readFileSync(abs, 'utf-8') : ''
  if (expectedContent !== undefined && currentContent !== expectedContent) {
    throw new Error('文件已被外部更新。请刷新后再处理你的修改。')
  }
  const byteLen = Buffer.byteLength(content, 'utf-8')
  if (byteLen > SKILL_FILE_SIZE_LIMIT) {
    throw new Error(`内容过大（${(byteLen / 1024 / 1024).toFixed(2)} MB），超过 10 MB 限制`)
  }
  const parent = dirname(abs)
  if (!existsSync(parent)) {
    mkdirSync(parent, { recursive: true })
  }
  writeTextFileAtomic(abs, content)
  console.log(`[Agent 工作区] 已更新长期记忆文件: ${workspaceSlug}/${relativePath}`)
}

/** 把相对路径限制在 Skill 根目录内，并拒绝直接覆盖 SKILL.md */
function resolveSkillChildPath(skillDir: string, relativePath: string, opts: { allowSkillMd?: boolean } = {}): string {
  if (typeof relativePath !== 'string' || relativePath.length === 0) {
    throw new Error('相对路径不能为空')
  }
  if (isAbsolute(relativePath)) {
    throw new Error('禁止传入绝对路径')
  }
  const normalized = relativePath.replace(/\\/g, '/')
  const resolved = resolve(skillDir, normalized)
  const rel = relative(skillDir, resolved)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('非法路径：禁止访问 Skill 目录外')
  }
  // 用 lowercase 比较，避免 macOS/Windows 的大小写不敏感文件系统上 skill.md/Skill.MD 绕过保护
  if (!opts.allowSkillMd && rel.split(/[\\/]/).join('/').toLowerCase() === 'skill.md') {
    throw new Error('SKILL.md 由专用接口管理，请通过 readWorkspaceSkillContent / writeWorkspaceSkillContent')
  }
  return resolved
}

/** 用文件头判断是否为二进制文件（粗略：含 NUL 字节即视为二进制）。只读前 8KB，避免把大文件全量读入内存 */
function isLikelyBinaryFile(absPath: string, size: number): boolean {
  if (size === 0) return false
  let fd: number | undefined
  try {
    fd = openSync(absPath, 'r')
    const buf = Buffer.alloc(Math.min(size, 8192))
    const n = readSync(fd, buf, 0, buf.length, 0)
    return buf.subarray(0, n).includes(0)
  } catch {
    return true
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function buildSkillFileTree(rootDir: string, currentDir: string, depth: number): SkillFileNode[] {
  if (depth > SKILL_TREE_MAX_DEPTH) return []
  let entries: import('node:fs').Dirent[]
  try {
    entries = readdirSync(currentDir, { withFileTypes: true })
  } catch {
    return []
  }

  const nodes: SkillFileNode[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue // 跳过隐藏文件，如 .source.json
    const absPath = join(currentDir, entry.name)
    const rel = relative(rootDir, absPath).split(/[\\/]/).join('/')

    if (rel === 'SKILL.md') continue // SKILL.md 由主编辑器管理

    const isDir = entry.isDirectory()
    if (isDir) {
      nodes.push({
        relativePath: rel,
        name: entry.name,
        type: 'directory',
        children: buildSkillFileTree(rootDir, absPath, depth + 1),
      })
    } else if (entry.isFile()) {
      let size = 0
      try {
        size = statSync(absPath).size
      } catch {
        // ignore
      }
      nodes.push({
        relativePath: rel,
        name: entry.name,
        type: 'file',
        size,
        isText: !isLikelyBinaryFile(absPath, size),
      })
    }
  }

  // 目录优先 + 名称升序
  nodes.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1
    return a.name.localeCompare(b.name)
  })
  return nodes
}

/** 读取文件树/文件时允许工作区本地 Skill 或共享内置只读 Skill。 */
function resolveReadableSkillDir(workspaceSlug: string, skillSlug: string): string | null {
  return resolveSkillDir(workspaceSlug, skillSlug) ?? getBundledDefaultSkillFolder(skillSlug)
}

export function listSkillFiles(workspaceSlug: string, skillSlug: string): SkillFileNode[] {
  const dir = resolveReadableSkillDir(workspaceSlug, skillSlug)
  if (!dir) throw new Error(`Skill 不存在: ${workspaceSlug}/${skillSlug}`)
  return buildSkillFileTree(dir, dir, 0)
}

export function readSkillFile(workspaceSlug: string, skillSlug: string, relativePath: string): SkillFileContent {
  const dir = resolveReadableSkillDir(workspaceSlug, skillSlug)
  if (!dir) throw new Error(`Skill 不存在: ${workspaceSlug}/${skillSlug}`)
  const abs = resolveSkillChildPath(dir, relativePath)
  if (!existsSync(abs)) throw new Error(`文件不存在: ${relativePath}`)

  const st = statSync(abs)
  if (!st.isFile()) throw new Error(`目标不是文件: ${relativePath}`)
  if (st.size > SKILL_FILE_SIZE_LIMIT) {
    throw new Error(`文件过大（${(st.size / 1024 / 1024).toFixed(2)} MB），超过 10 MB 限制`)
  }

  const binary = isLikelyBinaryFile(abs, st.size)
  return {
    relativePath: relative(dir, abs).split(/[\\/]/).join('/'),
    isText: !binary,
    size: st.size,
    content: binary ? undefined : readFileSync(abs, 'utf-8'),
  }
}

export function writeSkillFile(workspaceSlug: string, skillSlug: string, relativePath: string, content: string): void {
  const dir = resolveSkillDir(workspaceSlug, skillSlug)
  if (!dir) throw new Error(`Skill 不存在: ${workspaceSlug}/${skillSlug}`)
  const abs = resolveSkillChildPath(dir, relativePath)

  const byteLen = Buffer.byteLength(content, 'utf-8')
  if (byteLen > SKILL_FILE_SIZE_LIMIT) {
    throw new Error(`内容过大（${(byteLen / 1024 / 1024).toFixed(2)} MB），超过 10 MB 限制`)
  }

  // 资源创建由 createSkillEntry 负责；编辑保存不能重建已删除/重命名的旧路径。
  writeExistingSkillFile(abs, content)
  console.log(`[Agent 工作区] 已更新 Skill 子文件: ${workspaceSlug}/${skillSlug}/${relativePath}`)
}

export function createSkillEntry(
  workspaceSlug: string,
  skillSlug: string,
  relativePath: string,
  type: 'file' | 'directory',
): void {
  const dir = resolveSkillDir(workspaceSlug, skillSlug)
  if (!dir) throw new Error(`Skill 不存在: ${workspaceSlug}/${skillSlug}`)
  const abs = resolveSkillChildPath(dir, relativePath)

  if (existsSync(abs)) {
    throw new Error(`目标已存在: ${relativePath}`)
  }

  if (type === 'directory') {
    mkdirSync(abs, { recursive: true })
  } else {
    const parent = dirname(abs)
    if (!existsSync(parent)) {
      mkdirSync(parent, { recursive: true })
    }
    writeFileSync(abs, '', 'utf-8')
  }
  console.log(`[Agent 工作区] 已创建 Skill 子${type === 'directory' ? '目录' : '文件'}: ${workspaceSlug}/${skillSlug}/${relativePath}`)
}

export function deleteSkillEntry(workspaceSlug: string, skillSlug: string, relativePath: string): void {
  const dir = resolveSkillDir(workspaceSlug, skillSlug)
  if (!dir) throw new Error(`Skill 不存在: ${workspaceSlug}/${skillSlug}`)
  const abs = resolveSkillChildPath(dir, relativePath)
  if (!existsSync(abs)) {
    throw new Error(`目标不存在: ${relativePath}`)
  }
  rmSyncWithRetry(abs, { recursive: true, force: true })
  console.log(`[Agent 工作区] 已删除 Skill 子项: ${workspaceSlug}/${skillSlug}/${relativePath}`)
}

export function renameSkillEntry(
  workspaceSlug: string,
  skillSlug: string,
  fromRelative: string,
  toRelative: string,
): void {
  const dir = resolveSkillDir(workspaceSlug, skillSlug)
  if (!dir) throw new Error(`Skill 不存在: ${workspaceSlug}/${skillSlug}`)
  const fromAbs = resolveSkillChildPath(dir, fromRelative)
  const toAbs = resolveSkillChildPath(dir, toRelative)
  if (!existsSync(fromAbs)) {
    throw new Error(`源不存在: ${fromRelative}`)
  }
  if (existsSync(toAbs)) {
    throw new Error(`目标已存在: ${toRelative}`)
  }
  const parent = dirname(toAbs)
  if (!existsSync(parent)) {
    mkdirSync(parent, { recursive: true })
  }
  renameWithRetry(fromAbs, toAbs)
  console.log(`[Agent 工作区] Skill 子项重命名: ${workspaceSlug}/${skillSlug}: ${fromRelative} → ${toRelative}`)
}

/** 简单 semver 比较：a 是否比 b 更新 */
function isNewerVersion(a: string, b: string): boolean {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (diff !== 0) return diff > 0
  }
  return false
}

// ===== 工作区配置管理 =====

interface WorkspaceConfig {
  attachedDirectories?: string[]
  attachedFiles?: string[]
  worktreeRepos?: import('@proma/shared').WorkspaceWorktreeRepo[]
  /** CLI integrations disabled only for Proma in this workspace; third-party CLI credentials stay untouched. */
  disabledCliIntegrationIds?: string[]
  /** 当前工作区禁用的 Proma 内置 Skill slug 名单（不移动共享只读目录）。 */
  disabledDefaultSkillSlugs?: string[]
  /** Internal scheduling metadata only; Markdown remains the long-term memory source. */
  memoryReview?: {
    lastPromptAt?: number
  }
  /** Explicit workspace opt-in granting Agent read-only TranscriptSearch/TranscriptRead access. */
  transcriptSearchEnabled?: boolean
  /** Workspace-level offline Dreaming scheduling state and auto-mode preference. */
  memoryDreamState?: {
    autoMode?: import('@proma/shared').MemoryDreamAutoMode
    lastDreamedAt?: number
    lastFailedAt?: number
    lastDreamedSessionCursor?: string
  }
  /** Optional local-only embedding semantic retrieval configuration (default off). */
  memoryLocalEmbedding?: {
    enabled?: boolean
    baseUrl?: string
    model?: string
  }
}

function getWorkspaceConfigPath(workspaceSlug: string): string {
  return join(getAgentWorkspacePath(workspaceSlug), 'config.json')
}

function readWorkspaceConfig(workspaceSlug: string): WorkspaceConfig {
  const configPath = getWorkspaceConfigPath(workspaceSlug)

  if (!existsSync(configPath)) {
    return {}
  }

  try {
    const raw = readFileSync(configPath, 'utf-8')
    const data = JSON.parse(raw) as Partial<WorkspaceConfig>
    return {
      attachedDirectories: Array.isArray(data.attachedDirectories)
        ? data.attachedDirectories.filter((dir): dir is string => typeof dir === 'string')
        : undefined,
      attachedFiles: Array.isArray(data.attachedFiles)
        ? data.attachedFiles.filter((file): file is string => typeof file === 'string')
        : undefined,
      worktreeRepos: Array.isArray(data.worktreeRepos)
        ? data.worktreeRepos.filter((r) => r && typeof r.name === 'string' && typeof r.repoPath === 'string' && typeof r.worktreesPath === 'string')
        : undefined,
      disabledCliIntegrationIds: Array.isArray(data.disabledCliIntegrationIds)
        ? [...new Set(data.disabledCliIntegrationIds.filter((id): id is string => typeof id === 'string' && id.length > 0))]
        : undefined,
      disabledDefaultSkillSlugs: normalizeDisabledDefaultSkillSlugs(data.disabledDefaultSkillSlugs),
      // Read the prior public setting only to preserve its cooldown timestamp; its
      // interval is intentionally ignored after switching to the fixed internal cadence.
      memoryReview: (() => {
        const review = data.memoryReview && typeof data.memoryReview === 'object'
          ? data.memoryReview as { lastPromptAt?: unknown }
          : (data as { memoryRefresh?: unknown }).memoryRefresh && typeof (data as { memoryRefresh?: unknown }).memoryRefresh === 'object'
            ? (data as { memoryRefresh: { lastPromptAt?: unknown } }).memoryRefresh
            : undefined
        return typeof review?.lastPromptAt === 'number' ? { lastPromptAt: review.lastPromptAt } : undefined
      })(),
      transcriptSearchEnabled: data.transcriptSearchEnabled === true ? true : undefined,
      memoryDreamState: (() => {
        const raw = data.memoryDreamState
        if (!raw || typeof raw !== 'object') return undefined
        const state = raw as { autoMode?: unknown; lastDreamedAt?: unknown; lastFailedAt?: unknown; lastDreamedSessionCursor?: unknown }
        const autoMode = state.autoMode === 'idle_propose' || state.autoMode === 'idle_auto_safe' || state.autoMode === 'off'
          ? state.autoMode
          : undefined
        const lastDreamedAt = typeof state.lastDreamedAt === 'number' && Number.isFinite(state.lastDreamedAt)
          ? state.lastDreamedAt
          : undefined
        const lastFailedAt = typeof state.lastFailedAt === 'number' && Number.isFinite(state.lastFailedAt)
          ? state.lastFailedAt
          : undefined
        const lastDreamedSessionCursor = typeof state.lastDreamedSessionCursor === 'string' && state.lastDreamedSessionCursor.trim()
          ? state.lastDreamedSessionCursor.trim()
          : undefined
        if (!autoMode && lastDreamedAt === undefined && lastFailedAt === undefined && !lastDreamedSessionCursor) return undefined
        return {
          ...(autoMode ? { autoMode } : {}),
          ...(lastDreamedAt !== undefined ? { lastDreamedAt } : {}),
          ...(lastFailedAt !== undefined ? { lastFailedAt } : {}),
          ...(lastDreamedSessionCursor ? { lastDreamedSessionCursor } : {}),
        }
      })(),
      memoryLocalEmbedding: (() => {
        const raw = data.memoryLocalEmbedding
        if (!raw || typeof raw !== 'object') return undefined
        const state = raw as { enabled?: unknown; baseUrl?: unknown; model?: unknown }
        const enabled = state.enabled === true ? true : undefined
        const baseUrl = typeof state.baseUrl === 'string' && state.baseUrl.trim() ? state.baseUrl.trim() : undefined
        const model = typeof state.model === 'string' && state.model.trim() ? state.model.trim() : undefined
        if (!enabled && !baseUrl && !model) return undefined
        return {
          ...(enabled ? { enabled } : {}),
          ...(baseUrl ? { baseUrl } : {}),
          ...(model ? { model } : {}),
        }
      })(),
    }
  } catch {
    return {}
  }
}

function normalizeDisabledDefaultSkillSlugs(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const result: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const slug = item.trim()
    if (!isSafeSkillSlug(slug) || result.includes(slug)) continue
    result.push(slug)
  }
  return result
}

function writeWorkspaceConfig(workspaceSlug: string, config: WorkspaceConfig): void {
  const configPath = getWorkspaceConfigPath(workspaceSlug)
  writeJsonFileAtomic(configPath, config)
}

/** IDs of CLI integrations that are intentionally disabled only for Proma in this workspace. */
export function getDisabledCliIntegrationIds(workspaceSlug: string): Set<string> {
  return new Set(readWorkspaceConfig(workspaceSlug).disabledCliIntegrationIds ?? [])
}

/** 当前工作区禁用的内置 Skill slug 集合。 */
export function getDisabledDefaultSkillSlugs(workspaceSlug: string): Set<string> {
  return new Set(readWorkspaceConfig(workspaceSlug).disabledDefaultSkillSlugs ?? [])
}

/** 切换某个内置 Skill 在当前工作区的启用状态：只写工作区配置名单，不移动共享目录。 */
export function setBundledDefaultSkillEnabled(workspaceSlug: string, skillSlug: string, enabled: boolean): void {
  if (!isBundledDefaultSkill(skillSlug)) {
    throw new Error(`PROMA 内置 Skill 不存在: ${skillSlug}`)
  }
  const config = readWorkspaceConfig(workspaceSlug)
  const disabled = new Set(config.disabledDefaultSkillSlugs ?? [])
  if (enabled) disabled.delete(skillSlug)
  else disabled.add(skillSlug)
  writeWorkspaceConfig(workspaceSlug, {
    ...config,
    disabledDefaultSkillSlugs: [...disabled].sort(),
  })
  console.log(`[Agent 工作区] 内置 Skill ${enabled ? '启用' : '禁用'}: ${workspaceSlug}/${skillSlug}`)
}

/**
 * Changes Proma's permission to use a CLI integration without invoking third-party logout,
 * credential deletion, or token revocation.
 */
export function setCliIntegrationEnabled(workspaceSlug: string, id: string, enabled: boolean): void {
  const normalizedId = id.trim()
  if (!normalizedId) throw new Error('CLI 集成 ID 不能为空')

  const config = readWorkspaceConfig(workspaceSlug)
  const disabledIds = new Set(config.disabledCliIntegrationIds ?? [])
  if (enabled) disabledIds.delete(normalizedId)
  else disabledIds.add(normalizedId)
  writeWorkspaceConfig(workspaceSlug, {
    ...config,
    disabledCliIntegrationIds: [...disabledIds].sort(),
  })
}

/** Internal-only cooldown state for the fixed workspace memory-review cadence. */
export function getWorkspaceMemoryReviewLastPromptAt(workspaceSlug: string): number | undefined {
  return readWorkspaceConfig(workspaceSlug).memoryReview?.lastPromptAt
}

/** An invitation is recorded immediately so the 3-day cooldown survives restarts. */
export function recordWorkspaceMemoryReviewInvitation(workspaceSlug: string, at: number): void {
  const config = readWorkspaceConfig(workspaceSlug)
  writeWorkspaceConfig(workspaceSlug, { ...config, memoryReview: { lastPromptAt: at } })
}

/** Whether the user explicitly enabled Agent read-only TranscriptSearch/TranscriptRead for this workspace. */
export function isWorkspaceTranscriptSearchEnabled(workspaceSlug: string): boolean {
  return readWorkspaceConfig(workspaceSlug).transcriptSearchEnabled === true
}

/** Workspace-level Dreaming scheduling state (defaults to autoMode='off'). */
export function getWorkspaceMemoryDreamState(workspaceSlug: string): {
  autoMode: import('@proma/shared').MemoryDreamAutoMode
  lastDreamedAt?: number
  lastFailedAt?: number
  lastDreamedSessionCursor?: string
} {
  const state = readWorkspaceConfig(workspaceSlug).memoryDreamState
  return {
    autoMode: state?.autoMode ?? 'off',
    ...(state?.lastDreamedAt !== undefined ? { lastDreamedAt: state.lastDreamedAt } : {}),
    ...(state?.lastFailedAt !== undefined ? { lastFailedAt: state.lastFailedAt } : {}),
    ...(state?.lastDreamedSessionCursor ? { lastDreamedSessionCursor: state.lastDreamedSessionCursor } : {}),
  }
}

/** Read combined workspace-level memory settings for UI & IPC. */
export function getWorkspaceMemorySettings(workspaceSlug: string): import('@proma/shared').WorkspaceMemorySettings {
  const config = readWorkspaceConfig(workspaceSlug)
  return {
    workspaceSlug,
    transcriptSearchEnabled: config.transcriptSearchEnabled === true,
    dreamAutoMode: config.memoryDreamState?.autoMode ?? 'off',
    ...(config.memoryDreamState?.lastDreamedAt !== undefined
      ? { lastDreamedAt: config.memoryDreamState.lastDreamedAt }
      : {}),
    localEmbeddingEnabled: config.memoryLocalEmbedding?.enabled === true,
    ...(config.memoryLocalEmbedding?.baseUrl ? { localEmbeddingBaseUrl: config.memoryLocalEmbedding.baseUrl } : {}),
    ...(config.memoryLocalEmbedding?.model ? { localEmbeddingModel: config.memoryLocalEmbedding.model } : {}),
  }
}

/** Update workspace-level memory settings (TranscriptSearch opt-in, Dreaming autoMode, optional local embedding). */
export function updateWorkspaceMemorySettings(
  input: import('@proma/shared').UpdateWorkspaceMemorySettingsInput,
): import('@proma/shared').WorkspaceMemorySettings {
  const config = readWorkspaceConfig(input.workspaceSlug)
  const nextTranscriptSearchEnabled = input.transcriptSearchEnabled !== undefined
    ? input.transcriptSearchEnabled === true
    : config.transcriptSearchEnabled === true
  const nextAutoMode = input.dreamAutoMode ?? config.memoryDreamState?.autoMode ?? 'off'
  const nextEmbeddingEnabled = input.localEmbeddingEnabled !== undefined
    ? input.localEmbeddingEnabled === true
    : config.memoryLocalEmbedding?.enabled === true
  const nextEmbeddingBaseUrl = input.localEmbeddingBaseUrl !== undefined
    ? (input.localEmbeddingBaseUrl.trim() || undefined)
    : config.memoryLocalEmbedding?.baseUrl
  const nextEmbeddingModel = input.localEmbeddingModel !== undefined
    ? (input.localEmbeddingModel.trim() || undefined)
    : config.memoryLocalEmbedding?.model
  const hasEmbeddingConfig = nextEmbeddingEnabled || Boolean(nextEmbeddingBaseUrl) || Boolean(nextEmbeddingModel)
  const nextConfig: WorkspaceConfig = {
    ...config,
    transcriptSearchEnabled: nextTranscriptSearchEnabled ? true : undefined,
    memoryDreamState: {
      ...(config.memoryDreamState ?? {}),
      autoMode: nextAutoMode,
    },
    memoryLocalEmbedding: hasEmbeddingConfig
      ? {
          ...(nextEmbeddingEnabled ? { enabled: true } : {}),
          ...(nextEmbeddingBaseUrl ? { baseUrl: nextEmbeddingBaseUrl } : {}),
          ...(nextEmbeddingModel ? { model: nextEmbeddingModel } : {}),
        }
      : undefined,
  }
  writeWorkspaceConfig(input.workspaceSlug, nextConfig)
  return getWorkspaceMemorySettings(input.workspaceSlug)
}

/** Record completion timestamp and optional cursor of a workspace Dreaming run. */
export function recordWorkspaceMemoryDreamRun(
  workspaceSlug: string,
  at: number,
  cursor?: string,
): void {
  const config = readWorkspaceConfig(workspaceSlug)
  writeWorkspaceConfig(workspaceSlug, {
    ...config,
    memoryDreamState: {
      ...(config.memoryDreamState ?? {}),
      autoMode: config.memoryDreamState?.autoMode ?? 'off',
      lastDreamedAt: at,
      lastFailedAt: undefined,
      ...(cursor ? { lastDreamedSessionCursor: cursor } : {}),
    },
  })
}

/** Record a failed Dreaming attempt so idle auto-trigger backs off instead of retrying every session. */
export function recordWorkspaceMemoryDreamFailure(workspaceSlug: string, at: number): void {
  const config = readWorkspaceConfig(workspaceSlug)
  writeWorkspaceConfig(workspaceSlug, {
    ...config,
    memoryDreamState: {
      ...(config.memoryDreamState ?? {}),
      autoMode: config.memoryDreamState?.autoMode ?? 'off',
      lastFailedAt: at,
    },
  })
}

/**
 * Runtime-only knowledge gaps for conversational guidance. This intentionally reads
 * file presence rather than maintaining a second memory database.
 */
export interface WorkspaceMemoryGuidance {
  /** Collaboration profile is a user-facing memory, deliberately separate from the project map. */
  needsCollaborationProfile: boolean
}

export function getWorkspaceMemoryGuidance(workspaceSlug: string): WorkspaceMemoryGuidance {
  const memoryDir = getWorkspaceAutoMemoryPath(workspaceSlug)
  // 现役协作画像统一为 collaboration.md；user-profile.md / user_profile.md 仅是旧画像迁移输入，
  // 不能作为“已建立协作画像”的依据，否则迁移完成前会永久抑制引导。
  return {
    needsCollaborationProfile: !isRegularFile(join(memoryDir, 'collaboration.md')),
  }
}

// ===== 工作区级附加目录管理 =====

export function getWorkspaceAttachedDirectories(workspaceSlug: string): string[] {
  const config = readWorkspaceConfig(workspaceSlug)
  return config.attachedDirectories ?? []
}

export function attachWorkspaceDirectory(workspaceSlug: string, directoryPath: string): string[] {
  const config = readWorkspaceConfig(workspaceSlug)
  const existing = config.attachedDirectories ?? []

  if (existing.includes(directoryPath)) {
    return existing
  }

  const updated = [...existing, directoryPath]
  writeWorkspaceConfig(workspaceSlug, { ...config, attachedDirectories: updated })
  console.log(`[Agent 工作区] 已附加工作区目录: ${directoryPath} → ${workspaceSlug}`)
  return updated
}

export function detachWorkspaceDirectory(workspaceSlug: string, directoryPath: string): string[] {
  const config = readWorkspaceConfig(workspaceSlug)
  const existing = config.attachedDirectories ?? []
  const updated = existing.filter((d) => d !== directoryPath)
  writeWorkspaceConfig(workspaceSlug, { ...config, attachedDirectories: updated })
  console.log(`[Agent 工作区] 已移除工作区目录: ${directoryPath} ← ${workspaceSlug}`)
  return updated
}

// ===== 工作区级附加文件管理 =====

export function getWorkspaceAttachedFiles(workspaceSlug: string): string[] {
  const config = readWorkspaceConfig(workspaceSlug)
  return config.attachedFiles ?? []
}

export function attachWorkspaceFile(workspaceSlug: string, filePath: string): string[] {
  const config = readWorkspaceConfig(workspaceSlug)
  const existing = config.attachedFiles ?? []

  if (existing.includes(filePath)) {
    return existing
  }

  const updated = [...existing, filePath]
  writeWorkspaceConfig(workspaceSlug, { ...config, attachedFiles: updated })
  console.log(`[Agent 工作区] 已附加工作区文件: ${filePath} → ${workspaceSlug}`)
  return updated
}

export function detachWorkspaceFile(workspaceSlug: string, filePath: string): string[] {
  const config = readWorkspaceConfig(workspaceSlug)
  const existing = config.attachedFiles ?? []
  const updated = existing.filter((f) => f !== filePath)
  writeWorkspaceConfig(workspaceSlug, { ...config, attachedFiles: updated })
  console.log(`[Agent 工作区] 已移除工作区文件: ${filePath} ← ${workspaceSlug}`)
  return updated
}

// ===== 工作区级 Worktree 仓库管理 =====

/**
 * 获取工作区的 Worktree 仓库列表。
 *
 * 优先从「本地项目根 + 工作区附加目录」中自动探测 git 仓库根，避免依赖手动维护的
 * worktreeRepos 配置（其 repoPath 容易因仓库移动而失效，导致 WorktreeSelector
 * 静默找不到 worktree）。项目根必须在扫描范围内：本地项目往往在仓库的上一级
 * 被选中，项目根本身不是仓库，只扫附加目录会让真正的主仓库直接缺席。同时保留
 * config 中仍然存在的手动配置项（如不在扫描范围内的额外仓库），并自动过滤掉路径
 * 已不存在的陈旧条目。手动配置与已探测仓库属于同一主仓库时不重复列出，但把用户
 * 自定义的 name / worktreesPath / priority 合并进探测条目，避免归并吞掉手工配置。
 */
export async function getWorktreeRepos(workspaceSlug: string): Promise<import('@proma/shared').WorkspaceWorktreeRepo[]> {
  const config = readWorkspaceConfig(workspaceSlug)

  // repoPath 归一化后去重
  const byPath = new Map<string, import('@proma/shared').WorkspaceWorktreeRepo>()

  // 1. 从本地项目根与工作区附加目录自动探测 git 仓库根；
  //    同一主仓库的多个 worktree 会被归并成一条，避免选择器重复列出
  const scanRoots = [getProjectFilesPath(workspaceSlug), ...(config.attachedDirectories ?? [])]
  const detectedRepos = await collectRepoRootsFromDirs(scanRoots)
  const detectedKeyByMainRepo = new Map<string, string>()
  for (const detected of detectedRepos) {
    detectedKeyByMainRepo.set(detected.mainRepoRoot, detected.repoRoot)
    if (!byPath.has(detected.repoRoot)) {
      byPath.set(detected.repoRoot, {
        name: basename(detected.repoRoot),
        repoPath: detected.repoRoot,
        worktreesPath: '',
        priority: 1,
      })
    }
  }

  // 2. 合并手动配置中仍然存在的仓库（过滤失效路径，且不重复报告已探测到的主仓库）
  for (const repo of config.worktreeRepos ?? []) {
    if (!existsSync(repo.repoPath)) continue
    const normalized = normalizeGitRoot(repo.repoPath)
    const main = await getMainRepoRoot(normalized)
    const mainRepoRoot = main ? normalizeGitRoot(main) : normalized
    const detectedKey = detectedKeyByMainRepo.get(mainRepoRoot)
    if (detectedKey) {
      // 同一主仓库：不新增重复条目，但保留用户自定义的名称、worktrees 目录与优先级
      const detectedEntry = byPath.get(detectedKey)
      if (detectedEntry) {
        byPath.set(detectedKey, {
          ...detectedEntry,
          name: repo.name.trim() ? repo.name : detectedEntry.name,
          worktreesPath: repo.worktreesPath.trim() ? repo.worktreesPath : detectedEntry.worktreesPath,
          priority: repo.priority ?? detectedEntry.priority,
        })
      }
      continue
    }
    if (!byPath.has(normalized)) {
      byPath.set(normalized, repo)
    }
  }

  return Array.from(byPath.values()).sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99))
}

/**
 * 清理所有工作区中不存在的附加目录和附加文件
 * @returns 清理的条目总数
 */
export function cleanupStaleWorkspaceAttachedPaths(): number {
  const workspaces = listAgentWorkspaces()
  let count = 0

  for (const ws of workspaces) {
    const config = readWorkspaceConfig(ws.slug)
    let changed = false

    if (config.attachedDirectories?.length) {
      const valid = config.attachedDirectories.filter((d) => existsSync(d))
      if (valid.length < config.attachedDirectories.length) {
        count += config.attachedDirectories.length - valid.length
        config.attachedDirectories = valid.length > 0 ? valid : undefined
        changed = true
      }
    }

    if (config.attachedFiles?.length) {
      const valid = config.attachedFiles.filter((f) => existsSync(f))
      if (valid.length < config.attachedFiles.length) {
        count += config.attachedFiles.length - valid.length
        config.attachedFiles = valid.length > 0 ? valid : undefined
        changed = true
      }
    }

    if (changed) {
      writeWorkspaceConfig(ws.slug, config)
    }
  }

  if (count > 0) {
    console.log(`[Agent 工作区] 清理了 ${count} 个不存在的附加路径`)
  }

  return count
}
