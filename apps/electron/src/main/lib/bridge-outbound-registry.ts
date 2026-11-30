/**
 * Bridge 出站发送注册表。
 *
 * 各 Bridge 启动时注册自己的文本发送实现；管家中继完成后按平台把结果
 * 发回来源聊天，避免 relay 服务直接依赖具体 Bridge 模块。
 *
 * 同一平台可能同时连接多个 bot。精确投递必须按 run origin 的 connectionId
 * 选择 sender；只有未携带 connectionId 的旧调用才回退到平台级 sender。
 */

import type { StewardRelayPlatform } from '@proma/shared'

export type BridgeOutboundSender = (chatId: string, text: string, meta?: unknown) => Promise<void>

export interface BridgeOutboundRegistration {
  /** 平台连接 / bot 身份；省略时注册平台级 fallback。 */
  connectionId?: string
}

interface SenderEntry {
  sender: BridgeOutboundSender
  connectionId?: string
}

const exactSenders = new Map<string, SenderEntry>()
/** 仅由不带 connectionId 的显式注册提供；精确注册不会覆盖它。 */
const fallbackSenders = new Map<StewardRelayPlatform, SenderEntry>()

function exactKey(platform: StewardRelayPlatform, connectionId: string): string {
  return `${platform}:${connectionId}`
}

function exactEntriesOf(platform: StewardRelayPlatform): SenderEntry[] {
  const prefix = `${platform}:`
  const entries: SenderEntry[] = []
  for (const [key, entry] of exactSenders) {
    if (key.startsWith(prefix)) entries.push(entry)
  }
  return entries
}

export function registerBridgeOutbound(
  platform: StewardRelayPlatform,
  sender: BridgeOutboundSender,
  registration: BridgeOutboundRegistration = {},
): void {
  const connectionId = registration.connectionId?.trim() || undefined
  if (connectionId) {
    exactSenders.set(exactKey(platform, connectionId), { sender, connectionId })
    return
  }
  // 显式平台级 fallback 只来自无 connectionId 的注册；精确注册绝不覆盖。
  fallbackSenders.set(platform, { sender })
}

/** 停止或移除 bot 时只注销精确 sender；不会任意重建 fallback。 */
export function unregisterBridgeOutbound(platform: StewardRelayPlatform, connectionId: string): void {
  const normalized = connectionId.trim()
  if (!normalized) return
  exactSenders.delete(exactKey(platform, normalized))
}

/**
 * 返回是否找到了对应的 Bridge；发送失败由调用方决定是否记录。
 *
 * - 携带 connectionId：只认精确 sender；
 * - 未携带 connectionId：优先显式平台级 fallback；没有 fallback 时，
 *   仅当该平台恰好只有一个精确 sender 才兼容旧记录，多 bot 必须 fail-closed。
 */
export async function sendBridgeText(
  platform: StewardRelayPlatform,
  chatId: string,
  text: string,
  meta?: { connectionId?: string; contextToken?: string; sessionWebhook?: string; threadTs?: string } & Record<string, unknown>,
): Promise<boolean> {
  const connectionId = typeof meta?.connectionId === 'string' ? meta.connectionId.trim() : ''
  let entry: SenderEntry | undefined
  if (connectionId) {
    entry = exactSenders.get(exactKey(platform, connectionId))
  } else {
    entry = fallbackSenders.get(platform)
    if (!entry) {
      const exact = exactEntriesOf(platform)
      if (exact.length === 1) entry = exact[0]
    }
  }
  if (!entry) return false
  await entry.sender(chatId, text, meta)
  return true
}

/** 仅供测试：清空注册表，避免跨文件泄漏。 */
export function resetBridgeOutboundForTests(): void {
  exactSenders.clear()
  fallbackSenders.clear()
}
