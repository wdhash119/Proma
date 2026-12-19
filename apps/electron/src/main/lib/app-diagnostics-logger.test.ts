import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  APP_LOG_FILE_NAME,
  APP_LOG_ROTATED_FILE_NAME,
  initializeAppLogging,
  logMainDiagnostic,
  logRendererConsoleMessage,
  logRendererDiagnostic,
  normalizeRendererDiagnosticReport,
  resetAppLoggingForTests,
} from './app-diagnostics-logger'

const tempDirs: string[] = []

function createTempLogDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'proma-diagnostics-'))
  tempDirs.push(dir)
  return dir
}

function readJsonLines(path: string): Array<Record<string, unknown>> {
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

afterEach(() => {
  resetAppLoggingForTests()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('应用诊断日志', () => {
  test('Given 未初始化日志 When 记录事件 Then 静默丢弃且不抛错', () => {
    resetAppLoggingForTests()
    expect(() => logMainDiagnostic('unresponsive', { windowId: 1 })).not.toThrow()
    expect(() => logRendererConsoleMessage({ level: 'error', message: 'boom' })).not.toThrow()
  })

  test('Given 已初始化日志 When 写入主进程与渲染进程事件 Then 以 JSONL 落盘并脱敏截断', () => {
    const logDir = createTempLogDir()
    initializeAppLogging(logDir)

    logMainDiagnostic('render-process-gone', {
      reason: 'oom',
      exitCode: 137,
      message: '认证失败 sk-abcdefghijklmnopqrstuvwxyz',
      stack: 'x'.repeat(20_000),
    })
    logRendererConsoleMessage({
      level: 'error',
      message: 'reference error: token=sk-1234567890abcdefghij',
      sourceId: 'file:///app/renderer.js',
      lineNumber: 42,
    })

    const normalized = normalizeRendererDiagnosticReport({
      kind: 'react_error',
      message: '渲染失败',
      name: 'TypeError',
      stack: 'Error: 渲染失败\n    at App',
      componentStack: '\n    at AppShell\n    at App',
      url: 'file:///index.html',
      occurredAt: 1797648000000,
    })
    expect(normalized).not.toBeNull()
    logRendererDiagnostic(normalized!, { webContentsId: 7 })

    const lines = readJsonLines(join(logDir, APP_LOG_FILE_NAME))
    expect(lines).toHaveLength(3)

    expect(lines[0]).toMatchObject({
      source: 'main',
      event: 'render-process-gone',
      reason: 'oom',
      exitCode: 137,
      message: '认证失败 [REDACTED]',
    })
    expect((lines[0]!.stack as string).length).toBeLessThan(20_000)
    expect(lines[0]!.stack as string).toContain('[truncated]')

    expect(lines[1]).toMatchObject({
      source: 'renderer',
      event: 'console-message',
      level: 'error',
      message: 'reference error: token=[REDACTED]',
      sourceId: 'file:///app/renderer.js',
      lineNumber: 42,
    })

    expect(lines[2]).toMatchObject({
      source: 'renderer',
      event: 'react_error',
      message: '渲染失败',
      name: 'TypeError',
      stack: 'Error: 渲染失败\n    at App',
      componentStack: '\n    at AppShell\n    at App',
      url: 'file:///index.html',
      occurredAt: 1797648000000,
      webContentsId: 7,
    })
    expect(typeof lines[2]!.time).toBe('string')
  })

  test('Given 超过大小阈值 When 再写一条 Then 轮转到 app.log.1 并保留最新日志', () => {
    const logDir = createTempLogDir()
    initializeAppLogging(logDir, { maxBytes: 120 })

    logMainDiagnostic('window-unresponsive', { windowId: 1, message: 'first-event' })
    logMainDiagnostic('window-responsive', { windowId: 1, message: 'second-event' })

    const activePath = join(logDir, APP_LOG_FILE_NAME)
    const rotatedPath = join(logDir, APP_LOG_ROTATED_FILE_NAME)
    expect(existsSync(activePath)).toBe(true)
    expect(existsSync(rotatedPath)).toBe(true)

    const oldLines = readJsonLines(rotatedPath)
    const newLines = readJsonLines(activePath)
    expect(oldLines).toHaveLength(1)
    expect(oldLines[0]!.event).toBe('window-unresponsive')
    expect(newLines).toHaveLength(1)
    expect(newLines[0]!.event).toBe('window-responsive')
  })
})

describe('渲染进程诊断载荷归一化', () => {
  test('Given 非法载荷 When 归一化 Then 拒绝并返回 null', () => {
    expect(normalizeRendererDiagnosticReport(null)).toBeNull()
    expect(normalizeRendererDiagnosticReport('boom')).toBeNull()
    expect(normalizeRendererDiagnosticReport({ kind: 'unknown_kind', message: 'x' })).toBeNull()
    expect(normalizeRendererDiagnosticReport({ kind: 'window_error', message: '', stack: '', componentStack: '' })).toBeNull()
  })

  test('Given 合法载荷 When 归一化 Then 保留字段并忽略非法类型', () => {
    const report = normalizeRendererDiagnosticReport({
      kind: 'unhandled_rejection',
      message: 'Promise 拒绝',
      name: 123,
      sourceId: 'file:///index.html',
      lineNumber: '12',
      columnNumber: 4.9,
      occurredAt: -1,
      extra: 'ignored',
    })
    expect(report).toEqual({
      kind: 'unhandled_rejection',
      message: 'Promise 拒绝',
      sourceId: 'file:///index.html',
      columnNumber: 4,
    })
  })

  test('Given 只有堆栈没有消息 When 归一化 Then 补占位消息', () => {
    const report = normalizeRendererDiagnosticReport({
      kind: 'window_error',
      stack: 'Error: boom',
    })
    expect(report).toMatchObject({
      kind: 'window_error',
      message: '未提供错误消息',
      stack: 'Error: boom',
    })
  })
})
