import { describe, expect, test } from 'bun:test'
import type { RendererDiagnosticReport } from '@proma/shared'
import {
  createRendererDiagnosticListeners,
  describeRendererError,
} from './renderer-diagnostics'

describe('渲染进程异常归一化', () => {
  test('Given Error 实例 When 归一化 Then 保留 name/message/stack 并截断超长字段', () => {
    const error = new TypeError('界面炸了')
    error.stack = 'x'.repeat(20_000)
    const description = describeRendererError(error)
    expect(description.name).toBe('TypeError')
    expect(description.message).toBe('界面炸了')
    expect(description.stack).toContain('[truncated]')
    expect((description.stack ?? '').length).toBeLessThan(20_000)
  })

  test('Given 非 Error 值 When 归一化 Then 退化为可读消息且不抛错', () => {
    expect(describeRendererError('字符串错误').message).toBe('字符串错误')
    expect(describeRendererError({ message: '类 Error 对象', stack: 'at foo' })).toMatchObject({
      message: '类 Error 对象',
      stack: 'at foo',
    })
    expect(describeRendererError({ code: 'E_FAIL' }).message).toContain('E_FAIL')
    expect(describeRendererError(null).message).toBe('未知错误')

    const circular: Record<string, unknown> = {}
    circular.self = circular
    expect(describeRendererError(circular).message).toBe('不可序列化的错误对象')
  })
})

describe('全局错误监听器', () => {
  test('Given window error 事件 When 触发 Then 上报 window_error 及源码位置', () => {
    const reports: RendererDiagnosticReport[] = []
    const listeners = createRendererDiagnosticListeners((report) => reports.push(report))

    listeners.onError({
      error: new RangeError('越界'),
      message: 'Uncaught RangeError: 越界',
      filename: 'file:///app/renderer.js',
      lineno: 42,
      colno: 7,
    } as unknown as ErrorEvent)

    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({
      kind: 'window_error',
      name: 'RangeError',
      message: '越界',
      sourceId: 'file:///app/renderer.js',
      lineNumber: 42,
      columnNumber: 7,
    })
    expect(typeof reports[0]!.occurredAt).toBe('number')
  })

  test('Given unhandledrejection 事件 When 触发 Then 上报 unhandled_rejection', () => {
    const reports: RendererDiagnosticReport[] = []
    const listeners = createRendererDiagnosticListeners((report) => reports.push(report))

    listeners.onUnhandledRejection({ reason: new Error('异步失败') } as unknown as PromiseRejectionEvent)

    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({
      kind: 'unhandled_rejection',
      message: '异步失败',
    })
    expect(reports[0]!.stack).toContain('异步失败')
  })

  test('Given 上报回调抛错 When 事件触发 Then 监听器自身不抛出', () => {
    const listeners = createRendererDiagnosticListeners(() => {
      throw new Error('上报失败')
    })
    expect(() => {
      listeners.onUnhandledRejection({ reason: '失败' } as unknown as PromiseRejectionEvent)
    }).not.toThrow()
  })
})
