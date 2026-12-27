/** ls 内置工具：列出目录条目。 */
import { Type } from 'typebox'
import type { KernelToolDefinition } from '../../types/tool.ts'
import { defineKernelTool } from '../../types/tool.ts'
import type { WorkspaceBackend } from '../backend.ts'

const lsSchema = Type.Object({
  path: Type.Optional(Type.String({ description: '要列出的目录（默认当前工作目录）' })),
  limit: Type.Optional(Type.Number({ description: '最多返回的条目数（默认 200）' })),
})

export function createLsTool(backend: WorkspaceBackend): KernelToolDefinition {
  return defineKernelTool({
    name: 'ls',
    label: '列出目录',
    description: '列出目录内容（目录加 / 后缀），按名称确定性排序并支持条目上限截断。',
    promptSnippet: 'ls: 列出目录内容',
    parameters: lsSchema,
    readOnly: true,
    execute: async (input, context) => {
      const resolved = backend.resolvePath(input.path ?? '.')
      const stat = await backend.stat(resolved, { signal: context.signal })
      if (!stat.isDirectory) {
        throw new Error(`不是目录，无法列出：${resolved}`)
      }
      const entries = await backend.readdir(resolved, { signal: context.signal })
      const limit = input.limit !== undefined && input.limit > 0
        ? Math.floor(input.limit)
        : 200
      const shown = entries.slice(0, limit)
      const truncated = entries.length > limit
      if (shown.length === 0) {
        return {
          content: [{ type: 'text', text: '(空目录)' }],
          details: { path: resolved, count: 0, truncated: false },
        }
      }
      let text = shown
        .map((entry) => (entry.isDirectory ? `${entry.name}/` : entry.name))
        .join('\n')
      if (truncated) {
        text += `\n\n[条目已截断，仅显示前 ${shown.length} 个（共 ${entries.length} 个）]`
      }
      return {
        content: [{ type: 'text', text }],
        details: { path: resolved, count: shown.length, truncated },
      }
    },
  })
}
