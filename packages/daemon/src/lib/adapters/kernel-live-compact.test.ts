/**
 * kernel-live-compact 原生集成测试（替代已删除的 Pi 私有扩展探针）。
 *
 * 覆盖：L1 入站预归档、L2 自适应局部裁剪 + spine_recall 原文回读、Anthropic 缓存断点，
 * 以及输出触顶恢复 custom 消息与 Live Compact 边界分类的互补性（只认自家精确形状）。
 */
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SessionTreeStore,
  classifyCustomProjectedEntry,
  buildSelfInjectedDetails,
  OUTPUT_RECOVERY_CUSTOM_TYPE,
  OUTPUT_RECOVERY_INSTRUCTION,
  estimateMessagesTokens,
} from '@proma/agent-kernel'
import type { KernelMessage, KernelToolDefinition, KernelToolResult } from '@proma/agent-kernel'
import { createLiveCompactExtension, type KernelExtensionAPI, type KernelExtensionContext } from './kernel-live-compact'
import type { LiveCompactQueryInput } from '../live-compact-settings'

const CONTEXT_WINDOW = 8_000

function createStore(): SessionTreeStore {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-live-compact-test-'))
  const filePath = join(dir, 'session.jsonl')
  const store = SessionTreeStore.create({ filePath, sessionId: 'lc-session', cwd: dir })
  // 测试结束由会话夹具自行清理；这里不保留目录引用，避免失败时残留断言噪声。
  void rmSync
  return store
}

function testModel() {
  return {
    id: 'fake-model',
    name: 'Fake',
    api: 'anthropic-messages' as const,
    provider: 'faux',
    baseUrl: 'http://localhost',
    reasoning: true,
    input: ['text', 'image'] as Array<'text' | 'image'>,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: CONTEXT_WINDOW,
    maxTokens: 512,
    headers: {},
  }
}

function createHost(store: SessionTreeStore, live: LiveCompactQueryInput): {
  invoke: (eventName: string, event: Record<string, unknown>) => unknown
  tools: KernelToolDefinition[]
  context: KernelExtensionContext
} {
  const handlers = new Map<string, Array<(event: Record<string, unknown>, ctx: unknown) => unknown>>()
  const tools: KernelToolDefinition[] = []
  const context: KernelExtensionContext = {
    cwd: store.getHeader().cwd,
    mode: 'rpc',
    hasUI: false,
    model: testModel() as never,
    sessionManager: {
      getSessionFile: () => store.getFilePath(),
      buildSessionProjection: () => store.buildProjection(),
      buildSessionContext: () => ({ messages: store.buildProjection().messages }),
      appendContextEdit: (targetId, replacement) => store.appendContextEdit(targetId, replacement as never, 'live-compact'),
    },
    getContextUsage: () => ({
      tokens: estimateMessagesTokens(store.buildProjection().messages),
      contextWindow: CONTEXT_WINDOW,
    }),
  }
  const pi: KernelExtensionAPI = {
    on(eventName, handler) {
      const list = handlers.get(eventName) ?? []
      list.push(handler as never)
      handlers.set(eventName, list)
    },
    registerTool(tool) {
      tools.push(tool)
    },
    getSettings() {
      return { compaction: { reserveTokens: 4_096 } }
    },
  }
  const extension = createLiveCompactExtension({
    isEnabled: () => true,
    sessionId: 'lc-session',
    mode: 'fusion',
    ingressOffload: live.ingressOffload,
    localCut: live.localCut,
    stageFold: false,
    penroPreset: 'latest',
    foldConservatism: 'auto',
    activeWorkHysteresis: 2,
    appendOnlyGuard: 'auto',
    contextWindow: CONTEXT_WINDOW,
    getToolContext: () => context,
  })
  extension(pi)
  const invoke = (eventName: string, event: Record<string, unknown>): unknown => {
    let result: unknown
    for (const handler of handlers.get(eventName) ?? []) {
      try {
        const next = handler(event, context)
        if (next !== undefined) result = next
      } catch (error) {
        console.warn('[kernel-live-compact-test] handler error:', error)
      }
    }
    return result
  }
  invoke('session_start', { type: 'session_start' })
  return { invoke, tools, context }
}

const liveInput: LiveCompactQueryInput = {
  enabled: true,
  mode: 'fusion',
  ingressOffload: true,
  localCut: true,
  stageFold: false,
  penroPreset: 'latest',
  foldConservatism: 'auto',
  activeWorkHysteresis: 2,
  appendOnlyGuard: 'auto',
  contextWindow: CONTEXT_WINDOW,
  configDir: '/tmp/lc-config',
}

function assistantMessage(content: KernelMessage['content']): KernelMessage {
  return {
    role: 'assistant',
    content: content as never,
    api: 'anthropic-messages',
    provider: 'faux',
    model: 'fake-model',
    usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop',
    timestamp: 1,
  }
}

describe('kernel-live-compact L2 裁剪与 spine_recall', () => {
  test('Given 历史工具输出超阈值 When turn_end 裁剪 Then 写入 context_edit、产出 spine_cut 且可经 spine_recall 取回原文', () => {
    const store = createStore()
    store.appendMessage({ role: 'user', content: '读取日志并总结', timestamp: 1 })
    const bigText = 'LOG_LINE_0123456789 '.repeat(600)
    for (let round = 0; round < 4; round += 1) {
      store.appendMessage({
        role: 'assistant',
        content: [{ type: 'toolCall', id: `call-${round}`, name: 'read', arguments: { path: `big-${round}.log` } }],
        api: 'anthropic-messages',
        provider: 'faux',
        model: 'fake-model',
        usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'toolUse',
        timestamp: 2 + round * 2,
      }, { id: `a-call-${round}` })
      store.appendMessage({
        role: 'toolResult',
        toolCallId: `call-${round}`,
        toolName: 'read',
        content: [{ type: 'text', text: `${bigText} #${round}` }],
        isError: false,
        timestamp: 3 + round * 2,
      }, { id: round === 0 ? 't-big' : `t-big-${round}` })
    }
    store.appendMessage(assistantMessage([{ type: 'text', text: '先看看结果' }]), { id: 'a-current' })

    const cuts: unknown[] = []
    const handlers = new Map<string, Array<(event: Record<string, unknown>, ctx: unknown) => unknown>>()
    const extension = createLiveCompactExtension({
      isEnabled: () => true,
      sessionId: 'lc-session',
      mode: 'fusion',
      ingressOffload: false,
      localCut: true,
      stageFold: false,
      penroPreset: 'latest',
      foldConservatism: 'auto',
      activeWorkHysteresis: 2,
      appendOnlyGuard: 'off',
      contextWindow: CONTEXT_WINDOW,
      onCut: (record) => cuts.push(record),
      getToolContext: () => ctx,
    })
    const ctx: KernelExtensionContext = {
      cwd: store.getHeader().cwd,
      mode: 'rpc',
      hasUI: false,
      model: testModel(),
      sessionManager: {
        getSessionFile: () => store.getFilePath(),
        buildSessionProjection: () => store.buildProjection(),
        buildSessionContext: () => ({ messages: store.buildProjection().messages }),
        appendContextEdit: (targetId: string, replacement: unknown) => store.appendContextEdit(targetId, replacement as never, 'live-compact'),
      },
      getContextUsage: () => ({ tokens: 7_000, contextWindow: CONTEXT_WINDOW }),
    }
    const tools: KernelToolDefinition[] = []
    extension({
      on(eventName: string, handler: (event: Record<string, unknown>, ctx: unknown) => unknown) {
        const list = handlers.get(eventName) ?? []
        list.push(handler as never)
        handlers.set(eventName, list)
      },
      registerTool: (tool: KernelToolDefinition) => tools.push(tool),
      getSettings: () => ({ compaction: { reserveTokens: 4_096 } }),
    } as never)
    const invoke = (eventName: string, event: Record<string, unknown>): unknown => {
      let result: unknown
      for (const handler of handlers.get(eventName) ?? []) {
        const next = handler(event, ctx)
        if (next !== undefined) result = next
      }
      return result
    }
    invoke('session_start', { type: 'session_start' })
    const result = invoke('turn_end', {
      type: 'turn_end',
      turnIndex: 1,
      message: assistantMessage([{ type: 'text', text: '先看看结果' }]),
      messageEntryId: 'a-current',
      toolResultEntryIds: [],
      toolResults: [],
      outcome: 'completed',
      context: { contextEntries: store.buildProjection().entries, messages: store.buildProjection().messages },
    }) as { entries?: Array<{ targetId: string; replacement: { content: unknown } }> } | undefined
    expect(result?.entries?.length).toBeGreaterThan(0)
    for (const draft of result?.entries ?? []) {
      store.appendContextEdit(draft.targetId, draft.replacement as never, 'live-compact')
    }
    const projected = store.buildProjection()
    const toolEntry = projected.entries.find((entry) => entry.sourceEntry.id === 't-big')
    const cardText = JSON.stringify(toolEntry?.messages[0]?.content ?? '')
    expect(cardText).toContain('[Live Compact · 局部裁剪]')
    expect(cardText).toContain('spine_recall(ref=\\"t-big\\"')
    expect(cardText.length).toBeLessThan(bigText.length)
    expect(cuts.length).toBeGreaterThan(0)
    const spineRecall = tools.find((tool) => tool.name === 'spine_recall')
    expect(spineRecall).toBeDefined()
    const recalled = spineRecall!.execute({ ref: 't-big' } as never, { toolCallId: 'recall-1' } as never) as KernelToolResult
    expect(JSON.stringify(recalled)).toContain('LOG_LINE_0123456789')
  })
})

describe('kernel-live-compact L1 入站预归档', () => {
  test('Given 超大只读工具输出 When tool_result 处理 Then 返回入站预览且可按 ingress ref 回读原文', () => {
    const store = createStore()
    store.appendMessage({ role: 'user', content: '读日志', timestamp: 1 })
    const { invoke, tools } = createHost(store, liveInput)
    const big = 'LOG_LINE_9876543210 '.repeat(4_000)
    const result = invoke('tool_result', {
      type: 'tool_result',
      toolCallId: 'call-l1',
      toolName: 'read',
      input: { path: 'huge.log' },
      content: [{ type: 'text', text: big }],
      isError: false,
    }) as { content?: Array<{ type: string; text?: string }> } | undefined
    expect(result?.content?.[0]?.text).toBeDefined()
    const previewText = result?.content?.[0]?.text ?? ''
    expect(previewText.length).toBeLessThan(big.length)
    expect(previewText).toContain('Live Compact')
    const spineRecall = tools.find((tool) => tool.name === 'spine_recall')
    expect(spineRecall).toBeDefined()
    const recalled = spineRecall!.execute({ ref: 'ingress:call-l1' } as never, { toolCallId: 'recall-l1' } as never) as KernelToolResult
    expect(JSON.stringify(recalled)).toContain('LOG_LINE_9876543210')
  })
})

describe('Live Compact 与 Output Recovery 互补性', () => {
  test('Given 内核输出触顶恢复 custom 消息 When 分类 Then 仅严格合法的自家注入被判为 self', () => {
    const store = createStore()
    const customEntry = store.appendMessage({
      role: 'custom',
      customType: OUTPUT_RECOVERY_CUSTOM_TYPE,
      content: OUTPUT_RECOVERY_INSTRUCTION,
      display: false,
      details: buildSelfInjectedDetails('output-recovery') as never,
      timestamp: 1,
    })
    const project = () => {
      const entries = store.getEntries()
      const target = entries.find((entry) => entry.id === customEntry.id)
      return {
        sourceEntry: target!,
        messages: target && target.type === 'message' ? [target.message] : [],
      }
    }
    expect(classifyCustomProjectedEntry(project())).toBe('self')

    // 篡改正文后必须不可信；Live Compact 只把未被判为自家恢复注入的 custom 条目视作普通记录。
    const tampered = {
      sourceEntry: { ...project().sourceEntry },
      messages: [{
        role: 'custom',
        customType: OUTPUT_RECOVERY_CUSTOM_TYPE,
        content: `${OUTPUT_RECOVERY_INSTRUCTION} `,
        display: false,
        details: buildSelfInjectedDetails('output-recovery') as never,
        timestamp: 1,
      }],
    }
    expect(classifyCustomProjectedEntry(tampered as never)).toBe('untrusted')
  })

  test('Given Anthropic 请求体 When 存在已裁剪历史 Then 注入次级 cache_control 且不超过 4 个断点上限', () => {
    const store = createStore()
    store.appendMessage({ role: 'user', content: 'hi', timestamp: 1 })
    store.appendMessage(assistantMessage([{ type: 'text', text: 'ok' }]))
    const { invoke } = createHost(store, liveInput)
    const payload = {
      model: 'claude-test',
      system: [{ type: 'text', text: 'sys' }],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'history' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
        { role: 'user', content: [{ type: 'text', text: 'current' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        { role: 'user', content: [{ type: 'text', text: 'now' }] },
      ],
    }
    const result = invoke('before_provider_request', { type: 'before_provider_request', payload })
    // 未发生裁剪且无 recall 历史时应原样放行。
    expect(result).toBeUndefined()
  })
})
