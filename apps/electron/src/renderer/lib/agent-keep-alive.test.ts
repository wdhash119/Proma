import { describe, expect, test } from 'bun:test'
import {
  AGENT_VIEW_KEEP_ALIVE_LIMIT,
  activateAgentKeepAliveSession,
  createAgentKeepAliveState,
  deriveAgentKeepAliveState,
  pruneAgentKeepAliveSessions,
  removeAgentKeepAliveSession,
  type AgentKeepAliveState,
} from './agent-keep-alive'

/** 依次激活一串会话，返回最终状态。 */
function activateSequence(sessionIds: string[], limit?: number): AgentKeepAliveState {
  return sessionIds.reduce(
    (state, sessionId) => activateAgentKeepAliveSession(state, sessionId, limit),
    createAgentKeepAliveState(),
  )
}

describe('AgentView 保活槽位 LRU', () => {
  test('Given 默认上限 When 连续激活超过 K 个会话 Then 只保留最近 K 个且淘汰最久未激活项', () => {
    expect(AGENT_VIEW_KEEP_ALIVE_LIMIT).toBe(3)
    const state = activateSequence(['a', 'b', 'c', 'd'])
    expect(state.mounted).toEqual(['b', 'c', 'd'])
    expect(state.recent).toEqual(['d', 'c', 'b'])
    expect(state.activeSessionId).toBe('d')
  })

  test('Given 已保留 K 个会话 When 重复激活已保留的旧会话 Then 不新增槽位且不淘汰其他会话', () => {
    const before = activateSequence(['a', 'b', 'c'])
    const after = activateAgentKeepAliveSession(before, 'b')
    // 槽位顺序稳定（React key 不移动），只更新 MRU 与激活项
    expect(after.mounted).toEqual(['a', 'b', 'c'])
    expect(after.recent).toEqual(['b', 'c', 'a'])
    expect(after.activeSessionId).toBe('b')
    expect(after.mounted).toHaveLength(AGENT_VIEW_KEEP_ALIVE_LIMIT)

    // 再次引入新会话时，被淘汰的是最久未激活的 a，而不是刚激活的 b
    const afterNew = activateAgentKeepAliveSession(after, 'd')
    expect(afterNew.mounted).toEqual(['b', 'c', 'd'])
    expect(afterNew.activeSessionId).toBe('d')
  })

  test('Given 已满 K 个 When 反复切换到新会话 Then 每一步都保留当前激活会话且数量不超过 K', () => {
    let state: AgentKeepAliveState = createAgentKeepAliveState()
    for (const sessionId of ['a', 'b', 'c', 'd', 'e', 'f', 'd', 'g', 'g', 'a']) {
      state = activateAgentKeepAliveSession(state, sessionId)
      expect(state.activeSessionId).toBe(sessionId)
      expect(state.mounted).toContain(sessionId)
      expect(state.mounted.length).toBeLessThanOrEqual(AGENT_VIEW_KEEP_ALIVE_LIMIT)
      expect(state.recent[0]).toBe(sessionId)
    }
  })

  test('Given 重复激活当前会话 When 再次激活 Then 返回原状态引用（不触发多余渲染）', () => {
    const state = activateSequence(['a', 'b'])
    expect(activateAgentKeepAliveSession(state, 'b')).toBe(state)
    expect(activateAgentKeepAliveSession(state, 'b', AGENT_VIEW_KEEP_ALIVE_LIMIT)).toBe(state)
  })

  test('Given 上限为 1 When 切换会话 Then 行为与未保活一致：只保留当前会话', () => {
    const state = activateSequence(['a', 'b'], 1)
    expect(state.mounted).toEqual(['b'])
    expect(state.recent).toEqual(['b'])
    expect(state.activeSessionId).toBe('b')
    const single = activateAgentKeepAliveSession(createAgentKeepAliveState(), 'x', 1)
    expect(single.mounted).toEqual(['x'])
  })

  test('Given 非法上限 When 激活 Then 下限兜底为 1，不把当前会话也淘汰', () => {
    const state = activateSequence(['a', 'b'], 0)
    expect(state.mounted).toEqual(['b'])
    expect(state.activeSessionId).toBe('b')
  })

  test('Given 已挂载会话 When 移除 Then 同步清理槽位与 MRU；移除当前会话激活态置空', () => {
    const state = activateSequence(['a', 'b', 'c'])
    const removedIdle = removeAgentKeepAliveSession(state, 'a')
    expect(removedIdle.mounted).toEqual(['b', 'c'])
    expect(removedIdle.recent).toEqual(['c', 'b'])
    expect(removedIdle.activeSessionId).toBe('c')

    const removedActive = removeAgentKeepAliveSession(state, 'c')
    expect(removedActive.mounted).toEqual(['a', 'b'])
    expect(removedActive.activeSessionId).toBeNull()

    // 移除不存在的会话返回原引用
    expect(removeAgentKeepAliveSession(state, 'missing')).toBe(state)
  })
})

describe('AgentView 保活槽位与已加载会话集合对账', () => {
  test('Given 保活列表包含已删除会话 When 按已知会话清理 Then 移除失效槽位且保留当前会话', () => {
    const state = activateSequence(['a', 'b', 'c'])
    const known = new Set(['a', 'c'])
    const pruned = pruneAgentKeepAliveSessions(state, known, 'c')
    expect(pruned.mounted).toEqual(['a', 'c'])
    expect(pruned.recent).toEqual(['c', 'a'])
    expect(pruned.activeSessionId).toBe('c')
  })

  test('Given 当前会话暂时不在已知集合 When 清理 Then 仍保留当前激活项避免瞬间卸载', () => {
    const state = activateSequence(['a', 'b'])
    const pruned = pruneAgentKeepAliveSessions(state, new Set(['a']), 'b')
    expect(pruned.mounted).toEqual(['a', 'b'])
    expect(pruned.activeSessionId).toBe('b')
  })

  test('Given 已知会话集合为空（列表尚未加载） When 清理 Then 不做任何清理', () => {
    const state = activateSequence(['a', 'b'])
    expect(pruneAgentKeepAliveSessions(state, new Set(), 'b')).toBe(state)
  })

  test('Given 状态已收敛 When 再次派生 Then 返回原引用（幂等）', () => {
    const known = new Set(['a', 'b', 'c'])
    const first = deriveAgentKeepAliveState(createAgentKeepAliveState(), 'a', known)
    const second = deriveAgentKeepAliveState(first, 'a', known)
    expect(second).toBe(first)

    const switched = deriveAgentKeepAliveState(first, 'b', known)
    expect(switched.mounted).toEqual(['a', 'b'])
    expect(switched.activeSessionId).toBe('b')
    // 切回已保留的会话不新增、不淘汰
    const back = deriveAgentKeepAliveState(switched, 'a', known)
    expect(back.mounted).toEqual(['a', 'b'])
    expect(back.activeSessionId).toBe('a')
  })

  test('Given 当前激活会话暂时不在已知集合 When 派生 Then 当前激活项仍保留为激活槽位，已删除的非当前项被清理', () => {
    const state = activateSequence(['a', 'b', 'c'])
    const after = deriveAgentKeepAliveState(state, 'a', new Set(['b', 'c']), 3)
    expect(after.mounted).toEqual(['a', 'b', 'c'])
    expect(after.activeSessionId).toBe('a')

    const otherActive = deriveAgentKeepAliveState(state, 'b', new Set(['b', 'c']), 3)
    expect(otherActive.mounted).toEqual(['b', 'c'])
    expect(otherActive.activeSessionId).toBe('b')
  })
})
