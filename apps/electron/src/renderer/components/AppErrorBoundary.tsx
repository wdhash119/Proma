/**
 * 应用级顶层错误边界。
 *
 * 主窗口与各辅助窗口的 React 根树都包裹在这里：任何发生在渲染 / effect 阶段且
 * 没有被局部边界接住的异常都会进入兜底页，而不是让整个窗口变成空白。
 * 兜底页提供错误摘要与「重新加载界面」按钮，同时把错误与 componentStack 上报主进程日志。
 */

import * as React from 'react'
import { AlertTriangle, RotateCw } from 'lucide-react'
import { describeRendererError, reportRendererDiagnostic } from '@/lib/renderer-diagnostics'

export interface AppErrorBoundaryProps {
  children: React.ReactNode
  /** 测试或特殊窗口可注入自定义重载行为；默认刷新当前页面。 */
  onReload?: () => void
}

interface AppErrorBoundaryState {
  hasError: boolean
  error: unknown
}

export interface AppErrorFallbackProps {
  message: string
  stack?: string
  onReload: () => void
}

/** 全窗口错误兜底页，独立导出便于测试渲染结果。 */
export function AppErrorFallback({ message, stack, onReload }: AppErrorFallbackProps): React.ReactElement {
  return (
    <main
      role="alert"
      data-app-error-boundary="true"
      className="flex h-screen w-screen items-center justify-center overflow-hidden bg-background p-6 text-foreground"
    >
      <section className="flex w-full max-w-xl flex-col items-center gap-4 rounded-xl border border-border bg-card p-6 text-center shadow-sm">
        <AlertTriangle className="size-10 text-destructive/70" aria-hidden="true" />
        <div className="space-y-1">
          <h1 className="text-base font-semibold">界面渲染出错</h1>
          <p className="text-xs leading-relaxed text-muted-foreground">
            错误已记录到本机日志。重新加载界面通常可以恢复；会话与任务数据保存在主进程，不会丢失。
          </p>
        </div>
        <pre className="max-h-40 w-full overflow-auto whitespace-pre-wrap break-words rounded-md border border-border/60 bg-muted/50 p-3 text-left text-xs text-foreground/90">
          {message}
        </pre>
        {stack && (
          <details className="w-full text-left text-xs text-muted-foreground">
            <summary className="cursor-pointer select-none hover:text-foreground">查看错误堆栈</summary>
            <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border/50 bg-muted/40 p-2 font-mono text-[11px] leading-relaxed">
              {stack}
            </pre>
          </details>
        )}
        <button
          type="button"
          onClick={onReload}
          className="inline-flex items-center gap-2 rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <RotateCw className="size-3.5" aria-hidden="true" />
          重新加载界面
        </button>
      </section>
    </main>
  )
}

export class AppErrorBoundary extends React.Component<AppErrorBoundaryProps, AppErrorBoundaryState> {
  constructor(props: AppErrorBoundaryProps) {
    super(props)
    this.state = { hasError: false, error: null }
  }

  static getDerivedStateFromError(error: unknown): AppErrorBoundaryState {
    return { hasError: true, error }
  }

  override componentDidCatch(error: unknown, info: React.ErrorInfo): void {
    try {
      const description = describeRendererError(error)
      reportRendererDiagnostic({
        kind: 'react_error',
        ...description,
        ...(info.componentStack ? { componentStack: info.componentStack } : {}),
        ...(typeof window !== 'undefined' && window.location?.href ? { url: window.location.href } : {}),
        occurredAt: Date.now(),
      })
    } catch {
      // 诊断上报失败不能影响兜底页显示。
    }
    console.error('[AppErrorBoundary] 界面渲染异常:', error, info.componentStack)
  }

  private readonly handleReload = (): void => {
    if (this.props.onReload) {
      this.props.onReload()
      return
    }
    window.location.reload()
  }

  override render(): React.ReactNode {
    if (!this.state.hasError) return this.props.children
    const description = describeRendererError(this.state.error)
    const label = description.name && description.name !== 'Error'
      ? `${description.name}: ${description.message}`
      : description.message
    return (
      <AppErrorFallback
        message={label}
        stack={description.stack}
        onReload={this.handleReload}
      />
    )
  }
}
