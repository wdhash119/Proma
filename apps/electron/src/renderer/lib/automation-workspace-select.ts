/**
 * 定时任务默认工作区选择（纯函数）。
 *
 * 管家不是执行目标；当前项目即使存在，只要不在可选列表里就必须回退首个普通项目，
 * 不能把已被过滤的 steward ID 写进表单。
 */

import type { AgentWorkspace } from '@proma/shared'

export function resolveDefaultAutomationWorkspaceId(
  selectableWorkspaces: ReadonlyArray<Pick<AgentWorkspace, 'id'>>,
  currentWorkspaceId: string | null | undefined,
): string | undefined {
  if (currentWorkspaceId && selectableWorkspaces.some((workspace) => workspace.id === currentWorkspaceId)) {
    return currentWorkspaceId
  }
  return selectableWorkspaces[0]?.id
}
