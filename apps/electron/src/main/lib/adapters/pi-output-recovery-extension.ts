/**
 * 独立的输出触顶恢复扩展（PORTING #47）。
 *
 * 从 `pi-live-compact-extension.ts` 完整抽离：
 * - 不依赖 Live Compact 是否开启或冻结，始终作为独立 Pi inline extension 挂载；
 * - 与 Pi 原生 `isRecoverableLength` / `isContextOverflow` 严格互补（两者均要求 `usage.output < maxTokens`，
 *   本扩展仅在 `usage.output >= maxTokens` 且无 toolCall、无排队用户输入、未 abort 时介入）；
 * - 同一 agent run 内最多两段式注入（`output-recovery` → 仅纯 thinking 时 `output-recovery-final`），
 *   第三次达到上限只记录事件，不再 continue。
 */

import type { AssistantMessage } from '@earendil-works/pi-ai'
import type {
  CustomMessageEntryDraft,
  ExtensionAPI,
  ExtensionContext,
  ProjectedSessionEntry,
  TurnEndEvent,
} from '@earendil-works/pi-coding-agent'
import {
  buildSelfInjectedDetails,
  classifyCustomMessage,
  OUTPUT_RECOVERY_CUSTOM_TYPE,
  OUTPUT_RECOVERY_FINAL_CUSTOM_TYPE,
  OUTPUT_RECOVERY_FINAL_INSTRUCTION,
  OUTPUT_RECOVERY_INSTRUCTION,
} from './live-compact-boundary'
import { appendLiveCompactEvent } from '../live-compact-events'

export const MAX_OUTPUT_RECOVERIES = 2

export interface OutputRecoveryExtensionOptions {
  sessionId?: string
  eventsPath?: string
  now?: () => number
  onEvent?: (event: string, fields: Record<string, string | number | boolean | undefined>) => void
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function contentBlocks(message: unknown): unknown[] {
  const content = asRecord(message)?.content
  return Array.isArray(content) ? content : []
}

function hasToolCalls(message: unknown): boolean {
  return contentBlocks(message).some((block) => {
    const rec = asRecord(block)
    return rec?.type === 'toolCall' && typeof rec.id === 'string'
  })
}

function isFinitePositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function isThinkingOnly(message: unknown): boolean {
  const blocks = contentBlocks(message)
  if (blocks.length === 0) return true
  return blocks.every((block) => asRecord(block)?.type === 'thinking')
}

function hasPendingUserInput(event: TurnEndEvent, ctx: ExtensionContext): boolean {
  if (Array.isArray(event.context.pendingMessages)) {
    const userPending = event.context.pendingMessages.some((message) => asRecord(message)?.role === 'user')
    if (userPending) return true
  }
  try {
    return ctx.hasPendingMessages()
  } catch {
    return true
  }
}

function resolveMessageMaxTokens(ctx: ExtensionContext, message: AssistantMessage): number | null {
  const provider = message.provider
  const modelId = message.model
  if (typeof provider !== 'string' || provider.length === 0) return null
  if (typeof modelId !== 'string' || modelId.length === 0) return null

  const current = ctx.model
  if (current && (current.provider !== provider || current.id !== modelId)) {
    return null
  }
  if (current && isFinitePositive(current.maxTokens)) return current.maxTokens
  try {
    for (const listed of ctx.modelRegistry.getAll()) {
      if (listed.provider !== provider || listed.id !== modelId) continue
      if (isFinitePositive(listed.maxTokens)) return listed.maxTokens
    }
  } catch {
    return null
  }
  return null
}

function isOutputRecoveryEntry(item: ProjectedSessionEntry): boolean {
  if (classifyCustomMessage(item) !== 'self') return false
  const customType = asRecord(item.sourceEntry)?.customType
  return customType === OUTPUT_RECOVERY_CUSTOM_TYPE || customType === OUTPUT_RECOVERY_FINAL_CUSTOM_TYPE
}

function inputSinceRecoveryReason(event: TurnEndEvent): string | null {
  if (event.toolResults.length > 0) return 'tool_results'
  const projected = event.context.contextEntries
  let markerIndex = -1
  for (let index = projected.length - 1; index >= 0; index -= 1) {
    const item = projected[index]
    if (!item || !isOutputRecoveryEntry(item)) continue
    markerIndex = index
    break
  }
  if (markerIndex < 0) return 'marker_missing'
  for (let index = markerIndex + 1; index < projected.length; index += 1) {
    const item = projected[index]
    if (!item) continue
    if (asRecord(item.messages[0])?.role === 'assistant') continue
    return 'user_input'
  }
  return null
}

/**
 * 创建独立于 Live Compact 的输出触顶恢复扩展。
 */
export function createOutputRecoveryExtension(
  options: OutputRecoveryExtensionOptions = {},
): (pi: ExtensionAPI) => void {
  const now = options.now ?? (() => Date.now())
  const emit = (event: string, fields: Record<string, string | number | boolean | undefined> = {}): void => {
    options.onEvent?.(event, fields)
    const record = {
      event,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      ...fields,
    }
    console.log('[output-recovery] ' + JSON.stringify(record))
    if (!options.eventsPath) return
    appendLiveCompactEvent(options.eventsPath, {
      at: new Date(now()).toISOString(),
      sessionId: options.sessionId ?? 'output-recovery',
      ...record,
    })
  }

  return (pi: ExtensionAPI) => {
    let outputRecoveries = 0

    pi.on('agent_start', () => {
      outputRecoveries = 0
    })

    pi.on('turn_end', (event: TurnEndEvent, ctx: ExtensionContext) => {
      if (event.outcome !== 'completed') return undefined
      const message = event.message
      if (message.role !== 'assistant' || message.stopReason !== 'length') return undefined

      const skip = (detail: string, fields: Record<string, string | number | boolean | undefined> = {}): undefined => {
        emit('skip', { reason: 'length_stop', detail, ...fields })
        return undefined
      }

      if (ctx.signal?.aborted) return skip('aborted')
      if (hasToolCalls(message)) return skip('tool_calls')
      if (hasPendingUserInput(event, ctx)) return skip('pending_input')

      const outputTokens = asRecord(message.usage)?.output
      if (typeof outputTokens !== 'number' || !Number.isFinite(outputTokens)) {
        return skip('usage_unknown')
      }
      if (outputTokens <= 0) {
        return skip('output_zero_overflow', { outputTokens })
      }
      const maxTokens = resolveMessageMaxTokens(ctx, message)
      if (maxTokens === null) return skip('model_unknown', { outputTokens })
      if (outputTokens < maxTokens) {
        return skip('output_below_max', { outputTokens, maxTokens })
      }

      const attempt = outputRecoveries
      if (attempt >= MAX_OUTPUT_RECOVERIES) {
        emit('output_recovery_cap', { attempt, outputTokens, maxTokens })
        return skip('recovery_cap', { attempt, outputTokens, maxTokens })
      }
      if (attempt > 0 && !isThinkingOnly(message)) {
        return skip('recovery_final_shape', { attempt, outputTokens, maxTokens })
      }
      if (attempt > 0) {
        const interrupted = inputSinceRecoveryReason(event)
        if (interrupted !== null) {
          return skip('recovery_final_interrupted', { attempt, interrupted })
        }
      }

      const kind = attempt === 0 ? 'output-recovery' : 'output-recovery-final'
      const recovery: CustomMessageEntryDraft = {
        type: 'custom_message',
        customType: kind === 'output-recovery' ? OUTPUT_RECOVERY_CUSTOM_TYPE : OUTPUT_RECOVERY_FINAL_CUSTOM_TYPE,
        content: kind === 'output-recovery' ? OUTPUT_RECOVERY_INSTRUCTION : OUTPUT_RECOVERY_FINAL_INSTRUCTION,
        display: false,
        details: buildSelfInjectedDetails(kind),
      }
      outputRecoveries += 1
      emit('output_recovery', { attempt: attempt + 1, outputTokens, maxTokens, kind })
      return { entries: [recovery], continue: true }
    })
  }
}
