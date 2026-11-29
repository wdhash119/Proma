/**
 * MCP 工具按需声明（阶段三 #9 Layer 1）的纯函数单元测试。
 *
 * 只覆盖 `buildPiMcpToolSearchFields` / `describePiMcpNamespace` 这两个显式导出：
 * 定义构造器 `createPiMcpToolDefinition` 是内部实现，运行时行为由
 * `pi-tool-search-probe.test.ts` 用真实 Pi SDK 验证。
 *
 * 这里钉住的核心契约是**两态**：
 * - 关闭态（`deferForToolSearch` 缺省/false）必须返回空对象，展开后连 `exposure` 键都不存在，
 *   保证所有非 toolSearch 模型的 MCP 工具声明与启用本功能之前逐字节一致；
 * - 开启态必须带 `exposure: 'deferred'` 与 `mcp__<server>` 命名空间。
 */

import { describe, expect, test } from 'bun:test'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { buildPiMcpToolSearchFields, deferMcpToolsForToolSearch, describePiMcpNamespace, stripMcpToolSearchFields } from './pi-mcp-tools'

describe('MCP 工具按需声明开关：关闭态', () => {
  test('Given 未传 deferForToolSearch When 构建设明字段 Then 返回空对象且没有 exposure 键', () => {
    const fields = buildPiMcpToolSearchFields('github', undefined)

    expect(fields).toEqual({})
    expect(Object.getOwnPropertyNames(fields)).toHaveLength(0)
    expect('exposure' in fields).toBe(false)
    expect('namespace' in fields).toBe(false)
  })

  test('Given deferForToolSearch 显式 false When 构建设明字段 Then 与未传时完全一致', () => {
    const explicitFalse = buildPiMcpToolSearchFields('github', undefined, false)
    const omitted = buildPiMcpToolSearchFields('github', undefined)

    expect(explicitFalse).toEqual(omitted)
    expect(Object.getOwnPropertyNames(explicitFalse)).toHaveLength(0)
  })

  test('Given 关闭态但已算出 namespace 描述 When 构建设明字段 Then 描述不会被带进定义', () => {
    const namespaceDescription = describePiMcpNamespace('github', [{ name: 'list_issues', description: 'List issues' }])

    expect(buildPiMcpToolSearchFields('github', namespaceDescription, false)).toEqual({})
  })
})

describe('MCP 工具按需声明开关：开启态', () => {
  test('Given deferForToolSearch 为 true When 构建设明字段 Then 标记 deferred 并挂 mcp__ 命名空间', () => {
    const fields = buildPiMcpToolSearchFields('github', 'MCP server github: list_issues: List issues', true)

    expect(fields).toEqual({
      exposure: 'deferred',
      namespace: { name: 'mcp__github', description: 'MCP server github: list_issues: List issues' },
    })
  })

  test('Given 开启态但没有 namespace 描述 When 构建设明字段 Then 只保留 namespace.name', () => {
    const fields = buildPiMcpToolSearchFields('github', undefined, true)

    expect(fields.exposure).toBe('deferred')
    expect(fields.namespace).toEqual({ name: 'mcp__github' })
  })

  test('Given 服务器名带非法字符 When 构建设明字段 Then namespace 名与工具名前缀使用同一套规范化', () => {
    const fields = buildPiMcpToolSearchFields('My Server!', undefined, true)

    expect(fields.namespace?.name).toBe('mcp__My_Server')
    // 工具名由 mcpToolName() 生成：`mcp__<规范化服务器名>__<规范化工具名>`。
    expect('mcp__My_Server__list_issues'.startsWith(`${fields.namespace?.name ?? ''}__`)).toBe(true)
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
