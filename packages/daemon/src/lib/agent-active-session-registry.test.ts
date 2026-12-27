/**
 * 活跃会话注册表的忙碌判定 BDD 测试。
 *
 * 该注册表是 steward 等主进程服务与 agent-service 的解耦点：agent-service 在
 * 初始化后注入 isAgentSessionBusy，调用方据此判断能否向会话投递新消息。
 * 这里只加载注册表本身，不引入 Electron 与 Agent 运行时。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import {
  isAgentSessionBusy,
  listActiveSessionIds,
  setActiveSessionIdProvider,
  setBusySessionIdProvider,
} from './agent-active-session-registry'

afterEach(() => {
  // 还原到「未注册」状态，避免影响同进程内后续测试文件。
  setBusySessionIdProvider(() => false)
  setActiveSessionIdProvider(() => [])
})

describe('活跃会话注册表：忙碌判定', () => {
  test('未注册提供者时任何会话都不算忙碌', () => {
    expect(isAgentSessionBusy('session-1')).toBe(false)
  })

  test('注入后按会话逐个判定，不把其他会话的忙碌状态扩散出去', () => {
    const busy = new Set(['session-running'])
    setBusySessionIdProvider((sessionId) => busy.has(sessionId))

    expect(isAgentSessionBusy('session-running')).toBe(true)
    expect(isAgentSessionBusy('session-idle')).toBe(false)
  })

  test('空会话 ID 直接判为空闲，不向提供者发问', () => {
    let asked = 0
    setBusySessionIdProvider(() => {
      asked += 1
      return true
    })

    expect(isAgentSessionBusy('')).toBe(false)
    expect(asked).toBe(0)
  })

  test('提供者返回忙碌会话列表时按成员判定', () => {
    setBusySessionIdProvider(() => ['session-a'])

    expect(isAgentSessionBusy('session-a')).toBe(true)
    expect(isAgentSessionBusy('session-b')).toBe(false)
  })

  test('提供者抛错时按忙碌处理，宁可不投递也不并发写同一会话', () => {
    setBusySessionIdProvider(() => {
      throw new Error('provider down')
    })

    expect(isAgentSessionBusy('session-1')).toBe(true)
  })
})

describe('活跃会话注册表：活跃会话列表', () => {
  test('提供者未注册时返回空集合', () => {
    setActiveSessionIdProvider(() => [])
    expect(listActiveSessionIds()).toEqual([])
  })

  test('提供者抛错时返回空集合，不影响调用方渲染', () => {
    setActiveSessionIdProvider(() => {
      throw new Error('provider down')
    })
    expect(listActiveSessionIds()).toEqual([])
  })

  test('提供者返回的会话 ID 原样透出', () => {
    setActiveSessionIdProvider(() => ['a', 'b'])
    expect(listActiveSessionIds()).toEqual(['a', 'b'])
  })
})
