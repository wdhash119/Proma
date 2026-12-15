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

export function buildDelegationPrompt(input: {
  parentSessionId: string
  delegationId: string
  role: AgentDelegationRole
  task: string
  expectedOutput?: string
  agentName?: string
  boardEnabled?: boolean
}): string {
  const expectedOutput = input.expectedOutput?.trim()
  const agentName = input.agentName?.trim()
  const identityLine = agentName
    ? `你是 Proma 协作子 Agent「${agentName}」。你由父 Agent 会话 ${input.parentSessionId} 委派创建，委派 ID 为 ${input.delegationId}。`
    : `你是 Proma 协作子 Agent。你由父 Agent 会话 ${input.parentSessionId} 委派创建，委派 ID 为 ${input.delegationId}。`
  const boardSection = input.boardEnabled
    ? `\n\n## 共享实时看板协作约定\n\n- 当前会话处于**协作模式**，你与协调器、其他具名工作 Agent 以及 verifier 共享同一块实时看板。\n- 可随时调用 \`mcp__collaboration__board_get\` 查看全局任务状态，开工时调用 \`mcp__collaboration__board_update_task\` 将你负责的任务更新为 \`in_progress\`，完成后更新为 \`in_review\`（若你是 verifier，核验通过请置为 \`done\`，发现缺陷请置为 \`blocked\` 并写明具体问题）。`
    : ''
  return `${identityLine}

## 工作边界

- 只处理下面的子任务，不要扩展到父任务的其他部分。
- 不要创建新的协作子会话。
- 如需修改文件，保持改动最小，并在最终回复说明文件路径和验证结果。
- 如果信息不足，直接列出缺口，不要编造。${boardSection}

## 子任务角色

${input.role}${agentName ? `（具名：${agentName}）` : ''}

## 子任务

${input.task.trim()}

## 输出要求

${expectedOutput || '最终回复请包含：关键发现、已执行操作、验证结果、剩余风险或建议。'}`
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
