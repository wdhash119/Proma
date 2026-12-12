import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const agentDirectory = import.meta.dir

describe('信息流内层滚动容器的滚动条', () => {
  test('Given 信息流根容器 When 检查 Then 用 hover 显现的 4px 纤细滚动条', () => {
    const source = readFileSync(join(agentDirectory, '..', 'ai-elements', 'conversation.tsx'), 'utf8')
    expect(source).toContain('conversation-scroll-root relative min-h-0 flex-1 overflow-y-hidden scrollbar-hover-thin')
    expect(source).not.toContain('overflow-y-hidden scrollbar-none')
  })

  test('Given 过程组内层视口 When 检查 Then 流式期间用 hover 显现的纤细滚动条', () => {
    const source = readFileSync(join(agentDirectory, 'ProcessBlockGroup.tsx'), 'utf8')
    expect(source).toContain("keepProgressViewport && 'overflow-y-auto overscroll-contain scrollbar-hover-thin'")
  })

  test('Given globals.css When 检查 Then scrollbar-hover-thin 为 4px 且 thumb 默认透明', () => {
    const source = readFileSync(join(agentDirectory, '..', '..', 'styles', 'globals.css'), 'utf8')
    const block = source.slice(source.indexOf('.scrollbar-hover-thin,'))
    expect(block).toContain('width: 4px')
    expect(block).toContain('background-color: transparent')
    expect(block).toContain('.scrollbar-hover-thin:hover::-webkit-scrollbar-thumb')
  })
})