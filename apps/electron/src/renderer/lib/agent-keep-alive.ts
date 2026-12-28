/**
 * 最近会话主视图（AgentView）保活的纯逻辑。
 *
 * 状态用两条有序列表表达：
 * - `mounted`：已挂载槽位的稳定顺序。只在「新增会话」或「淘汰会话」时变化，
 *   激活切换不重排，保证 React key 协调时已有槽位节点不发生 DOM 移动，滚动位置不受影响。
 * - `recent`：最近激活顺序（MRU，最近激活的排在最前），用于决定超限时淘汰谁。
 *
 * `activeSessionId` 永远保留在槽位里：淘汰只从非当前激活的会话中选最久未激活的一个。
 * 首次激活直接返回新状态；重复激活当前会话返回原引用，避免宿主组件因状态未变而多余渲染。
 */

/** 默认保活会话数上限（最近激活的 K 个）。K=1 时行为与未保活前等价。 */
export const AGENT_VIEW_KEEP_ALIVE_LIMIT = 3

export interface AgentKeepAliveState {
  /** 已挂载槽位的稳定顺序（首次激活的先后顺序，仅在新增/淘汰时变化） */
  readonly mounted: readonly string[]
  /** 最近激活顺序：最近激活的排在最前 */
  readonly recent: readonly string[]
  /** 当前激活（可见）的会话 ID；null 表示暂无激活会话 */
  readonly activeSessionId: string | null
}

/** 空保活状态。 */
export function createAgentKeepAliveState(): AgentKeepAliveState {
  return { mounted: [], recent: [], activeSessionId: null }
}

/** 规范化上限：至少为 1，避免非法的 0 / 负数把当前会话也淘汰掉。 */
function normalizeLimit(limit: number): number {
  if (!Number.isFinite(limit)) return AGENT_VIEW_KEEP_ALIVE_LIMIT
  return Math.max(1, Math.floor(limit))
}

/**
 * 激活指定会话：
 * - 已在槽位中：只更新激活态与 MRU，不改变 `mounted` 顺序，也不新增实例；
 * - 不在槽位中：追加到 `mounted` 末尾，超过上限时淘汰最久未激活且非当前激活的会话。
 */
export function activateAgentKeepAliveSession(
  state: AgentKeepAliveState,
  sessionId: string,
  limit: number = AGENT_VIEW_KEEP_ALIVE_LIMIT,
): AgentKeepAliveState {
  if (!sessionId) return state
  const effectiveLimit = normalizeLimit(limit)
  const alreadyMounted = state.mounted.includes(sessionId)

  // 重复激活当前会话：保持引用稳定，调用方据此跳过状态更新。
  if (alreadyMounted && state.activeSessionId === sessionId && state.recent[0] === sessionId) {
    return state
  }

  const recent = [sessionId, ...state.recent.filter((id) => id !== sessionId)]

  if (alreadyMounted) {
    return {
      mounted: state.mounted,
      recent,
      activeSessionId: sessionId,
    }
  }

  const mounted = [...state.mounted, sessionId]
  if (mounted.length <= effectiveLimit) {
    return { mounted, recent, activeSessionId: sessionId }
  }

  // 超限：从 MRU 尾部（最久未激活）挑第一个不是当前会话的槽位淘汰。
  const victim = [...recent].reverse().find((id) => id !== sessionId) ?? null
  if (!victim) {
    // 理论上不可达（上限 >= 1 时只可能剩当前会话）；兜底保持不变量。
    return { mounted, recent, activeSessionId: sessionId }
  }

  return {
    mounted: mounted.filter((id) => id !== victim),
    recent: recent.filter((id) => id !== victim),
    activeSessionId: sessionId,
  }
}

/** 移除一个会话槽位（会话被删除/关闭时清理）；移除当前激活项会把激活态置空。 */
export function removeAgentKeepAliveSession(
  state: AgentKeepAliveState,
  sessionId: string,
): AgentKeepAliveState {
  if (!state.mounted.includes(sessionId)) return state
  const mounted = state.mounted.filter((id) => id !== sessionId)
  const recent = state.recent.filter((id) => id !== sessionId)
  const activeSessionId = state.activeSessionId === sessionId ? null : state.activeSessionId
  return { mounted, recent, activeSessionId }
}

/**
 * 按已知会话集合清理已不存在的保活槽位。
 * - 已知集合为空时视为会话列表尚未加载，不做清理，避免启动早期误清空；
 * - `keepSessionId`（当前激活会话）即使暂时不在已知集合中也保留，避免切会话瞬间误卸载。
 */
export function pruneAgentKeepAliveSessions(
  state: AgentKeepAliveState,
  knownSessionIds: ReadonlySet<string>,
  keepSessionId?: string | null,
): AgentKeepAliveState {
  if (knownSessionIds.size === 0) return state
  const mounted = state.mounted.filter((id) => knownSessionIds.has(id) || id === keepSessionId)
  if (mounted.length === state.mounted.length) return state
  const kept = new Set(mounted)
  const recent = state.recent.filter((id) => kept.has(id))
  const activeSessionId = state.activeSessionId && kept.has(state.activeSessionId)
    ? state.activeSessionId
    : null
  return { mounted, recent, activeSessionId }
}

/**
 * 宿主单帧渲染使用的派生：先按已知会话清理失效槽位，再激活当前会话。
 * 纯函数且幂等：状态已收敛时返回原引用。
 */
export function deriveAgentKeepAliveState(
  state: AgentKeepAliveState,
  activeSessionId: string | null,
  knownSessionIds: ReadonlySet<string>,
  limit: number = AGENT_VIEW_KEEP_ALIVE_LIMIT,
): AgentKeepAliveState {
  const pruned = pruneAgentKeepAliveSessions(state, knownSessionIds, activeSessionId)
  if (!activeSessionId) {
    return pruned.activeSessionId === null ? pruned : { ...pruned, activeSessionId: null }
  }
  return activateAgentKeepAliveSession(pruned, activeSessionId, limit)
}
