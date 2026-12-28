/**
 * 离线后台记忆整理（Dreaming）服务（Memory v2 P1-a）。
 *
 * 核心设计约束：
 * 1. 所有提案存储于 <workspaceMemoryDir>/.dreams/<proposalId>.json（自动被 watcher 忽略）；
 *    不进入 deleteMemoryTarget、不进入 MemoryExportBundle 导出导入。
 * 2. 单份提案 <= 256 KiB；每工作区最多保留最近 20 份；超过 30 天的 applied/dismissed 自动 GC。
 * 3. Dreaming 会话以 memoryDreamMode: true 受控运行，严格白名单工具（无 MemoryUpdate / Bash / Write / Edit）。
 * 4. 审批应用走 withMemoryWriteLock + baseRevision 复核；不一致标记 stale，绝不覆盖用户手动编辑；
 *    一致时经由 updateMemory / archiveMemoryTheme 落盘并自动生成 MemoryHistory 快照。
 * 5. 默认关闭自动整理（autoMode='off'）；idle_auto_safe 仅自动应用高置信度、非全局画像、纯 add 的条目。
 */

import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  AgentSessionMeta,
  MemoryDreamApplyInput,
  MemoryDreamApplyResult,
  MemoryDreamDismissInput,
  MemoryDreamEvidence,
  MemoryDreamProposal,
  MemoryDreamProposalItem,
  MemoryDreamTrigger,
  MemoryDreamTriggerInput,
  MemoryDreamTriggerResult,
  MemoryDreamUpdatedEvent,
  MemoryFactOperationPayload,
} from '@proma/shared'
import {
  archiveMemoryTheme,
  readMemoryDocument,
  updateMemory,
} from './memory-service'
import { withMemoryWriteLock } from './project-memory-scaffold'
import {
  getAgentWorkspaceBySlug,
  getWorkspaceAutoMemoryDir,
  getWorkspaceMemoryDreamState,
  recordWorkspaceMemoryDreamFailure,
  recordWorkspaceMemoryDreamRun,
} from './agent-workspace-manager'
import {
  createAgentSession,
  deleteAgentSession,
  listAgentSessions,
  updateAgentSessionMeta,
} from './agent-session-manager'
import { gcMemoryCandidates, listPendingMemoryCandidates } from './memory-candidate-service'
import {
  analyzeWorkspaceMemoryGraph,
  formatGraphReconciliationForDreamPrompt,
  type MemoryGraphReconciliationReport,
} from './memory-graph-reconcile'
import { writeTextFileAtomic } from './safe-file'
import { listRecentWorkspaceTranscriptSessions } from './transcript-search-service'
import { getSettings } from './settings-service'
import { listChannels } from './channel-manager'

const DREAMS_DIR_NAME = '.dreams'
const MAX_DREAM_PROPOSAL_BYTES = 256 * 1024
export const MAX_DREAM_PROPOSALS_PER_WORKSPACE = 20
const DREAM_GC_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
export const IDLE_DREAM_MIN_INTERVAL_MS = 24 * 60 * 60 * 1000
const IDLE_DREAM_MIN_NEW_SESSIONS = 3
/** 失败后的冷却时间：避免自动触发在模型/渠道持续失败时每个会话都重试。 */
export const IDLE_DREAM_FAILURE_COOLDOWN_MS = 60 * 60 * 1000
/** 单次 Dreaming 运行超时时间；超时后主动中止隐藏会话并记为失败。 */
const MEMORY_DREAM_TIMEOUT_MS = 10 * 60 * 1000
/** 隐藏 Dreaming 会话的保留时间；超期后在下次整理开始时清理，避免会话索引与 JSONL 无限增长。 */
const DREAM_SESSION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

/** Dreaming 受控会话严格允许的工具白名单（严禁写入/命令/协同类工具）。 */
export const MEMORY_DREAM_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  'MemoryInspect',
  'MemoryAudit',
  'TranscriptSearch',
  'TranscriptRead',
  'SubmitDreamProposal',
])

const VALID_PROPOSAL_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/
const dreamUpdatedListeners = new Set<(event: MemoryDreamUpdatedEvent) => void>()

/** 追踪一次 Dreaming headless 会话提交的提案 ID（sessionId -> proposalId）。 */
const activeDreamSessionProposals = new Map<string, string>()
/** 每工作区单飞：同一工作区同一时间只允许一个 Dreaming 运行。 */
const activeDreamRuns = new Map<string, Promise<MemoryDreamTriggerResult>>()

export function onMemoryDreamUpdated(listener: (event: MemoryDreamUpdatedEvent) => void): () => void {
  dreamUpdatedListeners.add(listener)
  return () => {
    dreamUpdatedListeners.delete(listener)
  }
}

function emitDreamUpdated(event: MemoryDreamUpdatedEvent): void {
  for (const listener of dreamUpdatedListeners) {
    try {
      listener(event)
    } catch (error) {
      console.warn('[MemoryDream] 通知监听者失败:', error)
    }
  }
}

export interface MemoryDreamRootsOverride {
  projectMemoryDir?: string
}

export function getWorkspaceDreamsDir(workspaceSlug: string, rootsOverride?: MemoryDreamRootsOverride): string {
  const memoryDir = rootsOverride?.projectMemoryDir
    ? rootsOverride.projectMemoryDir
    : getWorkspaceAutoMemoryDir(workspaceSlug)
  return join(memoryDir, DREAMS_DIR_NAME)
}

function assertValidProposalId(proposalId: string): string {
  const trimmed = proposalId.trim()
  if (!VALID_PROPOSAL_ID_RE.test(trimmed)) {
    throw new Error('提案 ID 非法')
  }
  return trimmed
}

function getProposalFilePath(workspaceSlug: string, proposalId: string, rootsOverride?: MemoryDreamRootsOverride): string {
  return join(getWorkspaceDreamsDir(workspaceSlug, rootsOverride), `${assertValidProposalId(proposalId)}.json`)
}

function writeProposalAtomic(filePath: string, proposal: MemoryDreamProposal): void {
  const serialized = JSON.stringify(proposal, null, 2)
  const byteLength = Buffer.byteLength(serialized, 'utf-8')
  if (byteLength > MAX_DREAM_PROPOSAL_BYTES) {
    throw new Error(`Dreaming 提案体积超限（${byteLength} bytes > ${MAX_DREAM_PROPOSAL_BYTES} bytes）`)
  }
  mkdirSync(join(filePath, '..'), { recursive: true })
  // 统一走 safe-file 原子写：私有临时文件 + rename，避免直接 writeFileSync 截断或可预测临时文件风险。
  writeTextFileAtomic(filePath, serialized)
}

function readProposalFile(filePath: string): MemoryDreamProposal | null {
  try {
    const raw = readFileSync(filePath, 'utf-8')
    const parsed = JSON.parse(raw) as MemoryDreamProposal
    if (!parsed || typeof parsed.id !== 'string' || !Array.isArray(parsed.items)) return null
    return parsed
  } catch {
    return null
  }
}

export function listDreamProposals(
  workspaceSlug: string,
  rootsOverride?: MemoryDreamRootsOverride,
): MemoryDreamProposal[] {
  const dir = getWorkspaceDreamsDir(workspaceSlug, rootsOverride)
  if (!existsSync(dir)) return []

  const proposals: MemoryDreamProposal[] = []
  for (const entry of readdirSync(dir)) {
    if (!entry.endsWith('.json')) continue
    const proposal = readProposalFile(join(dir, entry))
    if (proposal) proposals.push(proposal)
  }
  return proposals.sort((a, b) => b.createdAt - a.createdAt)
}

function getDreamProposal(
  workspaceSlug: string,
  proposalId: string,
  rootsOverride?: MemoryDreamRootsOverride,
): MemoryDreamProposal | undefined {
  const filePath = getProposalFilePath(workspaceSlug, proposalId, rootsOverride)
  if (!existsSync(filePath)) return undefined
  return readProposalFile(filePath) ?? undefined
}

/**
 * 清理超出上限（20 份）或已完结超过 30 天的历史提案。
 */
export function gcDreamProposals(
  workspaceSlug: string,
  now = Date.now(),
  rootsOverride?: MemoryDreamRootsOverride,
): number {
  const proposals = listDreamProposals(workspaceSlug, rootsOverride)
  let removed = 0
  const keep: MemoryDreamProposal[] = []

  for (const proposal of proposals) {
    const isTerminal = proposal.status === 'applied' || proposal.status === 'dismissed'
    const isExpired = isTerminal && now - proposal.createdAt > DREAM_GC_MAX_AGE_MS
    if (isExpired) {
      try {
        rmSync(getProposalFilePath(workspaceSlug, proposal.id, rootsOverride), { force: true })
        removed += 1
      } catch { /* ignore */ }
      continue
    }
    keep.push(proposal)
  }

  if (keep.length > MAX_DREAM_PROPOSALS_PER_WORKSPACE) {
    const overflow = keep.slice(MAX_DREAM_PROPOSALS_PER_WORKSPACE)
    for (const proposal of overflow) {
      try {
        rmSync(getProposalFilePath(workspaceSlug, proposal.id, rootsOverride), { force: true })
        removed += 1
      } catch { /* ignore */ }
    }
  }

  if (removed > 0) {
    emitDreamUpdated({ workspaceSlug, reason: 'gc' })
  }
  return removed
}

export interface SubmitDreamProposalItemInput {
  kind: MemoryDreamProposalItem['kind']
  target: string
  baseRevision: string
  rationale: string
  evidence?: MemoryDreamEvidence[]
  operations?: MemoryFactOperationPayload[]
  content?: string
  indexRevision?: string
  indexContent?: string
  confidence?: 'high' | 'medium'
}

interface SubmitDreamProposalInput {
  summary: string
  trigger?: MemoryDreamTrigger
  sourceSessionIds?: string[]
  items: SubmitDreamProposalItemInput[]
  sessionId?: string
}

export function submitDreamProposal(
  workspaceSlug: string,
  input: SubmitDreamProposalInput,
  rootsOverride?: MemoryDreamRootsOverride,
): MemoryDreamProposal {
  const summary = input.summary.trim()
  if (!summary) throw new Error('提案 summary 必填')
  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw new Error('提案至少需要包含 1 条整理项')
  }

  const items: MemoryDreamProposalItem[] = input.items.map((raw, idx) => {
    const target = raw.target.trim()
    const baseRevision = raw.baseRevision.trim()
    const rationale = raw.rationale.trim()
    if (!target) throw new Error(`第 ${idx + 1} 条提案缺少 target`)
    if (!baseRevision) throw new Error(`第 ${idx + 1} 条提案缺少 baseRevision`)
    if (!rationale) throw new Error(`第 ${idx + 1} 条提案缺少 rationale`)

    if (raw.kind === 'archive') {
      if (!raw.indexRevision?.trim() || typeof raw.indexContent !== 'string') {
        throw new Error(`第 ${idx + 1} 条 archive 提案需要提供 indexRevision 与 indexContent`)
      }
    } else if (!raw.operations?.length && typeof raw.content !== 'string') {
      throw new Error(`第 ${idx + 1} 条提案需要提供 operations 或 content`)
    }

    const evidence: MemoryDreamEvidence[] = Array.isArray(raw.evidence)
      ? raw.evidence
          .filter((e) => e && typeof e.sessionId === 'string' && typeof e.messageId === 'string')
          .map((e) => ({
            sessionId: e.sessionId.trim(),
            messageId: e.messageId.trim(),
            quote: typeof e.quote === 'string' ? e.quote.trim().slice(0, 400) : '',
          }))
      : []

    return {
      itemId: `item_${randomUUID().slice(0, 8)}`,
      kind: raw.kind,
      target,
      baseRevision,
      rationale,
      evidence,
      ...(raw.operations?.length ? { operations: raw.operations } : {}),
      ...(typeof raw.content === 'string' ? { content: raw.content } : {}),
      ...(raw.indexRevision ? { indexRevision: raw.indexRevision.trim() } : {}),
      ...(typeof raw.indexContent === 'string' ? { indexContent: raw.indexContent } : {}),
      confidence: raw.confidence === 'high' ? 'high' : 'medium',
      status: 'pending',
    }
  })

  const proposal: MemoryDreamProposal = {
    id: `dream_${Date.now()}_${randomUUID().slice(0, 6)}`,
    workspaceSlug,
    createdAt: Date.now(),
    trigger: input.trigger ?? 'manual',
    status: 'pending',
    sourceSessionIds: [...new Set((input.sourceSessionIds ?? []).filter((id) => typeof id === 'string' && id.trim()))],
    summary,
    items,
  }

  writeProposalAtomic(getProposalFilePath(workspaceSlug, proposal.id, rootsOverride), proposal)
  if (input.sessionId) {
    activeDreamSessionProposals.set(input.sessionId, proposal.id)
  }
  gcDreamProposals(workspaceSlug, Date.now(), rootsOverride)
  emitDreamUpdated({ workspaceSlug, proposalId: proposal.id, reason: 'created' })
  return proposal
}

function recomputeProposalStatus(proposal: MemoryDreamProposal): MemoryDreamProposal['status'] {
  if (proposal.status === 'dismissed') return 'dismissed'
  const appliedCount = proposal.items.filter((i) => i.status === 'applied').length
  const pendingCount = proposal.items.filter((i) => i.status === 'pending').length
  if (appliedCount === proposal.items.length && proposal.items.length > 0) return 'applied'
  if (appliedCount > 0) return 'partially_applied'
  if (pendingCount === 0) return 'dismissed'
  return 'pending'
}

/**
 * 判断一条提案项是否满足 idle_auto_safe 自动应用条件：
 * 仅允许高置信度、非全局画像、纯 add 操作（不删改既有条目，不整篇覆盖）。
 */
export function isSafeAutoApplyDreamItem(item: MemoryDreamProposalItem): boolean {
  if (item.status !== 'pending') return false
  if (item.kind !== 'add') return false
  if (item.confidence !== 'high') return false
  if (item.target === 'global-profile') return false
  if (typeof item.content === 'string') return false
  if (!Array.isArray(item.operations) || item.operations.length === 0) return false
  return item.operations.every((op) => op.op === 'add')
}

/**
 * 在 withMemoryWriteLock 内审批并应用指定提案项。
 * 逐项复核 baseRevision：不一致则标记 stale，绝不覆盖用户手动修改。
 */
export async function applyDreamProposalItems(
  input: MemoryDreamApplyInput,
  rootsOverride?: MemoryDreamRootsOverride,
): Promise<MemoryDreamApplyResult> {
  const { workspaceSlug, proposalId } = input
  return withMemoryWriteLock(`memory-dream:${workspaceSlug}`, () => {
    const proposal = getDreamProposal(workspaceSlug, proposalId, rootsOverride)
    if (!proposal) {
      throw new Error(`未找到 Dreaming 提案: ${proposalId}`)
    }

    const targetItemIds = input.itemIds?.length ? new Set(input.itemIds) : null
    const appliedItemIds: string[] = []
    const staleItemIds: string[] = []
    const errors: Array<{ itemId: string; message: string }> = []
    /**
     * 同一目标文件在同一次审批中可能有多条提案项：
     * - 首项按 item.baseRevision 校验用户是否中途改动；
     * - 后续增量项（operations）沿用本次审批已写入的新 revision，避免同批第二条必然 stale；
     * - 后续整篇 content 覆盖仍判 stale，因为它的正文基于旧 revision，写入会抹掉前一项的修改。
     */
    const expectedRevisions = new Map<string, string>()

    for (const item of proposal.items) {
      if (targetItemIds && !targetItemIds.has(item.itemId)) continue
      if (item.status !== 'pending') continue

      try {
        const targetModifiedInRun = expectedRevisions.has(item.target)
        const expectedRevision = targetModifiedInRun
          ? expectedRevisions.get(item.target)!
          : item.baseRevision
        const current = readMemoryDocument(item.target, workspaceSlug)
        if (current.revision !== expectedRevision) {
          item.status = 'stale'
          staleItemIds.push(item.itemId)
          continue
        }

        if (item.kind === 'archive') {
          if (!item.indexRevision || typeof item.indexContent !== 'string') {
            throw new Error('archive 提案缺少 indexRevision 或 indexContent')
          }
          const currentIndex = readMemoryDocument('MEMORY.md', workspaceSlug)
          if (currentIndex.revision !== item.indexRevision) {
            item.status = 'stale'
            staleItemIds.push(item.itemId)
            continue
          }
          const archiveRes = archiveMemoryTheme(
            workspaceSlug,
            item.target,
            expectedRevision,
            item.indexRevision,
            item.indexContent,
          )
          expectedRevisions.delete(item.target)
          item.status = 'applied'
          item.appliedSnapshotId = archiveRes.snapshotId
          appliedItemIds.push(item.itemId)
        } else {
          if (targetModifiedInRun && !item.operations?.length) {
            // 整篇 content 基于旧 revision，同批已有写入时放弃覆盖，交给用户重新整理。
            item.status = 'stale'
            staleItemIds.push(item.itemId)
            continue
          }
          const updateRes = updateMemory(
            {
              target: item.target,
              revision: expectedRevision,
              summary: `Dreaming 整理：${item.rationale}`.slice(0, 160),
              ...(item.operations?.length ? { operations: item.operations } : { content: item.content }),
            },
            workspaceSlug,
          )
          expectedRevisions.set(item.target, updateRes.revision)
          item.status = 'applied'
          item.appliedSnapshotId = updateRes.snapshotId
          appliedItemIds.push(item.itemId)
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (message.includes('revision') || message.includes('已被修改')) {
          item.status = 'stale'
          staleItemIds.push(item.itemId)
        } else {
          errors.push({ itemId: item.itemId, message })
        }
      }
    }

    proposal.status = recomputeProposalStatus(proposal)
    writeProposalAtomic(getProposalFilePath(workspaceSlug, proposal.id, rootsOverride), proposal)
    emitDreamUpdated({ workspaceSlug, proposalId: proposal.id, reason: 'applied' })

    return {
      proposal,
      appliedItemIds,
      staleItemIds,
      errors,
    }
  })
}

export function dismissDreamProposal(
  input: MemoryDreamDismissInput,
  rootsOverride?: MemoryDreamRootsOverride,
): MemoryDreamProposal {
  const proposal = getDreamProposal(input.workspaceSlug, input.proposalId, rootsOverride)
  if (!proposal) {
    throw new Error(`未找到 Dreaming 提案: ${input.proposalId}`)
  }
  for (const item of proposal.items) {
    if (item.status === 'pending') {
      item.status = 'rejected'
    }
  }
  proposal.status = 'dismissed'
  writeProposalAtomic(getProposalFilePath(input.workspaceSlug, proposal.id, rootsOverride), proposal)
  emitDreamUpdated({ workspaceSlug: input.workspaceSlug, proposalId: proposal.id, reason: 'dismissed' })
  return proposal
}

/**
 * 判断工作区当前是否满足空闲自动 Dreaming 条件：
 * - autoMode 必须为 'idle_propose' 或 'idle_auto_safe'（默认 'off' 不触发）；
 * - 距上次 Dreaming >= 24h；
 * - 距上次失败 >= 1h（失败冷却，避免持续失败时每个会话都重试）；
 * - 自上次 Dreaming 以来新增 >= 3 个已完成主会话。
 */
export function shouldTriggerIdleDream(
  workspaceSlug: string,
  now = Date.now(),
  deps?: {
    getDreamState?: typeof getWorkspaceMemoryDreamState
    listRecentSessions?: typeof listRecentWorkspaceTranscriptSessions
  },
): { eligible: boolean; reason: string; newSessionIds: string[] } {
  const state = (deps?.getDreamState ?? getWorkspaceMemoryDreamState)(workspaceSlug)
  if (state.autoMode === 'off') {
    return { eligible: false, reason: 'autoMode is off', newSessionIds: [] }
  }
  if (state.lastDreamedAt !== undefined && now - state.lastDreamedAt < IDLE_DREAM_MIN_INTERVAL_MS) {
    return { eligible: false, reason: 'cooldown active (<24h)', newSessionIds: [] }
  }
  if (state.lastFailedAt !== undefined && now - state.lastFailedAt < IDLE_DREAM_FAILURE_COOLDOWN_MS) {
    return { eligible: false, reason: 'failure cooldown active (<1h)', newSessionIds: [] }
  }
  const recent = (deps?.listRecentSessions ?? listRecentWorkspaceTranscriptSessions)(workspaceSlug, {
    sinceMs: state.lastDreamedAt,
    limit: 50,
  })
  const newSessionIds = recent.map((s) => s.id)
  if (newSessionIds.length < IDLE_DREAM_MIN_NEW_SESSIONS) {
    return {
      eligible: false,
      reason: `not enough new sessions (${newSessionIds.length} < ${IDLE_DREAM_MIN_NEW_SESSIONS})`,
      newSessionIds,
    }
  }
  return { eligible: true, reason: 'ok', newSessionIds }
}

export function buildMemoryDreamPrompt(
  workspaceSlug: string,
  recentSessions: AgentSessionMeta[],
  pendingCandidates: Array<{ candidateId: string; target?: string; rule: string; evidence: string; pitfall?: string }> = [],
  graphReconciliation?: MemoryGraphReconciliationReport,
): string {
  const sessionList = recentSessions.length > 0
    ? recentSessions.slice(0, 15).map((s) => `- ${s.id} | ${s.title} | updatedAt=${new Date(s.updatedAt).toISOString()}`).join('\n')
    : '（近期无新增主会话，仅针对现有记忆做审计与去重检查）'
  const candidateSection = pendingCandidates.length > 0
    ? [
        '',
        `## 待吸收的委派候选记忆（共 ${pendingCandidates.length} 条）`,
        '以下是委派子 Agent 通过 MemoryPropose 提交、尚未被主控吸收的候选。请用 MemoryInspect / TranscriptSearch 核实；确认有价值的纳入提案（在 rationale 中注明 candidateId），无价值的不要写入：',
        ...pendingCandidates.slice(0, 20).map((item) =>
          `- (${item.candidateId})${item.target ? ` [建议目标: ${item.target}]` : ''} 规则: ${item.rule} | 证据: ${item.evidence}${item.pitfall ? ` | 避坑: ${item.pitfall}` : ''}`,
        ),
      ].join('\n')
    : ''
  const graphSection = formatGraphReconciliationForDreamPrompt(graphReconciliation)

  return [
    `你正在对工作区 \`${workspaceSlug}\` 执行离线只读记忆整理（Memory Dreaming）。`,
    '',
    '## 执行步骤',
    '1. 调用 `MemoryInspect`（不传参数列出全部记忆目标），并读取 `MEMORY.md` 与主要主题文件，记录每个目标的最新 64 位 `revision`。',
    '2. 调用 `MemoryAudit` 检查重复、冲突、未索引主题或悬空路由。',
    '3. 结合以下近期主会话列表，按需调用 `TranscriptSearch` / `TranscriptRead` 核实关键决策、用户纠错与新出现的长期事实（所有证据必须记录准确的 `sessionId` 和稳定 `messageId`）：',
    sessionList,
    candidateSection,
    graphSection,
    '4. 如果发现值得更新、纠错、去重、归档或跨主题显式补链（`[[target.md]]`）的项，调用 `SubmitDreamProposal` 提交一份结构化提案：',
    '   - 优先使用 `operations`（单行 `- ` 条目增删改或块级 `upsert-section`）；仅在整篇重排时使用 `content`。',
    '   - 补链提案应优先补充确实存在依赖/因果关系的跨主题 `[[target.md]]`，切勿向高连接度枢纽文件继续堆砌泛化链接。',
    '   - 每条提案项必须附带 `baseRevision`（来自刚才 `MemoryInspect` 的原文 revision）、`rationale` 与 `evidence`。',
    '   - 如果现有记忆已经准确、无需修改，直接说明“无需整理”并结束，不要提交空提案。',
    '',
    '## 安全约束',
    '- 你处于只读整理模式，不能直接写入记忆文件或执行命令，只能通过 `SubmitDreamProposal` 输出待审提案。',
  ].join('\n')
}

/**
 * 清理超期的隐藏 Dreaming 会话（会话索引 + JSONL），避免长期积累。
 */
function cleanupOldDreamSessions(now = Date.now()): number {
  let removed = 0
  for (const session of listAgentSessions()) {
    if (session.memoryDreamMode !== true) continue
    if (now - session.updatedAt < DREAM_SESSION_RETENTION_MS) continue
    try {
      deleteAgentSession(session.id)
      removed += 1
    } catch (error) {
      console.warn('[MemoryDream] 清理超期 Dreaming 会话失败:', session.id, error)
    }
  }
  return removed
}

/**
 * 前台会话完成后的空闲 Dreaming 入口：条件满足时异步触发一次整理。
 * 不阻塞当前会话完成，任何异常只记录日志。
 */
export function maybeTriggerIdleDream(workspaceSlug: string | undefined): void {
  const slug = workspaceSlug?.trim()
  if (!slug) return
  if (activeDreamRuns.has(slug)) return
  try {
    const decision = shouldTriggerIdleDream(slug)
    if (!decision.eligible) return
  } catch (error) {
    console.warn('[MemoryDream] 检查空闲整理条件失败:', error)
    return
  }
  void runMemoryDream({ workspaceSlug: slug, trigger: 'idle' }).catch((error) => {
    console.warn('[MemoryDream] 空闲整理触发失败:', error)
  })
}

function resolveDreamChannelAndModel(input: MemoryDreamTriggerInput): { channelId: string; modelId?: string } {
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
    throw new Error('未找到可用的模型渠道，请先在设置中配置渠道后再执行记忆整理')
  }
  const firstModel = enabledChannel.models.find((m) => m.enabled)?.id ?? enabledChannel.models[0]?.id
  return {
    channelId: enabledChannel.id,
    modelId: input.modelId?.trim() || firstModel,
  }
}

/**
 * 启动一次受控的离线 Dreaming 整理运行。
 */
export async function runMemoryDream(
  input: MemoryDreamTriggerInput,
): Promise<MemoryDreamTriggerResult> {
  const workspaceSlug = input.workspaceSlug.trim()
  if (!workspaceSlug) {
    return { status: 'error', message: 'workspaceSlug 必填' }
  }
  if (activeDreamRuns.has(workspaceSlug)) {
    return { status: 'error', message: '当前工作区已有记忆整理在运行，请稍后再试' }
  }
  const run = runMemoryDreamInternal(input, workspaceSlug)
  activeDreamRuns.set(workspaceSlug, run)
  try {
    return await run
  } finally {
    activeDreamRuns.delete(workspaceSlug)
  }
}

async function runMemoryDreamInternal(
  input: MemoryDreamTriggerInput,
  workspaceSlug: string,
): Promise<MemoryDreamTriggerResult> {
  const workspace = getAgentWorkspaceBySlug(workspaceSlug)
  if (!workspace) {
    return { status: 'error', message: `未找到工作区: ${workspaceSlug}` }
  }

  let channelId: string
  let modelId: string | undefined
  try {
    const resolved = resolveDreamChannelAndModel(input)
    channelId = resolved.channelId
    modelId = resolved.modelId
  } catch (error) {
    return { status: 'error', message: error instanceof Error ? error.message : String(error) }
  }

  // 超期隐藏会话与候选记忆清理：不阻塞主流程，失败只告警。
  try { cleanupOldDreamSessions() } catch (error) { console.warn('[MemoryDream] 清理超期会话失败:', error) }
  try { gcMemoryCandidates(workspaceSlug) } catch (error) { console.warn('[MemoryDream] 清理候选记忆失败:', error) }

  const dreamState = getWorkspaceMemoryDreamState(workspaceSlug)
  const trigger: MemoryDreamTrigger = input.trigger ?? 'manual'
  const recentSessions = listRecentWorkspaceTranscriptSessions(workspaceSlug, {
    sinceMs: trigger === 'idle' ? dreamState.lastDreamedAt : undefined,
    limit: 20,
  })
  let pendingCandidates: ReturnType<typeof listPendingMemoryCandidates> = []
  try { pendingCandidates = listPendingMemoryCandidates(workspaceSlug) } catch { /* ignore */ }
  let graphReconciliation: MemoryGraphReconciliationReport | undefined
  try { graphReconciliation = analyzeWorkspaceMemoryGraph(workspaceSlug) } catch { /* ignore */ }

  // 创建隔离的临时只读目录，避免影响用户项目工作区
  const dreamCwd = join(tmpdir(), 'proma-memory-dream', workspaceSlug)
  mkdirSync(dreamCwd, { recursive: true })

  const session = createAgentSession(
    `[Dreaming] ${workspace.name}`,
    channelId,
    workspace.id,
    modelId,
  )
  updateAgentSessionMeta(session.id, { memoryDreamMode: true })

  const prompt = buildMemoryDreamPrompt(workspaceSlug, recentSessions, pendingCandidates, graphReconciliation)
  const { runAgentHeadless, stopAgent } = await import('./agent-service')

  let runError: string | undefined
  let timedOut = false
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
    }, MEMORY_DREAM_TIMEOUT_MS)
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
        memoryDreamMode: true,
      },
      {
        onError: (err) => {
          runError = err
          finish()
        },
        onComplete: () => {
          finish()
        },
        onTitleUpdated: () => { /* Dreaming 禁用自动标题 */ },
      },
    ).then(() => finish()).catch((err) => {
      runError = err instanceof Error ? err.message : String(err)
      finish()
    })
  })

  const proposalId = activeDreamSessionProposals.get(session.id)
  activeDreamSessionProposals.delete(session.id)

  if (timedOut && !runError) {
    runError = `记忆整理超时（超过 ${Math.round(MEMORY_DREAM_TIMEOUT_MS / 60000)} 分钟），已中止`
  }

  if (runError) {
    try { recordWorkspaceMemoryDreamFailure(workspaceSlug, Date.now()) } catch { /* ignore */ }
    return { status: 'error', sessionId: session.id, message: runError }
  }

  recordWorkspaceMemoryDreamRun(workspaceSlug, Date.now(), recentSessions[0]?.id)

  if (!proposalId) {
    return {
      status: 'empty',
      sessionId: session.id,
      message: '本次整理未发现需要更新的记忆项',
    }
  }

  let proposal = getDreamProposal(workspaceSlug, proposalId)
  if (!proposal) {
    return {
      status: 'empty',
      sessionId: session.id,
      message: '未找到已生成的提案文件',
    }
  }

  // 仅当触发源为 idle 且用户显式开启 idle_auto_safe 时，自动应用安全新增项
  if (trigger === 'idle' && dreamState.autoMode === 'idle_auto_safe') {
    const safeItemIds = proposal.items
      .filter((item) => isSafeAutoApplyDreamItem(item))
      .map((item) => item.itemId)
    if (safeItemIds.length > 0) {
      const applied = await applyDreamProposalItems({
        workspaceSlug,
        proposalId: proposal.id,
        itemIds: safeItemIds,
      })
      proposal = applied.proposal
    }
  }

  try { gcMemoryCandidates(workspaceSlug) } catch { /* ignore */ }

  return {
    status: 'completed',
    sessionId: session.id,
    proposal,
  }
}
