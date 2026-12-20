import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { AppErrorBoundary, AppErrorFallback } from './AppErrorBoundary'

describe('应用级错误边界', () => {
  test('Given 未发生异常 When 渲染 Then 原样显示子节点', () => {
    const html = renderToStaticMarkup(
      <AppErrorBoundary>
        <div data-testid="ok">正常界面</div>
      </AppErrorBoundary>,
    )
    expect(html).toContain('正常界面')
    expect(html).not.toContain('data-app-error-boundary')
  })

  test('Given 捕获异常 When 更新状态 Then 标记 hasError 并保留错误对象', () => {
    const error = new Error('渲染失败')
    const state = AppErrorBoundary.getDerivedStateFromError(error)
    expect(state.hasError).toBe(true)
    expect(state.error).toBe(error)
  })

  test('Given 兜底页 When 渲染 Then 展示错误摘要、堆栈与重新加载按钮', () => {
    const html = renderToStaticMarkup(
      <AppErrorFallback
        message="TypeError: 渲染失败"
        stack={'Error: 渲染失败\n    at App'}
        onReload={() => {}}
      />,
    )
    expect(html).toContain('data-app-error-boundary="true"')
    expect(html).toContain('界面渲染出错')
    expect(html).toContain('TypeError: 渲染失败')
    expect(html).toContain('重新加载界面')
    expect(html).toContain('查看错误堆栈')
    expect(html).toContain('at App')
  })

  test('Given 主窗口入口 When 检查 Then 所有窗口根树都包裹顶层边界并安装异常采集', () => {
    const mainSource = readFileSync(join(import.meta.dir, '..', 'main.tsx'), 'utf8')
    expect(mainSource).toContain('installRendererDiagnostics()')
    expect(mainSource).toContain('<AppErrorBoundary>{content}</AppErrorBoundary>')
    // 现存窗口根树：quick-task、voice-dictation-indicator 与主窗口（不可达的 detached-preview / workspace-memory 分支已退役）\n    expect(mainSource.match(/renderWindowRoot\(/g)?.length).toBeGreaterThanOrEqual(3)
  })
})
