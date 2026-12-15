import { describe, expect, test } from 'bun:test'
import { createStore } from 'jotai'
import type { SDKMessage } from '@proma/shared'
import {
  agentLiveMessagesAtomFamily,
  liveMessagesMapAtom,
  removeAgentLiveMessagesAtomFamilyEntry,
} from './agent-atoms'

function liveMessage(uuid: string, text = uuid): SDKMessage {
  return {
    type: 'user',
    uuid,
    message: { content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
  } as unknown as SDKMessage
}

describe('liveMessages 分会话存储', () => {
  test('Given 两个会话各自订阅实时消息 When 只更新会话 B Then 仅 B 收到通知且 A 保持原数组', () => {
    const store = createStore()
    const atomA = agentLiveMessagesAtomFamily('session-a')
    const atomB = agentLiveMessagesAtomFamily('session-b')
    const initialA = store.get(atomA)
    let notifyA = 0
    let notifyB = 0
    store.sub(atomA, () => { notifyA += 1 })
    store.sub(atomB, () => { notifyB += 1 })

    const messageB = liveMessage('msg-b')
    store.set(atomB, (current) => [...current, messageB])

    expect(notifyA).toBe(0)
    expect(notifyB).toBe(1)
    expect(store.get(atomA)).toBe(initialA)
    expect(store.get(atomB)).toEqual([messageB])
  })

  test('Given 会话 A 已有实时消息 When 会话 B 连续增量更新 Then A 的消息数组引用不变', () => {
    const store = createStore()
    const atomA = agentLiveMessagesAtomFamily('session-a')
    const atomB = agentLiveMessagesAtomFamily('session-b')
    const messageA = liveMessage('msg-a')
    store.set(atomA, [messageA])

    store.set(atomB, [liveMessage('msg-b1')])
    store.set(atomB, (current) => [...current, liveMessage('msg-b2')])

    expect(store.get(atomA)).toEqual([messageA])
    expect(store.get(atomB)).toHaveLength(2)
  })

  test('Given 单会话消息数组写入相同引用 When 再次写入 Then 不触发订阅通知', () => {
    const store = createStore()
    const atomA = agentLiveMessagesAtomFamily('session-a')
    const messages = [liveMessage('msg-a')]
    store.set(atomA, messages)
    let notified = 0
    store.sub(atomA, () => { notified += 1 })

    store.set(atomA, messages)

    expect(notified).toBe(0)
  })

  test('Given 会话存在实时消息 When 写入空数组 Then 会话从兼容 Map 移除', () => {
    const store = createStore()
    const atomA = agentLiveMessagesAtomFamily('session-a')
    store.set(atomA, [liveMessage('msg-a')])
    expect(store.get(liveMessagesMapAtom).has('session-a')).toBe(true)

    store.set(atomA, [])

    expect(store.get(atomA)).toEqual([])
    expect(store.get(liveMessagesMapAtom).has('session-a')).toBe(false)
  })

  test('Given 兼容 Map 写入 When 更新目标会话 Then 只替换目标会话并保留其他会话', () => {
    const store = createStore()
    const atomA = agentLiveMessagesAtomFamily('session-a')
    const atomB = agentLiveMessagesAtomFamily('session-b')
    const messageA = liveMessage('msg-a')
    const messageB = liveMessage('msg-b')
    store.set(atomA, [messageA])

    let notifyA = 0
    store.sub(atomA, () => { notifyA += 1 })
    store.set(liveMessagesMapAtom, (prev) => {
      const next = new Map(prev)
      next.set('session-b', [messageB])
      return next
    })

    expect(notifyA).toBe(0)
    expect(store.get(atomA)).toEqual([messageA])
    expect(store.get(atomB)).toEqual([messageB])
    expect(store.get(liveMessagesMapAtom).get('session-a')).toEqual([messageA])
    expect(store.get(liveMessagesMapAtom).get('session-b')).toEqual([messageB])
  })

  test('Given 兼容 Map 删除会话 When 写入新 Map Then 对应会话 family 被清空', () => {
    const store = createStore()
    const atomA = agentLiveMessagesAtomFamily('session-a')
    store.set(atomA, [liveMessage('msg-a')])
    store.set(liveMessagesMapAtom, (prev) => {
      const next = new Map(prev)
      next.delete('session-a')
      return next
    })

    expect(store.get(atomA)).toEqual([])
    expect(store.get(liveMessagesMapAtom).size).toBe(0)
  })

  test('Given 会话已被清空 When 调用 family 缓存清理 Then 后续重建为空数组', () => {
    const store = createStore()
    const atomA = agentLiveMessagesAtomFamily('session-a')
    store.set(atomA, [liveMessage('msg-a')])
    store.set(atomA, [])
    removeAgentLiveMessagesAtomFamilyEntry('session-a')

    expect(store.get(agentLiveMessagesAtomFamily('session-a'))).toEqual([])
  })
})
