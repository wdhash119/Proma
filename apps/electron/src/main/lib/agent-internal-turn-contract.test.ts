import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { shouldAppendOptimisticQueuedUserMessage } from '../../renderer/lib/agent-message-queue'

const appRoot = join(import.meta.dir, '../../..')
const read = (relativePath: string): string => readFileSync(join(appRoot, relativePath), 'utf8')

describe('协同自动唤醒内部隐藏回合接线契约', () => {
  test('Given 内部回合元信息 When 协调器唤醒入队 Then 携带 internalTurn 且不再依赖 queueMessageId 前缀规避毕业', () => {
    const service = read('src/main/lib/agent-service.ts')
    expect(service).toContain("internalTurn: { kind: 'collaboration_wake'")
    expect(service).not.toContain("startsWith('collab-wake-')")
    expect(service).toContain('const isInternalTurn = input.internalTurn !== undefined')
  })

  test('Given 内部回合 When orchestrator 处理 Then 跳过用户消息持久化与自动标题生成', () => {
    const orchestrator = read('src/main/lib/agent-orchestrator.ts')
    expect(orchestrator).toContain('!internalTurn && shouldPersistInitialUserMessage')
    // 现状：内部回合与记忆梦境模式都跳过自动标题生成。
    expect(orchestrator).toContain('if (titleGenerationStarted || internalTurn || isRestrictedMaintenanceMode) return')
    expect(orchestrator).toContain('retryOfErrorUuid, internalTurn } = input')
  })

  test('Given renderer IPC 入口 When 提交消息 Then 显式剥离 internalTurn 防止伪造隐藏回合', () => {
    const ipc = read('src/main/ipc.ts')
    expect(ipc).toContain('internalTurn: _ignoredInternalTurn')
    // SEND_MESSAGE 与 SUBMIT_OR_ENQUEUE_MESSAGE 两个入口都必须剥离。
    expect(ipc.match(/internalTurn: _ignoredInternalTurn/g)?.length ?? 0).toBeGreaterThanOrEqual(2)
  })

  test('Given 队列 started 状态 When 判断是否追加乐观用户消息 Then 内部回合不追加、普通消息追加', () => {
    expect(shouldAppendOptimisticQueuedUserMessage({ internal: true })).toBe(false)
    expect(shouldAppendOptimisticQueuedUserMessage({})).toBe(true)
    expect(shouldAppendOptimisticQueuedUserMessage({ internal: false })).toBe(true)

    const listener = read('src/renderer/hooks/useGlobalAgentListeners.ts')
    expect(listener).toContain('shouldAppendOptimisticQueuedUserMessage(status)')
  })

  test('Given 队列快照类型 When 检查 Then 排队项从 snapshot 中过滤内部回合并标注 started 状态', () => {
    const coordinator = read('src/main/lib/agent-queue-coordinator.ts')
    expect(coordinator).toContain('entry.input.internalTurn === undefined')
    expect(coordinator).toContain('...(entry.input.internalTurn ? { internal: true } : {})')
  })
})
