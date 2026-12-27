/**
 * 会话级 Live Compact 开关的中途生效链行为测试。
 *
 * 覆盖三层真实行为：
 * 1. `PromaKernelAdapter.setLiveCompactEnabled` 就地改写活跃会话共享引用并联动 reserve 更新；
 * 2. 本会话没有 Live Compact 引用时不创建也不报错；
 * 3. `PiUtilityAdapter.setLiveCompactEnabled` 走 query 控制 RPC（模拟 MessagePort 边界）。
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
import type { PromaKernelQueryOptions } from './proma-kernel-adapter'

reclaimEnvMocks()
reclaimAgentRuntimeClientMock()

beforeEach(() => {
  resetAgentRuntimeClientMock()
})

afterEach(() => {
  resetEnvMocks()
})

const { PiUtilityAdapter } = await import('./pi-utility-adapter')
const { PromaKernelAdapter } = await import('./proma-kernel-adapter')

function createQueryInput(): PromaKernelQueryOptions {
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

describe('PromaKernelAdapter 运行中刷新开关', () => {
  test('Given 运行中会话已有 Live Compact 引用 When 推送关闭 Then 共享引用就地改写并联动 reserve', async () => {
    const adapter = new PromaKernelAdapter()
    const liveCompactEnabled = { enabled: true }
    const appliedReserve: boolean[] = []
    const activeSessions = (adapter as unknown as {
      activeSessions: Map<string, {
        liveCompactEnabled?: { enabled: boolean }
        updateNativeCompactionReserve?: (enabled: boolean) => void
      }>
    }).activeSessions
    activeSessions.set('session-1', {
      liveCompactEnabled,
      updateNativeCompactionReserve: (enabled) => appliedReserve.push(enabled),
    })

    await adapter.setLiveCompactEnabled('session-1', false)

    expect(liveCompactEnabled.enabled).toBe(false)
    expect(activeSessions.get('session-1')?.liveCompactEnabled).toBe(liveCompactEnabled)
    expect(appliedReserve).toEqual([false])
  })

  test('Given 本轮未加载 Live Compact When 推送开启 Then 不创建引用也不报错', async () => {
    const adapter = new PromaKernelAdapter()
    const activeSessions = (adapter as unknown as {
      activeSessions: Map<string, { liveCompactEnabled?: { enabled: boolean } }>
    }).activeSessions
    activeSessions.set('session-2', {})

    await adapter.setLiveCompactEnabled('session-2', true)

    expect(activeSessions.get('session-2')?.liveCompactEnabled).toBeUndefined()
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
