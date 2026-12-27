/**
 * 工作区类型策略（纯函数）。
 *
 * 不依赖 electron 或任何文件系统副作用，供索引迁移、删除守卫与单元测试共用。
 */

import type { AgentWorkspace } from '@proma/shared'

interface WorkspaceIndexLike {
  workspaces: AgentWorkspace[]
}

/** 补齐缺失的工作区类型；旧索引一律视为普通项目。 */
export function migrateWorkspaceKinds(index: WorkspaceIndexLike): void {
  for (const workspace of index.workspaces) {
    if (workspace.kind === undefined) workspace.kind = 'project'
  }
}

export const STEWARD_WORKSPACE_NAME = '智能会话'
const LEGACY_STEWARD_WORKSPACE_NAME = '管家'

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

/** v3 → v4 迁移：将历史「管家」改名为「智能会话」，并确保固定排在最前。 */
export function migrateStewardWorkspaceNameAndOrder(index: WorkspaceIndexLike): void {
  for (const workspace of index.workspaces) {
    if (workspace.kind === 'steward' && (!workspace.name.trim() || workspace.name === LEGACY_STEWARD_WORKSPACE_NAME)) {
      workspace.name = STEWARD_WORKSPACE_NAME
    }
  }
  index.workspaces = pinStewardWorkspacesFirst(index.workspaces)
}

/** 删除前的统一守卫；智能会话与默认项目都不可删除。 */
export function assertWorkspaceDeletable(workspace: AgentWorkspace): void {
  if (workspace.slug === 'default') {
    throw new Error('默认项目不能删除')
  }
  if (workspace.kind === 'steward') {
    throw new Error('智能会话工作区不能删除')
  }
}

/** 归档前的统一守卫；默认项目与智能会话不能归档。 */
export function assertWorkspaceArchivable(workspace: AgentWorkspace): void {
  if (workspace.slug === 'default') {
    throw new Error('默认项目不能归档')
  }
  if (workspace.kind === 'steward') {
    throw new Error('智能会话工作区不能归档')
  }
}
