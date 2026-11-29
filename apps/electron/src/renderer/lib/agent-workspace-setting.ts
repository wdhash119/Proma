/**
 * settings.agentWorkspaceId 只记录「普通项目」这一种默认工作区。
 *
 * 管家（kind === 'steward'）是跨项目编排角色：打开管家会话时仍要切换
 * currentAgentWorkspaceId，让界面上下文（默认 cwd、记忆入口等）正确，
 * 但不能把它写成默认工作区；否则之后新建会话、Bot 默认设置与无会话启动
 * 都会落在管家项目上。
 *
 * 所有通用会话 / Tab 路径（useOpenSession、useSyncActiveTabSideEffects、
 * TabBar、TabSwitcher、GlobalShortcuts、useFocusAgentSessionInput）共用这里
 * 的判断，避免各入口分别漂移。
 */

import type { AgentWorkspace } from '@proma/shared'

type SettingsUpdater = (patch: { agentWorkspaceId: string }) => Promise<unknown>

/**
 * 判断会话所属工作区是否允许写入 settings.agentWorkspaceId。
 *
 * - 普通项目：保持原行为，允许写入；
 * - 管家工作区：禁止写入；
 * - 工作区列表尚未加载（找不到该 ID）：暂不写入；列表就绪后的 Tab 同步会补上，
 *   避免把尚未识别出的管家工作区误写成默认项目。
 */
export function shouldPersistAgentWorkspaceId(
  workspaceId: string | null | undefined,
  workspaces: readonly AgentWorkspace[],
): workspaceId is string {
  if (!workspaceId) return false
  const workspace = workspaces.find((item) => item.id === workspaceId)
  if (!workspace) return false
  return workspace.kind !== 'steward'
}

/** 按统一判断把工作区写入默认设置；被拒绝时不产生任何副作用。 */
export function persistAgentWorkspaceSetting(
  workspaceId: string | null | undefined,
  workspaces: readonly AgentWorkspace[],
  updateSettings: SettingsUpdater,
): void {
  if (!shouldPersistAgentWorkspaceId(workspaceId, workspaces)) return
  updateSettings({ agentWorkspaceId: workspaceId }).catch((error) => {
    console.error('[Agent] 同步上次工作区失败:', error)
  })
}
