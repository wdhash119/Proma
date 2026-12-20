import { describe, expect, test } from 'bun:test'
import { createStore } from 'jotai'
import type { SDKMessage } from '@proma/shared'
import {
  agentLiveMessagesAtomFamily,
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

  test('Given 会话存在实时消息 When 写入空数组 Then 切片清空并回退到共享的稳定空数组', () => {
    const store = createStore()
    const atomA = agentLiveMessagesAtomFamily('session-a')
    const atomB = agentLiveMessagesAtomFamily('session-b')
    store.set(atomA, [liveMessage('msg-a')])

    store.set(atomA, [])

    expect(store.get(atomA)).toEqual([])
    // 清空后回退到共享的稳定空数组引用，避免每次读取新建数组触发订阅者重渲染。
    expect(store.get(atomA)).toBe(store.get(atomB))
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
