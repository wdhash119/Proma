import { describe, expect, test } from 'bun:test'
import {
  clearAgentMessagesRevision,
  getAgentMessagesRevision,
  setAgentMessagesRevision,
} from './agent-messages-revision'

describe('会话持久化消息 revision 缓存', () => {
  test('Given 未记录过 revision When 读取 Then 返回 undefined 以触发全量读取', () => {
    expect(getAgentMessagesRevision('revision-unknown-session')).toBeUndefined()
  })

  test('Given 已记录 revision When 读取 Then 返回最新值并支持更新', () => {
    const sessionId = 'revision-set-session'
    setAgentMessagesRevision(sessionId, '100:12')
    expect(getAgentMessagesRevision(sessionId)).toBe('100:12')

    setAgentMessagesRevision(sessionId, '200:24')
    expect(getAgentMessagesRevision(sessionId)).toBe('200:24')
  })

  test('Given 已记录 revision When 清除 Then 再次读取回退为 undefined', () => {
    const sessionId = 'revision-clear-session'
    setAgentMessagesRevision(sessionId, '300:36')
    clearAgentMessagesRevision(sessionId)

    expect(getAgentMessagesRevision(sessionId)).toBeUndefined()
  })

  test('Given 记录的会话数超过上限 When 写入新 revision Then 淘汰最旧条目', () => {
    // 上限固定为 100；写入 101 条后最早的会话应被淘汰。
    for (let index = 0; index < 101; index += 1) {
      setAgentMessagesRevision(`revision-lru-session-${index}`, `rev-${index}`)
    }
    expect(getAgentMessagesRevision('revision-lru-session-0')).toBeUndefined()
    expect(getAgentMessagesRevision('revision-lru-session-100')).toBe('rev-100')
  })
})
