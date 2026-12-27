/**
 * PromaKernelAdapter BDD 测试：
 * 以内核真实 AgentLoop/ToolRuntime/SessionTreeStore 运行，仅把 PiAiGateway 的
 * 网络 stream/complete 替换为脚本化响应，验证 SDKMessage 事件契约、权限、
 * 重试、旧 Pi JSONL 只读升级、手动压缩与 Live Compact 的接线。
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  KernelAssistantContentBlock,
  KernelAssistantMessage,
  KernelContext,
  KernelStreamOptions,
  KernelToolSpec,
  KernelToolCallBlock,
  PiAiGateway,
} from '@proma/agent-kernel'
import type { KernelStreamEvent } from '@proma/agent-kernel'
import { PROMA_DEFAULT_PERMISSION_MODE, type SDKMessage } from '@proma/shared'
import type { KernelModel } from './kernel-model-registry'
import { PromaKernelAdapter, type PromaKernelQueryOptions } from './proma-kernel-adapter'
import type { PiRetryUpdate } from './pi-retry-control'

const ZERO_USAGE = {
  input: 10,
  output: 5,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 15,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

const FAKE_MODEL = {
  id: 'fake-model',
  name: 'Fake Model',
  api: 'openai-completions',
  provider: 'faux',
  baseUrl: 'http://localhost',
  reasoning: true,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 8000,
  maxTokens: 1024,
  headers: {},
} as unknown as KernelModel

type ScriptStep =
  | { kind: 'text'; text: string; deltas?: string[]; stopReason?: 'stop' | 'length'; errorMessage?: string }
  | { kind: 'tool'; toolCall: KernelToolCallBlock; text?: string }
  | { kind: 'error'; errorMessage: string }

class ScriptedGateway {
  readonly script: ScriptStep[] = []
  readonly calls: KernelContext[] = []
  readonly streamOptions: KernelStreamOptions[] = []
  completeCalls = 0

  private makeMessage(content: KernelAssistantContentBlock[], stopReason: KernelAssistantMessage['stopReason'], errorMessage?: string): KernelAssistantMessage {
    return {
      role: 'assistant',
      content,
      api: 'openai-completions',
      provider: 'faux',
      model: 'fake-model',
      usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason,
      ...(errorMessage ? { errorMessage } : {}),
      timestamp: Date.now(),
    }
  }

  async validateToolArguments(_tool: KernelToolSpec, toolCall: KernelToolCallBlock): Promise<unknown> {
    return toolCall.arguments
  }

  async isContextOverflow(): Promise<boolean> {
    return false
  }

  async complete(_model: KernelModel, context: KernelContext): Promise<KernelAssistantMessage> {
    this.completeCalls += 1
    const text = 'SUMMARY: ' + context.messages.length + ' messages'
    return this.makeMessage([{ type: 'text', text }], 'stop')
  }

  streamSimple(_model: KernelModel, context: KernelContext, options: KernelStreamOptions = {}): {
    [Symbol.asyncIterator](): AsyncIterator<KernelStreamEvent>
    result(): Promise<KernelAssistantMessage>
  } {
    this.calls.push({
      ...(context.systemPrompt !== undefined ? { systemPrompt: context.systemPrompt } : {}),
      messages: [...context.messages],
      ...(context.tools ? { tools: [...context.tools] } : {}),
    })
    this.streamOptions.push(options)
    const step = this.script.shift()
    if (!step) throw new Error('ScriptedGateway: 没有预置响应')
    let finalMessage: KernelAssistantMessage
    const events: KernelStreamEvent[] = []
    if (step.kind === 'error') {
      finalMessage = this.makeMessage([], 'error', step.errorMessage)
      events.push({ type: 'error', reason: 'error', error: finalMessage })
    } else if (step.kind === 'tool') {
      finalMessage = this.makeMessage([
        ...(step.text ? [{ type: 'text' as const, text: step.text }] : []),
        step.toolCall,
      ], 'toolUse')
      const partial: KernelAssistantMessage = {
        ...finalMessage,
        content: [{ type: 'text', text: '' }, { ...step.toolCall, arguments: {} }],
      }
      const index = step.text ? 1 : 0
      events.push({
        type: 'toolcall_delta',
        contentIndex: index,
        delta: JSON.stringify(step.toolCall.arguments),
        partial,
      })
      events.push({ type: 'done', reason: 'toolUse', message: finalMessage })
    } else {
      const stopReason = step.stopReason ?? 'stop'
      finalMessage = this.makeMessage([{ type: 'text', text: step.text }], stopReason, step.errorMessage)
      const partial: KernelAssistantMessage = { ...finalMessage, content: [{ type: 'text', text: '' }] }
      for (const delta of step.deltas ?? [step.text]) {
        events.push({ type: 'text_delta', contentIndex: 0, delta, partial })
      }
      events.push({ type: 'done', reason: stopReason, message: finalMessage })
    }
    return {
      [Symbol.asyncIterator]() {
        let index = 0
        return {
          async next() {
            if (index < events.length) return { value: events[index++]!, done: false }
            return { value: undefined as unknown as KernelStreamEvent, done: true }
          },
        }
      },
      async result() {
        return finalMessage
      },
    }
  }
}

function createFakeGatewayWithSteps(...steps: ScriptStep[]): { gateway: ScriptedGateway; piGateway: PiAiGateway } {
  const gateway = new ScriptedGateway()
  gateway.script.push(...steps)
  const piGateway = {
    ...gateway,
    validateToolArguments: gateway.validateToolArguments.bind(gateway),
    isContextOverflow: gateway.isContextOverflow.bind(gateway),
    complete: gateway.complete.bind(gateway),
    streamSimple: gateway.streamSimple.bind(gateway),
    stream: gateway.streamSimple.bind(gateway),
    credentials: { read: async () => undefined },
    registerApiKeyProvider: async () => { throw new Error('not used') },
    getBuiltinProviders: async () => [],
    getBuiltinModels: async () => [],
    getModels: async () => [],
    getModel: async () => undefined,
    getAvailable: async () => [],
    getAuth: async () => undefined,
    login: async () => { throw new Error('not used') },
    logout: async () => undefined,
  } as unknown as PiAiGateway
  return { gateway, piGateway }
}

const tempDirs: string[] = []
function makeWorkspace(): { dir: string; cwd: string; sessionDir: string; configDir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'proma-kernel-adapter-'))
  tempDirs.push(dir)
  return { dir, cwd: join(dir, 'work'), sessionDir: join(dir, 'sessions'), configDir: join(dir, 'config') }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function baseInput(ws: { cwd: string; sessionDir: string }, overrides: Partial<PromaKernelQueryOptions> = {}): PromaKernelQueryOptions {
  return {
    sessionId: 'session-1',
    prompt: '你好',
    model: 'fake-model',
    cwd: ws.cwd,
    apiKey: 'test-key',
    provider: 'custom',
    baseUrl: 'http://localhost/v1',
    permissionMode: PROMA_DEFAULT_PERMISSION_MODE,
    systemPrompt: 'SYSTEM',
    piAgentDir: ws.sessionDir,
    piSessionDir: ws.sessionDir,
    ...overrides,
  }
}

function createAdapter(piGateway: PiAiGateway): PromaKernelAdapter {
  return new PromaKernelAdapter({
    createGateway: async () => piGateway,
    resolveModel: async () => FAKE_MODEL,
    fetch: (async () => new Response('not used')) as unknown as typeof fetch,
  })
}

async function collect(iterable: AsyncIterable<SDKMessage>): Promise<SDKMessage[]> {
  const out: SDKMessage[] = []
  for await (const message of iterable) out.push(message)
  return out
}

describe('PromaKernelAdapter 基本对话与工具链路', () => {
  test('Given 脚本化文本+read 工具响应 When query Then 发出 delta/assistant/tool_result/result 并写入单源 v2 会话', async () => {
    const ws = makeWorkspace()
    const { mkdirSync } = await import('node:fs')
    mkdirSync(ws.cwd, { recursive: true })
    writeFileSync(join(ws.cwd, 'note.txt'), 'HELLO FROM NOTE')
    const { gateway, piGateway } = createFakeGatewayWithSteps(
      { kind: 'tool', toolCall: { type: 'toolCall', id: 'call_1', name: 'read', arguments: { path: 'note.txt' } } },
      { kind: 'text', text: '完成', deltas: ['完', '成'] },
    )
    let sessionIdEmitted: string | undefined
    let bindings: Record<string, string> | undefined
    const adapter = createAdapter(piGateway)
    const messages = await collect(adapter.query(baseInput(ws, {
      initialUserMessageUuid: 'user-uuid-1',
      onSessionId: (id, file) => {
        sessionIdEmitted = id
        expect(file?.endsWith('.jsonl')).toBe(true)
      },
      onPiEntryBindings: (value) => { bindings = value },
    })))
    expect(sessionIdEmitted).toBeTruthy()
    expect(gateway.calls).toHaveLength(2)
    const types = messages.map((message) => (
      message.type === 'assistant_delta'
        ? `delta:${(message as unknown as { delta: { type: string } }).delta.type}`
        : message.type === 'assistant' && (message.message as unknown as { stop_reason?: string } | undefined)?.stop_reason === 'toolUse'
          ? 'assistant:toolUse'
          : message.type === 'assistant'
            ? 'assistant'
            : message.type === 'user'
              ? 'tool_result'
              : message.type
    ))
    expect(types).toContain('delta:toolcall_delta')
    expect(types).toContain('assistant:toolUse')
    expect(types).toContain('tool_result')
    expect(types).toContain('delta:text_delta')
    expect(types[types.length - 1]).toBe('result')
    const result = messages[messages.length - 1] as unknown as { subtype: string; terminal_reason: string }
    expect(result.subtype).toBe('success')
    expect(result.terminal_reason).toBe('completed')
    const toolResultSdk = messages.find((message): message is Extract<SDKMessage, { type: 'user' }> => message.type === 'user')
    expect(toolResultSdk?.message?.content?.[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'call_1', is_error: false })
    const files = [...(bindings ? Object.values(bindings) : [])]
    expect(files.length).toBeGreaterThan(0)
    // 单源 v2 JSONL：首行 header version=2，消息直接携带 UI uuid。
    const sessionFile = join(ws.sessionDir, [...(await import('node:fs')).readdirSync(ws.sessionDir)].find((name) => name.endsWith('.jsonl'))!)
    const lines = readFileSync(sessionFile, 'utf-8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(lines[0]).toMatchObject({ type: 'header', version: 2, cwd: ws.cwd })
    const messageEntries = lines.slice(1).filter((entry) => entry.type === 'message')
    expect(messageEntries.some((entry) => entry.uuid === 'user-uuid-1')).toBe(true)
    expect(messageEntries.some((entry) => (entry.message as Record<string, unknown>).role === 'toolResult')).toBe(true)
  })

  test('Given canUseTool 返回 allow+updatedInput When read 工具执行 Then 权限收到 Pi 展示名并读取改写后的路径', async () => {
    const ws = makeWorkspace()
    const { mkdirSync } = await import('node:fs')
    mkdirSync(ws.cwd, { recursive: true })
    writeFileSync(join(ws.cwd, 'note.txt'), 'ORIGINAL')
    writeFileSync(join(ws.cwd, 'other.txt'), 'OTHER')
    const { gateway, piGateway } = createFakeGatewayWithSteps(
      { kind: 'tool', toolCall: { type: 'toolCall', id: 'call_2', name: 'read', arguments: { path: 'note.txt' } } },
      { kind: 'text', text: 'ok' },
    )
    let received: { toolName: string; input: Record<string, unknown> } | undefined
    const adapter = createAdapter(piGateway)
    await collect(adapter.query(baseInput(ws, {
      canUseTool: async (toolName, input) => {
        received = { toolName, input }
        return { behavior: 'allow', updatedInput: { path: 'other.txt', file_path: 'other.txt' } }
      },
    })))
    expect(received?.toolName).toBe('Read')
    expect(received?.input.file_path).toBe('note.txt')
    const secondContext = gateway.calls[1]!
    const toolResult = secondContext.messages.find((message) => message.role === 'toolResult')
    expect(toolResult?.role).toBe('toolResult')
    expect(JSON.stringify(toolResult)).toContain('OTHER')
    expect(JSON.stringify(toolResult)).not.toContain('ORIGINAL')
  })

  test('Given canUseTool deny When 工具调用 Then 工具结果为错误且不执行原工具', async () => {
    const ws = makeWorkspace()
    const { gateway, piGateway } = createFakeGatewayWithSteps(
      { kind: 'tool', toolCall: { type: 'toolCall', id: 'call_3', name: 'write', arguments: { path: 'new.txt', content: 'x' } } },
      { kind: 'text', text: 'blocked' },
    )
    const adapter = createAdapter(piGateway)
    const events = await collect(adapter.query(baseInput(ws, {
      canUseTool: async () => ({ behavior: 'deny', message: '用户拒绝写入' }),
    })))
    expect(existsSync(join(ws.cwd, 'new.txt'))).toBe(false)
    const toolResultEvent = events.find((message): message is Extract<SDKMessage, { type: 'user' }> => message.type === 'user')
    expect(toolResultEvent?.message?.content?.[0]).toMatchObject({ type: 'tool_result', is_error: true })
    expect(JSON.stringify(toolResultEvent)).toContain('用户拒绝写入')
    expect(gateway.calls).toHaveLength(2)
  })
})

describe('PromaKernelAdapter 旧会话升级与压缩请求', () => {
  test('Given 旧版 Pi v2 JSONL When resumeSessionId 查询 Then 只读升级为 .proma-v2.jsonl 且上下文包含旧历史', async () => {
    const ws = makeWorkspace()
    const legacyPath = join(ws.sessionDir, '2026_legacy-sess.jsonl')
    const ts = '2026-01-01T00:00:01.000Z'
    const lines = [
      { type: 'session', version: 2, id: 'legacy-sess', timestamp: '2026-01-01T00:00:00.000Z', cwd: ws.cwd },
      { type: 'message', id: 'e1', parentId: null, timestamp: ts, message: { role: 'user', content: '旧问题', timestamp: Date.parse(ts) } },
      {
        type: 'message',
        id: 'e2',
        parentId: 'e1',
        timestamp: ts,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '旧回答' }],
          api: 'anthropic-messages',
          provider: 'faux',
          model: 'fake-model',
          usage: ZERO_USAGE,
          stopReason: 'stop',
          timestamp: Date.parse(ts),
        },
      },
    ]
    const { mkdirSync } = await import('node:fs')
    mkdirSync(ws.sessionDir, { recursive: true })
    writeFileSync(legacyPath, lines.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf-8')
    const before = readFileSync(legacyPath)
    const { gateway, piGateway } = createFakeGatewayWithSteps({ kind: 'text', text: '新回答' })
    const adapter = createAdapter(piGateway)
    let emittedId: string | undefined
    await collect(adapter.query(baseInput(ws, {
      resumeSessionId: 'legacy-sess',
      initialUserMessageUuid: 'new-user-uuid',
      onSessionId: (id) => { emittedId = id },
    })))
    expect(emittedId).toBe('legacy-sess')
    expect(readFileSync(legacyPath).equals(before)).toBe(true)
    const upgraded = join(ws.sessionDir, '2026_legacy-sess.proma-v2.jsonl')
    expect(existsSync(upgraded)).toBe(true)
    expect(JSON.parse(readFileSync(upgraded, 'utf-8').split('\n')[0]!)).toMatchObject({ type: 'header', version: 2, sessionId: 'legacy-sess' })
    const contextText = JSON.stringify(gateway.calls[0]?.messages)
    expect(contextText).toContain('旧问题')
    expect(contextText).toContain('旧回答')
    expect(contextText).toContain('你好')
  })

  test('Given compactRequest 空会话 When query Then 不调用模型流，发出 noop 状态与合成 result', async () => {
    const ws = makeWorkspace()
    const { gateway, piGateway } = createFakeGatewayWithSteps()
    const adapter = createAdapter(piGateway)
    const messages = await collect(adapter.query(baseInput(ws, { compactRequest: true })))
    expect(gateway.calls).toHaveLength(0)
    expect(gateway.completeCalls).toBe(0)
    const status = messages.find((message) => message.type === 'system' && message.subtype === 'status') as unknown as { compact_result?: string; message?: string } | undefined
    expect(status?.compact_result).toBe('noop')
    expect(status?.message).toBeTruthy()
    const result = messages[messages.length - 1] as unknown as { isSyntheticCompactionResult?: boolean; subtype?: string }
    expect(result.isSyntheticCompactionResult).toBe(true)
    expect(result.subtype).toBe('success')
  })
})

describe('PromaKernelAdapter 重试通知与 Live Compact 接入', () => {
  test('Given 首个请求 429 且重试等待中 abort When query Then onRetry 依次收到 starting 与 cancelled', async () => {
    const ws = makeWorkspace()
    const { piGateway } = createFakeGatewayWithSteps({ kind: 'error', errorMessage: '429 Rate limit exceeded' })
    const adapter = createAdapter(piGateway)
    const updates: PiRetryUpdate[] = []
    let startedResolve!: () => void
    const started = new Promise<void>((resolve) => { startedResolve = resolve })
    const iterable = adapter.query(baseInput(ws, {
      retryRunStartedAt: 12345,
      onRetry: (update) => {
        updates.push(update)
        if (update.status === 'starting') startedResolve()
      },
    }))
    const consumed = (async () => {
      const out: SDKMessage[] = []
      for await (const message of iterable) out.push(message)
      return out
    })()
    await started
    adapter.abort('session-1')
    await consumed
    expect(updates[0]).toMatchObject({ status: 'starting', runStartedAt: 12345, attempt: 1 })
    expect(updates.some((update) => update.status === 'cancelled')).toBe(true)
  })

  test('Given liveCompact 启用 When query Then 注册 spine_recall 工具并支持 setLiveCompactEnabled 热切换', async () => {
    const ws = makeWorkspace()
    const { gateway, piGateway } = createFakeGatewayWithSteps({ kind: 'text', text: 'hi' })
    const adapter = createAdapter(piGateway)
    const stateUpdates: unknown[] = []
    let toolsResolve!: (tools: KernelToolSpec[]) => void
    const toolsPromise = new Promise<KernelToolSpec[]>((resolve) => { toolsResolve = resolve })
    const liveCompact = {
      enabled: true,
      mode: 'fusion' as const,
      ingressOffload: true,
      localCut: true,
      stageFold: false,
      penroPreset: 'latest' as const,
      foldConservatism: 'auto' as const,
      activeWorkHysteresis: 2,
      appendOnlyGuard: 'auto' as const,
      contextWindow: 8000,
      configDir: ws.configDir,
    }
    const iterable = adapter.query(baseInput(ws, {
      liveCompact,
      onLiveCompactState: (state) => stateUpdates.push(state),
    }))
    const collected = collect(iterable)
    const result = await collected
    expect(result.length).toBeGreaterThan(0)
    toolsResolve(gateway.calls[0]?.tools ?? [])
    const firstTools = await toolsPromise
    expect(firstTools.some((tool) => tool.name === 'spine_recall')).toBe(true)
    expect(firstTools.some((tool) => tool.name === 'CompactContext')).toBe(true)
    await adapter.setLiveCompactEnabled('session-1', false)
  })
})
