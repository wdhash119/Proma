import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { electronMockState, reclaimEnvMocks, resetEnvMocks } from './test-support/env-mocks'

const home = mkdtempSync(join(tmpdir(), 'proma-prompt-steward-'))

/**
 * 提示词构建器会读取 Electron 主进程配置。
 *
 * electron / node:os 的 mock 统一由 ./test-support/env-mocks 注册（见该文件头部说明），
 * 本文件不再自己 mock.module，只声明自己需要的行为。
 * 文件起始处抢回注册槽：更早的文件可能注册过自己的 electron mock，
 * 下面的动态 import 才会拿到统一形状（静态 import 会被提升，业务模块一律动态加载）。
 */
reclaimEnvMocks()

beforeEach(() => {
  // 显式固定 app 数据目录：不依赖 helper 注册时的默认值，避免落到真实用户目录。
  electronMockState.app.appDataDir = join(home, 'Library', 'Application Support')
})

afterEach(() => {
  resetEnvMocks()
})

afterAll(() => {
  rmSync(home, { recursive: true, force: true })
})

type PromptBuilderModule = typeof import('./agent-prompt-builder')
let buildSystemPrompt: PromptBuilderModule['buildSystemPrompt']
let buildDynamicContext: PromptBuilderModule['buildDynamicContext']

beforeAll(async () => {
  const mod = await import('./agent-prompt-builder')
  buildSystemPrompt = mod.buildSystemPrompt
  buildDynamicContext = mod.buildDynamicContext
})

const baseSystemCtx = {
  sessionId: 'session-1',
  permissionMode: 'bypassPermissions' as const,
  productivityTools: {
    todosEnabled: true,
    calendarEnabled: true,
    obsidianEnabled: false,
  },
}

describe('Super Agent 智能会话 Router 提示词与动态上下文', () => {
  test('Given isSteward=true When buildSystemPrompt Then 注入跨项目调度中枢契约', () => {
    const prompt = buildSystemPrompt({ ...baseSystemCtx, isSteward: true })
    expect(prompt).toContain('## 智能会话（跨项目调度中枢 / Router）')
    expect(prompt).toContain('sessionMode: "new"')
    expect(prompt).toContain('steward_cancel_relay')
    expect(prompt).toContain('<steward_state>')
    // 自身锁定标准模式；用户配置的派出执行模式作用于 steward_route 派出的项目会话
    expect(prompt).toContain('智能会话自身保持标准模式调度')
    expect(prompt).toContain('派出执行模式')
    expect(prompt).toContain('steward_route')
  })

  test('Given 普通项目会话 When buildSystemPrompt Then 不注入智能会话 Router 契约', () => {
    const prompt = buildSystemPrompt({ ...baseSystemCtx, isSteward: false })
    expect(prompt).not.toContain('## 智能会话（跨项目调度中枢 / Router）')
  })

  test('Given 智能会话动态上下文 When buildDynamicContext Then 输出受管项目、运行中健康度与近期终态摘要', () => {
    const dynamic = buildDynamicContext({
      workspaceName: '智能会话',
      stewardContext: {
        projects: [
          { id: 'proj-1', name: 'Proma', runningSessionCount: 1 },
          { id: 'proj-2', name: 'Docs', runningSessionCount: 0 },
        ],
        running: [
          {
            relayId: 'relay-1',
            assignmentId: 'assign-1',
            workspaceId: 'proj-1',
            workspaceName: 'Proma',
            sessionTitle: '修复登录回归',
            status: 'running',
            elapsedMs: 960_000,
            health: 'stalled',
          },
        ],
        recentSettled: [
          {
            relayId: 'relay-2',
            assignmentId: 'assign-2',
            workspaceId: 'proj-2',
            workspaceName: 'Docs',
            sessionTitle: '更新 API 文档',
            status: 'completed',
            summary: '已补充 3 个接口示例并验证通过',
          },
        ],
      },
    })

    expect(dynamic).toContain('<steward_state>')
    expect(dynamic).toContain('Proma (id=proj-1，运行中会话 1)')
    expect(dynamic).toContain('health=stalled')
    expect(dynamic).toContain('已补充 3 个接口示例并验证通过')
    expect(dynamic).toContain('</steward_state>')
    // 未配置派出模式时默认标准模式
    expect(dynamic).toContain('当前派出项目会话默认执行模式：标准模式')
  })

  test('Given 智能会话配置协同模式 When buildDynamicContext Then steward_state 展示派出执行模式', () => {
    const dynamic = buildDynamicContext({
      workspaceName: '智能会话',
      stewardContext: {
        projects: [],
        running: [],
        recentSettled: [],
        dispatchedExecutionMode: 'collaboration',
      },
    })

    expect(dynamic).toContain('<steward_state>')
    expect(dynamic).toContain('当前派出项目会话默认执行模式：协同模式')
  })
})
