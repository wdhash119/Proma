import { describe, expect, test } from 'bun:test'
import type { WebContents } from 'electron'
import type { AgentDeferredQueueMessageInput, AgentQueuedMessageStatus } from '@proma/shared'
import { AgentQueueCoordinator } from './agent-queue-coordinator'

function createHarness(initialActive: boolean) {
  let active = initialActive
  const startedStatuses: AgentQueuedMessageStatus[] = []
  const startedInputs: AgentDeferredQueueMessageInput[] = []
  const webContents = { isDestroyed: () => false } as unknown as WebContents
  const coordinator = new AgentQueueCoordinator({
    isActive: () => active,
    getWebContents: () => webContents,
    startRun: async (input) => {
      startedInputs.push(input)
    },
    sendStarted: (_wc, status) => {
      startedStatuses.push(status)
    },
    reserveRunGeneration: () => 1,
  })
  return {
    coordinator,
    startedStatuses,
    startedInputs,
    setActive: (value: boolean) => { active = value },
  }
}

function makeInput(overrides: Partial<AgentDeferredQueueMessageInput> = {}): AgentDeferredQueueMessageInput {
  return {
    sessionId: 'queue-test-session',
    channelId: 'channel-1',
    userMessage: '普通消息',
    queueMessageId: 'msg-1',
    ...overrides,
  }
}

describe('AgentQueueCoordinator 内部隐藏回合', () => {
  test('Given 内部隐藏回合 When 排队后再启动 Then snapshot 不暴露且 started 携带 internal 标记', async () => {
    const harness = createHarness(true)
    harness.coordinator.enqueue(makeInput({
      userMessage: '[协同看板自动唤醒] 请继续调度',
      queueMessageId: 'collab-wake-1',
      internalTurn: { kind: 'collaboration_wake', label: '协同看板自动唤醒' },
    }))

    // 排队中的内部回合不会出现在 renderer 可恢复/可编辑的队列快照里。
    expect(harness.coordinator.snapshot('queue-test-session')).toEqual([])
    expect(harness.coordinator.hasPending('queue-test-session')).toBe(true)

    harness.setActive(false)
    harness.coordinator.onTargetAvailable('queue-test-session')
    await new Promise((resolve) => { setTimeout(resolve, 0) })

    expect(harness.startedStatuses).toHaveLength(1)
    expect(harness.startedStatuses[0]?.internal).toBe(true)
    expect(harness.startedStatuses[0]?.userMessage).toContain('协同看板自动唤醒')
    expect(harness.startedInputs[0]?.internalTurn?.kind).toBe('collaboration_wake')
  })

  test('Given 普通用户排队消息 When snapshot 与启动 Then 仍可见且不带 internal 标记', async () => {
    const harness = createHarness(true)
    harness.coordinator.enqueue(makeInput())

    const snapshot = harness.coordinator.snapshot('queue-test-session')
    expect(snapshot).toHaveLength(1)
    expect(snapshot[0]?.input.userMessage).toBe('普通消息')

    harness.setActive(false)
    harness.coordinator.onTargetAvailable('queue-test-session')
    await new Promise((resolve) => { setTimeout(resolve, 0) })

    expect(harness.startedStatuses[0]?.internal).toBeUndefined()
    expect(harness.startedInputs[0]?.internalTurn).toBeUndefined()
  })
})
