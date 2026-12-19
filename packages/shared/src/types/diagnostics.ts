/**
 * 应用诊断日志与渲染进程异常上报类型。
 *
 * 渲染进程只负责采集未捕获异常和 React 渲染异常并上报；
 * 主进程负责再次校验、脱敏、截断并写入 `app.getPath('logs')` 下的日志文件。
 */

/** 应用诊断 IPC 通道 */
export const DIAGNOSTICS_IPC_CHANNELS = {
  /** 渲染进程向主进程上报未捕获异常 / React 渲染异常 */
  REPORT_RENDERER_EVENT: 'diagnostics:report-renderer-event',
} as const

/** 渲染进程主动上报的诊断事件类型 */
export type RendererDiagnosticKind = 'window_error' | 'unhandled_rejection' | 'react_error'

/**
 * 渲染进程上报的异常诊断载荷。
 *
 * 来自渲染进程的数据不可信：主进程必须重新校验字段类型并限制长度，
 * 不能直接信任这里的字段形状。
 */
export interface RendererDiagnosticReport {
  kind: RendererDiagnosticKind
  /** 错误消息或可读的异常描述 */
  message: string
  /** 错误名称，例如 TypeError */
  name?: string
  /** 错误堆栈 */
  stack?: string
  /** React ErrorBoundary 提供的组件栈 */
  componentStack?: string
  /** 发生异常时页面的 location.href */
  url?: string
  /** 异常来源脚本 URL（window error 事件） */
  sourceId?: string
  /** 异常行号（window error 事件） */
  lineNumber?: number
  /** 异常列号（window error 事件） */
  columnNumber?: number
  /** 异常发生时间，Unix 毫秒时间戳 */
  occurredAt?: number
}
