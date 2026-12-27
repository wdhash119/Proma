/**
 * ToolRegistry：工具注册表、确定性 Prompt Cache 激活顺序与原生 ToolSearch。
 *
 * - deferred: true 的工具不进入初始声明列表；
 * - 存在 deferred 工具时自动提供原生 `tool_search` 工具；
 * - 激活顺序：初始声明列表（非 deferred 工具 + tool_search）保持稳定前缀，
 *   新激活的延迟工具按注册顺序追加在末尾；单次检索内命中项按注册顺序激活。
 */
import { Type } from 'typebox'
import type {
  KernelToolDefinition,
  KernelToolResult,
  KernelToolSpec,
} from '../types/tool.ts'
import { defineKernelTool } from '../types/tool.ts'

export interface ToolSearchMatch {
  name: string
  label: string
  description: string
  score: number
}

export interface ToolSearchResult {
  /** 本次新激活的工具名（按注册顺序，保 Prompt Cache）。 */
  activated: string[]
  /** 检索到的工具（按得分降序，其次注册顺序）。 */
  matches: ToolSearchMatch[]
}

export interface ToolRegistryOptions {
  /** 是否自动注册原生 tool_search；默认 true。 */
  autoToolSearch?: boolean
  tools?: readonly KernelToolDefinition[]
}

interface RegisteredTool {
  tool: KernelToolDefinition
  index: number
}

export class ToolRegistry {
  private readonly entries = new Map<string, RegisteredTool>()
  private readonly activeDeferred: string[] = []
  private nextIndex = 0
  private readonly autoToolSearch: boolean
  private autoToolSearchTool: KernelToolDefinition | undefined

  constructor(options: ToolRegistryOptions = {}) {
    this.autoToolSearch = options.autoToolSearch ?? true
    for (const tool of options.tools ?? []) {
      this.register(tool)
    }
  }

  register(tool: KernelToolDefinition): void {
    if (this.entries.has(tool.name)) {
      throw new Error(`工具已存在：${tool.name}`)
    }
    this.entries.set(tool.name, { tool, index: this.nextIndex })
    this.nextIndex += 1
    if (!tool.deferred) {
      // 非延迟工具始终可见，无需记录激活状态
    }
  }

  unregister(name: string): boolean {
    const existed = this.entries.delete(name)
    if (existed) {
      const index = this.activeDeferred.indexOf(name)
      if (index >= 0) {
        this.activeDeferred.splice(index, 1)
      }
    }
    return existed
  }

  get(name: string): KernelToolDefinition | undefined {
    const explicit = this.entries.get(name)?.tool
    if (explicit) {
      return explicit
    }
    if (name === 'tool_search') {
      return this.getToolSearchTool()
    }
    return undefined
  }

  /** 全部显式注册的工具（注册顺序）。 */
  list(): readonly KernelToolDefinition[] {
    return [...this.entries.values()]
      .sort((a, b) => a.index - b.index)
      .map((entry) => entry.tool)
  }

  hasDeferredTools(): boolean {
    return [...this.entries.values()].some((entry) => entry.tool.deferred === true)
  }

  private getToolSearchTool(): KernelToolDefinition | undefined {
    if (!this.autoToolSearch || !this.hasDeferredTools()) {
      return undefined
    }
    if (this.entries.has('tool_search')) {
      // 调用方显式注册了同名工具，尊重调用方实现
      return undefined
    }
    if (!this.autoToolSearchTool) {
      this.autoToolSearchTool = defineKernelTool({
        name: 'tool_search',
        label: '检索工具',
        description:
          '按关键词检索延迟声明的工具并按需激活；激活后的工具会追加到后续请求的工具声明列表。',
        promptSnippet: 'tool_search: 按关键词检索并按需加载延迟声明的工具',
        parameters: Type.Object({
          query: Type.String({ description: '工具名称、标签或用途关键词' }),
          limit: Type.Optional(Type.Number({ description: '最多激活的工具数量（默认 5）' })),
        }),
        readOnly: true,
        execute: (params): KernelToolResult => {
          const limit = params.limit !== undefined && params.limit > 0
            ? Math.floor(params.limit)
            : 5
          const result = this.search(params.query, limit)
          const text = result.matches.length > 0
            ? `已检索到工具：${result.matches.map((item) => item.name).join(', ')}${result.activated.length > 0 ? `；本次激活：${result.activated.join(', ')}` : '；均已激活'}`
            : '未找到匹配的延迟工具'
          return {
            content: [{ type: 'text', text }],
            details: {
              activated: result.activated,
              matches: result.matches.map((item) => item.name),
            },
          }
        },
      })
    }
    return this.autoToolSearchTool
  }

  /**
   * 当前应声明给模型的工具列表：
   * 非 deferred 工具（注册顺序）→ 自动 tool_search（若存在 deferred）→ 已激活 deferred（激活顺序）。
   */
  getActive(): readonly KernelToolDefinition[] {
    const nonDeferred = [...this.entries.values()]
      .filter((entry) => entry.tool.deferred !== true)
      .sort((a, b) => a.index - b.index)
      .map((entry) => entry.tool)
    const toolSearch = this.getToolSearchTool()
    const activated = this.activeDeferred
      .map((name) => this.entries.get(name)?.tool)
      .filter((tool): tool is KernelToolDefinition => tool !== undefined)
    return [...nonDeferred, ...(toolSearch ? [toolSearch] : []), ...activated]
  }

  getActiveSpecs(): KernelToolSpec[] {
    return this.getActive().map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }))
  }

  /** 激活一个 deferred 工具；返回是否新激活。 */
  activate(name: string): boolean {
    const entry = this.entries.get(name)
    if (!entry) {
      return false
    }
    if (entry.tool.deferred !== true) {
      return false
    }
    if (this.activeDeferred.includes(name)) {
      return false
    }
    this.activeDeferred.push(name)
    return true
  }

  /** 清空全部延迟工具激活状态。 */
  resetActivations(): void {
    this.activeDeferred.length = 0
  }

  /** 检索 deferred 工具并激活命中项（确定性得分 + 注册顺序）。 */
  search(query: string, limit = 5): ToolSearchResult {
    const trimmed = query.trim().toLowerCase()
    const tokens = trimmed.split(/\s+/).filter((token) => token.length > 0)
    if (tokens.length === 0) {
      return { activated: [], matches: [] }
    }
    const scored: Array<{ entry: RegisteredTool; score: number }> = []
    for (const entry of this.entries.values()) {
      if (entry.tool.deferred !== true) {
        continue
      }
      const name = entry.tool.name.toLowerCase()
      const label = entry.tool.label.toLowerCase()
      const namespace = (entry.tool.namespace ?? '').toLowerCase()
      const description = entry.tool.description.toLowerCase()
      const snippet = (entry.tool.promptSnippet ?? '').toLowerCase()
      let score = 0
      for (const token of tokens) {
        if (name === token) {
          score += 100
        } else if (name.includes(token)) {
          score += 40
        }
        if (label.includes(token)) {
          score += 20
        }
        if (namespace.includes(token)) {
          score += 15
        }
        if (description.includes(token)) {
          score += 5
        }
        if (snippet.includes(token)) {
          score += 5
        }
      }
      if (score > 0) {
        scored.push({ entry, score })
      }
    }
    scored.sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score
      }
      return a.entry.index - b.entry.index
    })
    const selected = scored.slice(0, Math.max(0, limit))
    const matches: ToolSearchMatch[] = selected.map(({ entry, score }) => ({
      name: entry.tool.name,
      label: entry.tool.label,
      description: entry.tool.description,
      score,
    }))
    // 同一批激活按注册顺序执行，保证 Prompt Cache 前缀稳定
    const newlyActivated = selected
      .filter(({ entry }) => !this.activeDeferred.includes(entry.tool.name))
      .sort((a, b) => a.entry.index - b.entry.index)
    for (const { entry } of newlyActivated) {
      this.activeDeferred.push(entry.tool.name)
    }
    return {
      activated: newlyActivated.map(({ entry }) => entry.tool.name),
      matches,
    }
  }
}
