/**
 * read 内置工具：行号分页、offset/limit、大文件截断、图片读取与 MIME 识别。
 */
import { Type } from 'typebox'
import type { KernelToolDefinition, KernelToolResult } from '../../types/tool.ts'
import { defineKernelTool } from '../../types/tool.ts'
import type { WorkspaceBackend } from '../backend.ts'
import { truncateHeadText } from './shared.ts'

export const READ_DEFAULT_LIMIT = 2000
export const READ_MAX_BYTES = 50_000

const IMAGE_EXTENSIONS: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
}

/** 通过魔数（优先）或扩展名识别图片 MIME。 */
export function detectImageMimeType(buffer: Buffer, filePath: string): string | undefined {
  if (
    buffer.length >= 8
    && buffer[0] === 0x89
    && buffer[1] === 0x50
    && buffer[2] === 0x4e
    && buffer[3] === 0x47
  ) {
    return 'image/png'
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg'
  }
  if (buffer.length >= 6 && buffer.subarray(0, 4).toString('ascii') === 'GIF8') {
    return 'image/gif'
  }
  if (
    buffer.length >= 12
    && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
    && buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp'
  }
  if (buffer.length >= 2 && buffer[0] === 0x42 && buffer[1] === 0x4d) {
    return 'image/bmp'
  }
  const lower = filePath.toLowerCase()
  for (const [ext, mime] of Object.entries(IMAGE_EXTENSIONS)) {
    if (lower.endsWith(ext)) {
      return mime
    }
  }
  return undefined
}

const readSchema = Type.Object({
  path: Type.String({ description: '要读取的文件路径（相对或绝对）' }),
  offset: Type.Optional(Type.Number({ description: '起始行号（1-based，默认 1）' })),
  limit: Type.Optional(Type.Number({ description: '最多读取的行数（默认 2000）' })),
})

export function createReadTool(backend: WorkspaceBackend): KernelToolDefinition {
  return defineKernelTool({
    name: 'read',
    label: '读取文件',
    description:
      '读取文件内容并输出行号，支持 offset/limit 分页；图片文件返回 image 内容块与 MIME。大文件会自动截断并提示使用 offset/limit 继续读取。',
    promptSnippet: 'read: 读取文件（支持行号分页、图片识别与大文件截断）',
    parameters: readSchema,
    readOnly: true,
    execute: async (input, context): Promise<KernelToolResult> => {
      const resolved = backend.resolvePath(input.path)
      const stat = await backend.stat(resolved, { signal: context.signal })
      if (stat.isDirectory) {
        throw new Error(`路径是目录，无法读取：${resolved}`)
      }
      const buffer = await backend.readFile(resolved, { signal: context.signal })
      const imageMime = detectImageMimeType(buffer, resolved)
      if (imageMime) {
        return {
          content: [
            { type: 'image', data: buffer.toString('base64'), mimeType: imageMime },
            { type: 'text', text: `[图片] ${resolved}（${imageMime}，${buffer.length} 字节）` },
          ],
          details: { path: resolved, mimeType: imageMime, bytes: buffer.length },
        }
      }
      if (buffer.subarray(0, 8192).includes(0)) {
        throw new Error(`二进制文件无法按文本读取：${resolved}`)
      }

      const offset = input.offset ?? 1
      const limit = input.limit ?? READ_DEFAULT_LIMIT
      if (!Number.isInteger(offset) || offset < 1) {
        throw new Error(`offset 必须是从 1 开始的整数，收到：${String(input.offset)}`)
      }
      if (!Number.isInteger(limit) || limit < 1) {
        throw new Error(`limit 必须是正整数，收到：${String(input.limit)}`)
      }

      const rawText = buffer.toString('utf-8')
      const lines = rawText.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
      const totalLines = lines.length
      if (offset > totalLines) {
        return {
          content: [{ type: 'text', text: `[文件共 ${totalLines} 行，offset=${offset} 超出范围]` }],
          details: { path: resolved, startLine: offset, endLine: offset - 1, totalLines, truncated: false },
        }
      }
      const startIndex = offset - 1
      const endIndex = Math.min(totalLines, startIndex + limit)
      const outputLines: string[] = []
      let outputBytes = 0
      let byteTruncated = false
      for (let index = startIndex; index < endIndex; index++) {
        const line = `${index + 1}: ${lines[index] ?? ''}`
        const lineBytes = Buffer.byteLength(line, 'utf-8') + (outputLines.length > 0 ? 1 : 0)
        if (outputBytes + lineBytes > READ_MAX_BYTES) {
          if (outputLines.length === 0) {
            outputLines.push(truncateHeadText(line, READ_MAX_BYTES))
          }
          byteTruncated = true
          break
        }
        outputLines.push(line)
        outputBytes += lineBytes
      }
      const lastLine = outputLines.length > 0 ? startIndex + outputLines.length : startIndex
      const truncated = byteTruncated || endIndex < totalLines
      let text = outputLines.join('\n')
      if (outputLines.length === 0) {
        text = lines.slice(startIndex, endIndex).join('\n')
      }
      if (truncated) {
        text += `\n\n[内容已截断：显示第 ${offset}-${lastLine} 行，共 ${totalLines} 行；使用 offset/limit 继续读取]`
      }
      return {
        content: [{ type: 'text', text }],
        details: {
          path: resolved,
          startLine: offset,
          endLine: lastLine,
          totalLines,
          truncated,
          bytes: buffer.length,
        },
      }
    },
  })
}
