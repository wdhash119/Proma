import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { electronMockState, reclaimEnvMocks, resetEnvMocks } from './test-support/env-mocks'

reclaimEnvMocks()

type CollabToolsModule = typeof import('./agent-collaboration-tools')
type RegistryModule = typeof import('./agent-headless-runner-registry')
type SessionMgrModule = typeof import('./agent-session-manager')
type ConfigPathsModule = typeof import('./config-paths')
type ChannelMgrModule = typeof import('./channel-manager')

let buildPiCollaborationTools: CollabToolsModule['buildPiCollaborationTools']
let yieldActiveDelegationWaiters: CollabToolsModule['yieldActiveDelegationWaiters']
let notifyCoordinatorRunEnded: CollabToolsModule['notifyCoordinatorRunEnded']
let notifyCoordinatorRunStarted: CollabToolsModule['notifyCoordinatorRunStarted']
let registerCollaborationEventBus: CollabToolsModule['registerCollaborationEventBus']
let collabBus: import('./agent-event-bus').AgentEventBus
let createCollaborationBoardTasks: typeof import('./agent-collaboration-board').createCollaborationBoardTasks
let updateCollaborationBoardTask: typeof import('./agent-collaboration-board').updateCollaborationBoardTask
let postCollaborationBoardMessage: typeof import('./agent-collaboration-board').postCollaborationBoardMessage
let setHeadlessAgentRunner: RegistryModule['setHeadlessAgentRunner']
let setAgentSteerer: RegistryModule['setAgentSteerer']
let setCoordinatorWaker: RegistryModule['setCoordinatorWaker']
let setSessionActivityChecker: RegistryModule['setSessionActivityChecker']
let createAgentSession: SessionMgrModule['createAgentSession']
let resetConfigDirCacheForTests: ConfigPathsModule['resetConfigDirCacheForTests']
let listChannels: ChannelMgrModule['listChannels']

let tempDir: string
let origHome: string | undefined
let origUserProfile: string | undefined
/** 用例里创建的主会话 ID，用例结束后用于清除尚未触发的唤醒定时器。 */
const createdParentSessionIds: string[] = []

/** 轮询等待条件成立，避免依赖固定时长的 sleep。 */
async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error('waitFor 等待条件超时')
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

type ToolDef = {
  name: string
  execute: (toolCallId: string, params: unknown, signal?: AbortSignal) => Promise<{
    content: Array<{ type: 'text'; text: string }>
    details?: unknown
    isError?: boolean
  }>
}

function getTool(tools: unknown[], name: string): ToolDef {
  const found = (tools as Array<{
    name: string
    execute: (params: unknown, context: { toolCallId: string; signal?: AbortSignal }) => Promise<{
      content: Array<{ type: 'text'; text: string }>
      details?: unknown
      isError?: boolean
    }>
  }>).find((t) => t.name === name)
  if (!found) throw new Error(`Tool not found: ${name}`)
  return {
    name: found.name,
    execute: (toolCallId, params, signal) => found.execute(params, { toolCallId, ...(signal ? { signal } : {}) }),
  }
}

function parseToolPayload(result: { content: Array<{ type: 'text'; text: string }> }): Record<string, unknown> {
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>
}

function getTestChannel(): { channelId: string; modelId?: string } {
  const ch = listChannels()[0]
  if (!ch) throw new Error('Expected default preset channel')
  return { channelId: ch.id, modelId: ch.models[0]?.id }
}

beforeAll(async () => {
  const configPaths = await import('./config-paths')
  resetConfigDirCacheForTests = configPaths.resetConfigDirCacheForTests

  const channelMgr = await import('./channel-manager')
  listChannels = channelMgr.listChannels

  const collab = await import('./agent-collaboration-tools')
  buildPiCollaborationTools = collab.buildPiCollaborationTools
  yieldActiveDelegationWaiters = collab.yieldActiveDelegationWaiters
  notifyCoordinatorRunEnded = collab.notifyCoordinatorRunEnded
  notifyCoordinatorRunStarted = collab.notifyCoordinatorRunStarted
  registerCollaborationEventBus = collab.registerCollaborationEventBus

  const { AgentEventBus } = await import('./agent-event-bus')
  collabBus = new AgentEventBus()
  registerCollaborationEventBus(collabBus)

  const board = await import('./agent-collaboration-board')
  createCollaborationBoardTasks = board.createCollaborationBoardTasks
  updateCollaborationBoardTask = board.updateCollaborationBoardTask
  postCollaborationBoardMessage = board.postCollaborationBoardMessage

  const registry = await import('./agent-headless-runner-registry')
  setHeadlessAgentRunner = registry.setHeadlessAgentRunner
  setAgentSteerer = registry.setAgentSteerer
  setCoordinatorWaker = registry.setCoordinatorWaker
  setSessionActivityChecker = registry.setSessionActivityChecker

  const sessionMgr = await import('./agent-session-manager')
  createAgentSession = sessionMgr.createAgentSession
})

beforeEach(() => {
  origHome = process.env.HOME
  origUserProfile = process.env.USERPROFILE
  tempDir = mkdtempSync(join(tmpdir(), 'proma-async-delegation-test-'))
  process.env.HOME = tempDir
  process.env.USERPROFILE = tempDir
  electronMockState.app.appDataDir = tempDir
  resetConfigDirCacheForTests()
})

afterEach(() => {
  // 停用本用例创建的主会话：清除尚未触发的自动唤醒定时器，避免串扰后续用例。
  for (const sessionId of createdParentSessionIds.splice(0)) {
    notifyCoordinatorRunEnded(sessionId, { stoppedByUser: true })
  }
  // 复位全局注册表，避免上一个用例的 waker/runner 注入继续影响后续用例。
  setCoordinatorWaker(() => false)
  setSessionActivityChecker(() => false)
  setHeadlessAgentRunner(async () => {})
  setAgentSteerer(async () => {})
  if (origHome === undefined) delete process.env.HOME
  else process.env.HOME = origHome
  if (origUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = origUserProfile
  resetConfigDirCacheForTests()
  rmSync(tempDir, { recursive: true, force: true })
  resetEnvMocks()
})

describe('异步委派事件与即时 Steering', () => {
  test('Given 标准模式主会话派发子 Agent When 主会话对话中子 Agent 完成 Then 不打断当前对话并在主会话回合结束后自动唤醒跟进', async () => {
    const { channelId, modelId } = getTestChannel()
    const parent = createAgentSession('主会话', channelId, 'ws-test', modelId)
    createdParentSessionIds.push(parent.id)
    let parentActive = true
    const wakeMessages: Array<{ sessionId: string; message: string }> = []
    let finishChild!: () => void

    setSessionActivityChecker((sessionId) => sessionId === parent.id && parentActive)
    setCoordinatorWaker((req) => {
      wakeMessages.push(req)
      return true
    })
    setHeadlessAgentRunner(async (_input, callbacks) => {
      await new Promise<void>((resolve) => {
        finishChild = () => {
          callbacks.onComplete([
            { id: 'm1', role: 'assistant', content: '子代理已完成调研并产出结论 XYZ', createdAt: Date.now() },
          ])
          resolve()
        }
      })
    })

    const tools = buildPiCollaborationTools({
      sessionId: parent.id,
      channelId,
      modelId,
      workspaceId: 'ws-test',
    })
    const delegateTool = getTool(tools, 'mcp__collaboration__delegate_agent')
    const delegateRes = parseToolPayload(await delegateTool.execute('call-1', {
      title: '调研子任务',
      task: '调研异步委派机制',
    }))
    expect(String(delegateRes.note)).toContain('异步事件')

    // 主会话正在与用户对话（parentActive = true），此时子 Agent 完成
    finishChild()
    await new Promise((resolve) => setTimeout(resolve, 950))
    // 绝不打断主会话当前对话
    expect(wakeMessages.length).toBe(0)

    // 主会话当前与用户的对话回合结束 -> 自动唤醒跟进子代理结果
    parentActive = false
    notifyCoordinatorRunEnded(parent.id, { stoppedByUser: false })
    await waitFor(() => wakeMessages.length === 1)

    expect(wakeMessages.length).toBe(1)
    expect(wakeMessages[0]!.sessionId).toBe(parent.id)
    expect(wakeMessages[0]!.message).toContain('[异步委派事件]')
    expect(wakeMessages[0]!.message).toContain('子代理已完成调研并产出结论 XYZ')
  }, 15_000)

  test('Given 主会话正在 wait_for_delegations When 用户发来新消息触发 yieldActiveDelegationWaiters Then 立即优雅让出且不中断子 Agent，子 Agent 完成后仍自动唤醒', async () => {
    const { channelId, modelId } = getTestChannel()
    const parent = createAgentSession('等待测试主会话', channelId, 'ws-test', modelId)
    createdParentSessionIds.push(parent.id)
    let parentActive = false
    const wakeMessages: Array<{ sessionId: string; message: string }> = []
    let finishChild!: () => void

    setSessionActivityChecker((sessionId) => sessionId === parent.id && parentActive)
    setCoordinatorWaker((req) => {
      wakeMessages.push(req)
      return true
    })
    setHeadlessAgentRunner(async (_input, callbacks) => {
      await new Promise<void>((resolve) => {
        finishChild = () => {
          callbacks.onComplete([
            { id: 'm2', role: 'assistant', content: '后台子代理最终结果 OK', createdAt: Date.now() },
          ])
          resolve()
        }
      })
    })

    const tools = buildPiCollaborationTools({
      sessionId: parent.id,
      channelId,
      modelId,
      workspaceId: 'ws-test',
    })
    const delegateTool = getTool(tools, 'mcp__collaboration__delegate_agent')
    const waitTool = getTool(tools, 'mcp__collaboration__wait_for_delegations')

    const created = parseToolPayload(await delegateTool.execute('call-2', {
      title: '长耗时任务',
      task: '执行后台分析',
    }))
    const delegationId = (created.delegation as { delegationId: string }).delegationId

    // 主会话进入 wait_for_delegations
    const waitPromise = waitTool.execute('wait-1', { delegationIds: [delegationId], timeoutSeconds: 60 })
    await new Promise((resolve) => setTimeout(resolve, 30))

    // 用户发送新消息 -> 优雅让出等待屏障
    const yielded = yieldActiveDelegationWaiters(parent.id)
    expect(yielded).toBe(true)

    const waitPayload = parseToolPayload(await waitPromise)
    expect(waitPayload.status).toBe('yielded_to_user')
    expect(waitPayload.runningCount).toBe(1)

    // 后台子 Agent 未被中断，稍后完成 -> 自动唤醒主会话
    notifyCoordinatorRunStarted(parent.id)
    finishChild()
    await waitFor(() => wakeMessages.length === 1)

    expect(wakeMessages.length).toBe(1)
    expect(wakeMessages[0]!.message).toContain('后台子代理最终结果 OK')
  })

  test('Given 运行中的子 Agent When 协调器调用 steer_delegation Then 默认 interrupt=true 立即转向且支持显式 interrupt=false', async () => {
    const { channelId, modelId } = getTestChannel()
    const parent = createAgentSession('Steering 主会话', channelId, 'ws-test', modelId)
    createdParentSessionIds.push(parent.id)
    const steerCalls: Array<{ sessionId: string; message: string; interrupt?: boolean }> = []
    let finishChild!: () => void

    setAgentSteerer(async (sessionId, message, opts) => {
      steerCalls.push({ sessionId, message, interrupt: opts?.interrupt })
    })
    setHeadlessAgentRunner(async (_input, callbacks) => {
      await new Promise<void>((resolve) => {
        finishChild = () => {
          callbacks.onComplete([])
          resolve()
        }
      })
    })

    const tools = buildPiCollaborationTools({
      sessionId: parent.id,
      channelId,
      modelId,
      workspaceId: 'ws-test',
    })
    const delegateTool = getTool(tools, 'mcp__collaboration__delegate_agent')
    const steerTool = getTool(tools, 'mcp__collaboration__steer_delegation')

    const created = parseToolPayload(await delegateTool.execute('call-3', {
      title: 'Worker A',
      task: '实现功能 A',
    }))
    const delegationId = (created.delegation as { delegationId: string }).delegationId

    // 默认不传 interrupt -> 立即中断转向（interrupt: true）
    const defaultSteer = parseToolPayload(await steerTool.execute('steer-1', {
      delegationId,
      instruction: '改用方案 B 实现',
    }))
    expect(defaultSteer.steered).toBe(true)
    expect(defaultSteer.interrupt).toBe(true)
    expect(steerCalls[0]?.interrupt).toBe(true)
    expect(steerCalls[0]?.message).toContain('改用方案 B 实现')

    // 显式传 interrupt: false -> 平滑模式
    const smoothSteer = parseToolPayload(await steerTool.execute('steer-2', {
      delegationId,
      instruction: '顺便补充单测',
      interrupt: false,
    }))
    expect(smoothSteer.interrupt).toBe(false)
    expect(steerCalls[1]?.interrupt).toBe(false)

    finishChild()
  })

  test('Given 主进程与 KernelAdapter 接线 When 检查契约 Then 具备用户消息让出等待、启动窗口重试与原生即时中断', () => {
    const serviceSource = readFileSync(join(import.meta.dir, 'agent-service.ts'), 'utf8')
    const adapterSource = readFileSync(join(import.meta.dir, 'adapters', 'proma-kernel-adapter.ts'), 'utf8')
    const loopSource = readFileSync(join(import.meta.dir, '../../../../../packages/agent-kernel/src/loop/agent-loop.ts'), 'utf8')

    expect(serviceSource).toContain('yieldDelegationWaitersForUser')
    expect(serviceSource).toContain('interrupt: opts?.interrupt ?? true')

    expect(adapterSource).toContain('if (options?.interrupt) {')
    expect(adapterSource).toContain('session.interrupt(userMessage)')
    expect(loopSource).toContain('interrupt(nextPrompt?: string | KernelUserMessage)')
    expect(loopSource).toContain('this.interruptRequested = true')
  })

  test('Given 抢占式 steering 与 headless 启动窗口 When 检查修复契约 Then 抢占指令进入下一轮 input 且 headless 运行占用启动槽位', () => {
    const serviceSource = readFileSync(join(import.meta.dir, 'agent-service.ts'), 'utf8')
    const adapterSource = readFileSync(join(import.meta.dir, 'adapters', 'proma-kernel-adapter.ts'), 'utf8')
    const loopSource = readFileSync(join(import.meta.dir, '../../../../../packages/agent-kernel/src/loop/agent-loop.ts'), 'utf8')

    // P0：抢占指令由内核 interrupt() 进入下一轮 input 队列，不能只标记中断后丢单。
    expect(adapterSource).toContain('if (options?.interrupt) {')
    expect(adapterSource).toContain('active.interrupting = true')
    expect(adapterSource).toContain('session.interrupt(userMessage)')
    expect(loopSource).toContain('this.pendingInterrupts.push(this.normalizeUserMessage(nextPrompt))')

    // P1：headless（委派 / 外部 Bridge）运行在进入 orchestrator.activeSessions 之前必须占用启动槽位，
    // 使 setAgentSteerer 的启动窗口等待对委派子会话同样生效。
    expect(serviceSource).toContain('startingAgentSessions.add(runInput.sessionId)')
    expect(serviceSource).toContain('releaseHeadlessStart()')
  })

  test('Given 主会话正在 wait_for_delegations When 子 Agent 发出提问阻塞 Then 等待屏障立即返回 blocked_event 并标记已通知', async () => {
    const { channelId, modelId } = getTestChannel()
    const parent = createAgentSession('阻塞事件主会话', channelId, 'ws-test', modelId)
    createdParentSessionIds.push(parent.id)
    let finishChild!: () => void

    setSessionActivityChecker(() => false)
    setCoordinatorWaker(() => true)
    setHeadlessAgentRunner(async (_input, callbacks) => {
      await new Promise<void>((resolve) => {
        finishChild = () => {
          callbacks.onComplete([])
          resolve()
        }
      })
    })

    const tools = buildPiCollaborationTools({
      sessionId: parent.id,
      channelId,
      modelId,
      workspaceId: 'ws-test',
    })
    const delegateTool = getTool(tools, 'mcp__collaboration__delegate_agent')
    const waitTool = getTool(tools, 'mcp__collaboration__wait_for_delegations')

    const created = parseToolPayload(await delegateTool.execute('call-blocked-1', {
      title: '阻塞子任务',
      task: '需要确认方案后才能继续',
    }))
    const delegation = created.delegation as { delegationId: string; childSessionId: string }

    const waitPromise = waitTool.execute('wait-blocked-1', { delegationIds: [delegation.delegationId], timeoutSeconds: 30 })
    await new Promise((resolve) => setTimeout(resolve, 30))

    collabBus.emit(delegation.childSessionId, {
      kind: 'proma_event',
      event: {
        type: 'ask_user_request',
        request: {
          requestId: 'req-blocked-1',
          questions: [{ question: '继续使用方案 A 吗？', options: [{ label: '是' }, { label: '否' }] }],
        },
      },
    } as never)

    const waitPayload = parseToolPayload(await waitPromise)
    expect(waitPayload.status).toBe('blocked_event')
    expect(String(waitPayload.note)).toContain('阻塞')
    const delegations = waitPayload.delegations as Array<{ pendingBlockedEvents?: Array<{ type: string }> }>
    expect(delegations[0]?.pendingBlockedEvents?.[0]?.type).toBe('ask_user')

    // 已交付给协调器的阻塞事件会被标记为已通知：再次等待不会立刻重复返回 blocked_event。
    const secondWait = parseToolPayload(await waitTool.execute('wait-blocked-2', {
      delegationIds: [delegation.delegationId],
      timeoutSeconds: 0.05,
    }))
    expect(secondWait.status).toBe('timeout')

    finishChild()
  })

  test('Given 已完成子 Agent When continue_delegation 追加指令 Then 默认不阻塞并后台续跑', async () => {
    const { channelId, modelId } = getTestChannel()
    const parent = createAgentSession('续跑异步主会话', channelId, 'ws-test', modelId)
    createdParentSessionIds.push(parent.id)
    let runCount = 0
    let finishSecondRun: (() => void) | undefined

    setSessionActivityChecker(() => false)
    setCoordinatorWaker(() => true)
    setHeadlessAgentRunner(async (_input, callbacks) => {
      runCount += 1
      if (runCount === 1) {
        callbacks.onComplete([])
        return
      }
      await new Promise<void>((resolve) => {
        finishSecondRun = () => {
          callbacks.onComplete([])
          resolve()
        }
      })
    })

    const tools = buildPiCollaborationTools({
      sessionId: parent.id,
      channelId,
      modelId,
      workspaceId: 'ws-test',
    })
    const delegateTool = getTool(tools, 'mcp__collaboration__delegate_agent')
    const continueTool = getTool(tools, 'mcp__collaboration__continue_delegation')

    const created = parseToolPayload(await delegateTool.execute('call-continue-1', {
      title: '续跑子任务',
      task: '先完成第一阶段',
    }))
    const delegationId = (created.delegation as { delegationId: string }).delegationId

    const startedAt = Date.now()
    const continued = parseToolPayload(await continueTool.execute('continue-1', {
      delegationId,
      message: '继续补充第二阶段',
    }))
    expect(Date.now() - startedAt).toBeLessThan(500)
    expect(String(continued.note)).toContain('后台异步')
    expect((continued.delegation as { status: string }).status).toBe('running')
    expect(runCount).toBe(2)

    finishSecondRun?.()
  })

  test('Given 两个已完成且结果很长的子 Agent When get_delegation_results 一次读取 Then 受单次总量预算约束', async () => {
    const { channelId, modelId } = getTestChannel()
    const parent = createAgentSession('结果预算主会话', channelId, 'ws-test', modelId)
    createdParentSessionIds.push(parent.id)
    const longResult = 'R'.repeat(60_000)
    const pendingChildren: Array<() => void> = []

    setSessionActivityChecker(() => false)
    setCoordinatorWaker(() => true)
    setHeadlessAgentRunner(async (_input, callbacks) => {
      await new Promise<void>((resolve) => {
        pendingChildren.push(() => {
          callbacks.onComplete([
            { id: 'm-long', role: 'assistant', content: longResult, createdAt: Date.now() },
          ])
          resolve()
        })
      })
    })

    const tools = buildPiCollaborationTools({
      sessionId: parent.id,
      channelId,
      modelId,
      workspaceId: 'ws-test',
    })
    const delegateTool = getTool(tools, 'mcp__collaboration__delegate_agent')
    const resultsTool = getTool(tools, 'mcp__collaboration__get_delegation_results')

    const d1 = ((parseToolPayload(await delegateTool.execute('call-budget-1', { title: '长结果子任务 1', task: '产出长结果 1' })).delegation) as { delegationId: string }).delegationId
    const d2 = ((parseToolPayload(await delegateTool.execute('call-budget-2', { title: '长结果子任务 2', task: '产出长结果 2' })).delegation) as { delegationId: string }).delegationId
    for (const finish of pendingChildren.splice(0)) finish()
    await new Promise((resolve) => setTimeout(resolve, 10))

    const single = parseToolPayload(await resultsTool.execute('res-single', { delegationIds: [d1] }))
    const singleItem = (single.delegations as Array<Record<string, unknown>>)[0]!
    expect(String(singleItem.resultSummary).length).toBeLessThanOrEqual(11_000)
    expect(singleItem.resultTruncated).toBe(true)
    expect(single.note).toBeUndefined()

    const batch = parseToolPayload(await resultsTool.execute('res-batch', { delegationIds: [d1, d2], maxChars: 50_000 }))
    const items = batch.delegations as Array<Record<string, unknown>>
    const totalSummaryChars = items.reduce(
      (total, item) => total + (typeof item.resultSummary === 'string' ? item.resultSummary.length : 0),
      0,
    )
    expect(totalSummaryChars).toBeLessThanOrEqual(60_000)
    expect(items[1]?.resultTruncated).toBe(true)
    expect(String(batch.note)).toContain('预算')
  })

  test('Given 协同模式下派发子 Agent When 构建初始 prompt Then 仅保留本任务 notes 并截断历史动态正文', async () => {
    const { channelId, modelId } = getTestChannel()
    const parent = createAgentSession('协同负载主会话', channelId, 'ws-test', modelId)
    createdParentSessionIds.push(parent.id)
    const ownNotes = 'OWN_NOTES_'.repeat(25)
    const otherNotes = 'OTHER_NOTES_'.repeat(60)
    createCollaborationBoardTasks(parent.id, [
      { title: '实现模块 A', assignee: 'worker-a', ownedScope: 'src/a.ts' },
      { title: '实现模块 B', assignee: 'worker-b', ownedScope: 'src/b.ts' },
    ], 'coordinator')
    updateCollaborationBoardTask(parent.id, 'T-1', { notes: ownNotes }, 'coordinator')
    updateCollaborationBoardTask(parent.id, 'T-2', { notes: otherNotes }, 'coordinator')
    postCollaborationBoardMessage(parent.id, {
      author: 'worker-b',
      kind: 'finding',
      content: 'LONG_MSG_'.repeat(120),
      mentions: ['coordinator'],
    })

    let capturedPrompt = ''
    setSessionActivityChecker(() => false)
    setCoordinatorWaker(() => true)
    setHeadlessAgentRunner(async (input, callbacks) => {
      capturedPrompt = String(input.userMessage ?? '')
      callbacks.onComplete([])
    })

    const tools = buildPiCollaborationTools({
      sessionId: parent.id,
      channelId,
      modelId,
      workspaceId: 'ws-test',
      delegationPolicy: {
        policy: { mode: 'inherit', executionMode: 'collaboration' },
        effectiveMode: 'inherit',
      } as never,
    })
    const delegateTool = getTool(tools, 'mcp__collaboration__delegate_agent')
    await delegateTool.execute('call-collab-prompt-1', {
      title: 'Worker A',
      agentName: 'worker-a',
      boardTaskId: 'T-1',
      task: '实现模块 A',
    })

    expect(capturedPrompt).toContain(ownNotes)
    expect(capturedPrompt).toContain('T-2')
    expect(capturedPrompt).toContain('实现模块 B')
    expect(capturedPrompt).not.toContain(otherNotes)
    expect(capturedPrompt).toContain('[内容过长，已截断')
  })
})
