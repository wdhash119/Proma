/**
 * 定时任务不得把管家工作区当执行目标。
 *
 * 覆盖三层：creation/update 拒绝、历史脏数据不可启用、scheduler 运行前防御性拒绝。
 * 不启动真实 Agent，也不触发真实通知。
 */

import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'

const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV

let home = mkdtempSync(join(os.tmpdir(), 'proma-automation-steward-'))

mock.module('electron', () => ({
  app: { isPackaged: true, getPath: () => join(home, 'Library', 'Application Support') },
  BrowserWindow: { getAllWindows: () => [] },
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

mock.module('node:os', () => ({ ...os, homedir: () => home }))

mock.module('./agent-service', () => ({
  agentEventBus: { on: () => () => {} },
  runAgentHeadless: async () => {},
  stopAgent: () => {},
  isAgentSessionActive: () => false,
}))

mock.module('./automation-notification-service', () => ({
  notifyAutomationRunFinished: async () => {},
}))

type WorkspaceManager = typeof import('./agent-workspace-manager')
type AutomationManager = typeof import('./automation-manager')
type Scheduler = typeof import('./automation-scheduler')
type ConfigPaths = typeof import('./config-paths')

let manager: WorkspaceManager
let automations: AutomationManager
let scheduler: Scheduler
let configPaths: ConfigPaths

beforeAll(async () => {
  configPaths = await import('./config-paths')
  manager = await import('./agent-workspace-manager')
  automations = await import('./automation-manager')
  scheduler = await import('./automation-scheduler')
})

beforeEach(() => {
  home = mkdtempSync(join(os.tmpdir(), 'proma-automation-steward-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.PROMA_DEV = '1'
  configPaths.resetConfigDirCacheForTests()
  // 索引缓存与 HOME 无关；换临时目录后必须显式丢弃，避免跨用例读到旧项目数据。
  automations.resetAutomationCacheForTests()
})

afterEach(() => {
  automations.resetAutomationCacheForTests()
  rmSync(home, { recursive: true, force: true })
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = originalUserProfile
  if (originalPromaDev === undefined) delete process.env.PROMA_DEV
  else process.env.PROMA_DEV = originalPromaDev
  configPaths.resetConfigDirCacheForTests()
})

function createInput(workspaceId: string) {
  return {
    name: '管家目标任务',
    prompt: '执行检查',
    scheduleType: 'interval' as const,
    intervalMinutes: 10,
    channelId: 'test-channel',
    workspaceId,
    sessionMode: 'daily' as const,
    active: true,
  }
}

describe('定时任务与管家工作区', () => {
  test('创建定时任务时不能把管家工作区当目标', async () => {
    const stewardWorkspace = await manager.ensureStewardWorkspace()
    expect(() => automations.createAutomation(createInput(stewardWorkspace.id)))
      .toThrow('智能会话工作区不能作为定时任务目标')
  })

  test('更新定时任务时不能切换到管家工作区，原目标保持不变', async () => {
    const stewardWorkspace = await manager.ensureStewardWorkspace()
    const project = await manager.createAgentWorkspace('普通项目')
    const created = automations.createAutomation(createInput(project.id))

    expect(() => automations.updateAutomation({ id: created.id, workspaceId: stewardWorkspace.id }))
      .toThrow('智能会话工作区不能作为定时任务目标')
    expect(automations.getAutomation(created.id)?.workspaceId).toBe(project.id)
  })

  test('历史任务指向管家工作区时不能被启用', async () => {
    const stewardWorkspace = await manager.ensureStewardWorkspace()
    const project = await manager.createAgentWorkspace('普通项目')
    const created = automations.createAutomation({ ...createInput(project.id), active: false })

    // 伪造历史脏数据：绕过创建校验直接写入 steward workspaceId。
    const path = configPaths.getAutomationsPath()
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as { automations: Array<Record<string, unknown>> }
    for (const item of raw.automations) {
      if (item.id === created.id) item.workspaceId = stewardWorkspace.id
    }
    writeFileSync(path, JSON.stringify(raw), 'utf-8')
    automations.resetAutomationCacheForTests()

    expect(() => automations.updateAutomation({ id: created.id, active: true }))
      .toThrow('启用定时任务前必须配置模型与项目')
  })

  test('scheduler 运行前防御性拒绝指向管家工作区的任务', async () => {
    const stewardWorkspace = await manager.ensureStewardWorkspace()
    const project = await manager.createAgentWorkspace('普通项目')
    const created = automations.createAutomation({ ...createInput(project.id), active: false })

    const path = configPaths.getAutomationsPath()
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as { automations: Array<Record<string, unknown>> }
    for (const item of raw.automations) {
      if (item.id === created.id) item.workspaceId = stewardWorkspace.id
    }
    writeFileSync(path, JSON.stringify(raw), 'utf-8')
    automations.resetAutomationCacheForTests()

    await expect(scheduler.runAutomationNow(created.id)).rejects.toThrow('目标工作区不可运行')
  })
})
