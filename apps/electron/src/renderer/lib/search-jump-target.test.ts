import { describe, expect, test } from 'bun:test'
import { createStore } from 'jotai'
import { pendingScrollToMessageAtom } from '@/atoms/search-atoms'
import {
  JUMP_HIGHLIGHT_CLASS,
  JUMP_HIGHLIGHT_DURATION_MS,
  clearPendingScrollToMessageIfCurrent,
  createPendingScrollToMessage,
  findMessageElement,
  shouldConsumePendingScrollToMessage,
} from './search-jump-target'

describe('搜索能力优化 P2：跳转目标 atom 与消费逻辑', () => {
  test('Given 创建跳转目标 When 构造 Then 携带 sessionId/messageId/query/ts', () => {
    const target = createPendingScrollToMessage('s1', 'm1', ' 搜索词 ', 1234)
    expect(target).toEqual({
      sessionId: 's1',
      messageId: 'm1',
      query: '搜索词',
      ts: 1234,
    })

    const withoutQuery = createPendingScrollToMessage('s1', 'm1', '   ', 1234)
    expect(withoutQuery.query).toBeUndefined()
  })

  test('Given 消息加载完成且会话匹配 When 判断消费 Then 仅目标会话消费', () => {
    const target = createPendingScrollToMessage('s1', 'm1', undefined, 1)
    expect(shouldConsumePendingScrollToMessage(null, 's1', true)).toBe(false)
    expect(shouldConsumePendingScrollToMessage(target, 's2', true)).toBe(false)
    expect(shouldConsumePendingScrollToMessage(target, 's1', false)).toBe(false)
    expect(shouldConsumePendingScrollToMessage(target, 's1', true)).toBe(true)

    const emptyId = createPendingScrollToMessage('s1', '   ', undefined, 1)
    expect(shouldConsumePendingScrollToMessage(emptyId, 's1', true)).toBe(false)
  })

  test('Given 跳转目标已更新 When 旧消费方清理 Then 不覆盖新请求', () => {
    const older = createPendingScrollToMessage('s1', 'm1', undefined, 100)
    const newer = createPendingScrollToMessage('s1', 'm2', undefined, 200)

    expect(clearPendingScrollToMessageIfCurrent(older, 200)).toBe(older)
    expect(clearPendingScrollToMessageIfCurrent(newer, 200)).toBeNull()
    expect(clearPendingScrollToMessageIfCurrent(null, 200)).toBeNull()
  })

  test('Given jotai atom When 写入与消费 pendingScrollToMessageAtom Then 目标可读且清理后为 null', () => {
    const store = createStore()
    expect(store.get(pendingScrollToMessageAtom)).toBeNull()

    const target = createPendingScrollToMessage('s1', 'm1', '搜索词', 1000)
    store.set(pendingScrollToMessageAtom, target)
    expect(store.get(pendingScrollToMessageAtom)).toEqual(target)

    const current = store.get(pendingScrollToMessageAtom)
    store.set(pendingScrollToMessageAtom, clearPendingScrollToMessageIfCurrent(current, target.ts))
    expect(store.get(pendingScrollToMessageAtom)).toBeNull()
  })

  test('Given 目标消息元素 When 查找 Then 正确匹配并按属性选择器转义', () => {
    const fakeElement = { dataset: { messageId: 'm1' } } as unknown as HTMLElement
    const root = {
      querySelector: (selector: string) => (selector === '[data-message-id="m1"]' ? fakeElement : null),
    } as unknown as ParentNode

    expect(findMessageElement(root, 'm1')).toBe(fakeElement)
    expect(findMessageElement(root, 'missing"id')).toBeNull()
    expect(findMessageElement(null, 'm1')).toBeNull()
  })

  test('Given 高亮实现 When 检查常量 Then 持续约 2s 且使用主题色脉冲类名', () => {
    expect(JUMP_HIGHLIGHT_CLASS).toBe('search-jump-highlight')
    expect(JUMP_HIGHLIGHT_DURATION_MS).toBe(2000)
  })
})
