import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { electronMockState, reclaimEnvMocks, resetEnvMocks } from './test-support/env-mocks'

/**
 * 提示词构建器会读取 Electron 主进程配置。
 *
 * electron / node:os 的 mock 统一由 ./test-support/env-mocks 注册（见该文件头部说明），
 * 本文件不再自己 mock.module：注册形状单点可控，避免「少一个导出就把后加载的模块打挂」。
 *
 * 文件起始处抢回注册槽：更早的测试文件可能注册过自己的 electron mock，下一次 import
 * 会拿到那份形状；抢回之后下面的动态 import 才落在统一形状上。业务模块一律动态加载，
 * 因为静态 import 会被提升到本语句之前。
 */
reclaimEnvMocks()

type PromptBuilderModule = typeof import('./agent-prompt-builder')
type MemoryServiceModule = typeof import('./memory-service')

let buildSystemPrompt: PromptBuilderModule['buildSystemPrompt']
let buildDynamicContext: PromptBuilderModule['buildDynamicContext']
let setMemoryRootsForTesting: MemoryServiceModule['setMemoryRootsForTesting']
let memoryRoot: string

beforeAll(async () => {
  const promptBuilder = await import('./agent-prompt-builder')
  buildSystemPrompt = promptBuilder.buildSystemPrompt
  buildDynamicContext = promptBuilder.buildDynamicContext
  setMemoryRootsForTesting = (await import('./memory-service')).setMemoryRootsForTesting
})

beforeEach(() => {
  // 不依赖 helper 注册时的默认值：把 app 数据目录显式固定到临时目录，
  // 避免构建器解析配置时落到真实用户目录。
  electronMockState.app.appDataDir = join(tmpdir(), 'proma-delegation-prompt-electron')
  memoryRoot = mkdtempSync(join(tmpdir(), 'proma-delegation-prompt-memory-'))
  setMemoryRootsForTesting({
    globalMemoryDir: join(memoryRoot, 'global'),
    projectMemoryDir: () => join(memoryRoot, 'project'),
  })
})

afterEach(() => {
  setMemoryRootsForTesting(undefined)
  rmSync(memoryRoot, { recursive: true, force: true })
  // 复位 electron 行为，避免本文件的设置泄漏给下一个用例。
  resetEnvMocks()
})

const baseContext = {
  sessionId: 'delegation-policy-test-session',
  permissionMode: 'plan' as const,
  productivityTools: { todosEnabled: false, calendarEnabled: false, obsidianEnabled: false },
  collaborationAvailable: true,
  currentModelId: 'claude-sonnet-4-5',
}

describe('系统提示词的委派策略段', () => {
  test('Given 无策略 When 构建提示词 Then 处于标准模式且不干预执行方式', () => {
    const prompt = buildSystemPrompt(baseContext)
    expect(prompt).toContain('委派默认复用当前模型 `claude-sonnet-4-5`；用户指定其他模型时，先查询可用模型。')
    expect(prompt).not.toContain('不要也不能为委派指定其他模型。')
    expect(prompt).toContain('## 执行模式：标准模式')
    expect(prompt).toContain('不额外干预执行方式')
    expect(prompt).not.toContain('主模型负责规划、协调和审核')
  })

  test('Given 委派模式（兼容旧版 inherit 策略）When 构建提示词 Then 说明固定当前模型并启用委派分工', () => {
    const prompt = buildSystemPrompt({
      ...baseContext,
      delegationPolicy: { policy: { mode: 'inherit' }, effectiveMode: 'inherit' },
    })
    expect(prompt).toContain('委派模型已由用户固定为当前对话模型；不要也不能为委派指定其他模型。')
    expect(prompt).not.toContain('委派默认复用当前模型')
    expect(prompt).toContain('## 执行模式：委派模式')
    expect(prompt).toContain('委派模型已由用户策略固定')
    expect(prompt).toContain('主模型负责规划、协调和审核')
    expect(prompt).toContain('委派模型（子会话）负责具体实施')
    expect(prompt).not.toContain('不额外干预执行方式')
  })

  test('Given specified 策略（委派模式）When 构建提示词 Then 文案含被固定的模型 id 且启用委派分工', () => {
    const prompt = buildSystemPrompt({
      ...baseContext,
      delegationPolicy: {
        policy: { mode: 'specified', executionMode: 'delegation', channelId: 'channel-a', modelId: 'deepseek-v3' },
        effectiveMode: 'specified',
        channelName: '自定义渠道',
      },
    })
    expect(prompt).toContain('委派模型已由用户固定为 `deepseek-v3`；不要也不能为委派指定其他模型。')
    expect(prompt).not.toContain('委派默认复用当前模型')
    expect(prompt).toContain('## 执行模式：委派模式')
    expect(prompt).toContain('主模型负责规划、协调和审核')
    expect(prompt).toContain('委派模型（子会话）负责具体实施')
  })

  test('Given 协同模式 When 构建提示词 Then 声明 Swarm 共享实时看板、归属边界与独立验证模型', () => {
    const prompt = buildSystemPrompt({
      ...baseContext,
      delegationPolicy: {
        policy: {
          mode: 'inherit',
          executionMode: 'collaboration',
          verifierChannelId: 'channel-v',
          verifierModelId: 'gpt-5-codex',
        },
        effectiveMode: 'inherit',
        verifierTarget: {
          channelId: 'channel-v',
          modelId: 'gpt-5-codex',
          channelName: 'OpenAI',
        },
      },
    })
    expect(prompt).toContain('## 执行模式：协同模式（Swarm 多 Agent 共享看板）')
    expect(prompt).toContain('mcp__collaboration__board_create_tasks')
    expect(prompt).toContain('ownedScope')
    expect(prompt).toContain('steer_delegation')
    expect(prompt).toContain('wakeOnBoardEvent')
    expect(prompt).toContain('finding')
    expect(prompt).toContain('具名工作 Agent')
    expect(prompt).toContain('verifier')
    expect(prompt).toContain('gpt-5-codex')
  })

  test('Given 深研模式 When 构建提示词 Then 声明 Boost 三阶段深度推理、DeepCoder/DeepInvestigator 选轨与主控独立抽检', () => {
    const prompt = buildSystemPrompt({
      ...baseContext,
      delegationPolicy: {
        policy: { mode: 'inherit', executionMode: 'deep_research' },
        effectiveMode: 'inherit',
      },
    })
    expect(prompt).toContain('## 执行模式：深研模式（Boost 深度推理流水线）')
    expect(prompt).toContain('DeepCoder')
    expect(prompt).toContain('DeepInvestigator')
    expect(prompt).toContain('阶段 3 · 主控独立抽检与交付')
    expect(prompt).toContain('re-verifier')
  })

  test('Given 策略设置了上限 When 构建提示词 Then 第一轮就声明并发上限', () => {
    const prompt = buildSystemPrompt({
      ...baseContext,
      delegationPolicy: {
        policy: { mode: 'inherit', maxConcurrent: 2 },
        effectiveMode: 'inherit',
      },
    })
    expect(prompt).toContain('本会话同时运行的委派子会话上限 2 个')
    // 默认模式下用户设了上限也要可见
    const defaultPrompt = buildSystemPrompt({
      ...baseContext,
      delegationPolicy: {
        policy: { mode: 'specified', channelId: 'channel-a', modelId: 'gone', maxConcurrent: 3 },
        effectiveMode: 'default',
        fallback: { from: 'specified', reason: 'model-unavailable', channelId: 'channel-a', modelId: 'gone' },
      },
    })
    expect(defaultPrompt).toContain('本会话同时运行的委派子会话上限 3 个')
    // 未设上限时不额外声明，保持历史行为
    expect(buildSystemPrompt(baseContext)).not.toContain('本会话同时运行的委派子会话上限')
  })

  test('Given specified 降级为 default When 构建提示词 Then 模型规则回落默认但仍保持委派模式分工', () => {
    const prompt = buildSystemPrompt({
      ...baseContext,
      delegationPolicy: {
        policy: { mode: 'specified', channelId: 'channel-a', modelId: 'gone' },
        effectiveMode: 'default',
        fallback: { from: 'specified', reason: 'model-unavailable', channelId: 'channel-a', modelId: 'gone' },
      },
    })
    expect(prompt).toContain('委派默认复用当前模型 `claude-sonnet-4-5`')
    expect(prompt).not.toContain('不要也不能为委派指定其他模型。')
    expect(prompt).not.toContain('委派模型已由用户策略固定')
    expect(prompt).toContain('主模型负责规划、协调和审核')
  })

  test('Given 非标准执行模式 When 构建每轮动态上下文 Then 注入 execution_mode 与协作看板快照', () => {
    const standardCtx = buildDynamicContext({
      executionContext: { mode: 'standard' },
    })
    expect(standardCtx).not.toContain('<execution_mode')

    const delegationCtx = buildDynamicContext({
      executionContext: { mode: 'delegation' },
    })
    expect(delegationCtx).toContain('<execution_mode mode="delegation">')
    expect(delegationCtx).toContain('主模型负责规划、协调与审核')

    const emptyCollabCtx = buildDynamicContext({
      executionContext: {
        mode: 'collaboration',
        board: { sessionId: 's-1', updatedAt: 0, tasks: [] },
      },
    })
    expect(emptyCollabCtx).toContain('<execution_mode mode="collaboration">')
    expect(emptyCollabCtx).toContain('board_create_tasks')
    expect(emptyCollabCtx).toContain('boardTaskId')

    const activeCollabCtx = buildDynamicContext({
      executionContext: {
        mode: 'collaboration',
        board: {
          sessionId: 's-1',
          updatedAt: 100,
          tasks: [
            {
              id: 'T-1',
              title: '实现后端接口',
              status: 'in_review',
              assignee: 'worker-api',
              notes: '待 verifier 核验',
              updatedAt: 100,
              updatedBy: 'worker-api',
            },
          ],
        },
      },
    })
    expect(activeCollabCtx).toContain('T-1 [in_review] (@worker-api): 实现后端接口 — 待 verifier 核验')
    expect(activeCollabCtx).toContain('steer_delegation')

    const deepCtx = buildDynamicContext({
      executionContext: { mode: 'deep_research' },
    })
    expect(deepCtx).toContain('<execution_mode mode="deep_research">')
    expect(deepCtx).toContain('Boost 深度推理流水线')
    expect(deepCtx).toContain('DeepCoder')
    expect(deepCtx).toContain('DeepInvestigator')
    expect(deepCtx).toContain('implement / challenge / fix / reverify')
  })

  test('Given 协同看板任务 notes 超长 When 构建每轮动态上下文 Then 截断为 300 字符并提示按需读取', () => {
    const longNotes = `开头标记${'N'.repeat(600)}尾部标记`
    const ctx = buildDynamicContext({
      executionContext: {
        mode: 'collaboration',
        board: {
          sessionId: 's-long-notes',
          updatedAt: 1,
          tasks: [
            {
              id: 'T-1',
              title: '长备注任务',
              status: 'in_progress',
              assignee: 'worker-a',
              notes: longNotes,
              updatedAt: 1,
              updatedBy: 'worker-a',
            },
          ],
        },
      },
    })
    expect(ctx).toContain('开头标记')
    expect(ctx).not.toContain('尾部标记')
    expect(ctx).toContain('已截断')
  })
})
