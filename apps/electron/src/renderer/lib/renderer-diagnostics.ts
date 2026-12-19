/**
 * 渲染进程异常采集。
 *
 * 采集三类前端异常并通过 preload 上报给主进程落盘：
 * - window error（未捕获同步异常）
 * - unhandledrejection（未处理的 Promise 拒绝）
 * - React ErrorBoundary 捕获的渲染异常（由 AppErrorBoundary 调用）
 *
 * 诊断上报本身失败时静默忽略，绝不能反过来影响界面或再次抛错。
 */

import type { RendererDiagnosticReport } from '@proma/shared'

const MAX_MESSAGE_CHARS = 4_000
const MAX_STACK_CHARS = 12_000
const MAX_NAME_CHARS = 200
const MAX_URL_CHARS = 2_000

export interface RendererErrorDescription {
  name?: string
  message: string
  stack?: string
}

type RendererDiagnosticReporter = (report: RendererDiagnosticReport) => void

function safeReport(report: RendererDiagnosticReporter, payload: RendererDiagnosticReport): void {
  try {
    report(payload)
  } catch {
    // 上报通道本身异常时不得影响渲染进程的事件处理。
  }
}

function truncateText(value: string, maxChars: number): string {
  return value.length > maxChars ? `${value.slice(0, maxChars)}…[truncated]` : value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function readNonEmptyString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * 把任意抛出值归一化成可上报的错误描述。
 *
 * 兼容 Error 实例、跨 realm 的类 Error 对象、字符串、普通对象与其他原始值；
 * 序列化失败时退化为固定文案，保证采集路径不会抛错。
 */
export function describeRendererError(value: unknown): RendererErrorDescription {
  if (value instanceof Error) {
    const name = value.name || 'Error'
    const message = value.message || name
    const description: RendererErrorDescription = {
      name: truncateText(name, MAX_NAME_CHARS),
      message: truncateText(message, MAX_MESSAGE_CHARS),
    }
    if (value.stack) description.stack = truncateText(value.stack, MAX_STACK_CHARS)
    return description
  }

  if (typeof value === 'string') {
    return { message: truncateText(value || '未知错误', MAX_MESSAGE_CHARS) }
  }

  if (isRecord(value)) {
    const name = readNonEmptyString(value, 'name')
    const message = readNonEmptyString(value, 'message')
    const stack = readNonEmptyString(value, 'stack')
    if (message || stack) {
      const description: RendererErrorDescription = {
        message: truncateText(message ?? stack ?? '未知错误', MAX_MESSAGE_CHARS),
      }
      if (name) description.name = truncateText(name, MAX_NAME_CHARS)
      if (stack) description.stack = truncateText(stack, MAX_STACK_CHARS)
      return description
    }
    try {
      const serialized = JSON.stringify(value)
      return { message: truncateText(serialized || '未知错误', MAX_MESSAGE_CHARS) }
    } catch {
      return { message: '不可序列化的错误对象' }
    }
  }

  if (value === undefined || value === null) return { message: '未知错误' }
  return { message: truncateText(String(value), MAX_MESSAGE_CHARS) }
}

function currentPageUrl(): string | undefined {
  try {
    if (typeof window !== 'undefined' && typeof window.location?.href === 'string') {
      return truncateText(window.location.href, MAX_URL_CHARS)
    }
  } catch {
    // 页面卸载或受限环境中读取 location 可能失败，忽略即可。
  }
  return undefined
}

/**
 * 构造全局错误监听器，供主窗口启动时注册，也便于单测直接驱动。
 */
export function createRendererDiagnosticListeners(report: RendererDiagnosticReporter): {
  onError: (event: ErrorEvent) => void
  onUnhandledRejection: (event: PromiseRejectionEvent) => void
} {
  return {
    onError: (event) => {
      const thrown = (event as ErrorEvent & { error?: unknown }).error
      const description = describeRendererError(thrown ?? event.message)
      const url = currentPageUrl()
      const payload: RendererDiagnosticReport = {
        kind: 'window_error',
        ...description,
        occurredAt: Date.now(),
      }
      if (url) payload.url = url
      if (event.filename) payload.sourceId = truncateText(event.filename, MAX_URL_CHARS)
      if (Number.isFinite(event.lineno)) payload.lineNumber = event.lineno
      if (Number.isFinite(event.colno)) payload.columnNumber = event.colno
      safeReport(report, payload)
    },
    onUnhandledRejection: (event) => {
      const description = describeRendererError(event.reason)
      const url = currentPageUrl()
      const payload: RendererDiagnosticReport = {
        kind: 'unhandled_rejection',
        ...description,
        occurredAt: Date.now(),
      }
      if (url) payload.url = url
      safeReport(report, payload)
    },
  }
}

/**
 * 通过 preload 暴露的诊断通道上报一条异常。
 */
export function reportRendererDiagnostic(report: RendererDiagnosticReport): void {
  try {
    const api = window.electronAPI?.reportRendererDiagnostic
    if (typeof api === 'function') api(report)
  } catch {
    // 诊断上报失败不得影响正常界面与错误兜底页。
  }
}

/**
 * 安装全局 error / unhandledrejection 监听。返回清理函数。
 */
export function installRendererDiagnostics(): () => void {
  if (typeof window === 'undefined') return () => {}
  const listeners = createRendererDiagnosticListeners(reportRendererDiagnostic)
  window.addEventListener('error', listeners.onError)
  window.addEventListener('unhandledrejection', listeners.onUnhandledRejection)
  return () => {
    window.removeEventListener('error', listeners.onError)
    window.removeEventListener('unhandledrejection', listeners.onUnhandledRejection)
  }
}
