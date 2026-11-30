/**
 * Bridge run-scoped 来源快照。
 *
 * 旧实现用 session 级可变 map：同一会话被不同聊天复用后，桌面运行或下一次 IM 运行
 * 会读到历史来源，把管家中继结果发错聊天。现在来源只绑定在「一次 runAgentHeadless」
 * 的异步作用域内；桌面运行没有 IM 来源，工具也读不到历史 IM origin。
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import type { StewardRelayPlatform } from '@proma/shared'

/** 一次 Agent run 的不可变来源快照。 */
export interface BridgeRunOrigin {
  platform: StewardRelayPlatform
  chatId: string
  /** 微信 iLink 等平台的回复上下文。 */
  contextToken?: string
  /** 平台连接 / bot 身份；多 bot 时用于精确选择出站 sender。 */
  connectionId?: string
  /** 钉钉回复 webhook；只进主进程持久化与投递。 */
  sessionWebhook?: string
  /** Slack 线程时间戳；回传时回到原线程。 */
  threadTs?: string
}

const runOriginStorage = new AsyncLocalStorage<BridgeRunOrigin | undefined>()

/**
 * 在指定来源的异步作用域内执行。
 *
 * 即使 origin 为 undefined 也必须显式 run：嵌套在已有 IM run 的异步上下文里时，
 * 直接调用 fn() 会继续继承外层来源，桌面/内部 run 就会错误回传到旧聊天。
 */
export function runWithBridgeOrigin<T>(origin: BridgeRunOrigin | undefined, fn: () => T): T {
  return runOriginStorage.run(origin, fn)
}

/** 读取当前 run 的来源快照；桌面用户运行返回 undefined。 */
export function getCurrentBridgeRunOrigin(): BridgeRunOrigin | undefined {
  return runOriginStorage.getStore()
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/**
 * 把平台入站上下文归一化为来源快照。
 *
 * 不能只取 contextToken：钉钉的 sessionWebhook、多 bot 的 connectionId 都决定结果
 * 能否发回正确聊天 / 正确机器人。
 */
export function normalizeBridgeRunOrigin(input: {
  platform: StewardRelayPlatform
  chatId: string
  connectionId?: string
  threadTs?: string
  contextData?: unknown
}): BridgeRunOrigin {
  const context = input.contextData && typeof input.contextData === 'object'
    ? input.contextData as Record<string, unknown>
    : {}
  return {
    platform: input.platform,
    chatId: input.chatId,
    contextToken: readString(context.contextToken),
    connectionId: readString(input.connectionId) ?? readString(context.connectionId),
    sessionWebhook: readString(context.sessionWebhook),
    threadTs: readString(input.threadTs) ?? readString(context.threadTs),
  }
}
