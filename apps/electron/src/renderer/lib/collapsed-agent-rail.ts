import type { AgentSessionMeta } from '@proma/shared'
import type { SessionIndicatorStatus } from '@/atoms/agent-atoms'
import { getDelegatedChildSessionStatus } from '@/lib/agent-session-list'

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

