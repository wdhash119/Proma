import { beforeEach, describe, expect, test } from 'bun:test'
import type { SDKMessage } from '@proma/shared'
import {
  AGENT_MESSAGES_SESSION_CACHE_LIMIT,
  clearAgentMessagesSessionCaches,
  computeTaskNotificationSignature,
  getAgentMessagesSessionCache,
  getAgentMessagesSessionCacheSize,
  mergePersistedAndLiveSDKMessages,
  peekAgentMessagesSessionCache,
  removeAgentMessagesSessionCache,
  resolveSessionMessageGroups,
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

function userToolResult(id: string, content: string): SDKMessage {
  return {
    type: 'user',
    uuid: `user-tool-${id}`,
    message: {
      content: [
        {
          type: 'tool_result',
          tool_use_id: id,
          content,
          is_error: false,
        },
      ],
    },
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

function uuidsOf(messages: SDKMessage[]): string[] {
  return messages.map((message) => (message as unknown as { uuid: string }).uuid)
}

beforeEach(() => {
  clearAgentMessagesSessionCaches()
})

describe('AgentMessages 会话级渲染缓存：跨挂载复用', () => {
  test('Given 同一会话卸载后重新挂载 When 再次获取缓存 Then 复用同一缓存集合与全部派生结果', () => {
    const persisted = [userMessage('u1', '问题'), assistantMessage('a1', '回答')]

    const firstCache = getAgentMessagesSessionCache('session-a')
    const firstMerged = mergePersistedAndLiveSDKMessages(persisted, [], firstCache.mergeCache)
    const firstSignature = computeTaskNotificationSignature(firstMerged, firstCache.notificationSignatureCache)
    const firstToolLookup = firstCache.toolLookupMapsCache.update(firstMerged)
    const firstGroups = resolveSessionMessageGroups(firstCache, firstMerged, undefined, false)

    // 模拟 AgentMessages 卸载后重新挂载：重新按 sessionId 取缓存，输入引用保持不变。
    const secondCache = getAgentMessagesSessionCache('session-a')
    const secondMerged = mergePersistedAndLiveSDKMessages(persisted, [], secondCache.mergeCache)
    const secondSignature = computeTaskNotificationSignature(secondMerged, secondCache.notificationSignatureCache)
    const secondToolLookup = secondCache.toolLookupMapsCache.update(secondMerged)
    const secondGroups = resolveSessionMessageGroups(secondCache, secondMerged, undefined, false)

    expect(secondCache).toBe(firstCache)
    expect(secondMerged).toBe(firstMerged)
    expect(secondSignature).toBe(firstSignature)
    expect(secondToolLookup).toBe(firstToolLookup)
    expect(secondGroups).toBe(firstGroups)
    expect(getAgentMessagesSessionCacheSize()).toBe(1)
  })

  test('Given 组件实例复用但 sessionId 变化 When 渲染两个会话 Then 各自命中独立缓存不串数据', () => {
    const persistedA = [userMessage('u-a', '会话 A'), userToolResult('call-a', 'result-a')]
    const persistedB = [
      userMessage('u-b', '会话 B'),
      userToolResult('call-b', 'result-b'),
      taskNotification('n-b', 'agent-b'),
    ]

    const cacheA = getAgentMessagesSessionCache('session-a')
    const mergedA = mergePersistedAndLiveSDKMessages(persistedA, [], cacheA.mergeCache)
    const signatureA = computeTaskNotificationSignature(mergedA, cacheA.notificationSignatureCache)
    const lookupA = cacheA.toolLookupMapsCache.update(mergedA)

    const cacheB = getAgentMessagesSessionCache('session-b')
    const mergedB = mergePersistedAndLiveSDKMessages(persistedB, [], cacheB.mergeCache)
    const signatureB = computeTaskNotificationSignature(mergedB, cacheB.notificationSignatureCache)
    const lookupB = cacheB.toolLookupMapsCache.update(mergedB)

    expect(cacheB).not.toBe(cacheA)
    expect(uuidsOf(mergedA)).toEqual(['u-a', 'user-tool-call-a'])
    expect(uuidsOf(mergedB)).toEqual(['u-b', 'user-tool-call-b', 'n-b'])
    expect(signatureA).toBe('')
    expect(signatureB).toContain('n-b')
    expect(lookupA.toolResults.has('call-a')).toBe(true)
    expect(lookupA.toolResults.has('call-b')).toBe(false)
    expect(lookupB.toolResults.has('call-b')).toBe(true)
    expect(lookupB.toolResults.has('call-a')).toBe(false)
    expect(lookupB.subAgentMetas.size).toBe(0)

    // 切回会话 A 仍命中原条目（LRU 有界保留）。
    expect(getAgentMessagesSessionCache('session-a')).toBe(cacheA)
  })

  test('Given 会话切换后再切回 When 顺序获取 Then 缓存集合保持同一引用且 LRU 记录最近访问', () => {
    const cacheA = getAgentMessagesSessionCache('session-a')
    getAgentMessagesSessionCache('session-b')
    const cacheB2 = getAgentMessagesSessionCache('session-b')
    expect(cacheB2.sessionId).toBe('session-b')

    expect(getAgentMessagesSessionCache('session-a')).toBe(cacheA)
    expect(getAgentMessagesSessionCacheSize()).toBe(2)
  })

  test('Given StrictMode 双次渲染 When 相同输入重复调用 Then 全部派生结果返回同一引用', () => {
    const persisted = [userMessage('u1', '问题'), assistantMessage('a1', '回答')]
    const cache = getAgentMessagesSessionCache('strict-session')

    const mergedFirst = mergePersistedAndLiveSDKMessages(persisted, [], cache.mergeCache)
    const mergedSecond = mergePersistedAndLiveSDKMessages(persisted, [], cache.mergeCache)
    const lookupFirst = cache.toolLookupMapsCache.update(mergedFirst)
    const lookupSecond = cache.toolLookupMapsCache.update(mergedSecond)
    const groupsFirst = resolveSessionMessageGroups(cache, mergedFirst, undefined, false)
    const groupsSecond = resolveSessionMessageGroups(cache, mergedFirst, undefined, false)

    expect(mergedSecond).toBe(mergedFirst)
    expect(lookupSecond).toBe(lookupFirst)
    expect(groupsSecond).toBe(groupsFirst)
  })
})

describe('AgentMessages 会话级渲染缓存：消息变更后失效重算', () => {
  test('Given 持久化消息内容被替换 When 同一会话重新合并 Then 返回新快照且内容更新', () => {
    const cache = getAgentMessagesSessionCache('session-invalidate')
    const persistedFirst = [userMessage('u1', '问题'), assistantMessage('a1', '旧回答')]
    const first = mergePersistedAndLiveSDKMessages(persistedFirst, [], cache.mergeCache)

    const refreshedAssistant = assistantMessage('a1', '新回答')
    const persistedSecond = [persistedFirst[0]!, refreshedAssistant]
    const second = mergePersistedAndLiveSDKMessages(persistedSecond, [], cache.mergeCache)

    expect(second).not.toBe(first)
    expect(second[1]).toBe(refreshedAssistant)
    // 同样输入再次合并仍命中缓存。
    expect(mergePersistedAndLiveSDKMessages(persistedSecond, [], cache.mergeCache)).toBe(second)
  })

  test('Given 流式 live 消息继续增长 When 同一会话增量合并 Then 旧快照不被修改且旧消息引用稳定', () => {
    const cache = getAgentMessagesSessionCache('session-live')
    const persisted = [userMessage('u1', '问题')]
    const liveFirst = [assistantMessage('a1', '第一段'), assistantMessage('a2', 'a')]
    const first = mergePersistedAndLiveSDKMessages(persisted, liveFirst, cache.mergeCache)

    const updated = assistantMessage('a2', 'ab')
    const liveSecond = [liveFirst[0]!, updated]
    const second = mergePersistedAndLiveSDKMessages(persisted, liveSecond, cache.mergeCache)

    expect(second).not.toBe(first)
    expect(second[1]).toBe(liveFirst[0]!)
    expect(second[2]).toBe(updated)
    expect(first[2]).toBe(liveFirst[1]!)
  })

  test('Given 新增或移除 task_notification When 同一会话重新计算签名 Then 签名随变更更新', () => {
    const cache = getAgentMessagesSessionCache('session-signature')
    const base = [userMessage('u1', '问题')]
    expect(computeTaskNotificationSignature(base, cache.notificationSignatureCache)).toBe('')

    const withNotification = [...base, taskNotification('n1', 'agent-1')]
    const signature = computeTaskNotificationSignature(withNotification, cache.notificationSignatureCache)
    expect(signature).toContain('n1')

    const removed = computeTaskNotificationSignature(base, cache.notificationSignatureCache)
    expect(removed).toBe('')
  })

  test('Given 新增工具结果 When 同一会话重新更新工具索引 Then 新结果可查到且未变化条目保持引用', () => {
    const cache = getAgentMessagesSessionCache('session-tools')
    const firstMessages = [userToolResult('call-a', 'result-a')]
    const first = cache.toolLookupMapsCache.update(firstMessages)
    const firstData = first.toolResults.get('call-a')

    const secondMessages = [...firstMessages, userToolResult('call-b', 'result-b')]
    const second = cache.toolLookupMapsCache.update(secondMessages)

    expect(second).not.toBe(first)
    expect(second.toolResults.get('call-a')).toBe(firstData)
    expect(second.toolResults.get('call-b')?.result).toBe('result-b')
    expect(cache.toolLookupMapsCache.update(secondMessages)).toBe(second)
  })

  test('Given 消息数组变化 When 同一会话重新分组 Then 结果更新；相同输入再次分组复用上次结果', () => {
    const cache = getAgentMessagesSessionCache('session-groups')
    const firstMessages = [userMessage('u1', '问题'), assistantMessage('a1', '初始回答')]
    const firstGroups = resolveSessionMessageGroups(cache, firstMessages, undefined, false)
    expect(firstGroups).toHaveLength(2)

    const updatedAssistant = assistantMessage('a1', '更新后的回答')
    const secondMessages = [firstMessages[0]!, updatedAssistant]
    const secondGroups = resolveSessionMessageGroups(cache, secondMessages, undefined, false)

    expect(secondGroups).not.toBe(firstGroups)
    expect(secondGroups).toHaveLength(2)
    expect(resolveSessionMessageGroups(cache, secondMessages, undefined, false)).toBe(secondGroups)
  })

  test('Given 仅模型或流式态变化 When 同一消息数组再次分组 Then 不命中旧结果而重新分组', () => {
    const cache = getAgentMessagesSessionCache('session-group-inputs')
    const messages = [userMessage('u1', '问题'), assistantMessage('a1', '回答')]

    const defaultGroups = resolveSessionMessageGroups(cache, messages, undefined, false)
    expect(cache.groupingInput).toEqual({ messages, sessionModelId: undefined, streaming: false })

    const withModel = resolveSessionMessageGroups(cache, messages, 'model-x', false)
    const assistantTurn = withModel.find((group) => group.type === 'assistant-turn')
    expect(assistantTurn?.type === 'assistant-turn' ? assistantTurn.model : undefined).toBe('model-x')
    expect(cache.groupingInput).toEqual({ messages, sessionModelId: 'model-x', streaming: false })

    resolveSessionMessageGroups(cache, messages, 'model-x', true)
    expect(cache.groupingInput).toEqual({ messages, sessionModelId: 'model-x', streaming: true })
    expect(defaultGroups).toHaveLength(2)
  })
})

describe('AgentMessages 会话级渲染缓存：LRU 淘汰与清理', () => {
  test('Given 缓存达到上限 When 继续访问新会话 Then 淘汰最久未访问的会话且重建结果仍正确', () => {
    const sessions = Array.from({ length: AGENT_MESSAGES_SESSION_CACHE_LIMIT }, (_, index) => `session-${index}`)
    const entries = sessions.map((sessionId) => getAgentMessagesSessionCache(sessionId))
    expect(getAgentMessagesSessionCacheSize()).toBe(AGENT_MESSAGES_SESSION_CACHE_LIMIT)

    // 访问最早的 session-0，使其不再是最近最少使用项。
    const touched = getAgentMessagesSessionCache('session-0')
    expect(touched).toBe(entries[0]!)

    getAgentMessagesSessionCache('session-overflow')

    expect(getAgentMessagesSessionCacheSize()).toBe(AGENT_MESSAGES_SESSION_CACHE_LIMIT)
    expect(peekAgentMessagesSessionCache('session-0')).toBe(touched)
    expect(peekAgentMessagesSessionCache('session-1')).toBeUndefined()

    const evicted = entries[1]!
    const rebuilt = getAgentMessagesSessionCache('session-1')
    expect(rebuilt).not.toBe(evicted)

    // 被淘汰的会话重新建立缓存后，按当前输入完全重新计算结果，不残留旧状态。
    const persisted = [userMessage('u1', '问题'), assistantMessage('a1', '回答')]
    const merged = mergePersistedAndLiveSDKMessages(persisted, [], rebuilt.mergeCache)
    expect(uuidsOf(merged)).toEqual(['u1', 'a1'])
    expect(resolveSessionMessageGroups(rebuilt, merged, undefined, false)).toHaveLength(2)
  })

  test('Given 清理接口 When 移除单个会话或清空全部 Then 仅清除目标缓存条目', () => {
    const cacheA = getAgentMessagesSessionCache('session-a')
    getAgentMessagesSessionCache('session-b')

    expect(removeAgentMessagesSessionCache('session-a')).toBe(true)
    expect(removeAgentMessagesSessionCache('session-a')).toBe(false)
    expect(peekAgentMessagesSessionCache('session-a')).toBeUndefined()
    expect(getAgentMessagesSessionCache('session-a')).not.toBe(cacheA)
    expect(getAgentMessagesSessionCacheSize()).toBe(2)

    clearAgentMessagesSessionCaches()
    expect(getAgentMessagesSessionCacheSize()).toBe(0)
    expect(peekAgentMessagesSessionCache('session-b')).toBeUndefined()
  })
})
