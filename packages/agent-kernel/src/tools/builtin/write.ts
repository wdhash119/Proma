/** write 内置工具：自动创建父目录并写入完整文件内容。 */
import { Type } from 'typebox'
import type { KernelToolDefinition } from '../../types/tool.ts'
import { defineKernelTool } from '../../types/tool.ts'
import type { WorkspaceBackend } from '../backend.ts'
import { parentPath } from './shared.ts'

const writeSchema = Type.Object({
  path: Type.String({ description: '要写入的文件路径（相对或绝对）' }),
  content: Type.String({ description: '要写入的完整文件内容' }),
})

export function createWriteTool(backend: WorkspaceBackend): KernelToolDefinition {
  return defineKernelTool({
    name: 'write',
    label: '写入文件',
    description: '创建或覆盖文件并自动创建缺失的父目录。仅在新建文件或完整重写时使用。',
    promptSnippet: 'write: 创建或覆盖文件（自动建目录）',
    parameters: writeSchema,
    execute: async (input, context) => {
      const resolved = backend.resolvePath(input.path)
      await backend.mkdir(parentPath(resolved), { recursive: true, signal: context.signal })
      await backend.writeFile(resolved, input.content, { signal: context.signal })
      const bytes = Buffer.byteLength(input.content, 'utf-8')
      return {
        content: [{ type: 'text', text: `已写入 ${bytes} 字节到 ${resolved}` }],
        details: { path: resolved, bytes },
      }
    },
  })
}
