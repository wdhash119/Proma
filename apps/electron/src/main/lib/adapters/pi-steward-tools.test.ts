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

import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'

const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV

let home = mkdtempSync(join(os.tmpdir(), 'proma-steward-tools-'))

mock.module('electron', () => ({
  app: {
    isPackaged: true,
    getPath: () => join(home, 'Library', 'Application Support'),
  },
  BrowserWindow: class {},
  clipboard: {},
  dialog: {},
  nativeImage: { createFromPath: () => ({}) },
  nativeTheme: {},
  powerMonitor: {},
  powerSaveBlocker: {},
  screen: {},
  shell: {},
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString('utf-8'),
  },
}))

mock.module('node:os', () => ({
  ...os,
  homedir: () => home,
}))

const busySessionIds = new Set<string>()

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
  configPaths.resetConfigDirCacheForTests()
  busySessionIds.clear()
  registry.setBusySessionIdProvider(() => [...busySessionIds])
  // 空转 runner：中继保持 running，避免未注册 runner 的异步失败落库干扰用例。
  headlessRegistry.setHeadlessAgentRunner(async () => {})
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
})

/** 构造工具表；fake SDK 只保留定义对象，便于直接调用 execute。 */
function buildToolMap(ctx: ToolContextInput): Map<string, FakeTool> {
  const definitions = tools.buildStewardTools(
    { defineTool: (definition: unknown) => definition },
    ctx,
  ) as FakeTool[]
  return new Map(definitions.map((definition) => [definition.name, definition]))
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
  return {
    stewardConfig,
    stewardWorkspace,
    stewardSession,
    projectA,
    projectB,
    sessionA,
    ctx: {
      sessionId: stewardSession.id,
      workspaceId: stewardWorkspace.id,
      channelId: 'test-channel',
      triggeredBy: 'user' as const,
    },
  }
}

describe('管家工具入口', () => {
  test('非管家工作区与委派子会话拿不到工具', async () => {
    const { projectA, stewardWorkspace } = await setupSteward()
    expect(tools.buildStewardTools({ defineTool: (definition: unknown) => definition }, {
      workspaceId: projectA.id,
      channelId: 'test-channel',
    })).toEqual([])
    expect(tools.buildStewardTools({ defineTool: (definition: unknown) => definition }, {
      workspaceId: stewardWorkspace.id,
      channelId: 'test-channel',
      triggeredBy: 'delegation',
    })).toEqual([])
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

    await expect(requireTool(map, 'steward_list_projects').execute('call-1', {})).rejects.toThrow('管家已停用')
    await expect(requireTool(map, 'steward_get_project').execute('call-2', { workspaceId: projectA.id }))
      .rejects.toThrow('管家已停用')
    await expect(requireTool(map, 'steward_status').execute('call-3', {})).rejects.toThrow('管家已停用')
    await expect(requireTool(map, 'steward_archive_project').execute('call-4', { workspaceId: projectA.id }))
      .rejects.toThrow('管家已停用')
    await expect(requireTool(map, 'steward_move_session').execute('call-5', {
      sessionId: sessionA.id,
      targetWorkspaceId: projectB.id,
    })).rejects.toThrow('管家已停用')
    await expect(requireTool(map, 'steward_archive_session').execute('call-6', { sessionId: sessionA.id }))
      .rejects.toThrow('管家已停用')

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
      .rejects.toThrow('不在管家管辖范围内')
    await expect(requireTool(map, 'steward_archive_project').execute('call-2', { workspaceId: projectB.id }))
      .rejects.toThrow('不在管家管辖范围内')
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
    })).rejects.toThrow('不在管家管辖范围内')
    expect(sessions.getAgentSessionMeta(outsider.id)?.workspaceId).toBe(projectA.id)
  })

  test('恢复归档项目走同一套管辖校验', async () => {
    const { projectA, projectB } = await setupSteward()
    manager.archiveAgentWorkspace(projectA.id)
    steward.updateStewardConfig({ scope: 'selected', workspaceIds: [projectA.id] })

    expect(tools.restoreManagedProject(projectA.id).archivedAt).toBeUndefined()
    expect(() => tools.restoreManagedProject(projectB.id)).toThrow('不在管家管辖范围内')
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
    expect(() => tools.assertStewardOriginSession('not-exist')).toThrow('不属于已启用的管家')
    expect(() => tools.assertStewardOriginSession(sessionA.id)).toThrow('不属于已启用的管家')
  })

  test('合法来源会话通过，停用后立即失效', async () => {
    const { stewardSession } = await setupSteward()

    expect(tools.assertStewardOriginSession(stewardSession.id).id).toBe(stewardSession.id)

    steward.disableSteward()
    expect(() => tools.assertStewardOriginSession(stewardSession.id)).toThrow('管家已停用')
  })

  test('IPC 复用同一套写操作：范围外、归档目标与执行中都被拦截', async () => {
    const { projectA, projectB, sessionA, stewardSession } = await setupSteward()
    steward.updateStewardConfig({ scope: 'selected', workspaceIds: [projectA.id] })

    expect(() => tools.assertStewardOriginSession(stewardSession.id)).not.toThrow()
    expect(() => tools.moveManagedSession(sessionA.id, projectB.id)).toThrow('不在管家管辖范围内')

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
    details: { relay: { modelId?: string; channelId?: string }; note: string }
  }

  test('Given 明确指定模型 When 转发 Then 中继用指定模型且渠道仍继承管家', async () => {
    const { ctx, projectA } = await setupSteward()
    const map = buildToolMap({ ...ctx, modelId: 'steward-model' })
    const result = await requireTool(map, 'steward_route').execute('call-1', {
      workspaceId: projectA.id,
      message: '只读列出文件名',
      modelId: 'requested-model',
    }) as RouteResult
    expect(result.details.relay.modelId).toBe('requested-model')
    expect(result.details.relay.channelId).toBe('test-channel')
  })

  test('Given 未指定模型 When 转发 Then 继承管家会话模型（既有行为不变）', async () => {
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

  test('Given 管家会话未显式选模型 When 未指定转发 Then 模型保持为空', async () => {
    const { ctx, projectA } = await setupSteward()
    const map = buildToolMap(ctx)
    const result = await requireTool(map, 'steward_route').execute('call-1', {
      workspaceId: projectA.id,
      message: '只读列出文件名',
    }) as RouteResult
    expect(result.details.relay.modelId).toBeUndefined()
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

  test('Given 管家已停用 When 列出渠道 Then 拒绝', async () => {
    const { ctx } = await setupSteward()
    // 停用前已拿到的工具表，停用后 execute 必须全部失效
    const map = buildToolMap(ctx)
    await steward.disableSteward()

    await expect(requireTool(map, 'steward_list_channels').execute('call-1', {})).rejects.toThrow('管家已停用')
  })
})
