import { describe, expect, test } from 'bun:test'
import type { SDKMessage } from '@proma/shared'
import { createToolLookupMapsCache } from './ContentBlock'

function userToolResult(
  id: string,
  content: string,
  options: { isError?: boolean; fullOutputError?: string } = {},
): SDKMessage {
  return {
    type: 'user',
    uuid: `user-${id}`,
    message: {
      content: [
        {
          type: 'tool_result',
          tool_use_id: id,
          content,
          is_error: options.isError ?? false,
        },
      ],
    },
    tool_use_result: options.fullOutputError ? { fullOutputError: options.fullOutputError } : undefined,
  } as unknown as SDKMessage
}

function systemNotification(id: string, usage?: { duration_ms?: number; total_tokens?: number; tool_uses?: number }): SDKMessage {
  return {
    type: 'system',
    uuid: `notification-${id}-${usage ? 'usage' : 'plain'}`,
    subtype: 'task_notification',
    tool_use_id: id,
    usage,
  } as unknown as SDKMessage
}

function assistantText(id: string, text: string): SDKMessage {
  return {
    type: 'assistant',
    uuid: id,
    message: { content: [{ type: 'text', text }] },
  } as unknown as SDKMessage
}

describe('增量工具结果索引缓存', () => {
  test('给定空消息列表 When 首次更新 Then 返回空索引且重复调用复用同一引用', () => {
    const cache = createToolLookupMapsCache()
    const empty: SDKMessage[] = []
    const first = cache.update(empty)

    expect(first.toolResults.size).toBe(0)
    expect(first.subAgentMetas.size).toBe(0)
    expect(cache.update(empty)).toBe(first)
  })

  test('给定已有工具结果 When 追加无关 assistant 消息 Then 未变化 ToolResultData 对象保持引用稳定', () => {
    const cache = createToolLookupMapsCache()
    const messages = [userToolResult('call-a', 'result-a', { fullOutputError: 'disk full' })]
    const first = cache.update(messages)
    const firstData = first.toolResults.get('call-a')

    const appended = [...messages, assistantText('assistant-1', '继续输出')]
    const second = cache.update(appended)

    expect(second.toolResults.get('call-a')).toBe(firstData)
    // 派生索引没有实质变化时返回同一包装对象，避免 Context 消费者无故重渲染。
    expect(second).toBe(first)
  })

  test('给定流式末尾消息替换 When 新 tool_result 追加 Then 旧数据复用且新数据可查到', () => {
    const cache = createToolLookupMapsCache()
    const messages = [
      userToolResult('call-a', 'result-a'),
      { type: 'assistant', uuid: 'assistant-live', message: { content: [{ type: 'text', text: 'a' }] } } as unknown as SDKMessage,
    ]
    const first = cache.update(messages)
    const firstData = first.toolResults.get('call-a')

    const next = [
      messages[0]!,
      { type: 'assistant', uuid: 'assistant-live', message: { content: [{ type: 'text', text: 'ab' }] } } as unknown as SDKMessage,
      userToolResult('call-b', 'result-b', { isError: true }),
    ]
    const second = cache.update(next)

    expect(second).not.toBe(first)
    expect(second.toolResults.get('call-a')).toBe(firstData)
    expect(second.toolResults.get('call-b')).toEqual({
      result: 'result-b',
      isError: true,
      fullOutputError: undefined,
    })
  })

  test('给定同一 tool_use_id 的首条结果被替换 When 重新更新 Then 回退旧归属并采用后续消息的首个结果', () => {
    const cache = createToolLookupMapsCache()
    const firstMessage = userToolResult('call-x', 'first')
    const duplicateMessage = userToolResult('call-x', 'second')
    const initial = [firstMessage, duplicateMessage]

    const first = cache.update(initial)
    expect(first.toolResults.get('call-x')?.result).toBe('first')

    // 第一条消息改写为另一个工具结果：call-x 的归属应回退到第二条消息。
    const replacedFirst = userToolResult('call-y', 'other')
    const second = cache.update([replacedFirst, duplicateMessage])

    expect(second.toolResults.has('call-y')).toBe(true)
    expect(second.toolResults.get('call-x')?.result).toBe('second')
  })

  test('给定 task_notification 重复出现且首条无 usage When 更新 Then 保持首条优先且不回填后续 usage', () => {
    const cache = createToolLookupMapsCache()
    const withoutUsage = systemNotification('agent-1')
    const withUsage = systemNotification('agent-1', { duration_ms: 1200, total_tokens: 3400, tool_uses: 2 })

    const first = cache.update([withoutUsage, withUsage])
    expect(first.subAgentMetas.has('agent-1')).toBe(false)

    const second = cache.update([withUsage, withUsage])
    expect(second.subAgentMetas.get('agent-1')).toEqual({
      durationMs: 1200,
      totalTokens: 3400,
      toolUses: 2,
    })
  })

  test('给定 system 通知与工具结果 When 移除尾部消息 Then 索引回滚到公共前缀状态', () => {
    const cache = createToolLookupMapsCache()
    const base = [userToolResult('call-a', 'result-a'), systemNotification('agent-a', { duration_ms: 10, total_tokens: 20, tool_uses: 1 })]
    const withTail = [...base, userToolResult('call-b', 'result-b'), systemNotification('agent-b', { duration_ms: 30, total_tokens: 40, tool_uses: 2 })]

    const extended = cache.update(withTail)
    expect(extended.toolResults.has('call-b')).toBe(true)
    expect(extended.subAgentMetas.has('agent-b')).toBe(true)

    const rolledBack = cache.update(base)
    expect(rolledBack.toolResults.has('call-a')).toBe(true)
    expect(rolledBack.toolResults.has('call-b')).toBe(false)
    expect(rolledBack.subAgentMetas.has('agent-a')).toBe(true)
    expect(rolledBack.subAgentMetas.has('agent-b')).toBe(false)
  })

  test('给定示例消息 When 增量缓存首次构建 Then 产出工具结果与子代理索引', () => {
    const messages = [
      userToolResult('call-a', 'a'),
      systemNotification('agent-a', { duration_ms: 1, total_tokens: 2, tool_uses: 3 }),
      assistantText('assistant-a', 'done'),
    ]
    const actual = createToolLookupMapsCache().update(messages)

    expect([...actual.toolResults.entries()]).toEqual([
      ['call-a', { result: 'a', isError: false, fullOutputError: undefined }],
    ])
    expect([...actual.subAgentMetas.entries()]).toEqual([
      ['agent-a', { durationMs: 1, totalTokens: 2, toolUses: 3 }],
    ])
  })
})
