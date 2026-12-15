import { describe, expect, test } from 'bun:test'
import type { SDKMessage } from '@proma/shared'
import {
  computeTaskNotificationSignature,
  createSDKMessagesMergeCache,
  createTaskNotificationSignatureCache,
  mergePersistedAndLiveSDKMessages,
} from './AgentMessages'

function userMessage(uuid: string, text: string): SDKMessage {
  return {
    type: 'user',
    uuid,
    message: { content: [{ type: 'text', text }] },
  } as unknown as SDKMessage
}

function assistantMessage(uuid: string, text: string): SDKMessage {
  return {
    type: 'assistant',
    uuid,
    message: { content: [{ type: 'text', text }] },
  } as unknown as SDKMessage
}

function taskNotification(uuid: string, toolUseId: string): SDKMessage {
  return {
    type: 'system',
    uuid,
    subtype: 'task_notification',
    tool_use_id: toolUseId,
  } as unknown as SDKMessage
}

describe('持久化 + live 消息增量合并缓存', () => {
  test('给定持久化历史与空 live When 合并 Then 输出历史顺序且相同输入复用快照', () => {
    const cache = createSDKMessagesMergeCache()
    const persisted = [userMessage('u1', '问题'), assistantMessage('a1', '回答')]
    const first = mergePersistedAndLiveSDKMessages(persisted, [], cache)

    expect(first.map((message) => (message as unknown as { uuid: string }).uuid)).toEqual(['u1', 'a1'])
    expect(mergePersistedAndLiveSDKMessages(persisted, [], cache)).toBe(first)
  })

  test('给定 live 追加新消息 When 增量合并 Then 保留历史引用且旧快照不被改动', () => {
    const cache = createSDKMessagesMergeCache()
    const persisted = [userMessage('u1', '问题')]
    const first = mergePersistedAndLiveSDKMessages(persisted, [], cache)
    const firstLength = first.length

    const live = [assistantMessage('a1', '第一段'), assistantMessage('a2', '第二段')]
    const second = mergePersistedAndLiveSDKMessages(persisted, live, cache)

    expect(second).not.toBe(first)
    expect(second).toHaveLength(3)
    expect(second[0]).toBe(first[0])
    expect(second[1]).toBe(live[0])
    expect(second[2]).toBe(live[1])
    expect(first).toHaveLength(firstLength)
  })

  test('给定 live 与历史同 UUID When 合并 Then live 在历史原位置替换，不产生重复消息', () => {
    const cache = createSDKMessagesMergeCache()
    const persistedAssistant = assistantMessage('a1', '历史快照')
    const persisted = [userMessage('u1', '问题'), persistedAssistant]
    const liveAssistant = assistantMessage('a1', '实时续跑')
    const merged = mergePersistedAndLiveSDKMessages(persisted, [liveAssistant], cache)
    const uuids = merged.map((message) => (message as unknown as { uuid: string }).uuid)

    expect(uuids).toEqual(['u1', 'a1'])
    expect(merged[1]).toBe(liveAssistant)
  })

  test('给定 live 末条 partial 被新快照替换 When 合并 Then 新快照生效且其他消息引用稳定', () => {
    const cache = createSDKMessagesMergeCache()
    const persisted = [userMessage('u1', '问题')]
    const liveFirst = [assistantMessage('a1', '第一段'), assistantMessage('a2', 'a')]
    const first = mergePersistedAndLiveSDKMessages(persisted, liveFirst, cache)

    const updatedA2 = assistantMessage('a2', 'ab')
    const liveSecond = [liveFirst[0]!, updatedA2]
    const second = mergePersistedAndLiveSDKMessages(persisted, liveSecond, cache)

    expect(second).not.toBe(first)
    expect(second[1]).toBe(liveFirst[0]!)
    expect(second[2]).toBe(updatedA2)
    expect(first[2]).toBe(liveFirst[1]!)
  })

  test('给定 live 清空 When 合并 Then 回退到仅持久化内容', () => {
    const cache = createSDKMessagesMergeCache()
    const persisted = [userMessage('u1', '问题')]
    mergePersistedAndLiveSDKMessages(persisted, [assistantMessage('a1', '临时')], cache)

    const reverted = mergePersistedAndLiveSDKMessages(persisted, [], cache)
    expect(reverted).toHaveLength(1)
    expect(reverted[0]).toBe(persisted[0])
  })

  test('给定持久化刷新 When 历史与 live 同时存在 Then 按最新历史重建且 live 仍覆盖同 UUID 项', () => {
    const cache = createSDKMessagesMergeCache()
    const oldPersisted = [userMessage('u1', '问题')]
    mergePersistedAndLiveSDKMessages(oldPersisted, [assistantMessage('a1', '实时')], cache)

    const refreshedAssistant = assistantMessage('a1', '已落盘')
    const nextPersisted = [userMessage('u1', '问题'), refreshedAssistant]
    const live = [assistantMessage('a1', '仍在实时')]
    const merged = mergePersistedAndLiveSDKMessages(nextPersisted, live, cache)

    expect(merged).toHaveLength(2)
    expect(merged[0]).toBe(nextPersisted[0])
    expect(merged[1]).toBe(live[0])
  })

  test('给定 live 内同 UUID 连续替换 When 合并 Then 保持首次出现位置并采用最后一次内容', () => {
    const cache = createSDKMessagesMergeCache()
    const persisted = [userMessage('u1', '问题')]
    const firstLive = assistantMessage('a1', '第一次')
    const secondLive = assistantMessage('a1', '第二次')
    const merged = mergePersistedAndLiveSDKMessages(persisted, [firstLive, secondLive], cache)

    expect(merged).toHaveLength(2)
    expect(merged[1]).toBe(secondLive)
  })
})

describe('task_notification 稳定签名缓存', () => {
  test('给定无通知消息 When 计算签名 Then 返回空串且重复输入复用缓存', () => {
    const cache = createTaskNotificationSignatureCache()
    const messages = [userMessage('u1', '问题'), assistantMessage('a1', '回答')]

    expect(computeTaskNotificationSignature(messages, cache)).toBe('')
  })

  test('给定追加 task_notification When 计算签名 Then 签名变化并随新增通知增长', () => {
    const cache = createTaskNotificationSignatureCache()
    const base = [userMessage('u1', '问题')]
    const first = computeTaskNotificationSignature(base, cache)
    expect(first).toBe('')

    const withOne = [...base, taskNotification('n1', 'agent-1')]
    const second = computeTaskNotificationSignature(withOne, cache)
    expect(second).not.toBe(first)
    expect(second).toContain('n1')

    const withTwo = [...withOne, taskNotification('n2', 'agent-2')]
    const third = computeTaskNotificationSignature(withTwo, cache)
    expect(third).not.toBe(second)
    expect(third).toContain('n1')
    expect(third).toContain('n2')
    expect(third.split('\u0000')).toHaveLength(2)
  })

  test('给定流式 assistant 文本变化 When 通知未变化 Then 签名保持稳定', () => {
    const cache = createTaskNotificationSignatureCache()
    const notification = taskNotification('n1', 'agent-1')
    const messages = [userMessage('u1', '问题'), notification, assistantMessage('a1', 'a')]
    const first = computeTaskNotificationSignature(messages, cache)

    const next = [messages[0]!, notification, assistantMessage('a1', 'ab')]
    const second = computeTaskNotificationSignature(next, cache)

    expect(second).toBe(first)
    expect(computeTaskNotificationSignature(next, cache)).toBe(second)
  })

  test('给定通知所在的尾部消息被替换/移除 When 再计算 Then 签名回退不再包含旧通知', () => {
    const cache = createTaskNotificationSignatureCache()
    const base = [userMessage('u1', '问题')]
    const withNotification = [...base, taskNotification('n1', 'agent-1')]
    const first = computeTaskNotificationSignature(withNotification, cache)
    expect(first).toContain('n1')

    const replaced = [...base, userMessage('u2', '后续')]
    const second = computeTaskNotificationSignature(replaced, cache)
    expect(second).toBe('')

    const restored = computeTaskNotificationSignature([...base, taskNotification('n1', 'agent-1')], cache)
    expect(restored).toBe(first)
  })
})
