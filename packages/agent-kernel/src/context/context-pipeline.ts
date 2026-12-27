/**
 * ContextPipeline：把 SessionTreeStore 投影转换为最终 KernelContext，并挂载可注入宿主钩子。
 *
 * 请求构建顺序（确定性）：
 * 1. store.buildProjection() 得到投影消息；
 * 2. 将内核自注入的恢复类 custom 消息转换为模型可见 user 消息；
 * 3. sanitizeImages；
 * 4. injectPersonaPrimer；
 * 5. projectInstructionHook；
 * 6. payloadTransformers 供请求 payload 链式改写。
 * liveCompactHook 在回合结束由 KernelSession 调用（runLiveCompact），可写 context_edit。
 */
import type { Model, Api } from '@earendil-works/pi-ai'
import type { KernelPayloadHook, KernelStreamOptions } from '../types/gateway.ts'
import type { KernelContext, KernelMessage } from '../types/message.ts'
import type { KernelToolSpec } from '../types/tool.ts'
import type { KernelAssistantMessage } from '../types/message.ts'
import type { SessionTreeStore } from '../session/session-tree-store.ts'
import type { SessionContextEditEntry, SessionProjection } from '../session/types.ts'
import { classifyRecoveryMessage } from './output-recovery.ts'

export interface PipelineHostContext {
  store?: SessionTreeStore
  cwd?: string
  turn?: number
  signal?: AbortSignal
  projection?: SessionProjection
}

export type SanitizeImagesHook = (
  messages: readonly KernelMessage[],
  context: PipelineHostContext,
) => readonly KernelMessage[] | void | Promise<readonly KernelMessage[] | void>

export interface SystemContextOverride {
  systemPrompt?: string
  messages?: readonly KernelMessage[]
}

export interface SystemContextHookInput {
  systemPrompt?: string
  messages: readonly KernelMessage[]
}

export type InjectPersonaPrimerHook = (
  input: SystemContextHookInput,
  context: PipelineHostContext,
) => SystemContextOverride | void | Promise<SystemContextOverride | void>

export type ProjectInstructionHook = (
  input: SystemContextHookInput,
  context: PipelineHostContext,
) => SystemContextOverride | void | Promise<SystemContextOverride | void>

export interface LiveCompactHookInput {
  store: SessionTreeStore
  projection: SessionProjection
  turn?: number
  assistantMessage?: KernelAssistantMessage
  signal?: AbortSignal
}

export type LiveCompactHook = (
  input: LiveCompactHookInput,
) => void | { edited?: number } | Promise<void | { edited?: number }>

export interface ContextPipelineHooks {
  sanitizeImages?: SanitizeImagesHook
  injectPersonaPrimer?: InjectPersonaPrimerHook
  projectInstructionHook?: ProjectInstructionHook
  liveCompactHook?: LiveCompactHook
  payloadTransformers?: readonly KernelPayloadHook[]
}

export interface ContextPipelineOptions extends ContextPipelineHooks {
  systemPrompt?: string
  /** 也可用 hooks 对象统一传入；同名字段以 hooks 为准。 */
  hooks?: ContextPipelineHooks
}

export interface BuildContextInput {
  store: SessionTreeStore
  leafId?: string | null
  turn?: number
  tools?: readonly KernelToolSpec[]
  signal?: AbortSignal
}

export interface BuiltContext {
  context: KernelContext
  projection: SessionProjection
}

export interface LiveCompactRunResult {
  editedCount: number
  entries: SessionContextEditEntry[]
}

/** 把内核自注入 custom 消息（输出恢复等）转换为模型可见 user 消息。 */
export function convertSelfInjectedMessages(
  messages: readonly KernelMessage[],
): KernelMessage[] {
  const converted: KernelMessage[] = []
  for (const message of messages) {
    if (message.role !== 'custom') {
      converted.push(message)
      continue
    }
    const recoveryKind = classifyRecoveryMessage(message)
    if (recoveryKind) {
      converted.push({
        role: 'user',
        content: message.content,
        timestamp: message.timestamp,
        ...(message.uuid !== undefined ? { uuid: message.uuid } : {}),
      })
      continue
    }
    converted.push(message)
  }
  return converted
}

export class ContextPipeline {
  private readonly baseSystemPrompt?: string
  private readonly hooks: ContextPipelineHooks

  constructor(options: ContextPipelineOptions = {}) {
    this.baseSystemPrompt = options.systemPrompt
    const flat: ContextPipelineHooks = {
      ...(options.sanitizeImages ? { sanitizeImages: options.sanitizeImages } : {}),
      ...(options.injectPersonaPrimer ? { injectPersonaPrimer: options.injectPersonaPrimer } : {}),
      ...(options.projectInstructionHook
        ? { projectInstructionHook: options.projectInstructionHook }
        : {}),
      ...(options.liveCompactHook ? { liveCompactHook: options.liveCompactHook } : {}),
      ...(options.payloadTransformers
        ? { payloadTransformers: options.payloadTransformers }
        : {}),
    }
    this.hooks = { ...flat, ...(options.hooks ?? {}) }
  }

  get payloadTransformers(): readonly KernelPayloadHook[] {
    return this.hooks.payloadTransformers ?? []
  }

  /** 组装最终请求上下文（不修改 store）。 */
  async build(input: BuildContextInput): Promise<BuiltContext> {
    const projection = input.store.buildProjection(input.leafId)
    let messages: KernelMessage[] = convertSelfInjectedMessages(projection.messages)
    let systemPrompt = this.baseSystemPrompt
    const hostContext: PipelineHostContext = {
      store: input.store,
      cwd: input.store.getHeader().cwd,
      ...(input.turn !== undefined ? { turn: input.turn } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      projection,
    }

    if (this.hooks.sanitizeImages) {
      const sanitized = await this.hooks.sanitizeImages(messages, hostContext)
      if (sanitized) {
        messages = [...sanitized]
      }
    }

    if (this.hooks.injectPersonaPrimer) {
      const override = await this.hooks.injectPersonaPrimer(
        { ...(systemPrompt !== undefined ? { systemPrompt } : {}), messages },
        hostContext,
      )
      if (override) {
        if (override.systemPrompt !== undefined) {
          systemPrompt = override.systemPrompt
        }
        if (override.messages !== undefined) {
          messages = [...override.messages]
        }
      }
    }

    if (this.hooks.projectInstructionHook) {
      const override = await this.hooks.projectInstructionHook(
        { ...(systemPrompt !== undefined ? { systemPrompt } : {}), messages },
        hostContext,
      )
      if (override) {
        if (override.systemPrompt !== undefined) {
          systemPrompt = override.systemPrompt
        }
        if (override.messages !== undefined) {
          messages = [...override.messages]
        }
      }
    }

    const tools = input.tools ? [...input.tools] : undefined
    const context: KernelContext = {
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      messages,
      ...(tools && tools.length > 0 ? { tools } : {}),
    }
    return { context, projection }
  }

  /** 回合结束后执行 liveCompactHook，返回本次新增的 context_edit 条目。 */
  async runLiveCompact(input: LiveCompactHookInput): Promise<LiveCompactRunResult> {
    const hook = this.hooks.liveCompactHook
    if (!hook) {
      return { editedCount: 0, entries: [] }
    }
    const before = input.store.getEntries()
    const beforeIds = new Set(before.map((entry) => entry.id))
    await hook(input)
    const after = input.store.getEntries()
    const newEntries = after.filter((entry): entry is SessionContextEditEntry => (
      entry.type === 'context_edit' && !beforeIds.has(entry.id)
    ))
    return { editedCount: newEntries.length, entries: newEntries }
  }

  /** 依次执行全部 payloadTransformers；返回 undefined 的转换器保持当前 payload。 */
  async transformPayload(payload: unknown, model: Model<Api>): Promise<unknown> {
    let current = payload
    for (const transformer of this.payloadTransformers) {
      const next = await transformer(current, model)
      if (next !== undefined) {
        current = next
      }
    }
    return current
  }

  /** 把 payloadTransformers 与基础 onPayload 组合为网关可用的单一钩子。 */
  composePayloadHook(
    base?: KernelStreamOptions['onPayload'],
  ): KernelPayloadHook | undefined {
    const transformers = this.payloadTransformers
    if (transformers.length === 0) {
      return base
    }
    if (!base && transformers.length === 1) {
      const single = transformers[0]
      return single
        ? (payload, model) => single(payload, model)
        : undefined
    }
    return async (payload, model) => {
      let current = payload
      if (base) {
        const baseNext = await base(current, model)
        if (baseNext !== undefined) {
          current = baseNext
        }
      }
      for (const transformer of transformers) {
        const next = await transformer(current, model)
        if (next !== undefined) {
          current = next
        }
      }
      return current
    }
  }
}
