import { describe, expect, test } from 'bun:test'
import type { AgentSdkMessagesResponse, SDKMessage } from '@proma/shared'
import { applyAgentSdkMessagesResponse } from './agent-sdk-messages-delta'
import type { AgentMessagesSnapshotState } from '../atoms/agent-messages-revision'

function textMessage(type: 'user' | 'assistant', text: string, uuid?: string): SDKMessage {
  return {
    type,
    ...(uuid ? { uuid } : {}),
    message: { content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
  } as unknown as SDKMessage
}

function messageText(message: SDKMessage): string {
  const record = message as unknown as { message: { content: Array<{ text?: string }> } }
  return record.message.content[0]?.text ?? ''
}

/** 模拟 AgentView 发送后乐观追加的临时用户消息：无 uuid，仅本地可见。 */
function optimisticUserMessage(text: string): SDKMessage {
  return {
    type: 'user',
    message: { content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
    _createdAt: 123,
  } as unknown as SDKMessage
}

describe('applyAgentSdkMessagesResponse notModified', () => {
  test('Given 本地有基线状态 When 主进程返回 notModified Then 保留本地数组与基线条数且仅更新 revision', () => {
    const localMessages = [textMessage('user', '一', 'u1'), textMessage('assistant', '二')]
    const state: AgentMessagesSnapshotState = { revision: '100:12', messageCount: 2 }

    const result = applyAgentSdkMessagesResponse(
      { messages: localMessages, state },
      { revision: '100:12', notModified: true },
    )

    expect(result).toEqual({ kind: 'unchanged', revision: '100:12', messageCount: 2 })
  })

  test('Given 本地没有基线状态 When 收到 notModified Then 回退完整快照请求', () => {
    const result = applyAgentSdkMessagesResponse(
      { messages: [] },
      { revision: '100:12', notModified: true },
    )

    expect(result).toEqual({ kind: 'reload-full' })
  })

  test('Given 本地数组含乐观后缀 When 收到 notModified Then 保留乐观后缀并维持服务器基线条数', () => {
    const localMessages = [textMessage('user', '一', 'u1'), optimisticUserMessage('新提问')]
    const state: AgentMessagesSnapshotState = { revision: '100:12', messageCount: 1 }

    const result = applyAgentSdkMessagesResponse(
      { messages: localMessages, state },
      { revision: '100:12', notModified: true },
    )

    // messageCount 仍是服务器快照条数（不是含乐观后缀的本地长度）。
    expect(result).toEqual({ kind: 'unchanged', revision: '100:12', messageCount: 1 })
  })
})

describe('applyAgentSdkMessagesResponse 完整快照', () => {
  test('Given 无 delta 的响应 When 应用 Then 整数组替换并记录新长度', () => {
    const snapshot = [textMessage('user', '一', 'u1'), textMessage('assistant', '二')]
    const local = [textMessage('user', '旧', 'old')]
    const state: AgentMessagesSnapshotState = { revision: '100:12', messageCount: 1 }

    const result = applyAgentSdkMessagesResponse(
      { messages: local, state },
      { revision: '200:30', notModified: false, messages: snapshot },
    )

    expect(result).toEqual({ kind: 'replace', messages: snapshot, revision: '200:30', messageCount: 2 })
    if (result.kind === 'replace') {
      expect(result.messages).toBe(snapshot)
    }
  })

  test('Given 快照响应缺失 messages When 应用 Then 按空数组处理并记录长度为 0', () => {
    const result = applyAgentSdkMessagesResponse(
      { messages: [textMessage('user', '旧', 'old')], state: { revision: '100:12', messageCount: 1 } },
      { revision: 'missing', notModified: false },
    )

    expect(result).toEqual({ kind: 'replace', messages: [], revision: 'missing', messageCount: 0 })
  })
})

describe('applyAgentSdkMessagesResponse delta 正常合并', () => {
  test('Given 本地长度等于基线条数 When 应用 delta Then 拼接新增尾部并更新 revision 与总条数', () => {
    const base = [textMessage('user', '一', 'u1'), textMessage('assistant', '二')]
    const tail = [textMessage('user', '三', 'u3'), textMessage('assistant', '四')]
    const state: AgentMessagesSnapshotState = { revision: '100:12', messageCount: 2 }

    const result = applyAgentSdkMessagesResponse(
      { messages: base, state },
      {
        revision: '300:48',
        notModified: false,
        messages: tail,
        delta: { baseRevision: '100:12', baseMessageCount: 2, totalMessageCount: 4 },
      },
    )

    expect(result.kind).toBe('replace')
    if (result.kind !== 'replace') return
    expect(result.revision).toBe('300:48')
    expect(result.messageCount).toBe(4)
    expect(result.messages.map(messageText)).toEqual(['一', '二', '三', '四'])
    // 历史前缀对象引用保持：合并/分组稳定 key 与公共前缀继续命中。
    expect(result.messages[0]).toBe(base[0]!)
    expect(result.messages[1]).toBe(base[1]!)
    expect(result.messages[2]).toBe(tail[0]!)
    expect(result.messages).not.toBe(base)
    expect(base).toHaveLength(2)
  })

  test('Given 本地含乐观后缀 When 应用 delta Then 裁掉乐观后缀后再拼接服务器尾部', () => {
    const baseServer = [textMessage('user', '一', 'u1'), textMessage('assistant', '二')]
    const optimistic = optimisticUserMessage('刚发送的提问')
    const local = [...baseServer, optimistic]
    const tail = [textMessage('user', '刚发送的提问', 'u3'), textMessage('assistant', '真实回复')]
    const state: AgentMessagesSnapshotState = { revision: '100:12', messageCount: 2 }

    const result = applyAgentSdkMessagesResponse(
      { messages: local, state },
      {
        revision: '300:48',
        notModified: false,
        messages: tail,
        delta: { baseRevision: '100:12', baseMessageCount: 2, totalMessageCount: 4 },
      },
    )

    expect(result.kind).toBe('replace')
    if (result.kind !== 'replace') return
    // 乐观临时消息被裁掉，只保留服务器真实落盘的用户消息与回复，避免同一提问重复出现。
    expect(result.messages).toHaveLength(4)
    expect(result.messages.map(messageText)).toEqual(['一', '二', '刚发送的提问', '真实回复'])
    expect(result.messages.includes(optimistic)).toBe(false)
    expect(result.messages[0]).toBe(baseServer[0]!)
    expect(result.messageCount).toBe(4)
  })

  test('Given delta 尾部为空数组 When 应用 Then 仍返回新数组且总条数不变', () => {
    const base = [textMessage('user', '一', 'u1')]
    const state: AgentMessagesSnapshotState = { revision: '100:12', messageCount: 1 }

    const result = applyAgentSdkMessagesResponse(
      { messages: base, state },
      {
        revision: '200:12',
        notModified: false,
        messages: [],
        delta: { baseRevision: '100:12', baseMessageCount: 1, totalMessageCount: 1 },
      },
    )

    expect(result.kind).toBe('replace')
    if (result.kind !== 'replace') return
    expect(result.messages).not.toBe(base)
    expect(result.messages).toEqual(base)
    expect(result.messageCount).toBe(1)
    expect(result.revision).toBe('200:12')
  })

  test('Given notModified 保留乐观后缀 When 随后收到 delta Then 乐观后缀仍被正确裁剪', () => {
    const base = [textMessage('user', '一', 'u1')]
    const optimistic = optimisticUserMessage('再问一次')
    const local = [...base, optimistic]
    const state: AgentMessagesSnapshotState = { revision: '100:12', messageCount: 1 }

    const unchanged = applyAgentSdkMessagesResponse(
      { messages: local, state },
      { revision: '100:12', notModified: true },
    )
    expect(unchanged).toEqual({ kind: 'unchanged', revision: '100:12', messageCount: 1 })

    // notModified 后本地仍持有乐观后缀；状态条数保持服务端基线 1。
    const nextState: AgentMessagesSnapshotState = { revision: '100:12', messageCount: 1 }
    const result = applyAgentSdkMessagesResponse(
      { messages: local, state: nextState },
      {
        revision: '200:24',
        notModified: false,
        messages: [textMessage('user', '再问一次', 'u2'), textMessage('assistant', '好的')],
        delta: { baseRevision: '100:12', baseMessageCount: 1, totalMessageCount: 3 },
      },
    )

    expect(result.kind).toBe('replace')
    if (result.kind !== 'replace') return
    expect(result.messages.map(messageText)).toEqual(['一', '再问一次', '好的'])
    expect(result.messages.includes(optimistic)).toBe(false)
    expect(result.messageCount).toBe(3)
  })
})

describe('applyAgentSdkMessagesResponse delta 校验失败回退', () => {
  const baseState: AgentMessagesSnapshotState = { revision: '100:12', messageCount: 2 }
  const baseMessages = [textMessage('user', '一', 'u1'), textMessage('assistant', '二')]
  const tail = [textMessage('user', '三', 'u3')]

  function expectReloadFull(
    response: AgentSdkMessagesResponse,
    local: { messages: SDKMessage[]; state?: AgentMessagesSnapshotState } = { messages: baseMessages, state: baseState },
  ): void {
    expect(applyAgentSdkMessagesResponse(local, response)).toEqual({ kind: 'reload-full' })
  }

  test('Given 本地缺少基线状态 When 收到 delta Then 回退完整快照', () => {
    expectReloadFull(
      {
        revision: '200:24',
        notModified: false,
        messages: tail,
        delta: { baseRevision: '100:12', baseMessageCount: 2, totalMessageCount: 3 },
      },
      { messages: baseMessages },
    )
  })

  test('Given delta.baseRevision 与本地状态不一致 When 应用 Then 回退完整快照', () => {
    expectReloadFull({
      revision: '200:24',
      notModified: false,
      messages: tail,
      delta: { baseRevision: '999:999', baseMessageCount: 2, totalMessageCount: 3 },
    })
  })

  test('Given delta.baseMessageCount 与本地状态不一致 When 应用 Then 回退完整快照', () => {
    expectReloadFull({
      revision: '200:24',
      notModified: false,
      messages: tail,
      delta: { baseRevision: '100:12', baseMessageCount: 1, totalMessageCount: 2 },
    })
  })

  test('Given 本地数组短于基线（如刚清理错误消息） When 收到 delta Then 回退完整快照', () => {
    expectReloadFull(
      {
        revision: '200:24',
        notModified: false,
        messages: tail,
        delta: { baseRevision: '100:12', baseMessageCount: 2, totalMessageCount: 3 },
      },
      { messages: [baseMessages[0]!], state: baseState },
    )
  })

  test('Given delta.totalMessageCount 与 base+messages 不符 When 应用 Then 回退完整快照', () => {
    expectReloadFull({
      revision: '200:24',
      notModified: false,
      messages: tail,
      delta: { baseRevision: '100:12', baseMessageCount: 2, totalMessageCount: 9 },
    })
  })

  test('Given 带 delta 但响应缺失 messages When 应用 Then 回退完整快照', () => {
    expectReloadFull({
      revision: '200:24',
      notModified: false,
      delta: { baseRevision: '100:12', baseMessageCount: 2, totalMessageCount: 2 },
    })
  })
})
