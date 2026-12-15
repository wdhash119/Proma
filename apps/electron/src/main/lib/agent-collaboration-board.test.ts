import { afterEach, describe, expect, test } from 'bun:test'
import { normalizeDelegationPolicy, resolveAgentExecutionMode } from '@proma/shared'
import {
  clearCollaborationBoard,
  createCollaborationBoardTasks,
  getCollaborationBoard,
  postCollaborationBoardMessage,
  updateCollaborationBoardTask,
} from './agent-collaboration-board'
import { buildDelegationPrompt } from './agent-collaboration-utils'
import {
  isVerifierAgentName,
  resolveVerifierDelegationTarget,
  type DelegationChannelView,
} from './delegation-target'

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
      verifierChannelId: 'ch-v',
      verifierModelId: 'gpt-5-codex',
    })
    expect(autoMode).toEqual({
      executionMode: 'collaboration',
      mode: 'default',
      maxConcurrent: 6,
      verifierChannelId: 'ch-v',
      verifierModelId: 'gpt-5-codex',
    })
    expect(resolveAgentExecutionMode(autoMode)).toBe('collaboration')
    expect(normalizeDelegationPolicy({ mode: 'default' })).toBeUndefined()

    // 独立验证模型解析与 verifier 命名识别
    expect(isVerifierAgentName('verifier')).toBe(true)
    expect(isVerifierAgentName('@verifier-ui')).toBe(true)
    expect(isVerifierAgentName('worker-api')).toBe(false)

    const channels: DelegationChannelView[] = [
      {
        id: 'ch-main',
        name: 'Claude',
        provider: 'anthropic',
        enabled: true,
        models: [{ id: 'claude-sonnet-4-5', name: 'Sonnet', enabled: true }],
      },
      {
        id: 'ch-v',
        name: 'OpenAI',
        provider: 'openai',
        enabled: true,
        models: [{ id: 'gpt-5-codex', name: 'GPT-5 Codex', enabled: true }],
      },
    ]
    const resolvedVerifier = resolveVerifierDelegationTarget(autoMode, 'ch-main', channels)
    expect(resolvedVerifier.target).toEqual({
      channelId: 'ch-v',
      channelName: 'OpenAI',
      provider: 'openai',
      modelId: 'gpt-5-codex',
      crossChannel: true,
    })
    const missingVerifier = resolveVerifierDelegationTarget(
      { executionMode: 'collaboration', mode: 'inherit', verifierChannelId: 'ch-v', verifierModelId: 'gone' },
      'ch-main',
      channels,
    )
    expect(missingVerifier.target).toBeUndefined()
    expect(missingVerifier.fallback).toEqual({
      reason: 'model-unavailable',
      channelId: 'ch-v',
      modelId: 'gone',
    })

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
      { title: '实现后端接口', assignee: 'worker-api', ownedScope: 'src/api/*' },
      { title: '验收全部改动', assignee: 'verifier', ownedScope: 'tests/*' },
    ])
    expect(created).toHaveLength(2)
    expect(created[0]?.id).toBe('T-1')
    expect(created[0]?.ownedScope).toBe('src/api/*')
    expect(created[1]?.id).toBe('T-2')
    expect(board.tasks[0]?.status).toBe('todo')
    expect((board.messages ?? []).length).toBeGreaterThanOrEqual(1)

    const posted = postCollaborationBoardMessage(SESSION_ID, {
      author: 'worker-api',
      content: '接口契约已对齐，准备进入实现',
      mentions: ['@verifier', 'coordinator'],
      taskId: 'T-1',
    })
    expect(posted.message.mentions).toEqual(['verifier', 'coordinator'])
    expect(posted.board.messages?.some((m) => m.id === posted.message.id)).toBe(true)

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
    const latestBoard = getCollaborationBoard(SESSION_ID)
    expect(latestBoard.tasks[0]?.status).toBe('done')
    expect((latestBoard.messages ?? []).length).toBeGreaterThanOrEqual(4)
  })

  test('buildDelegationPrompt 正确注入协同看板归属边界、公共动态与深研阶段指令', () => {
    const collabPrompt = buildDelegationPrompt({
      parentSessionId: SESSION_ID,
      delegationId: 'del-1',
      role: 'implement',
      task: '实现接口',
      agentName: 'worker-api',
      boardEnabled: true,
      boardTaskId: 'T-1',
      boardOwnedScope: 'src/api/*',
      boardSnapshotText: '- T-1 [in_progress] (@worker-api) {src/api/*}: 实现接口',
      boardMessagesText: '- M-1 @coordinator → @all: 拆分 2 项任务',
    })
    expect(collabPrompt).toContain('具名：worker-api')
    expect(collabPrompt).toContain('你当前认领的共享看板任务 ID 为 `T-1`')
    expect(collabPrompt).toContain('文件/模块归属边界（Ownership）')
    expect(collabPrompt).toContain('`src/api/*`')
    expect(collabPrompt).toContain('### 当前共享协同看板任务')
    expect(collabPrompt).toContain('### 近期共享看板动态')
    expect(collabPrompt).toContain('- T-1 [in_progress] (@worker-api) {src/api/*}: 实现接口')

    const verifierPrompt = buildDelegationPrompt({
      parentSessionId: SESSION_ID,
      delegationId: 'del-v',
      role: 'review',
      task: '核验全部改动',
      agentName: 'verifier',
      boardEnabled: true,
      boardTaskId: 'T-2',
    })
    expect(verifierPrompt).toContain('独立验证者职责')
    expect(verifierPrompt).toContain('board_post_message')

    const challengePrompt = buildDelegationPrompt({
      parentSessionId: SESSION_ID,
      delegationId: 'del-2',
      role: 'review',
      task: '审查实现是否存在缺陷',
      agentName: 'critic',
      pipelineStage: 'challenge',
      pipelineTrack: 'deep_investigator',
      pipelineRound: 2,
    })
    expect(challengePrompt).toContain('## 深研流水线（Boost）：对抗质疑（challenge · 第 2 轮）')
    expect(challengePrompt).toContain('DeepInvestigator（深度根因排查）')
    expect(challengePrompt).toContain('严禁直接修改业务代码')
    expect(challengePrompt).toContain('用户原样需求')
    expect(challengePrompt).toContain('上下文隔离')
  })
})
