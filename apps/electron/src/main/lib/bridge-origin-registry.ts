/**
 * Bridge 会话来源注册表。
 *
 * 记录「哪个 Agent 会话由哪个 IM 聊天发起」，用于管家把转发结果送回原聊天。
 * 只保留最近一次入站上下文；同一会话来自不同聊天时以后者为准。
 */

import type { StewardRelayPlatform } from '@proma/shared'

export interface BridgeSessionOrigin {
  platform: StewardRelayPlatform
  chatId: string
  /** 微信 iLink 的回复上下文；其他平台可省略。 */
  contextToken?: string
  updatedAt: number
}

const origins = new Map<string, BridgeSessionOrigin>()

export function setBridgeSessionOrigin(sessionId: string, origin: Omit<BridgeSessionOrigin, 'updatedAt'>): void {
  origins.set(sessionId, { ...origin, updatedAt: Date.now() })
}

export function getBridgeSessionOrigin(sessionId: string): BridgeSessionOrigin | undefined {
  return origins.get(sessionId)
}

export function clearBridgeSessionOrigin(sessionId: string): void {
  origins.delete(sessionId)
}
