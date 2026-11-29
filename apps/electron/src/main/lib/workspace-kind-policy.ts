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

/** 删除前的统一守卫；管家与默认项目都不可删除。 */
export function assertWorkspaceDeletable(workspace: AgentWorkspace): void {
  if (workspace.slug === 'default') {
    throw new Error('默认项目不能删除')
  }
  if (workspace.kind === 'steward') {
    throw new Error('管家工作区不能删除')
  }
}

/** 归档前的统一守卫；默认项目与管家不能归档。 */
export function assertWorkspaceArchivable(workspace: AgentWorkspace): void {
  if (workspace.slug === 'default') {
    throw new Error('默认项目不能归档')
  }
  if (workspace.kind === 'steward') {
    throw new Error('管家工作区不能归档')
  }
}
