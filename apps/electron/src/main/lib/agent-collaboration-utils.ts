/**
 * Agent 协作会话纯工具函数
 *
 * 不依赖 Electron 和磁盘服务，便于单元测试。
 */

import {
  DEFAULT_DELEGATION_WAIT_SECONDS,
  PROMA_DEFAULT_PERMISSION_MODE,
  type AgentDelegationRole,
  type AgentDelegationStatus,
  type AgentSessionMeta,
  type PromaPermissionMode,
} from '@proma/shared'
import { onAbort } from './abort-utils'

export const MAX_RUNNING_DELEGATIONS_PER_PARENT = 50
/**
 * 未显式指定时，父会话等待子会话完成的时长。
 *
 * 定义在 @proma/shared，因为 utility 进程的请求超时策略也要用同一个值；
 * 这里保持导出，既有 import 方无需改动。
 */
export { DEFAULT_DELEGATION_WAIT_SECONDS }
/** 显式指定 timeoutSeconds 时允许的最大等待时长。 */
export const MAX_DELEGATION_WAIT_SECONDS = 2 * 60 * 60

/**
 * 等待子会话结束的原因。
 *
 * - `settled`：子会话完成/失败/取消，记录状态已确定。
 * - `timeout`：达到等待上限，子会话仍在运行。
 * - `aborted`：调用方取消（桥接超时或用户停止），子会话仍在运行。
 */
export type DelegationWaitOutcome = 'settled' | 'timeout' | 'aborted'

/**
 * 等待子会话完成，带超时与外部取消。
 *
 * 不抛错也不判定成败：超时与取消都只返回原因，调用方按记录状态决定返回内容
 * （running 时提示改用 wait_for_delegations 收敛）。无论哪条路径结束都会清理
 * timer 与 abort 监听器，避免长驻会话里泄漏监听器或悬挂定时器。
 */
export async function waitForDelegationCompletion(
  completion: Promise<void>,
  options: { timeoutMs: number; signal?: AbortSignal },
): Promise<DelegationWaitOutcome> {
  const { timeoutMs, signal } = options
  if (signal?.aborted) return 'aborted'

  let timer: ReturnType<typeof setTimeout> | undefined
  let detachAbort: (() => void) | undefined

  const timeout = new Promise<DelegationWaitOutcome>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs)
  })
  const aborted = new Promise<DelegationWaitOutcome>((resolve) => {
    if (!signal) return
    detachAbort = onAbort(signal, () => resolve('aborted'))
  })
  const settled = completion.then<DelegationWaitOutcome>(() => 'settled')

  try {
    return await Promise.race([settled, timeout, aborted])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    detachAbort?.()
  }
}

/**
 * 为具有副作用的工具调用提供进程内幂等保护。
 *
 * Pi runtime 在流恢复或上游重放时可能再次执行同一个 toolCallId；以父会话和
 * toolCallId 作为键可复用第一次的结果，避免重复创建子会话。缓存有界，防止长
 * 会话中的工具调用 ID 无限累积。
 */
export function createToolCallIdempotencyCache<T>(maxEntries = 512): {
  getOrCreate: (parentSessionId: string, toolCallId: string | undefined, create: () => T) => T
} {
  const entries = new Map<string, T>()

  return {
    getOrCreate(parentSessionId, toolCallId, create) {
      const normalizedCallId = toolCallId?.trim()
      // 缺少稳定调用 ID 时无法安全去重，保持原有执行语义。
      if (!normalizedCallId) return create()

      const key = `${parentSessionId}:${normalizedCallId}`
      if (entries.has(key)) return entries.get(key)!

      const result = create()
      entries.set(key, result)
      while (entries.size > maxEntries) {
        const oldestKey = entries.keys().next().value
        if (!oldestKey) break
        entries.delete(oldestKey)
      }
      return result
    },
  }
}

interface RecoveredDelegationState {
  delegationId: string
  parentSessionId: string
  childSessionId: string
  title: string
  role: AgentDelegationRole
  goal: string
  permissionMode: PromaPermissionMode
  status: AgentDelegationStatus
  startedAt: number
  completedAt?: number
}

export function resolveDelegationPermissionMode(
  _parentMode: PromaPermissionMode | undefined,
  _requestedMode: PromaPermissionMode | undefined,
): PromaPermissionMode {
  // Pi 子会话目前固定直接执行。
  return 'bypassPermissions'
}

export function buildRecoveredDelegationState(input: {
  parentSessionId: string
  delegationId: string
  session: AgentSessionMeta
  fallbackPermissionMode?: PromaPermissionMode
}): RecoveredDelegationState {
  const persistedStatus = input.session.delegationStatus
  // 从持久化记录恢复但不在 live Map 中，说明当前进程并没有这个委派在跑。
  // 若磁盘里还残留 running（例如应用重启/崩溃后），应视为 interrupted，
  // 否则 continue_delegation 会把它误判为“仍在运行”而拒绝恢复。
  const status = persistedStatus === 'running'
    ? 'interrupted'
    : (persistedStatus ?? 'interrupted')
  return {
    delegationId: input.delegationId,
    parentSessionId: input.parentSessionId,
    childSessionId: input.session.id,
    title: input.session.title,
    role: input.session.delegationRole ?? 'custom',
    goal: input.session.delegationGoal ?? '',
    permissionMode: input.session.permissionMode ?? input.fallbackPermissionMode ?? PROMA_DEFAULT_PERMISSION_MODE,
    status,
    startedAt: input.session.createdAt,
    completedAt: persistedStatus ? input.session.updatedAt : undefined,
  }
}

export type DeepResearchTrack = 'deep_coder' | 'deep_investigator'

export const DEEP_RESEARCH_TRACKS: readonly DeepResearchTrack[] = [
  'deep_coder',
  'deep_investigator',
]

export const DEEP_RESEARCH_TRACK_LABELS: Record<DeepResearchTrack, string> = {
  deep_coder: 'DeepCoder · 深度实现',
  deep_investigator: 'DeepInvestigator · 深度根因排查',
}

export const DEEP_RESEARCH_TRACK_INSTRUCTIONS: Record<DeepResearchTrack, string> = {
  deep_coder: '当前轨道为 **DeepCoder（深度实现/重构）**：面向高难度缺陷、并发竞态、算法优化或复杂重构。请在隔离上下文中探索代码库、完成最小必要改动，并运行真实测试与边界检查。',
  deep_investigator: '当前轨道为 **DeepInvestigator（深度根因排查）**：面向跨代码库执行路径追踪与偶发故障定位。**严禁直接修改业务代码**，请通过调用链、状态与日志证据锁定精确根因与复现条件。',
}

export type DeepResearchStage = 'implement' | 'challenge' | 'fix' | 'reverify'

export const DEEP_RESEARCH_STAGES: readonly DeepResearchStage[] = [
  'implement',
  'challenge',
  'fix',
  'reverify',
]

export const DEEP_RESEARCH_STAGE_LABELS: Record<DeepResearchStage, string> = {
  implement: '首轮实现/排查',
  challenge: '对抗质疑',
  fix: '定向修复',
  reverify: '重新验证',
}

export const DEEP_RESEARCH_STAGE_INSTRUCTIONS: Record<DeepResearchStage, string> = {
  implement: '本阶段对应 Boost 阶段 2 首轮执行：DeepCoder 轨道负责产出候选实现并运行真实测试与边界检查；DeepInvestigator 轨道负责追踪调用链并给出带实证的根因定位（不改业务代码）。请明确列出改动文件/关键证据与自检结果。',
  challenge: '本阶段对应 Boost 对抗改进轮次（Challenge Round）：请以**用户原样需求**为唯一基准独立审查，刻意尝试击破上一轮方案或根因结论——排查边界条件、并发竞态、性能与安全隐患、未覆盖需求及潜在回归，不要受前一 worker 的解释误导，必须给出可复现或可定位的具体问题清单。',
  fix: '本阶段对应 Boost 缺陷修复轮次：逐项响应质疑清单——DeepCoder 轨道用最小必要改动修复确认的缺陷并补齐测试；DeepInvestigator 轨道补齐遗漏路径证据或反证；对确属误报的条目给出可核查技术依据。',
  reverify: '本阶段对应 Boost 独立重新验证：运行真实测试与边界检查，端到端确认所有质疑项已关闭且无新回归，给出明确 `PASS / FAIL` 结论与可核查证据；若为 `FAIL`，说明阻塞项以供主控开启下一轮（round + 1）改进。',
}

export function buildDelegationPrompt(input: {
  parentSessionId: string
  delegationId: string
  role: AgentDelegationRole
  task: string
  expectedOutput?: string
  agentName?: string
  boardEnabled?: boolean
  boardTaskId?: string
  boardOwnedScope?: string
  boardSnapshotText?: string
  boardMessagesText?: string
  pipelineStage?: DeepResearchStage
  pipelineTrack?: DeepResearchTrack
  pipelineRound?: number
}): string {
  const expectedOutput = input.expectedOutput?.trim()
  const agentName = input.agentName?.trim()
  const boardTaskId = input.boardTaskId?.trim()
  const boardOwnedScope = input.boardOwnedScope?.trim()
  const boardSnapshotText = input.boardSnapshotText?.trim()
  const boardMessagesText = input.boardMessagesText?.trim()
  const isVerifier = Boolean(agentName && agentName.replace(/^@+/, '').toLowerCase().includes('verifier'))
  const identityLine = agentName
    ? `你是 Proma 协同子 Agent「${agentName}」。你由父 Agent 会话 ${input.parentSessionId} 委派创建，委派 ID 为 ${input.delegationId}。`
    : `你是 Proma 协作子 Agent。你由父 Agent 会话 ${input.parentSessionId} 委派创建，委派 ID 为 ${input.delegationId}。`
  const boardTaskLine = boardTaskId
    ? isVerifier
      ? `\n- 你当前负责核验的共享看板任务 ID 为 \`${boardTaskId}\`（系统已自动绑定当前委派并保留任务原状态与归属；核验后将任务置为 \`done\` 或 \`blocked\`）。`
      : `\n- 你当前认领的共享看板任务 ID 为 \`${boardTaskId}\`（系统已自动绑定当前委派并将状态置为 \`in_progress\`）。`
    : ''
  const ownedScopeLine = boardOwnedScope
    ? `\n- **文件/模块归属边界（Ownership）**：你仅负责 \`${boardOwnedScope}\`，严禁修改其他工作 Agent 归属的文件，避免并行写冲突。`
    : ''
  const roleSpecificBoardRule = isVerifier
    ? '\n- **独立验证者职责**：作为 `@verifier`，请独立审查已进入 `in_review` 任务的代码 diff 与测试结果，不得草率背书；逐项验收后通过 `mcp__collaboration__board_update_task` 将对应任务更新为 `done`（通过）或 `blocked`（发现缺陷并写清文件、行号与复现方式），并通过 `mcp__collaboration__board_post_message` 向责任 `@worker` 与 `@coordinator` 公开反馈审查意见。'
    : '\n- **具名工作 Agent 职责**：专注完成你归属范围内的实现与自测。\n- **中途实时汇报（关键）**：执行过程中一旦有重要发现（例如接口/数据结构变化影响其他 worker、发现共享底层问题、存在方案分歧或需要协调器拍板），**不要等到全部做完再说**——立即调用 `mcp__collaboration__board_post_message`（`kind: "finding"` 或 `"decision_needed"`，并 `mentions: ["coordinator", ...受影响成员]`）实时唤醒协调器。\n- **响应实时指令**：若运行中途收到 `[来自协调器的实时指令]` 消息，务必第一时间按最新指令调整工作方向，避免在已过时路径上继续浪费时间。\n- **完成后流式交验**：完成自测后立即调用 `mcp__collaboration__board_update_task` 将任务置为 `in_review` 并写明改动文件与验证结果，便于协调器第一时间派出 `@verifier` 并行验收。'
  const boardSnapshotBlock = boardSnapshotText
    ? `\n\n### 当前共享协同看板任务\n\n${boardSnapshotText}`
    : ''
  const boardMessagesBlock = boardMessagesText
    ? `\n\n### 近期共享看板动态\n\n${boardMessagesText}`
    : ''
  const boardSection = input.boardEnabled
    ? `\n\n## 共享实时协同看板约定（Swarm 协同）\n\n- 当前会话处于**协同模式**，你与协调器、其他具名工作 Agent 以及独立 \`@verifier\` 共享同一块实时看板与公共动态流。${boardTaskLine}${ownedScopeLine}${roleSpecificBoardRule}\n- 可随时调用 \`mcp__collaboration__board_get\` 查看全局任务与全部公共动态。${boardSnapshotBlock}${boardMessagesBlock}`
    : ''
  const roundTag = input.pipelineRound && input.pipelineRound > 0 ? ` · 第 ${input.pipelineRound} 轮` : ''
  const trackBlock = input.pipelineTrack
    ? `\n- ${DEEP_RESEARCH_TRACK_INSTRUCTIONS[input.pipelineTrack]}`
    : ''
  const stageSection = input.pipelineStage
    ? `\n\n## 深研流水线（Boost）：${DEEP_RESEARCH_STAGE_LABELS[input.pipelineStage]}（${input.pipelineStage}${roundTag}）\n\n- ${DEEP_RESEARCH_STAGE_INSTRUCTIONS[input.pipelineStage]}${trackBlock}\n- **上下文隔离**：冗长调试日志与临时尝试保留在当前子会话内，最终回复只输出精炼结论、改动清单与可核查测试/路径证据，便于主控在阶段 3 独立抽检。`
    : ''
  return `${identityLine}

## 工作边界

- 只处理下面的子任务，不要扩展到父任务的其他部分。
- 不要创建新的协作子会话。
- 如需修改文件，保持改动最小，并在最终回复说明文件路径和验证结果。
- 如果信息不足，直接列出缺口，不要编造。${boardSection}${stageSection}

## 子任务角色

${input.role}${agentName ? `（具名：${agentName}）` : ''}

## 子任务

${input.task.trim()}

## 输出要求

${expectedOutput || '最终回复请保持精炼结构化（建议控制在 800 字以内），仅包含：1) 结论与关键发现；2) 改动文件路径清单；3) 关键验证命令与结果；4) 剩余风险或阻塞点。不要在最终回复中粘贴大段完整源码或冗长原始日志。'}`
}

export function buildDelegationTaskWithSharedContext(input: {
  sharedContext?: string
  task: string
}): string {
  const sharedContext = input.sharedContext?.trim()
  const task = input.task.trim()
  if (!sharedContext) return task

  return `共享背景：
${sharedContext}

子任务：
${task}`
}

/** 子会话以异常状态结束：failed / cancelled / interrupted 都意味着目标结果不可用。 */
const ABNORMAL_DELEGATION_STATUSES: ReadonlySet<AgentDelegationStatus> = new Set<AgentDelegationStatus>([
  'failed',
  'cancelled',
  'interrupted',
])

const KNOWN_DELEGATION_STATUSES: readonly AgentDelegationStatus[] = [
  'running',
  'completed',
  'failed',
  'cancelled',
  'interrupted',
]

/**
 * 把持久化摘要里的未知值规范化为委派状态。
 *
 * 旧记录可能缺少 status 字段；无法识别的值按未知处理，不参与异常判定。
 */
export function normalizeDelegationStatus(value: unknown): AgentDelegationStatus | undefined {
  return KNOWN_DELEGATION_STATUSES.find((status) => status === value)
}

/** 委派目标的最小状态视图，用于异常结束判定。 */
interface DelegationStatusSummary {
  status: AgentDelegationStatus
}

/**
 * 判断本次等待目标中是否存在异常结束的子会话。
 *
 * running 与 completed 属于正常状态：前者表示仍在推进（等待超时不应算失败），
 * 后者表示已成功收敛。只有 failed / cancelled / interrupted 才是真正的异常结束。
 */
export function hasAbnormalDelegation(summaries: DelegationStatusSummary[]): boolean {
  return summaries.some((item) => ABNORMAL_DELEGATION_STATUSES.has(item.status))
}
