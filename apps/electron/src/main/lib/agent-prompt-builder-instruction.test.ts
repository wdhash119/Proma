import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { electronMockState, reclaimEnvMocks, resetEnvMocks } from './test-support/env-mocks'

/**
 * 提示词构建器会读取 Electron 主进程配置。
 *
 * electron / node:os 的 mock 统一由 ./test-support/env-mocks 注册（见该文件头部说明），
 * 本文件不再自己 mock.module，只声明自己需要的行为。
 * 文件起始处抢回注册槽：更早的文件可能注册过自己的 electron mock，
 * 下面的动态 import 才会拿到统一形状（静态 import 会被提升，业务模块一律动态加载）。
 */
reclaimEnvMocks()

type PromptBuilderModule = typeof import('./agent-prompt-builder')
type MemoryServiceModule = typeof import('./memory-service')

let buildSystemPrompt: PromptBuilderModule['buildSystemPrompt']
let setMemoryRootsForTesting: MemoryServiceModule['setMemoryRootsForTesting']
let root: string
let memoryRoot: string

beforeAll(async () => {
  buildSystemPrompt = (await import('./agent-prompt-builder')).buildSystemPrompt
  setMemoryRootsForTesting = (await import('./memory-service')).setMemoryRootsForTesting
})

beforeEach(() => {
  // 显式固定 app 数据目录：不依赖 helper 注册时的默认值，避免落到真实用户目录。
  electronMockState.app.appDataDir = join(tmpdir(), 'proma-prompt-electron')
  // 记忆服务默认解析到真实 ~/.proma；测试必须重定向到临时目录。
  memoryRoot = mkdtempSync(join(tmpdir(), 'proma-prompt-memory-'))
  setMemoryRootsForTesting({
    globalMemoryDir: join(memoryRoot, 'global'),
    projectMemoryDir: () => join(memoryRoot, 'project'),
  })
})

afterEach(() => {
  setMemoryRootsForTesting(undefined)
  if (root) rmSync(root, { recursive: true, force: true })
  rmSync(memoryRoot, { recursive: true, force: true })
  resetEnvMocks()
})

function makeWorkspace(): { workspaceRoot: string; projectRoot: string; instructionContext: import('./project-instruction-state').ProjectInstructionContext } {
  root = mkdtempSync(join(tmpdir(), 'proma-prompt-builder-'))
  const workspaceRoot = join(root, 'workspace')
  const projectRoot = join(root, 'project')
  mkdirSync(workspaceRoot, { recursive: true })
  mkdirSync(projectRoot, { recursive: true })
  return {
    workspaceRoot,
    projectRoot,
    instructionContext: {
      projectRoot,
      canonicalProjectRoot: projectRoot,
      workspaceSlug: 'default',
      workspaceRoot,
    },
  }
}

const productivityTools = { todosEnabled: false, calendarEnabled: false, obsidianEnabled: false }

describe('系统提示词中的项目规则段', () => {
  test('Given 尚未完成首次维护 When 构建提示词 Then 注入首次维护段', () => {
    const { instructionContext } = makeWorkspace()

    const prompt = buildSystemPrompt({
      workspaceSlug: 'default',
      sessionId: 'session-1',
      permissionMode: 'bypassPermissions',
      productivityTools,
      instructionContext,
    })

    expect(prompt).toContain('## 首次项目能力维护')
    expect(prompt).toContain('ProjectInstructionsMaintain')
  })

  test('Given 项目地图缺失 When 构建提示词 Then 注入本轮项目地图行动', () => {
    const { instructionContext } = makeWorkspace()

    const prompt = buildSystemPrompt({
      workspaceSlug: 'default',
      sessionId: 'session-1',
      permissionMode: 'bypassPermissions',
      productivityTools,
      instructionContext,
    })

    expect(prompt).toContain('## 本轮项目地图行动')
    expect(prompt).toContain('AGENTS.md')
  })

  test('Given 没有项目规则上下文 When 构建提示词 Then 不注入这两段', () => {
    const prompt = buildSystemPrompt({
      sessionId: 'session-1',
      permissionMode: 'bypassPermissions',
      productivityTools,
    })

    expect(prompt).not.toContain('## 首次项目能力维护')
    expect(prompt).not.toContain('## 本轮项目地图行动')
  })

  test('Given 只读会话 When 构建提示词 Then 不催促首次维护', () => {
    const { instructionContext } = makeWorkspace()
    writeFileSync(join(instructionContext.workspaceRoot, 'AGENTS.md'), '# 旧外层规则\n', 'utf8')

    const prompt = buildSystemPrompt({
      workspaceSlug: 'default',
      sessionId: 'session-1',
      permissionMode: 'bypassPermissions',
      productivityTools,
      instructionContext: { ...instructionContext, allowInstructionMaintenance: false },
    })

    expect(prompt).not.toContain('## 首次项目能力维护')
    // 只读会话同样不要求改写项目地图。
    expect(prompt).not.toContain('## 本轮项目地图行动')
  })
})

describe('系统提示词中的协作画像命名', () => {
  test('Given 尚未建立协作画像 When 构建提示词 Then 指向 collaboration.md 而不是旧画像', () => {
    const { instructionContext } = makeWorkspace()

    const prompt = buildSystemPrompt({
      workspaceSlug: 'default',
      sessionId: 'session-1',
      permissionMode: 'bypassPermissions',
      productivityTools,
      instructionContext,
      memoryGuidance: { needsCollaborationProfile: true },
    })

    expect(prompt).toContain('## 协作知识状态')
    expect(prompt).toContain('memory/collaboration.md')
    expect(prompt).not.toContain('memory/user-profile.md')
    expect(prompt).toContain('`collaboration.md` 与相关主题文件')
  })

  test('Given 已建立协作画像 When 构建提示词 Then 不注入协作知识状态段', () => {
    const { instructionContext } = makeWorkspace()

    const prompt = buildSystemPrompt({
      workspaceSlug: 'default',
      sessionId: 'session-1',
      permissionMode: 'bypassPermissions',
      productivityTools,
      instructionContext,
      memoryGuidance: { needsCollaborationProfile: false },
    })

    expect(prompt).not.toContain('## 协作知识状态')
  })
})
