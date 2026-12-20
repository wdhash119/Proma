/**
 * 阶段三 #10 试点探针：用真实 Pi `AgentSession` 验证 `ctx.executeTool()` 的运行时行为。
 *
 * 覆盖三件无法靠假 ctx 证明的事实：
 * - 嵌套调用 id 形如 `<父调用id>/<n>`，且不再重复声明给模型；
 * - `tool_execution_*` 事件带上 `parentToolCallId`，与父调用 id 相等；
 * - 内层工具抛错时 `executeTool` 不 reject，而是回 `isError: true`，父工具仍能正常返回；
 * - 父调用的 toolResult 消息上记录 `nestedCalls`，失败调用带错误文本。
 *
 * 探针只注册两个最小工具，不导入 Proma 产品代码：目的是钉住 SDK 行为契约，
 * 产品侧接线由 `pi-memory-archive-nested-tool.test.ts` 覆盖。
 */

import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type * as PiSdk from '@earendil-works/pi-coding-agent'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai'
import type { AssistantMessage, AssistantMessageEventStream, Message, Usage } from '@earendil-works/pi-ai'
import { Type } from 'typebox'
import { loadRealPiSdk, probeModel } from '../test-support/pi-probe-harness'

// 真实 Pi SDK 加载器与探针模型桩由 ../test-support/pi-probe-harness 统一提供；
// 加载器按绝对文件 URL 动态 import 真实 dist，绕开其他测试文件对包桶的跨文件 mock。

const INNER_TOOL = 'nested_probe_inner'
const OUTER_TOOL = 'nested_probe_outer'

function usageOf(totalTokens: number): Usage {
  return {
    input: totalTokens,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: totalTokens + 10,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

function assistantOf(params: {
  content: AssistantMessage['content']
  stopReason: AssistantMessage['stopReason']
}): AssistantMessage {
  return {
    role: 'assistant',
    content: params.content,
    api: 'anthropic-messages',
    provider: 'probe',
    model: 'probe-model',
    usage: usageOf(1000),
    stopReason: params.stopReason,
    timestamp: Date.now(),
  }
}

interface NestedEventRecord {
  type: string
  toolName: string
  toolCallId: string
  parentToolCallId: string
  isError?: boolean
}

interface ProbeResult {
  nestedEvents: NestedEventRecord[]
  outerResultText: string
  outerIsError: boolean
  nestedCalls: {
    complete: boolean
    calls: Array<{ id: string; name: string; status: 'ok' | 'error' | 'unfinished'; error?: string }>
  } | undefined
  close: () => void
}

interface ProbeScript {
  /** 内层工具收到的 value：`boom` 时内层抛错。 */
  innerValue: string
}

async function runProbe(script: ProbeScript): Promise<ProbeResult> {
  const cwd = mkdtempSync(join(tmpdir(), 'proma-nested-probe-cwd-'))
  const agentDir = mkdtempSync(join(tmpdir(), 'proma-nested-probe-agent-'))
  const realSdk = await loadRealPiSdk()
  const model = probeModel({ baseUrl: 'http://127.0.0.1:1' })
  const settingsManager = realSdk.SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: false },
    cacheWarming: 'off',
  })
  const sessionManager = realSdk.SessionManager.inMemory(cwd)
  const resourceLoader = new realSdk.DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [],
  })
  await resourceLoader.reload()

  const modelRuntime = {
    getAuth: async () => undefined,
    hasAuth: () => true,
    hasConfiguredAuth: () => true,
    getModel: () => model,
    getModels: () => [model],
    getAllModels: () => [model],
    getAvailableModels: () => [model],
    getProviderIds: () => ['probe'],
    refreshAvailability: async () => undefined,
    getProvider: () => undefined,
    resolveModel: async () => ({ model, thinkingLevel: 'off' }),
    dispose: () => undefined,
  }

  const innerTool = {
    name: INNER_TOOL,
    label: '探针内层工具',
    description: '探针内层工具：回显入参；入参为 boom 时抛错。',
    parameters: Type.Object({ value: Type.String() }),
    executionMode: 'parallel' as const,
    async execute(_toolCallId: string, params: unknown) {
      const value = (params as { value?: string }).value ?? ''
      if (value === 'boom') throw new Error('内层失败')
      return { content: [{ type: 'text', text: JSON.stringify({ echoed: value }) }] }
    },
  }

  const outerTool = {
    name: OUTER_TOOL,
    label: '探针外层工具',
    description: '探针外层工具：通过 ctx.executeTool 调用内层工具并回传其结局。',
    parameters: Type.Object({ value: Type.String() }),
    executionMode: 'sequential' as const,
    async execute(
      _toolCallId: string,
      params: unknown,
      _signal: AbortSignal | undefined,
      _onUpdate: unknown,
      toolCtx: {
        executeTool: (
          name: string,
          args: unknown,
          options?: { signal?: AbortSignal },
        ) => Promise<{
          isError?: boolean
          result?: { content?: Array<{ type?: string; text?: string }> }
        }>
      },
    ) {
      const value = (params as { value?: string }).value ?? ''
      const outcome = await toolCtx.executeTool(INNER_TOOL, { value })
      const first = outcome.result?.content?.[0]
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            innerIsError: outcome.isError === true,
            innerText: first && first.type === 'text' ? first.text : '',
          }),
        }],
      }
    },
  }

  const { session } = await realSdk.createAgentSession({
    cwd,
    agentDir,
    model: model as never,
    modelRuntime: modelRuntime as never,
    settingsManager,
    sessionManager,
    resourceLoader,
    noTools: 'all',
    tools: [OUTER_TOOL, INNER_TOOL],
    customTools: [outerTool, innerTool] as unknown as PiSdk.ToolDefinition[],
  })

  const nestedEvents: NestedEventRecord[] = []
  session.subscribe((event) => {
    const candidate = event as unknown as NestedEventRecord
    if (
      candidate
      && typeof candidate.type === 'string'
      && candidate.type.startsWith('tool_execution_')
      && typeof candidate.parentToolCallId === 'string'
    ) {
      nestedEvents.push(candidate)
    }
  })

  let calls = 0
  session.agent.streamFunction = (async () => {
    calls += 1
    const message = calls === 1
      ? assistantOf({
        content: [{
          type: 'toolCall',
          id: 'outer-call-1',
          name: OUTER_TOOL,
          arguments: { value: script.innerValue },
        }],
        stopReason: 'toolUse',
      })
      : assistantOf({ content: [{ type: 'text', text: 'done' }], stopReason: 'stop' })
    const stream: AssistantMessageEventStream = createAssistantMessageEventStream()
    stream.push({ type: 'start', partial: message })
    stream.push({ type: 'done', reason: 'stop', message })
    stream.end(message)
    return stream
  }) as never

  await session.prompt('跑一次嵌套调用的探针')

  const toolResults = session.sessionManager.getEntries()
    .filter((entry) => entry.type === 'message')
    .map((entry) => (entry as { message: Message }).message)
    .filter((message): message is Extract<Message, { role: 'toolResult' }> => message.role === 'toolResult')
    .filter((message) => message.toolCallId === 'outer-call-1')

  const outerResult = toolResults[0]
  const firstText = outerResult?.content[0]
  return {
    nestedEvents,
    outerResultText: firstText && firstText.type === 'text' ? firstText.text : '',
    outerIsError: outerResult?.isError === true,
    nestedCalls: outerResult?.nestedCalls as ProbeResult['nestedCalls'],
    close: () => {
      rmSync(cwd, { recursive: true, force: true })
      rmSync(agentDir, { recursive: true, force: true })
    },
  }
}

describe('ctx.executeTool 真实行为（真实 AgentSession）', () => {
  test('Given 内层调用成功 When 外层工具经管线调用 Then 事件带 parentToolCallId 且记录 nestedCalls', async () => {
    const probe = await runProbe({ innerValue: 'ok' })
    try {
      expect(probe.outerIsError).toBe(false)
      expect(JSON.parse(probe.outerResultText)).toEqual({
        innerIsError: false,
        innerText: JSON.stringify({ echoed: 'ok' }),
      })

      const starts = probe.nestedEvents.filter((event) => event.type === 'tool_execution_start')
      expect(starts).toHaveLength(1)
      expect(starts[0]?.toolName).toBe(INNER_TOOL)
      expect(starts[0]?.toolCallId).toBe('outer-call-1/1')
      expect(starts[0]?.parentToolCallId).toBe('outer-call-1')

      const ends = probe.nestedEvents.filter((event) => event.type === 'tool_execution_end')
      expect(ends).toHaveLength(1)
      expect(ends[0]?.isError).toBe(false)

      expect(probe.nestedCalls?.complete).toBe(true)
      expect(probe.nestedCalls?.calls).toHaveLength(1)
      expect(probe.nestedCalls?.calls[0]?.id).toBe('outer-call-1/1')
      expect(probe.nestedCalls?.calls[0]?.name).toBe(INNER_TOOL)
      expect(probe.nestedCalls?.calls[0]?.status).toBe('ok')
    } finally {
      probe.close()
    }
  })

  test('Given 内层工具抛错 When 外层工具经管线调用 Then executeTool 不 reject 而是回 isError', async () => {
    const probe = await runProbe({ innerValue: 'boom' })
    try {
      // 父工具本身仍然成功返回，把内层失败当作数据交给调用方处理。
      expect(probe.outerIsError).toBe(false)
      const payload = JSON.parse(probe.outerResultText) as { innerIsError: boolean; innerText: string }
      expect(payload.innerIsError).toBe(true)

      expect(probe.nestedCalls?.calls[0]?.status).toBe('error')
      expect(probe.nestedCalls?.calls[0]?.error ?? '').toContain('内层失败')
      const ends = probe.nestedEvents.filter((event) => event.type === 'tool_execution_end')
      expect(ends[0]?.isError).toBe(true)
    } finally {
      probe.close()
    }
  })
})
