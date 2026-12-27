/** edit 内置工具：单文件精确/模糊/缩进容错文本替换，保留 BOM 与 CRLF/LF。 */
import { Type } from 'typebox'
import type { KernelToolDefinition } from '../../types/tool.ts'
import { defineKernelTool } from '../../types/tool.ts'
import type { WorkspaceBackend } from '../backend.ts'
import { applyEditsToContent } from './edit-engine.ts'

const editBlockSchema = Type.Object({
  oldText: Type.String({
    description: '要在原文件中唯一匹配的待替换文本（含空白与换行，不能与其他 edits 重叠）',
  }),
  newText: Type.String({ description: '替换后的文本' }),
})

const editSchema = Type.Object({
  path: Type.String({ description: '要编辑的文件路径（相对或绝对）' }),
  edits: Type.Array(editBlockSchema, {
    description: '一个或多个文本替换；所有 edits 都针对同一份原始内容匹配，不能重叠或重复命中',
  }),
})

export function createEditTool(backend: WorkspaceBackend): KernelToolDefinition {
  return defineKernelTool({
    name: 'edit',
    label: '编辑文件',
    description:
      '对单个文件执行精确文本替换，支持单块/多块 edits。oldText 必须在原文件中唯一且互不重叠；支持 CRLF/LF 与 BOM 保留、模糊匹配（空白/引号/破折号）与缩进容错；返回统一 diff details。',
    promptSnippet: 'edit: 对单文件执行精确/多块文本替换并返回 unified diff',
    parameters: editSchema,
    execute: async (input, context) => {
      const resolved = backend.resolvePath(input.path)
      const buffer = await backend.readFile(resolved, { signal: context.signal })
      const raw = buffer.toString('utf-8')
      const outcome = applyEditsToContent(raw, input.edits, resolved)
      await backend.writeFile(resolved, outcome.content, { signal: context.signal })
      return {
        content: [
          {
            type: 'text',
            text: `成功替换 ${input.edits.length} 个文本块：${resolved}`,
          },
        ],
        details: {
          path: resolved,
          diff: outcome.diff,
          // patch 为 unified diff 的兼容别名（对齐上游 edit details 语义）
          patch: outcome.diff,
          ...(outcome.firstChangedLine !== undefined
            ? { firstChangedLine: outcome.firstChangedLine }
            : {}),
        },
      }
    },
  })
}
