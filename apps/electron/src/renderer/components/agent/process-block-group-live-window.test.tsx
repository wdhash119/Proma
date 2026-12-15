import * as React from 'react'
import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { SDKContentBlock } from '@proma/shared'
import {
  PROCESS_GROUP_LIVE_VISIBLE_CHILD_LIMIT,
  ProcessBlockGroup,
  areProcessChildNodesEquivalent,
  areProcessChildrenEquivalent,
  areProcessElementsEquivalent,
  getLiveProcessRenderWindow,
} from './ProcessBlockGroup'
import { ContentBlock } from './ContentBlock'

function toolBlock(index: number): SDKContentBlock {
  return {
    type: 'tool_use',
    id: `tool-${index}`,
    name: 'Read',
    input: { file_path: `/tmp/file-${index}.ts` },
  } as unknown as SDKContentBlock
}

function processItem(index: number): React.ReactElement {
  return (
    <React.Fragment key={`process-item-${index}`}>
      <div>{`process-item-${index}`}</div>
    </React.Fragment>
  )
}

function renderProcessGroup(options: {
  childCount: number
  isStreaming: boolean
  statusLabel?: string
  isTurnTerminal?: boolean
}): string {
  const blocks = Array.from({ length: options.childCount }, (_, index) => toolBlock(index))
  const children = Array.from({ length: options.childCount }, (_, index) => processItem(index))
  // React 18 的 renderToStaticMarkup 不支持 useLayoutEffect，仅测试输出用不到该警告。
  const originalError = console.error
  console.error = (...args: unknown[]) => {
    if (typeof args[0] === 'string' && args[0].includes('useLayoutEffect')) return
    originalError(...args)
  }
  try {
    return renderToStaticMarkup(
      <ProcessBlockGroup
        blocks={blocks}
        isStreaming={options.isStreaming}
        statusLabel={options.statusLabel}
        isTurnTerminal={options.isTurnTerminal}
        renderChildren={() => children}
      />,
    )
  } finally {
    console.error = originalError
  }
}

describe('执行过程容器的 live 渲染窗口', () => {
  test('Given 流式长过程组 When 计算渲染窗口 Then 只保留最近 N 项，更早项折叠计数', () => {
    const total = PROCESS_GROUP_LIVE_VISIBLE_CHILD_LIMIT + 9
    expect(getLiveProcessRenderWindow(total, true)).toEqual({
      hiddenCount: 9,
      startIndex: 9,
    })
  })

  test('Given 空/单块/刚好等于窗口上限 When 计算渲染窗口 Then 不隐藏任何子项', () => {
    expect(getLiveProcessRenderWindow(0, true)).toEqual({ hiddenCount: 0, startIndex: 0 })
    expect(getLiveProcessRenderWindow(1, true)).toEqual({ hiddenCount: 0, startIndex: 0 })
    expect(getLiveProcessRenderWindow(PROCESS_GROUP_LIVE_VISIBLE_CHILD_LIMIT, true)).toEqual({
      hiddenCount: 0,
      startIndex: 0,
    })
  })

  test('Given 非流式历史过程组 When 计算渲染窗口 Then 不做窗口化', () => {
    expect(getLiveProcessRenderWindow(80, false)).toEqual({ hiddenCount: 0, startIndex: 0 })
  })

  test('Given 自定义窗口大小 When 计算 Then 使用传入上限', () => {
    expect(getLiveProcessRenderWindow(6, true, 4)).toEqual({ hiddenCount: 2, startIndex: 2 })
  })
})

describe('执行过程容器渲染语义', () => {
  test('Given 首次挂载 25 项 live 过程块 When 渲染 Then 较早项折叠为展开入口且只保留最近 16 项', () => {
    const html = renderProcessGroup({ childCount: 25, isStreaming: true })

    expect(html).toContain('展开更早的 9 项过程内容')
    expect(html).toContain('process-item-24')
    expect(html).toContain('process-item-9')
    expect(html).not.toContain('process-item-8')
    expect(html).not.toContain('process-item-0')
  })

  test('Given 少于窗口上限的 live 过程组 When 渲染 Then 全部子项直接展示且没有折叠入口', () => {
    const html = renderProcessGroup({ childCount: 3, isStreaming: true })

    expect(html).toContain('process-item-0')
    expect(html).toContain('process-item-2')
    expect(html).not.toContain('展开更早的')
  })

  test('Given 被用户中断的终态过程组 When 渲染 Then 保留状态标注且展开全部历史子项', () => {
    const html = renderProcessGroup({
      childCount: 25,
      isStreaming: false,
      statusLabel: '已停止',
      isTurnTerminal: true,
    })

    expect(html).toContain('已停止')
    expect(html).toContain('process-item-0')
    expect(html).toContain('process-item-24')
    expect(html).not.toContain('展开更早的')
  })

  test('Given ProcessBlockGroup When 检查组件类型 Then 使用 React.memo 包装', () => {
    const memoType = (ProcessBlockGroup as unknown as { $$typeof: symbol }).$$typeof
    expect(memoType).toBe(Symbol.for('react.memo'))
  })
})

describe('执行过程子项冻结比较', () => {
  test('Given 未变化的 tool_use 子项 When 仅 allMessages 引用变化 Then 仍视为可冻结', () => {
    const block = toolBlock(1)
    const previousElement = (
      <ContentBlock block={block} allMessages={[{ type: 'user' } as never]} dimmed={false} isStreaming />
    )
    const nextElement = (
      <ContentBlock block={block} allMessages={[{ type: 'assistant' } as never]} dimmed={false} isStreaming />
    )

    expect(areProcessElementsEquivalent(previousElement, nextElement)).toBe(true)
  })

  test('Given tool_use 子项 When 块对象被不可变替换 Then 判定发生变化', () => {
    const previousBlock = toolBlock(1)
    const nextBlock = toolBlock(1)
    const previousElement = <ContentBlock block={previousBlock} allMessages={[]} isStreaming />
    const nextElement = <ContentBlock block={nextBlock} allMessages={[]} isStreaming />

    expect(areProcessElementsEquivalent(previousElement, nextElement)).toBe(false)
  })

  test('Given Agent 工具子项 When childBlocks 新建但块引用相同 Then 判定未变化；子块变化则失效', () => {
    const block = {
      type: 'tool_use',
      id: 'agent-1',
      name: 'Agent',
      input: {},
    } as unknown as SDKContentBlock
    const child = toolBlock(2)
    const unchangedChildren = [child]
    const previousElement = (
      <ContentBlock block={block} allMessages={[]} childBlocks={[child]} isStreaming />
    )
    const nextElement = (
      <ContentBlock block={block} allMessages={[]} childBlocks={unchangedChildren} isStreaming />
    )
    const changedElement = (
      <ContentBlock block={block} allMessages={[]} childBlocks={[toolBlock(2)]} isStreaming />
    )

    expect(areProcessElementsEquivalent(previousElement, nextElement)).toBe(true)
    expect(areProcessElementsEquivalent(previousElement, changedElement)).toBe(false)
  })

  test('Given 过程组包含 text/thinking/tool_use 子项 When 任一子项变化 Then 整组冻结比较失效', () => {
    const textBlock = { type: 'text', text: 'a' } as unknown as SDKContentBlock
    const nextTextBlock = { type: 'text', text: 'b' } as unknown as SDKContentBlock
    const tool = toolBlock(1)
    const build = (block: SDKContentBlock): React.ReactNode => [
      <React.Fragment key="text-0">
        <ContentBlock block={block} allMessages={[]} />
      </React.Fragment>,
      <React.Fragment key="tool-1">
        <ContentBlock block={tool} allMessages={[]} />
      </React.Fragment>,
    ]

    expect(areProcessChildrenEquivalent(build(textBlock), build(textBlock))).toBe(true)
    expect(areProcessChildrenEquivalent(build(textBlock), build(nextTextBlock))).toBe(false)
  })

  test('Given 单个子节点 When key 或类型变化 Then 不视为同一个过程子项', () => {
    const block = toolBlock(1)
    const first = (
      <React.Fragment key="a">
        <ContentBlock block={block} allMessages={[]} />
      </React.Fragment>
    )
    const sameTypeOtherKey = (
      <React.Fragment key="b">
        <ContentBlock block={block} allMessages={[]} />
      </React.Fragment>
    )
    const plainText = '纯文本子项'

    expect(areProcessChildNodesEquivalent(first, sameTypeOtherKey)).toBe(false)
    expect(areProcessChildNodesEquivalent(plainText, '另一个纯文本子项')).toBe(false)
    expect(areProcessChildNodesEquivalent(plainText, '纯文本子项')).toBe(true)
  })
})
