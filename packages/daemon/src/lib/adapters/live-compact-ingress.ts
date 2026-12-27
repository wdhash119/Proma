/**
 * Live Compact L1 层：入站大工具结果动态预归档（单核统一版）。
 *
 * 直接复用 `@proma/live-compact` 的唯一 Penro 策略核：
 * `PolicyController`、`resolvePriceRates`、`computeBashIngressThreshold`、
 * `shouldOffloadMeasuredIngress`、`measuredPreviewFloorBase`。
 * - 命中时先把原文原子写入 `LiveCompactRecallStore`（命名空间 `ingress:<toolCallId>`）；
 * - 写入成功才将文本块替换为结构化/诊断预览 + 分页回读提示；非文本块（如图片）原样保留；
 * - 任何写入失败、冲突、超容或预览不比原文小时一律 fail-open 原样返回。
 */

import type { ImageContent, TextContent } from '@earendil-works/pi-ai'
import {
  computeBashIngressThreshold,
  measuredPreviewFloorBase,
  POLICY_PRIORS,
  resolvePriceRates,
  safeSliceEnd,
  safeSliceStart,
  shouldOffloadMeasuredIngress,
  type PolicyController,
} from '@proma/live-compact'
import type { LiveCompactRecallStore } from './live-compact-recall-store'

export const INGRESS_PREVIEW_HEADER = '[Live Compact · 入站预览]'

/** 从入站预览帧里提取 ingress 存档 ref；非预览或帧损坏时返回 undefined。 */
export function extractIngressRef(text: string): string | undefined {
  if (!text.trimStart().startsWith(INGRESS_PREVIEW_HEADER)) return undefined
  const match = text.match(/\[原文存档: (ingress:[^\s|\]]+)/)
  return match?.[1]
}

const EXCLUDED_TOOLS = new Set([
  'spine_recall',
  'edit',
  'write',
  'todo_write',
])

const READ_TOOLS = new Set([
  'read',
  'read_file',
  'view',
  'fs_read',
])

const PRESSURE_TOOLS = new Set([
  'bash',
  'powershell',
  'grep',
  'find',
  'ls',
  'glob',
  'fs_search',
])

const DIAGNOSTIC_PATTERN = /error\b|exception\b|\b(?:fail(?:ed)?|fatal|panic:|traceback|TS\d+|HTTP [45]\d\d)|错误|失败|异常/i
const LARGE_FAST_PATH_CHARS = 200_000

/**
 * 兼容 Pi 1.11+ `structuredContent` 载荷检查（对齐 `penro-ingress.js`）。
 */
export function allowStructuredContent(toolName: string, structuredContent: unknown): boolean {
  if (structuredContent === undefined) return true
  if (toolName === 'read') return typeof structuredContent === 'string'
  if (toolName === 'bash' || toolName === 'powershell') {
    return (
      typeof structuredContent === 'object'
      && structuredContent !== null
      && !Array.isArray(structuredContent)
      && typeof (structuredContent as Record<string, unknown>).output === 'string'
    )
  }
  return false
}

export interface IngressOffloadInput {
  toolCallId: string
  toolName: string
  parentToolCallId?: string
  args: Record<string, unknown> | undefined
  content: (TextContent | ImageContent)[]
  structuredContent?: unknown
  details?: Record<string, unknown>
  isError: boolean
  enabled: boolean
  isCacheCold?: boolean
  latestTokens: number
  modelId?: string
  modelCost?: {
    input?: number
    output?: number
    cacheRead?: number
    cacheWrite?: number
  }
  sidecarPath?: string | null
  appendOnlyGuarded?: boolean
  penroPreset?: 'latest' | 'paper-v1' | 'experimental'
  compactionRoomTokens?: number
  policy: PolicyController
  store: LiveCompactRecallStore
  estimateTokens: (text: string) => number
}

export type IngressOffloadResult =
  | {
      offloaded: true
      ref: string
      content: (TextContent | ImageContent)[]
      structuredContent?: unknown
      originalTokens: number
      previewTokens: number
      savedTokens: number
      thresholdTokens: number
      qOffload: number
      reason?: 'append-only-pressure'
    }
  | {
      offloaded: false
      reason:
        | 'disabled'
        | 'excluded_tool'
        | 'invalid_call_id'
        | 'nested_call'
        | 'structured_content'
        | 'touches_sidecar'
        | 'no_text'
        | 'malformed_utf16'
        | 'below_threshold'
        | 'preview_not_smaller'
        | 'negative_ev'
        | 'store_failed'
    }

function isExcludedTool(toolName: string): boolean {
  if (EXCLUDED_TOOLS.has(toolName)) return true
  if (toolName.startsWith('mcp__planning__')) return true
  return false
}

function touchesSidecar(args: Record<string, unknown> | undefined, sidecarPath: string | null | undefined): boolean {
  if (!args) return false
  let serialized = ''
  try {
    serialized = JSON.stringify(args).replaceAll('\\\\', '/').toLowerCase()
  } catch {
    return false
  }
  if (serialized.includes('.spine.jsonl') || serialized.includes('spine-recall-')) {
    return true
  }
  if (sidecarPath) {
    const normalizedSidecar = sidecarPath.replaceAll('\\', '/').toLowerCase()
    if (serialized.includes(normalizedSidecar)) return true
  }
  return false
}

function isPressureCandidate(input: IngressOffloadInput): boolean {
  if (!PRESSURE_TOOLS.has(input.toolName)) return false
  if (input.content.length !== 1 || input.content[0]?.type !== 'text') return false
  if (input.isError !== false) return false
  const details = input.details
  if (details?.timedOut || details?.aborted || details?.error) return false
  const exitCode = details?.exitCode ?? details?.exit_code ?? 0
  return exitCode === 0
}

function safeSliceRange(text: string, start: number, end: number): string {
  const fromStart = Math.max(0, start)
  const toEnd = Math.max(fromStart, end)
  if (fromStart >= text.length) return ''
  const suffix = safeSliceEnd(text, text.length - fromStart)
  const shift = text.length - suffix.length
  return safeSliceStart(suffix, Math.max(0, toEnd - shift))
}

function buildStructuredPreview(text: string, lines: string[]): string | undefined {
  if (!/^\s*[[{]/.test(text)) return undefined
  const sample = (value: unknown): string => {
    try {
      return safeSliceStart(JSON.stringify(value), 500)
    } catch {
      return ''
    }
  }
  const keys = (value: Record<string, unknown>): string =>
    safeSliceStart(Object.keys(value).slice(0, 32).join(', '), 500)

  try {
    const parsed: unknown = JSON.parse(text)
    if (Array.isArray(parsed)) {
      if (parsed.length === 0) return 'JSON array (0)'
      return `JSON array (${parsed.length})\nFirst: ${sample(parsed[0])}\nLast: ${sample(parsed[parsed.length - 1])}`
    }
    if (typeof parsed === 'object' && parsed !== null) {
      return `JSON object keys: ${keys(parsed as Record<string, unknown>)}\nSample: ${safeSliceStart(text.trimStart(), 1000)}`
    }
  } catch {
    // 非标准 JSON，继续尝试 NDJSON
  }

  const records = lines.filter((line) => line.trim().length > 0)
  if (records.length < 2) return undefined
  try {
    const first = JSON.parse(records[0]!) as unknown
    if (typeof first !== 'object' || first === null || Array.isArray(first)) return undefined
    const edgeCheck = [...records.slice(0, 16), ...records.slice(-16)]
    for (const row of edgeCheck) {
      const trimmed = row.trimStart()
      if (!trimmed.startsWith('{')) return undefined
      JSON.parse(trimmed)
    }
    return `NDJSON (${records.length} records) keys: ${keys(first as Record<string, unknown>)}\nFirst: ${safeSliceStart(records[0]!, 700)}\nLast: ${safeSliceStart(records[records.length - 1]!, 700)}`
  } catch {
    return undefined
  }
}

function buildTextExcerpt(lines: string[]): string {
  const head = safeSliceStart(lines.slice(0, 30).join('\n'), 1500)
  const errIdx = lines.findIndex((line) => DIAGNOSTIC_PATTERN.test(line))
  const parts: string[] = [head]
  if (errIdx >= 0) {
    const line = lines[errIdx] ?? ''
    const matchAt = line.search(DIAGNOSTIC_PATTERN)
    const start = Math.max(0, matchAt - 150)
    parts.push(`[首个诊断 @ L${errIdx + 1}] ${safeSliceRange(line, start, matchAt + 450)}`)
  }
  if (lines.length > 65) {
    parts.push(
      `[已省略 L31–L${lines.length - 35}，边界行可能已截断]`,
      safeSliceEnd(lines.slice(-35).join('\n'), 1750),
    )
  } else {
    const rest = safeSliceEnd(lines.slice(30).join('\n'), 1750)
    if (rest.length > 0) parts.push(rest)
  }
  return parts.join('\n')
}

function buildToolLabel(toolName: string, args: Record<string, unknown> | undefined): string {
  const path = typeof args?.file_path === 'string'
    ? args.file_path
    : typeof args?.path === 'string'
      ? args.path
      : undefined
  const command = typeof args?.command === 'string' ? safeSliceStart(args.command, 80) : undefined
  if (path) return `${toolName} "${path}"`
  if (command) return `${toolName} "${command}"`
  return toolName
}

function resolveCacheWriteMultiplier(cost: IngressOffloadInput['modelCost']): number {
  if (
    cost
    && typeof cost.cacheWrite === 'number'
    && typeof cost.input === 'number'
    && Number.isFinite(cost.cacheWrite)
    && Number.isFinite(cost.input)
    && cost.input > 0
    && cost.cacheWrite > 0
  ) {
    return cost.cacheWrite / cost.input
  }
  return 1
}

/**
 * 尝试对一条工具结果执行 L1 入站动态预归档（使用唯一 Penro 策略核定价）。
 */
export function tryIngressOffload(input: IngressOffloadInput): IngressOffloadResult {
  if (!input.enabled || process.env.SPINE_INGRESS_OFFLOAD === '0') {
    return { offloaded: false, reason: 'disabled' }
  }
  if (!input.toolCallId || input.toolCallId.trim().length === 0) {
    return { offloaded: false, reason: 'invalid_call_id' }
  }
  if (input.parentToolCallId) {
    return { offloaded: false, reason: 'nested_call' }
  }
  if (!allowStructuredContent(input.toolName, input.structuredContent)) {
    return { offloaded: false, reason: 'structured_content' }
  }
  if (isExcludedTool(input.toolName)) {
    return { offloaded: false, reason: 'excluded_tool' }
  }
  if (touchesSidecar(input.args, input.sidecarPath ?? input.store.sidecarPath)) {
    return { offloaded: false, reason: 'touches_sidecar' }
  }

  const textBlocks = input.content.filter((block): block is TextContent => block.type === 'text')
  if (textBlocks.length === 0) {
    return { offloaded: false, reason: 'no_text' }
  }
  const text = textBlocks.map((block) => block.text).join('\n')
  if (text.length === 0) {
    return { offloaded: false, reason: 'no_text' }
  }
  if (!text.isWellFormed()) {
    return { offloaded: false, reason: 'malformed_utf16' }
  }

  const isReadTool = READ_TOOLS.has(input.toolName)
  const rates = resolvePriceRates(input.modelId, undefined, input.modelCost)
  const cw = resolveCacheWriteMultiplier(input.modelCost)
  const carryCalls = input.policy.getCarrySteps()
  const qOffload = input.policy.getOffloadPrior()
  const readCap = POLICY_PRIORS.DEFAULT_READ_HARD_CAP
  const baseThreshold = isReadTool
    ? readCap
    : computeBashIngressThreshold(
        rates,
        cw,
        input.latestTokens,
        carryCalls,
        POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS,
        qOffload,
        readCap,
      )
  const threshold = input.isError
    ? Math.max(POLICY_PRIORS.ERROR_INGRESS_FLOOR_TOKENS, baseThreshold)
    : baseThreshold

  const largeFastPath = text.length > LARGE_FAST_PATH_CHARS
  const penroPreset = input.penroPreset ?? input.policy.settings.preset
  const room = input.compactionRoomTokens ?? 0
  const pressure =
    !largeFastPath
    && input.appendOnlyGuarded === true
    && penroPreset === 'latest'
    && room > 0
    && Math.ceil(text.length / 4) >= room
    && isPressureCandidate(input)
  const floor = pressure
    ? Math.min(threshold, 2 * POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS)
    : threshold

  if (!largeFastPath && Buffer.byteLength(text, 'utf8') * 2 < floor) {
    return { offloaded: false, reason: 'below_threshold' }
  }

  const totalTokens = input.estimateTokens(text)
  if (!largeFastPath && totalTokens <= floor) {
    return { offloaded: false, reason: 'below_threshold' }
  }

  const lines = text.split(/\r?\n/)
  const body = (!input.isError ? buildStructuredPreview(text, lines) : undefined) ?? buildTextExcerpt(lines)
  const ref = `ingress:${input.toolCallId}`
  const frame = (saved: number): string =>
    `${INGRESS_PREVIEW_HEADER}\n${body}\n[原文存档: ${ref} | 共 ${lines.length} 行 / 约 ${totalTokens} tokens（已省约 ${Math.max(0, saved)} tokens）]\n如需查看省略部分，请调用 spine_recall(ref="${ref}", offset=1, limit=160) 或 spine_recall(ref="${ref}", query="...")。`

  const provisionalPreview = frame(totalTokens)
  const provisionalCost = input.estimateTokens(provisionalPreview)
  const savedTokens = totalTokens - provisionalCost
  if (savedTokens <= 0) {
    return { offloaded: false, reason: 'preview_not_smaller' }
  }
  const previewText = frame(savedTokens).toWellFormed()
  const previewTokens = input.estimateTokens(previewText)
  if (previewTokens >= totalTokens) {
    return { offloaded: false, reason: 'preview_not_smaller' }
  }

  const bodyTokens = input.estimateTokens(body)
  const priced = largeFastPath || isReadTool || (
    totalTokens > threshold
    && shouldOffloadMeasuredIngress(
      rates,
      cw,
      input.latestTokens,
      carryCalls,
      totalTokens,
      previewTokens,
      qOffload,
      readCap,
      bodyTokens,
    )
  )
  const pressureAllowed =
    !priced
    && pressure
    && Math.ceil(previewText.length / 4) < room
    && totalTokens >= 2 * measuredPreviewFloorBase(previewTokens, bodyTokens)
  if (!priced && !pressureAllowed) {
    return { offloaded: false, reason: 'negative_ev' }
  }

  const label = buildToolLabel(input.toolName, input.args)
  const putResult = input.store.putMany([{ id: ref, label, text }])
  if (!putResult.ok) {
    return { offloaded: false, reason: 'store_failed' }
  }

  const nonTextBlocks = input.content.filter((block) => block.type !== 'text')
  return {
    offloaded: true,
    ref,
    content: [{ type: 'text', text: previewText }, ...nonTextBlocks],
    ...(input.structuredContent !== undefined ? { structuredContent: input.structuredContent } : {}),
    originalTokens: totalTokens,
    previewTokens,
    savedTokens: totalTokens - previewTokens,
    thresholdTokens: floor,
    qOffload: Number(qOffload.toFixed(4)),
    ...(!priced ? { reason: 'append-only-pressure' as const } : {}),
  }
}
