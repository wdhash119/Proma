import type { AgentSessionMeta } from '@proma/shared'
import type { SessionIndicatorStatus } from '@/atoms/agent-atoms'
import {
  getAgentSessionTreeIndicatorStatus,
  getDelegatedChildSessionStatus,
} from '@/lib/agent-session-list'

export interface AgentSessionTreeItem {
  session: AgentSessionMeta
  childSessions: AgentSessionMeta[]
}

export interface CollapsedRailPopoverState {
  openPopoverId: string | null
  snapshotIds: string[] | null
}

/**
 * 处理 Rail Popover 状态。关闭事件必须携带来源 ID，过期的延迟关闭不能影响新面板。
 */
export function reduceCollapsedRailPopoverState(
  state: CollapsedRailPopoverState,
  event:
    | { type: 'open'; id: string; snapshotIds: readonly string[] }
    | { type: 'close'; id: string },
): CollapsedRailPopoverState {
  if (event.type === 'open') {
    return { openPopoverId: event.id, snapshotIds: [...event.snapshotIds] }
  }
  if (state.openPopoverId !== event.id) return state
  return { openPopoverId: null, snapshotIds: null }
}

export function isDelegatedChildSession(session: AgentSessionMeta): boolean {
  return !!session.parentSessionId && !!session.sourceDelegationId
}

export function sortDelegatedChildSessions(
  sessions: readonly AgentSessionMeta[],
  agentIndicatorMap?: ReadonlyMap<string, SessionIndicatorStatus>,
): AgentSessionMeta[] {
  const priority = (session: AgentSessionMeta): number => Number(
    agentIndicatorMap && ['blocked', 'running', 'completed'].includes(getDelegatedChildSessionStatus(session, agentIndicatorMap)),
  )
  return [...sessions].sort((a, b) => priority(b) - priority(a) || b.updatedAt - a.updatedAt)
}

export function buildAgentSessionTrees(
  sessions: readonly AgentSessionMeta[],
  agentIndicatorMap?: ReadonlyMap<string, SessionIndicatorStatus>,
): AgentSessionTreeItem[] {
  const sessionIds = new Set(sessions.map((session) => session.id))
  const childrenByParentId = new Map<string, AgentSessionMeta[]>()
  const roots: AgentSessionMeta[] = []

  for (const session of sessions) {
    if (
      isDelegatedChildSession(session)
      && session.parentSessionId
      && sessionIds.has(session.parentSessionId)
    ) {
      const children = childrenByParentId.get(session.parentSessionId) ?? []
      children.push(session)
      childrenByParentId.set(session.parentSessionId, children)
      continue
    }

    // 与展开态项目分组保持一致：父会话不在当前集合中的 moved/orphan child
    // 作为该项目的根条目保留，避免因历史或迁移中间态变得不可达。
    roots.push(session)
  }

  return roots.map((session) => ({
    session,
    childSessions: sortDelegatedChildSessions(childrenByParentId.get(session.id) ?? [], agentIndicatorMap),
  }))
}

function buildWorkspaceAgentSessionTrees(
  sessions: readonly AgentSessionMeta[],
  workspaceId: string | null,
  agentIndicatorMap?: ReadonlyMap<string, SessionIndicatorStatus>,
): AgentSessionTreeItem[] {
  const workspaceSessions = workspaceId
    ? sessions.filter((session) => session.workspaceId === workspaceId)
    : sessions
  return buildAgentSessionTrees(workspaceSessions, agentIndicatorMap)
}

/**
 * 折叠态 Rail 入口的状态：与展开态行共用会话树聚合逻辑，父会话自身空闲但子
 * 会话在运行/阻塞/刚完成时，色条与展开态保持一致；随后才回落到「已完成未查看」。
 */
export function getCollapsedAgentRailTreeStatus(
  tree: AgentSessionTreeItem,
  agentIndicatorMap: ReadonlyMap<string, SessionIndicatorStatus>,
  unviewedCompletedSessionIds: ReadonlySet<string>,
): SessionIndicatorStatus {
  const status = getAgentSessionTreeIndicatorStatus(
    tree.session,
    tree.childSessions,
    agentIndicatorMap,
  )
  if (status !== 'idle') return status
  return unviewedCompletedSessionIds.has(tree.session.id) ? 'completed' : 'idle'
}

/**
 * 折叠态 Rail 的可见会话树：排序与上游 Rail 完全一致（当前会话 > blocked >
 * running > pinned > completed > idle，再按更新时间），只是把委派子会话收纳到
 * 父条目下，并用会话树聚合状态参与排序。
 *
 * 排序只依赖传入的派生数据，不引入任何中间 state，因此点击后的置顶在同一次
 * 提交内完成，不会额外触发同步重渲染。
 */
export function getCollapsedAgentRailTrees(input: {
  sessions: readonly AgentSessionMeta[]
  workspaceId: string | null
  activeSessionId: string | null
  agentIndicatorMap: ReadonlyMap<string, SessionIndicatorStatus>
  unviewedCompletedSessionIds: ReadonlySet<string>
  limit?: number
}): AgentSessionTreeItem[] {
  const trees = buildWorkspaceAgentSessionTrees(
    input.sessions,
    input.workspaceId,
    input.agentIndicatorMap,
  )

  // 每棵树只聚合一次状态，排序比较器仅读取预计算值。
  const decoratedTrees = trees.map((tree) => ({
    tree,
    status: getCollapsedAgentRailTreeStatus(tree, input.agentIndicatorMap, input.unviewedCompletedSessionIds),
  }))
  const priority = (session: AgentSessionMeta, status: SessionIndicatorStatus): number => {
    if (session.id === input.activeSessionId) return 0
    if (status === 'blocked') return 1
    if (status === 'running') return 2
    if (session.pinned) return 3
    if (status === 'completed') return 4
    return 5
  }

  return decoratedTrees
    .sort((a, b) => {
      const priorityDelta = priority(a.tree.session, a.status) - priority(b.tree.session, b.status)
      if (priorityDelta !== 0) return priorityDelta
      return b.tree.session.updatedAt - a.tree.session.updatedAt
    })
    .slice(0, input.limit ?? 5)
    .map(({ tree }) => tree)
}
