/**
 * 长会话消息列表的窗口化渲染纯逻辑
 *
 * 默认只挂载最近 N 个可见组，更早的历史按需展开（顶部按钮 / 滚动到顶部 / 跳转目标）。
 * 窗口用「首个渲染组的绝对下标」表达：一旦确定就锚定在该位置，后续追加到尾部的新消息
 * 不会把窗口上沿往前推，避免已渲染在顶部的历史被裁掉造成视口跳动；前置补载的历史
 * 仍由 AgentTranscriptHistory 既有的 scrollHeight 差值锚定吸收。
 *
 * 窗口只决定「渲染哪些组」，不影响 turn 编号（groupHistoryTurns）、迷你地图条目与
 * 本地搜索记录——它们始终基于完整可见组派生。
 */

import { getGroupId } from '@/components/agent/SDKMessageRenderer'
import type { MessageGroup } from '@/components/agent/SDKMessageRenderer'

/** 默认渲染窗口：长会话首次只挂载最近 N 个可见组 */
export const INITIAL_RENDER_GROUP_WINDOW = 16
/** 每次向前展开的组数 */
export const RENDER_GROUP_WINDOW_EXPAND_STEP = 16
/** 顶部哨兵提前触发自动加载的视口上方余量（px） */
export const EARLIER_HISTORY_PRELOAD_MARGIN = 240

export interface MessageGroupWindowState {
  readonly sessionId: string
  /** 首个渲染组的组下标；null 表示窗口尚未固定，按尾部默认 N 个组计算 */
  readonly windowStart: number | null
}

export interface MessageGroupWindow {
  /** 首个渲染组的组下标 */
  readonly start: number
  /** 被裁剪的更早组数量（等于 start） */
  readonly hiddenCount: number
  readonly total: number
}

/** 新建会话的窗口状态：尚未固定，按尾部默认窗口渲染 */
export function createMessageGroupWindowState(sessionId: string): MessageGroupWindowState {
  return { sessionId, windowStart: null }
}

/** 会话切换时重置窗口；同一会话返回原状态引用，避免无意义的重新渲染 */
export function reconcileMessageGroupWindowSession(
  state: MessageGroupWindowState,
  sessionId: string,
): MessageGroupWindowState {
  return state.sessionId === sessionId ? state : createMessageGroupWindowState(sessionId)
}

/** 默认窗口的起始下标：尾部最近 N 个组 */
export function resolveDefaultWindowStart(total: number): number {
  return Math.max(0, total - INITIAL_RENDER_GROUP_WINDOW)
}

/**
 * 计算实际渲染范围。live 组必须始终渲染，因此起始下标不会越过第一个 live 组。
 * 可见组总数不超过 N 时 start 恒为 0，行为与未窗口化完全一致。
 */
export function resolveMessageGroupWindow(
  total: number,
  windowStart: number | null,
  firstLiveGroupIndex = -1,
): MessageGroupWindow {
  if (total <= 0) return { start: 0, hiddenCount: 0, total: 0 }
  const rawStart = windowStart == null ? resolveDefaultWindowStart(total) : windowStart
  let start = Math.max(0, Math.min(Math.trunc(rawStart), total))
  if (firstLiveGroupIndex >= 0) start = Math.min(start, Math.max(0, firstLiveGroupIndex))
  return { start, hiddenCount: start, total }
}

/** 点击「显示更早的消息」或滚动到顶部：窗口向前扩展 M 个组 */
export function resolveExpandedWindowStart(
  total: number,
  windowStart: number | null,
  step = RENDER_GROUP_WINDOW_EXPAND_STEP,
): number {
  const current = resolveMessageGroupWindow(total, windowStart).start
  if (current <= 0 || step <= 0) return current
  return Math.max(0, current - step)
}

/**
 * 跳转目标不在已渲染窗口内时，把窗口上沿扩展到刚好包含目标组。
 * 目标本来就可见（含 live 兜底）或下标非法时返回原值（可能是 null，表示不改状态）。
 */
export function resolveWindowStartForGroupIndex(
  total: number,
  windowStart: number | null,
  targetIndex: number,
  firstLiveGroupIndex = -1,
): number | null {
  if (targetIndex < 0 || targetIndex >= total) return windowStart
  const current = resolveMessageGroupWindow(total, windowStart, firstLiveGroupIndex)
  if (targetIndex >= current.start) return windowStart
  return targetIndex
}

/** 顶部展开按钮文案：本次将展开的更早消息条数不超过 M */
export function formatShowEarlierMessagesLabel(
  hiddenCount: number,
  step = RENDER_GROUP_WINDOW_EXPAND_STEP,
): string {
  const count = Math.max(1, Math.min(step, Math.max(0, hiddenCount)))
  return `显示更早的 ${count} 条消息`
}

/** 从 messageId 反查 group 下标；找不到返回 -1 */
export function findMessageGroupIndexByMessageId(
  groups: readonly MessageGroup[],
  messageId: string,
): number {
  if (!messageId) return -1
  for (let index = 0; index < groups.length; index++) {
    if (getGroupId(groups[index]!) === messageId) return index
  }
  return -1
}
