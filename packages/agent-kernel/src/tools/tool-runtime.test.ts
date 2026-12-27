import { describe, expect, test } from 'bun:test'
import { Type } from 'typebox'
import { createPiAiGateway } from '../gateway/pi-ai-gateway.ts'
import type { KernelToolCallBlock } from '../types/content.ts'
import { defineKernelTool } from '../types/tool.ts'
import { createTempWorkspace } from './test-helpers.ts'
import { LocalWorkspaceBackend } from './local-backend.ts'
import { ToolRegistry } from './tool-registry.ts'
import { ToolRuntime } from './tool-runtime.ts'

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function call(id: string, name: string, args: Record<string, unknown>): KernelToolCallBlock {
  return {
    type: 'toolCall',
    id,
    name,
    arguments: args as KernelToolCallBlock['arguments'],
  }
}

describe('ToolRuntime 参数校验与权限审批', () => {
  test('Given 权限 deny / allow+updatedInput / 参数非法 When 执行批量工具 Then 结果与副作用符合预期', async () => {
    const gateway = await createPiAiGateway()
    const executed: string[] = []
    const echoTool = defineKernelTool({
      name: 'echo_tool',
      label: '回显',
      description: '回显入参',
      parameters: Type.Object({ value: Type.String() }),
      readOnly: true,
      execute: async (params) => {
        executed.push(params.value)
        return { content: [{ type: 'text', text: `echo:${params.value}` }] }
      },
    })
    let mode: 'deny' | 'allow-updated' = 'deny'
    const runtime = new ToolRuntime({
      gateway,
      tools: [echoTool],
      canUseTool: (_toolName, input) => {
        if (mode === 'deny') {
          return { behavior: 'deny', message: '用户拒绝' }
        }
        const record = input as Record<string, unknown>
        return { behavior: 'allow', updatedInput: { ...record, value: 'updated' } }
      },
    })

    const denied = await runtime.executeBatch([call('c1', 'echo_tool', { value: 'x' })], { turn: 1 })
    expect(denied[0]?.isError).toBe(true)
    expect(denied[0]?.isError && denied[0]?.result.content[0]?.type === 'text'
      ? denied[0].result.content[0].text
      : '').toContain('权限被拒绝')
    expect(denied[0]?.isError && denied[0]?.result.content[0]?.type === 'text'
      ? denied[0].result.content[0].text
      : '').toContain('用户拒绝')
    expect(executed).toEqual([])

    mode = 'allow-updated'
    const allowed = await runtime.executeBatch([call('c2', 'echo_tool', { value: 'raw' })], { turn: 1 })
    expect(allowed[0]?.isError).toBe(false)
    expect(allowed[0]?.result.content).toEqual([{ type: 'text', text: 'echo:updated' }])
    expect(executed).toEqual(['updated'])

    const invalid = await runtime.executeBatch([call('c3', 'echo_tool', {})], { turn: 1 })
    expect(invalid[0]?.isError).toBe(true)
    expect(invalid[0]?.isError && invalid[0]?.result.content[0]?.type === 'text'
      ? invalid[0].result.content[0].text
      : '').toContain('工具参数校验失败')
    expect(executed).toEqual(['updated'])
  })

  test('Given 未注册工具或工具抛错 When 执行 Then 返回结构化错误结果', async () => {
    const gateway = await createPiAiGateway()
    const boomTool = defineKernelTool({
      name: 'boom_tool',
      label: '爆炸工具',
      description: '总是抛错',
      parameters: Type.Object({}),
      execute: async () => {
        throw new Error('工具内部爆炸')
      },
    })
    const runtime = new ToolRuntime({ gateway, tools: [boomTool] })
    const outcomes = await runtime.executeBatch([
      call('c1', 'missing_tool', {}),
      call('c2', 'boom_tool', {}),
    ], { turn: 1 })
    expect(outcomes[0]?.isError).toBe(true)
    const firstText = outcomes[0]?.result.content[0]
    expect(firstText?.type === 'text' ? firstText.text : '').toContain('未注册的工具：missing_tool')
    expect(outcomes[1]?.isError).toBe(true)
    const secondText = outcomes[1]?.result.content[0]
    expect(secondText?.type === 'text' ? secondText.text : '').toContain('工具内部爆炸')
  })
})

describe('ToolRuntime 独占规则', () => {
  const executed: string[] = []
  const make = (name: string) => defineKernelTool({
    name,
    label: name,
    description: `${name} 工具`,
    parameters: Type.Object({}),
    execute: async () => {
      executed.push(name)
      return { content: [{ type: 'text', text: `${name} ok` }] }
    },
  })

  test('Given AskUserQuestion 与其他工具同批 When 执行 Then 整批拒绝且都不执行', async () => {
    executed.length = 0
    const gateway = await createPiAiGateway()
    const runtime = new ToolRuntime({
      gateway,
      tools: [make('AskUserQuestion'), make('other_tool')],
    })
    const outcomes = await runtime.executeBatch([
      call('c1', 'AskUserQuestion', {}),
      call('c2', 'other_tool', {}),
    ], { turn: 1 })
    expect(outcomes).toHaveLength(2)
    expect(outcomes.every((outcome) => outcome.isError)).toBe(true)
    const texts = outcomes.map((outcome) => (outcome.result.content[0]?.type === 'text' ? outcome.result.content[0].text : ''))
    expect(texts[0]).toContain('AskUserQuestion 必须单独调用')
    expect(texts[1]).toContain('AskUserQuestion')
    expect(executed).toEqual([])

    const single = await runtime.executeBatch([call('c3', 'AskUserQuestion', {})], { turn: 1 })
    expect(single[0]?.isError).toBe(false)
    expect(executed).toEqual(['AskUserQuestion'])
  })

  test('Given CompactContext 与其他工具同批 When 执行 Then 整批拒绝；单独调用则允许', async () => {
    executed.length = 0
    const gateway = await createPiAiGateway()
    const runtime = new ToolRuntime({
      gateway,
      tools: [make('CompactContext'), make('read')],
    })
    const mixed = await runtime.executeBatch([
      call('c1', 'CompactContext', {}),
      call('c2', 'read', {}),
    ], { turn: 1 })
    expect(mixed.every((outcome) => outcome.isError)).toBe(true)
    const texts = mixed.map((outcome) => (outcome.result.content[0]?.type === 'text' ? outcome.result.content[0].text : ''))
    expect(texts.some((text) => text.includes('CompactContext 必须单独调用'))).toBe(true)
    expect(executed).toEqual([])

    const alone = await runtime.executeBatch([call('c3', 'CompactContext', {})], { turn: 1 })
    expect(alone[0]?.isError).toBe(false)
    expect(executed).toEqual(['CompactContext'])
  })
})

describe('ToolRuntime 受控并发与 FileMutationLock', () => {
  test('Given 默认 maxToolConcurrency=1 When 两个只读工具并发提交 Then 完全串行', async () => {
    const gateway = await createPiAiGateway()
    let active = 0
    let maxActive = 0
    const waitTool = defineKernelTool({
      name: 'wait_tool',
      label: '等待工具',
      description: '等待指定毫秒',
      parameters: Type.Object({ id: Type.String(), ms: Type.Number() }),
      readOnly: true,
      execute: async (params) => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await delay(params.ms)
        active -= 1
        return { content: [{ type: 'text', text: params.id }] }
      },
    })
    const runtime = new ToolRuntime({ gateway, tools: [waitTool] })
    const outcomes = await runtime.executeBatch([
      call('c1', 'wait_tool', { id: 'a', ms: 15 }),
      call('c2', 'wait_tool', { id: 'b', ms: 1 }),
    ], { turn: 1 })
    expect(maxActive).toBe(1)
    expect(outcomes.map((outcome) => outcome.result.content)).toEqual([
      [{ type: 'text', text: 'a' }],
      [{ type: 'text', text: 'b' }],
    ])
  })

  test('Given maxToolConcurrency=2 When 两个只读工具并发提交 Then 受控并发执行', async () => {
    const gateway = await createPiAiGateway()
    let active = 0
    let maxActive = 0
    const waitTool = defineKernelTool({
      name: 'wait_tool',
      label: '等待工具',
      description: '等待指定毫秒',
      parameters: Type.Object({ id: Type.String(), ms: Type.Number() }),
      readOnly: true,
      execute: async (params) => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await delay(params.ms)
        active -= 1
        return { content: [{ type: 'text', text: params.id }] }
      },
    })
    const runtime = new ToolRuntime({ gateway, tools: [waitTool], maxToolConcurrency: 2 })
    await runtime.executeBatch([
      call('c1', 'wait_tool', { id: 'a', ms: 20 }),
      call('c2', 'wait_tool', { id: 'b', ms: 20 }),
    ], { turn: 1 })
    expect(maxActive).toBe(2)
  })

  test('Given 写工具以不同路径拼写写同一规范路径 When 并发提交 Then FileMutationLock 串行化', async () => {
    const workspace = await createTempWorkspace()
    const gateway = await createPiAiGateway()
    const backend = new LocalWorkspaceBackend({ cwd: workspace.dir })
    const activePaths = new Map<string, number>()
    let maxSamePath = 0
    let activeAll = 0
    let maxActiveAll = 0
    try {
      const writeTool = defineKernelTool({
        name: 'slow_write',
        label: '慢写',
        description: '模拟写文件',
        parameters: Type.Object({ path: Type.String(), delayMs: Type.Number() }),
        execute: async (params) => {
          const canonical = backend.resolvePath(params.path)
          activeAll += 1
          maxActiveAll = Math.max(maxActiveAll, activeAll)
          const count = (activePaths.get(canonical) ?? 0) + 1
          activePaths.set(canonical, count)
          maxSamePath = Math.max(maxSamePath, count)
          await delay(params.delayMs)
          activePaths.set(canonical, (activePaths.get(canonical) ?? 1) - 1)
          activeAll -= 1
          return { content: [{ type: 'text', text: canonical }] }
        },
      })
      const runtime = new ToolRuntime({
        gateway,
        backend,
        tools: [writeTool],
        maxToolConcurrency: 2,
      })
      const samePath = await runtime.executeBatch([
        call('c1', 'slow_write', { path: 'same.txt', delayMs: 15 }),
        call('c2', 'slow_write', { path: './same.txt', delayMs: 1 }),
      ], { turn: 1 })
      expect(samePath.every((outcome) => !outcome.isError)).toBe(true)
      expect(maxSamePath).toBe(1)

      maxActiveAll = 0
      const differentPaths = await runtime.executeBatch([
        call('c3', 'slow_write', { path: 'a.txt', delayMs: 15 }),
        call('c4', 'slow_write', { path: 'b.txt', delayMs: 15 }),
      ], { turn: 1 })
      expect(differentPaths.every((outcome) => !outcome.isError)).toBe(true)
      expect(maxActiveAll).toBe(2)
    } finally {
      await workspace.cleanup()
    }
  })

  test('Given 工具调用 onUpdate When 带 observer 执行 Then 透传 tool_update 中间结果', async () => {
    const gateway = await createPiAiGateway()
    const updateTool = defineKernelTool({
      name: 'update_tool',
      label: '进度工具',
      description: '上报中间进度',
      parameters: Type.Object({}),
      readOnly: true,
      execute: async (_params, context) => {
        context.onUpdate?.({ content: [{ type: 'text', text: 'partial-1' }], isError: false })
        context.onUpdate?.({ content: [{ type: 'text', text: 'partial-2' }], isError: false })
        return { content: [{ type: 'text', text: 'final' }] }
      },
    })
    const runtime = new ToolRuntime({ gateway, tools: [updateTool] })
    const updates: string[] = []
    const ends: boolean[] = []
    const outcomes = await runtime.executeBatch([call('c1', 'update_tool', {})], {
      turn: 1,
      observer: {
        onUpdate: (info) => {
          const block = info.partial.content[0]
          updates.push(block?.type === 'text' ? block.text : '')
        },
        onEnd: (info) => {
          ends.push(info.outcome.isError)
        },
      },
    })
    expect(updates).toEqual(['partial-1', 'partial-2'])
    expect(ends).toEqual([false])
    expect(outcomes[0]?.result.content).toEqual([{ type: 'text', text: 'final' }])
  })

  test('Given batch 上下文钩子 When 执行工具 Then 钩子可改写输入与结果', async () => {
    const gateway = await createPiAiGateway()
    const seen: string[] = []
    const tool = defineKernelTool({
      name: 'hook_tool',
      label: '钩子工具',
      description: '记录输入',
      parameters: Type.Object({ value: Type.String() }),
      readOnly: true,
      execute: async (params) => {
        seen.push(params.value)
        return { content: [{ type: 'text', text: `raw:${params.value}` }] }
      },
    })
    const runtime = new ToolRuntime({ gateway, tools: [tool] })
    const outcomes = await runtime.executeBatch([call('c1', 'hook_tool', { value: 'a' })], {
      turn: 1,
      beforeToolCall: (info) => ({
        updatedInput: { value: `${(info.input as { value: string }).value}-hook` },
      }),
      afterToolCall: () => ({
        content: [{ type: 'text', text: 'replaced' }],
      }),
    })
    expect(seen).toEqual(['a-hook'])
    expect(outcomes[0]?.result.content).toEqual([{ type: 'text', text: 'replaced' }])
  })
})

describe('ToolRuntime 与 ToolSearch 集成', () => {
  test('Given deferred 工具 When 执行 tool_search Then 激活后出现在声明列表末尾并保持前缀稳定', async () => {
    const gateway = await createPiAiGateway()
    const registry = new ToolRegistry({
      tools: [
        defineKernelTool({
          name: 'local_read',
          label: '本地读取',
          description: '读取本地文件',
          parameters: Type.Object({}),
          readOnly: true,
          execute: async () => ({ content: [{ type: 'text', text: 'read' }] }),
        }),
        defineKernelTool({
          name: 'remote_grep',
          label: '远端搜索',
          description: '通过远端后端搜索内容',
          deferred: true,
          parameters: Type.Object({}),
          readOnly: true,
          execute: async () => ({ content: [{ type: 'text', text: 'grep' }] }),
        }),
      ],
    })
    const runtime = new ToolRuntime({ gateway, registry })
    expect(runtime.getActiveToolSpecs().map((spec) => spec.name)).toEqual(['local_read', 'tool_search'])

    const outcomes = await runtime.executeBatch([
      call('search-1', 'tool_search', { query: '远端 搜索' }),
    ], { turn: 1 })
    expect(outcomes[0]?.isError).toBe(false)
    const details = outcomes[0]?.result.details as { activated?: string[] }
    expect(details.activated).toEqual(['remote_grep'])
    expect(runtime.getActiveToolSpecs().map((spec) => spec.name))
      .toEqual(['local_read', 'tool_search', 'remote_grep'])
  })
})
