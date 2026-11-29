/**
 * Bridge 出站发送注册表。
 *
 * 各 Bridge 启动时注册自己的文本发送实现；管家中继完成后按平台把结果
 * 发回来源聊天，避免 relay 服务直接依赖具体 Bridge 模块。
 */

import type { StewardRelayPlatform } from '@proma/shared'

export type BridgeOutboundSender = (chatId: string, text: string, meta?: unknown) => Promise<void>

const senders = new Map<StewardRelayPlatform, BridgeOutboundSender>()

export function registerBridgeOutbound(platform: StewardRelayPlatform, sender: BridgeOutboundSender): void {
  senders.set(platform, sender)
}

/** 返回是否找到了对应的 Bridge；发送失败由调用方决定是否记录。 */
export async function sendBridgeText(
  platform: StewardRelayPlatform,
  chatId: string,
  text: string,
  meta?: unknown,
): Promise<boolean> {
  const sender = senders.get(platform)
  if (!sender) return false
  await sender(chatId, text, meta)
  return true
}
