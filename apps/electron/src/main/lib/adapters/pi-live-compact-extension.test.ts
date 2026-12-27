/**
 * Live Compact P1 精简单核扩展测试。
 *
 * 覆盖：
 * 1. L1 入站预归档（`tool_result`）+ 指针继承（L2 不二次归档）；
 * 2. L2 自适应当前用户任务护栏单 `toolResult` 裁剪（并行工具轮独立评估、图片保留、原子归档失败 fail-open）；
 * 3. L2 投影确认回灌闭环（`context` / `turn_end` 确认后才更新 telemetry 与 Penro 租金）；
 * 4. 官方压缩冷却与 `appendOnlyReason` 守卫（同时拦 L2/L3 与冷缓存预压缩）；
 * 5. L3 阶段折叠（`context` 注入 notice、`spine_recall(action='fold')` 入队、`turn_end` 落地与跨重启 `committedFoldCallIds`）；
 * 6. L4 `session_before_compact`（`deferStaleThreshold` 与 `phantomLengthThreshold`）；
 * 7. Anthropic 次级 `cache_control` 断点注入与 4 断点上限守卫；
 * 8. 冷缓存请求前预压缩控制器。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  ContextEditEntryDraft,
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
  ProjectedSessionEntry,
  TurnEndEvent,
} from '@earendil-works/pi-coding-agent'
import type { LiveCompactSessionState } from '@proma/shared'
import { LOCAL_CUT_MARKER } from '@proma/live-compact'
import {
  createLiveCompactExtension,
  type LiveCompactCutRecord,
  type LiveCompactRuntimeController,
} from './pi-live-compact-extension'
import { LiveCompactRecallStore } from './live-compact-recall-store'
import { INGRESS_PREVIEW_HEADER } from './live-compact-ingress'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempSessionFile(): string {
  const root = mkdtempSync(join(tmpdir(), 'proma-lc-p1-'))
  roots.push(root)
  return join(root, 'session.jsonl')
}

function project(id: string, message: Record<string, unknown>, sourceExtra: Record<string, unknown> = {}): ProjectedSessionEntry {
  return {
    sourceEntry: { id, type: 'message', ...sourceExtra },
    messages: [message],
  } as unknown as ProjectedSessionEntry
}

interface Harness {
  handlers: Map<string, Array<(event: unknown, ctx: unknown) => unknown>>
  tools: Map<string, { execute: (id: string, params: Record<string, unknown>, s: unknown, u: unknown, ctx: ExtensionToolContext) => Promise<{ content: Array<{ type: string; text: string }>; details?: Record<string, unknown> }> }>
  cuts: LiveCompactCutRecord[]
  states: LiveCompactSessionState[]
  controller: () => LiveCompactRuntimeController | undefined
  store: LiveCompactRecallStore
  ctx: (overrides?: Partial<ExtensionContext> & { projected?: ProjectedSessionEntry[]; tokens?: number | null; sessionFile?: string }) => ExtensionContext
}

function createHarness(options: {
  enabled?: () => boolean
  contextWindow?: number
  ingressOffload?: boolean
  stageFold?: boolean
  appendOnlyGuard?: 'auto' | 'on' | 'off'
  frozen?: boolean
  store?: LiveCompactRecallStore
  resumeState?: LiveCompactSessionState
  now?: () => number
} = {}): Harness {
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>()
  const tools = new Map<string, { execute: (id: string, params: Record<string, unknown>, s: unknown, u: unknown, ctx: ExtensionToolContext) => Promise<{ content: Array<{ type: string; text: string }>; details?: Record<string, unknown> }> }>()
  const cuts: LiveCompactCutRecord[] = []
  const states: LiveCompactSessionState[] = []
  let ctrl: LiveCompactRuntimeController | undefined
  const store = options.store ?? new LiveCompactRecallStore()
  const contextWindow = options.contextWindow ?? 200_000

  const api = {
    on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => undefined
    },
    registerTool(def: { name: string; execute: (id: string, params: Record<string, unknown>, s: unknown, u: unknown, ctx: ExtensionToolContext) => Promise<{ content: Array<{ type: string; text: string }>; details?: Record<string, unknown> }> }) {
      tools.set(def.name, def)
    },
  } as unknown as ExtensionAPI

  createLiveCompactExtension({
    isEnabled: options.enabled ?? (() => true),
    frozen: options.frozen,
    sessionId: 'test-session',
    contextWindow,
    ingressOffload: options.ingressOffload,
    stageFold: options.stageFold,
    appendOnlyGuard: options.appendOnlyGuard ?? 'auto',
    recallStore: store,
    resumeState: options.resumeState,
    now: options.now,
    onCut: (record) => cuts.push(record),
    onStateChange: (state) => states.push(state),
    onReady: (c) => { ctrl = c },
  })(api)

  const ctx = (overrides: Partial<ExtensionContext> & { projected?: ProjectedSessionEntry[]; tokens?: number | null; sessionFile?: string } = {}): ExtensionContext => {
    const projected = overrides.projected ?? []
    const tokens = overrides.tokens === undefined ? 60_000 : overrides.tokens
    return {
      ui: {},
      mode: 'rpc',
      hasUI: false,
      cwd: process.cwd(),
      sessionManager: {
        getSessionFile: () => overrides.sessionFile,
        buildSessionProjection: () => ({
          entries: projected,
          messages: projected.flatMap((e) => e.messages),
        }),
      },
      modelRegistry: { getAll: () => [] },
      model: {
        provider: 'test',
        id: 'deepseek-v4.1-flash',
        api: 'openai-completions',
        contextWindow,
        maxTokens: 8192,
        cost: { input: 0.15, cacheRead: 0.003, output: 0.6, cacheWrite: 0.15 },
      },
      scopedModels: [],
      isIdle: () => true,
      isProjectTrusted: () => true,
      signal: undefined,
      abort: () => undefined,
      hasPendingMessages: () => false,
      shutdown: () => undefined,
      getContextUsage: () => (tokens === null ? undefined : { tokens, contextWindow, percent: tokens / contextWindow }),
      compact: () => undefined,
      getSystemPrompt: () => '',
      ...overrides,
    } as unknown as ExtensionContext
  }

  return { handlers, tools, cuts, states, controller: () => ctrl, store, ctx }
}

function makeTurnEnd(projected: ProjectedSessionEntry[], messageEntryId: string, toolResultEntryIds: string[] = [], message?: Record<string, unknown>): TurnEndEvent {
  return {
    type: 'turn_end',
    turnIndex: 1,
    outcome: 'completed',
    message: (message ?? { role: 'assistant', content: [{ type: 'text', text: 'done' }], stopReason: 'stop' }) as never,
    toolResults: [],
    messageEntryId,
    toolResultEntryIds,
    entries: [],
    continue: false,
    context: {
      contextEntries: projected,
      contextMessages: projected.flatMap((e) => e.messages),
      llmMessages: [],
      pendingMessages: [],
      canContinue: false,
    },
  } as TurnEndEvent
}

describe('Live Compact P1 精简单核扩展', () => {
  test('L2 自适应用户任务护栏：只裁已完结任务的合格 toolResult，保留图片并可经 spine_recall 取回', async () => {
    const sessionFile = tempSessionFile()
    const h = createHarness()
    const big = 'payload line with detail\n'.repeat(350)
    const img = { type: 'image' as const, data: 'aW1hZ2U=', mimeType: 'image/png' }
    const projected: ProjectedSessionEntry[] = [
      project('u1', { role: 'user', content: [{ type: 'text', text: 'task 1' }] }),
      project('a1', {
        role: 'assistant',
        stopReason: 'toolUse',
        content: [
          { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'cat log' } },
          { type: 'toolCall', id: 'c2', name: 'read', arguments: { path: 'tiny.ts' } },
        ],
      }),
      project('t1', { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: big }, img] }),
      project('t2', { role: 'toolResult', toolCallId: 'c2', toolName: 'read', content: [{ type: 'text', text: 'short' }] }),
      project('u2', { role: 'user', content: [{ type: 'text', text: 'task 2' }] }),
      project('a2', {
        role: 'assistant',
        stopReason: 'toolUse',
        content: [{ type: 'toolCall', id: 'c3', name: 'bash', arguments: { command: 'active' } }],
      }),
      project('t3', { role: 'toolResult', toolCallId: 'c3', toolName: 'bash', content: [{ type: 'text', text: big }] }),
    ]

    const turnEnd = h.handlers.get('turn_end')?.[0]
    const result = turnEnd?.(makeTurnEnd(projected, 'a2', ['t3']), h.ctx({ projected, sessionFile, tokens: 60_000 })) as { entries?: ContextEditEntryDraft[] } | undefined

    expect(result?.entries).toHaveLength(1)
    const edit = result?.entries?.[0]
    expect(edit?.targetId).toBe('t1')
    const blocks = (edit?.replacement as { content?: Array<{ type: string; text?: string }> })?.content ?? []
    expect(blocks[0]?.type).toBe('image')
    expect(blocks[1]?.type).toBe('text')
    expect(blocks[1]?.text).toContain(LOCAL_CUT_MARKER)
    expect(blocks[1]?.text).toContain('[原文存档: t1]')
    expect(h.cuts).toHaveLength(1)
    expect(h.cuts[0]?.savedTokens).toBeGreaterThan(200)

    // 投影确认闭环：在下次 context 投影确认 t1 确实替换后，telemetry.localCutCount 变为 1。
    const confirmedProjected = projected.map((entry) => (
      entry.sourceEntry.id === 't1'
        ? project('t1', { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: blocks[1]?.text ?? '' }] })
        : entry
    ))
    h.handlers.get('context')?.[0]?.({ messages: [] }, h.ctx({ projected: confirmedProjected, sessionFile, tokens: 55_000 }))
    const lastState = h.states.at(-1)
    expect(lastState?.penro?.telemetry?.localCutCount).toBe(1)
    expect(lastState?.penro?.telemetry?.localCutSaved).toBeGreaterThan(200)

    // spine_recall 可以完整取回 t1 原文。
    const recall = h.tools.get('spine_recall')
    const recalled = await recall?.execute('r1', { ref: 't1', offset: 1, limit: 10 }, undefined, undefined, h.ctx({ sessionFile }) as unknown as ExtensionToolContext)
    expect(recalled?.details?.found).toBe(true)
    expect(recalled?.content[0]?.text).toContain('payload line with detail')
  })

  test('L1 入站预归档后 L2 继承 ingress:<callId> 指针，不重复写入存档', () => {
    const sessionFile = tempSessionFile()
    const h = createHarness({ ingressOffload: true })
    const raw = Array.from({ length: 400 }, (_, i) => `row ${i}: ${'detail '.repeat(20)}`).join('\n')
    const toolResult = h.handlers.get('tool_result')?.[0]
    const offloaded = toolResult?.({
      toolCallId: 'call_ing_1',
      toolName: 'bash',
      input: { command: 'cat big.log' },
      content: [{ type: 'text', text: raw }],
      isError: false,
    }, h.ctx({ sessionFile, tokens: 50_000 })) as { content?: Array<{ type: string; text: string }> } | undefined

    expect(offloaded?.content?.[0]?.text).toContain(INGRESS_PREVIEW_HEADER)
    expect(offloaded?.content?.[0]?.text).toContain('ingress:call_ing_1')

    // 当预览帧自身超过 CHUNK_MIN 被 L2 局部裁剪时，必须继承 ingress:call_ing_1。
    const previewPadded = `${offloaded?.content?.[0]?.text ?? ''}\n${'extra padding line\n'.repeat(300)}`
    const projected: ProjectedSessionEntry[] = [
      project('u1', { role: 'user', content: [{ type: 'text', text: 'old task' }] }),
      project('a1', {
        role: 'assistant',
        stopReason: 'toolUse',
        content: [{ type: 'toolCall', id: 'call_ing_1', name: 'bash', arguments: { command: 'cat big.log' } }],
      }),
      project('t1', { role: 'toolResult', toolCallId: 'call_ing_1', toolName: 'bash', content: [{ type: 'text', text: previewPadded }] }),
      project('u2', { role: 'user', content: [{ type: 'text', text: 'new task' }] }),
      project('a2', { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'ok' }] }),
    ]
    const turnEnd = h.handlers.get('turn_end')?.[0]
    const cut = turnEnd?.(makeTurnEnd(projected, 'a2'), h.ctx({ projected, sessionFile, tokens: 60_000 })) as { entries?: ContextEditEntryDraft[] } | undefined
    expect(cut?.entries).toHaveLength(1)
    expect(h.cuts[0]?.spans[0]?.recallRefs).toEqual(['ingress:call_ing_1'])
    expect(h.store.lookup('t1').reason).toBe('missing')
  })

  test('L2 存档失败时 fail-open 放弃本批草案', () => {
    const store = new LiveCompactRecallStore({ maxSidecarBytes: 64 })
    const h = createHarness({ store })
    const sessionFile = tempSessionFile()
    const big = 'payload line\n'.repeat(400)
    const projected: ProjectedSessionEntry[] = [
      project('u1', { role: 'user', content: [{ type: 'text', text: 't1' }] }),
      project('a1', { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: {} }] }),
      project('t1', { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: big }] }),
      project('u2', { role: 'user', content: [{ type: 'text', text: 't2' }] }),
      project('a2', { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'ok' }] }),
    ]
    const res = h.handlers.get('turn_end')?.[0]?.(makeTurnEnd(projected, 'a2'), h.ctx({ projected, sessionFile, tokens: 60_000 }))
    expect(res).toBeUndefined()
  })

  test('appendOnlyGuard=on 阻止 L2 局部裁剪与 L3 阶段折叠', () => {
    const h = createHarness({ appendOnlyGuard: 'on', stageFold: true })
    const big = 'payload line\n'.repeat(400)
    const projected: ProjectedSessionEntry[] = [
      project('u1', { role: 'user', content: [{ type: 'text', text: 't1' }] }),
      project('a1', { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: {} }] }),
      project('t1', { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: big }] }),
      project('u2', { role: 'user', content: [{ type: 'text', text: 't2' }] }),
      project('a2', { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'ok' }] }),
    ]
    expect(h.handlers.get('context')?.[0]?.({ messages: [] }, h.ctx({ projected, tokens: 60_000 }))).toBeUndefined()
    expect(h.handlers.get('turn_end')?.[0]?.(makeTurnEnd(projected, 'a2'), h.ctx({ projected, tokens: 60_000 }))).toBeUndefined()
  })

  test('L4 session_before_compact 依据持久化 committedFoldCallIds 取消过时 threshold 压缩', () => {
    const h = createHarness({
      resumeState: {
        penro: {
          version: 1,
          committedFoldCallIds: ['fold-call-persisted'],
        },
      },
    })
    const beforeCompact = h.handlers.get('session_before_compact')?.[0]
    const cancelled = beforeCompact?.({
      reason: 'threshold',
      branchEntries: [{
        type: 'message',
        message: {
          role: 'assistant',
          usage: { input: 100 },
          stopReason: 'toolUse',
          content: [{ type: 'toolCall', id: 'fold-call-persisted', name: 'spine_recall', arguments: { action: 'fold' } }],
        },
      }],
    }, h.ctx())
    expect(cancelled).toEqual({ cancel: true })

    // manual / overflow 永远放行。
    const manual = beforeCompact?.({ reason: 'manual', branchEntries: [] }, h.ctx())
    expect(manual).toBeUndefined()
  })

  test('Anthropic 次级 cache_control 断点遵守 4 断点上限', () => {
    const h = createHarness({
      resumeState: { hasActiveRecallHistory: true, lastCompactedFrontierToolCallId: 'c1' },
    })
    const hook = h.handlers.get('before_provider_request')?.[0]
    const anthropicCtx = h.ctx({
      model: { provider: 'anthropic', id: 'claude-sonnet-4-6', api: 'anthropic-messages', contextWindow: 200_000, maxTokens: 8192 },
    } as Partial<ExtensionContext>)

    const payload = {
      system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'u1' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'bash', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'card' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      ],
    }
    const injected = hook?.({ payload }, anthropicCtx) as { messages: Array<{ content: Array<{ cache_control?: unknown }> }> } | undefined
    expect(injected?.messages[2]?.content[0]?.cache_control).toEqual({ type: 'ephemeral' })

    // 已有 4 个断点时不再新增。
    const fullPayload = {
      system: [
        { type: 'text', text: 's1', cache_control: { type: 'ephemeral' } },
        { type: 'text', text: 's2', cache_control: { type: 'ephemeral' } },
        { type: 'text', text: 's3', cache_control: { type: 'ephemeral' } },
        { type: 'text', text: 's4', cache_control: { type: 'ephemeral' } },
      ],
      messages: payload.messages,
    }
    expect(hook?.({ payload: fullPayload }, anthropicCtx)).toBeUndefined()
  })

  test('冷缓存请求前预压缩在闲置超 TTL 时执行局部裁剪', async () => {
    let clock = 1_000_000
    const h = createHarness({
      now: () => clock,
      resumeState: { lastLlmActivityAt: clock - 10 * 60 * 1000, lastHostTokens: 60_000 },
    })
    const big = 'payload line\n'.repeat(400)
    const projected: ProjectedSessionEntry[] = [
      project('u1', { role: 'user', content: [{ type: 'text', text: 'done' }] }),
      project('a1', { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: {} }] }),
      project('t1', { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: big }] }),
      project('u2', { role: 'user', content: [{ type: 'text', text: 'next' }] }),
    ]
    const edits: Array<{ targetId: string; replacement: unknown }> = []
    const ok = await h.controller()?.runColdCachePreCompaction({
      sessionManager: {
        getSessionFile: () => undefined,
        buildSessionProjection: () => ({ entries: projected, messages: projected.flatMap((e) => e.messages) }),
        buildSessionContext: () => ({ messages: projected.flatMap((e) => e.messages) }),
        appendContextEdit: (targetId, replacement) => edits.push({ targetId, replacement }),
      },
      agent: { state: { messages: [] } },
      model: { provider: 'test', id: 'deepseek-v4.1-flash', api: 'openai-completions', contextWindow: 200_000 } as never,
    })
    expect(ok).toBe(true)
    expect(edits).toHaveLength(1)
    expect(edits[0]?.targetId).toBe('t1')
  })

  test('Freeze 状态下暂停新增压缩但 spine_recall 仍可读取存档', async () => {
    const store = new LiveCompactRecallStore()
    store.putMany([{ id: 'saved-1', label: 'old output', text: 'original fact 42' }])
    const h = createHarness({ frozen: true, store })
    const big = 'payload line\n'.repeat(400)
    const projected: ProjectedSessionEntry[] = [
      project('u1', { role: 'user', content: [{ type: 'text', text: 'done' }] }),
      project('a1', { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: {} }] }),
      project('t1', { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: big }] }),
      project('u2', { role: 'user', content: [{ type: 'text', text: 'next' }] }),
      project('a2', { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'ok' }] }),
    ]
    const turnEnd = h.handlers.get('turn_end')?.[0]
    const res = turnEnd?.({
      outcome: 'completed',
      turnIndex: 1,
      messageEntryId: 'a2',
      toolResultEntryIds: [],
      message: { role: 'assistant', content: [] },
      toolResults: [],
      context: { contextEntries: projected },
    } as unknown as TurnEndEvent, h.ctx({ projected, tokens: 80_000 }))
    expect(res).toBeUndefined()
    expect(h.cuts).toHaveLength(0)

    const recall = h.tools.get('spine_recall')
    const recalled = await recall?.execute('call-r1', { ref: 'saved-1' }, undefined, undefined, h.ctx({ projected }) as unknown as ExtensionToolContext)
    expect(recalled?.details?.found).toBe(true)
    expect(recalled?.content[0]?.text).toContain('original fact 42')
  })

  test('放行原生大压缩前原子备份 official:<id> 且 fold:index 与 ref 可精确回读', async () => {
    const store = new LiveCompactRecallStore()
    store.bind(tempSessionFile())
    const h = createHarness({ store })
    const branchEntries = [
      { id: 'entry-001', type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'record code=987654' }] } },
      { id: 'entry-002', type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'noted' }] } },
    ]
    const beforeCompact = h.handlers.get('session_before_compact')?.[0]
    const compactRes = beforeCompact?.({ reason: 'manual', branchEntries }, h.ctx({ projected: [] }))
    expect(compactRes).toBeUndefined()

    const sessionCompact = h.handlers.get('session_compact')?.[0]
    sessionCompact?.({ reason: 'manual' }, h.ctx({ projected: [] }))

    const recall = h.tools.get('spine_recall')
    const indexRes = await recall?.execute('call-idx', { ref: 'fold:index' }, undefined, undefined, h.ctx({}) as unknown as ExtensionToolContext)
    expect(indexRes?.details?.found).toBe(true)
    expect(indexRes?.content[0]?.text).toContain('official:entry-002')

    const officialRes = await recall?.execute('call-off', { ref: 'official:entry-002#L1-L2' }, undefined, undefined, h.ctx({}) as unknown as ExtensionToolContext)
    expect(officialRes?.details?.found).toBe(true)
    expect(officialRes?.content[0]?.text).toContain('987654')
    expect(h.states.at(-1)?.penro?.telemetry?.nativeCompactionCount).toBe(1)
  })
})
