/**
 * 管家配置与管辖范围策略（纯函数）。
 *
 * 不依赖 electron、文件系统或会话服务，方便在无运行时环境下验证。
 */

import type { AgentWorkspace, StewardConfig } from '@proma/shared'

/** 规整管家配置；损坏或缺失字段回落到保守默认值。 */
export function normalizeStewardConfig(raw: Partial<StewardConfig> | null | undefined): StewardConfig {
  const now = Date.now()
  const source = raw ?? {}
  const scope = source.scope === 'selected' ? 'selected' : 'all'
  const reviewPolicy = source.reviewPolicy === 'auto_low_risk' ? 'auto_low_risk' : 'manual'
  const workspaceIds = Array.isArray(source.workspaceIds)
    ? [...new Set(source.workspaceIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0))]
    : []
  const allowedSenderIds = Array.isArray(source.remote?.allowedSenderIds)
    ? [...new Set(source.remote.allowedSenderIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0))]
    : []

  return {
    version: 1,
    enabled: source.enabled === true,
    workspaceId: typeof source.workspaceId === 'string' && source.workspaceId ? source.workspaceId : undefined,
    scope,
    workspaceIds,
    reviewPolicy,
    remote: {
      directMessageOnly: source.remote?.directMessageOnly !== false,
      allowedSenderIds,
    },
    createdAt: typeof source.createdAt === 'number' ? source.createdAt : now,
    updatedAt: typeof source.updatedAt === 'number' ? source.updatedAt : now,
  }
}

/** 管辖范围判定；管家自身永远不在管辖列表内。 */
export function isWorkspaceInScope(workspace: AgentWorkspace, config: StewardConfig): boolean {
  if (workspace.kind === 'steward') return false
  if (config.scope === 'all') return true
  return config.workspaceIds.includes(workspace.id)
}