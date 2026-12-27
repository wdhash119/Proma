import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { reclaimEnvMocks, resetEnvMocks } from './test-support/env-mocks'

/**
 * 这些用例把 HOME/USERPROFILE 指向临时目录，从而让 config-paths 把工作区建在测试夹具里，
 * 不触碰真实的 ~/.proma。
 *
 * 为什么需要可切换的 node:os：Bun 的 mock.module 在同一测试进程内跨文件持续生效。
 * agent-session-manager.test.ts 等文件会把 node:os 的 homedir() 钉到固定临时目录，
 * 该 mock 会污染后续所有依赖 homedir() 的模块（config-paths → getAgentWorkspacePath）。
 * 本文件原先的解法（自建一份「homedir 跟随 env」的 node:os mock）已成为
 * ./test-support/env-mocks 的内置语义：helper 注册的 homedir() 就是跟随
 * process.env.HOME / USERPROFILE 的实现，因此这里不再自己 mock.module(node:os)，
 * 只剩业务模块的动态加载。
 *
 * 为什么用动态 import：静态 import 会被提升到 helper 抢槽之前，导致 config-paths
 * 在统一形状生效前就已加载（绑定到旧的 homedir）。必须在 reclaimEnvMocks() 之后动态加载。
 */
reclaimEnvMocks()

const { getWorkspaceMemoryGuidance } = await import('./agent-workspace-manager')
const { getAgentWorkspacePath, resetConfigDirCacheForTests } = await import('./config-paths')

const workspaceSlug = 'guidance-workspace'
const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV

let home: string

function memoryDir(): string {
  // 通过 config-paths 解析，避免依赖 .proma / .proma-dev 具体模式，也避免同进程其他测试的 electron mock 影响。
  return join(getAgentWorkspacePath(workspaceSlug), 'memory')
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'proma-guidance-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.PROMA_DEV = '1'
  // 每例换了 home：清空目录名与数据根缓存，避免沿用上一例（或更早文件）的解析结果。
  resetConfigDirCacheForTests()
  // 先落地工作区与 memory 目录，避免 getAgentWorkspacePath 之外的副作用
  mkdirSync(memoryDir(), { recursive: true })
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
  resetEnvMocks()
})

describe('工作区记忆引导的协作画像判定', () => {
  test('Given 记忆目录为空 When 读取引导 Then 需要协作画像', () => {
    expect(getWorkspaceMemoryGuidance(workspaceSlug).needsCollaborationProfile).toBe(true)
  })

  test('Given 只有旧画像 user-profile.md When 读取引导 Then 仍需要协作画像', () => {
    writeFileSync(join(memoryDir(), 'user-profile.md'), '# 旧用户画像\n\n- 用户是教师\n', 'utf8')

    expect(getWorkspaceMemoryGuidance(workspaceSlug).needsCollaborationProfile).toBe(true)
  })

  test('Given 只有旧画像 user_profile.md When 读取引导 Then 仍需要协作画像', () => {
    writeFileSync(join(memoryDir(), 'user_profile.md'), '# 旧用户画像\n\n- 用户是教师\n', 'utf8')

    expect(getWorkspaceMemoryGuidance(workspaceSlug).needsCollaborationProfile).toBe(true)
  })

  test('Given 存在常规 collaboration.md When 读取引导 Then 不再需要协作画像', () => {
    writeFileSync(join(memoryDir(), 'collaboration.md'), '# 项目协作画像\n\n- 用户偏好中文\n', 'utf8')

    expect(getWorkspaceMemoryGuidance(workspaceSlug).needsCollaborationProfile).toBe(false)
  })

  test('Given collaboration.md 是目录 When 读取引导 Then 仍需要协作画像', () => {
    mkdirSync(join(memoryDir(), 'collaboration.md'), { recursive: true })

    expect(getWorkspaceMemoryGuidance(workspaceSlug).needsCollaborationProfile).toBe(true)
  })

  test('Given collaboration.md 是符号链接 When 读取引导 Then 仍需要协作画像', () => {
    const outside = join(home, 'outside-collaboration.md')
    writeFileSync(outside, '# 外部画像\n\n- 外部事实\n', 'utf8')
    try {
      symlinkSync(outside, join(memoryDir(), 'collaboration.md'))
    } catch {
      // Windows 未开启开发者模式时无法创建符号链接，跳过该边界用例
      return
    }

    expect(getWorkspaceMemoryGuidance(workspaceSlug).needsCollaborationProfile).toBe(true)
  })

  test('Given collaboration.md 为空文件 When 读取引导 Then 视为已建立协作画像', () => {
    writeFileSync(join(memoryDir(), 'collaboration.md'), '', 'utf8')

    expect(getWorkspaceMemoryGuidance(workspaceSlug).needsCollaborationProfile).toBe(false)
  })
})