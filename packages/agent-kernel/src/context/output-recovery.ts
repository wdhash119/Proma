/**
 * OutputRecoveryController：输出触顶（length + usage.output >= maxTokens）恢复决策。
 *
 * 迁移自 pi-output-recovery-extension 的全部语义：
 * - 仅在 stopReason === 'length'、outputTokens >= maxTokens、无 toolCall、
 *   无待处理用户输入、未 abort 时介入；
 * - 同一 run 内最多两段式恢复：output-recovery →（仅纯 thinking 时）output-recovery-final；
 * - 第三次达到上限返回 recovery_cap，不再续跑。
 */
import type { KernelOutputRecoveryKind } from '../types/events.ts'
import type { KernelJsonValue } from '../types/json.ts'
import type { KernelAssistantMessage, KernelCustomMessage, KernelMessage } from '../types/message.ts'
import type { ProjectedSessionEntry } from '../session/types.ts'

export const SELF_INJECTED_PRODUCER = 'proma-live-compact'
export const OUTPUT_RECOVERY_CUSTOM_TYPE = 'live-compact-output-recovery'
export const OUTPUT_RECOVERY_FINAL_CUSTOM_TYPE = 'live-compact-output-recovery-final'
export const SELF_INJECTION_DETAILS_VERSION = 1
export const MAX_OUTPUT_RECOVERIES = 2
/** 续跑触发用内部占位 prompt（不写入会话存储）。 */
export const OUTPUT_RECOVERY_CONTINUATION_TRIGGER = '[output-recovery]'

export const OUTPUT_RECOVERY_INSTRUCTION =
  '【系统恢复】上一条回复因触发输出长度上限被截断，不是正常收尾，内容也不完整。请从已经完成的工作继续原请求：小步推进，每一步之后立刻用工具验证真实结果（读文件、跑测试、看命令输出），不要重复已完成的工作，不要虚构工具调用或测试结果；完成后用简洁语言汇报实际状态。'

export const OUTPUT_RECOVERY_FINAL_INSTRUCTION =
  '【系统恢复·收敛】本次运行已连续两次触顶输出上限。请先立刻做一个能推进任务的小工具调用（读一个文件、列一次目录或跑一条最小命令），拿到真实结果之后再继续；分析过程从简，不要长篇复述已知信息或重述计划。'

export interface SelfInjectedDetails {
  producer: typeof SELF_INJECTED_PRODUCER
  kind: KernelOutputRecoveryKind
  version: typeof SELF_INJECTION_DETAILS_VERSION
}

export function buildSelfInjectedDetails(kind: KernelOutputRecoveryKind): SelfInjectedDetails {
  return {
    producer: SELF_INJECTED_PRODUCER,
    kind,
    version: SELF_INJECTION_DETAILS_VERSION,
  }
}

const SELF_INJECTION_SPECS: Readonly<Record<KernelOutputRecoveryKind, {
  customType: string
  body: string
}>> = {
  'output-recovery': {
    customType: OUTPUT_RECOVERY_CUSTOM_TYPE,
    body: OUTPUT_RECOVERY_INSTRUCTION,
  },
  'output-recovery-final': {
    customType: OUTPUT_RECOVERY_FINAL_CUSTOM_TYPE,
    body: OUTPUT_RECOVERY_FINAL_INSTRUCTION,
  },
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined
  }
  return value as Record<string, unknown>
}

function contentEqualsBody(content: unknown, body: string): boolean {
  if (typeof content === 'string') {
    return content === body
  }
  if (!Array.isArray(content) || content.length !== 1) {
    return false
  }
  const block = asRecord(content[0])
  return block?.type === 'text' && block.text === body
}

function detailsMatch(details: KernelJsonValue | undefined, expected: SelfInjectedDetails): boolean {
  const record = asRecord(details)
  if (!record) {
    return false
  }
  const keys = Object.keys(record).sort()
  if (keys.length !== 3 || keys[0] !== 'kind' || keys[1] !== 'producer' || keys[2] !== 'version') {
    return false
  }
  return record.producer === expected.producer
    && record.kind === expected.kind
    && record.version === expected.version
}

/** 严格识别输出恢复注入消息；任何字段不精确匹配都视为不可信。 */
export function classifyRecoveryMessage(
  message: KernelMessage | undefined,
): KernelOutputRecoveryKind | undefined {
  if (!message || message.role !== 'custom') {
    return undefined
  }
  if (message.display !== false) {
    return undefined
  }
  for (const kind of ['output-recovery', 'output-recovery-final'] as const) {
    const spec = SELF_INJECTION_SPECS[kind]
    if (message.customType !== spec.customType) {
      continue
    }
    if (!contentEqualsBody(message.content, spec.body)) {
      return undefined
    }
    return detailsMatch(message.details, buildSelfInjectedDetails(kind)) ? kind : undefined
  }
  return undefined
}

/** 兼容 live-compact-boundary 语义：分类投影条目是否为本扩展严格识别的注入。 */
export function classifyCustomProjectedEntry(
  item: Pick<ProjectedSessionEntry, 'sourceEntry' | 'messages'>,
): 'self' | 'untrusted' {
  const source = item.sourceEntry
  const message = item.messages[0]
  if (source.type !== 'message' || source.message.role !== 'custom') {
    return 'untrusted'
  }
  const kind = classifyRecoveryMessage(source.message)
  if (!kind || !message || classifyRecoveryMessage(message) !== kind) {
    return 'untrusted'
  }
  return 'self'
}

function isOutputRecoveryEntry(item: ProjectedSessionEntry): boolean {
  return classifyCustomProjectedEntry(item) === 'self'
}

function contentBlocks(message: KernelAssistantMessage): KernelAssistantMessage['content'] {
  return Array.isArray(message.content) ? message.content : []
}

function hasToolCalls(message: KernelAssistantMessage): boolean {
  return contentBlocks(message).some((block) => block.type === 'toolCall' && typeof block.id === 'string')
}

function isThinkingOnly(message: KernelAssistantMessage): boolean {
  const blocks = contentBlocks(message)
  if (blocks.length === 0) {
    return true
  }
  return blocks.every((block) => block.type === 'thinking')
}

function inputSinceRecoveryReason(
  projectedEntries: readonly ProjectedSessionEntry[],
  toolResultsCount: number,
): string | null {
  if (toolResultsCount > 0) {
    return 'tool_results'
  }
  let markerIndex = -1
  for (let index = projectedEntries.length - 1; index >= 0; index--) {
    const item = projectedEntries[index]
    if (item && isOutputRecoveryEntry(item)) {
      markerIndex = index
      break
    }
  }
  if (markerIndex < 0) {
    return 'marker_missing'
  }
  for (let index = markerIndex + 1; index < projectedEntries.length; index++) {
    const item = projectedEntries[index]
    if (!item || item.messages.length === 0) {
      continue
    }
    if (item.messages[0]?.role === 'assistant') {
      continue
    }
    return 'user_input'
  }
  return null
}

export interface OutputRecoveryEvaluateInput {
  message: KernelAssistantMessage | undefined
  /** 当前模型 maxTokens；缺失/非法时判定 model_unknown。 */
  maxTokens: number | null | undefined
  /** 当前会话投影条目（用于检查上次注入后是否有新的非 assistant 输入）。 */
  projectedEntries?: readonly ProjectedSessionEntry[]
  /** 本轮 turn 的工具结果数量（>0 即视为中断）。 */
  toolResultsCount?: number
  /** 是否存在待处理用户输入（队列非空等）。 */
  hasPendingUserInput: boolean
  aborted: boolean
}

export interface OutputRecoveryRecoverDecision {
  action: 'recover'
  kind: KernelOutputRecoveryKind
  message: KernelCustomMessage
  attempt: number
  outputTokens: number
  maxTokens: number
}

export interface OutputRecoverySkipDecision {
  action: 'skip'
  reason: string
  detail?: string
  cap: boolean
  attempt?: number
  outputTokens?: number
  maxTokens?: number
}

export type OutputRecoveryDecision =
  | OutputRecoveryRecoverDecision
  | OutputRecoverySkipDecision

export interface OutputRecoveryControllerOptions {
  now?: () => number
}

export class OutputRecoveryController {
  private recoveries = 0
  private readonly now: () => number

  constructor(options: OutputRecoveryControllerOptions = {}) {
    this.now = options.now ?? (() => Date.now())
  }

  get attempts(): number {
    return this.recoveries
  }

  /** 新的一次用户 run 开始时重置计数。 */
  resetRun(): void {
    this.recoveries = 0
  }

  evaluate(input: OutputRecoveryEvaluateInput): OutputRecoveryDecision {
    const skip = (
      reason: string,
      extra: Partial<Omit<OutputRecoverySkipDecision, 'action' | 'reason' | 'cap'>> & { cap?: boolean } = {},
    ): OutputRecoverySkipDecision => ({
      action: 'skip',
      reason,
      cap: extra.cap ?? false,
      ...(extra.detail !== undefined ? { detail: extra.detail } : {}),
      ...(extra.attempt !== undefined ? { attempt: extra.attempt } : {}),
      ...(extra.outputTokens !== undefined ? { outputTokens: extra.outputTokens } : {}),
      ...(extra.maxTokens !== undefined ? { maxTokens: extra.maxTokens } : {}),
    })

    const message = input.message
    if (!message || message.role !== 'assistant') {
      return skip('no_message')
    }
    if (message.stopReason !== 'length') {
      return skip('not_length')
    }
    if (input.aborted) {
      return skip('aborted')
    }
    if (hasToolCalls(message)) {
      return skip('tool_calls')
    }
    if (input.hasPendingUserInput) {
      return skip('pending_input')
    }
    const outputTokens = message.usage?.output
    if (typeof outputTokens !== 'number' || !Number.isFinite(outputTokens)) {
      return skip('usage_unknown')
    }
    if (outputTokens <= 0) {
      return skip('output_zero_overflow', { outputTokens })
    }
    const maxTokens = input.maxTokens
    if (typeof maxTokens !== 'number' || !Number.isFinite(maxTokens) || maxTokens <= 0) {
      return skip('model_unknown', { outputTokens })
    }
    if (outputTokens < maxTokens) {
      return skip('output_below_max', { outputTokens, maxTokens })
    }

    const attempt = this.recoveries
    if (attempt >= MAX_OUTPUT_RECOVERIES) {
      return skip('recovery_cap', {
        cap: true,
        attempt,
        outputTokens,
        maxTokens,
      })
    }
    if (attempt > 0 && !isThinkingOnly(message)) {
      return skip('recovery_final_shape', { attempt, outputTokens, maxTokens })
    }
    if (attempt > 0) {
      const interrupted = inputSinceRecoveryReason(
        input.projectedEntries ?? [],
        input.toolResultsCount ?? 0,
      )
      if (interrupted !== null) {
        return skip('recovery_final_interrupted', {
          detail: interrupted,
          attempt,
          outputTokens,
          maxTokens,
        })
      }
    }

    const kind: KernelOutputRecoveryKind = attempt === 0 ? 'output-recovery' : 'output-recovery-final'
    const spec = SELF_INJECTION_SPECS[kind]
    this.recoveries += 1
    const recoveryMessage: KernelCustomMessage = {
      role: 'custom',
      customType: spec.customType,
      content: spec.body,
      display: false,
      details: buildSelfInjectedDetails(kind) as unknown as KernelJsonValue,
      timestamp: this.now(),
    }
    return {
      action: 'recover',
      kind,
      message: recoveryMessage,
      attempt: this.recoveries,
      outputTokens,
      maxTokens,
    }
  }
}
