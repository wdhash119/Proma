/**
 * 管家变更事件。
 *
 * 项目归档、会话归属与中继结果都可能来自主进程服务层（包括 headless
 * 完成回调）；IPC 层通过订阅把变更转发给渲染进程，避免服务层直接依赖
 * BrowserWindow。
 */

type Listener = () => void

const projectListeners = new Set<Listener>()

export function onStewardProjectsChanged(listener: Listener): () => void {
  projectListeners.add(listener)
  return () => {
    projectListeners.delete(listener)
  }
}

export function notifyStewardProjectsChanged(): void {
  for (const listener of projectListeners) {
    try {
      listener()
    } catch (error) {
      console.warn('[管家] 项目变更通知失败:', error)
    }
  }
}

const relayListeners = new Set<Listener>()

export function onStewardRelaysChanged(listener: Listener): () => void {
  relayListeners.add(listener)
  return () => {
    relayListeners.delete(listener)
  }
}

export function notifyStewardRelaysChanged(): void {
  for (const listener of relayListeners) {
    try {
      listener()
    } catch (error) {
      console.warn('[管家] 中继变更通知失败:', error)
    }
  }
}
