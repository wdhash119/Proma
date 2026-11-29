import { test, expect, describe } from 'bun:test'
import type { SDKMessage, SDKUserMessage } from '@proma/shared'
import { findRetryAnchorUuid } from './anchor'

/** 构造一条 user 消息（uuid 可选，模拟 Pi 真实数据里两种形态）。 */
function user(uuid: string | undefined, text: string): SDKUserMessage {
  return {
    type: 'user',
    ...(uuid ? { uuid } : {}),
    message: { content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
  } as unknown as SDKUserMessage
}

/** 构造一条 assistant 消息；parentUuid 非空表示 sidechain（子代理执行过程）。 */
function assistant(uuid: string, parentToolUseId: string | null = null): SDKMessage {
  return {
    type: 'assistant',
    uuid,
    message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    parent_tool_use_id: parentToolUseId,
  } as unknown as SDKMessage
}

/** 构造一条失败的 assistant 回复（Pi 只在 stopReason=error 时写 error 字段）。 */
function failedAssistant(uuid: string): SDKMessage {
  return {
    type: 'assistant',
    uuid,
    message: { role: 'assistant', content: [{ type: 'text', text: '模型调用失败' }], stop_reason: 'error' },
    parent_tool_use_id: null,
    error: { message: '模型调用失败' },
  } as unknown as SDKMessage
}

/** 构造一条被用户中止的 assistant 回复（stop_reason=aborted）。 */
function abortedAssistant(uuid: string): SDKMessage {
  return {
    type: 'assistant',
    uuid,
    message: { role: 'assistant', content: [{ type: 'text', text: '已中止' }], stop_reason: 'aborted' },
    parent_tool_use_id: null,
  } as unknown as SDKMessage
}

/** 构造一条 system 消息（compaction / spine_cut 等系统组）。 */
function systemMessage(subtype: string): SDKMessage {
  return { type: 'system', subtype } as unknown as SDKMessage
}

describe('「从此处重新问」锚点解析', () => {
  test('Given 中间位置的 user 消息 When 求锚点 Then 返回它之前最后一条主线 assistant', () => {
    const target = user('u2', '第二个问题')
    const messages: SDKMessage[] = [
      user('u1', '第一个问题'),
      assistant('a1'),
      systemMessage('compact_boundary'),
      assistant('a2'),
      target,
      assistant('a3'),
    ]

    expect(findRetryAnchorUuid(messages, target)).toBe('a2')
  })

  test('Given 首条 user 消息 When 求锚点 Then 返回 undefined（调用方新建空会话）', () => {
    const target = user('u1', '第一个问题')
    const messages: SDKMessage[] = [target, assistant('a1')]

    expect(findRetryAnchorUuid(messages, target)).toBeUndefined()
  })

  test('Given 只有 system 消息在 user 之前 When 求锚点 Then 跳过 system 返回 undefined', () => {
    const target = user('u2', '追问')
    const messages: SDKMessage[] = [
      user('u1', '第一个问题'),
      systemMessage('compact_boundary'),
      systemMessage('spine_cut'),
      target,
    ]

    expect(findRetryAnchorUuid(messages, target)).toBeUndefined()
  })

  test('Given 最近的 assistant 属于 sidechain When 求锚点 Then 过滤子代理消息取更早的主线回复', () => {
    const target = user('u2', '追问')
    const messages: SDKMessage[] = [
      user('u1', '第一个问题'),
      assistant('a-main-1'),
      assistant('a-sidechain-1', 'toolu-1'),
      assistant('a-sidechain-2', 'toolu-1'),
      target,
    ]

    expect(findRetryAnchorUuid(messages, target)).toBe('a-main-1')
  })

  test('Given 目标 user 消息没有 uuid When 求锚点 Then 仍按对象引用定位并返回锚点', () => {
    const target = user(undefined, '没有 uuid 的问题')
    const messages: SDKMessage[] = [user('u1', '第一个问题'), assistant('a1'), target]

    expect(findRetryAnchorUuid(messages, target)).toBe('a1')
  })

  test('Given 目标消息不在列表里 When 求锚点 Then 返回 undefined 而不是猜测位置', () => {
    const messages: SDKMessage[] = [user('u1', '第一个问题'), assistant('a1')]

    expect(findRetryAnchorUuid(messages, user('u-unknown', '外部消息'))).toBeUndefined()
    expect(findRetryAnchorUuid(messages, undefined)).toBeUndefined()
  })

  test('Given 最近的 assistant 是失败回复 When 求锚点 Then 跳过它取上一个成功回复', () => {
    const target = user('u2', '追问')
    const messages: SDKMessage[] = [
      user('u1', '第一个问题'),
      assistant('a1'),
      failedAssistant('a-failed'),
      target,
    ]

    expect(findRetryAnchorUuid(messages, target)).toBe('a1')
  })

  test('Given 最近的 assistant 被用户中止 When 求锚点 Then 跳过它取上一个成功回复', () => {
    const target = user('u2', '追问')
    const messages: SDKMessage[] = [
      user('u1', '第一个问题'),
      assistant('a1'),
      abortedAssistant('a-aborted'),
      target,
    ]

    expect(findRetryAnchorUuid(messages, target)).toBe('a1')
  })

  test('Given 之前只有失败与中止回复 When 求锚点 Then 返回 undefined 让调用方新建会话', () => {
    const target = user('u2', '追问')
    const messages: SDKMessage[] = [
      user('u1', '第一个问题'),
      failedAssistant('a-failed'),
      abortedAssistant('a-aborted'),
      target,
    ]

    expect(findRetryAnchorUuid(messages, target)).toBeUndefined()
  })
})
