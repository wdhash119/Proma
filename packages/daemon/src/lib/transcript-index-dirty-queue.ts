/**
 * Transcript 索引写时增量队列。
 *
 * 独立成轻量模块，避免 `agent-session-manager` 与 `transcript-index-service` 之间形成循环静态依赖：
 * - 会话消息追加、标题修改、归档、删除时调用 `markTranscriptSessionDirty(sessionId)` 标记脏会话；
 * - 500ms 防抖后批量通知已注册的同步处理器，由 `transcript-index-service` 只同步变更的会话；
 * - 定时器调用 unref，避免测试进程因待处理队列而挂起。
 */

const DIRTY_SYNC_DEBOUNCE_MS = 500

type DirtySessionsHandler = (sessionIds: string[]) => void

const pendingDirtySessions = new Set<string>()
let pendingTimer: ReturnType<typeof setTimeout> | null = null
let dirtyHandler: DirtySessionsHandler | null = null

function scheduleDirtyFlush(): void {
  if (pendingTimer) clearTimeout(pendingTimer)
  const timer = setTimeout(() => {
    pendingTimer = null
    flushDirtySessions()
  }, DIRTY_SYNC_DEBOUNCE_MS)
  timer.unref?.()
  pendingTimer = timer
}

function flushDirtySessions(): void {
  if (!dirtyHandler) return
  if (pendingDirtySessions.size === 0) return
  const sessionIds = [...pendingDirtySessions]
  pendingDirtySessions.clear()
  try {
    dirtyHandler(sessionIds)
  } catch (error) {
    console.warn('[TranscriptIndex] 脏会话增量同步异常:', error)
  }
}

/**
 * 标记指定会话的派生索引已过期，等待 500ms 防抖批量同步。
 */
export function markTranscriptSessionDirty(sessionId: string): void {
  const id = sessionId.trim()
  if (!id) return
  pendingDirtySessions.add(id)
  // 处理器尚未注册（仅加载了会话管理模块）时保留脏标记，注册后再冲刷
  if (!dirtyHandler) return
  scheduleDirtyFlush()
}

/**
 * 注册脏会话同步处理器；若已有待处理标记会立即安排冲刷。
 */
export function registerTranscriptDirtyHandler(handler: DirtySessionsHandler): void {
  dirtyHandler = handler
  if (pendingDirtySessions.size > 0) scheduleDirtyFlush()
}

export function getPendingTranscriptDirtySessionIds(): string[] {
  return [...pendingDirtySessions]
}

/**
 * 立即同步冲刷脏会话队列（测试或进程优雅退出时使用），返回本次处理的会话数。
 */
export function flushTranscriptDirtySessionsNow(): number {
  if (pendingTimer) {
    clearTimeout(pendingTimer)
    pendingTimer = null
  }
  if (!dirtyHandler || pendingDirtySessions.size === 0) return 0
  const sessionIds = [...pendingDirtySessions]
  pendingDirtySessions.clear()
  try {
    dirtyHandler(sessionIds)
  } catch (error) {
    console.warn('[TranscriptIndex] 脏会话增量同步异常:', error)
  }
  return sessionIds.length
}

/** 仅清理待处理队列与定时器（保留已注册处理器），供测试隔离使用。 */
export function resetTranscriptDirtyQueueForTesting(): void {
  if (pendingTimer) {
    clearTimeout(pendingTimer)
    pendingTimer = null
  }
  pendingDirtySessions.clear()
}
