/** grep 内置工具：优先 rg，不可用时安全回退到后端 JS 扫描。 */
import { Type } from 'typebox'
import type { KernelToolDefinition } from '../../types/tool.ts'
import { defineKernelTool } from '../../types/tool.ts'
import type { WorkspaceBackend } from '../backend.ts'

const grepSchema = Type.Object({
  pattern: Type.String({ description: '搜索模式（正则或字面量字符串）' }),
  path: Type.Optional(Type.String({ description: '要搜索的文件或目录（默认当前目录）' })),
  glob: Type.Optional(
    Type.String({ description: '按 glob 过滤文件，例如 *.ts 或 src/**/*.ts' }),
  ),
  ignoreCase: Type.Optional(Type.Boolean({ description: '是否忽略大小写（默认 false）' })),
  literal: Type.Optional(Type.Boolean({ description: '是否按字面量而非正则匹配（默认 false）' })),
  limit: Type.Optional(Type.Number({ description: '最多返回的匹配数（默认 100）' })),
})

export function createGrepTool(backend: WorkspaceBackend): KernelToolDefinition {
  return defineKernelTool({
    name: 'grep',
    label: '内容搜索',
    description:
      '在文件或目录中搜索文本内容，优先使用 ripgrep（rg），不可用时安全回退到内置扫描；返回 path:line:text 与截断状态。',
    promptSnippet: 'grep: 搜索文件内容（优先 rg，自动回退）',
    parameters: grepSchema,
    readOnly: true,
    execute: async (input, context) => {
      const limit = input.limit !== undefined && input.limit > 0
        ? Math.floor(input.limit)
        : 100
      const result = await backend.grep({
        pattern: input.pattern,
        ...(input.path !== undefined ? { path: input.path } : {}),
        ...(input.glob !== undefined ? { glob: input.glob } : {}),
        ...(input.ignoreCase !== undefined ? { ignoreCase: input.ignoreCase } : {}),
        ...(input.literal !== undefined ? { literal: input.literal } : {}),
        limit,
        ...(context.signal ? { signal: context.signal } : {}),
      })
      if (result.matches.length === 0) {
        return {
          content: [{ type: 'text', text: '未找到匹配内容' }],
          details: { count: 0, truncated: result.truncated, engine: result.engine },
        }
      }
      let text = result.matches
        .map((match) => `${match.path}:${match.line}:${match.text}`)
        .join('\n')
      if (result.truncated) {
        text += `\n\n[结果已截断，仅显示前 ${result.matches.length} 条]`
      }
      return {
        content: [{ type: 'text', text }],
        details: {
          count: result.matches.length,
          truncated: result.truncated,
          engine: result.engine,
        },
      }
    },
  })
}
