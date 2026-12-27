/**
 * 会话完整删除流程（供 DELETE_SESSION IPC 与外部 API 共用）。
 *
 * 先写入删除墓碑并等待运行收束，再清理权限白名单、待处理交互、队列、浏览器/终端/会话预览
 * 与文件监听等附属资源，最后删除会话索引、工作目录与关联的微信/API Token 等数据。
 */

import { dirname } from 'node:path'
import type { DeleteAgentSessionOptions } from '@proma/shared'
import { deleteAgentSession, getAgentSessionMeta, listAgentSessions, listDelegatedDescendantSessionIds } from './agent-session-manager'
import { clearAgentQueuedMessages, stopAgentAndDrain } from './agent-service'
import {
  getWorkspaceAttachedDirectories,
  getWorkspaceAttachedFiles,
  listAgentWorkspaces,
} from './agent-workspace-manager'
import { unwatchAttachedDirectory } from './workspace-watcher'
import { permissionService } from './agent-permission-service'
import { askUserService } from './agent-ask-user-service'
import { exitPlanService } from './agent-exit-plan-service'
import { promaSelfController } from './proma-self-controller'
import { computerUsePreview } from './computer-use-preview'
import { browserController } from './browser-controller'
import { closeTerminalsForSession } from './terminal-service'

/** 若目录已不再被任何工作区或会话引用，则释放对应文件监听。 */
export function releaseDirectoryWatcherIfUnreferenced(dirPath: string): void {
  const isStillReferenced = listAgentWorkspaces().some((workspace) =>
    workspace.projectRootPath === dirPath
    || getWorkspaceAttachedDirectories(workspace.slug).includes(dirPath)
    || getWorkspaceAttachedFiles(workspace.slug).some((filePath) => dirname(filePath) === dirPath),
  ) || listAgentSessions().some((session) =>
    session.attachedDirectories?.includes(dirPath)
    || session.attachedFiles?.some((filePath) => dirname(filePath) === dirPath),
  )

  if (!isStillReferenced) unwatchAttachedDirectory(dirPath)
}

export function releaseAttachedFileWatchers(filePaths: readonly string[] | undefined): void {
  for (const dirPath of new Set((filePaths ?? []).map((filePath) => dirname(filePath)))) {
    releaseDirectoryWatcherIfUnreferenced(dirPath)
  }
}

/** 清理单个会话的运行态与附属资源（不删除会话索引与消息文件）。 */
async function cleanupSessionResources(sessionId: string): Promise<void> {
  // Tombstone first so a headless run still in async preflight cannot start
  // or recreate its transcript after this handler removes session files.
  await stopAgentAndDrain(sessionId)
  // 清理权限服务中该会话的白名单
  permissionService.clearSessionWhitelist(sessionId)
  permissionService.clearSessionPending(sessionId)
  // 清理 AskUser 服务中的待处理请求
  askUserService.clearSessionPending(sessionId)
  // 清理 ExitPlanMode 服务中的待处理请求
  exitPlanService.clearSessionPending(sessionId)
  clearAgentQueuedMessages(sessionId)
  // 清理自操作的引用与在途指令，避免会话删除后仍持有主窗口 debugger 引用。
  promaSelfController.disposeSession(sessionId)
  // 预览会话持有驱动采集会话，删除会话时必须一并回收。
  computerUsePreview.finishSession(sessionId)
  await browserController.close(sessionId)
  closeTerminalsForSession(sessionId)
}

/**
 * 完整删除一个会话，并级联删除其委派子会话（协作/深研子 Agent 的 parent/root 树）。
 *
 * 调用方无需再单独调用 stopSession/deleteAgentSession；重复删除不存在的会话应视为无害。
 */
export async function deleteAgentSessionCompletely(
  id: string,
  options?: DeleteAgentSessionOptions,
): Promise<void> {
  const deleteSessionData = options?.deleteSessionData !== false
  const deleteDescendants = options?.deleteDescendants !== false
  const descendantIds = deleteDescendants ? listDelegatedDescendantSessionIds(id) : []
  const allIds = [...descendantIds, id]
  const attachedFiles = allIds.flatMap((sessionId) => getAgentSessionMeta(sessionId)?.attachedFiles ?? [])

  // 先清理并删除子会话，再删除主会话；单个子会话失败不阻塞其余会话删除。
  // 主会话的删除选项必须原样传给被级联的子会话，避免只保留父目录数据。
  for (const childId of descendantIds) {
    try {
      await cleanupSessionResources(childId)
      deleteAgentSession(childId, { deleteSessionData })
    } catch (error) {
      console.warn(`[Agent 会话] 级联删除委派子会话失败 (${childId}):`, error)
    }
  }
  await cleanupSessionResources(id)
  deleteAgentSession(id, { deleteSessionData })
  releaseAttachedFileWatchers(attachedFiles)
}
