/**
 * 输出触顶恢复与 Pi 原生恢复的互补性（PORTING #47）。
 *
 * 胶层只在 `usage.output >= maxTokens` 时注入，理由是 Pi 自己的两条截断恢复路径都要求
 * `usage.output < maxTokens`。这个理由是整套方案正确性的地基，因此这里**不重复胶层的判定代码**，
 * 而是直接调用 `@earendil-works/pi-ai` 导出的 `isRecoverableLength` / `isContextOverflow`，
 * 对同一批消息形状逐格断言：
 *
 *   本扩展注入  ⇔  isRecoverableLength === false 且 isContextOverflow === false
 *
 * 前提是消息在其它维度上“干净”（无工具调用、无排队输入、未 abort、模型上限可解析、首次恢复），
 * 所以每一格都用一个全新的扩展实例，避免上一格的恢复计数污染下一格。
 */
import { describe, expect, test } from 'bun:test'
import { isContextOverflow, isRecoverableLength } from '@earendil-works/pi-ai'
// 全量跑时的 Bun `mock.module` 跨文件泄漏只覆盖 `electron`、`node:os`、`./proxy-settings-service`
// 与 `@earendil-works/pi-coding-agent` 的顶层 specifier（见仓库内 mock.module 清单），
// `@earendil-works/pi-ai` 没有 mock，因此这两个判定函数在全量与单跑下都是真实实现。
import type { AssistantMessage, Usage } from '@earendil-works/pi-ai'
import type {
  ExtensionAPI,
  ExtensionContext,
  TurnEndEvent,
} from '@earendil-works/pi-coding-agent'
import { createLiveCompactExtension } from './pi-live-compact-extension'
import { computeLiveCompactThresholds } from './live-compact-thresholds'
import * as algorithm from '@proma/live-compact'

const MAX_TOKENS = 100
const CONTEXT_WINDOW = 200000

function usage(input: number, output: number): Usage {
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + output,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

/** 用最小输入构造一条 assistant 收尾消息：恢复判定只读 stopReason / usage / 内容块。 */
function assistantMessage(
  stopReason: AssistantMessage['stopReason'],
  usageValue: Usage,
): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text: 'partial answer' }],
    api: 'anthropic-messages',
    provider: 'probe',
    model: 'probe-model',
    usage: usageValue,
    stopReason,
    timestamp: 0,
  }
}

interface Decision {
  /** 扩展是否返回了注入草案（首个恢复回合）。 */
  injected: boolean
  /** 该消息是否被 Pi 的 recoverable-length 路径接管。 */
  recoverableLength: boolean
  /** 该消息是否被 Pi 的上下文溢出路径接管。 */
  contextOverflow: boolean
}

function decide(message: AssistantMessage): Decision {
  const handlers = new Map<string, (event: TurnEndEvent, ctx: ExtensionContext) => unknown>()
  const api = {
    on(event: string, handler: (event: TurnEndEvent, ctx: ExtensionContext) => unknown) {
      handlers.set(event, handler)
      return () => undefined
    },
    registerTool() {
      return undefined
    },
  } as unknown as ExtensionAPI
  createLiveCompactExtension({
    isEnabled: () => true,
    sessionId: 'complementarity',
    algorithm,
    thresholds: computeLiveCompactThresholds(CONTEXT_WINDOW, {
      minPressureTokens: 1000,
      keepRoundTokens: 500,
      urgentTokens: 2000,
      bigGateTokens: 1000000,
    }),
  })(api)

  const ctx = {
    ui: {},
    mode: 'rpc',
    hasUI: false,
    cwd: process.cwd(),
    sessionManager: { getSessionFile: () => undefined },
    modelRegistry: { getAll: () => [] },
    model: { provider: 'probe', id: 'probe-model', maxTokens: MAX_TOKENS, contextWindow: CONTEXT_WINDOW },
    scopedModels: [],
    isIdle: () => true,
    isProjectTrusted: () => true,
    signal: undefined,
    abort: () => undefined,
    hasPendingMessages: () => false,
    shutdown: () => undefined,
    getContextUsage: () => ({ tokens: 1000, contextWindow: CONTEXT_WINDOW, percent: 0.5 }),
    compact: () => undefined,
    getSystemPrompt: () => '',
  } as unknown as ExtensionContext

  const event: TurnEndEvent = {
    type: 'turn_end',
    turnIndex: 0,
    message,
    toolResults: [],
    messageEntryId: 'a1',
    toolResultEntryIds: [],
    entries: [],
    continue: false,
    outcome: 'completed',
    context: {
      contextEntries: [],
      contextMessages: [],
      llmMessages: [],
      pendingMessages: [],
      canContinue: false,
    },
  }

  const handler = handlers.get('turn_end')
  if (!handler) throw new Error('turn_end handler 未注册')
  const result = handler(event, ctx) as { entries?: unknown[] } | undefined
  return {
    injected: (result?.entries?.length ?? 0) > 0,
    recoverableLength: isRecoverableLength(message, MAX_TOKENS),
    contextOverflow: isContextOverflow(message, CONTEXT_WINDOW),
  }
}

/** 一整轮（含 drain 的重复切段）都不该写进 console 的噪声：本文件只关心恢复判定。 */
const cases: Array<{ name: string; message: AssistantMessage }> = [
  { name: 'output === maxTokens（真正打满）', message: assistantMessage('length', usage(12000, MAX_TOKENS)) },
  { name: 'output > maxTokens（超上限报价）', message: assistantMessage('length', usage(12000, MAX_TOKENS + 40)) },
  { name: 'output < maxTokens 且为正（尾部被截）', message: assistantMessage('length', usage(12000, 40)) },
  { name: 'output === 0 + input ≥ 99% 窗口（上下文溢出）', message: assistantMessage('length', usage(199_000, 0)) },
  { name: 'output === 0 但 input 远小于窗口', message: assistantMessage('length', usage(12000, 0)) },
  { name: 'stop 正常收尾', message: assistantMessage('stop', usage(12000, MAX_TOKENS)) },
]

describe('输出触顶恢复 × Pi 原生恢复：互补性（PORTING #47）', () => {
  test('Given 逐格消息形状 When 比较两侧判定 Then 仅在原生两条恢复都不成立时注入', () => {
    const observed = cases.map((entry) => ({ name: entry.name, ...decide(entry.message) }))

    for (const entry of observed) {
      // 互补性的字面表述：原生两条都不认领时才是胶层的地盘。
      expect({ name: entry.name, nativeSilent: !entry.recoverableLength && !entry.contextOverflow })
        .toEqual({ name: entry.name, nativeSilent: entry.injected || entry.name.startsWith('stop') })
    }

    // 逐格钉死，避免上一条断言被“两边一起错”蒙混过关。
    expect(observed.map((entry) => [entry.name, entry.recoverableLength, entry.contextOverflow, entry.injected])).toEqual([
      ['output === maxTokens（真正打满）', false, false, true],
      ['output > maxTokens（超上限报价）', false, false, true],
      ['output < maxTokens 且为正（尾部被截）', true, false, false],
      // 两条原生判定同时成立：`isRecoverableLength` 只看 output < max，`isContextOverflow`
      // 额外看窗口占比。胶层两种都让位。
      ['output === 0 + input ≥ 99% 窗口（上下文溢出）', true, true, false],
      ['output === 0 但 input 远小于窗口', true, false, false],
      ['stop 正常收尾', false, false, false],
    ])
  })

  test('Given stop 正常收尾 When 两侧都不认领 Then 胶层也不注入（只处理 length）', () => {
    const decision = decide(assistantMessage('stop', usage(12000, MAX_TOKENS)))
    expect(decision.recoverableLength).toBe(false)
    expect(decision.contextOverflow).toBe(false)
    // 唯一一格“两边都不动”的形态：这是 stopReason 守卫的结果，不是互补性的反例。
    expect(decision.injected).toBe(false)
  })
})