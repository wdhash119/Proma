/**
 * P4：会话级 Live Compact 开关的中途生效链行为测试。
 *
 * 覆盖三层真实行为：
 * 1. `applyLiveCompactEnabled` 的 ref 身份语义（工厂闭包必须继续读到新值）；
 * 2. `PiAgentAdapter.setLiveCompactEnabled` 改的是共享引用，而不是换对象；
 * 3. `PiUtilityAdapter.setLiveCompactEnabled` 走的是既有 query 控制 RPC 范式
 *    （fake client 记录 method 与 payload，模拟 MessagePort 边界）。
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  AGENT_RUNTIME_METHODS,
  PROMA_DEFAULT_PERMISSION_MODE,
} from '@proma/shared'
import {
  agentRuntimeClientMockState,
  reclaimAgentRuntimeClientMock,
  resetAgentRuntimeClientMock,
} from '../test-support/agent-runtime-client-mock'
import { reclaimEnvMocks, resetEnvMocks } from '../test-support/env-mocks'
import type { PiAgentQueryOptions } from './pi-agent-adapter'

// 本文件经 pi-agent-adapter 间接触达 electron 单例（真实的 electron 测试包不导出 shell），
// 所以和其余已迁移文件一样先抢 electron / node:os 的注册槽。主进程 ↔ utility 运行时客户端
// 走 ../test-support/agent-runtime-client-mock 的单点假实现；本文件需要「查询保持运行中」
// 的语义（默认行为），因此不声明 onQueryStart 剧本。两者都必须写在动态加载业务模块之前。
reclaimEnvMocks()
reclaimAgentRuntimeClientMock()

beforeEach(() => {
  resetAgentRuntimeClientMock()
})

afterEach(() => {
  // 本文件不依赖 electron 的具体行为，复位只是防止状态泄漏给同进程后续文件。
  resetEnvMocks()
})

const { PiUtilityAdapter } = await import('./pi-utility-adapter')
const { PiAgentAdapter, applyLiveCompactEnabled } = await import('./pi-agent-adapter')

function createQueryInput(): PiAgentQueryOptions {
  return {
    sessionId: 'session-1',
    prompt: '你好',
    model: 'test-model',
    cwd: 'D:\\project',
    apiKey: 'test-key',
    baseUrl: 'https://api.example.com/v1',
    provider: 'custom',
    permissionMode: PROMA_DEFAULT_PERMISSION_MODE,
    systemPrompt: '',
    piAgentDir: 'D:\\proma-test\\agent',
    piSessionDir: 'D:\\proma-test\\sessions',
  }
}

/** 让事件循环推进到 query 已进入等待队列的位置。 */
function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

describe('Live Compact 开关引用（query 起点刷新）', () => {
  test('Given 已有开关引用 When 两轮 query 传入不同生效态 Then 复用同一对象并就地刷新', () => {
    const session: { liveCompact?: { enabled: boolean } } = {}

    const first = applyLiveCompactEnabled(session, true)
    expect(first.enabled).toBe(true)

    // 第二轮：模拟下一轮 query 解析出关闭
    const second = applyLiveCompactEnabled(session, false)

    expect(second).toBe(first)
    expect(session.liveCompact).toBe(first)
    expect(first.enabled).toBe(false)
  })

  test('Given 开局关闭 When 第二轮解析出开启 Then 已有引用被打开而不是被替换', () => {
    const session: { liveCompact?: { enabled: boolean } } = {}
    const initial = applyLiveCompactEnabled(session, false)

    const refreshed = applyLiveCompactEnabled(session, true)

    expect(refreshed).toBe(initial)
    expect(initial.enabled).toBe(true)
  })
})

describe('PiAgentAdapter 运行中刷新开关', () => {
  test('Given 运行中会话已加载工厂 When 推送关闭 Then 共享引用被就地改写', async () => {
    const adapter = new PiAgentAdapter()
    // 直接注入运行态：只验证 setter 对共享引用的语义，不启动真实 Pi 会话。
    const liveCompact = { enabled: true }
    const activeSessions = (adapter as unknown as {
      activeSessions: Map<string, { liveCompact?: { enabled: boolean } }>
    }).activeSessions
    activeSessions.set('session-1', { liveCompact })

    await adapter.setLiveCompactEnabled('session-1', false)

    expect(liveCompact.enabled).toBe(false)
    expect(activeSessions.get('session-1')?.liveCompact).toBe(liveCompact)
  })

  test('Given 本轮未加载工厂 When 推送开启 Then 不创建引用也不报错', async () => {
    const adapter = new PiAgentAdapter()
    const activeSessions = (adapter as unknown as {
      activeSessions: Map<string, { liveCompact?: { enabled: boolean } }>
    }).activeSessions
    activeSessions.set('session-2', {})

    await adapter.setLiveCompactEnabled('session-2', true)

    expect(activeSessions.get('session-2')?.liveCompact).toBeUndefined()
  })
})

describe('PiUtilityAdapter 中途推送 RPC', () => {
  test('Given 运行中的查询 When 刷新开关 Then 经 setLiveCompactEnabled RPC 下发布尔值与 sessionId', async () => {
    resetAgentRuntimeClientMock()
    const adapter = new PiUtilityAdapter()
    const iterator = adapter.query(createQueryInput())[Symbol.asyncIterator]()
    const firstNext = iterator.next()
    await flushMicrotasks()

    agentRuntimeClientMockState.calls = []
    await adapter.setLiveCompactEnabled('session-1', false)

    expect(agentRuntimeClientMockState.calls).toEqual([
      {
        method: AGENT_RUNTIME_METHODS.QUERY_SET_LIVE_COMPACT,
        payload: { sessionId: 'session-1', enabled: false },
      },
    ])

    // 收尾：abort 让 fake 推 query.end，避免悬挂的迭代器留在事件循环里。
    await adapter.abort('session-1')
    await firstNext
  })

  test('Given 会话没有运行中的查询 When 刷新开关 Then 不发 RPC', async () => {
    resetAgentRuntimeClientMock()
    const adapter = new PiUtilityAdapter()

    await adapter.setLiveCompactEnabled('session-missing', true)

    expect(agentRuntimeClientMockState.calls).toEqual([])
  })
})
