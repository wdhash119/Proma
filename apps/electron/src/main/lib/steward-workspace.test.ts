/**
 * 管家工作区集成测试。
 *
 * 每例把 homedir 指向临时目录并清空配置缓存，不触碰真实 ~/.proma。
 * electron 与 node:os 必须在导入业务模块前 mock，避免加载真实的 Electron API。
 */

import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { dirname, join } from 'node:path'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import type { SDKMessage } from '@proma/shared'

const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV

let home = mkdtempSync(join(os.tmpdir(), 'proma-steward-'))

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

type WorkspaceManager = typeof import('./agent-workspace-manager')
type ConfigPaths = typeof import('./config-paths')
type StewardService = typeof import('./steward-service')
type SessionManager = typeof import('./agent-session-manager')

let manager: WorkspaceManager
let configPaths: ConfigPaths
let steward: StewardService
let sessions: SessionManager

beforeAll(async () => {
  configPaths = await import('./config-paths')
  manager = await import('./agent-workspace-manager')
  steward = await import('./steward-service')
  sessions = await import('./agent-session-manager')
})

beforeEach(() => {
  home = mkdtempSync(join(os.tmpdir(), 'proma-steward-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.PROMA_DEV = '1'
  configPaths.resetConfigDirCacheForTests()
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

describe('智能会话工作区', () => {
  test('ensureStewardWorkspace 创建固定 slug 且幂等，名称为「智能会话」', async () => {
    const first = await manager.ensureStewardWorkspace()
    expect(first.kind).toBe('steward')
    expect(first.slug).toBe('steward')
    expect(first.name).toBe('智能会话')

    const second = await manager.ensureStewardWorkspace()
    expect(second.id).toBe(first.id)
    expect(manager.getStewardWorkspace()?.id).toBe(first.id)
  })

  test('默认项目保持 kind=project', () => {
    const workspace = manager.ensureDefaultWorkspace()
    expect(workspace.kind).toBe('project')
    expect(workspace.slug).toBe('default')
  })

  test('智能会话不能被删除', async () => {
    const stewardWorkspace = await manager.ensureStewardWorkspace()
    expect(() => manager.deleteAgentWorkspace(stewardWorkspace.id)).toThrow('智能会话工作区不能删除')
  })

  test('归档项目保留数据并可恢复', async () => {
    const project = await manager.createAgentWorkspace('归档项目')
    const archived = manager.archiveAgentWorkspace(project.id)
    expect(archived.archivedAt).toBeNumber()
    expect(manager.getAgentWorkspace(project.id)?.archivedAt).toBeNumber()

    const restored = manager.restoreAgentWorkspace(project.id)
    expect(restored.archivedAt).toBeUndefined()
  })

  test('会话可以移动到另一个项目并归档', async () => {
    const first = await manager.createAgentWorkspace('项目甲')
    const second = await manager.createAgentWorkspace('项目乙')
    const session = sessions.createAgentSession('待移动会话', 'test-channel', first.id)

    const moved = sessions.moveSessionToWorkspace(session.id, second.id)
    expect(moved.workspaceId).toBe(second.id)

    const archived = sessions.updateAgentSessionMeta(session.id, { archived: true })
    expect(archived.archived).toBe(true)
  })

  test('智能会话工作区不能归档', async () => {
    const stewardWorkspace = await manager.ensureStewardWorkspace()
    expect(() => manager.archiveAgentWorkspace(stewardWorkspace.id)).toThrow('智能会话工作区不能归档')
  })

  test('新建项目后智能会话依然固定在第一位，不被推下去', async () => {
    const stewardWorkspace = await manager.ensureStewardWorkspace()
    const first = await manager.createAgentWorkspace('项目甲')
    const second = await manager.createAgentWorkspace('项目乙')

    const listed = manager.listAgentWorkspaces()
    expect(listed[0]?.id).toBe(stewardWorkspace.id)
    expect(listed[0]?.kind).toBe('steward')
    // 最新创建的普通项目排在普通项目最前，但仍在智能会话之后
    expect(listed.slice(1).map((item) => item.id)).toEqual([second.id, first.id])
  })

  test('旧版 v3 索引里的「管家」会在读取时迁移为「智能会话」并置顶', () => {
    const indexPath = configPaths.getAgentWorkspacesIndexPath()
    mkdirSync(dirname(indexPath), { recursive: true })
    writeFileSync(indexPath, JSON.stringify({
      version: 3,
      workspaces: [
        { id: 'proj-1', name: '普通项目', slug: 'proj-1', kind: 'project', createdAt: 1, updatedAt: 1 },
        { id: 'steward-1', name: '管家', slug: 'steward', kind: 'steward', createdAt: 2, updatedAt: 2 },
      ],
    }), 'utf-8')

    const listed = manager.listAgentWorkspaces()
    expect(listed[0]?.id).toBe('steward-1')
    expect(listed[0]?.name).toBe('智能会话')
    expect(listed[1]?.id).toBe('proj-1')
  })

  test('智能会话下未指定标题的新会话默认名为「新智能会话」且可触发自动更名', async () => {
    const stewardWorkspace = await manager.ensureStewardWorkspace()
    const normalProject = await manager.createAgentWorkspace('普通项目')

    const smartSession = sessions.createAgentSession(undefined, 'test-channel', stewardWorkspace.id)
    const normalSession = sessions.createAgentSession(undefined, 'test-channel', normalProject.id)

    expect(smartSession.title).toBe('新智能会话')
    expect(normalSession.title).toBe('新 Agent 会话')
    expect(sessions.isDefaultAgentSessionTitle(smartSession.title)).toBe(true)
    expect(sessions.isDefaultAgentSessionTitle(normalSession.title)).toBe(true)
    expect(sessions.isDefaultAgentSessionTitle('自定义标题')).toBe(false)
  })

  test('重排时智能会话固定第一位', async () => {
    await manager.ensureStewardWorkspace()
    const first = await manager.createAgentWorkspace('项目甲')
    const second = await manager.createAgentWorkspace('项目乙')

    const reordered = manager.reorderAgentWorkspaces([second.id, first.id])
    expect(reordered[0]?.kind).toBe('steward')
    expect(reordered.slice(1).map((item) => item.id)).toEqual([second.id, first.id])
  })
})

describe('管家配置与摘要', () => {
  test('enableSteward 写入启用状态与工作区 ID，disable 只关闭功能', async () => {
    const { config, workspace } = await steward.enableSteward()
    expect(config.enabled).toBe(true)
    expect(config.workspaceId).toBe(workspace.id)
    expect(steward.getStewardConfig().enabled).toBe(true)

    const disabled = steward.disableSteward()
    expect(disabled.enabled).toBe(false)
    expect(steward.getStewardConfig().workspaceId).toBe(workspace.id)
  })

  test('摘要包含普通项目并排除管家自身', async () => {
    await steward.enableSteward()
    const project = await manager.createAgentWorkspace('项目一')

    const summaries = await steward.listStewardProjectSummaries()
    expect(summaries.some((item) => item.id === project.id)).toBe(true)
    expect(summaries.every((item) => item.kind !== 'steward')).toBe(true)
  })

  test('未启用时不返回任何项目', async () => {
    await manager.ensureStewardWorkspace()
    await manager.createAgentWorkspace('项目一')
    expect(await steward.listStewardProjectSummaries()).toEqual([])
  })
})

describe('管家项目详情消息读取', () => {
  function sdkAssistant(sessionId: string, uuid: string, text: string, createdAt: number): SDKMessage {
    return {
      type: 'assistant',
      uuid,
      session_id: sessionId,
      parent_tool_use_id: null,
      message: { role: 'assistant', content: [{ type: 'text', text }] },
      _createdAt: createdAt,
    } as unknown as SDKMessage
  }

  test('Given 会话以 SDK 格式落盘 When 按 sessionId 读详情 Then 返回文本正文而不崩溃', async () => {
    await steward.enableSteward()
    const project = await manager.createAgentWorkspace('详情项目')
    const session = sessions.createAgentSession('详情会话', 'test-channel', project.id)
    sessions.appendSDKMessages(session.id, [
      {
        type: 'user', uuid: 'u-1', session_id: session.id, parent_tool_use_id: null,
        message: { role: 'user', content: [{ type: 'text', text: '列出文件名' }] },
        _createdAt: 1_000,
      } as unknown as SDKMessage,
      sdkAssistant(session.id, 'a-1', 'a.ts、b.ts、c.ts', 2_000),
      { type: 'result', uuid: 'r-1', subtype: 'success', session_id: session.id, _createdAt: 3_000 } as unknown as SDKMessage,
    ])

    const detail = await steward.getStewardProjectDetail(project.id, { sessionId: session.id, messageLimit: 10 })
    if (!detail) throw new Error('项目详情不应为空')
    expect(detail.messages?.[0]?.items).toEqual([
      { id: 'u-1', role: 'user', createdAt: 1_000, content: '列出文件名', truncated: false, originalChars: 5 },
      { id: 'a-1', role: 'assistant', createdAt: 2_000, content: 'a.ts、b.ts、c.ts', truncated: false, originalChars: 14 },
    ])
    expect(detail.messages?.[0]?.truncated).toBe(false)
    expect(detail.messages?.[0]?.returnedMessages).toBe(2)
    expect(detail.messages?.[0]?.contentTruncated).toBe(false)
  })

  test('Given 可读消息超过上限 When 读取 Then 只保留最近几条并标记 truncated', async () => {
    await steward.enableSteward()
    const project = await manager.createAgentWorkspace('截断项目')
    const session = sessions.createAgentSession('截断会话', 'test-channel', project.id)
    sessions.appendSDKMessages(session.id, [
      sdkAssistant(session.id, 'a-1', '第一条', 1_000),
      sdkAssistant(session.id, 'a-2', '第二条', 2_000),
      sdkAssistant(session.id, 'a-3', '第三条', 3_000),
    ])

    const detail = await steward.getStewardProjectDetail(project.id, { sessionId: session.id, messageLimit: 2 })
    if (!detail) throw new Error('项目详情不应为空')
    expect(detail.messages?.[0]?.items.map((item) => item.id)).toEqual(['a-2', 'a-3'])
    expect(detail.messages?.[0]?.truncated).toBe(true)
    expect(detail.messages?.[0]?.returnedMessages).toBe(2)
  })

  test('Given 单条正文超过上限 When 读取 Then 截断并返回 originalChars / contentTruncated', async () => {
    await steward.enableSteward()
    const project = await manager.createAgentWorkspace('长文项目')
    const session = sessions.createAgentSession('长文会话', 'test-channel', project.id)
    const longText = 'x'.repeat(1_500)
    sessions.appendSDKMessages(session.id, [
      sdkAssistant(session.id, 'a-long', longText, 1_000),
    ])

    const detail = await steward.getStewardProjectDetail(project.id, { sessionId: session.id })
    const block = detail?.messages?.[0]
    expect(block?.contentTruncated).toBe(true)
    expect(block?.items[0]?.truncated).toBe(true)
    expect(block?.items[0]?.originalChars).toBe(1_500)
    expect(block?.items[0]?.content.length).toBe(1_201)
    expect(block?.returnedChars).toBe(1_201)
    expect(block?.truncated).toBe(false)
  })

  test('Given 跨 UTF-8 块边界 When 尾部读取 Then 不产生替换字符且正文完整', async () => {
    await steward.enableSteward()
    const project = await manager.createAgentWorkspace('中文项目')
    const session = sessions.createAgentSession('中文会话', 'test-channel', project.id)
    const messagePath = configPaths.getAgentSessionMessagesPath(session.id)
    mkdirSync(dirname(messagePath), { recursive: true })
    const longChinese = '构建进度同步，检查中文跨块边界。'.repeat(400)

    // pad 每次 +1 字节，保证 4096 块边界必然落在某个中文字符中间。
    for (let pad = 0; pad < 4; pad += 1) {
      const prefix = {
        type: 'user',
        uuid: `u-${pad}`,
        session_id: session.id,
        parent_tool_use_id: null,
        message: { role: 'user', content: [{ type: 'text', text: '前文'.repeat(80) }] },
        _createdAt: 1_000,
      }
      const target = sdkAssistant(session.id, `a-${pad}`, longChinese, 2_000)
      writeFileSync(
        messagePath,
        `${' '.repeat(pad)}${JSON.stringify(prefix)}\n${JSON.stringify(target)}\n`,
        'utf-8',
      )

      const page = sessions.readTailSdkMessages(session.id, { limit: 2, chunkBytes: 4_096 })
      const serialized = JSON.stringify(page.messages)
      expect(serialized).not.toContain('\uFFFD')
      const last = page.messages[page.messages.length - 1]
      if (!last) throw new Error('尾部读取不应为空')
      expect(sessions.extractSdkMessageText(last)).toBe(longChinese)
    }
  })

  test('Given 只有 tool_result 噪声行 When 读取 Then 正文为空且不抛错', async () => {
    await steward.enableSteward()
    const project = await manager.createAgentWorkspace('噪声项目')
    const session = sessions.createAgentSession('噪声会话', 'test-channel', project.id)
    sessions.appendSDKMessages(session.id, [
      {
        type: 'user', uuid: 'u-tool', session_id: session.id, parent_tool_use_id: null,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't-1', content: '工具输出' }] },
        _createdAt: 1_000,
      } as unknown as SDKMessage,
    ])

    const detail = await steward.getStewardProjectDetail(project.id, { sessionId: session.id })
    if (!detail) throw new Error('项目详情不应为空')
    expect(detail.messages?.[0]?.items).toEqual([])
  })

  test('Given 旧扁平格式会话 When 读详情 Then 归一化后仍可读取', async () => {
    await steward.enableSteward()
    const project = await manager.createAgentWorkspace('旧格式项目')
    const session = sessions.createAgentSession('旧格式会话', 'test-channel', project.id)
    sessions.appendSDKMessages(session.id, [
      { id: 'legacy-1', role: 'assistant', content: '旧格式答案', createdAt: 9_000 } as unknown as SDKMessage,
    ])

    const detail = await steward.getStewardProjectDetail(project.id, { sessionId: session.id })
    if (!detail) throw new Error('项目详情不应为空')
    expect(detail.messages?.[0]?.items).toEqual([
      { id: '', role: 'assistant', createdAt: 9_000, content: '旧格式答案', truncated: false, originalChars: 5 },
    ])
  })
})