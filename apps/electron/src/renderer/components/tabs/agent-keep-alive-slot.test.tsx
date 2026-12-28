import * as React from 'react'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { AGENT_VIEW_KEEP_ALIVE_LIMIT, AgentKeepAliveSlot } from './TabContent'

const tabsDirectory = import.meta.dir
const rendererDirectory = join(tabsDirectory, '..', '..')

/** 屏蔽 SSR 下 useLayoutEffect 的固定提示，其余错误照常打印。 */
function renderSlotMarkup(element: React.ReactElement): string {
  const originalError = console.error
  console.error = (...args: unknown[]) => {
    if (typeof args[0] === 'string' && args[0].includes('useLayoutEffect')) return
    originalError(...args)
  }
  try {
    return renderToStaticMarkup(element)
  } finally {
    console.error = originalError
  }
}

describe('AgentView 保活槽位隐藏语义', () => {
  test('Given 非激活槽位 When 渲染 Then 仅用 visibility/pointer-events/aria-hidden 隐藏并保持铺满布局尺寸', () => {
    const html = renderSlotMarkup(<AgentKeepAliveSlot sessionId="session-hidden" active={false} />)

    expect(html).toContain('data-agent-keep-alive-slot="session-hidden"')
    expect(html).toContain('data-agent-keep-alive-active="false"')
    expect(html).toContain('aria-hidden="true"')
    expect(html).toContain('visibility:hidden')
    expect(html).toContain('pointer-events:none')
    // 不能用 display:none / hidden 类让 ResizeObserver 观察到 0 尺寸
    expect(html).not.toContain('display:none')
    expect(html).not.toContain('hidden=""')
    // 保持绝对定位铺满宿主的真实几何
    expect(html).toContain('absolute inset-0')
  })

  test('Given 激活槽位 When 渲染 Then 不隐藏、不设置 aria-hidden，布局类与非激活槽位一致', () => {
    const html = renderSlotMarkup(<AgentKeepAliveSlot sessionId="session-active" active />)

    expect(html).toContain('data-agent-keep-alive-slot="session-active"')
    expect(html).toContain('data-agent-keep-alive-active="true"')
    expect(html).not.toContain('aria-hidden="true"')
    expect(html).not.toContain('visibility:hidden')
    expect(html).toContain('absolute inset-0')
  })

  test('Given 槽位隐藏逻辑 When 读取源码 Then 用 inert 属性与焦点移出补齐不可聚焦/不可点击', () => {
    const source = readFileSync(join(tabsDirectory, 'TabContent.tsx'), 'utf8')
    expect(source).toContain("node.toggleAttribute('inert', !active)")
    expect(source).toContain('node.contains(focused)')
    expect(source).toContain('focused.blur()')
  })
})

describe('AgentView 保活宿主契约', () => {
  test('Given 宿主渲染槽位 When 检查源码 Then 以 sessionId 为 key 稳定槽位并传递 active', () => {
    const source = readFileSync(join(tabsDirectory, 'TabContent.tsx'), 'utf8')
    expect(source).toContain('key={sessionId}')
    expect(source).toContain('active={sessionId === nextRetained.activeSessionId}')
    expect(source).toContain('<AgentView sessionId={sessionId} active={active} />')
    expect(source).toContain('deriveAgentKeepAliveState(retained, activeSessionId, knownSessionIds, AGENT_VIEW_KEEP_ALIVE_LIMIT)')
    // preview 分支保持原有渲染，同时让 AgentKeepAliveHost 常驻挂载不销毁保活池
    expect(source).toContain('<PreviewTabContent sessionId={tab.sessionId} />')
    expect(source).toContain('<AgentKeepAliveHost activeSessionId={isPreview ? null : tab.sessionId} />')
    expect(AGENT_VIEW_KEEP_ALIVE_LIMIT).toBeGreaterThanOrEqual(1)
  })

  test('Given AgentView 隐藏保活实例 When 检查全局副作用门控 Then 快捷键与窗口事件均判断 active', () => {
    const source = readFileSync(join(rendererDirectory, 'components/agent/AgentView.tsx'), 'utf8')
    // active 属性默认 true，兼容既有调用方
    expect(source).toContain('active = true')
    expect(source).toContain('const activeRef = React.useRef(active)')
    // 全局事件 handler 首行门控（引用/会话引用/停止/聚焦/文件引用等）
    const gatedHandlers = source.match(/if \(!activeRef\.current\) return/g) ?? []
    expect(gatedHandlers.length).toBeGreaterThanOrEqual(5)
    // 全局快捷键只在激活时注册
    expect(source).toContain("if (!active) return undefined\n    return registerShortcut('toggle-preview-panel', togglePreviewPanel)")
    // 隐藏时清掉本实例记住的停止目标，避免全局停止快捷键指向后台会话
    expect(source).toContain('if (active) return\n    clearStopGenerationTarget(stopShortcutTarget)')
    // 共享打开状态的模型 Popover 仅由激活实例响应
    expect(source).toContain('useSharedOpenState={!embedded && active}')
  })
})
