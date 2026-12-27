/**
 * 老 Pi 会话（v1/v2/v3 JSONL）只读兼容适配器。
 *
 * - 绝不原地修改源文件；
 * - 将 Pi 的 session header、message、compaction、custom_message、context_edit、
 *   branch_summary 等条目转换为 Proma v2 SessionTreeEntry 内存视图；
 * - 可按需导出为 Proma v2 单源 JSONL（原子写）。
 */
import { existsSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import type {
  KernelAssistantContentBlock,
  KernelContentBlock,
  KernelImageBlock,
  KernelTextBlock,
  KernelToolResultContentBlock,
  KernelUserContentBlock,
} from '../types/content.ts'
import type { KernelCompactionReason } from '../types/events.ts'
import type { KernelJsonValue } from '../types/json.ts'
import type {
  KernelAssistantMessage,
  KernelCustomMessage,
  KernelMessage,
  KernelStopReason,
  KernelToolResultMessage,
  KernelUserMessage,
} from '../types/message.ts'
import type { KernelUsage } from '../types/usage.ts'
import { isRecord, readSessionFileLines, writeSessionTreeFileAtomic } from './persistence.ts'
import { SessionTreeStore } from './session-tree-store.ts'
import type {
  SessionCompactionEntry,
  SessionContextEditEntry,
  SessionContextEditReplacement,
  SessionForkOrigin,
  SessionMessageEntry,
  SessionSystemEventEntry,
  SessionTreeEntry,
  SessionTreeHeader,
} from './types.ts'

const LEGACY_STOP_REASONS = new Set([
  'pending',
  'stop',
  'length',
  'toolUse',
  'error',
  'aborted',
  'deferred',
])

export interface LegacyPiSessionHeader {
  type: 'session'
  version?: number
  id: string
  timestamp?: string
  cwd?: string
  parentSession?: string
}

export interface LegacyPiSessionReadOptions {
  now?: () => number
}

export interface LegacyExportOptions {
  sessionId?: string
  cwd?: string
  createdAt?: number
  forkedFrom?: SessionForkOrigin
}

export interface LegacyPiSessionView {
  /** 原始 Pi header（只读视图）。 */
  readonly legacyHeader: LegacyPiSessionHeader
  /** 源文件中的 Pi 版本号（缺失按 1 处理）。 */
  readonly legacyVersion: number
  /** 转换后的 Proma v2 内存条目视图（不修改源文件）。 */
  readonly entries: readonly SessionTreeEntry[]
  /** 以原子写导出为 Proma v2 JSONL；返回导出的 store。 */
  exportAsV2(destFilePath: string, options?: LegacyExportOptions): SessionTreeStore
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function toTimestamp(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) {
      return parsed
    }
  }
  return fallback
}

function isStopReason(value: unknown): value is KernelStopReason {
  return typeof value === 'string' && LEGACY_STOP_REASONS.has(value)
}

function normalizeUsage(value: unknown): KernelUsage {
  const record = isRecord(value) ? value : {}
  const cost = isRecord(record.cost) ? record.cost : {}
  const number = (input: unknown): number =>
    typeof input === 'number' && Number.isFinite(input) ? input : 0
  const usage: KernelUsage = {
    input: number(record.input),
    output: number(record.output),
    cacheRead: number(record.cacheRead),
    cacheWrite: number(record.cacheWrite),
    totalTokens: number(record.totalTokens),
    cost: {
      input: number(cost.input),
      output: number(cost.output),
      cacheRead: number(cost.cacheRead),
      cacheWrite: number(cost.cacheWrite),
      total: number(cost.total),
    },
  }
  if (typeof record.cacheWrite1h === 'number') {
    usage.cacheWrite1h = record.cacheWrite1h
  }
  if (typeof record.reasoning === 'number') {
    usage.reasoning = record.reasoning
  }
  if (typeof record.imageOutput === 'number') {
    usage.imageOutput = record.imageOutput
  }
  if (typeof cost.totalFromProvider === 'boolean') {
    usage.cost.totalFromProvider = cost.totalFromProvider
  }
  return usage
}

function normalizeContentBlocks(value: unknown): KernelContentBlock[] {
  if (typeof value === 'string') {
    return [{ type: 'text', text: value }]
  }
  if (!Array.isArray(value)) {
    return []
  }
  const blocks: KernelContentBlock[] = []
  for (const block of value) {
    if (!isRecord(block) || typeof block.type !== 'string') {
      continue
    }
    blocks.push(block as unknown as KernelContentBlock)
  }
  return blocks
}

function toAssistantContent(value: unknown): KernelAssistantContentBlock[] {
  return normalizeContentBlocks(value).filter(
    (block): block is KernelAssistantContentBlock =>
      block.type === 'text' || block.type === 'thinking' || block.type === 'toolCall',
  )
}

function toUserContent(value: unknown): string | KernelUserContentBlock[] {
  if (typeof value === 'string') {
    return value
  }
  const blocks: KernelUserContentBlock[] = []
  for (const block of normalizeContentBlocks(value)) {
    if (block.type === 'text' || block.type === 'image') {
      blocks.push(block as KernelTextBlock | KernelImageBlock)
    }
  }
  return blocks
}

function toToolResultContent(value: unknown): KernelToolResultContentBlock[] {
  const blocks: KernelToolResultContentBlock[] = []
  for (const block of normalizeContentBlocks(value)) {
    if (block.type === 'text' || block.type === 'image') {
      blocks.push(block as KernelTextBlock | KernelImageBlock)
    }
  }
  return blocks
}

function convertAssistantMessage(
  raw: Record<string, unknown>,
  fallbackTimestamp: number,
  uuid: string,
): KernelAssistantMessage {
  const message: KernelAssistantMessage = {
    role: 'assistant',
    content: toAssistantContent(raw.content),
    api: typeof raw.api === 'string' && raw.api.length > 0 ? raw.api : 'legacy',
    provider: typeof raw.provider === 'string' && raw.provider.length > 0 ? raw.provider : 'legacy',
    model: typeof raw.model === 'string' && raw.model.length > 0 ? raw.model : 'legacy',
    usage: normalizeUsage(raw.usage),
    stopReason: isStopReason(raw.stopReason) ? raw.stopReason : 'stop',
    timestamp: toTimestamp(raw.timestamp, fallbackTimestamp),
    uuid,
  }
  if (typeof raw.responseModel === 'string') {
    message.responseModel = raw.responseModel
  }
  if (typeof raw.responseId === 'string') {
    message.responseId = raw.responseId
  }
  if (typeof raw.errorMessage === 'string') {
    message.errorMessage = raw.errorMessage
  }
  if (typeof raw.rawStopReason === 'string') {
    message.rawStopReason = raw.rawStopReason
  }
  if (typeof raw.endTurn === 'boolean') {
    message.endTurn = raw.endTurn
  }
  if (typeof raw.durationMs === 'number') {
    message.durationMs = raw.durationMs
  }
  return message
}

function convertLegacyMessage(
  raw: Record<string, unknown>,
  fallbackTimestamp: number,
  uuid: string,
): KernelMessage {
  const role = typeof raw.role === 'string' ? raw.role : 'custom'
  switch (role) {
    case 'user': {
      const user: KernelUserMessage = {
        role: 'user',
        content: toUserContent(raw.content),
        timestamp: toTimestamp(raw.timestamp, fallbackTimestamp),
        uuid,
      }
      return user
    }
    case 'assistant':
      return convertAssistantMessage(raw, fallbackTimestamp, uuid)
    case 'toolResult': {
      const toolResult: KernelToolResultMessage = {
        role: 'toolResult',
        toolCallId: typeof raw.toolCallId === 'string' ? raw.toolCallId : '',
        toolName: typeof raw.toolName === 'string' ? raw.toolName : '',
        content: toToolResultContent(raw.content),
        isError: raw.isError === true,
        timestamp: toTimestamp(raw.timestamp, fallbackTimestamp),
        uuid,
      }
      if (raw.details !== undefined) {
        toolResult.details = raw.details as KernelJsonValue
      }
      if (isRecord(raw.usage)) {
        toolResult.usage = normalizeUsage(raw.usage)
      }
      if (typeof raw.durationMs === 'number') {
        toolResult.durationMs = raw.durationMs
      }
      return toolResult
    }
    case 'custom': {
      const custom: KernelCustomMessage = {
        role: 'custom',
        customType: typeof raw.customType === 'string' && raw.customType.length > 0
          ? raw.customType
          : 'legacy-custom',
        content: toUserContent(raw.content),
        timestamp: toTimestamp(raw.timestamp, fallbackTimestamp),
        uuid,
      }
      if (typeof raw.display === 'boolean') {
        custom.display = raw.display
      }
      if (raw.details !== undefined) {
        custom.details = raw.details as KernelJsonValue
      }
      return custom
    }
    default: {
      const summarySource = raw.summary ?? raw.content ?? raw.command ?? ''
      const text = typeof summarySource === 'string'
        ? summarySource
        : JSON.stringify(summarySource)
      const custom: KernelCustomMessage = {
        role: 'custom',
        customType: `legacy:${role}`,
        content: text,
        display: false,
        timestamp: toTimestamp(raw.timestamp, fallbackTimestamp),
        uuid,
      }
      return custom
    }
  }
}

function normalizeContextEditReplacement(
  raw: unknown,
): SessionContextEditReplacement | null {
  if (raw === null) {
    return null
  }
  if (!isRecord(raw)) {
    return null
  }
  const content = raw.content
  if (typeof content === 'string') {
    return { content }
  }
  if (Array.isArray(content)) {
    return { content: normalizeContentBlocks(content) }
  }
  return null
}

function normalizeCompactionReason(raw: unknown): KernelCompactionReason {
  if (raw === 'manual' || raw === 'threshold' || raw === 'overflow' || raw === 'tool') {
    return raw
  }
  return 'manual'
}

function validateLegacyHeader(
  value: unknown,
  lineNumber: number,
  filePath: string,
): LegacyPiSessionHeader {
  if (!isRecord(value) || value.type !== 'session') {
    throw new Error(`不是旧版 Pi 会话文件（第 ${lineNumber} 行缺少 session header）：${filePath}`)
  }
  if (value.version !== undefined
    && (typeof value.version !== 'number' || !Number.isInteger(value.version))) {
    throw new Error(`旧版 Pi 会话 header.version 非法（${filePath}）`)
  }
  if (typeof value.id !== 'string' || value.id.length === 0) {
    throw new Error(`旧版 Pi 会话 header 缺少 id（${filePath}）`)
  }
  const header: LegacyPiSessionHeader = {
    type: 'session',
    id: value.id,
    ...(typeof value.version === 'number' ? { version: value.version } : {}),
    ...(typeof value.timestamp === 'string' ? { timestamp: value.timestamp } : {}),
    ...(typeof value.cwd === 'string' ? { cwd: value.cwd } : {}),
    ...(typeof value.parentSession === 'string' ? { parentSession: value.parentSession } : {}),
  }
  return header
}

/** 判断文件是否为旧版 Pi session JSONL（缺失/空/非法文件返回 false）。 */
export function isLegacyPiSessionFile(filePath: string): boolean {
  try {
    if (!existsSync(filePath)) {
      return false
    }
    const raw = readFileSync(filePath, 'utf-8')
    const lines = raw.split(/\r?\n/)
    for (const line of lines) {
      if (line.trim().length === 0) {
        continue
      }
      const parsed: unknown = JSON.parse(line)
      return isRecord(parsed) && parsed.type === 'session'
    }
    return false
  } catch {
    return false
  }
}

function convertLegacyEntries(
  rawEntries: Array<{ lineNumber: number; value: unknown }>,
  headerTimestamp: number,
): SessionTreeEntry[] {
  const entries: SessionTreeEntry[] = []
  let previousId: string | null = null
  let index = 0
  for (const item of rawEntries) {
    index += 1
    if (!isRecord(item.value)) {
      throw new Error(`旧版 Pi 会话第 ${item.lineNumber} 行条目不是 JSON 对象`)
    }
    const raw = item.value
    const rawType = typeof raw.type === 'string'
      ? raw.type
      : (typeof raw.role === 'string' ? 'message' : undefined)
    // v1 无 id/parentId：按线性顺序生成稳定 id；v2/v3 保留原树结构
    const hasId = typeof raw.id === 'string' && raw.id.length > 0
    const id = hasId ? raw.id as string : `legacy-${index}`
    const previousBefore = previousId
    let parentId: string | null
    if (hasId) {
      parentId = typeof raw.parentId === 'string' ? raw.parentId : null
    } else {
      parentId = previousBefore
    }
    previousId = id
    const timestamp = toTimestamp(raw.timestamp, headerTimestamp)
    const uuid = typeof raw.uuid === 'string' && raw.uuid.length > 0
      ? raw.uuid
      : `legacy-msg-${id}`
    const base = { id, parentId, timestamp }

    switch (rawType) {
      case 'message': {
        const rawMessage = isRecord(raw.message) ? raw.message : raw
        const message = convertLegacyMessage(rawMessage, timestamp, uuid)
        const entry: SessionMessageEntry = {
          ...base,
          type: 'message',
          uuid,
          message,
        }
        entries.push(entry)
        break
      }
      case 'custom_message': {
        const message: KernelCustomMessage = {
          role: 'custom',
          customType: typeof raw.customType === 'string' && raw.customType.length > 0
            ? raw.customType
            : 'legacy-custom',
          content: toUserContent(raw.content),
          timestamp,
          uuid,
          ...(typeof raw.display === 'boolean' ? { display: raw.display } : {}),
          ...(raw.details !== undefined ? { details: raw.details as KernelJsonValue } : {}),
        }
        entries.push({
          ...base,
          type: 'message',
          uuid,
          message,
        })
        break
      }
      case 'compaction': {
        const entry: SessionCompactionEntry = {
          ...base,
          type: 'compaction',
          summary: typeof raw.summary === 'string' ? raw.summary : '',
          firstKeptEntryId: typeof raw.firstKeptEntryId === 'string'
            ? raw.firstKeptEntryId
            : (previousBefore ?? id),
          tokensBefore: typeof raw.tokensBefore === 'number' && Number.isFinite(raw.tokensBefore)
            ? raw.tokensBefore
            : 0,
          ...(typeof raw.estimatedTokensAfter === 'number'
            ? { estimatedTokensAfter: raw.estimatedTokensAfter }
            : {}),
          reason: normalizeCompactionReason(raw.reason),
        }
        entries.push(entry)
        break
      }
      case 'context_edit': {
        const entry: SessionContextEditEntry = {
          ...base,
          type: 'context_edit',
          targetId: typeof raw.targetId === 'string' ? raw.targetId : '',
          replacement: normalizeContextEditReplacement(raw.replacement),
          source: raw.source === 'live-compact' || raw.source === 'system'
            ? raw.source
            : 'system',
        }
        entries.push(entry)
        break
      }
      case 'branch_summary': {
        const payload: Record<string, KernelJsonValue> = {
          fromId: typeof raw.fromId === 'string' ? raw.fromId : '',
          summary: typeof raw.summary === 'string' ? raw.summary : '',
        }
        if (raw.details !== undefined) {
          payload.details = raw.details as KernelJsonValue
        }
        const entry: SessionSystemEventEntry = {
          ...base,
          type: 'system_event',
          subtype: 'branch_summary',
          payload,
        }
        entries.push(entry)
        break
      }
      case 'custom':
      case 'label':
      case 'session_info':
      case 'thinking_level_change':
      case 'model_change':
      case 'usage': {
        const entry: SessionSystemEventEntry = {
          ...base,
          type: 'system_event',
          subtype: rawType,
          payload: raw as unknown as KernelJsonValue,
        }
        entries.push(entry)
        break
      }
      default: {
        const entry: SessionSystemEventEntry = {
          ...base,
          type: 'system_event',
          subtype: rawType ?? 'unknown',
          payload: raw as unknown as KernelJsonValue,
        }
        entries.push(entry)
        break
      }
    }
  }

  // 导出前修正旧文件中可能悬空的 parentId，避免 v2 store.open 拒绝
  const ids = new Set(entries.map((entry) => entry.id))
  for (const entry of entries) {
    if (entry.parentId !== null && !ids.has(entry.parentId)) {
      entry.parentId = null
    }
  }
  return entries
}

/** 只读解析旧版 Pi 会话为 v2 内存视图；不修改源文件。 */
export function readLegacyPiSession(
  filePath: string,
  options: LegacyPiSessionReadOptions = {},
): LegacyPiSessionView {
  const rawLines = readSessionFileLines(filePath)
  if (rawLines.length === 0) {
    throw new Error(`旧版 Pi 会话文件为空或缺少 session header：${filePath}`)
  }
  const [headerLine] = rawLines
  if (!headerLine) {
    throw new Error(`旧版 Pi 会话文件为空或缺少 session header：${filePath}`)
  }
  const legacyHeader = validateLegacyHeader(headerLine.value, headerLine.lineNumber, filePath)
  const legacyVersion = legacyHeader.version ?? 1
  if (![1, 2, 3].includes(legacyVersion)) {
    throw new Error(`不支持的旧版 Pi 会话版本：${String(legacyVersion)}（${filePath}）`)
  }
  const now = options.now ?? (() => Date.now())
  const headerTimestamp = toTimestamp(legacyHeader.timestamp, now())
  const entries = convertLegacyEntries(rawLines.slice(1), headerTimestamp)

  const exportAsV2 = (
    destFilePath: string,
    exportOptions: LegacyExportOptions = {},
  ): SessionTreeStore => {
    const header: SessionTreeHeader = {
      type: 'header',
      version: 2,
      sessionId: exportOptions.sessionId ?? legacyHeader.id ?? randomUUID(),
      cwd: exportOptions.cwd ?? legacyHeader.cwd ?? process.cwd(),
      createdAt: exportOptions.createdAt ?? headerTimestamp,
      ...(exportOptions.forkedFrom
        ? { forkedFrom: { ...exportOptions.forkedFrom } }
        : {}),
    }
    writeSessionTreeFileAtomic(destFilePath, header, entries)
    return SessionTreeStore.open(destFilePath)
  }

  return {
    legacyHeader,
    legacyVersion,
    entries,
    exportAsV2,
  }
}

/** 便捷函数：把旧 Pi 会话直接导出为 Proma v2 JSONL。 */
export function exportLegacyPiSessionAsV2(
  sourceFilePath: string,
  destFilePath: string,
  options: LegacyExportOptions = {},
): SessionTreeStore {
  return readLegacyPiSession(sourceFilePath).exportAsV2(destFilePath, options)
}

/** 读取失败时给出中文诊断（供 UI 展示）。 */
export function describeLegacyPiReadError(error: unknown): string {
  return error instanceof Error ? errorMessage(error) : String(error)
}
