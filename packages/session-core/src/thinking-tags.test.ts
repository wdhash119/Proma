import { describe, expect, test } from 'bun:test'
import { normalizeThinkTagsInContentBlocks, parseThinkTagsFromText, splitThinkTagsInTextBlock } from './thinking-tags'
import type { SDKTextBlock } from '@proma/shared'

describe('think 标签解析', () => {
  test('Given 未闭合 <think> When 流式解析 Then 剩余内容按思考块处理', () => {
    expect(parseThinkTagsFromText('开头<think>正在思考')).toEqual([
      { type: 'text', text: '开头' },
      { type: 'thinking', thinking: '正在思考' },
    ])
  })

  test('Given 闭合 <think> When 解析 Then 拆出思考块与后续正文', () => {
    expect(parseThinkTagsFromText('<think>想一下</think>正文')).toEqual([
      { type: 'thinking', thinking: '想一下' },
      { type: 'text', text: '正文' },
    ])
  })

  test('Given 行内代码中的 <think> 字面量 When 解析 Then 不拆成思考块', () => {
    const text = '用 `<think>` 标签包住思考内容'
    expect(parseThinkTagsFromText(text)).toEqual([{ type: 'text', text }])
  })

  test('Given 围栏代码中的 <think> 示例 When 解析 Then 代码块保持完整文本', () => {
    const text = '示例：\n\n```\n<think>x</think>\n```\n'
    expect(parseThinkTagsFromText(text)).toEqual([{ type: 'text', text }])
  })

  test('Given 代码外仍存在真实 <think> 标签 When 解析 Then 只切分代码外的标签', () => {
    const text = '说明 `<think>` 用法<think>思考</think>结论'
    expect(parseThinkTagsFromText(text)).toEqual([
      { type: 'text', text: '说明 `<think>` 用法' },
      { type: 'thinking', thinking: '思考' },
      { type: 'text', text: '结论' },
    ])
  })

  test('Given 普通文本不含标签 When 通过 content blocks 规范化 Then 原块不变', () => {
    const block: SDKTextBlock = { type: 'text', text: '普通文本' }
    expect(normalizeThinkTagsInContentBlocks([block])).toEqual([block])
    expect(splitThinkTagsInTextBlock({ type: 'text', text: '普通文本' })).toEqual([{ type: 'text', text: '普通文本' }])
  })
})
