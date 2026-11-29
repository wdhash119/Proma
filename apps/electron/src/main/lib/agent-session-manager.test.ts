import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'

type AgentSessionManager = typeof import('./agent-session-manager')
type AgentSessionContextPrompt = typeof import('./agent-session-context-prompt')

let manager: AgentSessionManager
let contextPrompt: AgentSessionContextPrompt
let tempHome: string
const originalHome = process.env.HOME
// Windows 的 os.homedir() 优先读 USERPROFILE：只设 HOME 会让夹具落到真实用户目录。
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV

// agent-session-manager loads Pi lazily for fork/rewind, so this focused fake isolates
// entry-tree semantics without requiring a real Pi session JSONL fixture.
mock.module('@earendil-works/pi-coding-agent', () => ({
  SessionManager: {
    open: (sessionFile: string) => ({
      createBranchedSession: (entryId: string) => {
        const branchFile = join(tempHome, `.pi-branch-${entryId}.jsonl`)
        writeFileSync(branchFile, '', 'utf-8')
        return branchFile
      },
      getSessionFile: () => sessionFile,
      getSessionId: () => 'pi-test-session',
      getEntry: (entryId: string) => entryId === 'entry-keep' ? { id: entryId } : undefined,
    }),
    forkFrom: (_branchFile: string) => {
      const forkFile = join(tempHome, '.pi-fork.jsonl')
      writeFileSync(forkFile, '', 'utf-8')
      return {
        getSessionFile: () => forkFile,
        getSessionId: () => 'pi-fork-session',
        getEntry: (entryId: string) => entryId === 'entry-keep' ? { id: entryId } : undefined,
      }
    },
  },
}))

mock.module('electron', () => ({
  app: {
    isPackaged: true,
    getPath: () => join(process.env.HOME ?? tempHome, 'Library', 'Application Support'),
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
  homedir: () => tempHome,
}))

function jsonl(rows: string[]): string {
  return rows.join('\n') + '\n'
}

function writeAgentSessionJsonl(sessionId: string, rows: string[]): void {
  const dir = join(tempHome, '.proma', 'agent-sessions')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${sessionId}.jsonl`), jsonl(rows), 'utf-8')
}

function writeAgentSessionsIndex(sessions: Array<{
  id: string
  title: string
  workspaceId: string
  createdAt: number
  updatedAt: number
  agentRuntime?: string
  agentCwdMode?: 'project' | 'session'
  sdkSessionId?: string
  piSessionFile?: string
  piEntryBindings?: Record<string, string>
  activeWorktree?: { path: string; mainRepoRoot: string; branch: string; selectedAt: number }
  checkoutHistory?: Array<{
    kind: 'worktree' | 'project' | 'workbench'
    path: string
    mainRepoRoot?: string
    branch?: string
    baseCommit?: string
    since: number
  }>
  forkSourceSdkSessionId?: string
  resumeAtMessageUuid?: string
  archived?: boolean
  changeRequests?: Array<Record<string, unknown>>
  personaId?: string
  delegationPolicy?: { mode: 'default' | 'inherit' | 'specified'; channelId?: string; modelId?: string }
  sessionWorkbenchLayout?: 'legacy-context' | 'root'
}>): void {
  const dir = join(tempHome, '.proma')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'agent-sessions.json'), JSON.stringify({ version: 1, sessions }), 'utf-8')
}

function writeAgentWorkspacesIndex(workspaces: Array<{
  id: string
  name: string
  slug: string
  createdAt: number
  updatedAt: number
}>): void {
  const dir = join(tempHome, '.proma')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'agent-workspaces.json'), JSON.stringify({ version: 2, workspaces }), 'utf-8')
}

function createIndexedSessions(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `session-${index}`,
    title: `会话 ${index}`,
    workspaceId: 'workspace-a',
    createdAt: index,
    updatedAt: index,
  }))
}

beforeAll(async () => {
  tempHome = mkdtempSync(join(os.tmpdir(), 'proma-agent-session-manager-'))
  process.env.HOME = tempHome
  process.env.USERPROFILE = tempHome
  process.env.PROMA_DEV = '0'
  // 全量混跑时 config-paths 可能已被更早的文件加载并缓存真实 ~/.proma：
  // 必须在动态 import 被测模块前完整重置，否则夹具会写进真实索引。
  const { resetConfigDirCacheForTests } = await import('./config-paths')
  resetConfigDirCacheForTests()
  manager = await import('./agent-session-manager')
  contextPrompt = await import('./agent-session-context-prompt')
})

afterAll(async () => {
  if (originalHome === undefined) {
    delete process.env.HOME
  } else {
    process.env.HOME = originalHome
  }
  if (originalUserProfile === undefined) {
    delete process.env.USERPROFILE
  } else {
    process.env.USERPROFILE = originalUserProfile
  }
  if (originalPromaDev === undefined) {
    delete process.env.PROMA_DEV
  } else {
    process.env.PROMA_DEV = originalPromaDev
  }
  // 先恢复环境再重置缓存，避免本文件的 tempHome 反向污染后续文件的 fixture。
  const { resetConfigDirCacheForTests } = await import('./config-paths')
  resetConfigDirCacheForTests()
  rmSync(tempHome, { recursive: true, force: true })
})

describe('Agent 会话 JSONL 读取', () => {
  test('Given 会话 JSONL 混入损坏行 When 读取 SDKMessage Then 跳过坏行并保留其它消息', () => {
    writeAgentSessionJsonl('session-with-bad-line', [
      JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: '你好' }] }, parent_tool_use_id: null }),
      '{ 这不是合法 JSON',
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '仍然可读' }] }, parent_tool_use_id: null }),
    ])

    const messages = manager.getAgentSessionSDKMessages('session-with-bad-line')

    expect(messages.map((message) => message.type)).toEqual(['user', 'assistant'])
  })

  test('Given 会话 JSONL 存在损坏行 When 截断 SDKMessage Then 抛错避免重写不完整历史', () => {
    writeAgentSessionJsonl('session-truncate-bad-line', [
      JSON.stringify({ type: 'assistant', uuid: 'assistant-1', message: { content: [{ type: 'text', text: '完成' }] } }),
      '{ 这不是合法 JSON',
    ])

    expect(() => manager.truncateSDKMessages('session-truncate-bad-line', 'assistant-1'))
      .toThrow('JSONL 第 2 行解析失败')
  })
})

describe('Agent 会话 runtime 元数据', () => {
  test('Given 已保存 OpenAI medium 默认值 When 新建会话 Then 始终创建并持久化 Pi 会话', () => {
    const settingsPath = join(tempHome, '.proma', 'settings.json')
    mkdirSync(join(tempHome, '.proma'), { recursive: true })
    writeFileSync(settingsPath, JSON.stringify({
      agentThinking: { type: 'adaptive' },
      agentEffort: 'max',
      defaultOpenAIThinkingLevel: 'medium',
    }), 'utf-8')

    try {
      const session = manager.createAgentSession('默认内核会话')

      expect(session.reasoningLevel).toBe('medium')
      expect(manager.getAgentSessionMeta(session.id)?.reasoningLevel).toBe('medium')
    } finally {
      rmSync(settingsPath, { force: true })
    }
  })

  test('Given 历史 Claude 会话 When 读取并尝试分叉或回退 Then 迁移为只读 transcript 并拒绝续接', async () => {
    writeAgentSessionsIndex([{
      id: 'legacy-claude-session',
      title: '历史 Claude 会话',
      workspaceId: 'workspace-a',
      createdAt: 1,
      updatedAt: 1,
      agentRuntime: 'claude',
      sdkSessionId: 'claude-artifact',
      piSessionFile: '/tmp/not-a-pi-session.jsonl',
      piEntryBindings: { 'assistant-1': 'entry-1' },
      forkSourceSdkSessionId: 'claude-source',
      resumeAtMessageUuid: 'assistant-1',
    }, {
      id: 'legacy-implicit-session',
      title: '缺少 runtime 的历史会话',
      workspaceId: 'workspace-a',
      createdAt: 2,
      updatedAt: 2,
    }])

    const migrated = manager.getAgentSessionMeta('legacy-claude-session')
    const implicitlyMigrated = manager.getAgentSessionMeta('legacy-implicit-session')

    expect(migrated).toMatchObject({
      legacyTranscript: { sourceRuntime: 'claude', continuationRequired: true },
    })
    expect(migrated?.sdkSessionId).toBeUndefined()
    expect(migrated?.piSessionFile).toBeUndefined()
    expect(migrated?.piEntryBindings).toBeUndefined()
    expect(implicitlyMigrated?.legacyTranscript).toEqual({ sourceRuntime: 'claude', continuationRequired: true })
    await expect(manager.forkAgentSession({ sessionId: 'legacy-claude-session', upToMessageUuid: 'assistant-1' }))
      .rejects.toThrow('历史 Claude transcript 为只读')
    await expect(manager.rewindPiAgentSession('legacy-claude-session', 'assistant-1'))
      .rejects.toThrow('历史 Claude transcript 为只读')
  })

  test('Given Pi session moved to another workspace When metadata is persisted Then clears the cwd-bound artifact and bindings', () => {
    writeAgentWorkspacesIndex([
      { id: 'workspace-a', name: '工作区 A', slug: 'workspace-a', createdAt: 1, updatedAt: 1 },
      { id: 'workspace-b', name: '工作区 B', slug: 'workspace-b', createdAt: 1, updatedAt: 1 },
    ])
    const oldWorktreePath = join(tempHome, 'old-project-worktree')
    mkdirSync(oldWorktreePath, { recursive: true })
    writeAgentSessionsIndex([{
      id: 'pi-session-to-move',
      title: 'Pi 会话',
      workspaceId: 'workspace-a',
      createdAt: 1,
      updatedAt: 1,
      agentRuntime: 'pi',
      agentCwdMode: 'project',
      sdkSessionId: 'pi-session-id',
      piSessionFile: '/tmp/pi-session.jsonl',
      piEntryBindings: { 'assistant-1': 'entry-1' },
      activeWorktree: { path: oldWorktreePath, mainRepoRoot: oldWorktreePath, branch: 'feat', selectedAt: 1 },
      checkoutHistory: [{
        kind: 'worktree',
        path: oldWorktreePath,
        mainRepoRoot: oldWorktreePath,
        branch: 'feat',
        since: 1,
      }],
    }])
    mkdirSync(join(tempHome, '.proma', 'agent-workspaces', 'workspace-a', 'pi-session-to-move'), { recursive: true })

    expect(manager.resolveAgentCwd({ slug: 'workspace-a' }, 'pi-session-to-move')).toBe(oldWorktreePath)
    const moved = manager.moveSessionToWorkspace('pi-session-to-move', 'workspace-b')

    expect(moved.workspaceId).toBe('workspace-b')
    expect(moved.sdkSessionId).toBeUndefined()
    expect(moved.piSessionFile).toBeUndefined()
    expect(moved.piEntryBindings).toBeUndefined()
    expect(moved.activeWorktree).toBeUndefined()
    // 旧 worktree 目录仍在，但迁移后必须从新工作区默认检出重新开始。
    expect(moved.checkoutHistory).toEqual([{
      kind: 'project',
      path: join(tempHome, '.proma', 'agent-workspaces', 'workspace-b', 'workspace-files'),
      since: 0,
    }])
    expect(manager.resolveAgentCwd({ slug: 'workspace-b' }, 'pi-session-to-move'))
      .toBe(join(tempHome, '.proma', 'agent-workspaces', 'workspace-b', 'workspace-files'))
    expect(existsSync(join(tempHome, '.proma', 'agent-workspaces', 'workspace-b', 'pi-session-to-move'))).toBe(true)
  })

  test('Given 活动 worktree 目录仍在 When 清除 worktree Then cwd 回到项目默认检出', () => {
    writeAgentWorkspacesIndex([
      { id: 'workspace-a', name: '工作区 A', slug: 'workspace-a', createdAt: 1, updatedAt: 1 },
    ])
    const oldWorktreePath = join(tempHome, 'clear-project-worktree')
    mkdirSync(oldWorktreePath, { recursive: true })
    writeAgentSessionsIndex([{
      id: 'session-clear-worktree',
      title: '清除 worktree 会话',
      workspaceId: 'workspace-a',
      createdAt: 1,
      updatedAt: 1,
      agentRuntime: 'pi',
      agentCwdMode: 'project',
      activeWorktree: { path: oldWorktreePath, mainRepoRoot: oldWorktreePath, branch: 'feat', selectedAt: 1 },
      checkoutHistory: [{
        kind: 'worktree',
        path: oldWorktreePath,
        mainRepoRoot: oldWorktreePath,
        branch: 'feat',
        since: 1,
      }],
    }])

    const session = manager.getAgentSessionMeta('session-clear-worktree')!
    expect(manager.resolveAgentCwd({ slug: 'workspace-a' }, session.id)).toBe(oldWorktreePath)

    const updates = manager.buildWorktreeClearUpdates(session)
    manager.updateAgentSessionMeta(session.id, updates)

    const projectPath = join(tempHome, '.proma', 'agent-workspaces', 'workspace-a', 'workspace-files')
    expect(manager.getAgentSessionMeta(session.id)?.activeWorktree).toBeUndefined()
    expect(manager.resolveAgentCwd({ slug: 'workspace-a' }, session.id)).toBe(projectPath)
  })

  test('Given 新安装用户保存关闭思考 When 连续新建会话 Then 不被旧版迁移改回 high', () => {
    const settingsPath = join(tempHome, '.proma', 'settings.json')
    const indexPath = join(tempHome, '.proma', 'agent-sessions.json')
    const indexBackupPath = `${indexPath}.bak`
    mkdirSync(join(tempHome, '.proma'), { recursive: true })
    rmSync(indexPath, { force: true })
    rmSync(indexBackupPath, { force: true })
    writeFileSync(settingsPath, JSON.stringify({
      agentThinking: { type: 'adaptive' },
      agentEffort: 'medium',
      defaultOpenAIThinkingLevel: 'off',
    }), 'utf-8')

    try {
      const firstSession = manager.createAgentSession('关闭思考会话一')
      const secondSession = manager.createAgentSession('关闭思考会话二')

      expect(manager.getAgentSessionMeta(firstSession.id)?.reasoningLevel).toBe('off')
      expect(manager.getAgentSessionMeta(secondSession.id)?.reasoningLevel).toBe('off')
    } finally {
      rmSync(settingsPath, { force: true })
      rmSync(indexPath, { force: true })
      rmSync(indexBackupPath, { force: true })
    }
  })

  test('Given session settings When updating Then persists reasoning depth per session', () => {
    const session = manager.createAgentSession('Codex 会话')

    const updated = manager.updateAgentSessionMeta(session.id, { reasoningLevel: 'xhigh' })

    expect(updated.reasoningLevel).toBe('xhigh')
    expect(manager.getAgentSessionMeta(session.id)).toMatchObject({ reasoningLevel: 'xhigh' })
  })

  test('Given a session When star state is updated Then it persists without changing freshness or archive state', () => {
    const session = manager.createAgentSession('星标会话')
    const archived = manager.updateAgentSessionMeta(session.id, { archived: true })

    const updated = manager.updateAgentSessionMeta(session.id, { starred: true })

    expect(updated).toMatchObject({ starred: true, archived: true })
    expect(updated.updatedAt).toBe(archived.updatedAt)
    expect(manager.getAgentSessionMeta(session.id)).toMatchObject({ starred: true, archived: true })
  })
})

describe('Agent 会话正文搜索', () => {
  test('Given 用户/助手正文和内部块 When 搜索 Then 只返回最多两个不同正文消息命中', async () => {
    writeAgentSessionsIndex([{
      id: 'search-content-session',
      title: '正文搜索测试',
      workspaceId: 'workspace-a',
      createdAt: 1,
      updatedAt: 1,
    }])
    writeAgentSessionJsonl('search-content-session', [
      JSON.stringify({
        type: 'assistant',
        uuid: 'assistant-internal',
        message: {
          content: [
            { type: 'thinking', thinking: '命中词隐藏思考' },
            { type: 'tool_use', name: 'Read', input: { query: '命中词工具参数' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'user-1',
        message: { content: [{ type: 'text', text: '用户正文命中词' }] },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'assistant-1',
        message: { content: [{ type: 'text', text: '助手正文命中词' }] },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'tool-result-user',
        message: { content: [{ type: 'tool_result', content: '命中词工具结果' }] },
      }),
    ])

    const results = await manager.searchAgentSessionMessages('命中词')

    expect(results).toHaveLength(2)
    expect(results.map((result) => result.messageId)).toEqual(['user-1', 'assistant-1'])
    expect(results.every((result) => result.role === 'user' || result.role === 'assistant')).toBe(true)
  })

  test('Given 单会话中有多个不同质量的命中 When 搜索 Then 只保留两条最佳结果并让 user 同分优先', async () => {
    writeAgentSessionsIndex([{
      id: 'ranked-search-session',
      title: '排序搜索测试',
      workspaceId: 'workspace-a',
      createdAt: 1,
      updatedAt: 1,
    }])
    writeAgentSessionJsonl('ranked-search-session', [
      JSON.stringify({ type: 'assistant', uuid: 'fuzzy', message: { content: [{ type: 'text', text: '搜索优方案' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'fragment', message: { content: [{ type: 'text', text: '搜索优化内容' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'assistant-exact', message: { content: [{ type: 'text', text: '搜索优化方案' }] } }),
      JSON.stringify({ type: 'user', uuid: 'user-exact', message: { content: [{ type: 'text', text: '搜索优化方案' }] } }),
    ])

    const results = await manager.searchAgentSessionMessages('搜索优化方案')

    expect(results.map((result) => result.messageId)).toEqual(['user-exact', 'assistant-exact'])
    expect(results.map((result) => result.role)).toEqual(['user', 'assistant'])
  })

  test('Given 重复的 Agent SDK snapshot When 搜索 Then 每个 messageId 只返回最佳命中一次', async () => {
    writeAgentSessionsIndex([{
      id: 'deduplicated-search-session',
      title: '去重搜索测试',
      workspaceId: 'workspace-a',
      createdAt: 1,
      updatedAt: 1,
    }])
    writeAgentSessionJsonl('deduplicated-search-session', [
      JSON.stringify({ type: 'assistant', uuid: 'duplicate', message: { content: [{ type: 'text', text: '搜索优方案' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'duplicate', message: { content: [{ type: 'text', text: '搜索优化方案' }] } }),
      JSON.stringify({ type: 'user', uuid: 'user-exact', message: { content: [{ type: 'text', text: '搜索优化方案' }] } }),
    ])

    const results = await manager.searchAgentSessionMessages('搜索优化方案')

    expect(results.map((result) => result.messageId)).toEqual(['user-exact', 'duplicate'])
    expect(results).toHaveLength(2)
  })

  test('Given 超过 100 个命中会话 When 搜索 Then 最多返回 100 个会话且每个最多两个命中', async () => {
    const sessions = createIndexedSessions(101)
    writeAgentSessionsIndex(sessions)
    for (const session of sessions) {
      writeAgentSessionJsonl(session.id, [
        JSON.stringify({ type: 'user', uuid: `${session.id}-1`, message: { content: [{ type: 'text', text: '命中词一' }] } }),
        JSON.stringify({ type: 'assistant', uuid: `${session.id}-2`, message: { content: [{ type: 'text', text: '命中词二' }] } }),
        JSON.stringify({ type: 'user', uuid: `${session.id}-3`, message: { content: [{ type: 'text', text: '命中词三' }] } }),
      ])
    }

    const results = await manager.searchAgentSessionMessages('命中词')
    const sessionIds = new Set(results.map((result) => result.sessionId))

    expect(sessionIds).toHaveLength(100)
    expect(results).toHaveLength(200)
    expect([...sessionIds][0]).toBe('session-100')
    expect(results.filter((result) => result.sessionId === 'session-100')).toHaveLength(2)
  })
})

describe('Agent 会话引用搜索', () => {
  test('Given 工作区有超过 20 个会话 When 请求最近 200 条 Then 按更新时间返回 200 条', async () => {
    writeAgentSessionsIndex(createIndexedSessions(220))

    const results = await manager.searchAgentSessionReferences({
      workspaceId: 'workspace-a',
      limit: 200,
    })

    expect(results).toHaveLength(200)
    expect(results[0]?.sessionId).toBe('session-219')
    expect(results.at(-1)?.sessionId).toBe('session-20')
    expect(results.every((result) => result.matchSource === 'recent')).toBe(true)
  })

  test('Given 请求数量超过性能上限 When 搜索可引用会话 Then 最多返回 200 条', async () => {
    writeAgentSessionsIndex(createIndexedSessions(220))

    const results = await manager.searchAgentSessionReferences({
      workspaceId: 'workspace-a',
      limit: 500,
    })

    expect(results).toHaveLength(200)
  })

  test('Given 未指定工作区 When 搜索可引用会话 Then 返回全部工作区的最近会话并标示来源', async () => {
    writeAgentWorkspacesIndex([
      { id: 'workspace-a', name: '产品研发', slug: 'product-dev', createdAt: 1, updatedAt: 1 },
      { id: 'workspace-b', name: '客户支持', slug: 'customer-support', createdAt: 2, updatedAt: 2 },
      { id: 'workspace-c', name: '当前项目', slug: 'current-project', createdAt: 3, updatedAt: 3 },
    ])
    writeAgentSessionsIndex([
      { id: 'workspace-a-session', title: '同名会话', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1 },
      { id: 'workspace-b-session', title: '同名会话', workspaceId: 'workspace-b', createdAt: 2, updatedAt: 2 },
      { id: 'current-session', title: '当前会话', workspaceId: 'workspace-c', createdAt: 3, updatedAt: 3 },
    ])

    const results = await manager.searchAgentSessionReferences({
      excludeSessionId: 'current-session',
      limit: 200,
    })

    expect(results).toMatchObject([
      { sessionId: 'workspace-b-session', workspaceName: '客户支持', workspaceSlug: 'customer-support' },
      { sessionId: 'workspace-a-session', workspaceName: '产品研发', workspaceSlug: 'product-dev' },
    ])
  })

  test('Given 消息内容命中 When 搜索可引用会话 Then 异步返回匹配片段和工作区来源', async () => {
    writeAgentWorkspacesIndex([
      { id: 'workspace-b', name: '客户支持', slug: 'customer-support', createdAt: 1, updatedAt: 1 },
    ])
    writeAgentSessionsIndex([
      { id: 'message-session', title: '项目讨论', workspaceId: 'workspace-b', createdAt: 1, updatedAt: 1 },
    ])
    writeAgentSessionJsonl('message-session', [
      JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: '需要核对跨工作区的会话引用。' }] } }),
    ])

    const results = await manager.searchAgentSessionReferences({ query: '跨工作区' })

    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({
      sessionId: 'message-session',
      workspaceName: '客户支持',
      workspaceSlug: 'customer-support',
      matchSource: 'message',
      snippet: expect.stringContaining('跨工作区'),
    })
  })

  test('Given 正文扫描预算耗尽 When 较旧会话标题命中 Then 仍返回标题命中结果', async () => {
    const scannedSessions = Array.from({ length: 50 }, (_, index) => ({
      id: `body-scan-${index}`,
      title: `普通会话 ${index}`,
      workspaceId: 'workspace-a',
      createdAt: 100 - index,
      updatedAt: 100 - index,
    }))
    writeAgentSessionsIndex([
      ...scannedSessions,
      { id: 'older-title-match', title: '目标会话', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1 },
    ])
    for (const session of scannedSessions) {
      writeAgentSessionJsonl(session.id, [
        JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: '没有匹配内容' }] } }),
      ])
    }

    const results = await manager.searchAgentSessionReferences({ query: '目标' })

    expect(results).toMatchObject([{ sessionId: 'older-title-match', matchSource: 'title' }])
  })

  test('Given 正文命中在单文件扫描上限之后 When 搜索引用 Then 不读取超出输入补全预算的历史', async () => {
    writeAgentSessionsIndex([
      { id: 'oversized-session', title: '大历史', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1 },
    ])
    writeAgentSessionJsonl('oversized-session', [
      JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'text', text: `${'x'.repeat(300 * 1024)}隐藏关键词` }] },
      }),
    ])

    const results = await manager.searchAgentSessionReferences({ query: '隐藏关键词' })

    expect(results).toEqual([])
  })
})

describe('Pi entry binding recovery', () => {
  test('Given Pi branch excludes later entries When fork Then keeps only bindings in the fork artifact', async () => {
    const piSessionFile = join(tempHome, '.pi-source-fork.jsonl')
    writeFileSync(piSessionFile, '', 'utf-8')
    writeAgentSessionsIndex([{
      id: 'pi-fork-source', title: 'Pi source', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1,
      agentRuntime: 'pi', sdkSessionId: 'pi-source-session', piSessionFile,
      piEntryBindings: {
        'assistant-keep': 'entry-keep',
        'assistant-stale': 'entry-stale',
        'assistant-missing': 'missing-entry',
      },
    }])
    writeAgentSessionJsonl('pi-fork-source', [
      JSON.stringify({ type: 'user', uuid: 'user-1', message: { content: [{ type: 'text', text: '开始' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'assistant-keep', message: { content: [{ type: 'text', text: '保留' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'assistant-stale', message: { content: [{ type: 'text', text: '丢弃' }] } }),
    ])

    const forked = await manager.forkAgentSession({ sessionId: 'pi-fork-source', upToMessageUuid: 'assistant-keep' })

    expect(forked.piEntryBindings).toEqual({ 'assistant-keep': 'entry-keep' })
    expect(manager.getAgentSessionMeta(forked.id)?.piEntryBindings).toEqual({ 'assistant-keep': 'entry-keep' })
    expect(forked.piSessionFile && existsSync(forked.piSessionFile)).toBe(true)
  })

  test('Given forkKind=retry When fork Then 标题带 (重新问) 且不写探索元数据', async () => {
    const piSessionFile = join(tempHome, '.pi-source-retry.jsonl')
    writeFileSync(piSessionFile, '', 'utf-8')
    writeAgentSessionsIndex([{
      id: 'pi-retry-source', title: 'Pi retry', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1,
      agentRuntime: 'pi', sdkSessionId: 'pi-source-session', piSessionFile,
      piEntryBindings: { 'assistant-keep': 'entry-keep' },
    }])
    writeAgentSessionJsonl('pi-retry-source', [
      JSON.stringify({ type: 'user', uuid: 'user-1', message: { content: [{ type: 'text', text: '开始' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'assistant-keep', message: { content: [{ type: 'text', text: '保留' }] } }),
      JSON.stringify({ type: 'user', uuid: 'user-2', message: { content: [{ type: 'text', text: '原问题' }] } }),
    ])

    const forked = await manager.forkAgentSession({
      sessionId: 'pi-retry-source',
      upToMessageUuid: 'assistant-keep',
      forkKind: 'retry',
    })

    expect(forked.title).toBe('Pi retry (重新问)')
    expect(forked.explorationParentSessionId).toBeUndefined()
    expect(forked.explorationSourceLabel).toBeUndefined()
  })

  test('Given forkKind=explore When fork Then 标题保持 (fork) 并写入探索元数据', async () => {
    const piSessionFile = join(tempHome, '.pi-source-explore.jsonl')
    writeFileSync(piSessionFile, '', 'utf-8')
    writeAgentSessionsIndex([{
      id: 'pi-explore-source', title: 'Pi explore', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1,
      agentRuntime: 'pi', sdkSessionId: 'pi-source-session', piSessionFile,
      piEntryBindings: { 'assistant-keep': 'entry-keep' },
    }])
    writeAgentSessionJsonl('pi-explore-source', [
      JSON.stringify({ type: 'user', uuid: 'user-1', message: { content: [{ type: 'text', text: '开始' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'assistant-keep', message: { content: [{ type: 'text', text: '保留' }] } }),
    ])

    const forked = await manager.forkAgentSession({
      sessionId: 'pi-explore-source',
      upToMessageUuid: 'assistant-keep',
      forkKind: 'explore',
      explorationSourceLabel: '这条 Agent 回复',
    })

    expect(forked.title).toBe('Pi explore (fork)')
    expect(forked.explorationParentSessionId).toBe('pi-explore-source')
    expect(forked.explorationSourceLabel).toBe('这条 Agent 回复')
  })

  test('Given 未传 forkKind When fork Then 标题保持 (fork)', async () => {
    const piSessionFile = join(tempHome, '.pi-source-default.jsonl')
    writeFileSync(piSessionFile, '', 'utf-8')
    writeAgentSessionsIndex([{
      id: 'pi-default-source', title: 'Pi default', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1,
      agentRuntime: 'pi', sdkSessionId: 'pi-source-session', piSessionFile,
      piEntryBindings: { 'assistant-keep': 'entry-keep' },
    }])
    writeAgentSessionJsonl('pi-default-source', [
      JSON.stringify({ type: 'user', uuid: 'user-1', message: { content: [{ type: 'text', text: '开始' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'assistant-keep', message: { content: [{ type: 'text', text: '保留' }] } }),
    ])

    const forked = await manager.forkAgentSession({
      sessionId: 'pi-default-source',
      upToMessageUuid: 'assistant-keep',
    })

    expect(forked.title).toBe('Pi default (fork)')
    expect(forked.explorationParentSessionId).toBeUndefined()
  })

  test('Given 源会话带人设与委派策略 When 以其为模板新建会话 Then 继承会话级设定', () => {
    writeAgentWorkspacesIndex([
      { id: 'workspace-a', name: '工作区 A', slug: 'workspace-a', createdAt: 1, updatedAt: 1 },
    ])
    writeAgentSessionsIndex([{
      id: 'retry-source-session',
      title: '源会话',
      workspaceId: 'workspace-a',
      createdAt: 1,
      updatedAt: 1,
      agentRuntime: 'pi',
      agentCwdMode: 'session',
      sessionWorkbenchLayout: 'legacy-context',
      personaId: 'persona-writer',
      delegationPolicy: { mode: 'inherit' },
    }])

    const created = manager.createAgentSessionLikeSource('retry-source-session')

    // 标题后缀与 forkKind=retry 对齐，让两个入口在侧栏里看得出同一用途。
    expect(created.title).toBe('源会话 (重新问)')
    expect(created.workspaceId).toBe('workspace-a')
    expect(created.agentCwdMode).toBe('session')
    expect(created.sessionWorkbenchLayout).toBe('legacy-context')
    expect(created.personaId).toBe('persona-writer')
    expect(created.delegationPolicy).toEqual({ mode: 'inherit' })

    // 返回值必须与持久化结果一致，否则侧栏与输入框会读到旧值。
    const persisted = manager.getAgentSessionMeta(created.id)
    expect(persisted?.personaId).toBe('persona-writer')
    expect(persisted?.delegationPolicy).toEqual({ mode: 'inherit' })
    expect(persisted?.agentCwdMode).toBe('session')
    expect(persisted?.sessionWorkbenchLayout).toBe('legacy-context')
  })

  test('Given 源会话不存在 When 以其为模板新建会话 Then 报错而不是建出无源会话', () => {
    writeAgentSessionsIndex([])

    expect(() => manager.createAgentSessionLikeSource('missing-source')).toThrow('Agent 会话不存在')
  })

  test('Given rewind excludes transcript and artifact entries When rewinding Then keeps only valid retained assistant bindings', async () => {
    const piSessionFile = join(tempHome, '.pi-source-rewind.jsonl')
    writeFileSync(piSessionFile, '', 'utf-8')
    writeAgentSessionsIndex([{
      id: 'pi-rewind-source', title: 'Pi rewind', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1,
      agentRuntime: 'pi', sdkSessionId: 'pi-source-session', piSessionFile,
      piEntryBindings: {
        'assistant-keep': 'entry-keep',
        'assistant-stale': 'entry-stale',
        'assistant-alias': 'entry-keep',
        'assistant-broken': 'missing-entry',
      },
    }])
    writeAgentSessionJsonl('pi-rewind-source', [
      JSON.stringify({ type: 'user', uuid: 'user-1', message: { content: [{ type: 'text', text: '开始' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'assistant-keep', message: { content: [{ type: 'text', text: '保留' }] } }),
      JSON.stringify({ type: 'user', uuid: 'user-after', message: { content: [{ type: 'text', text: '后续' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'assistant-stale', message: { content: [{ type: 'text', text: '丢弃' }] } }),
    ])

    const retainedCount = await manager.rewindPiAgentSession('pi-rewind-source', 'assistant-keep')

    expect(retainedCount).toBe(2)
    expect(manager.getAgentSessionMeta('pi-rewind-source')?.piEntryBindings).toEqual({ 'assistant-keep': 'entry-keep' })
    expect(manager.getAgentSessionSDKMessages('pi-rewind-source').map((message) => (message as { uuid?: string }).uuid))
      .toEqual(['user-1', 'assistant-keep'])
  })
})

describe('Agent 会话引用 prompt', () => {
  test('Given 用户显式引用跨工作区会话 When 构建发送 prompt Then 保留该会话上下文', () => {
    writeAgentSessionsIndex([
      { id: 'current-session', title: '当前工作区会话', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1 },
      { id: 'other-workspace-session', title: '其他工作区会话', workspaceId: 'workspace-b', createdAt: 2, updatedAt: 2 },
    ])

    const processWithResourcesPath = process as NodeJS.Process & { resourcesPath?: string }
    const originalResourcesPath = processWithResourcesPath.resourcesPath
    processWithResourcesPath.resourcesPath = tempHome
    try {
      const prompt = contextPrompt.buildReferencedSessionsPrompt(
        'current-session',
        ['other-workspace-session'],
      )

      expect(prompt).toContain('id="other-workspace-session"')
      expect(prompt).toContain('title="其他工作区会话"')
      expect(prompt).not.toContain('同工作区')
    } finally {
      Object.defineProperty(processWithResourcesPath, 'resourcesPath', {
        value: originalResourcesPath,
        configurable: true,
        writable: true,
      })
    }
  })
})

describe('Agent 会话删除墓碑', () => {
  test('Given 已删除会话的晚到 SDK 输出 When 追加 Then 不重新创建 transcript', () => {
    const id = 'deleted-session-late-output'
    writeAgentSessionsIndex([{ id, title: '待删除会话', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1 }])
    writeAgentSessionJsonl(id, [JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: '原始消息' }] } })])

    manager.markAgentSessionDeleting(id)
    manager.deleteAgentSession(id)
    manager.appendSDKMessages(id, [{ type: 'result', subtype: 'success' } as never])

    expect(manager.getAgentSessionMeta(id)).toBeUndefined()
    expect(existsSync(join(tempHome, '.proma', 'agent-sessions', `${id}.jsonl`))).toBe(false)
  })
})

describe('Live Compact sidecar 清理', () => {
  function writeSidecarFixture(artifactSuffix: string): { piSessionFile: string; sidecar: string } {
    const dir = join(tempHome, '.proma', 'sdk-config', 'sessions')
    mkdirSync(dir, { recursive: true })
    const piSessionFile = join(dir, `artifact-${artifactSuffix}.jsonl`)
    writeFileSync(piSessionFile, '', 'utf-8')
    const sidecar = `${piSessionFile}.spine.jsonl`
    writeFileSync(sidecar, `${JSON.stringify({ id: 'entry-1', text: '原文' })}\n`, 'utf-8')
    return { piSessionFile, sidecar }
  }

  test('Given 会话带 Pi artifact 与 sidecar When 删除会话 Then 连带删除 sidecar', () => {
    const id = 'session-with-spine-sidecar'
    const { piSessionFile, sidecar } = writeSidecarFixture('with-sidecar')
    // agentRuntime: 'pi' 避免索引迁移把旧会话判成退役 Claude 并清空 piSessionFile。
    writeAgentSessionsIndex([{ id, title: '带存档会话', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1, agentRuntime: 'pi', piSessionFile }])

    expect(existsSync(sidecar)).toBe(true)
    manager.deleteAgentSession(id)

    expect(existsSync(sidecar)).toBe(false)
    // Pi artifact 本身不随会话删除（现状），本批只清 Proma 自己的衍生文件。
    expect(existsSync(piSessionFile)).toBe(true)
  })

  test('Given 会话没有 sidecar When 删除会话 Then 正常删除且不报错', () => {
    const id = 'session-without-spine-sidecar'
    const dir = join(tempHome, '.proma', 'sdk-config', 'sessions')
    mkdirSync(dir, { recursive: true })
    const piSessionFile = join(dir, 'artifact-without-sidecar.jsonl')
    writeFileSync(piSessionFile, '', 'utf-8')
    writeAgentSessionsIndex([{ id, title: '无存档会话', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1, agentRuntime: 'pi', piSessionFile }])

    expect(() => manager.deleteAgentSession(id)).not.toThrow()
    expect(manager.getAgentSessionMeta(id)).toBeUndefined()
  })

  test('Given 会话未记录 Pi artifact When 删除会话 Then 跳过 sidecar 清理且不报错', () => {
    const id = 'session-without-pi-artifact'
    writeAgentSessionsIndex([{ id, title: '无 artifact 会话', workspaceId: 'workspace-a', createdAt: 1, updatedAt: 1 }])

    expect(() => manager.deleteAgentSession(id)).not.toThrow()
    expect(manager.getAgentSessionMeta(id)).toBeUndefined()
  })
})

describe('后台元数据不改变归档态', () => {
  test('Given 已归档会话 When 仅写入 PR 状态或检出日志 Then 保持归档且不刷新排序时间', () => {
    writeAgentSessionsIndex([{
      id: 'archived-background-meta',
      title: '已归档会话',
      workspaceId: 'workspace-a',
      createdAt: 1,
      updatedAt: 100,
      agentRuntime: 'pi',
      archived: true,
    }])

    const afterChecks = manager.updateAgentSessionMeta('archived-background-meta', {
      changeRequests: [{
        url: 'https://github.com/acme/app/pull/1',
        host: 'github.com',
        owner: 'acme',
        repo: 'app',
        number: 1,
        source: 'tracked',
        createdAt: 1,
      }],
    })
    expect(afterChecks.archived).toBe(true)
    expect(afterChecks.updatedAt).toBe(100)

    const afterCheckout = manager.updateAgentSessionMeta('archived-background-meta', {
      checkoutHistory: [],
    })
    expect(afterCheckout.archived).toBe(true)
    expect(afterCheckout.updatedAt).toBe(100)
  })

  test('Given 已归档会话 When 用户正常更新标题 Then 仍自动恢复为活跃', () => {
    writeAgentSessionsIndex([{
      id: 'archived-normal-update',
      title: '已归档会话',
      workspaceId: 'workspace-a',
      createdAt: 1,
      updatedAt: 100,
      agentRuntime: 'pi',
      archived: true,
    }])

    const updated = manager.updateAgentSessionMeta('archived-normal-update', { title: '新的标题' })

    expect(updated.archived).toBe(false)
    expect(updated.updatedAt).toBeGreaterThan(100)
  })
})
