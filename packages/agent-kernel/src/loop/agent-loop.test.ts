import { describe, expect, test } from 'bun:test'
import { Type } from 'typebox'
import type {
  AgentLoopState,
  KernelRunEvent,
} from '../types/index.ts'
import { defineKernelTool } from '../types/tool.ts'
import { AgentLoop, createAgentSessionLoop } from './agent-loop.ts'
import {
  assistantError,
  assistantText,
  assistantToolUse,
  createScriptedGateway,
  fakeModel,
  makeUsage,
  type ScriptedStep,
  type ScriptedStepFactory,
} from './test-helpers.ts'

function createIdFactory(): (kind: 'run' | 'user' | 'assistant') => string {
  let index = 0
  return (kind) => `${kind}-${++index}`
}

const immediateSleep = async (ms: number, signal?: AbortSignal): Promise<void> => {
  if (signal?.aborted) {
    throw new Error('已中止')
  }
  await Promise.resolve()
  void ms
}

function retryEvents(events: readonly KernelRunEvent[], type: string): KernelRunEvent[] {
  return events.filter((event) => event.type === type)
}

function collectLoop(options: {
  steps: Array<ScriptedStep | ScriptedStepFactory>
  loopOptions?: Partial<ConstructorParameters<typeof AgentLoop>[0]>
  onEvent?: (event: KernelRunEvent, loop: AgentLoop) => void
}) {
  const { gateway, calls } = createScriptedGateway(options.steps)
  const events: KernelRunEvent[] = []
  const states: string[] = []
  let loop: AgentLoop | undefined
  loop = createAgentSessionLoop({
    gateway,
    model: fakeModel,
    createUuid: createIdFactory(),
    sleep: immediateSleep,
    retryPolicy: {
      baseDelayMs: 10,
      maxDelayMs: 100,
      maxTotalDelayMs: 10_000,
      jitterRatio: 0,
    },
    ...options.loopOptions,
    onEvent: (event) => {
      events.push(event)
      options.onEvent?.(event, loop as AgentLoop)
      options.loopOptions?.onEvent?.(event)
    },
    onStateChange: (state: AgentLoopState, previous: AgentLoopState) => {
      states.push(`${previous}->${state}`)
      options.loopOptions?.onStateChange?.(state, previous)
    },
  })
  return { loop, events, states, calls }
}

describe('AgentLoop 状态机与基础事件流', () => {
  test('Given 单轮流式文本 When prompt Then 显式状态流转、事件完整且消息落盘', async () => {
    const { loop, events, states, calls } = collectLoop({
      steps: [
        {
          deltas: [
            { channel: 'text', delta: '你好' },
            { channel: 'text', delta: '世界' },
          ],
          done: assistantText('你好世界'),
        },
      ],
    })
    expect(loop.state).toBe('IDLE')
    const result = await loop.prompt('打个招呼')
    expect(result.terminalReason).toBe('completed')
    expect(result.turns).toBe(1)
    expect(loop.state).toBe('IDLE')

    expect(states).toEqual([
      'IDLE->STREAMING_LLM',
      'STREAMING_LLM->TURN_SETTLING',
      'TURN_SETTLING->IDLE',
    ])
    expect(events.map((event) => event.type)).toEqual([
      'run_start',
      'turn_start',
      'assistant_delta',
      'assistant_delta',
      'message_end',
      'turn_end',
      'run_end',
    ])
    expect(calls).toHaveLength(1)
    expect(calls[0]?.context.messages).toHaveLength(1)

    const turnStart = events.find((event) => event.type === 'turn_start')
    const assistantUuid = turnStart && turnStart.type === 'turn_start' ? turnStart.assistantUuid : ''
    expect(assistantUuid.length).toBeGreaterThan(0)
    const deltas = events.filter((event) => event.type === 'assistant_delta')
    expect(deltas.every((event) => event.type === 'assistant_delta' && event.assistantUuid === assistantUuid)).toBe(true)
    const messageEnd = events.find((event) => event.type === 'message_end')
    expect(messageEnd && messageEnd.type === 'message_end' ? messageEnd.message.uuid : undefined).toBe(assistantUuid)
    expect(result.messages).toHaveLength(2)
    const assistant = result.messages[1]
    expect(assistant?.role).toBe('assistant')
    if (assistant?.role === 'assistant') {
      expect(assistant.content).toEqual([{ type: 'text', text: '你好世界' }])
      expect(assistant.uuid).toBe(assistantUuid)
    }
  })
})

describe('AgentLoop 断流原位重试', () => {
  test('Given 流先输出残片后报 stream_read_error 且带 Retry-After When 重试成功 Then 复用 assistantUuid、不落盘残片', async () => {
    const sleeps: number[] = []
    const { loop, events, calls } = collectLoop({
      steps: [
        {
          responseFact: { status: 429, retryAfterMs: 250 },
          deltas: [{ channel: 'text', delta: '残缺片段' }],
          error: assistantError('Error: stream_read_error'),
        },
        {
          deltas: [{ channel: 'text', delta: '完整回答' }],
          done: assistantText('完整回答'),
        },
      ],
      loopOptions: {
        retryPolicy: {
          maxRetries: 3,
          maxTotalRetries: 5,
          baseDelayMs: 5000,
          maxDelayMs: 5000,
          maxTotalDelayMs: 60_000,
          jitterRatio: 0,
        },
        sleep: async (ms, signal) => {
          sleeps.push(ms)
          await immediateSleep(ms, signal)
        },
      },
    })
    const result = await loop.prompt('问题')
    expect(result.terminalReason).toBe('completed')
    expect(calls).toHaveLength(2)
    expect(sleeps).toEqual([250])

    const types = events.map((event) => event.type)
    expect(types).toContain('retry_scheduled')
    expect(types).toContain('retry_attempt')
    expect(types).toContain('retry_succeeded')
    const scheduled = retryEvents(events, 'retry_scheduled')[0]
    expect(scheduled && scheduled.type === 'retry_scheduled' ? scheduled.retry : undefined).toMatchObject({
      attempt: 1,
      totalAttempt: 1,
      delayMs: 250,
      retryAfterMs: 250,
      httpStatus: 429,
      category: 'rate_limit',
    })

    const turnStart = events.find((event) => event.type === 'turn_start')
    const assistantUuid = turnStart && turnStart.type === 'turn_start' ? turnStart.assistantUuid : ''
    const deltas = events.filter((event) => event.type === 'assistant_delta')
    expect(deltas).toHaveLength(2)
    expect(deltas.every((event) => event.type === 'assistant_delta' && event.assistantUuid === assistantUuid)).toBe(true)
    const deltaTexts = deltas
      .filter((event) => event.type === 'assistant_delta')
      .map((event) => (event.type === 'assistant_delta' ? event.delta : ''))
    expect(deltaTexts).toEqual(['残缺片段', '完整回答'])

    // 只有成功终态发出 message_end，失败残片不进入消息历史
    const messageEnds = retryEvents(events, 'message_end')
    expect(messageEnds).toHaveLength(1)
    expect(result.messages).toHaveLength(2)
    const assistant = result.messages[1]
    expect(assistant?.role).toBe('assistant')
    if (assistant?.role === 'assistant') {
      expect(assistant.uuid).toBe(assistantUuid)
      expect(assistant.stopReason).toBe('stop')
      expect(assistant.content).toEqual([{ type: 'text', text: '完整回答' }])
    }
    const serialized = JSON.stringify(result.messages)
    expect(serialized).not.toContain('残缺片段')
    // 两次请求的上下文都只有 user 消息（失败残片未提交）
    expect(calls[0]?.context.messages.map((message) => message.role)).toEqual(['user'])
    expect(calls[1]?.context.messages.map((message) => message.role)).toEqual(['user'])
  })

  test('Given 连续瞬时失败达到 maxRetries When 预算耗尽 Then 发出 retry_exhausted 并落盘终态错误', async () => {
    const steps: ScriptedStep[] = Array.from({ length: 3 }, () => ({
      error: assistantError('Error: stream_read_error'),
    }))
    const { loop, events, calls } = collectLoop({
      steps,
      loopOptions: {
        retryPolicy: {
          maxRetries: 2,
          maxTotalRetries: 5,
          baseDelayMs: 10,
          maxDelayMs: 100,
          maxTotalDelayMs: 10_000,
          jitterRatio: 0,
        },
      },
    })
    const result = await loop.prompt('问题')
    expect(calls).toHaveLength(3)
    expect(result.terminalReason).toBe('error')
    expect(result.error).toContain('stream_read_error')
    expect(retryEvents(events, 'retry_scheduled')).toHaveLength(2)
    expect(retryEvents(events, 'retry_attempt')).toHaveLength(2)
    const exhausted = retryEvents(events, 'retry_exhausted')[0]
    expect(exhausted && exhausted.type === 'retry_exhausted' ? exhausted.reason : undefined).toBe('max_retries')
    expect(retryEvents(events, 'retry_succeeded')).toHaveLength(0)
    expect(retryEvents(events, 'message_end')).toHaveLength(1)

    const assistant = result.messages[1]
    expect(assistant?.role).toBe('assistant')
    if (assistant?.role === 'assistant') {
      expect(assistant.stopReason).toBe('error')
      expect(assistant.errorMessage).toContain('stream_read_error')
    }
  })

  test('Given 不可重试错误 When 请求失败 Then 不调度重试并直接终态失败', async () => {
    const { loop, events, calls } = collectLoop({
      steps: [{ error: assistantError('invalid api key') }],
    })
    const result = await loop.prompt('问题')
    expect(calls).toHaveLength(1)
    expect(result.terminalReason).toBe('error')
    expect(retryEvents(events, 'retry_scheduled')).toHaveLength(0)
    expect(retryEvents(events, 'retry_exhausted')).toHaveLength(0)
    expect(retryEvents(events, 'message_end')).toHaveLength(1)
  })
})

describe('AgentLoop 原生 interrupt 与队列', () => {
  test('Given 流式输出中调用 interrupt(nextPrompt) When 中止当前流 Then 丢弃残缺消息并以新 prompt 开启下一轮', async () => {
    let interrupted = false
    const loopRef: { current?: AgentLoop } = {}
    const { gateway, calls } = createScriptedGateway([
      {
        deltas: [{ channel: 'text', delta: '未完成残片' }],
        hangUntilAbort: true,
      },
      {
        deltas: [{ channel: 'text', delta: '新答案' }],
        done: assistantText('新答案'),
      },
    ])
    const events: KernelRunEvent[] = []
    const states: string[] = []
    const loop = createAgentSessionLoop({
      gateway,
      model: fakeModel,
      createUuid: createIdFactory(),
      retryPolicy: {
        baseDelayMs: 5,
        maxDelayMs: 50,
        maxTotalDelayMs: 1000,
        jitterRatio: 0,
      },
      onEvent: (event) => {
        events.push(event)
        if (!interrupted && event.type === 'assistant_delta') {
          interrupted = true
          loop.interrupt('请基于新问题回答')
        }
      },
      onStateChange: (state, previous) => {
        states.push(`${previous}->${state}`)
      },
    })
    loopRef.current = loop
    const result = await loop.prompt('旧问题')
    expect(interrupted).toBe(true)
    expect(calls).toHaveLength(2)
    expect(result.terminalReason).toBe('completed')
    expect(result.turns).toBe(2)
    expect(result.error).toBeUndefined()

    // 第二轮请求上下文包含旧问题与新问题，但不含残缺的 assistant 消息
    expect(calls[1]?.context.messages.map((message) => message.role)).toEqual(['user', 'user'])
    const serialized = JSON.stringify(result.messages)
    expect(serialized).not.toContain('未完成残片')
    expect(serialized).not.toContain('aborted')
    expect(result.messages.map((message) => message.role)).toEqual(['user', 'user', 'assistant'])
    const lastAssistant = result.messages[2]
    expect(lastAssistant?.role === 'assistant' ? lastAssistant.content : undefined)
      .toEqual([{ type: 'text', text: '新答案' }])

    // 被中断的 turn 发 turn_end.interrupted，不发 message_end；不泄露 aborted 终态
    const turnEnds = events.filter((event) => event.type === 'turn_end')
    expect(turnEnds).toHaveLength(2)
    expect(turnEnds[0]?.type === 'turn_end' ? turnEnds[0].interrupted : undefined).toBe(true)
    expect(turnEnds[1]?.type === 'turn_end' ? turnEnds[1].interrupted : undefined).toBeUndefined()
    expect(retryEvents(events, 'message_end')).toHaveLength(1)
    const runEnd = events.find((event) => event.type === 'run_end')
    expect(runEnd && runEnd.type === 'run_end' ? runEnd.reason : undefined).toBe('completed')
    expect(states).toContain('STREAMING_LLM->INTERRUPTING')
  })

  test('Given 重试退避等待中调用 interrupt(nextPrompt) When 等待取消 Then 发 retry_cancelled 且直接请求新问题', async () => {
    const loopRef: { current?: AgentLoop } = {}
    const events: KernelRunEvent[] = []
    const { gateway, calls } = createScriptedGateway([
      { error: assistantError('Error: stream_read_error') },
      { deltas: [{ channel: 'text', delta: '新回答' }], done: assistantText('新回答') },
    ])
    class LoopHolder {
      loop!: AgentLoop
    }
    const holder = new LoopHolder()
    holder.loop = createAgentSessionLoop({
      gateway,
      model: fakeModel,
      createUuid: createIdFactory(),
      retryPolicy: {
        maxRetries: 5,
        maxTotalRetries: 5,
        baseDelayMs: 10_000,
        maxDelayMs: 10_000,
        maxTotalDelayMs: 60_000,
        jitterRatio: 0,
      },
      onEvent: (event) => {
        events.push(event)
        if (event.type === 'retry_scheduled') {
          holder.loop.interrupt('中断后继续')
        }
      },
    })
    void loopRef
    const result = await holder.loop.prompt('原问题')
    expect(calls).toHaveLength(2)
    expect(result.terminalReason).toBe('completed')
    expect(result.turns).toBe(2)
    expect(retryEvents(events, 'retry_scheduled')).toHaveLength(1)
    const cancelled = retryEvents(events, 'retry_cancelled')[0]
    expect(cancelled && cancelled.type === 'retry_cancelled' ? cancelled.reason : undefined).toBe('interrupted')
    expect(retryEvents(events, 'retry_attempt')).toHaveLength(0)
    expect(result.messages.map((message) => message.role)).toEqual(['user', 'user', 'assistant'])
  })

  test('Given 工具执行中调用 interrupt(nextPrompt) When 工具响应 signal 中止 Then 立即结束工具并以新 prompt 进入下一轮', async () => {
    let toolSignalAborted = false
    const waitingTool = defineKernelTool({
      name: 'wait_tool',
      label: '等待工具',
      description: '等待直到被中止',
      parameters: Type.Object({}),
      readOnly: true,
      execute: async (_params, context) => {
        await new Promise<void>((_resolve, reject) => {
          if (context.signal?.aborted) {
            toolSignalAborted = true
            reject(new Error('aborted'))
            return
          }
          context.signal?.addEventListener('abort', () => {
            toolSignalAborted = true
            reject(new Error('aborted'))
          }, { once: true })
        })
        return { content: [{ type: 'text', text: 'never' }] }
      },
    })
    const { gateway, calls } = createScriptedGateway([
      { done: assistantToolUse([{ id: 'c1', name: 'wait_tool', arguments: {} }]) },
      { deltas: [{ channel: 'text', delta: '新答案' }], done: assistantText('新答案') },
    ])
    const events: KernelRunEvent[] = []
    let loopRef: AgentLoop | undefined
    loopRef = createAgentSessionLoop({
      gateway,
      model: fakeModel,
      createUuid: createIdFactory(),
      tools: [waitingTool],
      onEvent: (event) => {
        events.push(event)
        if (event.type === 'tool_start') {
          loopRef?.interrupt('换方向')
        }
      },
    })
    const result = await loopRef.prompt('开始')
    expect(toolSignalAborted).toBe(true)
    expect(result.terminalReason).toBe('completed')
    expect(result.turns).toBe(2)
    expect(calls).toHaveLength(2)
    expect(calls[1]?.context.messages.map((message) => message.role))
      .toEqual(['user', 'assistant', 'toolResult', 'user'])
    const serialized = JSON.stringify(result.messages)
    expect(serialized).not.toContain('never')
    expect(serialized).not.toContain('aborted')
    const toolEnd = events.find((event) => event.type === 'tool_end')
    expect(toolEnd && toolEnd.type === 'tool_end' ? toolEnd.isError : undefined).toBe(true)
  })

  test('Given 外部 abort() When 流挂起被中止 Then terminalReason=aborted 且不落盘 aborted 消息', async () => {
    let aborted = false
    const holder: { loop?: AgentLoop } = {}
    const { gateway } = createScriptedGateway([
      { deltas: [{ channel: 'text', delta: '残片' }], hangUntilAbort: true },
    ])
    const events: KernelRunEvent[] = []
    const loop = createAgentSessionLoop({
      gateway,
      model: fakeModel,
      createUuid: createIdFactory(),
      onEvent: (event) => {
        events.push(event)
        if (!aborted && event.type === 'assistant_delta') {
          aborted = true
          holder.loop?.abort()
        }
      },
    })
    holder.loop = loop
    const result = await loop.prompt('问题')
    expect(result.terminalReason).toBe('aborted')
    expect(result.messages.map((message) => message.role)).toEqual(['user'])
    expect(JSON.stringify(result.messages)).not.toContain('aborted')
    expect(retryEvents(events, 'message_end')).toHaveLength(0)
    const runEnd = events.find((event) => event.type === 'run_end')
    expect(runEnd && runEnd.type === 'run_end' ? runEnd.reason : undefined).toBe('aborted')
  })

  test('Given 工具执行期间入队 steer When 工具批次结束 Then 下一次 LLM 请求前注入 steer', async () => {
    const executed: string[] = []
    const probeTool = defineKernelTool({
      name: 'probe_tool',
      label: '探针工具',
      description: '记录参数并返回结果',
      parameters: Type.Object({ value: Type.String() }),
      execute: async (params) => {
        executed.push(params.value)
        return { content: [{ type: 'text', text: `done:${params.value}` }] }
      },
    })
    let steerUuid = ''
    const { loop, events, calls } = collectLoop({
      steps: [
        {
          done: assistantToolUse([
            { id: 'call-1', name: 'probe_tool', arguments: { value: 'x' } },
          ]),
        },
        { done: assistantText('收到转向') },
      ],
      loopOptions: { tools: [probeTool] },
      onEvent: (event, activeLoop) => {
        if (event.type === 'tool_start') {
          const queued = activeLoop.enqueue('转向指令', 'steer')
          steerUuid = queued.uuid
          expect(activeLoop.listQueued().map((item) => item.uuid)).toEqual([steerUuid])
        }
      },
    })
    const result = await loop.prompt('初始问题')
    expect(result.terminalReason).toBe('completed')
    expect(result.turns).toBe(2)
    expect(executed).toEqual(['x'])
    expect(loop.listQueued()).toEqual([])
    expect(calls).toHaveLength(2)

    const secondContext = calls[1]?.context.messages ?? []
    expect(secondContext.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'toolResult',
      'user',
    ])
    const steerMessage = secondContext[3]
    expect(steerMessage?.role === 'user' ? steerMessage.content : undefined).toBe('转向指令')
    expect(retryEvents(events, 'tool_start')).toHaveLength(1)
    expect(retryEvents(events, 'tool_end')).toHaveLength(1)
  })

  test('Given 无工具调用的准备收尾阶段入队 followUp When 收尾前 Then 注入 followUp 并继续下一轮', async () => {
    let followed = false
    const { loop, calls } = collectLoop({
      steps: [
        { done: assistantText('第一轮回答') },
        { done: assistantText('第二轮回答') },
      ],
      onEvent: (event, activeLoop) => {
        if (!followed && event.type === 'message_end') {
          followed = true
          activeLoop.enqueue('补充问题', 'followUp')
        }
      },
    })
    const result = await loop.prompt('初始问题')
    expect(result.terminalReason).toBe('completed')
    expect(result.turns).toBe(2)
    expect(calls).toHaveLength(2)
    expect(calls[1]?.context.messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'user',
    ])
    expect(result.messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
    ])
    expect(loop.listQueued()).toEqual([])
  })

  test('Given 队列项被 cancelQueued When 再执行 prompt Then 被撤销消息不注入请求', async () => {
    const { loop, calls } = collectLoop({
      steps: [{ done: assistantText('完成') }],
    })
    const queued = loop.enqueue('不应发送', 'steer', { uuid: 'cancel-me' })
    expect(loop.cancelQueued(queued.uuid)).toBe(true)
    expect(loop.cancelQueued('missing')).toBe(false)
    const result = await loop.prompt('唯一问题')
    expect(result.terminalReason).toBe('completed')
    expect(calls[0]?.context.messages).toHaveLength(1)
    expect(JSON.stringify(calls[0]?.context.messages)).not.toContain('不应发送')
  })
})

describe('AgentLoop 管线钩子与终止', () => {
  test('Given beforeRequest/onTurnEnd 钩子 When 运行 Then 钩子按顺序接收并应用覆盖', async () => {
    const order: string[] = []
    const { loop, calls, events } = collectLoop({
      steps: [{ done: assistantText('答案') }],
      loopOptions: {
        hooks: {
          beforeRequest: [
            (context) => {
              order.push(`beforeRequest-1-${context.attempt}`)
              return {
                systemPrompt: 'HOOK-SYSTEM',
                streamOptions: { maxTokens: 321 },
              }
            },
            (context) => {
              order.push(`beforeRequest-2-${context.context.systemPrompt ?? ''}`)
              return { messages: [...context.context.messages] }
            },
          ],
          onTurnEnd: [
            () => {
              order.push('onTurnEnd-1')
            },
            () => {
              order.push('onTurnEnd-2')
              return { terminate: true }
            },
          ],
        },
      },
    })
    const result = await loop.prompt('问题')
    expect(order).toEqual([
      'beforeRequest-1-0',
      'beforeRequest-2-HOOK-SYSTEM',
      'onTurnEnd-1',
      'onTurnEnd-2',
    ])
    expect(calls[0]?.context.systemPrompt).toBe('HOOK-SYSTEM')
    expect(calls[0]?.options.maxTokens).toBe(321)
    expect(result.terminalReason).toBe('terminated')
    expect(retryEvents(events, 'turn_end')).toHaveLength(1)
  })

  test('Given beforeToolCall/afterToolCall 钩子 When 工具执行 Then 改写入参与结果', async () => {
    const seen: string[] = []
    const tool = defineKernelTool({
      name: 'echo_tool',
      label: '回显',
      description: '回显入参',
      parameters: Type.Object({ value: Type.String() }),
      execute: async (params) => {
        seen.push(params.value)
        return { content: [{ type: 'text', text: `raw:${params.value}` }] }
      },
    })
    const afterSeen: string[] = []
    const { loop, events } = collectLoop({
      steps: [
        { done: assistantToolUse([{ id: 'c1', name: 'echo_tool', arguments: { value: 'old' } }]) },
        { done: assistantText('done') },
      ],
      loopOptions: {
        tools: [tool],
        hooks: {
          beforeToolCall: [
            (context) => {
              const value = (context.input as { value: string }).value
              return { updatedInput: { value: `${value}-updated` } }
            },
          ],
          afterToolCall: [
            (context) => {
              const first = context.result.content[0]
              afterSeen.push(first && first.type === 'text' ? first.text : '')
              return {
                result: {
                  content: [{ type: 'text', text: 'transformed' }],
                  isError: false,
                },
              }
            },
          ],
        },
      },
    })
    const result = await loop.prompt('调用工具')
    expect(seen).toEqual(['old-updated'])
    expect(afterSeen).toEqual(['raw:old-updated'])
    expect(result.terminalReason).toBe('completed')
    const toolEnd = events.find((event) => event.type === 'tool_end')
    expect(toolEnd && toolEnd.type === 'tool_end' ? toolEnd.result.content : undefined)
      .toEqual([{ type: 'text', text: 'transformed' }])
    const toolResultMessage = result.messages.find((message) => message.role === 'toolResult')
    expect(toolResultMessage && toolResultMessage.role === 'toolResult'
      ? toolResultMessage.content
      : undefined).toEqual([{ type: 'text', text: 'transformed' }])
  })

  test('Given 工具返回 terminate: true When 工具批次结算 Then 主循环以 terminated 安全结束', async () => {
    const compactTool = defineKernelTool({
      name: 'CompactContext',
      label: '压缩上下文',
      description: '测试用终止工具',
      parameters: Type.Object({ reason: Type.String() }),
      execute: async () => ({
        content: [{ type: 'text', text: '已压缩' }],
        terminate: true,
      }),
    })
    const { loop, events, calls } = collectLoop({
      steps: [
        {
          done: assistantToolUse([
            { id: 'c1', name: 'CompactContext', arguments: { reason: 'test' } },
          ]),
        },
      ],
      loopOptions: { tools: [compactTool] },
    })
    const result = await loop.prompt('压缩')
    expect(result.terminalReason).toBe('terminated')
    expect(calls).toHaveLength(1)
    expect(events.some((event) => event.type === 'tool_end')).toBe(true)
    const runEnd = events.find((event) => event.type === 'run_end')
    expect(runEnd && runEnd.type === 'run_end' ? runEnd.reason : undefined).toBe('terminated')
  })
})

describe('AgentLoop RuntimeGuard 硬限制', () => {
  test('Given maxTurns=1 且助手调用工具 When 工具结算后准备下一轮 Then 触发 max_turns 并清空队列', async () => {
    const tool = defineKernelTool({
      name: 'quick_tool',
      label: '快工具',
      description: '快速返回',
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    })
    const { loop, calls } = collectLoop({
      steps: [
        { done: assistantToolUse([{ id: 'c1', name: 'quick_tool', arguments: {} }]) },
        { done: assistantText('不会到达的第二轮') },
      ],
      loopOptions: {
        tools: [tool],
        guard: { maxTurns: 1 },
      },
      onEvent: (event, activeLoop) => {
        if (event.type === 'tool_start') {
          activeLoop.enqueue('被清理的转向', 'steer')
        }
      },
    })
    const result = await loop.prompt('开始')
    expect(result.terminalReason).toBe('max_turns')
    expect(result.turns).toBe(1)
    expect(calls).toHaveLength(1)
    expect(loop.listQueued()).toEqual([])
    expect(JSON.stringify(result.messages)).not.toContain('被清理的转向')
  })

  test('Given maxBudgetUsd 在首轮响应后超限 When 检查预算 Then 跳过工具执行并以 max_budget_usd 收束', async () => {
    const tool = defineKernelTool({
      name: 'budget_tool',
      label: '预算工具',
      description: '不应执行',
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: 'text', text: 'tool ran' }] }),
    })
    const { loop, events, calls } = collectLoop({
      steps: [
        {
          done: assistantToolUse([{ id: 'c1', name: 'budget_tool', arguments: {} }], {
            usage: makeUsage(0.05),
          }),
        },
      ],
      loopOptions: {
        tools: [tool],
        guard: { maxBudgetUsd: 0.03 },
      },
      onEvent: (event, activeLoop) => {
        if (event.type === 'assistant_delta') {
          activeLoop.enqueue('预算外队列', 'followUp')
        }
      },
    })
    const result = await loop.prompt('花很多钱')
    expect(result.terminalReason).toBe('max_budget_usd')
    expect(result.turns).toBe(1)
    expect(calls).toHaveLength(1)
    expect(retryEvents(events, 'tool_start')).toHaveLength(0)
    expect(loop.listQueued()).toEqual([])
    expect(JSON.stringify(result.messages)).not.toContain('预算外队列')
  })
})
