/**
 * 项目地图只读诊断与 Diff 提案审批服务（阶段 2）。
 *
 * 核心设计约束：
 * 1. 所有提案存于 `<workspaceRoot>/project-map-proposals/<id>.json`（原子写，单份 <= 512 KiB，
 *    每工作区最多保留最近 10 份，超 30 天终态自动 GC）。
 * 2. 批准覆盖原项目根 `AGENTS.md` 前，先原子备份到 `<workspaceRoot>/project-map-backups/`。
 * 3. `strip_legacy_blocks` 与无实质冲突的 `migrate_outer_agents` 走零 LLM 确定性快路径；
 *    其余场景通过受控只读 Headless 会话运行（`projectMapProposalMode: true`），
 *    仅允许只读工具与 `SubmitProjectMapProposal`，严禁任何直接写工具。
 * 4. 批准应用全程在 `withMemoryWriteLock('project-map:<slug>')` 内执行，校验 `baseRevision`
 *    （`sha256(content ?? '')`，不含 mtime）与外层旧规则 revision；冲突一律标 `stale`，绝不覆盖用户新编辑。
 * 5. `slim_down` 配套的 `memoryItems` 必须全部通过校验并先落盘成功，否则中止且不改写 `AGENTS.md`。
 */

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type {
  MemoryDreamProposalItem,
  MemoryFactOperationPayload,
  ProjectMapHealthSummary,
  ProjectMapLegacyOuterSource,
  ProjectMapProposal,
  ProjectMapProposalApplyInput,
  ProjectMapProposalApplyResult,
  ProjectMapProposalDismissInput,
  ProjectMapProposalGenerateInput,
  ProjectMapProposalGenerateResult,
  ProjectMapProposalKind,
  ProjectMapUpdatedEvent,
} from '@proma/shared'
import {
  getAgentWorkspaceBySlug,
  getProjectFilesPath,
} from './agent-workspace-manager'
import { getAgentWorkspacePath } from './config-paths'
import {
  createAgentSession,
  deleteAgentSession,
  listAgentSessions,
  updateAgentSessionMeta,
} from './agent-session-manager'
import { listChannels } from './channel-manager'
import { readMemoryDocument, restoreMemoryRevision, updateMemory } from './memory-service'
import { inspectInstructionMigration, projectInstructionsPath, readInstructionFile } from './project-instruction-inspect'
import { archiveInstructionFilesToWorkspace } from './project-instruction-migration'
import { INSTRUCTION_FILE_NAMES } from './project-instruction-state'
import {
  completeProjectMapReview,
  hashProjectMapContent,
  inspectProjectMap,
  inspectProjectMapHealth,
  PROJECT_MAP_MAX_CHARS,
} from './project-map-review'
import {
  detectLegacyManagedBlocks,
  stripLegacyManagedBlocks,
  withMemoryWriteLock,
} from './project-memory-scaffold'
import { writeTextFileAtomic } from './safe-file'
import { getSettings } from './settings-service'

const PROPOSALS_DIR_NAME = 'project-map-proposals'
const BACKUPS_DIR_NAME = 'project-map-backups'
const MAX_PROPOSAL_BYTES = 512 * 1024
export const MAX_PROJECT_MAP_PROPOSALS_PER_WORKSPACE = 10
const PROPOSAL_GC_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
const PROPOSAL_RUN_TIMEOUT_MS = 10 * 60 * 1000
const PROPOSAL_SESSION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
const VALID_PROPOSAL_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/
const SHA256_HEX_RE = /^[a-f0-9]{64}$/

/** 项目地图提案受控只读模式允许的工具白名单（严禁任何写/命令工具）。 */
export const PROJECT_MAP_PROPOSAL_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'ls',
  'find',
  'grep',
  'MemoryInspect',
  'MemorySearch',
  'SubmitProjectMapProposal',
])

export interface ProjectMapProposalRootsOverride {
  workspaceRoot?: string
  projectRoot?: string
}

interface ActiveProposalRunContext {
  workspaceSlug: string
  workspaceRoot: string
  projectRoot: string
  targetPath: string
  kind: ProjectMapProposalKind
  baseRevision: string
  beforeContent: string
  legacyOuterSources?: ProjectMapLegacyOuterSource[]
  rootsOverride?: ProjectMapProposalRootsOverride
}

export interface SubmitProjectMapProposalMemoryItemInput {
  kind: MemoryDreamProposalItem['kind']
  target: string
  baseRevision: string
  rationale: string
  operations?: MemoryFactOperationPayload[]
  content?: string
}

export interface SubmitProjectMapProposalToolInput {
  afterContent: string
  summary: string
  memoryItems?: SubmitProjectMapProposalMemoryItemInput[]
}

let rootsOverrideForTesting: ProjectMapProposalRootsOverride | undefined
const updatedListeners = new Set<(event: ProjectMapUpdatedEvent) => void>()
const activeRunContexts = new Map<string, ActiveProposalRunContext>()
const activeSessionProposalIds = new Map<string, string>()
const activeProposalRuns = new Map<string, Promise<ProjectMapProposalGenerateResult>>()

/** 仅供测试：覆盖 workspaceRoot / projectRoot，避免触碰真实 ~/.proma。 */
export function setProjectMapProposalRootsForTesting(override?: ProjectMapProposalRootsOverride): void {
  rootsOverrideForTesting = override
}

export function onProjectMapUpdated(listener: (event: ProjectMapUpdatedEvent) => void): () => void {
  updatedListeners.add(listener)
  return () => {
    updatedListeners.delete(listener)
  }
}

function emitProjectMapUpdated(event: ProjectMapUpdatedEvent): void {
  for (const listener of updatedListeners) {
    try {
      listener(event)
    } catch (error) {
      console.warn('[ProjectMapProposal] 通知监听者失败:', error)
    }
  }
}

function resolveRoots(
  workspaceSlug: string,
  override?: ProjectMapProposalRootsOverride,
): { workspaceRoot: string; projectRoot: string } {
  const effective = override ?? rootsOverrideForTesting
  const workspaceRoot = effective?.workspaceRoot ?? getAgentWorkspacePath(workspaceSlug)
  const projectRoot = effective?.projectRoot ?? getProjectFilesPath(workspaceSlug)
  return { workspaceRoot, projectRoot }
}

export function getProjectMapProposalsDir(
  workspaceSlug: string,
  override?: ProjectMapProposalRootsOverride,
): string {
  return join(resolveRoots(workspaceSlug, override).workspaceRoot, PROPOSALS_DIR_NAME)
}

export function getProjectMapBackupsDir(
  workspaceSlug: string,
  override?: ProjectMapProposalRootsOverride,
): string {
  return join(resolveRoots(workspaceSlug, override).workspaceRoot, BACKUPS_DIR_NAME)
}

function assertValidProposalId(proposalId: string): string {
  const trimmed = proposalId.trim()
  if (!VALID_PROPOSAL_ID_RE.test(trimmed)) {
    throw new Error('提案 ID 非法')
  }
  return trimmed
}

function getProposalFilePath(
  workspaceSlug: string,
  proposalId: string,
  override?: ProjectMapProposalRootsOverride,
): string {
  return join(getProjectMapProposalsDir(workspaceSlug, override), `${assertValidProposalId(proposalId)}.json`)
}

function writeProposalAtomic(filePath: string, proposal: ProjectMapProposal): void {
  const serialized = JSON.stringify(proposal, null, 2)
  const byteLength = Buffer.byteLength(serialized, 'utf8')
  if (byteLength > MAX_PROPOSAL_BYTES) {
    throw new Error(`项目地图提案体积超限（${byteLength} bytes > ${MAX_PROPOSAL_BYTES} bytes）`)
  }
  mkdirSync(dirname(filePath), { recursive: true })
  writeTextFileAtomic(filePath, serialized)
}

function readProposalFile(filePath: string): ProjectMapProposal | null {
  try {
    const raw = readFileSync(filePath, 'utf8')
    const parsed = JSON.parse(raw) as ProjectMapProposal
    if (!parsed || typeof parsed.id !== 'string' || typeof parsed.targetPath !== 'string') return null
    return parsed
  } catch {
    return null
  }
}

export function listProjectMapProposals(
  workspaceSlug: string,
  override?: ProjectMapProposalRootsOverride,
): ProjectMapProposal[] {
  const dir = getProjectMapProposalsDir(workspaceSlug, override)
  if (!existsSync(dir)) return []
  const proposals: ProjectMapProposal[] = []
  for (const entry of readdirSync(dir)) {
    if (!entry.endsWith('.json')) continue
    const proposal = readProposalFile(join(dir, entry))
    if (proposal) proposals.push(proposal)
  }
  return proposals.sort((a, b) => b.createdAt - a.createdAt)
}

function getProjectMapProposal(
  workspaceSlug: string,
  proposalId: string,
  override?: ProjectMapProposalRootsOverride,
): ProjectMapProposal | undefined {
  const filePath = getProposalFilePath(workspaceSlug, proposalId, override)
  if (!existsSync(filePath)) return undefined
  return readProposalFile(filePath) ?? undefined
}

/** 清理超 30 天终态提案与超出 10 份上限的旧提案。 */
export function gcProjectMapProposals(
  workspaceSlug: string,
  now = Date.now(),
  override?: ProjectMapProposalRootsOverride,
): number {
  const proposals = listProjectMapProposals(workspaceSlug, override)
  let removed = 0
  const keep: ProjectMapProposal[] = []

  for (const proposal of proposals) {
    const isTerminal = proposal.status === 'applied' || proposal.status === 'dismissed' || proposal.status === 'stale'
    if (isTerminal && now - proposal.createdAt > PROPOSAL_GC_MAX_AGE_MS) {
      try {
        rmSync(getProposalFilePath(workspaceSlug, proposal.id, override), { force: true })
        removed += 1
      } catch { /* ignore */ }
      continue
    }
    keep.push(proposal)
  }

  if (keep.length > MAX_PROJECT_MAP_PROPOSALS_PER_WORKSPACE) {
    for (const proposal of keep.slice(MAX_PROJECT_MAP_PROPOSALS_PER_WORKSPACE)) {
      try {
        rmSync(getProposalFilePath(workspaceSlug, proposal.id, override), { force: true })
        removed += 1
      } catch { /* ignore */ }
    }
  }

  if (removed > 0) {
    emitProjectMapUpdated({ workspaceSlug, reason: 'gc' })
  }
  return removed
}

/** 只读诊断项目根 AGENTS.md 健康度（主进程 IPC 与测试共用入口）。 */
export function getProjectMapHealth(
  workspaceSlug: string,
  now = Date.now(),
  override?: ProjectMapProposalRootsOverride,
): ProjectMapHealthSummary {
  const { workspaceRoot, projectRoot } = resolveRoots(workspaceSlug, override)
  return inspectProjectMapHealth(workspaceSlug, workspaceRoot, projectRoot, now)
}

function createProposalRecord(params: {
  workspaceSlug: string
  projectRoot: string
  targetPath: string
  kind: ProjectMapProposalKind
  baseRevision: string
  beforeContent: string
  afterContent: string
  summary: string
  memoryItems?: MemoryDreamProposalItem[]
  legacyOuterSources?: ProjectMapLegacyOuterSource[]
}): ProjectMapProposal {
  return {
    id: `pmap_${Date.now()}_${randomUUID().slice(0, 6)}`,
    workspaceSlug: params.workspaceSlug,
    projectRoot: params.projectRoot,
    targetPath: params.targetPath,
    kind: params.kind,
    baseRevision: params.baseRevision,
    beforeContent: params.beforeContent,
    afterContent: params.afterContent,
    summary: params.summary.trim(),
    ...(params.memoryItems?.length ? { memoryItems: params.memoryItems } : {}),
    ...(params.legacyOuterSources?.length ? { legacyOuterSources: params.legacyOuterSources } : {}),
    status: 'pending',
    createdAt: Date.now(),
  }
}

function saveNewProposal(
  proposal: ProjectMapProposal,
  override?: ProjectMapProposalRootsOverride,
): ProjectMapProposal {
  writeProposalAtomic(getProposalFilePath(proposal.workspaceSlug, proposal.id, override), proposal)
  gcProjectMapProposals(proposal.workspaceSlug, Date.now(), override)
  emitProjectMapUpdated({ workspaceSlug: proposal.workspaceSlug, proposalId: proposal.id, reason: 'created' })
  return proposal
}

function withLegacyClaudeEntry(projectRoot: string, content: string): string {
  const rulesExist = INSTRUCTION_FILE_NAMES.some((name) => existsSync(join(projectRoot, name)))
  if (rulesExist) return content
  const legacy = (['CLAUDE.md', 'CLAUDE.MD'] as const).find((name) => existsSync(join(projectRoot, name)))
  if (!legacy || content.includes(`](./${legacy})`)) return content
  return `${content.trimEnd()}\n\n请先读取并遵循 [${legacy}](./${legacy}) 中的现有项目规则。\n`
}

/** 校验并转换配套下沉记忆项。 */
function normalizeMemoryItems(rawItems: SubmitProjectMapProposalMemoryItemInput[] | undefined): MemoryDreamProposalItem[] {
  if (!Array.isArray(rawItems) || rawItems.length === 0) return []
  return rawItems.map((raw, idx) => {
    const target = raw.target.trim()
    const baseRevision = raw.baseRevision.trim()
    const rationale = raw.rationale.trim()
    if (!target) throw new Error(`第 ${idx + 1} 条 memoryItem 缺少 target`)
    if (!SHA256_HEX_RE.test(baseRevision)) throw new Error(`第 ${idx + 1} 条 memoryItem 的 baseRevision 必须是 64 位 sha256`)
    if (!rationale) throw new Error(`第 ${idx + 1} 条 memoryItem 缺少 rationale`)
    if (!raw.operations?.length && typeof raw.content !== 'string') {
      throw new Error(`第 ${idx + 1} 条 memoryItem 必须提供 operations 或 content`)
    }
    return {
      itemId: `pmem_${randomUUID().slice(0, 8)}`,
      kind: raw.kind,
      target,
      baseRevision,
      rationale,
      evidence: [],
      ...(raw.operations?.length ? { operations: raw.operations } : {}),
      ...(typeof raw.content === 'string' ? { content: raw.content } : {}),
      confidence: 'high',
      status: 'pending',
    }
  })
}

/** 校验并持久化由项目地图提案工具提交的提案。 */
export function submitProjectMapProposal(
  workspaceSlug: string,
  params: {
    projectRoot: string
    targetPath: string
    kind: ProjectMapProposalKind
    baseRevision: string
    beforeContent: string
    afterContent: string
    summary: string
    memoryItems?: SubmitProjectMapProposalMemoryItemInput[]
    legacyOuterSources?: ProjectMapLegacyOuterSource[]
    sessionId?: string
    allowEmptyAfterContent?: boolean
  },
  override?: ProjectMapProposalRootsOverride,
): ProjectMapProposal {
  const summary = params.summary.trim()
  if (!summary) throw new Error('提案 summary 必填')
  if (!SHA256_HEX_RE.test(params.baseRevision)) throw new Error('baseRevision 必须是 64 位 sha256')
  if (!params.allowEmptyAfterContent && !params.afterContent.trim()) {
    throw new Error('提案 afterContent 不能为空')
  }
  if (params.kind !== 'strip_legacy_blocks' && /<!--\s*proma:/i.test(params.afterContent)) {
    throw new Error('afterContent 不得包含任何 Proma 私有注释块（<!-- proma:... -->）')
  }
  const memoryItems = normalizeMemoryItems(params.memoryItems)
  const proposal = createProposalRecord({
    workspaceSlug,
    projectRoot: params.projectRoot,
    targetPath: params.targetPath,
    kind: params.kind,
    baseRevision: params.baseRevision,
    beforeContent: params.beforeContent,
    afterContent: params.afterContent,
    summary,
    memoryItems,
    legacyOuterSources: params.legacyOuterSources,
  })
  const saved = saveNewProposal(proposal, override)
  if (params.sessionId) {
    activeSessionProposalIds.set(params.sessionId, saved.id)
  }
  return saved
}

/**
 * 供 Pi `SubmitProjectMapProposal` 工具调用的入口。
 * 目标路径、kind、baseRevision 与外层旧源均取自服务端锁定的会话上下文，不信任模型传入。
 */
export function submitProjectMapProposalFromTool(
  sessionId: string,
  input: SubmitProjectMapProposalToolInput,
): ProjectMapProposal {
  const ctx = activeRunContexts.get(sessionId)
  if (!ctx) {
    throw new Error('当前会话未处于项目地图提案生成上下文中，拒绝提交提案。')
  }
  return submitProjectMapProposal(
    ctx.workspaceSlug,
    {
      projectRoot: ctx.projectRoot,
      targetPath: ctx.targetPath,
      kind: ctx.kind,
      baseRevision: ctx.baseRevision,
      beforeContent: ctx.beforeContent,
      afterContent: input.afterContent,
      summary: input.summary,
      memoryItems: input.memoryItems,
      legacyOuterSources: ctx.legacyOuterSources,
      sessionId,
    },
    ctx.rootsOverride,
  )
}

/**
 * 零 LLM 确定性生成：`strip_legacy_blocks`。
 */
export function generateStripLegacyBlocksProposal(
  workspaceSlug: string,
  override?: ProjectMapProposalRootsOverride,
): ProjectMapProposalGenerateResult {
  const { projectRoot } = resolveRoots(workspaceSlug, override)
  const targetPath = projectInstructionsPath(projectRoot)
  let snapshot
  try {
    snapshot = readInstructionFile(targetPath)
  } catch (error) {
    return { status: 'error', message: error instanceof Error ? error.message : String(error) }
  }
  if (snapshot.content === null) {
    return { status: 'empty', message: '项目根尚未建立 AGENTS.md，无需清理旧注释块。' }
  }
  const detected = detectLegacyManagedBlocks(snapshot.content)
  if (!detected.hasMemoryBlock && !detected.hasKnowledgeBlock) {
    return { status: 'empty', message: '未检测到旧 Proma 注释块。' }
  }
  const afterContent = stripLegacyManagedBlocks(snapshot.content)
  if (afterContent === snapshot.content) {
    return { status: 'empty', message: '清理后内容无变化。' }
  }
  const removedNames = [
    detected.hasMemoryBlock ? 'proma:memory' : null,
    detected.hasKnowledgeBlock ? 'proma:knowledge-maintenance' : null,
  ].filter((item): item is string => item !== null)
  const proposal = submitProjectMapProposal(
    workspaceSlug,
    {
      projectRoot,
      targetPath,
      kind: 'strip_legacy_blocks',
      baseRevision: snapshot.revision,
      beforeContent: snapshot.content,
      afterContent,
      summary: `清理遗留 Proma 注释块（${removedNames.join('、')}），其余规则原样保留`,
      allowEmptyAfterContent: true,
    },
    override,
  )
  return { status: 'completed', proposal }
}

/**
 * 零 LLM 确定性快路径：`migrate_outer_agents` 的单边/相同正文合并。
 * 若两侧合并去重后仅存在唯一非空正文，直接返回提案；存在实质冲突时返回 `needsLlm: true`。
 */
export function tryGenerateDeterministicOuterMigrationProposal(
  workspaceSlug: string,
  override?: ProjectMapProposalRootsOverride,
): ProjectMapProposalGenerateResult | { needsLlm: true; targetPath: string; targetRevision: string; beforeContent: string; legacyOuterSources: ProjectMapLegacyOuterSource[]; outerContents: Array<{ path: string; content: string }> } {
  const { workspaceRoot, projectRoot } = resolveRoots(workspaceSlug, override)
  const state = inspectInstructionMigration({ workspaceSlug, workspaceRoot, projectRoot })
  if (state.issues.length > 0) {
    return {
      status: 'error',
      message: `旧外层规则读取失败：${state.issues.map((i) => `${i.path}: ${i.message}`).join('；')}`,
    }
  }
  if (state.sources.length === 0) {
    return { status: 'empty', message: '未发现待合并的旧外层 AGENTS.md。' }
  }

  const legacyOuterSources: ProjectMapLegacyOuterSource[] = state.sources.map((source) => ({
    path: source.path,
    revision: source.revision,
  }))
  const beforeContent = state.target.content ?? ''

  const uniqueBodies = new Map<string, string>()
  if (state.target.content !== null && state.target.content.trim().length > 0) {
    const key = state.target.content.replace(/\r\n/g, '\n').trim()
    if (!uniqueBodies.has(key)) uniqueBodies.set(key, state.target.content.replace(/\r\n/g, '\n').trim() + '\n')
  }
  for (const source of state.sources) {
    if (source.content === null || source.content.trim().length === 0) continue
    const key = source.content.replace(/\r\n/g, '\n').trim()
    if (!uniqueBodies.has(key)) uniqueBodies.set(key, source.content.replace(/\r\n/g, '\n').trim() + '\n')
  }

  if (uniqueBodies.size === 1) {
    const onlyBody = uniqueBodies.values().next().value!
    const afterContent = state.target.content === null
      ? withLegacyClaudeEntry(projectRoot, onlyBody)
      : onlyBody
    const sourceNames = state.sources.map((s) => s.path).join('、')
    const proposal = submitProjectMapProposal(
      workspaceSlug,
      {
        projectRoot,
        targetPath: state.target.path,
        kind: 'migrate_outer_agents',
        baseRevision: state.target.revision,
        beforeContent,
        afterContent,
        summary: state.target.content === null
          ? `将旧外层规则迁入项目根 AGENTS.md，并在批准后将旧文件归档至 instruction-archive/（来源：${sourceNames}）`
          : `两侧 AGENTS.md 正文一致，去重合并并在批准后将旧外层文件归档至 instruction-archive/（来源：${sourceNames}）`,
        legacyOuterSources,
      },
      override,
    )
    return { status: 'completed', proposal }
  }

  if (uniqueBodies.size === 0) {
    return { status: 'empty', message: '旧外层 AGENTS.md 均为空文件，无需合并。' }
  }

  return {
    needsLlm: true,
    targetPath: state.target.path,
    targetRevision: state.target.revision,
    beforeContent,
    legacyOuterSources,
    outerContents: state.sources.map((s) => ({ path: s.path, content: s.content ?? '' })),
  }
}

function resolveChannelAndModel(input: ProjectMapProposalGenerateInput): { channelId: string; modelId?: string } {
  if (input.channelId?.trim()) {
    return { channelId: input.channelId.trim(), modelId: input.modelId?.trim() || undefined }
  }
  const settings = getSettings()
  if (settings.agentChannelId) {
    return {
      channelId: settings.agentChannelId,
      modelId: input.modelId?.trim() || settings.agentModelId || undefined,
    }
  }
  const enabledChannel = listChannels().find((ch) => ch.enabled)
  if (!enabledChannel) {
    throw new Error('未找到可用的模型渠道，请先在设置中配置渠道后再生成提案。')
  }
  const firstModel = enabledChannel.models.find((m) => m.enabled)?.id ?? enabledChannel.models[0]?.id
  return {
    channelId: enabledChannel.id,
    modelId: input.modelId?.trim() || firstModel,
  }
}

function buildProposalPrompt(params: {
  kind: ProjectMapProposalKind
  targetPath: string
  beforeContent: string
  outerContents?: Array<{ path: string; content: string }>
}): string {
  const commonConstraints = [
    '## 严格约束',
    '- 你处于只读提案模式，只能使用 `read`、`ls`、`find`、`grep`、`MemoryInspect`、`MemorySearch`、`SubmitProjectMapProposal`，无法直接修改任何文件。',
    `- 拟写入目标：\`${params.targetPath}\`。`,
    '- `afterContent` 必须保持跨工具可移植：**严禁**包含任何本机绝对路径（如 `C:\\...`、`/Users/...`、`/home/...`），**严禁**包含任何 `<!-- proma:... -->` 注释块。',
    `- 常驻护栏预算：剔除空白字符后尽量控制在 ≤ ${PROJECT_MAP_MAX_CHARS} 字符，只保留子项目结构、常用命令、构建验证与全局红线。`,
    '- 所有命令、路径与架构描述必须来自本轮实际读取的项目证据，不得凭空猜测。',
    '- 完成后必须调用 `SubmitProjectMapProposal` 提交 `afterContent` 与简洁中文 `summary`（说明核验依据与变更点）；若无需更新，说明理由并直接结束，不要提交空提案。',
  ]

  if (params.kind === 'create') {
    return [
      '请为当前项目根生成一份精炼的项目地图 `AGENTS.md` 起草提案。',
      '',
      '## 执行步骤',
      '1. 使用 `ls`、`find`、`read` 查看根目录 manifest、脚本、测试配置、关键入口与 README。',
      '2. 提炼简洁、可执行的 Markdown（常用命令、目录边界、架构约定、红线）。',
      '3. 调用 `SubmitProjectMapProposal` 提交提案。',
      '',
      ...commonConstraints,
    ].join('\n')
  }

  if (params.kind === 'slim_down') {
    return [
      '当前项目根 `AGENTS.md` 超出 4000 非空白字符预算，请生成瘦身下沉提案。',
      '',
      '## 执行步骤',
      '1. 读取项目根 `AGENTS.md`，并调用 `MemoryInspect` 查看当前 `MEMORY.md` 与主题文件及最新 64 位 `revision`。',
      `2. 将 \`afterContent\` 压缩回 ≤ ${PROJECT_MAP_MAX_CHARS} 非空白字符，仅保留高频常驻的子项目结构、常用命令与全局红线。`,
      '3. 将被移除但仍有长期价值的模块细节、排障经验与专题知识放入 `memoryItems`（下沉到 `memory/*.md` 并同步 `MEMORY.md` 一行路由；新建主题文件的 `baseRevision` 填 `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`），确保知识零丢失。',
      '4. 调用 `SubmitProjectMapProposal` 提交提案。',
      '',
      ...commonConstraints,
    ].join('\n')
  }

  if (params.kind === 'migrate_claude') {
    return [
      '当前项目根存在旧 `CLAUDE.md` / `CLAUDE.MD`，且尚未建立有效 `AGENTS.md`。请生成迁移提案。',
      '',
      '## 执行步骤',
      '1. 使用 `read` 阅读 `CLAUDE.md`（或 `CLAUDE.MD`）原文，并用 `ls` / `read` 核验当前仓库 manifest、脚本与目录。',
      '2. 保留仍被项目证据支持的规则、命令与架构边界；丢弃过时内容、一次性调试记录及仅适用于 Claude 的运行时措辞。',
      '3. **绝不要要求删除或重命名原 `CLAUDE.md`**，仅在提案中输出目标 `AGENTS.md` 正文。',
      '4. 调用 `SubmitProjectMapProposal` 提交提案。',
      '',
      ...commonConstraints,
    ].join('\n')
  }

  if (params.kind === 'migrate_outer_agents') {
    const outerSection = (params.outerContents ?? [])
      .map((item, idx) => `### 旧外层来源 ${idx + 1}：\`${item.path}\`\n\`\`\`markdown\n${item.content}\n\`\`\``)
      .join('\n\n')
    return [
      '当前项目根与 Proma 工作区外层同时存在不同的 `AGENTS.md`，请语义合并并生成统一提案（批准后旧外层文件会自动可恢复归档到 `instruction-archive/`）。',
      '',
      '## 当前项目根内容',
      '```markdown',
      params.beforeContent,
      '```',
      '',
      outerSection,
      '',
      '## 执行步骤',
      '1. 逐项对比两侧规则，结合仓库证据去重与解决冲突，不丢失任何有效项目约定。',
      '2. 在 `summary` 中简明说明保留、去重与冲突取舍依据。',
      '3. 调用 `SubmitProjectMapProposal` 提交提案。',
      '',
      ...commonConstraints,
    ].join('\n')
  }

  return [
    '请对当前项目根 `AGENTS.md` 执行只读复查，必要时生成最小增量更新提案。',
    '',
    '## 执行步骤',
    '1. 读取现有 `AGENTS.md`，并使用 `ls` / `read` / `grep` 核验其中描述的目录、脚本、命令与红线是否仍与仓库现状一致。',
    '2. 保留用户手写规则与结构，仅对过时、错误或缺失的关键事实做最小增量修改。',
    '3. 若现有内容完全准确、无需改动，说明核验依据并直接结束，不要提交提案；否则调用 `SubmitProjectMapProposal` 提交提案。',
    '',
    ...commonConstraints,
  ].join('\n')
}

function cleanupOldProposalSessions(now = Date.now()): void {
  for (const session of listAgentSessions()) {
    if (session.memoryDreamMode !== true || !session.title.startsWith('[ProjectMap]')) continue
    if (now - session.updatedAt < PROPOSAL_SESSION_RETENTION_MS) continue
    try { deleteAgentSession(session.id) } catch { /* ignore */ }
  }
}

/**
 * 生成项目地图提案：
 * - `strip_legacy_blocks`：零 LLM 确定性清理；
 * - `migrate_outer_agents`：单边/相同正文走零 LLM 确定性合并，冲突时转只读 Headless LLM；
 * - `create` / `slim_down` / `refresh` / `migrate_claude`：受控只读 Headless LLM。
 */
export async function generateProjectMapProposal(
  input: ProjectMapProposalGenerateInput,
  override?: ProjectMapProposalRootsOverride,
): Promise<ProjectMapProposalGenerateResult> {
  const workspaceSlug = input.workspaceSlug.trim()
  if (!workspaceSlug) return { status: 'error', message: 'workspaceSlug 必填' }

  if (input.kind === 'strip_legacy_blocks') {
    return generateStripLegacyBlocksProposal(workspaceSlug, override)
  }

  let outerMigrationSeed: {
    targetPath: string
    targetRevision: string
    beforeContent: string
    legacyOuterSources: ProjectMapLegacyOuterSource[]
    outerContents: Array<{ path: string; content: string }>
  } | undefined

  if (input.kind === 'migrate_outer_agents') {
    const quick = tryGenerateDeterministicOuterMigrationProposal(workspaceSlug, override)
    if (!('needsLlm' in quick)) return quick
    outerMigrationSeed = quick
  }

  if (activeProposalRuns.has(workspaceSlug)) {
    return { status: 'error', message: '当前工作区已有项目地图提案正在生成，请稍候再试。' }
  }

  const run = runHeadlessProposalGeneration(workspaceSlug, input, outerMigrationSeed, override)
  activeProposalRuns.set(workspaceSlug, run)
  try {
    return await run
  } finally {
    activeProposalRuns.delete(workspaceSlug)
  }
}

async function runHeadlessProposalGeneration(
  workspaceSlug: string,
  input: ProjectMapProposalGenerateInput,
  outerMigrationSeed: {
    targetPath: string
    targetRevision: string
    beforeContent: string
    legacyOuterSources: ProjectMapLegacyOuterSource[]
    outerContents: Array<{ path: string; content: string }>
  } | undefined,
  override?: ProjectMapProposalRootsOverride,
): Promise<ProjectMapProposalGenerateResult> {
  const workspace = getAgentWorkspaceBySlug(workspaceSlug)
  if (!workspace) {
    return { status: 'error', message: `未找到工作区：${workspaceSlug}` }
  }
  if (workspace.sshTarget) {
    return { status: 'error', message: 'SSH 远端项目暂不支持自动生成项目地图提案，请直接在远端维护 AGENTS.md。' }
  }

  let channelId: string
  let modelId: string | undefined
  try {
    const resolved = resolveChannelAndModel(input)
    channelId = resolved.channelId
    modelId = resolved.modelId
  } catch (error) {
    return { status: 'error', message: error instanceof Error ? error.message : String(error) }
  }

  const { workspaceRoot, projectRoot } = resolveRoots(workspaceSlug, override)
  let targetPath: string
  let baseRevision: string
  let beforeContent: string
  if (outerMigrationSeed) {
    targetPath = outerMigrationSeed.targetPath
    baseRevision = outerMigrationSeed.targetRevision
    beforeContent = outerMigrationSeed.beforeContent
  } else {
    targetPath = projectInstructionsPath(projectRoot)
    try {
      const snapshot = readInstructionFile(targetPath)
      baseRevision = snapshot.revision
      beforeContent = snapshot.content ?? ''
    } catch (error) {
      return { status: 'error', message: error instanceof Error ? error.message : String(error) }
    }
  }

  try { cleanupOldProposalSessions() } catch { /* ignore */ }

  const session = createAgentSession(
    `[ProjectMap] ${workspace.name}`,
    channelId,
    workspace.id,
    modelId,
  )
  // 标记 memoryDreamMode: true 以隐藏于普通会话列表并排除出 TranscriptSearch / Dreaming。
  updateAgentSessionMeta(session.id, { memoryDreamMode: true })

  activeRunContexts.set(session.id, {
    workspaceSlug,
    workspaceRoot,
    projectRoot,
    targetPath,
    kind: input.kind,
    baseRevision,
    beforeContent,
    legacyOuterSources: outerMigrationSeed?.legacyOuterSources,
    rootsOverride: override,
  })

  const prompt = buildProposalPrompt({
    kind: input.kind,
    targetPath,
    beforeContent,
    outerContents: outerMigrationSeed?.outerContents,
  })
  const { runAgentHeadless, stopAgent } = await import('./agent-service')

  let runError: string | undefined
  let timedOut = false
  try {
    await new Promise<void>((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (): void => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        resolve()
      }
      timer = setTimeout(() => {
        timedOut = true
        try { stopAgent(session.id) } catch { /* ignore */ }
        finish()
      }, PROPOSAL_RUN_TIMEOUT_MS)
      timer.unref?.()

      void runAgentHeadless(
        {
          sessionId: session.id,
          userMessage: prompt,
          channelId,
          modelId,
          workspaceId: workspace.id,
          triggeredBy: 'automation',
          permissionModeOverride: 'plan',
          projectMapProposalMode: true,
        },
        {
          onError: (err) => {
            runError = err
            finish()
          },
          onComplete: () => {
            finish()
          },
          onTitleUpdated: () => { /* 项目地图提案禁用自动标题 */ },
        },
      ).then(() => finish()).catch((err) => {
        runError = err instanceof Error ? err.message : String(err)
        finish()
      })
    })
  } finally {
    activeRunContexts.delete(session.id)
  }

  const proposalId = activeSessionProposalIds.get(session.id)
  activeSessionProposalIds.delete(session.id)

  if (timedOut && !runError) {
    runError = `项目地图提案生成超时（超过 ${Math.round(PROPOSAL_RUN_TIMEOUT_MS / 60000)} 分钟），已中止`
  }
  if (runError) {
    return { status: 'error', sessionId: session.id, message: runError }
  }
  if (!proposalId) {
    return { status: 'empty', sessionId: session.id, message: '本次复查未生成需要修改的项目地图提案。' }
  }
  const proposal = getProjectMapProposal(workspaceSlug, proposalId, override)
  if (!proposal) {
    return { status: 'empty', sessionId: session.id, message: '未找到已生成的提案文件。' }
  }
  return { status: 'completed', sessionId: session.id, proposal }
}

/** 原子备份原项目根 AGENTS.md 到 `<workspaceRoot>/project-map-backups/`。 */
function backupExistingAgentsFile(
  workspaceSlug: string,
  proposalId: string,
  content: string,
  override?: ProjectMapProposalRootsOverride,
): string {
  const dir = getProjectMapBackupsDir(workspaceSlug, override)
  mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  let candidate = join(dir, `${stamp}-${proposalId.slice(0, 8)}.md`)
  let suffix = 2
  while (existsSync(candidate)) {
    candidate = join(dir, `${stamp}-${proposalId.slice(0, 8)}-${suffix}.md`)
    suffix += 1
  }
  writeTextFileAtomic(candidate, content)
  return candidate
}

/**
 * 批准并原子应用一条项目地图提案：
 * 1. 复核项目根 `AGENTS.md` 当前 sha256 与 `baseRevision`；
 * 2. 若有 `legacyOuterSources`，一并复核各外层源文件 revision；
 * 3. 若有 `memoryItems`，先预校验全部目标 revision，再顺序落盘；任意失败则中止（必要时回滚已写项），绝不改写 `AGENTS.md`；
 * 4. 备份原 `AGENTS.md` → 原子写入新正文 → 归档旧外层文件 → 记录复查完成 → 广播更新事件。
 */
export async function applyProjectMapProposal(
  input: ProjectMapProposalApplyInput,
  override?: ProjectMapProposalRootsOverride,
): Promise<ProjectMapProposalApplyResult> {
  const { workspaceSlug, proposalId } = input
  return withMemoryWriteLock(`project-map:${workspaceSlug}`, () => {
    const proposal = getProjectMapProposal(workspaceSlug, proposalId, override)
    if (!proposal) {
      throw new Error(`未找到项目地图提案：${proposalId}`)
    }
    if (proposal.status === 'stale') {
      return { status: 'stale', proposal, message: '提案已过期，请重新生成后再批准。' }
    }
    if (proposal.status !== 'pending') {
      throw new Error(`提案当前状态为 ${proposal.status}，不能重复应用。`)
    }

    const { workspaceRoot, projectRoot } = resolveRoots(workspaceSlug, override)

    // 1. 复核目标文件 revision（sha256(content ?? '')，不含 mtime）
    let currentTarget
    try {
      currentTarget = readInstructionFile(proposal.targetPath)
    } catch (error) {
      return {
        status: 'error',
        proposal,
        message: `无法安全读取目标 AGENTS.md：${error instanceof Error ? error.message : String(error)}`,
      }
    }
    if (currentTarget.revision !== proposal.baseRevision) {
      proposal.status = 'stale'
      writeProposalAtomic(getProposalFilePath(workspaceSlug, proposal.id, override), proposal)
      emitProjectMapUpdated({ workspaceSlug, proposalId: proposal.id, reason: 'stale' })
      return {
        status: 'stale',
        proposal,
        message: '项目根 AGENTS.md 在提案生成后已被修改，已将提案标记为过期，请重新生成。',
      }
    }

    // 2. 复核旧外层源文件 revision
    if (proposal.legacyOuterSources?.length) {
      for (const source of proposal.legacyOuterSources) {
        let currentSource
        try {
          currentSource = readInstructionFile(source.path)
        } catch (error) {
          proposal.status = 'stale'
          writeProposalAtomic(getProposalFilePath(workspaceSlug, proposal.id, override), proposal)
          emitProjectMapUpdated({ workspaceSlug, proposalId: proposal.id, reason: 'stale' })
          return {
            status: 'stale',
            proposal,
            message: `旧外层规则无法安全读取（${source.path}）：${error instanceof Error ? error.message : String(error)}`,
          }
        }
        if (currentSource.content === null || currentSource.revision !== source.revision) {
          proposal.status = 'stale'
          writeProposalAtomic(getProposalFilePath(workspaceSlug, proposal.id, override), proposal)
          emitProjectMapUpdated({ workspaceSlug, proposalId: proposal.id, reason: 'stale' })
          return {
            status: 'stale',
            proposal,
            message: `旧外层规则已被修改或移除（${source.path}），已将提案标记为过期，请重新生成。`,
          }
        }
      }
    }

    // 3. 配套下沉记忆项：先预校验全部 baseRevision，再落盘；失败时中止且不改写 AGENTS.md
    if (proposal.memoryItems?.length) {
      const checkedTargets = new Set<string>()
      for (const item of proposal.memoryItems) {
        if (checkedTargets.has(item.target)) continue
        try {
          const doc = readMemoryDocument(item.target, workspaceSlug)
          if (doc.revision !== item.baseRevision) {
            return {
              status: 'error',
              proposal,
              message: `配套下沉记忆「${item.target}」已被外部修改（revision 不一致），已中止应用且未改写 AGENTS.md。`,
            }
          }
          checkedTargets.add(item.target)
        } catch (error) {
          // 目标主题尚未创建时，空文件 sha256 视为合法基线。
          const emptyRevision = hashProjectMapContent('')
          if (item.baseRevision !== emptyRevision) {
            return {
              status: 'error',
              proposal,
              message: `配套下沉记忆「${item.target}」校验失败：${error instanceof Error ? error.message : String(error)}`,
            }
          }
          checkedTargets.add(item.target)
        }
      }

      const appliedBackups: Array<{ target: string; snapshotId?: string; newRevision: string }> = []
      const expectedRevisions = new Map<string, string>()
      for (const item of proposal.memoryItems) {
        try {
          const expectedRevision = expectedRevisions.get(item.target) ?? item.baseRevision
          const res = updateMemory(
            {
              target: item.target,
              revision: expectedRevision,
              summary: `项目地图瘦身下沉：${item.rationale}`.slice(0, 160),
              ...(item.operations?.length ? { operations: item.operations } : { content: item.content }),
            },
            workspaceSlug,
          )
          appliedBackups.push({ target: item.target, snapshotId: res.snapshotId, newRevision: res.revision })
          expectedRevisions.set(item.target, res.revision)
          item.status = 'applied'
          item.appliedSnapshotId = res.snapshotId
        } catch (error) {
          // 尽力回滚本次已写入的记忆项，保证知识一致性且绝不改写 AGENTS.md。
          for (let i = appliedBackups.length - 1; i >= 0; i--) {
            const applied = appliedBackups[i]!
            if (!applied.snapshotId) continue
            try {
              const latest = readMemoryDocument(applied.target, workspaceSlug)
              restoreMemoryRevision(applied.target, applied.snapshotId, latest.revision, workspaceSlug)
            } catch { /* ignore best-effort rollback */ }
          }
          for (const resetItem of proposal.memoryItems) {
            if (resetItem.status === 'applied') {
              resetItem.status = 'pending'
              delete resetItem.appliedSnapshotId
            }
          }
          return {
            status: 'error',
            proposal,
            message: `配套下沉记忆「${item.target}」写入失败，已中止应用且未改写 AGENTS.md：${error instanceof Error ? error.message : String(error)}`,
          }
        }
      }
    }

    // 4. 备份原 AGENTS.md（若存在）
    let backupPath: string | undefined
    if (currentTarget.content !== null) {
      backupPath = backupExistingAgentsFile(workspaceSlug, proposal.id, currentTarget.content, override)
    }

    // 5. 原子写入新 AGENTS.md
    mkdirSync(dirname(proposal.targetPath), { recursive: true })
    writeTextFileAtomic(proposal.targetPath, proposal.afterContent)

    // 6. 旧外层迁移批准后将旧文件移动到 instruction-archive/（移动不删除）
    if (proposal.kind === 'migrate_outer_agents' && proposal.legacyOuterSources?.length) {
      archiveInstructionFilesToWorkspace(workspaceRoot, proposal.id, proposal.legacyOuterSources)
    }

    // 7. 记录复查完成（使用 inspectProjectMap 的 revision）
    try {
      const updatedMap = inspectProjectMap(projectRoot)
      if (updatedMap.revision && updatedMap.status !== '不可安全修改') {
        completeProjectMapReview(workspaceRoot, projectRoot, updatedMap.revision, proposal.summary)
      }
    } catch (error) {
      console.warn('[ProjectMapProposal] 更新复查记录失败:', error)
    }

    // 8. 更新提案状态并广播事件
    proposal.status = 'applied'
    proposal.appliedAt = Date.now()
    if (backupPath) proposal.backupPath = backupPath
    writeProposalAtomic(getProposalFilePath(workspaceSlug, proposal.id, override), proposal)
    emitProjectMapUpdated({ workspaceSlug, proposalId: proposal.id, reason: 'applied' })

    return {
      status: 'applied',
      proposal,
      ...(backupPath ? { backupPath } : {}),
    }
  })
}

export function dismissProjectMapProposal(
  input: ProjectMapProposalDismissInput,
  override?: ProjectMapProposalRootsOverride,
): ProjectMapProposal {
  const proposal = getProjectMapProposal(input.workspaceSlug, input.proposalId, override)
  if (!proposal) {
    throw new Error(`未找到项目地图提案：${input.proposalId}`)
  }
  proposal.status = 'dismissed'
  writeProposalAtomic(getProposalFilePath(input.workspaceSlug, proposal.id, override), proposal)
  emitProjectMapUpdated({ workspaceSlug: input.workspaceSlug, proposalId: proposal.id, reason: 'dismissed' })
  return proposal
}
