/**
 * 搜索结果跳转到命中消息的纯逻辑（P2）
 *
 * pendingScrollToMessageAtom 记录跳转目标，AgentMessages 在会话消息加载完成后消费它：
 * 滚动到命中消息并施加约 2s 的主题色高亮脉冲。
 */

import type { PendingScrollToMessageTarget } from '@/atoms/search-atoms'

/** 目标消息高亮脉冲的 CSS 类名（样式定义在 globals.css） */
export const JUMP_HIGHLIGHT_CLASS = 'search-jump-highlight'
/** 目标消息高亮脉冲持续时长（毫秒） */
export const JUMP_HIGHLIGHT_DURATION_MS = 2000
/** 等待目标消息 DOM 挂载的最大重试帧数（约 0.7s ~ 1.2s） */
export const JUMP_TARGET_MAX_RETRY_FRAMES = 40

/** 构造一次消息跳转目标 */
export function createPendingScrollToMessage(
  sessionId: string,
  messageId: string,
  query?: string,
  now = Date.now(),
): PendingScrollToMessageTarget {
  return {
    sessionId,
    messageId,
    ...(query && query.trim() ? { query: query.trim() } : {}),
    ts: now,
  }
}

/**
 * 判断当前是否应消费该跳转目标：
 * 必须是目标会话、消息已加载完成且目标非空。
 */
export function shouldConsumePendingScrollToMessage(
  pending: PendingScrollToMessageTarget | null,
  sessionId: string,
  ready: boolean,
): boolean {
  if (!pending || !ready) return false
  if (!pending.sessionId || pending.sessionId !== sessionId) return false
  return pending.messageId.trim().length > 0
}

/** 仅在原子中仍是同一次跳转时清空，避免误清更新的跳转请求 */
export function clearPendingScrollToMessageIfCurrent(
  pending: PendingScrollToMessageTarget | null,
  ts: number,
): null | PendingScrollToMessageTarget {
  return pending && pending.ts === ts ? null : pending
}

/** 选择目标消息元素；匹配不到返回 null */
export function findMessageElement(root: ParentNode | null | undefined, messageId: string): HTMLElement | null {
  if (!root) return null
  const escaped = messageId.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  return root.querySelector<HTMLElement>(`[data-message-id="${escaped}"]`)
}
