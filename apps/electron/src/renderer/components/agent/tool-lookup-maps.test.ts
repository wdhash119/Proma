import { describe, expect, test } from 'bun:test'
import type { SDKMessage } from '@proma/shared'
import { createToolLookupMapsCache } from './ContentBlock'

describe('工具查找索引（增量缓存入口）', () => {
  test('Given 包含单个与多个 tool_result 及 task_notification 的消息历史 When 构建索引 Then O(1) 命中且遵守 fullOutputError 归属规则', () => {
    const messages = [
      {
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'call-single', content: 'line1\nline2', is_error: false },
          ],
        },
        tool_use_result: { fullOutputError: 'disk full' },
      },
      {
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call-multi-a',
              content: [{ type: 'text', text: 'part A' }, { type: 'text', text: 'part B' }],
              is_error: false,
            },
            {
              type: 'tool_result',
              tool_use_id: 'call-multi-b',
              content: 'failed output',
              is_error: true,
            },
          ],
        },
        // 多个 tool_result 共用一条 user 消息时不能猜测归属
        tool_use_result: { fullOutputError: 'ambiguous' },
      },
      {
        type: 'system',
        subtype: 'task_notification',
        tool_use_id: 'call-agent',
        usage: { duration_ms: 1200, total_tokens: 4500, tool_uses: 3 },
      },
    ] as unknown as SDKMessage[]

    // 生产唯一入口是增量缓存；首次 update 即等价于一次性构建全表。
    const { toolResults, subAgentMetas } = createToolLookupMapsCache().update(messages)

    expect(toolResults.get('call-single')).toEqual({
      result: 'line1\nline2',
      isError: false,
      fullOutputError: 'disk full',
      // 单条 tool_result 时透传结构化 tool_use_result，供工具渲染器展示 details
      details: { fullOutputError: 'disk full' },
    })
    expect(toolResults.get('call-multi-a')).toEqual({
      result: 'part A\npart B',
      isError: false,
      fullOutputError: undefined,
    })
    expect(toolResults.get('call-multi-b')).toEqual({
      result: 'failed output',
      isError: true,
      fullOutputError: undefined,
    })
    expect(subAgentMetas.get('call-agent')).toEqual({
      durationMs: 1200,
      totalTokens: 4500,
      toolUses: 3,
    })
  })
})
