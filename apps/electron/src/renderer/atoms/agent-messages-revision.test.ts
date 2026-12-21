import { describe, expect, test } from 'bun:test'
import {
  getAgentMessagesState,
  setAgentMessagesState,
} from './agent-messages-revision'

describe('会话持久化消息快照状态缓存', () => {
  test('Given 未记录过快照状态 When 读取 Then 返回 undefined 以触发全量读取', () => {
    expect(getAgentMessagesState('state-unknown-session')).toBeUndefined()
  })

  test('Given 已记录快照状态 When 读取 Then 返回最新 revision 与条数并支持更新', () => {
    const sessionId = 'state-set-session'
    setAgentMessagesState(sessionId, { revision: '100:12', messageCount: 3 })
    expect(getAgentMessagesState(sessionId)).toEqual({ revision: '100:12', messageCount: 3 })

    setAgentMessagesState(sessionId, { revision: '200:24', messageCount: 5 })
    expect(getAgentMessagesState(sessionId)).toEqual({ revision: '200:24', messageCount: 5 })
  })

  test('Given 写入后外部修改入参对象 When 再次读取 Then 记录不受影响', () => {
    const sessionId = 'state-copy-session'
    const state = { revision: '300:30', messageCount: 7 }
    setAgentMessagesState(sessionId, state)
    state.messageCount = 99
    expect(getAgentMessagesState(sessionId)).toEqual({ revision: '300:30', messageCount: 7 })
  })

  test('Given 记录的会话数超过上限 When 写入新状态 Then 淘汰最旧条目', () => {
    // 上限固定为 100；写入 101 条后最早的会话应被淘汰。
    for (let index = 0; index < 101; index += 1) {
      setAgentMessagesState(`state-lru-session-${index}`, { revision: `rev-${index}`, messageCount: index })
    }
    expect(getAgentMessagesState('state-lru-session-0')).toBeUndefined()
    expect(getAgentMessagesState('state-lru-session-100')).toEqual({ revision: 'rev-100', messageCount: 100 })
  })
})
