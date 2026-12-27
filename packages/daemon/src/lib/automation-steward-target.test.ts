/**
 * 定时任务不得把管家工作区当执行目标。
 *
 * 覆盖三层：creation/update 拒绝、历史脏数据不可启用、scheduler 运行前防御性拒绝。
 * 不启动真实 Agent，也不触发真实通知。
 *
 * 通知服务（./automation-notification-service）**不 mock**：它没有模块级副作用——只静态
 * import agent-session-manager（本文件已通过 scheduler 加载真身）与 feishu-bridge-manager
 * （单例构造只存一份 spec，不建连接、不读配置）。它真正的副作用（发飞书卡片）只在
 * `notifyAutomationRunFinished` 被调用时发生，而本文件四条用例都在执行入口前被拒绝
 * （`runAutomationNow` 在 `runAutomation` 之前抛错），走不到通知分支。
 * 反过来，mock 掉它是行为级泄漏：bun 的 mock.module 跨文件永久生效，同进程里后加载的
 * 文件会拿到「完成通知静默成功」的假服务，出错也不报。若以后新增真正跑完一轮的用例，
 * 请显式隔离通知（保持临时 HOME + 空 Bot 配置，并断言 feishuBridgeManager.getBridge 为空）。
 */

import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import { electronMockState, reclaimEnvMocks, resetEnvMocks } from './test-support/env-mocks'
import { reclaimAgentServiceMocks, resetAgentServiceMocks } from './test-support/agent-service-mocks'

const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV

let home = mkdtempSync(join(os.tmpdir(), 'proma-automation-steward-'))

// electron / node:os 的 mock 统一由 ./test-support/env-mocks 注册（见该文件头部说明）。
// homedir() 跟随 env，beforeAll 里的动态 import 之前先把数据根指向临时目录。
process.env.HOME = home
process.env.USERPROFILE = home
process.env.PROMA_DEV = '1'
reclaimEnvMocks()
// ./agent-service 的 mock 统一由 ./test-support/agent-service-mocks 注册（见该文件头部说明）：
// 真实 agent-service 会拉起 Pi 适配器与 Electron 运行时，本文件只需要空实现。
reclaimAgentServiceMocks()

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
  // 保持迁移前语义：本文件不依赖 safeStorage 加密。
  electronMockState.safeStorage.available = false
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
  // 复位共享行为，防止状态泄漏给同进程后续文件。
  resetEnvMocks()
  resetAgentServiceMocks()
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
