/**
 * 应用诊断日志落盘模块。
 *
 * 职责：
 * - 把渲染进程异常（window error / unhandledrejection / React ErrorBoundary）、
 *   渲染进程 console 消息以及主进程窗口/渲染进程生命周期事件统一写入
 *   `app.getPath('logs')` 下的 JSONL 日志文件；
 * - 所有渲染进程输入都按不可信数据处理：校验类型、脱敏敏感文本并限制单字段长度；
 * - 写入失败只提示一次，绝不反过来影响应用启动或界面。
 *
 * 日志采用固定大小轮转（当前 `app.log` + 上一份 `app.log.1`），避免长期运行无限增长。
 */

import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { RendererDiagnosticKind, RendererDiagnosticReport } from '@proma/shared'
import { redactSensitiveLogText } from './bridge-log-redaction'

export const APP_LOG_FILE_NAME = 'app.log'
export const APP_LOG_ROTATED_FILE_NAME = 'app.log.1'
export const DEFAULT_APP_LOG_MAX_BYTES = 2 * 1024 * 1024

const MAX_MESSAGE_CHARS = 8_000
const MAX_STACK_CHARS = 16_000
const MAX_URL_CHARS = 2_000
const MAX_EVENT_CHARS = 80
const MAX_LEVEL_CHARS = 32
const MAX_NAME_CHARS = 200

const RENDERER_DIAGNOSTIC_KINDS: readonly RendererDiagnosticKind[] = [
  'window_error',
  'unhandled_rejection',
  'react_error',
]

export interface InitializeAppLoggingOptions {
  /** 单个日志文件轮转阈值；默认 2 MiB，测试可传较小值验证轮转。 */
  maxBytes?: number
}

interface AppLoggingState {
  logDir: string
  maxBytes: number
  currentBytes: number
}

let loggingState: AppLoggingState | null = null
let writeFailureWarned = false

function warnWriteFailure(error: unknown): void {
  if (writeFailureWarned) return
  writeFailureWarned = true
  console.error('[诊断日志] 写入失败，后续失败将不再重复提示:', error)
}

/**
 * 脱敏并截断文本。
 *
 * 先对原始输入做两倍预算的粗截断，避免超大字符串进入多条正则；
 * 再脱敏并截断到最终预算，避免被截断的半截密钥逃过脱敏规则。
 */
function clipAndRedact(text: string, maxChars: number): string {
  const bounded = text.length > maxChars * 2 ? `${text.slice(0, maxChars * 2)}…` : text
  const redacted = redactSensitiveLogText(bounded)
  return redacted.length > maxChars ? `${redacted.slice(0, maxChars)}…[truncated]` : redacted
}

function fieldLimit(key: string): number {
  switch (key) {
    case 'message':
      return MAX_MESSAGE_CHARS
    case 'stack':
    case 'componentStack':
      return MAX_STACK_CHARS
    case 'url':
    case 'sourceId':
    case 'validatedURL':
    case 'errorDescription':
      return MAX_URL_CHARS
    case 'name':
      return MAX_NAME_CHARS
    default:
      return MAX_URL_CHARS
  }
}

function rotateLogFile(state: AppLoggingState): void {
  const activePath = join(state.logDir, APP_LOG_FILE_NAME)
  const rotatedPath = join(state.logDir, APP_LOG_ROTATED_FILE_NAME)
  try {
    if (existsSync(rotatedPath)) rmSync(rotatedPath, { force: true })
    if (existsSync(activePath)) renameSync(activePath, rotatedPath)
    state.currentBytes = 0
  } catch (error) {
    // 保留 currentBytes，后续写入会继续尝试轮转；提示只发一次。
    warnWriteFailure(error)
  }
}

function writeLogEntry(source: 'main' | 'renderer', event: string, fields: Record<string, unknown>): void {
  const state = loggingState
  if (!state) return

  const record: Record<string, unknown> = {
    time: new Date().toISOString(),
    source,
    event: clipAndRedact(event, MAX_EVENT_CHARS),
    ...fields,
  }
  let line: string
  try {
    line = `${JSON.stringify(record)}\n`
  } catch (error) {
    warnWriteFailure(error)
    return
  }

  const lineBytes = Buffer.byteLength(line, 'utf8')
  try {
    if (state.currentBytes > 0 && state.currentBytes + lineBytes > state.maxBytes) {
      rotateLogFile(state)
    }
    appendFileSync(join(state.logDir, APP_LOG_FILE_NAME), line, 'utf8')
    state.currentBytes += lineBytes
  } catch (error) {
    warnWriteFailure(error)
  }
}

/**
 * 初始化诊断日志目录与内存计数。
 *
 * 在主进程 whenReady 后、创建窗口前调用。任何失败都只告警，不阻止应用继续启动。
 */
export function initializeAppLogging(
  logDir: string,
  options: InitializeAppLoggingOptions = {},
): void {
  const requestedMaxBytes = options.maxBytes
  const maxBytes = typeof requestedMaxBytes === 'number'
    && Number.isFinite(requestedMaxBytes)
    && requestedMaxBytes > 0
    ? Math.floor(requestedMaxBytes)
    : DEFAULT_APP_LOG_MAX_BYTES

  let currentBytes = 0
  const activePath = join(logDir, APP_LOG_FILE_NAME)
  try {
    mkdirSync(logDir, { recursive: true })
    if (existsSync(activePath)) currentBytes = statSync(activePath).size
  } catch (error) {
    console.warn('[诊断日志] 初始化日志目录失败，将继续尝试写入:', error)
  }
  loggingState = { logDir, maxBytes, currentBytes }
  writeFailureWarned = false
}

/** 仅供测试：重置模块级日志状态。 */
export function resetAppLoggingForTests(): void {
  loggingState = null
  writeFailureWarned = false
}

export type MainDiagnosticFieldValue = string | number | boolean | undefined

/**
 * 记录一条主进程诊断事件。
 *
 * 字符串字段统一脱敏与截断；调用方只需传入结构化字段，不要拼整段日志文本。
 */
export function logMainDiagnostic(
  event: string,
  fields: Record<string, MainDiagnosticFieldValue> = {},
): void {
  const sanitized: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue
    if (typeof value === 'string') {
      sanitized[key] = clipAndRedact(value, fieldLimit(key))
    } else if (typeof value === 'number') {
      if (Number.isFinite(value)) sanitized[key] = value
    } else {
      sanitized[key] = value
    }
  }
  writeLogEntry('main', event, sanitized)
}

/**
 * 记录渲染进程 console 消息（由主进程 console-message 事件统一捕获）。
 */
export function logRendererConsoleMessage(input: {
  level: string
  message: string
  sourceId?: string
  lineNumber?: number
}): void {
  const fields: Record<string, unknown> = {
    level: clipAndRedact(input.level, MAX_LEVEL_CHARS),
    message: clipAndRedact(input.message, MAX_MESSAGE_CHARS),
  }
  if (input.sourceId) fields.sourceId = clipAndRedact(input.sourceId, MAX_URL_CHARS)
  if (typeof input.lineNumber === 'number' && Number.isFinite(input.lineNumber)) {
    fields.lineNumber = input.lineNumber
  }
  writeLogEntry('renderer', 'console-message', fields)
}

function readOptionalString(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined
  return value.slice(0, maxChars)
}

function readOptionalFiniteNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.trunc(value)
}

/**
 * 校验并归一化渲染进程上报的异常载荷。
 *
 * 不在这里做最终脱敏：保留原始文本到日志写入层统一处理，避免截断边界处
 * 出现半截密钥逃过脱敏。这里只做类型校验与宽松的长度上限，拒绝无效载荷。
 */
export function normalizeRendererDiagnosticReport(raw: unknown): RendererDiagnosticReport | null {
  if (typeof raw !== 'object' || raw === null) return null
  const record = raw as Record<string, unknown>
  const kind = record.kind
  if (typeof kind !== 'string') return null
  if (!(RENDERER_DIAGNOSTIC_KINDS as readonly string[]).includes(kind)) return null

  const message = readOptionalString(record.message, MAX_MESSAGE_CHARS * 2)
  const stack = readOptionalString(record.stack, MAX_STACK_CHARS * 2)
  const componentStack = readOptionalString(record.componentStack, MAX_STACK_CHARS * 2)
  if (!message && !stack && !componentStack) return null

  const report: RendererDiagnosticReport = {
    kind: kind as RendererDiagnosticKind,
    message: message ?? '未提供错误消息',
  }
  const name = readOptionalString(record.name, MAX_NAME_CHARS * 2)
  if (name) report.name = name
  if (stack) report.stack = stack
  if (componentStack) report.componentStack = componentStack
  const url = readOptionalString(record.url, MAX_URL_CHARS * 2)
  if (url) report.url = url
  const sourceId = readOptionalString(record.sourceId, MAX_URL_CHARS * 2)
  if (sourceId) report.sourceId = sourceId
  const lineNumber = readOptionalFiniteNumber(record.lineNumber)
  if (lineNumber !== undefined) report.lineNumber = lineNumber
  const columnNumber = readOptionalFiniteNumber(record.columnNumber)
  if (columnNumber !== undefined) report.columnNumber = columnNumber
  const occurredAt = readOptionalFiniteNumber(record.occurredAt)
  if (occurredAt !== undefined && occurredAt > 0) report.occurredAt = occurredAt
  return report
}

/**
 * 记录一条渲染进程主动上报的异常（window error / unhandledrejection / React ErrorBoundary）。
 */
export function logRendererDiagnostic(
  report: RendererDiagnosticReport,
  context: { webContentsId?: number } = {},
): void {
  const fields: Record<string, unknown> = {
    message: clipAndRedact(report.message, MAX_MESSAGE_CHARS),
  }
  if (report.name) fields.name = clipAndRedact(report.name, MAX_NAME_CHARS)
  if (report.stack) fields.stack = clipAndRedact(report.stack, MAX_STACK_CHARS)
  if (report.componentStack) fields.componentStack = clipAndRedact(report.componentStack, MAX_STACK_CHARS)
  if (report.url) fields.url = clipAndRedact(report.url, MAX_URL_CHARS)
  if (report.sourceId) fields.sourceId = clipAndRedact(report.sourceId, MAX_URL_CHARS)
  if (report.lineNumber !== undefined) fields.lineNumber = report.lineNumber
  if (report.columnNumber !== undefined) fields.columnNumber = report.columnNumber
  if (report.occurredAt !== undefined) fields.occurredAt = report.occurredAt
  if (context.webContentsId !== undefined) fields.webContentsId = context.webContentsId
  writeLogEntry('renderer', report.kind, fields)
}
