/**
 * LazyPanel — 面板级代码分割的基础设施
 *
 * - lazyNamed：把命名导出映射为 React.lazy，避免每个调用点重复写 .then 样板。
 * - PanelLoadingFallback：不抢焦点、撑住容器尺寸的占位。
 * - PanelLoadBoundary：面板级错误边界，动态 import 失败时只在面板内展示错误条，
 *   不会升级到 AppErrorBoundary 让整窗变错误页。
 *
 * 注意：React.lazy 会把 rejected promise 缓存在组件实例里，单纯清空错误状态重渲染
 * 不会重新触发 import；因此错误兜底按钮走整页刷新（window.location.reload）。
 */

import * as React from 'react'
import { AlertTriangle, RotateCw, X } from 'lucide-react'
import { cn } from '@/lib/utils'

/**
 * 将动态 import 的命名导出转成可懒加载的组件。
 * 声明应放在模块顶层，保证组件引用稳定。
 */
export function lazyNamed<TModule extends Record<string, unknown>, TName extends keyof TModule>(
  load: () => Promise<TModule>,
  name: TName,
): React.LazyExoticComponent<React.ComponentType<Record<string, unknown>>> {
  return React.lazy(async () => {
    const module = await load()
    const component = module[name]
    if (typeof component !== 'function' && (typeof component !== 'object' || component === null)) {
      throw new Error(`[lazyNamed] 模块缺少可渲染导出: ${String(name)}`)
    }
    return { default: component as React.ComponentType<Record<string, unknown>> }
  })
}

/** 面板加载占位：只占用空间，不含可聚焦元素，避免打断焦点与键盘操作。 */
export function PanelLoadingFallback({ className }: { className?: string }): React.ReactElement {
  return <div aria-busy="true" className={cn('h-full w-full min-h-0 flex-1', className)} />
}

export interface PanelErrorFallbackProps {
  title?: string
  message: string
  onReload: () => void
  onClose?: () => void
  className?: string
}

/** 面板级错误兜底：紧凑错误条，独立导出便于测试渲染结果。 */
export function PanelErrorFallback({
  title = '面板加载失败',
  message,
  onReload,
  onClose,
  className,
}: PanelErrorFallbackProps): React.ReactElement {
  return (
    <div
      role="alert"
      data-panel-load-boundary="error"
      className={cn(
        'flex h-full w-full min-h-0 flex-1 flex-col items-center justify-center gap-3 bg-content-area p-4 text-center text-sm text-muted-foreground',
        className,
      )}
    >
      <AlertTriangle className="size-6 text-destructive/70" aria-hidden="true" />
      <div className="space-y-1">
        <p className="text-sm font-medium text-foreground">{title}</p>
        <p className="max-w-md break-all text-xs text-muted-foreground">{message}</p>
      </div>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onReload}
          className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium transition-colors hover:bg-accent"
        >
          <RotateCw className="size-3.5" aria-hidden="true" />
          重新加载界面
        </button>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium transition-colors hover:bg-accent"
          >
            <X className="size-3.5" aria-hidden="true" />
            关闭
          </button>
        )}
      </div>
    </div>
  )
}

interface PanelLoadBoundaryProps {
  children: React.ReactNode
  title?: string
  onClose?: () => void
  /** 测试或特殊场景可注入自定义重载行为；默认刷新当前页面。 */
  onReload?: () => void
  className?: string
}

interface PanelLoadBoundaryState {
  error: Error | null
}

/** 面板级错误边界：捕获懒加载与渲染异常，保留周围布局。 */
export class PanelLoadBoundary extends React.Component<PanelLoadBoundaryProps, PanelLoadBoundaryState> {
  constructor(props: PanelLoadBoundaryProps) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error: unknown): PanelLoadBoundaryState {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }

  override componentDidCatch(error: unknown, info: React.ErrorInfo): void {
    console.error(`[PanelLoadBoundary] ${this.props.title ?? '面板'}加载失败:`, error, info.componentStack)
  }

  private handleReload = (): void => {
    if (this.props.onReload) {
      this.props.onReload()
      return
    }
    window.location.reload()
  }

  override render(): React.ReactNode {
    if (this.state.error) {
      return (
        <PanelErrorFallback
          title={this.props.title ? `${this.props.title}加载失败` : undefined}
          message={this.state.error.message}
          onReload={this.handleReload}
          onClose={this.props.onClose}
          className={this.props.className}
        />
      )
    }
    return this.props.children
  }
}

interface SilentLoadBoundaryProps {
  children: React.ReactNode
  /** 仅用于控制台日志定位。 */
  name?: string
}

interface SilentLoadBoundaryState {
  failed: boolean
}

/** 弹窗/悬浮层等非主内容区域的静默兑底边界：加载失败时降级为不显示，不阻断主界面。 */
export class SilentLoadBoundary extends React.Component<SilentLoadBoundaryProps, SilentLoadBoundaryState> {
  constructor(props: SilentLoadBoundaryProps) {
    super(props)
    this.state = { failed: false }
  }

  static getDerivedStateFromError(): SilentLoadBoundaryState {
    return { failed: true }
  }

  override componentDidCatch(error: unknown, info: React.ErrorInfo): void {
    console.error(`[SilentLoadBoundary] ${this.props.name ?? '懒加载组件'}加载失败，已降级为不显示:`, error, info.componentStack)
  }

  override render(): React.ReactNode {
    return this.state.failed ? null : this.props.children
  }
}
