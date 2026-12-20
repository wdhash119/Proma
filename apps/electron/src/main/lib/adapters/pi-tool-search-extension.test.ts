/**
 * `tool_search` 激活胶层（阶段三 #9 Layer 1）的单元测试。
 *
 * 用一个最小 fake `ExtensionAPI` 钉住三件事：
 * - 把 `tool_search` 追加进 active 集合，且**不丢**已有工具与它们的顺序；
 * - 幂等：重复触发不重复追加，已激活时**完全不调用** `setActiveTools()`
 *   （真实 `setActiveTools()` 会重建 system prompt 并记录工具变更，每轮空调用会让提示词缓存失效）；
 * - 工厂本身不注册任何工具：没有 `createToolSearchExtension()` 时它必须是空操作。
 */

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { createPiToolSearchActivationExtension, PI_TOOL_SEARCH_TOOL_NAME } from './pi-tool-search-extension'

type Handler = () => unknown

interface FakePiHarness {
  factory: (pi: ExtensionAPI) => unknown
  emit: (event: 'session_start' | 'before_agent_start') => Promise<void>
  active: string[]
  setActiveToolCalls: string[][]
  registeredTools: string[]
  handlerEvents: string[]
}

function createFakePi(initialActive: readonly string[]): FakePiHarness {
  const active = [...initialActive]
  const setActiveToolCalls: string[][] = []
  const registeredTools: string[] = []
  const handlers = new Map<string, Handler[]>()

  const pi = {
    getActiveTools: () => [...active],
    setActiveTools: (names: string[]) => {
      setActiveToolCalls.push([...names])
      active.length = 0
      active.push(...names)
    },
    registerTool: (definition: { name: string }) => {
      registeredTools.push(definition.name)
    },
    on: (event: string, handler: Handler) => {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {
        handlers.set(event, (handlers.get(event) ?? []).filter((candidate) => candidate !== handler))
      }
    },
  }

  const factory = createPiToolSearchActivationExtension()
  // fake 只实现本扩展真正用到的 `getActiveTools`/`setActiveTools`/`registerTool`/`on`。
  factory(pi as unknown as ExtensionAPI)

  return {
    factory,
    emit: async (event) => {
      for (const handler of handlers.get(event) ?? []) {
        await handler()
      }
    },
    active,
    setActiveToolCalls,
    registeredTools,
    handlerEvents: [...handlers.keys()],
  }
}

describe('tool_search 激活扩展', () => {
  test('Given 已有 active 工具 When session_start Then tool_search 追加到末尾且已有工具顺序不变', async () => {
    const harness = createFakePi(['probe_direct', 'probe_other'])

    await harness.emit('session_start')

    expect(harness.active).toEqual(['probe_direct', 'probe_other', PI_TOOL_SEARCH_TOOL_NAME])
    expect(harness.setActiveToolCalls).toHaveLength(1)
  })

  test('Given 已经激活过 When 再次触发 before_agent_start Then 不重复追加也不重写 active', async () => {
    const harness = createFakePi(['probe_direct'])

    await harness.emit('session_start')
    await harness.emit('before_agent_start')

    expect(harness.active).toEqual(['probe_direct', PI_TOOL_SEARCH_TOOL_NAME])
    expect(harness.active.filter((name) => name === PI_TOOL_SEARCH_TOOL_NAME)).toHaveLength(1)
    // 第二次是幂等早退：没有第二次 setActiveTools()。
    expect(harness.setActiveToolCalls).toHaveLength(1)
  })

  test('Given 首次触发是 before_agent_start When 激活 Then 效果与 session_start 相同', async () => {
    const harness = createFakePi(['probe_direct'])

    await harness.emit('before_agent_start')

    expect(harness.active).toEqual(['probe_direct', PI_TOOL_SEARCH_TOOL_NAME])
  })

  test('Given tool_search 已在 active When 任意事件触发 Then 一次 setActiveTools 都不调用', async () => {
    const harness = createFakePi(['probe_direct', PI_TOOL_SEARCH_TOOL_NAME])

    await harness.emit('session_start')
    await harness.emit('before_agent_start')

    expect(harness.active).toEqual(['probe_direct', PI_TOOL_SEARCH_TOOL_NAME])
    expect(harness.setActiveToolCalls).toHaveLength(0)
  })

  test('Given 工厂加载 When 只构造不触发事件 Then 不激活也不注册工具', () => {
    const harness = createFakePi(['probe_direct'])

    expect(harness.setActiveToolCalls).toHaveLength(0)
    expect(harness.registeredTools).toHaveLength(0)
    expect(harness.active).toEqual(['probe_direct'])
  })

  test('Given 工厂加载 Then 同时订阅 session_start 与 before_agent_start', () => {
    const harness = createFakePi([])

    expect(harness.handlerEvents).toContain('session_start')
    expect(harness.handlerEvents).toContain('before_agent_start')
  })

  test('Given 空 active When 激活 Then 只剩 tool_search 一项', async () => {
    const harness = createFakePi([])

    await harness.emit('session_start')

    expect(harness.active).toEqual([PI_TOOL_SEARCH_TOOL_NAME])
  })
})

describe('阶段三适配器接线契约（源码级）', () => {
  const adapterSource = readFileSync(join(import.meta.dir, 'pi-agent-adapter.ts'), 'utf8')

  test('Given toolSearch 判定 Then 单点取自 orchestrator 传入的用户 MCP 白名单（任意模型）', () => {
    expect(adapterSource).toContain('const deferrableMcpNames = new Set(input.mcpToolNames ?? [])')
    // 现状：梦境模式下不启用 tool_search，其余与用户 MCP 白名单判定一致。
    expect(adapterSource).toContain('const useToolSearch = !isDreamMode && deferrableMcpNames.size > 0')
    expect(adapterSource).toContain('? deferMcpToolsForToolSearch(input.customTools, deferrableMcpNames)')
    expect(adapterSource).toContain(': stripMcpToolSearchFields(input.customTools)')
    expect(adapterSource).toContain('? [sdk.createToolSearchExtension(), createPiToolSearchActivationExtension()]')
  })

  test('Given orchestrator Then 只传用户 MCP 工具名作白名单，不传内置产品工具', () => {
    const orchestratorSource = readFileSync(join(import.meta.dir, '..', 'agent-orchestrator.ts'), 'utf8')
    expect(orchestratorSource).toContain('mcpToolNames: (piMcpTools as ToolDefinition[]).map((tool) => tool.name)')
  })

  test('Given 项目指令注入分支 Then 控制器接收同一模型 compat 的 mid-convo 判定', () => {
    expect(adapterSource).toContain('modelCompat?.supportsMidConvoSystemMessages === true')
    expect(adapterSource).toContain('supportsMidConvoSystemMessages,')
  })
})
