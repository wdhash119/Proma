/**
 * 侧栏「智能会话」置顶排序与来源会话解析（纯函数）。
 *
 * 保证「智能会话」工作区及其下属会话始终固定在侧栏顶端，不会被新建项目、
 * 合成「定时任务」组或项目拖拽排序推下去。
 */

import type { AgentSessionMeta, AgentWorkspace } from '@proma/shared'

export interface SidebarWorkspaceGroupLike<TWorkspace extends Pick<AgentWorkspace, 'id' | 'kind'> = AgentWorkspace> {
  workspace: TWorkspace
  sessions: AgentSessionMeta[]
}

/** 将智能会话工作区固定排在最前，其余工作区保持原有相对顺序。 */
export function pinStewardWorkspacesFirst<T extends Pick<AgentWorkspace, 'kind'>>(
  workspaces: readonly T[],
): T[] {
  const steward: T[] = []
  const others: T[] = []
  for (const workspace of workspaces) {
    if (workspace.kind === 'steward') steward.push(workspace)
    else others.push(workspace)
  }
  return [...steward, ...others]
}

/**
 * 插入新建或启用的工作区，同时保证智能会话始终固定在最前：
 * - 新建智能会话放在列表最前；
 * - 新建普通项目放在普通项目最前、智能会话之后。
 */
export function prependWorkspacePreservingStewardTop<T extends Pick<AgentWorkspace, 'id' | 'kind'>>(
  existing: readonly T[],
  created: T,
): T[] {
  const deduped = existing.filter((item) => item.id !== created.id)
  return pinStewardWorkspacesFirst([created, ...deduped])
}

/** 拆分智能会话分组与普通项目分组，供侧栏独立渲染固定顶端区与项目区。 */
export function partitionSidebarProjectGroups<TGroup extends SidebarWorkspaceGroupLike>(
  groups: readonly TGroup[],
): {
  stewardGroup: TGroup | null
  projectGroups: TGroup[]
} {
  let stewardGroup: TGroup | null = null
  const projectGroups: TGroup[] = []
  for (const group of groups) {
    if (!stewardGroup && group.workspace.kind === 'steward') {
      stewardGroup = group
    } else {
      projectGroups.push(group)
    }
  }
  return { stewardGroup, projectGroups }
}

/**
 * 解析当前可用的智能会话来源 ID（供转发记录弹窗等 IPC 校验使用）。
 *
 * 不依赖排除了置顶会话的项目分组，避免用户把智能会话置顶后无法查看转发记录。
 */
export function resolveStewardOriginSessionId(
  stewardWorkspaceId: string | undefined,
  sessions: readonly AgentSessionMeta[],
  activeSessionId: string | null,
  draftSessionIds: ReadonlySet<string> = new Set(),
): string | null {
  if (!stewardWorkspaceId) return null
  const candidates = sessions
    .filter((session) => (
      session.workspaceId === stewardWorkspaceId
      && !session.archived
      && !session.isDraft
      && !draftSessionIds.has(session.id)
    ))
    .sort((a, b) => b.updatedAt - a.updatedAt)
  if (candidates.length === 0) return null
  const active = activeSessionId
    ? candidates.find((session) => session.id === activeSessionId)
    : undefined
  return (active ?? candidates[0])?.id ?? null
}
