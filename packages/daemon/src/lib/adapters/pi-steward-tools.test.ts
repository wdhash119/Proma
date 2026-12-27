/**
 * 管家工具与 IPC 授权测试。
 *
 * 覆盖三类回归点：
 * 1. 停用管家后，旧会话手里已经拿到的工具必须全部失效（读与写都不行）；
 * 2. 管辖范围之外的项目的读写、会话移动都要被拒绝；
 * 3. starting / running / queued 三种执行态下，移动与归档都不允许写入。
 *
 * 运行中的会话状态通过 agent-active-session-registry 的 busy 提供者注入，
 * 与 agent-service 的真实注册方式一致（不使用 mock.module，避免跨文件泄漏）；
 * 每个用例都把 homedir 指向临时目录，不触碰真实 ~/.proma。
 */

import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { dirname, join } from 'node:path'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { electronMockState, reclaimEnvMocks, resetEnvMocks } from '../test-support/env-mocks'

const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV

// electron / node:os 的 mock 统一由 ../test-support/env-mocks 注册：
// - homedir() 跟随 process.env.HOME/USERPROFILE，所以每个用例改 env 就能换数据根；
// - app.getPath('userData' | 'appData') 取 electronMockState.app.appDataDir，
//   这里指向当前用例的 Application Support 目录。
// 先把注册槽抢回来，再在 beforeAll 里动态加载业务模块。
reclaimEnvMocks()

let home = mkdtempSync(join(os.tmpdir(), 'proma-steward-tools-'))

const busySessionIds = new Set<string>()
/** 工具层中继 runner：保留回调以便模拟完成，避免 relay 永远停在 running。 */
let toolRunnerCallbacks: Array<{
  onComplete: (messages?: unknown, opts?: { resultSubtype?: string }) => void
  onError: (message: string) => void
  onTitleUpdated: (title: string) => void
}> = []

type StewardToolsModule = typeof import('./pi-steward-tools')
type WorkspaceManager = typeof import('../agent-workspace-manager')
type StewardService = typeof import('../steward-service')
type SessionManager = typeof import('../agent-session-manager')
type ConfigPaths = typeof import('../config-paths')
type ActiveSessionRegistry = typeof import('../agent-active-session-registry')
type HeadlessRunnerRegistry = typeof import('../agent-headless-runner-registry')
type ChannelManager = typeof import('../channel-manager')

let tools: StewardToolsModule
let manager: WorkspaceManager
let steward: StewardService
let sessions: SessionManager
let configPaths: ConfigPaths
let registry: ActiveSessionRegistry
let headlessRegistry: HeadlessRunnerRegistry
let channelManager: ChannelManager

interface ToolContextInput {
  sessionId?: string
  workspaceId?: string
  channelId?: string
  modelId?: string
  triggeredBy?: 'user' | 'automation' | 'delegation' | 'external'
}

interface FakeTool {
  name: string
  execute: (toolCallId: string, params?: unknown) => unknown
}

beforeAll(async () => {
  // 导入期就把数据根指向夹具目录：config-paths 虽为惰性解析，但 agent-session-manager
  // 等模块在加载阶段就会确定部分默认路径，先设 env 才能避开真实 ~/.proma。
  process.env.HOME = home
  process.env.USERPROFILE = home
  electronMockState.app.appDataDir = join(home, 'Library', 'Application Support')
  configPaths = await import('../config-paths')
  tools = await import('./pi-steward-tools')
  manager = await import('../agent-workspace-manager')
  steward = await import('../steward-service')
  sessions = await import('../agent-session-manager')
  registry = await import('../agent-active-session-registry')
  headlessRegistry = await import('../agent-headless-runner-registry')
  channelManager = await import('../channel-manager')
})

beforeEach(() => {
  home = mkdtempSync(join(os.tmpdir(), 'proma-steward-tools-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.PROMA_DEV = '1'
  // resetEnvMocks()（afterEach）会把 appDataDir 恢复成默认值，每例重新声明本文件需要的数据根。
  electronMockState.app.appDataDir = join(home, 'Library', 'Application Support')
  configPaths.resetConfigDirCacheForTests()
  busySessionIds.clear()
  toolRunnerCallbacks = []
  registry.setBusySessionIdProvider(() => [...busySessionIds])
  // 空转 runner：中继保持 running；需要完成时通过 toolRunnerCallbacks 回调。
  headlessRegistry.setHeadlessAgentRunner(async (_input, callbacks) => {
    toolRunnerCallbacks.push(callbacks as typeof toolRunnerCallbacks[number])
  })
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = originalUserProfile
  if (originalPromaDev === undefined) delete process.env.PROMA_DEV
  else process.env.PROMA_DEV = originalPromaDev
  configPaths.resetConfigDirCacheForTests()
  resetEnvMocks()
})

/** 构造工具表；fake SDK 只保留定义对象，便于直接调用 execute。 */
function buildToolMap(ctx: ToolContextInput): Map<string, FakeTool> {
  const definitions = tools.buildStewardTools(ctx)
  return new Map(definitions.map((definition) => {
    const stub: FakeTool = {
      name: definition.name,
      execute: (toolCallId, params) => definition.execute((params ?? {}) as never, { toolCallId }),
    }
    return [definition.name, stub]
  }))
}

function requireTool(map: Map<string, FakeTool>, name: string): FakeTool {
  const tool = map.get(name)
  if (!tool) throw new Error(`工具不存在: ${name}`)
  return tool
}

/** 建立「已启用管家 + 两个普通项目 + 各一个会话」的基线。 */
async function setupSteward() {
  const { config: stewardConfig, workspace: stewardWorkspace } = await steward.enableSteward()
  const stewardSession = sessions.createAgentSession('管家会话', 'test-channel', stewardWorkspace.id)
  const projectA = await manager.createAgentWorkspace('项目甲')
  const projectB = await manager.createAgentWorkspace('项目乙')
  const sessionA = sessions.createAgentSession('甲会话', 'test-channel', projectA.id)
  // 渠道 ID 由 channel-manager 生成；测试上下文与显式断言都使用真实 ID。
  const channel = createTestChannel('测试渠道', [
    { id: 'steward-model', enabled: true },
    { id: 'requested-model', enabled: true },
    { id: 'other-model', enabled: true },
  ])
  return {
    stewardConfig,
    stewardWorkspace,
    stewardSession,
    projectA,
    projectB,
    sessionA,
    channel,
    ctx: {
      sessionId: stewardSession.id,
      workspaceId: stewardWorkspace.id,
      channelId: channel.id,
      triggeredBy: 'user' as const,
    },
  }
}

describe('steward_route assignment 续派', () => {
  interface RouteResult {
    details: {
      relay: { relayId: string; assignmentId: string; sessionId: string; modelId?: string; channelId?: string; origin?: unknown; message?: string }
      note: string
    }
  }

  function finishRunner(index: number, text: string): void {
    toolRunnerCallbacks[index]?.onComplete(
      [{ id: `m-${index}`, role: 'assistant', content: text, createdAt: Date.now() + 5 }],
      { resultSubtype: 'success' },
    )
  }

  test('Given 显式 assignmentId When 续派 Then 复用同一 sessionId 与 assignmentId', async () => {
    const { ctx, projectA } = await setupSteward()
    const map = buildToolMap(ctx)
    const first = await requireTool(map, 'steward_route').execute('call-1', {
      workspaceId: projectA.id,
      message: '第一次任务',
    }) as RouteResult
    finishRunner(0, '第一轮完成')
    await new Promise((resolve) => setTimeout(resolve, 40))

    const second = await requireTool(map, 'steward_route').execute('call-2', {
      workspaceId: projectA.id,
      message: '第二次任务',
      assignmentId: first.details.relay.assignmentId,
    }) as RouteResult

    expect(second.details.relay.sessionId).toBe(first.details.relay.sessionId)
    expect(second.details.relay.assignmentId).toBe(first.details.relay.assignmentId)
    expect(toolRunnerCallbacks).toHaveLength(2)
  })

  test('Given 多条长结果 When 列出转发 Then 列表使用紧凑摘要并提示 get_relay 查看完整结果', async () => {
    const { ctx, projectA } = await setupSteward()
    const map = buildToolMap(ctx)
    await requireTool(map, 'steward_route').execute('call-1', {
      workspaceId: projectA.id,
      message: '长结果任务',
    })
    finishRunner(0, 'x'.repeat(1_000))
    await new Promise((resolve) => setTimeout(resolve, 50))

    const result = await requireTool(map, 'steward_list_relays').execute('call-2', {}) as {
      content: Array<{ text: string }>
      details: { relays: Array<{ result?: { summary?: string; truncated?: boolean; originalChars: number }; note?: string }> }
    }
    const relay = result.details.relays[0]
    expect(relay?.result?.summary?.length).toBe(401)
    expect(relay?.result?.truncated).toBe(true)
    expect(relay?.result?.originalChars).toBe(1_000)
    expect(relay?.note).toContain('steward_get_relay')
    expect(result.content[0]?.text.length).toBeLessThan(2_000)
  })

  test('Given 两个管家会话 When list/get Then 互相看不到对方中继', async () => {
    const { ctx, projectA, stewardWorkspace } = await setupSteward()
    const mapA = buildToolMap(ctx)
    const routed = await requireTool(mapA, 'steward_route').execute('call-1', {
      workspaceId: projectA.id,
      message: '会话 A 的任务',
    }) as RouteResult

    const sessionB = sessions.createAgentSession('管家会话 B', 'test-channel', stewardWorkspace.id)
    const mapB = buildToolMap({ ...ctx, sessionId: sessionB.id })
    const listB = await requireTool(mapB, 'steward_list_relays').execute('call-2', {}) as {
      details: { relays: unknown[] }
    }
    expect(listB.details.relays).toEqual([])
    await expect(requireTool(mapB, 'steward_get_relay').execute('call-3', {
      relayId: routed.details.relay.relayId,
    })).rejects.toThrow('转发记录不存在')

    const listA = await requireTool(mapA, 'steward_list_relays').execute('call-4', {}) as {
      details: { relays: Array<{ relayId: string }> }
    }
    expect(listA.details.relays.map((relay) => relay.relayId)).toContain(routed.details.relay.relayId)
  })

  test('Given 20 条长结果 When 列出 Then 紧凑投影仍低于工具结果上限且可解析', async () => {
    const { ctx, projectA } = await setupSteward()
    const map = buildToolMap(ctx)
    for (let index = 0; index < 20; index += 1) {
      await requireTool(map, 'steward_route').execute(`call-${index}`, {
        workspaceId: projectA.id,
        message: `长结果任务 ${index}`,
      })
      finishRunner(index, 'y'.repeat(1_000))
    }

    const result = await requireTool(map, 'steward_list_relays').execute('list-all', { limit: 50 }) as {
      content: Array<{ text: string }>
      details: { relays: unknown[] }
    }
    expect(result.details.relays).toHaveLength(20)
    expect(result.content[0]?.text.length).toBeLessThan(24_000)
    expect(result.content[0]?.text).not.toContain('工具结果超过')
    expect(() => JSON.parse(result.content[0]?.text ?? '')).not.toThrow()
  })

  test('Given 50 条 failed 长错误 When 列出 Then 动态少取且不触发 generic 截断', async () => {
    const { ctx, projectA } = await setupSteward()
    const map = buildToolMap(ctx)
    const now = Date.now()
    const records = Array.from({ length: 50 }, (_, index) => ({
      id: `failed-long-${index}`,
      assignmentId: `assignment-${index}`,
      workspaceId: projectA.id,
      sessionId: `missing-session-${index}`,
      sessionTitle: 't'.repeat(300),
      origin: { sessionId: ctx.sessionId },
      message: '任务',
      status: 'failed',
      createdAt: now - index,
      updatedAt: now - index,
      completedAt: now - index,
      result: {
        outcome: 'failed',
        error: 'e'.repeat(3_000),
        truncated: false,
        originalChars: 3_000,
        messageCount: 0,
        completedAt: now - index,
      },
      delivery: { status: 'failed', attempts: 1, lastError: 'd'.repeat(2_000) },
    }))
    const relayPath = configPaths.getStewardRelaysPath()
    mkdirSync(dirname(relayPath), { recursive: true })
    writeFileSync(relayPath, JSON.stringify({ version: 3, relays: records }), 'utf-8')

    const result = await requireTool(map, 'steward_list_relays').execute('call-long', {
      limit: 50,
    }) as {
      content: Array<{ text: string }>
      details: {
        count: number
        matchedCount: number
        truncated: boolean
        note?: string
        relays: Array<{
          sessionTitle: string
          result?: { error?: string }
          delivery: { lastError?: string }
        }>
      }
    }
    expect(result.details.matchedCount).toBe(50)
    expect(result.details.truncated).toBe(true)
    expect(result.details.count).toBeLessThan(50)
    expect(result.details.note).toContain('仅返回前')
    expect(result.content[0]?.text.length).toBeLessThan(24_000)
    expect(result.content[0]?.text).not.toContain('工具结果超过')
    for (const relay of result.details.relays) {
      expect((relay.result?.error ?? '').length).toBeLessThanOrEqual(301)
      expect((relay.delivery.lastError ?? '').length).toBeLessThanOrEqual(301)
      expect(relay.sessionTitle.length).toBeLessThanOrEqual(121)
    }
    expect(() => JSON.parse(result.content[0]?.text ?? '')).not.toThrow()
  })

  test('Given 单条记录本身超预算 When 列出 Then 返回 count=0 的明确元数据而非 generic 截断', async () => {
    const { ctx, projectA } = await setupSteward()
    const map = buildToolMap(ctx)
    const now = Date.now()
    const relayPath = configPaths.getStewardRelaysPath()
    mkdirSync(dirname(relayPath), { recursive: true })
    writeFileSync(relayPath, JSON.stringify({
      version: 3,
      relays: [{
        id: 'r'.repeat(30_000),
        assignmentId: 'a-extreme',
        workspaceId: projectA.id,
        sessionId: 'missing-session',
        sessionTitle: '极端记录',
        origin: { sessionId: ctx.sessionId },
        message: '任务',
        status: 'completed',
        createdAt: now,
        updatedAt: now,
        completedAt: now,
        resultSummary: '完成',
      }],
    }), 'utf-8')

    const result = await requireTool(map, 'steward_list_relays').execute('call-extreme', {
      limit: 50,
    }) as {
      content: Array<{ text: string }>
      details: { count: number; matchedCount: number; truncated: boolean; note?: string }
    }
    expect(result.details.count).toBe(0)
    expect(result.details.matchedCount).toBe(1)
    expect(result.details.truncated).toBe(true)
    expect(result.details.note).toContain('单条记录')
    expect(result.content[0]?.text.length).toBeLessThan(24_000)
    expect(result.content[0]?.text).not.toContain('工具结果超过')
    expect(() => JSON.parse(result.content[0]?.text ?? '')).not.toThrow()
  })

  test('Given 无效 assignmentId When 续派 Then 明确报错而不是新建', async () => {
    const { ctx, projectA } = await setupSteward()
    const map = buildToolMap(ctx)
    await expect(requireTool(map, 'steward_route').execute('call-1', {
      workspaceId: projectA.id,
      message: '任务',
      assignmentId: 'not-exist',
    })).rejects.toThrow('assignmentId 不存在')
    expect(toolRunnerCallbacks).toHaveLength(0)
  })

  test('Given 传入已废弃的 sessionId When 转发 Then 明确要求改用 assignmentId', async () => {
    const { ctx, projectA, sessionA } = await setupSteward()
    const map = buildToolMap(ctx)
    await expect(requireTool(map, 'steward_route').execute('call-1', {
      workspaceId: projectA.id,
      message: '任务',
      sessionId: sessionA.id,
    })).rejects.toThrow('不再接受 sessionId')
  })

  test('Given 普通会话存在 When 未指定 assignmentId Then 绝不复用普通会话', async () => {
    const { ctx, projectA } = await setupSteward()
    const normal = sessions.createAgentSession('普通会话', 'test-channel', projectA.id)
    const map = buildToolMap(ctx)
    const result = await requireTool(map, 'steward_route').execute('call-1', {
      workspaceId: projectA.id,
      message: '任务',
    }) as RouteResult
    expect(result.details.relay.sessionId).not.toBe(normal.id)
    expect(sessions.getAgentSessionMeta(result.details.relay.sessionId)?.sourceStewardAssignmentId)
      .toBe(result.details.relay.assignmentId)
  })
})

describe('管家工具入口', () => {
  test('非管家工作区、委派子会话与自动任务都拿不到工具', async () => {
    const { projectA, stewardWorkspace } = await setupSteward()
    expect(tools.buildStewardTools({
      workspaceId: projectA.id,
      channelId: 'test-channel',
    })).toEqual([])
    expect(tools.buildStewardTools({
      workspaceId: stewardWorkspace.id,
      channelId: 'test-channel',
      triggeredBy: 'delegation',
    })).toEqual([])
    expect(tools.buildStewardTools({
      workspaceId: stewardWorkspace.id,
      channelId: 'test-channel',
      triggeredBy: 'automation',
    })).toEqual([])
  })

  test('已注册工具表在上下文变成 automation 后执行仍被拒绝（执行层 fail-closed）', async () => {
    const { ctx } = await setupSteward()
    const mutableCtx: ToolContextInput = { ...ctx }
    const map = buildToolMap(mutableCtx)
    mutableCtx.triggeredBy = 'automation'
    await expect(requireTool(map, 'steward_status').execute('call-1', {}))
      .rejects.toThrow('自动任务不能使用智能会话工具')
  })

  test('缺少来源会话时工具不注入，执行层同样拒绝', async () => {
    const { stewardWorkspace, ctx } = await setupSteward()
    expect(tools.buildStewardTools({
      workspaceId: stewardWorkspace.id,
      channelId: ctx.channelId,
      triggeredBy: 'user',
    })).toEqual([])

    const mutableCtx: ToolContextInput = { ...ctx }
    const map = buildToolMap(mutableCtx)
    mutableCtx.sessionId = '   '
    await expect(requireTool(map, 'steward_status').execute('call-1', {}))
      .rejects.toThrow('缺少来源会话')
  })

  test('已启用时管家工具可以列出管辖项目并移动会话', async () => {
    const { projectA, projectB, sessionA, ctx } = await setupSteward()
    const map = buildToolMap(ctx)

    const listed = (await requireTool(map, 'steward_list_projects').execute('call-1', {})) as {
      details: { projects: Array<{ id: string }> }
    }
    expect(listed.details.projects.map((project) => project.id)).toContain(projectA.id)

    await requireTool(map, 'steward_move_session').execute('call-2', {
      sessionId: sessionA.id,
      targetWorkspaceId: projectB.id,
    })
    expect(sessions.getAgentSessionMeta(sessionA.id)?.workspaceId).toBe(projectB.id)
  })
})

describe('停用管家后的旧会话', () => {
  test('已注册的工具全部拒绝，读写与归档都不生效', async () => {
    const { projectA, projectB, sessionA, ctx } = await setupSteward()
    const map = buildToolMap(ctx)
    steward.disableSteward()

    await expect(requireTool(map, 'steward_list_projects').execute('call-1', {})).rejects.toThrow('智能会话已停用')
    await expect(requireTool(map, 'steward_get_project').execute('call-2', { workspaceId: projectA.id }))
      .rejects.toThrow('智能会话已停用')
    await expect(requireTool(map, 'steward_status').execute('call-3', {})).rejects.toThrow('智能会话已停用')
    await expect(requireTool(map, 'steward_archive_project').execute('call-4', { workspaceId: projectA.id }))
      .rejects.toThrow('智能会话已停用')
    await expect(requireTool(map, 'steward_move_session').execute('call-5', {
      sessionId: sessionA.id,
      targetWorkspaceId: projectB.id,
    })).rejects.toThrow('智能会话已停用')
    await expect(requireTool(map, 'steward_archive_session').execute('call-6', { sessionId: sessionA.id }))
      .rejects.toThrow('智能会话已停用')

    expect(manager.getAgentWorkspace(projectA.id)?.archivedAt).toBeUndefined()
    expect(sessions.getAgentSessionMeta(sessionA.id)?.workspaceId).toBe(projectA.id)
    expect(sessions.getAgentSessionMeta(sessionA.id)?.archived).toBeFalsy()
  })
})

describe('管辖范围', () => {
  test('scope=selected 时范围外项目不可读、不可归档', async () => {
    const { projectA, projectB, ctx } = await setupSteward()
    steward.updateStewardConfig({ scope: 'selected', workspaceIds: [projectA.id] })
    const map = buildToolMap(ctx)

    await expect(requireTool(map, 'steward_get_project').execute('call-1', { workspaceId: projectB.id }))
      .rejects.toThrow('不在智能会话管辖范围内')
    await expect(requireTool(map, 'steward_archive_project').execute('call-2', { workspaceId: projectB.id }))
      .rejects.toThrow('不在智能会话管辖范围内')
    expect(manager.getAgentWorkspace(projectB.id)?.archivedAt).toBeUndefined()
  })

  test('范围外的源会话不能被移动出去', async () => {
    const { projectA, projectB, ctx } = await setupSteward()
    steward.updateStewardConfig({ scope: 'selected', workspaceIds: [projectB.id] })
    const outsider = sessions.createAgentSession('范围外会话', 'test-channel', projectA.id)
    const map = buildToolMap(ctx)

    await expect(requireTool(map, 'steward_move_session').execute('call-1', {
      sessionId: outsider.id,
      targetWorkspaceId: projectB.id,
    })).rejects.toThrow('不在智能会话管辖范围内')
    expect(sessions.getAgentSessionMeta(outsider.id)?.workspaceId).toBe(projectA.id)
  })

  test('恢复归档项目走同一套管辖校验', async () => {
    const { projectA, projectB } = await setupSteward()
    manager.archiveAgentWorkspace(projectA.id)
    steward.updateStewardConfig({ scope: 'selected', workspaceIds: [projectA.id] })

    expect(tools.restoreManagedProject(projectA.id).archivedAt).toBeUndefined()
    expect(() => tools.restoreManagedProject(projectB.id)).toThrow('不在智能会话管辖范围内')
  })

  test('目标项目已归档时拒绝接收会话', async () => {
    const { projectB, sessionA, ctx } = await setupSteward()
    manager.archiveAgentWorkspace(projectB.id)
    const map = buildToolMap(ctx)

    await expect(requireTool(map, 'steward_move_session').execute('call-1', {
      sessionId: sessionA.id,
      targetWorkspaceId: projectB.id,
    })).rejects.toThrow('目标项目已归档')
  })
})

describe('执行中的会话', () => {
  const runningStates = ['starting', 'running', 'queued'] as const

  for (const state of runningStates) {
    test(`${state} 状态拒绝移动与归档`, async () => {
      const { projectA, projectB, sessionA, ctx } = await setupSteward()
      busySessionIds.add(sessionA.id)
      const map = buildToolMap(ctx)

      await expect(requireTool(map, 'steward_move_session').execute('call-1', {
        sessionId: sessionA.id,
        targetWorkspaceId: projectB.id,
      })).rejects.toThrow('会话正在执行')
      await expect(requireTool(map, 'steward_archive_session').execute('call-2', {
        sessionId: sessionA.id,
        archived: true,
      })).rejects.toThrow('会话正在执行')

      // 写入前拦截：会话归属与归档标记都没有变化
      expect(sessions.getAgentSessionMeta(sessionA.id)?.workspaceId).toBe(projectA.id)
      expect(sessions.getAgentSessionMeta(sessionA.id)?.archived).toBeFalsy()
    })
  }

  test('无工作区的散落会话不能被移动或归档', async () => {
    const { projectB, ctx } = await setupSteward()
    const orphan = sessions.createAgentSession('散落会话')
    const map = buildToolMap(ctx)

    await expect(requireTool(map, 'steward_move_session').execute('call-1', {
      sessionId: orphan.id,
      targetWorkspaceId: projectB.id,
    })).rejects.toThrow('未归属任何项目')
    await expect(requireTool(map, 'steward_archive_session').execute('call-2', {
      sessionId: orphan.id,
      archived: true,
    })).rejects.toThrow('未归属任何项目')

    const meta = sessions.getAgentSessionMeta(orphan.id)
    expect(meta?.workspaceId).toBeUndefined()
    expect(meta?.archived).toBeFalsy()
  })

  test('会话结束后恢复可移动，恢复归档不受运行态影响', async () => {
    const { projectB, sessionA, ctx } = await setupSteward()
    busySessionIds.add(sessionA.id)
    const map = buildToolMap(ctx)

    await expect(requireTool(map, 'steward_move_session').execute('call-1', {
      sessionId: sessionA.id,
      targetWorkspaceId: projectB.id,
    })).rejects.toThrow('会话正在执行')

    busySessionIds.delete(sessionA.id)
    await requireTool(map, 'steward_move_session').execute('call-2', {
      sessionId: sessionA.id,
      targetWorkspaceId: projectB.id,
    })
    expect(sessions.getAgentSessionMeta(sessionA.id)?.workspaceId).toBe(projectB.id)
  })
})

describe('IPC 授权', () => {
  test('缺少来源会话或来源不属于管家时拒绝', async () => {
    const { sessionA } = await setupSteward()

    expect(() => tools.assertStewardOriginSession('')).toThrow('缺少来源会话')
    expect(() => tools.assertStewardOriginSession(undefined)).toThrow('缺少来源会话')
    expect(() => tools.assertStewardOriginSession('not-exist')).toThrow('不属于已启用的智能会话')
    expect(() => tools.assertStewardOriginSession(sessionA.id)).toThrow('不属于已启用的智能会话')
  })

  test('合法来源会话通过，停用后立即失效', async () => {
    const { stewardSession } = await setupSteward()

    expect(tools.assertStewardOriginSession(stewardSession.id).id).toBe(stewardSession.id)

    steward.disableSteward()
    expect(() => tools.assertStewardOriginSession(stewardSession.id)).toThrow('智能会话已停用')
  })

  test('IPC 复用同一套写操作：范围外、归档目标与执行中都被拦截', async () => {
    const { projectA, projectB, sessionA, stewardSession } = await setupSteward()
    steward.updateStewardConfig({ scope: 'selected', workspaceIds: [projectA.id] })

    expect(() => tools.assertStewardOriginSession(stewardSession.id)).not.toThrow()
    expect(() => tools.moveManagedSession(sessionA.id, projectB.id)).toThrow('不在智能会话管辖范围内')

    manager.archiveAgentWorkspace(projectB.id)
    steward.updateStewardConfig({ scope: 'all' })
    expect(() => tools.moveManagedSession(sessionA.id, projectB.id)).toThrow('目标项目已归档')

    busySessionIds.add(sessionA.id)
    expect(() => tools.moveManagedSession(sessionA.id, projectA.id)).toThrow('会话正在执行')
    expect(() => tools.setManagedSessionArchived(sessionA.id, true)).toThrow('会话正在执行')
    expect(sessions.getAgentSessionMeta(sessionA.id)?.archived).toBeFalsy()
  })
})

/** 建立测试渠道；models 只需 id 与启用态，名称默认同 id。 */
function createTestChannel(name: string, models: Array<{ id: string; enabled: boolean }>, enabled = true) {
  return channelManager.createChannel({
    name,
    provider: 'custom',
    baseUrl: 'https://example.invalid/v1',
    apiKey: 'test-key',
    models: models.map((model) => ({ id: model.id, name: model.id, enabled: model.enabled })),
    enabled,
  })
}

describe('steward_route 模型覆盖', () => {
  interface RouteResult {
    details: { relay: { modelId?: string; channelId?: string; assignmentId: string; origin?: unknown; message?: string }; note: string }
  }

  test('Given 明确指定模型 When 转发 Then 中继用指定模型且渠道仍继承管家', async () => {
    const { ctx, projectA, channel } = await setupSteward()
    const map = buildToolMap({ ...ctx, modelId: 'steward-model' })
    const result = await requireTool(map, 'steward_route').execute('call-1', {
      workspaceId: projectA.id,
      message: '只读列出文件名',
      modelId: 'requested-model',
    }) as RouteResult
    expect(result.details.relay.modelId).toBe('requested-model')
    expect(result.details.relay.channelId).toBe(channel.id)
  })

  test('Given 未指定模型 When 转发 Then 继承管家会话模型', async () => {
    const { ctx, projectA } = await setupSteward()
    const map = buildToolMap({ ...ctx, modelId: 'steward-model' })
    const result = await requireTool(map, 'steward_route').execute('call-1', {
      workspaceId: projectA.id,
      message: '只读列出文件名',
    }) as RouteResult
    expect(result.details.relay.modelId).toBe('steward-model')
  })

  test('Given modelId 为空白 When 转发 Then 视同未指定并回退管家模型', async () => {
    const { ctx, projectA } = await setupSteward()
    const map = buildToolMap({ ...ctx, modelId: 'steward-model' })
    const result = await requireTool(map, 'steward_route').execute('call-1', {
      workspaceId: projectA.id,
      message: '只读列出文件名',
      modelId: '   ',
    }) as RouteResult
    expect(result.details.relay.modelId).toBe('steward-model')
  })

  test('Given 管家会话未显式选模型 When 未指定转发 Then 取目标渠道首个启用模型', async () => {
    const { ctx, projectA } = await setupSteward()
    const map = buildToolMap(ctx)
    const result = await requireTool(map, 'steward_route').execute('call-1', {
      workspaceId: projectA.id,
      message: '只读列出文件名',
    }) as RouteResult
    expect(result.details.relay.modelId).toBe('steward-model')
  })

  test('Given 显式模型不在最终渠道启用列表 When 转发 Then 拒绝', async () => {
    const { ctx, projectA } = await setupSteward()
    const map = buildToolMap(ctx)
    await expect(requireTool(map, 'steward_route').execute('call-1', {
      workspaceId: projectA.id,
      message: '只读列出文件名',
      modelId: 'cross-channel-model',
    })).rejects.toThrow('不在渠道')
  })

  test('Given 列表工具返回 When 检查正文 Then 使用紧凑 JSON 而不是带缩进的多行文本', async () => {
    const { ctx } = await setupSteward()
    const map = buildToolMap(ctx)
    const result = await requireTool(map, 'steward_list_channels').execute('call-1', {}) as {
      content: Array<{ type: string; text: string }>
    }
    const text = result.content[0]?.text ?? ''
    expect(text).not.toContain('\n  ')
    expect(() => JSON.parse(text)).not.toThrow()
  })

  test('Given 转发结果 When 返回模型 Then DTO 不含 origin 与完整消息', async () => {
    const { ctx, projectA } = await setupSteward()
    const map = buildToolMap(ctx)
    const result = await requireTool(map, 'steward_route').execute('call-1', {
      workspaceId: projectA.id,
      message: '敏感原始消息内容',
    }) as RouteResult
    expect(typeof result.details.relay.assignmentId).toBe('string')
    expect(result.details.relay.origin).toBeUndefined()
    expect(result.details.relay.message).toBeUndefined()
    expect(JSON.stringify(result.details)).not.toContain('敏感原始消息内容')
  })
})

describe('steward_route 渠道/模型显式指定', () => {
  interface RouteResult {
    details: { relay: { modelId?: string; channelId?: string }; note: string }
  }

  test('Given 显式 channelId 与 modelId When 转发 Then 使用指定渠道与模型', async () => {
    const { ctx, projectA } = await setupSteward()
    const target = createTestChannel('目标渠道', [{ id: 'target-model', enabled: true }])
    const map = buildToolMap(ctx)

    const result = await requireTool(map, 'steward_route').execute('call-1', {
      workspaceId: projectA.id,
      message: '只读列出文件名',
      channelId: target.id,
      modelId: 'target-model',
    }) as RouteResult

    expect(result.details.relay.channelId).toBe(target.id)
    expect(result.details.relay.modelId).toBe('target-model')
  })

  test('Given 仅 channelId 且当前模型在目标渠道可用 When 转发 Then 沿用当前模型', async () => {
    const { ctx, projectA } = await setupSteward()
    const target = createTestChannel('目标渠道', [
      { id: 'target-first', enabled: true },
      { id: 'shared-model', enabled: true },
    ])
    const map = buildToolMap({ ...ctx, modelId: 'shared-model' })

    const result = await requireTool(map, 'steward_route').execute('call-1', {
      workspaceId: projectA.id,
      message: '只读列出文件名',
      channelId: target.id,
    }) as RouteResult

    expect(result.details.relay.channelId).toBe(target.id)
    expect(result.details.relay.modelId).toBe('shared-model')
  })

  test('Given 仅 channelId 且当前模型不在目标渠道 When 转发 Then 取目标渠道首个启用模型', async () => {
    const { ctx, projectA } = await setupSteward()
    const target = createTestChannel('目标渠道', [
      { id: 'target-first', enabled: true },
      { id: 'target-second', enabled: true },
    ])
    const map = buildToolMap({ ...ctx, modelId: 'other-model' })

    const result = await requireTool(map, 'steward_route').execute('call-1', {
      workspaceId: projectA.id,
      message: '只读列出文件名',
      channelId: target.id,
    }) as RouteResult

    expect(result.details.relay.channelId).toBe(target.id)
    expect(result.details.relay.modelId).toBe('target-first')
  })

  test('Given 渠道不存在或未启用 When 转发 Then 拒绝', async () => {
    const { ctx, projectA } = await setupSteward()
    const disabled = createTestChannel('停用渠道', [{ id: 'm', enabled: true }], false)
    const map = buildToolMap(ctx)

    await expect(requireTool(map, 'steward_route').execute('call-1', {
      workspaceId: projectA.id, message: '只读列出文件名', channelId: 'no-such-channel',
    })).rejects.toThrow('渠道不存在或未启用')
    await expect(requireTool(map, 'steward_route').execute('call-1', {
      workspaceId: projectA.id, message: '只读列出文件名', channelId: disabled.id,
    })).rejects.toThrow('渠道不存在或未启用')
  })

  test('Given 目标渠道没有启用模型 When 转发 Then 拒绝', async () => {
    const { ctx, projectA } = await setupSteward()
    const empty = createTestChannel('空渠道', [{ id: 'm-off', enabled: false }])
    const map = buildToolMap(ctx)

    await expect(requireTool(map, 'steward_route').execute('call-1', {
      workspaceId: projectA.id, message: '只读列出文件名', channelId: empty.id,
    })).rejects.toThrow('没有可用模型')
  })
})

describe('steward_list_channels', () => {
  test('Given 启用与停用的渠道和模型 When 列出 Then 只返回启用项且不含密钥', async () => {
    const { ctx } = await setupSteward()
    const visible = createTestChannel('可见渠道', [
      { id: 'm-on', enabled: true },
      { id: 'm-off', enabled: false },
    ])
    createTestChannel('隐藏渠道', [{ id: 'm', enabled: true }], false)
    const map = buildToolMap(ctx)

    const result = await requireTool(map, 'steward_list_channels').execute('call-1', {}) as {
      details: { count: number; channels: Array<{ id: string; name: string; models: Array<{ id: string }> }> }
    }

    const entry = result.details.channels.find((channel) => channel.id === visible.id)
    expect(entry?.models.map((model) => model.id)).toEqual(['m-on'])
    expect(result.details.channels.some((channel) => channel.name === '隐藏渠道')).toBe(false)
    expect(result.details.count).toBe(result.details.channels.length)
    expect(JSON.stringify(result.details)).not.toContain('apiKey')
    expect(JSON.stringify(result.details)).not.toContain('test-key')
  })

  test('Given 智能会话已停用 When 列出渠道 Then 拒绝', async () => {
    const { ctx } = await setupSteward()
    // 停用前已拿到的工具表，停用后 execute 必须全部失效
    const map = buildToolMap(ctx)
    await steward.disableSteward()

    await expect(requireTool(map, 'steward_list_channels').execute('call-1', {})).rejects.toThrow('智能会话已停用')
  })
})

describe('Super Agent 并行与取消工具', () => {
  test('Given 同项目已有运行中转发 When 传 sessionMode="new" Then 创建独立并行 Worker', async () => {
    const { ctx, projectA } = await setupSteward()
    const map = buildToolMap(ctx)

    const first = await requireTool(map, 'steward_route').execute('call-1', {
      workspaceId: projectA.id,
      message: '任务一',
    }) as { details: { relay: { relayId: string; assignmentId: string; sessionId: string } } }

    const second = await requireTool(map, 'steward_route').execute('call-2', {
      workspaceId: projectA.id,
      message: '任务二',
      sessionMode: 'new',
    }) as { details: { relay: { relayId: string; assignmentId: string; sessionId: string } } }

    expect(second.details.relay.assignmentId).not.toBe(first.details.relay.assignmentId)
    expect(second.details.relay.sessionId).not.toBe(first.details.relay.sessionId)
  })

  test('Given 运行中转发 When 调用 steward_cancel_relay Then 标记取消并幂等返回', async () => {
    const { ctx, projectA, stewardWorkspace } = await setupSteward()
    const mapA = buildToolMap(ctx)
    const routed = await requireTool(mapA, 'steward_route').execute('call-1', {
      workspaceId: projectA.id,
      message: '长耗时任务',
    }) as { details: { relay: { relayId: string } } }

    // 另一智能会话不能取消本会话的转发
    const sessionB = sessions.createAgentSession('智能会话 B', 'test-channel', stewardWorkspace.id)
    const mapB = buildToolMap({ ...ctx, sessionId: sessionB.id })
    await expect(requireTool(mapB, 'steward_cancel_relay').execute('call-2', {
      relayId: routed.details.relay.relayId,
    })).rejects.toThrow('转发记录不存在')

    const cancelled = await requireTool(mapA, 'steward_cancel_relay').execute('call-3', {
      relayId: routed.details.relay.relayId,
      reason: '方向跑偏',
    }) as { details: { relay: { status: string; result?: { error?: string } }; alreadySettled: boolean } }
    expect(cancelled.details.relay.status).toBe('cancelled')
    expect(cancelled.details.relay.result?.error).toBe('方向跑偏')
    expect(cancelled.details.alreadySettled).toBe(false)

    // 重复取消保持幂等
    const repeat = await requireTool(mapA, 'steward_cancel_relay').execute('call-4', {
      relayId: routed.details.relay.relayId,
    }) as { details: { relay: { status: string }; alreadySettled: boolean } }
    expect(repeat.details.relay.status).toBe('cancelled')
    expect(repeat.details.alreadySettled).toBe(true)
  })
})

describe('Phase 2：实时纠偏、代答与 Worker 回报工具', () => {
  interface RouteResult {
    details: {
      relay: { relayId: string; assignmentId: string; sessionId: string }
      note: string
    }
  }

  function finishRunner(index: number, text: string): void {
    toolRunnerCallbacks[index]?.onComplete(
      [{ id: `m-${index}`, role: 'assistant', content: text, createdAt: Date.now() + 5 }],
      { resultSubtype: 'success' },
    )
  }

  test('Given 运行中转发 When 调用 steward_steer_relay Then 注入指令；空闲后提示改用 steward_route', async () => {
    const steerCalls: Array<{ sessionId: string; message: string; interrupt?: boolean }> = []
    headlessRegistry.setAgentSteerer(async (sessionId, message, opts) => {
      steerCalls.push({ sessionId, message, interrupt: opts?.interrupt })
    })
    try {
      const { ctx, projectA } = await setupSteward()
      const map = buildToolMap(ctx)
      const routed = await requireTool(map, 'steward_route').execute('call-1', {
        workspaceId: projectA.id,
        message: '重构构建脚本',
      }) as RouteResult

      const result = await requireTool(map, 'steward_steer_relay').execute('call-2', {
        assignmentId: routed.details.relay.assignmentId,
        message: '优先修复测试',
        interrupt: false,
      }) as { details: { relay: { relayId: string; status: string }; note: string } }

      expect(result.details.relay.relayId).toBe(routed.details.relay.relayId)
      expect(result.details.relay.status).toBe('running')
      expect(result.details.note).toContain('已注入')
      expect(steerCalls).toEqual([{
        sessionId: routed.details.relay.sessionId,
        message: '优先修复测试',
        interrupt: false,
      }])

      finishRunner(0, '已完成')
      await new Promise((resolve) => setTimeout(resolve, 40))
      await expect(requireTool(map, 'steward_steer_relay').execute('call-3', {
        relayId: routed.details.relay.relayId,
        message: '继续处理',
      })).rejects.toThrow('steward_route')
      expect(steerCalls).toHaveLength(1)
    } finally {
      headlessRegistry.setAgentSteerer(async () => {})
    }
  })

  test('Given 运行中 Worker 冒泡阻塞提问 When 调用 steward_answer_relay Then 代答并解阻塞', async () => {
    const { ctx, projectA } = await setupSteward()
    const map = buildToolMap(ctx)
    const routed = await requireTool(map, 'steward_route').execute('call-1', {
      workspaceId: projectA.id,
      message: '需要确认的任务',
    }) as RouteResult

    const { AgentEventBus } = await import('../agent-event-bus')
    const { askUserService } = await import('../agent-ask-user-service')
    const relayService = await import('../steward-relay-service')
    const bus = new AgentEventBus()
    relayService.registerStewardRelayEventBus(bus)
    const controller = new AbortController()
    const pendingAnswer = askUserService.handleAskUserQuestion(
      routed.details.relay.sessionId,
      { questions: [{ question: '是否升级依赖？', header: '确认', options: [{ label: '升级' }, { label: '跳过' }] }] },
      controller.signal,
      (request) => {
        bus.emit(routed.details.relay.sessionId, {
          kind: 'proma_event',
          event: { type: 'ask_user_request', request },
        })
      },
    )

    const blocked = relayService.listPendingStewardBlockedEvents(ctx.sessionId ?? '')[0]
    if (!blocked) throw new Error('应已生成阻塞提问')
    expect(blocked.question).toContain('是否升级依赖？')

    const answered = await requireTool(map, 'steward_answer_relay').execute('call-2', {
      blockedEventId: blocked.blockedEventId,
      answers: { '是否升级依赖？': '升级' },
    }) as { details: { relayId: string; assignmentId: string; answered: boolean; note: string } }

    expect(answered.details).toMatchObject({
      relayId: routed.details.relay.relayId,
      assignmentId: routed.details.relay.assignmentId,
      answered: true,
    })
    expect(answered.details.note).toContain('已回答阻塞提问')
    expect(relayService.listPendingStewardBlockedEvents(ctx.sessionId ?? '')).toHaveLength(0)

    const result = await pendingAnswer
    expect(result.behavior).toBe('allow')
    if (result.behavior === 'allow') {
      expect(result.updatedInput.answers).toEqual({ '是否升级依赖？': '升级' })
    }
  })

  test('Given 派出会话运行中 When 构造 Worker 回报工具 Then 仅暴露 steward_report 且不包含其他 steward_* 工具', async () => {
    const { ctx, projectA, sessionA } = await setupSteward()
    const map = buildToolMap(ctx)
    const routed = await requireTool(map, 'steward_route').execute('call-1', {
      workspaceId: projectA.id,
      message: '可回报的任务',
    }) as RouteResult
    const workerSessionId = routed.details.relay.sessionId

    const definitions = tools.buildStewardWorkerReportTools({ sessionId: workerSessionId })
    expect(definitions.map((definition) => definition.name)).toEqual(['steward_report'])
    expect(definitions.some((definition) => (
      definition.name.startsWith('steward_') && definition.name !== 'steward_report'
    ))).toBe(false)

    const reportTool = definitions[0]!
    const reported = await reportTool.execute(
      { kind: 'finding', message: '发现关键依赖冲突' } as never,
      { toolCallId: 'report-1' },
    ) as unknown as { details: { messageKind: string; relayId: string; assignmentId: string; note: string } }
    expect(reported.details).toMatchObject({
      messageKind: 'finding',
      relayId: routed.details.relay.relayId,
      assignmentId: routed.details.relay.assignmentId,
    })
    expect(reported.details.note).toContain('已向智能会话回报')

    // 非活跃派出会话（普通项目会话 / 智能会话本身 / 缺少会话 ID）不注入 steward_report。
    expect(tools.buildStewardWorkerReportTools({ sessionId: sessionA.id })).toEqual([])
    expect(tools.buildStewardWorkerReportTools({ sessionId: ctx.sessionId })).toEqual([])
    expect(tools.buildStewardWorkerReportTools({})).toEqual([])
  })
})
