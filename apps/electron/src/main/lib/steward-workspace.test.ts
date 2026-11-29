/**
 * 管家工作区集成测试。
 *
 * 每例把 homedir 指向临时目录并清空配置缓存，不触碰真实 ~/.proma。
 * electron 与 node:os 必须在导入业务模块前 mock，避免加载真实的 Electron API。
 */

import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'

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

describe('管家工作区', () => {
  test('ensureStewardWorkspace 创建固定 slug 且幂等', async () => {
    const first = await manager.ensureStewardWorkspace()
    expect(first.kind).toBe('steward')
    expect(first.slug).toBe('steward')
    expect(first.name).toBe('管家')

    const second = await manager.ensureStewardWorkspace()
    expect(second.id).toBe(first.id)
    expect(manager.getStewardWorkspace()?.id).toBe(first.id)
  })

  test('默认项目保持 kind=project', () => {
    const workspace = manager.ensureDefaultWorkspace()
    expect(workspace.kind).toBe('project')
    expect(workspace.slug).toBe('default')
  })

  test('管家不能被删除', async () => {
    const stewardWorkspace = await manager.ensureStewardWorkspace()
    expect(() => manager.deleteAgentWorkspace(stewardWorkspace.id)).toThrow('管家工作区不能删除')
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

  test('管家工作区不能归档', async () => {
    const stewardWorkspace = await manager.ensureStewardWorkspace()
    expect(() => manager.archiveAgentWorkspace(stewardWorkspace.id)).toThrow('管家工作区不能归档')
  })

  test('重排时管家固定第一位', async () => {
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