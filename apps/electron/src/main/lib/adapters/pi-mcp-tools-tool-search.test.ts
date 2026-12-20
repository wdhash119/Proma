/**
 * MCP 工具按需声明（阶段三 #9 Layer 1）的纯函数单元测试。
 *
 * 覆盖 `deferMcpToolsForToolSearch` / `describePiMcpNamespace` 这两个显式导出：
 * 定义构造器 `createPiMcpToolDefinition` 是内部实现，运行时行为由
 * `pi-tool-search-probe.test.ts` 用真实 Pi SDK 验证。
 *
 * 这里钉住的核心契约是**两态**：
 * - 关闭态（工具不在白名单）必须原样返回，不带 `exposure` / `namespace` 键，
 *   保证所有非 toolSearch 模型的 MCP 工具声明与启用本功能之前逐字节一致；
 * - 开启态必须带 `exposure: 'deferred'` 与 `mcp__<server>` 命名空间。
 */

import { describe, expect, test } from 'bun:test'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { deferMcpToolsForToolSearch, describePiMcpNamespace, stripMcpToolSearchFields } from './pi-mcp-tools'

/** 构造最小 MCP 工具定义（生产由 adapter 的 createPiMcpToolDefinition 生成）。 */
function toolOf(name: string, description = 'test'): ToolDefinition {
  return {
    name,
    label: name,
    description,
    parameters: Type.Object({}),
    async execute() { return { content: [{ type: 'text', text: 'ok' }], details: undefined } },
  } as ToolDefinition
}

describe('MCP 工具按需声明开关：关闭态', () => {
  test('Given 空白名单 When 按白名单 defer Then 工具不带 exposure / namespace 键', () => {
    const tools = [toolOf('mcp__github__list_issues')]
    const result = deferMcpToolsForToolSearch(tools, new Set())

    expect(result[0]).toBe(tools[0])
    expect(Object.getOwnPropertyNames(result[0]!)).not.toContain('exposure')
    expect(Object.getOwnPropertyNames(result[0]!)).not.toContain('namespace')
  })

  test('Given 非 mcp__ 工具 When 列入白名单 Then 仍不裁剪（无 exposure 字段）', () => {
    const tools = [toolOf('Read')]
    const result = deferMcpToolsForToolSearch(tools, new Set(['Read']))

    expect(result[0]).toBe(tools[0])
    expect('exposure' in (result[0] ?? {})).toBe(false)
  })

  test('Given 关闭态但已算出 namespace 描述 When 按白名单 defer Then 描述不会被带进定义', () => {
    const namespaceDescription = describePiMcpNamespace('github', [{ name: 'list_issues', description: 'List issues' }])
    const tool = toolOf('mcp__github__list_issues')
    const result = deferMcpToolsForToolSearch([tool], new Set(['mcp__other__tool']))

    expect(namespaceDescription).toContain('list_issues')
    expect(result[0]).toBe(tool)
    expect('namespace' in (result[0] ?? {})).toBe(false)
  })
})

describe('MCP 工具按需声明开关：开启态', () => {
  test('Given 工具在白名单 When 按白名单 defer Then 标记 deferred 并挂 mcp__ 命名空间', () => {
    const tools = [toolOf('mcp__github__list_issues', 'List issues in a repository.')]
    const result = deferMcpToolsForToolSearch(tools, new Set(['mcp__github__list_issues']))

    expect(result[0]?.exposure).toBe('deferred')
    expect(result[0]?.namespace).toEqual({
      name: 'mcp__github',
      description: 'MCP server github: list_issues: List issues in a repository.',
    })
  })

  test('Given 同一服务器多个工具 When 按白名单 defer Then namespace 名与工具名前缀一致且描述列出全部工具', () => {
    const tools = [
      toolOf('mcp__github__list_issues', 'List issues'),
      toolOf('mcp__github__create_issue', 'Create an issue'),
    ]
    const result = deferMcpToolsForToolSearch(tools, new Set(tools.map((tool) => tool.name)))

    for (const tool of result) {
      expect(tool.exposure).toBe('deferred')
      expect(tool.namespace?.name).toBe('mcp__github')
      expect(tool.namespace?.description).toContain('list_issues')
      expect(tool.namespace?.description).toContain('create_issue')
      expect(tool.name.startsWith(`${tool.namespace?.name ?? ''}__`)).toBe(true)
    }
  })
})

describe('MCP 命名空间描述：为 BM25 检索提供服务器与工具用途', () => {
  test('Given 一个服务器与若干工具 When 生成描述 Then 含服务器名、工具名与单行用途', () => {
    const description = describePiMcpNamespace('github', [
      { name: 'list_issues', description: 'List issues in a repository.\n\nSupports filters.' },
      { name: 'create_issue' },
    ])

    expect(description).toContain('MCP server github')
    expect(description).toContain('list_issues: List issues in a repository. Supports filters.')
    // 无描述的工具只留名字，不编造用途。
    expect(description).toContain('create_issue')
    expect(description).not.toContain('\n')
  })

  test('Given 单个工具描述过长 When 生成描述 Then 截断并保留省略号', () => {
    const longDescription = 'A'.repeat(200)
    const description = describePiMcpNamespace('github', [{ name: 'list_issues', description: longDescription }])

    expect(description).toContain('…')
    expect(description.length).toBeLessThan(longDescription.length)
  })

  test('Given 工具数超过展示上限 When 生成描述 Then 只列前 8 个并标注剩余数量', () => {
    const tools = Array.from({ length: 11 }, (_value, index) => ({
      name: `tool_${index}`,
      description: `Behavior of tool ${index}`,
    }))
    const description = describePiMcpNamespace('big', tools)

    expect(description).toContain('tool_7')
    expect(description).not.toContain('tool_8')
    expect(description).toContain('+3 more tools')
  })

  test('Given 空工具列表 When 生成描述 Then 明确写 no tools listed 而不是空字符串', () => {
    expect(describePiMcpNamespace('empty', [])).toContain('no tools listed')
  })

  test('Given 服务器无工具描述 When 生成描述 Then 只有工具名而没有冒号占位', () => {
    const description = describePiMcpNamespace('plain', [{ name: 'ping' }])

    expect(description).toContain('ping')
    expect(description).not.toContain('ping:')
  })
})

describe('非 toolSearch 模型的防御性兜底', () => {
  const makeTool = (name: string, extra?: Record<string, unknown>): ToolDefinition => ({
    name,
    label: name,
    description: 'test',
    parameters: Type.Object({}),
    async execute() { return { content: [{ type: 'text', text: 'ok' }], details: undefined } },
    ...extra,
  } as ToolDefinition)

  test('Given 误配 deferred 的 MCP 工具 When 剥离 Then 回到 direct 且无 namespace', () => {
    const tools = [
      makeTool('mcp__github__list_issues', { exposure: 'deferred', namespace: { name: 'mcp__github' } }),
      makeTool('Read'),
    ]
    const stripped = stripMcpToolSearchFields(tools)
    expect(stripped[0]?.exposure).toBeUndefined()
    expect(stripped[0]?.namespace).toBeUndefined()
    expect(stripped[0]?.name).toBe('mcp__github__list_issues')
    expect(stripped[1]).toBe(tools[1])
  })

  test('Given 本来就没有曝光字段的 MCP 工具 When 剥离 Then 原样返回同一对象', () => {
    const tools = [makeTool('mcp__github__get_me')]
    expect(stripMcpToolSearchFields(tools)[0]).toBe(tools[0])
  })

  test('Given 非 MCP 工具带 exposure When 剥离 Then 不触碰', () => {
    const tools = [makeTool('spine_recall', { exposure: 'deferred' })]
    expect(stripMcpToolSearchFields(tools)[0]).toBe(tools[0])
  })
})

describe('deferred 白名单：内置产品工具永不裁剪（生产组装）', () => {
  const makeTool = (name: string): ToolDefinition => ({
    name,
    label: name,
    description: 'test',
    parameters: Type.Object({}),
    async execute() { return { content: [{ type: 'text', text: 'ok' }], details: undefined } },
  } as ToolDefinition)

  // 按生产方式组装：内置 planning/automation（mcp__ 前缀的产品工具）+ 用户 github MCP。
  const builtinTools = [
    makeTool('mcp__planning__create_todo'),
    makeTool('mcp__planning__get_todo'),
    makeTool('mcp__automation__create_automation'),
  ]
  const userMcpTools = [
    makeTool('mcp__github__list_issues'),
    makeTool('mcp__github__get_me'),
  ]
  const customTools = [...builtinTools, ...userMcpTools]
  const allowed = new Set(userMcpTools.map((tool) => tool.name))

  test('Given 内置+用户 MCP 混合 When 按白名单 defer Then 内置工具保持 direct', () => {
    const result = deferMcpToolsForToolSearch(customTools, allowed)
    for (const tool of result.slice(0, builtinTools.length)) {
      expect(tool.exposure).toBeUndefined()
      expect(tool.namespace).toBeUndefined()
    }
  })

  test('Given 内置+用户 MCP 混合 When 按白名单 defer Then 只有用户 MCP 变 deferred', () => {
    const result = deferMcpToolsForToolSearch(customTools, allowed)
    for (const tool of result.slice(builtinTools.length)) {
      expect(tool.exposure).toBe('deferred')
      expect(tool.namespace?.name).toBe('mcp__github')
    }
  })

  test('Given 空白名单（无用户 MCP）When defer Then 全部原样返回', () => {
    const result = deferMcpToolsForToolSearch(customTools, new Set())
    expect(result.every((tool) => tool.exposure === undefined)).toBe(true)
  })

  test('Given 白名单含非 mcp__ 名 When defer Then 仍不裁剪（双重保护）', () => {
    const tools = [makeTool('AskUserQuestion')]
    const result = deferMcpToolsForToolSearch(tools, new Set(['AskUserQuestion']))
    expect(result[0]?.exposure).toBeUndefined()
  })
})
