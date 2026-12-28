import { describe, expect, test } from 'bun:test'
import type { SDKMessage } from '@proma/shared'
import { getGroupId } from '@/components/agent/SDKMessageRenderer'
import type { MessageGroup } from '@/components/agent/SDKMessageRenderer'
import { createMessageGroupRenderCache, groupMessagesForRendering } from '@/components/agent/message-group-rendering'
import { assistantMessage, userMessage } from '@/components/agent/test-support/messages'
import { getAgentMessagesSessionCache, resolveSessionStructureDerived } from '@/components/agent/AgentMessages'
import {
  INITIAL_RENDER_GROUP_WINDOW,
  RENDER_GROUP_WINDOW_EXPAND_STEP,
  createMessageGroupWindowState,
  findMessageGroupIndexByMessageId,
  formatShowEarlierMessagesLabel,
  reconcileMessageGroupWindowSession,
  resolveDefaultWindowStart,
  resolveExpandedWindowStart,
  resolveMessageGroupWindow,
  resolveWindowStartForGroupIndex,
} from './agent-message-window'

/** 构造 n 组交替的 user / assistant 可见组（每组都是稳定的独立对象） */
function buildGroups(pairs: number): MessageGroup[] {
  const messages: SDKMessage[] = []
  for (let index = 0; index < pairs; index++) {
    messages.push(userMessage(`u-${index}`, `问题 ${index}`))
    messages.push(assistantMessage(`a-${index}`, `回答 ${index}`))
  }
  const { groups } = groupMessagesForRendering(messages, undefined, false, createMessageGroupRenderCache())
  return groups
}

describe('长会话窗口化渲染：默认窗口与展开', () => {
  test('Given 可见组数不超过 N When 解析窗口 Then 不裁剪任何历史', () => {
    for (const total of [0, 1, 5, INITIAL_RENDER_GROUP_WINDOW]) {
      const window = resolveMessageGroupWindow(total, null)
      expect(window.start).toBe(0)
      expect(window.hiddenCount).toBe(0)
      expect(window.total).toBe(total)
    }
  })

  test('Given 长会话且窗口未固定 When 解析窗口 Then 只保留末尾 N 个可见组', () => {
    const total = 40
    const window = resolveMessageGroupWindow(total, null)
    expect(window.start).toBe(total - INITIAL_RENDER_GROUP_WINDOW)
    expect(window.hiddenCount).toBe(24)
    // 渲染切片恰好是最近的 N 组
    const groups = buildGroups(20)
    expect(groups).toHaveLength(total)
    const rendered = groups.slice(window.start)
    expect(rendered).toHaveLength(INITIAL_RENDER_GROUP_WINDOW)
    expect(rendered[rendered.length - 1]).toBe(groups[total - 1])
  })

  test('Given 尾部追加新组且窗口已固定 When 解析窗口 Then 上沿不动、尾部继续渲染', () => {
    const pinned = resolveDefaultWindowStart(40)
    expect(pinned).toBe(24)
    const afterAppend = resolveMessageGroupWindow(44, pinned)
    expect(afterAppend.start).toBe(24)
    expect(afterAppend.hiddenCount).toBe(24)
    expect(afterAppend.total).toBe(44)
  })

  test('Given 点击展开或滚动触顶 When 向前扩展 Then 每次减少 M 个被裁剪组并在 0 处收敛', () => {
    const first = resolveExpandedWindowStart(40, null)
    expect(first).toBe(24 - RENDER_GROUP_WINDOW_EXPAND_STEP)
    const second = resolveExpandedWindowStart(40, first)
    expect(second).toBe(0)
    // 已经到顶时再次触发展开保持 0，不会产生负数
    expect(resolveExpandedWindowStart(40, second)).toBe(0)
    expect(resolveExpandedWindowStart(40, 5)).toBe(0)
    expect(resolveExpandedWindowStart(0, null)).toBe(0)
  })

  test('Given 被裁剪的更早组数量 When 生成按钮文案 Then 展示本次实际会展开的条数', () => {
    expect(formatShowEarlierMessagesLabel(24)).toBe(`显示更早的 ${RENDER_GROUP_WINDOW_EXPAND_STEP} 条消息`)
    expect(formatShowEarlierMessagesLabel(5)).toBe('显示更早的 5 条消息')
    expect(formatShowEarlierMessagesLabel(0)).toBe('显示更早的 1 条消息')
  })
})

describe('窗口化渲染：跳转目标反查与自动展开', () => {
  test('Given 目标位于被裁剪的旧区 When 解析窗口上沿 Then 展开到你包含它', () => {
    const total = 40
    const groups = buildGroups(20)
    const targetId = getGroupId(groups[3]!)
    const targetIndex = findMessageGroupIndexByMessageId(groups, targetId)
    expect(targetIndex).toBe(3)

    const nextStart = resolveWindowStartForGroupIndex(total, null, targetIndex)
    expect(nextStart).toBe(3)
    const window = resolveMessageGroupWindow(total, nextStart)
    expect(window.start).toBe(3)
    expect(groups.slice(window.start).some((group) => getGroupId(group) === targetId)).toBe(true)
  })

  test('Given 目标本来已在窗口内 When 解析窗口上沿 Then 保持原状态不变（含 null）', () => {
    expect(resolveWindowStartForGroupIndex(40, null, 30)).toBeNull()
    expect(resolveWindowStartForGroupIndex(40, 8, 20)).toBe(8)
    expect(resolveWindowStartForGroupIndex(40, 0, 0)).toBe(0)
  })

  test('Given 目标下标非法 When 解析窗口上沿 Then 不改状态', () => {
    expect(resolveWindowStartForGroupIndex(40, 8, -1)).toBe(8)
    expect(resolveWindowStartForGroupIndex(40, 8, 40)).toBe(8)
    expect(resolveWindowStartForGroupIndex(40, null, 99)).toBeNull()
  })

  test('Given 未知消息 id When 反查 group 下标 Then 返回 -1', () => {
    const groups = buildGroups(2)
    expect(findMessageGroupIndexByMessageId(groups, 'not-exist')).toBe(-1)
    expect(findMessageGroupIndexByMessageId(groups, '')).toBe(-1)
    expect(findMessageGroupIndexByMessageId([], 'u-0')).toBe(-1)
  })
})

describe('窗口化渲染：live 组与状态重置', () => {
  test('Given 存在 live 组 When 计算窗口 Then 从未裁剪任何 live 组', () => {
    const window = resolveMessageGroupWindow(40, 30, 10)
    expect(window.start).toBe(10)
    expect(window.hiddenCount).toBe(10)
    // 窗口未固定时同样不能裁掉 live 区
    expect(resolveMessageGroupWindow(40, null, 5).start).toBe(5)
  })

  test('Given 目标位于 live 守卫范围内 When 解析窗口上沿 Then 视为已可见不改状态', () => {
    // 目标下标 12 低于原始上沿 30，但 live 组从 10 开始且始终渲染
    expect(resolveWindowStartForGroupIndex(40, 30, 12, 10)).toBe(30)
  })

  test('Given 窗口裁掉早期组 When 派生 turn 编号 Then 仍覆盖全部组且编号不随窗口变化', () => {
    const groups = buildGroups(10)
    const derived = resolveSessionStructureDerived(
      getAgentMessagesSessionCache('window-test-session'),
      groups,
      undefined,
      false,
    )
    // 窗口化只影响渲染范围，turn 编号、迷你地图与搜索记录仍基于完整可见组派生
    expect(derived.groupHistoryTurns.size).toBe(groups.length)
    expect(derived.minimapItems).toHaveLength(groups.length)

    const window = resolveMessageGroupWindow(groups.length, null)
    expect(window.start).toBe(groups.length - INITIAL_RENDER_GROUP_WINDOW)
    const hiddenId = getGroupId(groups[0]!)
    expect(hiddenId).toBe('u-0')
    expect(derived.groupHistoryTurns.get(hiddenId)).toBe(1)
    const allTurns = groups.map((group) => derived.groupHistoryTurns.get(getGroupId(group)))
    expect(allTurns).toEqual([
      1, 1, 2, 2, 3, 3, 4, 4, 5, 5,
      6, 6, 7, 7, 8, 8, 9, 9, 10, 10,
    ])
    // 展开窗口不改变任何编号
    const expanded = resolveWindowStartForGroupIndex(groups.length, null, 0)
    expect(expanded).toBe(0)
    const expandedDerived = resolveSessionStructureDerived(
      getAgentMessagesSessionCache('window-test-session'),
      groups,
      undefined,
      false,
    )
    expect(expandedDerived.groupHistoryTurns.get(hiddenId)).toBe(1)
    expect(expandedDerived.groupHistoryTurns.size).toBe(groups.length)
  })

  test('Given 切换会话 When 复用窗口状态 Then 重置为未固定的默认窗口', () => {
    const expanded = { sessionId: 'session-a', windowStart: 0 }
    expect(reconcileMessageGroupWindowSession(expanded, 'session-a')).toBe(expanded)
    const switched = reconcileMessageGroupWindowSession(expanded, 'session-b')
    expect(switched).toEqual(createMessageGroupWindowState('session-b'))
    expect(switched.windowStart).toBeNull()
    expect(resolveMessageGroupWindow(40, switched.windowStart).start).toBe(24)
  })
})
