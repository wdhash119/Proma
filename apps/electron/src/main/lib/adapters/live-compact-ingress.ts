/**
 * Live Compact L0 层：入站大工具结果动态预归档（MIT 独立重写）。
 *
 * 在工具结果首次进入模型上下文之前（Pi `tool_result` 钩子），
 * 按共享经济核 `LiveCompactEconomics` 判断预期缓存节省是否覆盖回读成本：
 * - 命中时先把原文原子写入 `LiveCompactRecallStore`（命名空间 `ingress:<toolCallId>`）；
 * - 写入成功才将文本块替换为结构化/诊断预览 + 分页回读提示；非文本块（如图片）原样保留；
 * - 任何写入失败、冲突、超容或预览不比原文小时一律 fail-open 原样返回，绝不制造悬空指针。
 */

import type { ImageContent, TextContent } from '@earendil-works/pi-ai'
import {
  computeRateMultipliers,
  ECONOMICS_PRIORS,
  type LiveCompactEconomics,
  resolveModelPriceRates,
} from './live-compact-economics'
import type { LiveCompactRecallStore } from './live-compact-recall-store'

export const INGRESS_PREVIEW_HEADER = '[Live Compact · 入站预览]'

/** 从入站预览帧里提取 ingress 存档 ref；非预览或帧损坏时返回 undefined（调用方回落普通归档）。 */
export function extractIngressRef(text: string): string | undefined {
  if (!text.trimStart().startsWith(INGRESS_PREVIEW_HEADER)) return undefined
  const match = text.match(/\[原文存档: (ingress:[^\s|]+)/)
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

const DIAGNOSTIC_PATTERN = /error\b|exception\b|\b(?:fail(?:ed)?|fatal|panic:|traceback|TS\d+|HTTP [45]\d\d)|错误|失败|异常/i

const LARGE_FAST_PATH_CHARS = 200_000

export interface IngressOffloadInput {
  toolCallId: string
  toolName: string
  args: Record<string, unknown> | undefined
  content: (TextContent | ImageContent)[]
  isError: boolean
  enabled: boolean
  isCacheCold: boolean
  latestTokens: number
  modelId?: string
  modelCost?: {
    input?: number
    output?: number
    cacheRead?: number
    cacheWrite?: number
  }
  sidecarPath?: string | null
  economics: LiveCompactEconomics
  store: LiveCompactRecallStore
  estimateTokens: (text: string) => number
}

export type IngressOffloadResult =
  | {
      offloaded: true
      ref: string
      content: (TextContent | ImageContent)[]
      originalTokens: number
      previewTokens: number
      savedTokens: number
      thresholdTokens: number
      qOffload: number
    }
  | {
      offloaded: false
      reason:
        | 'disabled'
        | 'excluded_tool'
        | 'invalid_call_id'
        | 'touches_sidecar'
        | 'no_text'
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

function buildStructuredPreview(text: string, lines: string[]): string | undefined {
  if (!/^\s*[[{]/.test(text)) return undefined
  const sample = (value: unknown): string => {
    try {
      return JSON.stringify(value).slice(0, 500)
    } catch {
      return ''
    }
  }
  const keys = (value: Record<string, unknown>): string =>
    Object.keys(value).slice(0, 32).join(', ').slice(0, 500)

  try {
    const parsed: unknown = JSON.parse(text)
    if (Array.isArray(parsed)) {
      if (parsed.length === 0) return 'JSON array (0)'
      return `JSON array (${parsed.length})\nFirst: ${sample(parsed[0])}\nLast: ${sample(parsed[parsed.length - 1])}`
    }
    if (typeof parsed === 'object' && parsed !== null) {
      return `JSON object keys: ${keys(parsed as Record<string, unknown>)}\nSample: ${text.trimStart().slice(0, 1000)}`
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
    return `NDJSON (${records.length} records) keys: ${keys(first as Record<string, unknown>)}\nFirst: ${records[0]!.slice(0, 700)}\nLast: ${records[records.length - 1]!.slice(0, 700)}`
  } catch {
    return undefined
  }
}

function buildTextExcerpt(lines: string[]): string {
  const head = lines.slice(0, 30).join('\n').slice(0, 1500)
  const errIdx = lines.findIndex((line) => DIAGNOSTIC_PATTERN.test(line))
  const parts: string[] = [head]
  if (errIdx >= 0) {
    const line = lines[errIdx] ?? ''
    const matchAt = line.search(DIAGNOSTIC_PATTERN)
    const start = Math.max(0, matchAt - 150)
    parts.push(`[首个诊断 @ L${errIdx + 1}] ${line.slice(start, matchAt + 450)}`)
  }
  if (lines.length > 65) {
    parts.push(
      `[已省略 L31–L${lines.length - 35}，边界行可能已截断]`,
      lines.slice(-35).join('\n').slice(-1750),
    )
  } else {
    // ≤65 行时首 30 + 末 35 会重叠：直接取头部之后的剩余行，不声称「已省略」。
    const rest = lines.slice(30).join('\n').slice(-1750)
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
  const command = typeof args?.command === 'string' ? args.command.slice(0, 80) : undefined
  if (path) return `${toolName} "${path}"`
  if (command) return `${toolName} "${command}"`
  return toolName
}

/**
 * 尝试对一条工具结果执行 L0 入站动态预归档。
 */
export function tryIngressOffload(input: IngressOffloadInput): IngressOffloadResult {
  if (!input.enabled || process.env.SPINE_INGRESS_OFFLOAD === '0') {
    return { offloaded: false, reason: 'disabled' }
  }
  if (!input.toolCallId || input.toolCallId.trim().length === 0) {
    return { offloaded: false, reason: 'invalid_call_id' }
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

  const isReadTool = READ_TOOLS.has(input.toolName)
  const rates = resolveModelPriceRates({ modelId: input.modelId, cost: input.modelCost })
  const multipliers = computeRateMultipliers(rates, input.isCacheCold)
  const readCap = ECONOMICS_PRIORS.DEFAULT_READ_HARD_CAP
  const baseThreshold = isReadTool
    ? readCap
    : input.economics.computeIngressThreshold(
        multipliers,
        input.latestTokens,
        ECONOMICS_PRIORS.DEFAULT_PREVIEW_TOKENS,
        readCap,
      )
  const threshold = input.isError
    ? Math.max(ECONOMICS_PRIORS.ERROR_INGRESS_FLOOR_TOKENS, baseThreshold)
    : baseThreshold

  const largeFastPath = text.length > LARGE_FAST_PATH_CHARS
  if (!largeFastPath && Buffer.byteLength(text, 'utf8') * 2 < threshold) {
    return { offloaded: false, reason: 'below_threshold' }
  }

  const totalTokens = input.estimateTokens(text)
  if (!largeFastPath && totalTokens <= threshold) {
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
  const previewText = frame(savedTokens)
  const previewTokens = input.estimateTokens(previewText)
  if (previewTokens >= totalTokens) {
    return { offloaded: false, reason: 'preview_not_smaller' }
  }

  if (!largeFastPath && !isReadTool) {
    const worthwhile = input.economics.shouldOffloadIngress({
      multipliers,
      latestTokens: input.latestTokens,
      totalTokens,
      previewTokens,
      readHardCap: readCap,
    })
    if (!worthwhile) {
      return { offloaded: false, reason: 'negative_ev' }
    }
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
    originalTokens: totalTokens,
    previewTokens,
    savedTokens: totalTokens - previewTokens,
    thresholdTokens: threshold,
    qOffload: Number(input.economics.getOffloadProbability().toFixed(4)),
  }
}
