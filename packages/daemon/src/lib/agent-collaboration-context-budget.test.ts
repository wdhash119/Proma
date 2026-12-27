import { afterEach, describe, expect, test } from 'bun:test'
import { clearCollaborationBoard, createCollaborationBoardTasks, postCollaborationBoardMessage, updateCollaborationBoardTask } from './agent-collaboration-board'
import { buildCollaborationBoardFeedback, buildCompactDelegationView, buildDelegationBoardTaskPatch, buildPiCollaborationBoardTools, resetCoordinatorBoardMessageCursor } from './agent-collaboration-tools'
import { buildDelegationPrompt } from './agent-collaboration-utils'

interface LegacyToolStub {
  name: string
  execute: (toolCallId: string, params: unknown) => Promise<{ content: Array<{ text: string }> }>
}

import type { KernelToolDefinition } from '@proma/agent-kernel'

function asLegacyTools(tools: readonly KernelToolDefinition[]): LegacyToolStub[] {
  return tools.map((tool) => ({
    name: tool.name,
    execute: async (toolCallId, params) => (
      await tool.execute(params as never, { toolCallId }) as { content: Array<{ text: string }> }
    ),
  }))
}

const TEST_SESSION = 'test-collab-context-budget-session'

afterEach(() => {
  clearCollaborationBoard(TEST_SESSION)
  resetCoordinatorBoardMessageCursor(TEST_SESSION)
})

describe('协同模式上下文负载优化', () => {
  test('Given 长结果委派 When 生成轻量视图 Then 列表态不含正文、首次交付仅截断预览、重复等待标记已交付', () => {
    const longResult = 'A'.repeat(20_000)
    const listView = buildCompactDelegationView({
      delegationId: 'del-1', title: 'API 改造', agentName: 'worker-api',
      boardTaskId: 'T-1', role: 'implement', status: 'completed',
      resultSummary: longResult, alreadyDelivered: true,
    }, { includePreview: false })
    expect(listView.resultSummary).toBeUndefined()
    expect(listView.resultPreview).toBeUndefined()
    expect(listView.resultChars).toBe(20_000)
    expect(listView.alreadyDelivered).toBe(true)

    const waitView = buildCompactDelegationView({
      delegationId: 'del-1', title: 'API 改造', agentName: 'worker-api',
      boardTaskId: 'T-1', role: 'implement', status: 'completed', resultSummary: longResult,
    }, { includePreview: true, previewLimit: 1_200 })
    expect(waitView.resultSummary).toBeUndefined()
    expect(waitView.resultTruncated).toBe(true)
    expect(waitView.resultChars).toBe(20_000)
    expect(String(waitView.resultPreview).length).toBeLessThan(1_300)
  })

  test('Given 共享看板连续反馈 When 多次调用 Then 按游标增量返回新消息且省略任务冗长描述', () => {
    createCollaborationBoardTasks(TEST_SESSION, [{
      title: '实现后端接口', description: '很长的任务详细描述'.repeat(50),
      ownedScope: 'src/api.ts', assignee: 'worker-api', notes: '长备注'.repeat(200),
    }], 'coordinator')
    postCollaborationBoardMessage(TEST_SESSION, {
      author: 'worker-api', kind: 'finding', content: '第一条重要发现', mentions: ['coordinator'],
    })
    const first = buildCollaborationBoardFeedback(TEST_SESSION) as {
      tasks: Array<Record<string, unknown>>
      newMessages?: Array<{ content: string }>
    }
    expect(first.tasks).toHaveLength(1)
    expect(first.tasks[0]?.description).toBeUndefined()
    expect(String(first.tasks[0]?.notes ?? '').length).toBeLessThan(350)
    expect(first.newMessages?.some((m) => m.content === '第一条重要发现')).toBe(true)

    const second = buildCollaborationBoardFeedback(TEST_SESSION) as { newMessages?: unknown[] }
    expect(second.newMessages).toBeUndefined()

    postCollaborationBoardMessage(TEST_SESSION, {
      author: 'verifier-1', kind: 'info', content: '第二条验证结论',
    })
    const third = buildCollaborationBoardFeedback(TEST_SESSION) as { newMessages?: Array<{ content: string }> }
    expect(third.newMessages).toHaveLength(1)
    expect(third.newMessages?.[0]?.content).toBe('第二条验证结论')
  })

  test('Given 看板 MCP 工具 When 写操作与分页读取 Then 不回传全量 board 且默认省略 done 任务描述', async () => {
    const tools = asLegacyTools(buildPiCollaborationBoardTools({
      boardSessionId: TEST_SESSION, actorName: 'coordinator', allowCreate: true,
    }))
    const byName = new Map(tools.map((t) => [t.name, t]))

    const createdRes = JSON.parse((await byName.get('mcp__collaboration__board_create_tasks')!.execute('c1', {
      tasks: [
        { title: '任务A', description: '详细说明A', assignee: 'worker-1' },
        { title: '任务B', description: '详细说明B', assignee: 'worker-2' },
      ],
    })).content[0]!.text)
    expect(createdRes.board).toBeUndefined()
    expect(createdRes.created).toHaveLength(2)

    const updatedRes = JSON.parse((await byName.get('mcp__collaboration__board_update_task')!.execute('c2', {
      taskId: 'T-1', status: 'done',
    })).content[0]!.text)
    expect(updatedRes.board).toBeUndefined()
    expect(updatedRes.task.status).toBe('done')

    const postedRes = JSON.parse((await byName.get('mcp__collaboration__board_post_message')!.execute('c3', {
      content: '同步一条消息',
    })).content[0]!.text)
    expect(postedRes.board).toBeUndefined()
    expect(postedRes.message.content).toBe('同步一条消息')

    const getRes = JSON.parse((await byName.get('mcp__collaboration__board_get')!.execute('c4', { messageLimit: 2 })).content[0]!.text)
    expect(getRes.messages.length).toBeLessThanOrEqual(2)
    expect(getRes.tasks.find((t: { id: string }) => t.id === 'T-1').description).toBeUndefined()
    expect(getRes.tasks.find((t: { id: string }) => t.id === 'T-2').description).toBe('详细说明B')
  })

  test('Given 协同看板工具 When 非协调器更新任务 Then 强制执行归属与角色状态迁移约束', async () => {
    createCollaborationBoardTasks(TEST_SESSION, [
      { title: '任务A', assignee: 'worker-1' },
      { title: '任务B', assignee: 'worker-2' },
    ])

    const workerTools = asLegacyTools(buildPiCollaborationBoardTools({
      boardSessionId: TEST_SESSION, actorName: 'worker-1', actorRole: 'worker', allowCreate: false,
    }))
    expect(workerTools.some((t) => t.name === 'mcp__collaboration__board_create_tasks')).toBe(false)
    const workerUpdate = workerTools.find((t) => t.name === 'mcp__collaboration__board_update_task')!
    await expect(workerUpdate.execute('w1', { taskId: 'T-2', status: 'in_review' })).rejects.toThrow('无权更新')
    await expect(workerUpdate.execute('w2', { taskId: 'T-1', status: 'in_progress', assignee: 'worker-2' })).rejects.toThrow('无权修改')
    await expect(workerUpdate.execute('w3', { taskId: 'T-1', status: 'done' })).rejects.toThrow('done')
    const reviewed = JSON.parse((await workerUpdate.execute('w4', { taskId: 'T-1', status: 'in_review', notes: '自测完成' })).content[0]!.text)
    expect(reviewed.task.status).toBe('in_review')
    expect(reviewed.task.assignee).toBe('worker-1')

    const verifierTools = asLegacyTools(buildPiCollaborationBoardTools({
      boardSessionId: TEST_SESSION, actorName: 'verifier', actorRole: 'verifier', allowCreate: false,
    }))
    const verifierUpdate = verifierTools.find((t) => t.name === 'mcp__collaboration__board_update_task')!
    await expect(verifierUpdate.execute('v1', { taskId: 'T-2', status: 'done' })).rejects.toThrow('仅 in_review')
    await expect(verifierUpdate.execute('v2', { taskId: 'T-1', status: 'done', assignee: 'verifier' })).rejects.toThrow('无权修改')
    await expect(verifierUpdate.execute('v3', { taskId: 'T-1', status: 'in_progress' })).rejects.toThrow('done')
    const done = JSON.parse((await verifierUpdate.execute('v4', { taskId: 'T-1', status: 'done', notes: '独立核验通过' })).content[0]!.text)
    expect(done.task.status).toBe('done')
    expect(done.task.assignee).toBe('worker-1')
  })

  test('Given 协同模式委派 verifier When 生成看板任务补丁 Then 只绑定 delegationId 并保留 in_review 与负责人', () => {
    createCollaborationBoardTasks(TEST_SESSION, [{ title: '实现接口', assignee: 'worker-api' }])
    updateCollaborationBoardTask(TEST_SESSION, 'T-1', { status: 'in_review', notes: '待验收' }, 'worker-api')

    const verifierPatch = buildDelegationBoardTaskPatch({ isVerifier: true, agentName: 'verifier', delegationId: 'del-v' })
    expect(verifierPatch).toEqual({ delegationId: 'del-v' })
    const afterVerifier = updateCollaborationBoardTask(TEST_SESSION, 'T-1', verifierPatch, 'coordinator')
    expect(afterVerifier.task.status).toBe('in_review')
    expect(afterVerifier.task.assignee).toBe('worker-api')
    expect(afterVerifier.task.delegationId).toBe('del-v')

    const workerPatch = buildDelegationBoardTaskPatch({ isVerifier: false, agentName: 'worker-api', delegationId: 'del-w' })
    expect(workerPatch).toEqual({ status: 'in_progress', assignee: 'worker-api', delegationId: 'del-w' })
  })

  test('Given 默认委派提示词 When 构建子任务提示 Then 包含精炼结构化输出约束', () => {
    const prompt = buildDelegationPrompt({
      parentSessionId: 'p1', delegationId: 'd1', role: 'implement', task: '修复测试',
    })
    expect(prompt).toContain('精炼结构化')
    expect(prompt).toContain('不要在最终回复中粘贴大段完整源码或冗长原始日志')
  })
})
