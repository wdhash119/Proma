/**
 * 流事件投递目标抽象（零 Electron 依赖）。
 *
 * 将 Electron `WebContents` 与 `@proma/host-platform` 的 `StreamClientHandle`
 * 统一到同一套结构化契约上，使 `AgentStreamRouteRegistry` 与 `AgentQueueCoordinator`
 * 无需直接依赖 `electron` 类型。
 */

import type { StreamClientHandle } from '@proma/host-platform'

export interface StreamClientTarget {
  isDestroyed(): boolean
  send(channel: string, payload?: unknown): void
}

/**
 * 将 `StreamClientHandle` 适配为 `StreamClientTarget`（供 Headless / WS 客户端复用路由表）。
 */
export function adaptStreamClientHandleToTarget(handle: StreamClientHandle): StreamClientTarget {
  return {
    isDestroyed(): boolean {
      return !handle.isAlive()
    },
    send(channel: string, payload?: unknown): void {
      handle.send(channel, payload)
    },
  }
}
