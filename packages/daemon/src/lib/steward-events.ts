/**
 * 智能会话变更事件。
 *
 * 项目归档、会话归属与中继结果都可能来自主进程服务层（包括 headless
 * 完成回调）；IPC 层通过订阅把变更转发给渲染进程，避免服务层直接依赖
 * BrowserWindow。
 */

import type { StewardRelayDto, StewardWorkerMessageEvent } from '@proma/shared'

type Listener = () => void
type SettledRelayListener = (relay: StewardRelayDto) => void
type WorkerMessageListener = (event: StewardWorkerMessageEvent) => void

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
      console.warn('[智能会话] 项目变更通知失败:', error)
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
      console.warn('[智能会话] 中继变更通知失败:', error)
    }
  }
}

const relaySettledListeners = new Set<SettledRelayListener>()

export function onStewardRelaySettled(listener: SettledRelayListener): () => void {
  relaySettledListeners.add(listener)
  return () => {
    relaySettledListeners.delete(listener)
  }
}

export function notifyStewardRelaySettled(relay: StewardRelayDto): void {
  for (const listener of relaySettledListeners) {
    try {
      listener(relay)
    } catch (error) {
      console.warn('[智能会话] 中继终态通知失败:', error)
    }
  }
}

const workerMessageListeners = new Set<WorkerMessageListener>()

export function onStewardWorkerMessage(listener: WorkerMessageListener): () => void {
  workerMessageListeners.add(listener)
  return () => {
    workerMessageListeners.delete(listener)
  }
}

export function notifyStewardWorkerMessage(event: StewardWorkerMessageEvent): void {
  for (const listener of workerMessageListeners) {
    try {
      listener(event)
    } catch (error) {
      console.warn('[智能会话] Worker 消息通知失败:', error)
    }
  }
}
