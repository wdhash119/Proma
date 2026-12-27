import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { normalizeDelegationPolicy, resolveAgentExecutionMode, resolveVerifierConcurrencyCap } from '@proma/shared'
import { getAgentSessionCollaborationBoardPath } from './config-paths'
import {
  clearCollaborationBoard,
  createCollaborationBoardTasks,
  drainPendingCollaborationBoardWakeEvents,
  evictCollaborationBoardCache,
  flushCollaborationBoardPersistenceSync,
  getCollaborationBoard,
  hasActiveCollaborationBoardWakeListeners,
  peekPendingCollaborationBoardWakeEvents,
  postCollaborationBoardMessage,
  registerCollaborationBoardIdleWakeObserver,
  subscribeCollaborationBoardEvents,
  updateCollaborationBoardTask,
  type CollaborationBoardWakeEvent,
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
      verifierThinkingLevel: 'xhigh',
      verifierMaxConcurrent: 3,
    })
    expect(autoMode).toEqual({
      executionMode: 'collaboration',
      mode: 'default',
      maxConcurrent: 6,
      verifierChannelId: 'ch-v',
      verifierModelId: 'gpt-5-codex',
      verifierThinkingLevel: 'xhigh',
      verifierMaxConcurrent: 3,
    })
    expect(resolveVerifierConcurrencyCap(autoMode, 50)).toBe(3)
    expect(resolveVerifierConcurrencyCap(undefined, 50)).toBe(50)
    expect(resolveAgentExecutionMode(autoMode)).toBe('collaboration')
    // 非协同模式丢弃 verifierThinkingLevel 与 verifierMaxConcurrent
    const nonCollab = normalizeDelegationPolicy({
      executionMode: 'delegation',
      mode: 'inherit',
      verifierThinkingLevel: 'high',
      verifierMaxConcurrent: 4,
    })
    expect(nonCollab?.verifierThinkingLevel).toBeUndefined()
    expect(nonCollab?.verifierMaxConcurrent).toBeUndefined()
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
  test('超长任务标题/备注/动态会被截断到上限，避免上下文与持久化膨胀', () => {
    const { created } = createCollaborationBoardTasks(SESSION_ID, [{
      title: 'T'.repeat(1_000), assignee: 'worker-x', notes: 'N'.repeat(10_000),
    }])
    expect(created[0]?.title.length).toBeLessThanOrEqual(300)
    expect(created[0]?.notes?.length).toBeLessThanOrEqual(4_000)

    const posted = postCollaborationBoardMessage(SESSION_ID, { author: 'worker-x', content: 'M'.repeat(10_000) })
    expect(posted.message.content.length).toBeLessThanOrEqual(4_000)

    const updated = updateCollaborationBoardTask(
      SESSION_ID,
      created[0]!.id,
      { title: 'X'.repeat(1_000), notes: 'Y'.repeat(10_000) },
      'coordinator',
    )
    expect(updated.task.title.length).toBeLessThanOrEqual(300)
    expect(updated.task.notes?.length).toBeLessThanOrEqual(4_000)
  })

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

  test('看板事件订阅在 worker 汇报 finding/decision_needed/@coordinator 与 in_review/blocked 时触发唤醒，忽略协调器自发消息', () => {
    const events: CollaborationBoardWakeEvent[] = []
    const unsub = subscribeCollaborationBoardEvents(SESSION_ID, (ev) => {
      events.push(ev)
    })

    createCollaborationBoardTasks(SESSION_ID, [
      { title: '模块 A', assignee: 'worker-a', ownedScope: 'src/a/*' },
      { title: '模块 B', assignee: 'worker-b', ownedScope: 'src/b/*' },
    ])
    // 协调器建任务与自发 directive 不应唤醒自己
    postCollaborationBoardMessage(SESSION_ID, {
      author: 'coordinator',
      content: '请优先处理接口变更',
      mentions: ['worker-a'],
      kind: 'directive',
      taskId: 'T-1',
    })
    // worker 普通 info 且未 @coordinator 不触发唤醒
    postCollaborationBoardMessage(SESSION_ID, {
      author: 'worker-a',
      content: '正在阅读现有实现',
      kind: 'info',
      taskId: 'T-1',
    })
    expect(events).toHaveLength(0)

    // worker 汇报 finding 立即触发唤醒
    postCollaborationBoardMessage(SESSION_ID, {
      author: 'worker-a',
      content: '发现公共类型定义与预期不一致，将影响 worker-b',
      kind: 'finding',
      mentions: ['coordinator', 'worker-b'],
      taskId: 'T-1',
    })
    expect(events).toHaveLength(1)
    expect(events[0]?.type).toBe('message')
    expect(events[0]?.message?.kind).toBe('finding')

    // worker 汇报 decision_needed 立即触发唤醒
    postCollaborationBoardMessage(SESSION_ID, {
      author: 'worker-b',
      content: '需要决定是否保留旧字段兼容',
      kind: 'decision_needed',
      taskId: 'T-2',
    })
    expect(events).toHaveLength(2)
    expect(events[1]?.message?.kind).toBe('decision_needed')

    // 任务状态进入 in_review / blocked 触发唤醒，供主模型流式派发 verifier 或及时介入
    updateCollaborationBoardTask(SESSION_ID, 'T-1', { status: 'in_review', notes: '待核验' }, 'worker-a')
    updateCollaborationBoardTask(SESSION_ID, 'T-2', { status: 'blocked', notes: '等待决策' }, 'worker-b')
    expect(events).toHaveLength(4)
    expect(events[2]?.type).toBe('task_status')
    expect(events[2]?.taskStatus).toBe('in_review')
    expect(events[3]?.type).toBe('task_status')
    expect(events[3]?.taskStatus).toBe('blocked')

    // 取消订阅后不再收到实时回调，但事件会落入待消费队列供中断恢复后消费
    unsub()
    expect(hasActiveCollaborationBoardWakeListeners(SESSION_ID)).toBe(false)
    postCollaborationBoardMessage(SESSION_ID, {
      author: 'worker-a',
      content: '补充发现',
      kind: 'finding',
      taskId: 'T-1',
    })
    expect(events).toHaveLength(4)
    expect(peekPendingCollaborationBoardWakeEvents(SESSION_ID)).toHaveLength(1)
    expect(drainPendingCollaborationBoardWakeEvents(SESSION_ID)[0]?.message?.content).toBe('补充发现')
    expect(peekPendingCollaborationBoardWakeEvents(SESSION_ID)).toHaveLength(0)
  })

  test('协调器中断期间（无活跃监听器）worker/verifier 汇报会缓存并通知空闲唤醒观察者，verifier 标记 done 也触发唤醒', () => {
    const idleObserved: CollaborationBoardWakeEvent[] = []
    const unsubIdle = registerCollaborationBoardIdleWakeObserver((ev) => {
      if (ev.sessionId === SESSION_ID) idleObserved.push(ev)
    })

    try {
      createCollaborationBoardTasks(SESSION_ID, [
        { title: '接口重构', assignee: 'worker-api', ownedScope: 'src/api/*' },
      ])

      // 协调器此时未监听（模拟上下文压缩或中断期间），worker 发布 finding、verifier 标记 done
      postCollaborationBoardMessage(SESSION_ID, {
        author: 'worker-api',
        content: '发现旧接口存在并发竞态，已同步修复',
        kind: 'finding',
        mentions: ['coordinator'],
        taskId: 'T-1',
      })
      updateCollaborationBoardTask(SESSION_ID, 'T-1', { status: 'done', notes: '测试全部通过' }, 'verifier')
      // 协调器自己标记 done 不应产生自唤醒
      updateCollaborationBoardTask(SESSION_ID, 'T-1', { status: 'in_progress' }, 'coordinator')
      updateCollaborationBoardTask(SESSION_ID, 'T-1', { status: 'done' }, 'coordinator')

      expect(idleObserved).toHaveLength(2)
      expect(idleObserved[0]?.type).toBe('message')
      expect(idleObserved[1]?.type).toBe('task_status')
      expect(idleObserved[1]?.taskStatus).toBe('done')
      expect(idleObserved[1]?.author).toBe('verifier')

      const drained = drainPendingCollaborationBoardWakeEvents(SESSION_ID)
      expect(drained).toHaveLength(2)
      expect(drained[0]?.author).toBe('worker-api')
      expect(drained[1]?.author).toBe('verifier')
      expect(drainPendingCollaborationBoardWakeEvents(SESSION_ID)).toHaveLength(0)
    } finally {
      unsubIdle()
    }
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
    expect(collabPrompt).toContain('kind: "finding"')
    expect(collabPrompt).toContain('[来自协调器的实时指令]')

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

  test('进程重启后从磁盘自动恢复协同看板任务、动态与自增 ID 计数器，且可直接更新任务', () => {
    createCollaborationBoardTasks(SESSION_ID, [
      { title: '实现内核调度', assignee: 'worker-core', ownedScope: 'src/core/*' },
      { title: '补齐单测', assignee: 'worker-test', ownedScope: 'src/core/*.test.ts' },
    ])
    postCollaborationBoardMessage(SESSION_ID, {
      author: 'worker-core',
      kind: 'finding',
      mentions: ['coordinator'],
      taskId: 'T-1',
      content: '已完成核心调度器改动',
    })
    updateCollaborationBoardTask(SESSION_ID, 'T-1', { status: 'in_review', notes: '待核验' }, 'worker-core')

    // 模拟 Proma 更新重启：清空所有内存态
    evictCollaborationBoardCache(SESSION_ID)

    // 1) 重启后直接读取，应完整恢复任务与动态
    const restored = getCollaborationBoard(SESSION_ID)
    expect(restored.tasks).toHaveLength(2)
    expect(restored.tasks[0]?.status).toBe('in_review')
    expect(restored.tasks[0]?.notes).toBe('待核验')
    expect(restored.messages?.some((m) => m.content === '已完成核心调度器改动')).toBe(true)

    // 2) 重启后直接更新任务（未先调用 getCollaborationBoard）也应命中磁盘恢复并持久化
    evictCollaborationBoardCache(SESSION_ID)
    const updated = updateCollaborationBoardTask(SESSION_ID, 'T-1', { status: 'done', notes: '验证通过' }, 'verifier')
    expect(updated.task.status).toBe('done')

    // 3) 再次模拟重启并创建新任务/动态，ID 计数器应顺延而非从 T-1/M-1 冲突
    evictCollaborationBoardCache(SESSION_ID)
    const { created } = createCollaborationBoardTasks(SESSION_ID, [
      { title: '更新文档', assignee: 'worker-docs' },
    ])
    expect(created[0]?.id).toBe('T-3')
    const afterAll = getCollaborationBoard(SESSION_ID)
    expect(afterAll.tasks.map((t) => t.id)).toEqual(['T-1', 'T-2', 'T-3'])
    expect(afterAll.tasks[0]?.status).toBe('done')
    const msgIds = (afterAll.messages ?? []).map((m) => m.id)
    expect(new Set(msgIds).size).toBe(msgIds.length)

    // 4) 清理会话看板后，重启应为空看板
    clearCollaborationBoard(SESSION_ID)
    evictCollaborationBoardCache(SESSION_ID)
    expect(getCollaborationBoard(SESSION_ID).tasks).toHaveLength(0)
  })

  test('高频动态发布合批防抖：窗口内不写盘，定时窗口后一次性写入全部消息', async () => {
    createCollaborationBoardTasks(SESSION_ID, [{ title: '基线任务', assignee: 'worker-1' }])
    const boardPath = getAgentSessionCollaborationBoardPath(SESSION_ID)
    for (let i = 0; i < 10; i++) {
      postCollaborationBoardMessage(SESSION_ID, { author: 'worker-1', content: `批量消息-${i}` })
    }

    // 防抖窗口内读磁盘：只有创建任务时的同步写入，不包含新动态。
    const immediate = readFileSync(boardPath, 'utf8')
    expect(immediate).not.toContain('批量消息-9')

    await new Promise((resolve) => { setTimeout(resolve, 230) })
    const flushed = readFileSync(boardPath, 'utf8')
    expect(flushed).toContain('批量消息-0')
    expect(flushed).toContain('批量消息-9')
  })

  test('任务状态变更立即同步落盘，不走防抖', () => {
    createCollaborationBoardTasks(SESSION_ID, [{ title: '实现', assignee: 'worker-1' }])
    updateCollaborationBoardTask(SESSION_ID, 'T-1', { status: 'in_progress' }, 'worker-1')

    const immediate = readFileSync(getAgentSessionCollaborationBoardPath(SESSION_ID), 'utf8')
    expect(immediate).toContain('"status": "in_progress"')
  })

  test('flushCollaborationBoardPersistenceSync 立即落盘待写变更（退出屏障）', () => {
    createCollaborationBoardTasks(SESSION_ID, [{ title: '实现', assignee: 'worker-1' }])
    postCollaborationBoardMessage(SESSION_ID, { author: 'worker-1', content: '退出前最后一条' })

    flushCollaborationBoardPersistenceSync(SESSION_ID)
    const flushed = readFileSync(getAgentSessionCollaborationBoardPath(SESSION_ID), 'utf8')
    expect(flushed).toContain('退出前最后一条')
  })

  test('clearCollaborationBoard 取消防抖写盘，待写定时器不会复活文件', async () => {
    createCollaborationBoardTasks(SESSION_ID, [{ title: '实现', assignee: 'worker-1' }])
    postCollaborationBoardMessage(SESSION_ID, { author: 'worker-1', content: '待清理动态' })
    const boardPath = getAgentSessionCollaborationBoardPath(SESSION_ID)

    clearCollaborationBoard(SESSION_ID)
    expect(existsSync(boardPath)).toBe(false)
    await new Promise((resolve) => { setTimeout(resolve, 220) })
    expect(existsSync(boardPath)).toBe(false)
  })
})
