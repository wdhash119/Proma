import { listAgentSessions } from './agent-session-manager'
import {
  getAgentWorkspaceBySlug,
  getWorkspaceMemoryReviewLastPromptAt,
  getWorkspaceMemorySummary,
  recordWorkspaceMemoryReviewInvitation,
} from './agent-workspace-manager'

const DAY_MS = 24 * 60 * 60 * 1000
/** Internal-only cadence. Users are invited, never automatically scanned. */
const WORKSPACE_MEMORY_REVIEW_INTERVAL_DAYS = 3

interface WorkspaceMemoryRefreshOpportunity {
  /** The latest memory update before which new workspace sessions accumulated. */
  memoryUpdatedAt?: number
  newestSessionAt: number
  newerSessionCount: number
}

/**
 * Lazily checks a workspace during a foreground Agent run. Archived sessions are
 * deliberately included: archival is a navigation choice, not evidence deletion.
 */
export function claimWorkspaceMemoryRefreshOpportunity(
  workspaceSlug: string | undefined,
  now = Date.now(),
): WorkspaceMemoryRefreshOpportunity | undefined {
  if (!workspaceSlug) return undefined
  const intervalMs = WORKSPACE_MEMORY_REVIEW_INTERVAL_DAYS * DAY_MS
  const lastPromptAt = getWorkspaceMemoryReviewLastPromptAt(workspaceSlug)
  // 冷却期未过时直接短路，避免每次前台对话都递归扫描 memory/ 与解析 agent-sessions.json。
  if (lastPromptAt !== undefined && now - lastPromptAt < intervalMs) return undefined

  const summary = getWorkspaceMemorySummary(workspaceSlug)
  const memoryUpdatedAt = summary.autoMemory.updatedAt
  if (memoryUpdatedAt !== undefined && now - memoryUpdatedAt < intervalMs) return undefined

  const workspaceId = getAgentWorkspaceBySlug(workspaceSlug)?.id
  const threshold = memoryUpdatedAt ?? 0
  let newerSessionCount = 0
  let newestSessionAt = 0
  for (const session of listAgentSessions()) {
    if (session.memoryDreamMode === true) continue
    const belongsToWorkspace = session.workspaceId === workspaceSlug
      || (workspaceId !== undefined && session.workspaceId === workspaceId)
    if (!belongsToWorkspace || session.updatedAt <= threshold) continue
    newerSessionCount += 1
    if (session.updatedAt > newestSessionAt) newestSessionAt = session.updatedAt
  }
  if (newerSessionCount === 0) return undefined

  recordWorkspaceMemoryReviewInvitation(workspaceSlug, now)
  return { memoryUpdatedAt, newestSessionAt, newerSessionCount }
}
