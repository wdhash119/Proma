/** find 内置工具：按 glob 递归查找文件。 */
import { Type } from 'typebox'
import type { KernelToolDefinition } from '../../types/tool.ts'
import { defineKernelTool } from '../../types/tool.ts'
import type { WorkspaceBackend } from '../backend.ts'

const findSchema = Type.Object({
  pattern: Type.String({ description: '文件 glob 模式，例如 *.ts 或 src/**/*.test.ts' }),
  path: Type.Optional(Type.String({ description: '搜索根目录（默认当前目录）' })),
  limit: Type.Optional(Type.Number({ description: '最多返回的文件数（默认 200）' })),
})

export function createFindTool(backend: WorkspaceBackend): KernelToolDefinition {
  return defineKernelTool({
    name: 'find',
    label: '查找文件',
    description: '在工作区中按 glob 递归查找文件，返回匹配路径（按后端路径输出，确定性排序）。',
    promptSnippet: 'find: 按 glob 递归查找文件',
    parameters: findSchema,
    readOnly: true,
    execute: async (input, context) => {
      const limit = input.limit !== undefined && input.limit > 0
        ? Math.floor(input.limit)
        : 200
      const result = await backend.find({
        pattern: input.pattern,
        ...(input.path !== undefined ? { path: input.path } : {}),
        limit,
        ...(context.signal ? { signal: context.signal } : {}),
      })
      if (result.paths.length === 0) {
        return {
          content: [{ type: 'text', text: '未找到匹配文件' }],
          details: { count: 0, truncated: result.truncated },
        }
      }
      let text = result.paths.join('\n')
      if (result.truncated) {
        text += `\n\n[结果已截断，仅显示前 ${result.paths.length} 个文件]`
      }
      return {
        content: [{ type: 'text', text }],
        details: { count: result.paths.length, truncated: result.truncated },
      }
    },
  })
}
