import { describe, expect, test } from 'bun:test'
import { Type } from 'typebox'
import type { KernelToolDefinition } from '../types/tool.ts'
import { defineKernelTool } from '../types/tool.ts'
import { ToolRegistry } from './tool-registry.ts'

function makeTool(name: string, options: { deferred?: boolean; description?: string; label?: string; namespace?: string } = {}): KernelToolDefinition {
  return defineKernelTool({
    name,
    label: options.label ?? name,
    description: options.description ?? `${name} 工具`,
    ...(options.namespace ? { namespace: options.namespace } : {}),
    parameters: Type.Object({ value: Type.Optional(Type.String()) }),
    ...(options.deferred ? { deferred: true } : {}),
    execute: async () => ({ content: [{ type: 'text', text: name }] }),
  })
}

describe('ToolRegistry 与原生 ToolSearch', () => {
  test('Given deferred 工具 When 查询初始声明列表 Then 不包含 deferred 且自动提供 tool_search', () => {
    const registry = new ToolRegistry({
      tools: [
        makeTool('read'),
        makeTool('remote_search', { deferred: true }),
        makeTool('write'),
        makeTool('mcp_docs', { deferred: true, description: '检索文档' }),
      ],
    })
    const active = registry.getActive().map((tool) => tool.name)
    expect(active).toEqual(['read', 'write', 'tool_search'])
    expect(registry.get('tool_search')?.readOnly).toBe(true)
    expect(registry.getActiveSpecs().map((spec) => spec.name)).toEqual(['read', 'write', 'tool_search'])
  })

  test('Given 无 deferred 工具 When 查询声明列表 Then 不注册 tool_search', () => {
    const registry = new ToolRegistry({ tools: [makeTool('read'), makeTool('write')] })
    expect(registry.getActive().map((tool) => tool.name)).toEqual(['read', 'write'])
    expect(registry.get('tool_search')).toBeUndefined()
  })

  test('Given 执行原生 tool_search When 命中多个 deferred 工具 Then 按注册顺序激活并追加到声明列表末尾', async () => {
    const registry = new ToolRegistry({
      tools: [
        makeTool('alpha_deferred', { deferred: true, description: '查找天气' }),
        makeTool('read'),
        makeTool('beta_deferred', { deferred: true, description: '查找天气和新闻' }),
      ],
    })
    const searchTool = registry.getActive().find((tool) => tool.name === 'tool_search')
    expect(searchTool).toBeDefined()
    const result = await searchTool?.execute({ query: '查找 天气' }, { toolCallId: 'call-1' })
    expect(result?.details).toEqual({
      activated: ['alpha_deferred', 'beta_deferred'],
      matches: ['alpha_deferred', 'beta_deferred'],
    })
    const active = registry.getActive().map((tool) => tool.name)
    // 初始前缀（read + tool_search）保持稳定，新激活工具追加在后
    expect(active).toEqual(['read', 'tool_search', 'alpha_deferred', 'beta_deferred'])

    // 再次检索仍匹配，但没有新激活，列表顺序不变
    const second = registry.search('天气')
    expect(second.activated).toEqual([])
    expect(registry.getActive().map((tool) => tool.name)).toEqual(active)
  })

  test('Given 多关键词查询 When 得分不同 Then 匹配按得分降序、新激活按注册顺序', () => {
    const registry = new ToolRegistry({
      tools: [
        makeTool('local_read', { deferred: true, description: '读取本地文件' }),
        makeTool('docs_exact', { deferred: true, description: 'docs 文档检索，读取 docs' }),
      ],
    })
    const result = registry.search('docs')
    // docs_exact 名称包含 docs 得分更高；只激活 docs_exact
    expect(result.matches.map((match) => match.name)).toEqual(['docs_exact'])
    expect(result.activated).toEqual(['docs_exact'])
    expect(registry.getActive().map((tool) => tool.name)).toEqual([
      'tool_search',
      'docs_exact',
    ])
  })

  test('Given 显式注册同名 tool_search When 查询声明列表 Then 尊重调用方实现', () => {
    const custom = makeTool('tool_search')
    const registry = new ToolRegistry({
      tools: [makeTool('hidden', { deferred: true }), custom],
    })
    expect(registry.getActive().map((tool) => tool.name)).toEqual(['tool_search'])
    expect(registry.get('tool_search')).toBe(custom)
  })

  test('Given 重复注册或注销 When 操作 Then 重复报错、注销后不再声明', () => {
    const registry = new ToolRegistry()
    registry.register(makeTool('a'))
    expect(() => registry.register(makeTool('a'))).toThrow('工具已存在：a')
    expect(registry.unregister('a')).toBe(true)
    expect(registry.unregister('a')).toBe(false)
    expect(registry.getActive()).toEqual([])
  })
})
