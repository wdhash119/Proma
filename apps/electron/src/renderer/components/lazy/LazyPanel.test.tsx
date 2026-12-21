import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { lazyNamed, PanelErrorFallback, PanelLoadBoundary, PanelLoadingFallback, SilentLoadBoundary } from './LazyPanel'
import { readAppFile } from '../../../test-support/read-app-file'

describe('LazyPanel 面板级懒加载基础设施', () => {
  test('Given 命名导出 When 调用 lazyNamed Then 返回可挂载的 lazy 组件', () => {
    const component = lazyNamed(() => import('./LazyPanel'), 'PanelLoadingFallback')
    expect(typeof component).toBe('object')
    expect(component).not.toBeNull()
  })

  test('Given 加载中 When 渲染 PanelLoadingFallback Then 占位不含可聚焦元素', () => {
    const html = renderToStaticMarkup(<PanelLoadingFallback />)
    expect(html).toContain('aria-busy="true"')
    expect(html).not.toMatch(/<button|<input|<a\b|tabindex/i)
  })

  test('Given 未发生异常 When 渲染 PanelLoadBoundary Then 原样显示子节点', () => {
    const html = renderToStaticMarkup(
      <PanelLoadBoundary>
        <div>右侧工作区</div>
      </PanelLoadBoundary>,
    )
    expect(html).toContain('右侧工作区')
    expect(html).not.toContain('data-panel-load-boundary')
  })

  test('Given 捕获非 Error 值 When 更新状态 Then 转换为 Error', () => {
    const state = PanelLoadBoundary.getDerivedStateFromError('chunk load failed')
    expect(state.error).toBeInstanceOf(Error)
    expect(state.error?.message).toBe('chunk load failed')
  })

  test('Given 错误兜底 When 提供 onClose Then 同时展示重新加载界面与关闭按钮', () => {
    const html = renderToStaticMarkup(
      <PanelErrorFallback
        title="设置加载失败"
        message="Failed to fetch dynamically imported module"
        onReload={() => {}}
        onClose={() => {}}
      />,
    )
    expect(html).toContain('data-panel-load-boundary="error"')
    expect(html).toContain('设置加载失败')
    expect(html).toContain('Failed to fetch dynamically imported module')
    expect(html).toContain('重新加载界面')
    expect(html).toContain('关闭')
  })

  test('Given 错误兜底 When 未提供 onClose Then 不渲染关闭按钮', () => {
    const html = renderToStaticMarkup(<PanelErrorFallback message="boom" onReload={() => {}} />)
    expect(html).toContain('重新加载界面')
    expect(html).not.toContain('>关闭<')
  })

  test('Given 弹窗懒加载失败 When SilentLoadBoundary 捕获 Then 标记为静默降级', () => {
    expect(SilentLoadBoundary.getDerivedStateFromError().failed).toBe(true)
    const html = renderToStaticMarkup(
      <SilentLoadBoundary name="TestDialog">
        <div>弹窗内容</div>
      </SilentLoadBoundary>,
    )
    expect(html).toContain('弹窗内容')
  })
})

describe('Phase 1 面板拆分源码契约', () => {
  test('Given 设置面板与 GeneralSettings When 检查 Then 设置页按 tab 懒加载且 emoji-mart 隔离到 EmojiPicker', () => {
    const panel = readAppFile('src/renderer/components/settings/SettingsPanel.tsx')
    const general = readAppFile('src/renderer/components/settings/GeneralSettings.tsx')
    const emoji = readAppFile('src/renderer/components/settings/EmojiPicker.tsx')
    expect(panel).toContain("import('./PersonaSettings')")
    expect(panel).toContain('<React.Suspense')
    expect(general).not.toContain("from '@emoji-mart/react'")
    expect(general).not.toContain("from '@emoji-mart/data'")
    expect(emoji).toContain("from '@emoji-mart/react'")
  })

  test('Given 左侧栏 When 检查 Then 预览缓存改从 lib 导入且 minimap 弹窗按需加载', () => {
    const sidebar = readAppFile('src/renderer/components/app-shell/LeftSidebar.tsx')
    expect(sidebar).not.toContain("from '@/components/diff/DiffTabContent'")
    expect(sidebar).not.toContain("from '@/components/session-preview/SessionMiniMapPopover'")
    expect(sidebar).toContain("from '@/lib/preview-session-cleanup'")
    expect(sidebar).toContain("import('@/components/session-preview/SessionMiniMapPopover')")
  })
})
