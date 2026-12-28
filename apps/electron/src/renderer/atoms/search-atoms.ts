/**
 * 搜索 Dialog 状态 Atoms
 *
 * 管理全局搜索 Dialog 的开关、查询词和搜索结果。
 */

import { atom } from 'jotai'

/** 搜索 Dialog 是否打开 */
export const searchDialogOpenAtom = atom(false)

/**
 * 待消费的消息跳转目标（全局搜索结果点击正文命中时设置）。
 * AgentMessages 在目标会话消息加载完成后消费并清空。
 */
export interface PendingScrollToMessageTarget {
  sessionId: string
  messageId: string
  query?: string
  /** 请求时间戳，用于避免并发跳转互相覆盖 */
  ts: number
}

export const pendingScrollToMessageAtom = atom<PendingScrollToMessageTarget | null>(null)
