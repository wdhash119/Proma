import * as React from 'react'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import type { SDKContentBlock } from '@proma/shared'
import { ProcessBlockGroup } from './ProcessBlockGroup'

const agentDirectory = import.meta.dir
const rendererDirectory = join(agentDirectory, '..', '..')
const globalsCss = readFileSync(join(rendererDirectory, 'styles', 'globals.css'), 'utf8')
/** 去掉注释后的实际 CSS 声明，避免注释里的说明文字被当成规则。 */
const globalsCssWithoutComments = globalsCss.replace(/\/\*[\s\S]*?\*\//g, '')

function cssRuleBlock(selector: string): string {
  const start = globalsCss.indexOf(selector)
  if (start < 0) throw new Error(`未找到 CSS 选择器：${selector}`)
  return globalsCss.slice(start, globalsCss.indexOf('}', start) + 1)
}

function toolBlock(index: number): SDKContentBlock {
  return {
    type: 'tool_use',
    id: `tool-${index}`,
    name: 'Read',
    input: { file_path: `/tmp/file-${index}.ts` },
  } as unknown as SDKContentBlock
}

describe('信息流离屏隔离：不改变滚动几何', () => {
  test('Given globals.css When 检查历史消息行规则 Then 使用不改变尺寸的 contain 组合而非 content-visibility 占位', () => {
    const rule = cssRuleBlock('[data-message-id]:not([data-agent-live="true"])')
    expect(rule).toContain('contain: layout style paint')
    // content-visibility: auto 会用占位高度替代离屏消息真实高度，改变 scrollHeight，
    // 破坏 StickToBottom、前插历史锚定与 ScrollMinimap 定位，因此不能出现在全局样式中。
    expect(globalsCssWithoutComments).not.toContain('content-visibility: auto')
    expect(globalsCssWithoutComments).not.toContain('contain-intrinsic-size')
  })

  test('Given globals.css When 阅读隔离注释 Then 明确写出 scrollHeight 与滚动组件依据', () => {
    expect(globalsCss).toContain('StickToBottom')
    expect(globalsCss).toContain('ScrollMinimap')
    expect(globalsCss).toContain('scrollHeight')
  })

  test('Given 执行过程组样式 When 检查视口与子项规则 Then 仅视口做 layout/paint 隔离，子项保留 margin 折叠几何', () => {
    const viewportRule = cssRuleBlock('.agent-process-viewport')
    const itemRule = cssRuleBlock('.agent-process-item')
    expect(viewportRule).toContain('contain: layout style paint')
    // 子项根节点带 mb-3 / -mx-1.5，不能新增独立格式化上下文或 paint 裁剪。
    expect(itemRule).toContain('contain: style')
    expect(itemRule).not.toContain('layout')
    expect(itemRule).not.toContain('paint')
  })

  test('Given ProcessBlockGroup 源码 When 检查样式类 Then 视口与子项包装已挂接隔离类且保留滚动配置', () => {
    const source = readFileSync(join(agentDirectory, 'ProcessBlockGroup.tsx'), 'utf8')
    expect(source).toContain("'agent-process-viewport overflow-hidden focus:outline-none'")
    expect(source).toContain("keepProgressViewport && 'overflow-y-auto overscroll-contain scrollbar-hover-thin'")
    expect(source).toContain("cn('agent-process-item', dimmed && 'opacity-80')")
  })

  test('Given 会话信息流滚动依赖 When 检查源码 Then 仍保留 scrollHeight 差值锚定与 StickToBottom 容器', () => {
    const agentMessagesSource = readFileSync(join(agentDirectory, 'AgentMessages.tsx'), 'utf8')
    const conversationSource = readFileSync(join(agentDirectory, '..', 'ai-elements', 'conversation.tsx'), 'utf8')
    expect(agentMessagesSource).toContain('element.scrollHeight - previous.scrollHeight')
    expect(agentMessagesSource).toContain('scrollHeight: element.scrollHeight')
    expect(conversationSource).toContain('StickToBottom')
  })
})

describe('执行过程组离屏隔离标记', () => {
  test('Given 流式过程组渲染 When 检查输出 Then 内容视口与每个子项都带有隔离样式类', () => {
    const blocks = Array.from({ length: 3 }, (_, index) => toolBlock(index))
    const children = Array.from({ length: 3 }, (_, index) => (
      <React.Fragment key={`item-${index}`}>
        <div>{`item-${index}`}</div>
      </React.Fragment>
    ))
    const originalError = console.error
    console.error = (...args: unknown[]) => {
      if (typeof args[0] === 'string' && args[0].includes('useLayoutEffect')) return
      originalError(...args)
    }
    let html = ''
    try {
      html = renderToStaticMarkup(
        <ProcessBlockGroup blocks={blocks} isStreaming renderChildren={() => children} />,
      )
    } finally {
      console.error = originalError
    }

    expect(html).toContain('agent-process-viewport')
    expect(html.match(/agent-process-item/g)).toHaveLength(3)
  })
})
