import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProjectInstructionSessionState } from '@proma/shared'
import { ProjectInstructionScopeController } from './pi-project-instruction-scope'

type ExtensionAPI = Parameters<ReturnType<ProjectInstructionScopeController['createExtension']>>[0]
import { resolveProjectInstructions } from '../project-instruction-resolver'

const temporaryRoots: string[] = []

function createProject(): string {
  const projectRoot = mkdtempSync(join(tmpdir(), 'proma-instruction-scope-'))
  temporaryRoots.push(projectRoot)
  return projectRoot
}

function createController(
  projectRoot: string,
  resumeState?: ProjectInstructionSessionState,
  onStateChange?: (state: ProjectInstructionSessionState) => void,
  supportsMidConvoSystemMessages?: boolean,
): ProjectInstructionScopeController {
  return new ProjectInstructionScopeController({
    projectRoot,
    cwd: projectRoot,
    // 会话开始时已交付的指令与真实启动一致：只包含项目根当前解析出的来源。
    initialSources: resolveProjectInstructions({ projectRoot }).sources,
    resumeState,
    onStateChange,
    supportsMidConvoSystemMessages,
  })
}

/** 记录扩展注册的 hook，验证不再注册 settle 续跑。 */
function createFakePi(): { handlers: Map<string, (event: never) => unknown>; api: ExtensionAPI } {
  const handlers = new Map<string, (event: never) => unknown>()
  const api = {
    on(event: string, handler: (event: never) => unknown) {
      handlers.set(event, handler)
    },
  } as unknown as ExtensionAPI
  return { handlers, api }
}

afterEach(() => {
  for (const projectRoot of temporaryRoots.splice(0)) {
    rmSync(projectRoot, { recursive: true, force: true })
  }
})

describe('非阻断的项目指令作用域控制器', () => {
  test('Given 子目录存在未注入的 AGENTS.md When 首次 read/edit/write/grep/find/ls Then 全部放行并激活待注入', () => {
    const projectRoot = createProject()
    writeFileSync(join(projectRoot, 'AGENTS.md'), '# 根目录规则\n')
    const toolCases = [
      { toolName: 'read', directory: 'read-dir', path: join('read-dir', 'a.ts') },
      { toolName: 'edit', directory: 'edit-dir', path: join('edit-dir', 'a.ts') },
      { toolName: 'write', directory: 'write-dir', path: join('write-dir', 'a.ts') },
      { toolName: 'grep', directory: 'grep-dir', path: join('grep-dir', 'a.ts') },
      { toolName: 'find', directory: 'find-dir', path: 'find-dir' },
      { toolName: 'ls', directory: 'ls-dir', path: 'ls-dir' },
    ]
    for (const toolCase of toolCases) {
      mkdirSync(join(projectRoot, toolCase.directory))
      writeFileSync(join(projectRoot, toolCase.directory, 'AGENTS.md'), `# ${toolCase.directory} 规则\n`)
    }
    // grep 的目标必须是真实文件，解析器才会按文件所在目录求 scope。
    writeFileSync(join(projectRoot, 'grep-dir', 'a.ts'), 'export {}\n')
    const controller = createController(projectRoot)

    // 根目录指令在会话开始已交付，普通调用直接放行。
    expect(controller.beforeToolCall({ toolName: 'read', input: { path: 'README.md' } })).toBeUndefined()
    expect(controller.exportState().pendingSources).toHaveLength(0)

    // 首次访问每个未注入子目录都直接放行，绝不阻断。
    for (const toolCase of toolCases) {
      expect(controller.beforeToolCall({ toolName: toolCase.toolName, input: { path: toolCase.path } })).toBeUndefined()
    }
    expect(controller.exportState().pendingSources).toHaveLength(toolCases.length)

    // 下一轮 system prompt 注入全部激活来源，注入后收敛。
    const prompt = controller.appendPendingInstructions('基础系统提示词')
    for (const toolCase of toolCases) {
      expect(prompt).toContain(`${toolCase.directory} 规则`)
    }
    expect(controller.exportState().pendingSources).toHaveLength(0)
    expect(controller.appendPendingInstructions('基础系统提示词')).toBe('基础系统提示词')
    expect(controller.beforeToolCall({ toolName: 'read', input: { path: join('read-dir', 'a.ts') } })).toBeUndefined()
    expect(controller.exportState().pendingSources).toHaveLength(0)
  })

  test('Given 扩展注册 When 创建扩展 Then 只注册 tool_call 与 before_agent_start，不再注册 settle 续跑', () => {
    const projectRoot = createProject()
    writeFileSync(join(projectRoot, 'AGENTS.md'), '# 根目录规则\n')
    mkdirSync(join(projectRoot, 'sub'))
    writeFileSync(join(projectRoot, 'sub', 'AGENTS.md'), '# 子目录规则\n')
    const states: ProjectInstructionSessionState[] = []
    const controller = createController(projectRoot, undefined, (state) => states.push(state))
    const { handlers, api } = createFakePi()
    controller.createExtension()(api)

    expect(handlers.has('tool_call')).toBe(true)
    expect(handlers.has('before_agent_start')).toBe(true)
    expect(handlers.has('agent_before_settle')).toBe(false)

    controller.beforeToolCall({ toolName: 'read', input: { path: join('sub', 'a.ts') } })
    const start = handlers.get('before_agent_start')!
    const result = start({ systemPrompt: '基础系统提示词' } as never) as { systemPrompt: string } | undefined
    expect(result?.systemPrompt).toContain('## 已按访问路径激活的项目指令')
    expect(result?.systemPrompt).toContain('子目录规则')
    // 同一来源只注入一次；第二次触发返回 undefined。
    expect(start({ systemPrompt: '基础系统提示词' } as never)).toBeUndefined()
    // flush 后上报状态：已交付含子树来源，pending 清空。
    expect(states).toHaveLength(1)
    expect(states[0]?.pendingSources).toHaveLength(0)
    expect(states[0]?.deliveredKeys.some((key) => key.includes('sub'))).toBe(true)
  })

  test('Given 上一轮激活未注入 When 新控制器带 resumeState 创建 Then 下一轮 system prompt 注入且仅一次', () => {
    const projectRoot = createProject()
    writeFileSync(join(projectRoot, 'AGENTS.md'), '# 根目录规则\n')
    mkdirSync(join(projectRoot, 'sub'))
    writeFileSync(join(projectRoot, 'sub', 'AGENTS.md'), '# 子目录规则\n')
    const first = createController(projectRoot)
    first.beforeToolCall({ toolName: 'read', input: { path: join('sub', 'a.ts') } })
    const state = first.exportState()
    expect(state.pendingSources).toHaveLength(1)

    const second = createController(projectRoot, state)
    const prompt = second.appendPendingInstructions('基础系统提示词')
    expect(prompt).toContain('子目录规则')
    expect(second.appendPendingInstructions('基础系统提示词')).toBe('基础系统提示词')
    // 注入后再次触碰同一文件不会重新激活。
    second.beforeToolCall({ toolName: 'read', input: { path: join('sub', 'a.ts') } })
    expect(second.exportState().pendingSources).toHaveLength(0)
  })

  test('Given 上一轮已注入 When 新控制器带 resumeState 创建 Then 跨 run 去重不再重复注入', () => {
    const projectRoot = createProject()
    writeFileSync(join(projectRoot, 'AGENTS.md'), '# 根目录规则\n')
    mkdirSync(join(projectRoot, 'sub'))
    writeFileSync(join(projectRoot, 'sub', 'AGENTS.md'), '# 子目录规则\n')
    const first = createController(projectRoot)
    first.beforeToolCall({ toolName: 'read', input: { path: join('sub', 'a.ts') } })
    first.appendPendingInstructions('基础系统提示词')
    const state = first.exportState()
    expect(state.pendingSources).toHaveLength(0)
    expect(state.deliveredKeys.length).toBeGreaterThan(1)

    const second = createController(projectRoot, state)
    second.beforeToolCall({ toolName: 'read', input: { path: join('sub', 'a.ts') } })
    expect(second.appendPendingInstructions('基础系统提示词')).toBe('基础系统提示词')
    expect(second.exportState().pendingSources).toHaveLength(0)
  })

  test('Given 已注入的 AGENTS.md 内容改变 When 再次访问 Then 按新哈希重新激活并注入', () => {
    const projectRoot = createProject()
    writeFileSync(join(projectRoot, 'AGENTS.md'), '# 根目录规则\n')
    mkdirSync(join(projectRoot, 'sub'))
    writeFileSync(join(projectRoot, 'sub', 'AGENTS.md'), '# 子目录规则 v1\n')
    const controller = createController(projectRoot)

    controller.beforeToolCall({ toolName: 'read', input: { path: join('sub', 'a.ts') } })
    expect(controller.appendPendingInstructions('基础系统提示词')).toContain('子目录规则 v1')

    writeFileSync(join(projectRoot, 'sub', 'AGENTS.md'), '# 子目录规则 v2\n')
    controller.beforeToolCall({ toolName: 'read', input: { path: join('sub', 'a.ts') } })
    expect(controller.exportState().pendingSources).toHaveLength(1)
    expect(controller.appendPendingInstructions('基础系统提示词')).toContain('子目录规则 v2')
    expect(controller.appendPendingInstructions('基础系统提示词')).toBe('基础系统提示词')
  })

  test('Given 跨 run 后文件内容改变 When 带旧 state 的新控制器访问 Then 按新哈希重新激活', () => {
    const projectRoot = createProject()
    mkdirSync(join(projectRoot, 'sub'))
    writeFileSync(join(projectRoot, 'sub', 'AGENTS.md'), '# 子目录规则 v1\n')
    const first = createController(projectRoot)
    first.beforeToolCall({ toolName: 'read', input: { path: join('sub', 'a.ts') } })
    first.appendPendingInstructions('基础系统提示词')

    writeFileSync(join(projectRoot, 'sub', 'AGENTS.md'), '# 子目录规则 v2\n')
    const second = createController(projectRoot, first.exportState())
    second.beforeToolCall({ toolName: 'read', input: { path: join('sub', 'a.ts') } })
    expect(second.appendPendingInstructions('基础系统提示词')).toContain('子目录规则 v2')
  })

  test('Given 无指令文件的子目录或项目外目标 When 访问 Then 不激活', () => {
    const projectRoot = createProject()
    writeFileSync(join(projectRoot, 'AGENTS.md'), '# 根目录规则\n')
    mkdirSync(join(projectRoot, 'other'))
    writeFileSync(join(projectRoot, 'other', 'a.ts'), 'export {}\n')
    const controller = createController(projectRoot)

    expect(controller.beforeToolCall({ toolName: 'read', input: { path: join('other', 'a.ts') } })).toBeUndefined()
    expect(controller.beforeToolCall({ toolName: 'ls', input: { path: 'other' } })).toBeUndefined()
    expect(controller.beforeToolCall({ toolName: 'grep', input: { path: join('other', 'a.ts') } })).toBeUndefined()

    // 项目根之外的目标即使带指令文件也不进入 scope。
    const outsideRoot = createProject()
    writeFileSync(join(outsideRoot, 'AGENTS.md'), '# 项目外规则\n')
    expect(controller.beforeToolCall({ toolName: 'read', input: { path: join(outsideRoot, 'a.ts') } })).toBeUndefined()

    expect(controller.exportState().pendingSources).toHaveLength(0)
    expect(controller.appendPendingInstructions('基础系统提示词')).toBe('基础系统提示词')
  })

  test('Given 指令元数据解析失败 When 调用工具 Then 仍然放行且不激活', () => {
    const projectRoot = createProject()
    writeFileSync(join(projectRoot, 'AGENTS.md'), '# 根目录规则\n')
    const controller = createController(projectRoot)

    rmSync(projectRoot, { recursive: true, force: true })
    expect(controller.beforeToolCall({ toolName: 'read', input: { path: 'a.ts' } })).toBeUndefined()
    expect(controller.exportState().pendingSources).toHaveLength(0)
  })

  test('Given 非法 resumeState When 创建控制器 Then 视为全新会话不影响激活', () => {
    const projectRoot = createProject()
    mkdirSync(join(projectRoot, 'sub'))
    writeFileSync(join(projectRoot, 'sub', 'AGENTS.md'), '# 子目录规则\n')
    const controller = createController(projectRoot, { deliveredKeys: 'bad' } as unknown as ProjectInstructionSessionState)
    controller.beforeToolCall({ toolName: 'read', input: { path: join('sub', 'a.ts') } })
    expect(controller.appendPendingInstructions('基础系统提示词')).toContain('子目录规则')
  })
})

describe('legacy CLAUDE.md 非阻断迁移', () => {
  test('Given 目录仅有 legacy CLAUDE.md When edit/write Then 放行且下一轮 system prompt 注入迁移建议', () => {
    const projectRoot = createProject()
    writeFileSync(join(projectRoot, 'CLAUDE.md'), '# legacy 规则\n')
    writeFileSync(join(projectRoot, 'other.ts'), 'export {}\n')
    writeFileSync(join(projectRoot, 'second.ts'), 'export {}\n')
    const controller = createController(projectRoot)

    // 首次 edit/write 直接放行，不阻断也不终止本轮。
    expect(controller.beforeToolCall({ toolName: 'edit', input: { path: 'other.ts' } })).toBeUndefined()
    expect(controller.beforeToolCall({ toolName: 'write', input: { path: 'second.ts' } })).toBeUndefined()
    expect(controller.exportState().pendingLegacyReminders).toHaveLength(1)

    const prompt = controller.appendPendingInstructions('基础系统提示词')
    expect(prompt).toContain('AGENTS.md')
    expect(prompt).toContain('CLAUDE.md')

    // 同一来源只提醒一次；模型继续修改其他文件也不会再次触发。
    expect(controller.exportState().pendingLegacyReminders).toHaveLength(0)
    expect(controller.beforeToolCall({ toolName: 'edit', input: { path: 'other.ts' } })).toBeUndefined()
    expect(controller.appendPendingInstructions('基础系统提示词')).toBe('基础系统提示词')
  })

  test('Given legacy 提醒已消费 When 跨 run 恢复 Then 守卫持久不重复提醒', () => {
    const projectRoot = createProject()
    writeFileSync(join(projectRoot, 'CLAUDE.md'), '# legacy 规则\n')
    writeFileSync(join(projectRoot, 'other.ts'), 'export {}\n')
    const first = createController(projectRoot)
    first.beforeToolCall({ toolName: 'edit', input: { path: 'other.ts' } })
    first.appendPendingInstructions('基础系统提示词')
    const state = first.exportState()
    expect(state.consumedLegacyMigrations).toHaveLength(1)

    const second = createController(projectRoot, state)
    second.beforeToolCall({ toolName: 'edit', input: { path: 'other.ts' } })
    expect(second.exportState().pendingLegacyReminders).toHaveLength(0)
    expect(second.appendPendingInstructions('基础系统提示词')).toBe('基础系统提示词')
  })

  test('Given legacy 提醒尚未注入 When 跨 run 恢复 Then 下一轮仍注入一次', () => {
    const projectRoot = createProject()
    writeFileSync(join(projectRoot, 'CLAUDE.md'), '# legacy 规则\n')
    writeFileSync(join(projectRoot, 'other.ts'), 'export {}\n')
    const first = createController(projectRoot)
    first.beforeToolCall({ toolName: 'edit', input: { path: 'other.ts' } })
    const state = first.exportState()
    expect(state.pendingLegacyReminders).toHaveLength(1)

    const second = createController(projectRoot, state)
    expect(second.appendPendingInstructions('基础系统提示词')).toContain('项目指令迁移建议')
    expect(second.appendPendingInstructions('基础系统提示词')).toBe('基础系统提示词')
  })

  test('Given 目录仅有 legacy CLAUDE.md When 直接创建同目录 AGENTS.md Then 放行且不提示迁移', () => {
    const projectRoot = createProject()
    writeFileSync(join(projectRoot, 'CLAUDE.md'), '# legacy 规则\n')
    writeFileSync(join(projectRoot, 'other.ts'), 'export {}\n')
    const controller = createController(projectRoot)

    // 创建 AGENTS.md 本身就是迁移动作；此时磁盘上尚无 AGENTS.md，解析仍返回 legacy 来源。
    expect(controller.beforeToolCall({ toolName: 'write', input: { path: 'AGENTS.md' } })).toBeUndefined()
    expect(controller.exportState().pendingLegacyReminders).toHaveLength(0)

    writeFileSync(join(projectRoot, 'AGENTS.md'), '# 新建 AGENTS.md\n')
    expect(controller.beforeToolCall({ toolName: 'read', input: { path: 'other.ts' } })).toBeUndefined()
    expect(controller.appendPendingInstructions('基础系统提示词')).toContain('新建 AGENTS.md')
    expect(controller.beforeToolCall({ toolName: 'write', input: { path: 'other.ts' } })).toBeUndefined()
    expect(controller.exportState().pendingLegacyReminders).toHaveLength(0)
  })

  test('Given legacy 迁移建议已注入 When legacy 内容改变 Then 防御守卫不重置，只按新哈希激活指令', () => {
    const projectRoot = createProject()
    writeFileSync(join(projectRoot, 'CLAUDE.md'), '# legacy 规则 v1\n')
    writeFileSync(join(projectRoot, 'other.ts'), 'export {}\n')
    const controller = createController(projectRoot)

    controller.beforeToolCall({ toolName: 'edit', input: { path: 'other.ts' } })
    expect(controller.appendPendingInstructions('基础系统提示词')).toContain('AGENTS.md')

    // 内容变化产生新哈希，作为普通指令重新激活并再注入一次；
    // 但 legacy 迁移守卫已消费，不会额外获得第二次迁移提醒。
    writeFileSync(join(projectRoot, 'CLAUDE.md'), '# legacy 规则 v2\n')
    controller.beforeToolCall({ toolName: 'edit', input: { path: 'other.ts' } })
    const prompt = controller.appendPendingInstructions('基础系统提示词')
    expect(prompt).toContain('legacy 规则 v2')
    expect(prompt).not.toContain('项目指令迁移建议')
    expect(controller.beforeToolCall({ toolName: 'edit', input: { path: 'other.ts' } })).toBeUndefined()
    expect(controller.exportState().pendingLegacyReminders).toHaveLength(0)
  })

  test('Given legacy 目录只做只读访问 When read Then 不提示迁移', () => {
    const projectRoot = createProject()
    writeFileSync(join(projectRoot, 'CLAUDE.md'), '# legacy 规则\n')
    writeFileSync(join(projectRoot, 'other.ts'), 'export {}\n')
    const controller = createController(projectRoot)

    expect(controller.beforeToolCall({ toolName: 'read', input: { path: 'other.ts' } })).toBeUndefined()
    expect(controller.exportState().pendingLegacyReminders).toHaveLength(0)
    expect(controller.appendPendingInstructions('基础系统提示词')).toBe('基础系统提示词')
  })
})

/**
 * 支持对话中段 system 消息的模型走另一条注入路径：
 * 状态机照常在 before_agent_start flush，但结果进入内存 active 表，
 * 由 context_with_system 在每次请求时临时投影，不写回 system prompt。
 */
interface TestMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
  timestamp: number
}

type ContextProjection = { messages: TestMessage[] } | undefined

function contextHandlerOf(
  handlers: Map<string, (event: never) => unknown>,
): (event: { messages: TestMessage[] }) => ContextProjection {
  const handler = handlers.get('context_with_system')
  if (!handler) throw new Error('context_with_system handler 未注册')
  return handler as unknown as (event: { messages: TestMessage[] }) => ContextProjection
}

function startHandlerOf(
  handlers: Map<string, (event: never) => unknown>,
): (event: { systemPrompt: string }) => unknown {
  const handler = handlers.get('before_agent_start')
  if (!handler) throw new Error('before_agent_start handler 未注册')
  return (event) => handler(event as never)
}

/** 真实请求的初始上下文：head system + 一条用户消息。 */
function createHistory(): TestMessage[] {
  return [
    { role: 'system', content: '基础系统提示词', timestamp: 1000 },
    { role: 'user', content: '请实现功能', timestamp: 2000 },
  ]
}

function injectedSystemMessages(messages: TestMessage[]): TestMessage[] {
  return messages.filter((message) => message.role === 'system')
}

describe('支持对话中段 system 消息时的注入分支', () => {
  test('Given 模型支持对话中段 system 消息 When 激活来源 Then head 保持原样且投影插在锚点之后', () => {
    const projectRoot = createProject()
    writeFileSync(join(projectRoot, 'AGENTS.md'), '# 根目录规则\n')
    mkdirSync(join(projectRoot, 'sub'))
    writeFileSync(join(projectRoot, 'sub', 'AGENTS.md'), '# 子目录规则\n')
    const states: ProjectInstructionSessionState[] = []
    const controller = createController(projectRoot, undefined, (state) => states.push(state), true)
    const { handlers, api } = createFakePi()
    controller.createExtension()(api)

    expect(handlers.has('context_with_system')).toBe(true)
    expect(handlers.has('agent_before_settle')).toBe(false)

    controller.beforeToolCall({ toolName: 'read', input: { path: join('sub', 'a.ts') } })
    // 状态机照常推进，但 before_agent_start 不再返回 systemPrompt。
    expect(startHandlerOf(handlers)({ systemPrompt: '基础系统提示词' })).toBeUndefined()
    expect(states).toHaveLength(1)

    const history = createHistory()
    const projection = contextHandlerOf(handlers)({ messages: history })
    expect(projection).toBeDefined()
    const messages = projection?.messages ?? []

    // 第 0 条 head system 消息不被删除也不被改写。
    expect(messages[0]?.role).toBe('system')
    expect(messages[0]?.content).toBe('基础系统提示词')

    const systems = injectedSystemMessages(messages)
    expect(systems).toHaveLength(2)
    const injected = systems[1]?.content ?? ''
    expect(injected).toContain('## 已按访问路径激活的项目指令')
    expect(injected).toContain('子目录规则')
    // 项目根来源已在 base prompt 中，不得再进投影。
    expect(injected).not.toContain('根目录规则')
    // 插在锚点（首次激活时末条消息 timestamp=2000）之后。
    expect(messages).toHaveLength(3)
    expect(messages[2]?.role).toBe('system')
    // 传入列表不被就地修改。
    expect(history).toHaveLength(2)
  })

  test('Given 同一来源被多次访问 When 每次请求投影 Then 段落里该来源只出现一次', () => {
    const projectRoot = createProject()
    mkdirSync(join(projectRoot, 'sub'))
    writeFileSync(join(projectRoot, 'sub', 'AGENTS.md'), '# 子目录规则\n')
    const controller = createController(projectRoot, undefined, undefined, true)
    const { handlers, api } = createFakePi()
    controller.createExtension()(api)

    controller.beforeToolCall({ toolName: 'read', input: { path: join('sub', 'a.ts') } })
    controller.beforeToolCall({ toolName: 'read', input: { path: join('sub', 'b.ts') } })
    startHandlerOf(handlers)({ systemPrompt: '基础系统提示词' })
    // 下一轮再次激活同一来源（哈希未变，视为已交付，不应重新进入 pending）。
    controller.beforeToolCall({ toolName: 'read', input: { path: join('sub', 'c.ts') } })
    startHandlerOf(handlers)({ systemPrompt: '基础系统提示词' })

    const projection = contextHandlerOf(handlers)({ messages: createHistory() })
    const content = injectedSystemMessages(projection?.messages ?? [])[1]?.content ?? ''
    expect(content.split('子目录规则')).toHaveLength(2)
    expect(projection?.messages).toHaveLength(3)
  })

  test('Given active 不变 When 历史继续增长 Then 注入段落逐字节一致且位置不漂移', () => {
    const projectRoot = createProject()
    mkdirSync(join(projectRoot, 'sub'))
    writeFileSync(join(projectRoot, 'sub', 'AGENTS.md'), '# 子目录规则\n')
    const controller = createController(projectRoot, undefined, undefined, true)
    const { handlers, api } = createFakePi()
    controller.createExtension()(api)

    controller.beforeToolCall({ toolName: 'read', input: { path: join('sub', 'a.ts') } })
    startHandlerOf(handlers)({ systemPrompt: '基础系统提示词' })

    const first = contextHandlerOf(handlers)({ messages: createHistory() })
    // 第二次请求已经追加了更多历史消息：锚点仍在，注入位置不漂移。
    const grown: TestMessage[] = [
      ...createHistory(),
      { role: 'assistant', content: '已完成', timestamp: 3000 },
      { role: 'user', content: '继续', timestamp: 4000 },
    ]
    const second = contextHandlerOf(handlers)({ messages: grown })

    const firstInjected = injectedSystemMessages(first?.messages ?? [])[1]
    const secondInjected = injectedSystemMessages(second?.messages ?? [])[1]
    expect(secondInjected?.content).toBe(firstInjected?.content ?? '')
    expect(first?.messages.findIndex((message) => message.timestamp === firstInjected?.timestamp)).toBe(2)
    expect(second?.messages.findIndex((message) => message.timestamp === secondInjected?.timestamp)).toBe(2)
    // 后续消息保持未被改写，且排在注入块之后。
    expect(second?.messages.at(-1)?.content).toBe('继续')
  })

  test('Given 锚点消息已被压缩丢弃 When 请求投影 Then 退化插在 head 之后', () => {
    const projectRoot = createProject()
    mkdirSync(join(projectRoot, 'sub'))
    writeFileSync(join(projectRoot, 'sub', 'AGENTS.md'), '# 子目录规则\n')
    const controller = createController(projectRoot, undefined, undefined, true)
    const { handlers, api } = createFakePi()
    controller.createExtension()(api)

    controller.beforeToolCall({ toolName: 'read', input: { path: join('sub', 'a.ts') } })
    startHandlerOf(handlers)({ systemPrompt: '基础系统提示词' })
    contextHandlerOf(handlers)({ messages: createHistory() })

    // 历史被重写，锚点 timestamp=2000 消失。
    const rewritten: TestMessage[] = [
      { role: 'system', content: '基础系统提示词', timestamp: 9000 },
      { role: 'user', content: '压缩后的摘要', timestamp: 9100 },
    ]
    const projection = contextHandlerOf(handlers)({ messages: rewritten })
    const messages = projection?.messages ?? []
    expect(messages).toHaveLength(3)
    expect(messages[0]?.content).toBe('基础系统提示词')
    expect(messages[1]?.role).toBe('system')
    expect(messages[1]?.content).toContain('## 已按访问路径激活的项目指令')
    expect(messages[2]?.content).toBe('压缩后的摘要')
  })

  test('Given 不同目录来源以不同顺序激活 When 请求投影 Then 段落按路径稳定排序且逐字节一致', () => {
    const projectRoot = createProject()
    mkdirSync(join(projectRoot, 'a-dir'))
    mkdirSync(join(projectRoot, 'b-dir'))
    writeFileSync(join(projectRoot, 'a-dir', 'AGENTS.md'), '# A 规则\n')
    writeFileSync(join(projectRoot, 'b-dir', 'AGENTS.md'), '# B 规则\n')

    const forward = createController(projectRoot, undefined, undefined, true)
    const forwardPi = createFakePi()
    forward.createExtension()(forwardPi.api)
    forward.beforeToolCall({ toolName: 'read', input: { path: join('a-dir', 'x.ts') } })
    forward.beforeToolCall({ toolName: 'read', input: { path: join('b-dir', 'y.ts') } })
    startHandlerOf(forwardPi.handlers)({ systemPrompt: '基础系统提示词' })

    const backward = createController(projectRoot, undefined, undefined, true)
    const backwardPi = createFakePi()
    backward.createExtension()(backwardPi.api)
    backward.beforeToolCall({ toolName: 'read', input: { path: join('b-dir', 'y.ts') } })
    backward.beforeToolCall({ toolName: 'read', input: { path: join('a-dir', 'x.ts') } })
    startHandlerOf(backwardPi.handlers)({ systemPrompt: '基础系统提示词' })

    const forwardMessages = contextHandlerOf(forwardPi.handlers)({ messages: createHistory() })
    const backwardMessages = contextHandlerOf(backwardPi.handlers)({ messages: createHistory() })
    const forwardContent = injectedSystemMessages(forwardMessages?.messages ?? [])[1]?.content ?? ''
    const backwardContent = injectedSystemMessages(backwardMessages?.messages ?? [])[1]?.content ?? ''

    expect(forwardContent).toBe(backwardContent)
    expect(forwardContent.indexOf('a-dir')).toBeLessThan(forwardContent.indexOf('b-dir'))
  })

  test('Given active 与 pending 均为空 When 请求投影 Then 返回 undefined', () => {
    const projectRoot = createProject()
    const controller = createController(projectRoot, undefined, undefined, true)
    const { handlers, api } = createFakePi()
    controller.createExtension()(api)

    expect(contextHandlerOf(handlers)({ messages: createHistory() })).toBeUndefined()
  })

  test('Given 投影过程抛错 When handler 捕获异常 Then 返回 undefined 且 active 状态不丢失', () => {
    const projectRoot = createProject()
    mkdirSync(join(projectRoot, 'sub'))
    writeFileSync(join(projectRoot, 'sub', 'AGENTS.md'), '# 子目录规则\n')
    const controller = createController(projectRoot, undefined, undefined, true)
    const { handlers, api } = createFakePi()
    controller.createExtension()(api)

    controller.beforeToolCall({ toolName: 'read', input: { path: join('sub', 'a.ts') } })
    startHandlerOf(handlers)({ systemPrompt: '基础系统提示词' })

    const throwingMessages = new Proxy([] as TestMessage[], {
      get() {
        throw new Error('messages 不可读')
      },
    })
    expect(contextHandlerOf(handlers)({ messages: throwingMessages })).toBeUndefined()

    // 已激活来源仍在：下一次正常请求照常投影。
    const projection = contextHandlerOf(handlers)({ messages: createHistory() })
    expect(injectedSystemMessages(projection?.messages ?? [])[1]?.content).toContain('子目录规则')
  })

  test('Given 上一轮已交付且文件未变 When 新会话 resume 创建 Then 无需重新访问即恢复投影', () => {
    const projectRoot = createProject()
    mkdirSync(join(projectRoot, 'sub'))
    writeFileSync(join(projectRoot, 'sub', 'AGENTS.md'), '# 子目录规则\n')
    const first = createController(projectRoot, undefined, undefined, true)
    const firstPi = createFakePi()
    first.createExtension()(firstPi.api)
    first.beforeToolCall({ toolName: 'read', input: { path: join('sub', 'a.ts') } })
    startHandlerOf(firstPi.handlers)({ systemPrompt: '基础系统提示词' })
    const state = first.exportState()

    const second = createController(projectRoot, state, undefined, true)
    const secondPi = createFakePi()
    second.createExtension()(secondPi.api)
    // 不访问任何文件，直接投影。
    const projection = contextHandlerOf(secondPi.handlers)({ messages: createHistory() })
    expect(injectedSystemMessages(projection?.messages ?? [])[1]?.content).toContain('子目录规则')
  })

  test('Given 上一轮交付后文件已改 When 新会话 resume 创建 Then 丢弃旧内容等重新激活', () => {
    const projectRoot = createProject()
    mkdirSync(join(projectRoot, 'sub'))
    writeFileSync(join(projectRoot, 'sub', 'AGENTS.md'), '# 子目录规则一\n')
    const first = createController(projectRoot, undefined, undefined, true)
    const firstPi = createFakePi()
    first.createExtension()(firstPi.api)
    first.beforeToolCall({ toolName: 'read', input: { path: join('sub', 'a.ts') } })
    startHandlerOf(firstPi.handlers)({ systemPrompt: '基础系统提示词' })
    const state = first.exportState()

    writeFileSync(join(projectRoot, 'sub', 'AGENTS.md'), '# 子目录规则二\n')
    const second = createController(projectRoot, state, undefined, true)
    const secondPi = createFakePi()
    second.createExtension()(secondPi.api)
    expect(contextHandlerOf(secondPi.handlers)({ messages: createHistory() })).toBeUndefined()

    // 重新访问后按新哈希激活，投影只包含新内容。
    second.beforeToolCall({ toolName: 'read', input: { path: join('sub', 'a.ts') } })
    startHandlerOf(secondPi.handlers)({ systemPrompt: '基础系统提示词' })
    const projection = contextHandlerOf(secondPi.handlers)({ messages: createHistory() })
    const content = injectedSystemMessages(projection?.messages ?? [])[1]?.content ?? ''
    expect(content).toContain('子目录规则二')
    expect(content).not.toContain('子目录规则一')
  })

  test('Given legacy CLAUDE.md 目录被修改 When 请求投影 Then 迁移提醒只出现在 system 消息里且一次性', () => {
    const projectRoot = createProject()
    mkdirSync(join(projectRoot, 'legacy-dir'))
    writeFileSync(join(projectRoot, 'legacy-dir', 'CLAUDE.md'), '# legacy 规则\n')
    writeFileSync(join(projectRoot, 'legacy-dir', 'a.ts'), 'export {}\n')
    const controller = createController(projectRoot, undefined, undefined, true)
    const { handlers, api } = createFakePi()
    controller.createExtension()(api)

    controller.beforeToolCall({ toolName: 'edit', input: { path: join('legacy-dir', 'a.ts') } })
    expect(startHandlerOf(handlers)({ systemPrompt: '基础系统提示词' })).toBeUndefined()

    const first = contextHandlerOf(handlers)({ messages: createHistory() })
    const firstMessages = first?.messages ?? []
    const users = firstMessages.filter((message) => message.role === 'user')
    // 绝不新增 user 消息，也不改写已有 user 消息。
    expect(users).toHaveLength(1)
    expect(users[0]?.content).toBe('请实现功能')
    expect(firstMessages).toHaveLength(3)

    const injected = injectedSystemMessages(firstMessages)[1]?.content ?? ''
    expect(injected).toContain('## 项目指令迁移建议')
    expect(injected).toContain('CLAUDE.md')

    // 迁移提醒是一次性的；稳定段落继续逐请求下发给同一来源。
    const second = contextHandlerOf(handlers)({ messages: createHistory() })
    const secondInjected = injectedSystemMessages(second?.messages ?? [])[1]?.content ?? ''
    expect(secondInjected).toContain('## 已按访问路径激活的项目指令')
    expect(secondInjected).not.toContain('## 项目指令迁移建议')
  })

  test('Given 支持对话中段 system 消息 When 误调用 system prompt 注入入口 Then 只推进状态机不拼接文本', () => {
    const projectRoot = createProject()
    mkdirSync(join(projectRoot, 'sub'))
    writeFileSync(join(projectRoot, 'sub', 'AGENTS.md'), '# 子目录规则\n')
    const controller = createController(projectRoot, undefined, undefined, true)
    controller.beforeToolCall({ toolName: 'read', input: { path: join('sub', 'a.ts') } })

    expect(controller.appendPendingInstructions('基础系统提示词')).toBe('基础系统提示词')
    expect(controller.exportState().pendingSources).toHaveLength(0)
  })
})
