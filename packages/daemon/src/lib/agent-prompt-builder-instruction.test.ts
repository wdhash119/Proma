import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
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
  rmSync(memoryRoot, { recursive: true, force: true })
  resetEnvMocks()
})

const productivityTools = { todosEnabled: false, calendarEnabled: false, obsidianEnabled: false }

describe('系统提示词中的知识维护边界与三层预算', () => {
  test('Given 未批准自动维护 When 构建提示词 Then 默认只读且不注入旧自动维护段落', () => {
    const prompt = buildSystemPrompt({
      workspaceSlug: 'default',
      sessionId: 'session-1',
      permissionMode: 'bypassPermissions',
      productivityTools,
    })

    expect(prompt).not.toContain('## 首次项目能力维护')
    expect(prompt).not.toContain('ProjectInstructionsMaintain')
    expect(prompt).not.toContain('## 本轮项目地图行动')
    expect(prompt).not.toContain('proma:knowledge-maintenance:start')
    expect(prompt).not.toContain('优先维护已有 `<!-- proma:... -->`')
    expect(prompt).toContain('严禁向其中写入本机绝对路径或 Proma 私有注释块')
    expect(prompt).toContain('≤4000 非空白字符')
    expect(prompt).toContain('≤3500 字符')
  })

  test('Given 构建系统提示词 When 检查维护策略 Then 统一为默认只读且仅在明确要求或批准提案后更新', () => {
    const prompt = buildSystemPrompt({
      workspaceSlug: 'default',
      sessionId: 'session-1',
      permissionMode: 'bypassPermissions',
      productivityTools,
    })

    expect(prompt).not.toContain('proma:knowledge-maintenance:start')
    expect(prompt).not.toContain('优先维护已有 `<!-- proma:... -->`')
    expect(prompt).toContain('默认只读')
    expect(prompt).toContain('严禁向其中写入本机绝对路径或 Proma 私有注释块')
  })
})

describe('系统提示词中的协作画像命名', () => {
  test('Given 尚未建立协作画像 When 构建提示词 Then 指向 collaboration.md 而不是旧画像', () => {
    const prompt = buildSystemPrompt({
      workspaceSlug: 'default',
      sessionId: 'session-1',
      permissionMode: 'bypassPermissions',
      productivityTools,
      memoryGuidance: { needsCollaborationProfile: true },
    })

    expect(prompt).toContain('## 协作知识状态')
    expect(prompt).toContain('memory/collaboration.md')
    expect(prompt).not.toContain('memory/user-profile.md')
    expect(prompt).toContain('`knowledge-maintenance` Skill')
  })

  test('Given 已建立协作画像 When 构建提示词 Then 不注入协作知识状态段', () => {
    const prompt = buildSystemPrompt({
      workspaceSlug: 'default',
      sessionId: 'session-1',
      permissionMode: 'bypassPermissions',
      productivityTools,
      memoryGuidance: { needsCollaborationProfile: false },
    })

    expect(prompt).not.toContain('## 协作知识状态')
  })
})
