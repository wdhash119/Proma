import { describe, expect, test } from 'bun:test'
import {
  extractPiToolPartialOutput,
  PI_TOOL_PARTIAL_OUTPUT_MAX_CHARS,
} from './pi-tool-progress'

describe('Pi 工具增量输出提取', () => {
  test('Given partialResult 为字符串 When 提取 Then 原样返回', () => {
    expect(extractPiToolPartialOutput('line 1\nline 2')).toBe('line 1\nline 2')
  })

  test('Given partialResult 为 content 文本数组 When 提取 Then 拼接文本片段', () => {
    const result = extractPiToolPartialOutput({
      content: [
        { type: 'text', text: '第一段' },
        { type: 'text', text: '\n第二段' },
      ],
      details: { truncated: false },
    })
    expect(result).toBe('第一段\n第二段')
  })

  test('Given content 中混有非文本片段 When 提取 Then 只保留文本片段', () => {
    const result = extractPiToolPartialOutput({
      content: [
        { type: 'image', data: 'base64...' },
        { type: 'text', text: '可见文本' },
        { type: 'text', text: 123 },
      ],
    })
    expect(result).toBe('可见文本')
  })

  test('Given 无法识别形状 When 提取 Then 返回空串', () => {
    const unknownShapes: unknown[] = [undefined, null, 42, true, [], { content: 'not-array' }, { text: 'no-content' }]
    for (const partialResult of unknownShapes) {
      expect(extractPiToolPartialOutput(partialResult)).toBe('')
    }
  })

  test('Given 超长增量输出 When 提取 Then 截断并保留尾部最近内容', () => {
    const full = 'a'.repeat(PI_TOOL_PARTIAL_OUTPUT_MAX_CHARS) + 'TAIL-END'
    const result = extractPiToolPartialOutput({ content: [{ type: 'text', text: full }] })
    expect(result.length).toBe(PI_TOOL_PARTIAL_OUTPUT_MAX_CHARS)
    expect(result.endsWith('TAIL-END')).toBe(true)
    expect(result.startsWith('a')).toBe(true)
  })
})
