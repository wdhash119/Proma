import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

mock.module('electron', () => ({
  app: { isPackaged: true, getPath: () => join(tmpdir(), 'proma-memory-refresh-electron'), getName: () => 'Proma' },
  BrowserWindow: class {},
  clipboard: {},
  dialog: {},
  ipcMain: { handle: () => undefined, on: () => undefined },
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

let createAgentSession: typeof import('./agent-session-manager').createAgentSession
let claimWorkspaceMemoryRefreshOpportunity: typeof import('./agent-memory-refresh-service').claimWorkspaceMemoryRefreshOpportunity
let createAgentWorkspace: typeof import('./agent-workspace-manager').createAgentWorkspace
let getWorkspaceAutoMemoryDir: typeof import('./agent-workspace-manager').getWorkspaceAutoMemoryDir
let resetConfigDirCacheForTests: typeof import('./config-paths').resetConfigDirCacheForTests

const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV

let home: string

beforeAll(async () => {
  ;({ createAgentSession } = await import('./agent-session-manager'))
  ;({ claimWorkspaceMemoryRefreshOpportunity } = await import('./agent-memory-refresh-service'))
  ;({ createAgentWorkspace, getWorkspaceAutoMemoryDir } = await import('./agent-workspace-manager'))
  ;({ resetConfigDirCacheForTests } = await import('./config-paths'))
})

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'proma-memory-refresh-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.PROMA_DEV = '1'
  resetConfigDirCacheForTests()
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = originalUserProfile
  if (originalPromaDev === undefined) delete process.env.PROMA_DEV
  else process.env.PROMA_DEV = originalPromaDev
  resetConfigDirCacheForTests()
})

describe('工作区记忆回顾提醒服务', () => {
  test('Given 工作区通过 workspace.id 关联新会话且记忆已旧 When 认领机会 Then 命中新会话并尊重 3 天冷却期', async () => {
    const workspace = await createAgentWorkspace('Refresh Demo')
    const memDir = getWorkspaceAutoMemoryDir(workspace.slug)
    mkdirSync(memDir, { recursive: true })

    const fiveDaysAgoMs = Date.now() - 5 * 24 * 60 * 60 * 1000
    const memFile = join(memDir, 'MEMORY.md')
    writeFileSync(memFile, '# 索引\n', 'utf8')
    const oldDate = new Date(fiveDaysAgoMs)
    utimesSync(memFile, oldDate, oldDate)

    // session.workspaceId 存储的是 workspace.id（UUID），而不是 workspace.slug。
    const session = createAgentSession('测试会话', undefined, workspace.id)
    expect(session.workspaceId).toBe(workspace.id)

    const now = Date.now() + 1000
    const first = claimWorkspaceMemoryRefreshOpportunity(workspace.slug, now)
    expect(first).toBeDefined()
    expect(first!.newerSessionCount).toBe(1)
    expect(first!.newestSessionAt).toBe(session.updatedAt)

    // 同一冷却期内再次检查必须短路返回 undefined。
    const second = claimWorkspaceMemoryRefreshOpportunity(workspace.slug, now + 60_000)
    expect(second).toBeUndefined()
  })
})
