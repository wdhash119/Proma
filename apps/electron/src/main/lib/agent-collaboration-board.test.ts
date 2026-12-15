import { afterEach, describe, expect, test } from 'bun:test'
import { normalizeDelegationPolicy, resolveAgentExecutionMode } from '@proma/shared'
import {
  clearCollaborationBoard,
  createCollaborationBoardTasks,
  getCollaborationBoard,
  updateCollaborationBoardTask,
} from './agent-collaboration-board'

const SESSION_ID = 'board-unit-test-session'

afterEach(() => {
  clearCollaborationBoard(SESSION_ID)
})

describe('执行模式策略规范化与解析', () => {
  test('无策略解析为 standard，历史无 executionMode 兼容解析为 delegation', () => {
    expect(resolveAgentExecutionMode(undefined)).toBe('standard')
    expect(resolveAgentExecutionMode(null)).toBe('standard')
    expect(resolveAgentExecutionMode({ mode: 'inherit' })).toBe('delegation')
    expect(normalizeDelegationPolicy({ mode: 'inherit' })).toEqual({
      executionMode: 'delegation',
      mode: 'inherit',
    })
  })

  test('collaboration 与 deep_research 策略正确保留并通过 normalizeDelegationPolicy', () => {
    const collab = normalizeDelegationPolicy({
      executionMode: 'collaboration',
      mode: 'inherit',
      maxConcurrent: 4,
    })
    expect(collab).toEqual({
      executionMode: 'collaboration',
      mode: 'inherit',
      maxConcurrent: 4,
    })
    expect(resolveAgentExecutionMode(collab)).toBe('collaboration')

    const autoMode = normalizeDelegationPolicy({
      executionMode: 'collaboration',
      mode: 'default',
      maxConcurrent: 6,
    })
    expect(autoMode).toEqual({
      executionMode: 'collaboration',
      mode: 'default',
      maxConcurrent: 6,
    })
    expect(resolveAgentExecutionMode(autoMode)).toBe('collaboration')
    expect(normalizeDelegationPolicy({ mode: 'default' })).toBeUndefined()

    const deep = normalizeDelegationPolicy({
      executionMode: 'deep_research',
      mode: 'specified',
      channelId: 'ch-1',
      modelId: 'm-1',
      thinkingLevel: 'high',
    })
    expect(deep).toEqual({
      executionMode: 'deep_research',
      mode: 'specified',
      channelId: 'ch-1',
      modelId: 'm-1',
      thinkingLevel: 'high',
    })
    expect(resolveAgentExecutionMode(deep)).toBe('deep_research')
  })
})

describe('协作模式共享实时看板', () => {
  test('协调器创建任务后，具名工作 Agent 与 verifier 可按 ID 实时更新状态与备注', () => {
    const empty = getCollaborationBoard(SESSION_ID)
    expect(empty.tasks).toHaveLength(0)

    const { board, created } = createCollaborationBoardTasks(SESSION_ID, [
      { title: '实现后端接口', assignee: 'worker-api' },
      { title: '验收全部改动', assignee: 'verifier' },
    ])
    expect(created).toHaveLength(2)
    expect(created[0]?.id).toBe('T-1')
    expect(created[1]?.id).toBe('T-2')
    expect(board.tasks[0]?.status).toBe('todo')

    const afterWorker = updateCollaborationBoardTask(
      SESSION_ID,
      'T-1',
      { status: 'in_review', notes: '已完成接口并通过单测' },
      'worker-api',
    )
    expect(afterWorker.task.status).toBe('in_review')
    expect(afterWorker.task.updatedBy).toBe('worker-api')

    const afterVerifier = updateCollaborationBoardTask(
      SESSION_ID,
      'T-1',
      { status: 'done', notes: '独立核验通过，无回归' },
      'verifier',
    )
    expect(afterVerifier.task.status).toBe('done')
    expect(afterVerifier.task.updatedBy).toBe('verifier')
    expect(getCollaborationBoard(SESSION_ID).tasks[0]?.status).toBe('done')
  })
})
