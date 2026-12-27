import { describe, expect, test } from 'bun:test'
import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { Type } from 'typebox'
import type { Api, Model } from '@earendil-works/pi-ai'
import type { KernelRunEvent } from '../types/events.ts'
import type { KernelAssistantContentBlock } from '../types/content.ts'
import type { KernelAssistantMessage, KernelUserMessage } from '../types/message.ts'
import type { KernelSessionOptions } from './kernel-session.ts'
import {
  COMPACTION_CONTINUATION_PROMPT,
} from './compaction-engine.ts'
import { createKernelSession, type KernelSession } from './kernel-session.ts'
import {
  OUTPUT_RECOVERY_FINAL_INSTRUCTION,
  OUTPUT_RECOVERY_INSTRUCTION,
} from './output-recovery.ts'
import { SessionTreeStore, validateToolCallPairing } from '../session/session-tree-store.ts'
import {
  assistantError,
  assistantText,
  assistantToolUse,
  createScriptedGateway,
  fakeModel,
  makeUsage,
  type ScriptedGatewayOptions,
  type ScriptedStep,
  type ScriptedStepFactory,
} from '../loop/test-helpers.ts'
import { createTempWorkspace } from '../tools/test-helpers.ts'

function summaryComplete(summary: string): NonNullable<ScriptedGatewayOptions['complete']> {
  return (model: Model<Api>): KernelAssistantMessage => ({
    role: 'assistant',
    content: [{ type: 'text', text: summary }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: makeUsage(),
    stopReason: 'stop',
    timestamp: Date.now(),
  })
}

function lengthMessage(
  content: KernelAssistantContentBlock[],
  outputTokens: number,
): KernelAssistantMessage {
  return {
    role: 'assistant',
    content,
    api: fakeModel.api,
    provider: fakeModel.provider,
    model: fakeModel.id,
    usage: { ...makeUsage(), output: outputTokens },
    stopReason: 'length',
    timestamp: Date.now(),
  }
}

function createHarness(options: {
  steps: Array<ScriptedStep | ScriptedStepFactory>
  gatewayOptions?: ScriptedGatewayOptions
  session?: Partial<KernelSessionOptions>
  store?: SessionTreeStore
  model?: Model<Api>
}) {
  const { gateway, calls, completeCalls } = createScriptedGateway(
    options.steps,
    options.gatewayOptions,
  )
  const store = options.store
    ?? SessionTreeStore.inMemory({ sessionId: 'kernel-session', cwd: '/workspace', createdAt: 1 })
  const model = options.model ?? fakeModel
  const events: KernelRunEvent[] = []
  const userOnEvent = options.session?.onEvent
  const session = createKernelSession({
    store,
    gateway,
    model,
    ...options.session,
    onEvent: (event) => {
      events.push(event)
      userOnEvent?.(event)
    },
  })
  return { session, store, gateway, calls, completeCalls, events, model }
}

describe('KernelSession 单源会话与回合后钩子', () => {
  test('Given LiveCompact 在回合结束写 context_edit When 下一轮请求 Then 投影生效且原始消息不篡改', async () => {
    const probeTool = {
      name: 'probe',
      label: '探针',
      description: '探针工具',
      parameters: Type.Object({}),
      readOnly: true,
      execute: async () => ({ content: [{ type: 'text' as const, text: 'raw tool result' }] }),
    }
    let liveCalls = 0
    const harness = createHarness({
      steps: [
        { done: assistantToolUse([{ id: 'c1', name: 'probe', arguments: {} }]) },
        { done: assistantText('final answer') },
      ],
      session: {
        tools: [probeTool],
        compaction: { autoThreshold: false },
        pipelineHooks: {
          liveCompactHook: (input) => {
            liveCalls += 1
            if (liveCalls > 1) {
              return { edited: 0 }
            }
            const target = [...input.projection.entries]
              .reverse()
              .find((entry) =>
                entry.sourceEntry.type === 'message'
                && entry.sourceEntry.message.role === 'toolResult')
            if (!target) {
              return { edited: 0 }
            }
            input.store.appendContextEdit(
              target.sourceEntry.id,
              { content: [{ type: 'text', text: 'edited by live compact' }] },
              'live-compact',
            )
            return { edited: 1 }
          },
        },
      },
    })

    const result = await harness.session.prompt('hello', { uuid: 'user-1' })
    expect(result.terminalReason).toBe('completed')
    expect(result.turns).toBe(2)
    expect(liveCalls).toBe(2)
    expect(harness.calls).toHaveLength(2)
    expect(harness.completeCalls).toHaveLength(0)

    // 第一轮请求来自 store 投影（含本次用户消息且只记录一次）
    expect(harness.calls[0]?.context.messages).toHaveLength(1)
    expect(harness.calls[0]?.context.messages[0]?.uuid).toBe('user-1')
    expect(harness.calls[0]?.context.messages[0]?.role).toBe('user')

    // 第二轮请求已应用 context_edit 投影
    const secondMessages = harness.calls[1]?.context.messages ?? []
    expect(secondMessages.map((message) => message.role))
      .toEqual(['user', 'assistant', 'toolResult'])
    const projectedToolResult = secondMessages[2]
    expect(projectedToolResult?.role === 'toolResult'
      ? projectedToolResult.content
      : undefined).toEqual([{ type: 'text', text: 'edited by live compact' }])
    const assistantTool = secondMessages[1]
    expect(assistantTool?.role === 'assistant'
      ? assistantTool.content.some((block) => block.type === 'toolCall' && block.id === 'c1')
      : false).toBe(true)

    // 原始条目保持原样，context_edit 只追加
    const rawToolResult = harness.store.getEntries()
      .find((entry) => entry.type === 'message' && entry.message.role === 'toolResult')
    expect(rawToolResult?.type === 'message' && rawToolResult.message.role === 'toolResult'
      ? rawToolResult.message.content
      : undefined).toEqual([{ type: 'text', text: 'raw tool result' }])
    const editEntry = harness.store.getEntries()
      .find((entry) => entry.type === 'context_edit')
    expect(editEntry).toMatchObject({ source: 'live-compact' })
    expect(harness.store.getEntries().map((entry) => entry.type)).toEqual([
      'message',
      'message',
      'message',
      'context_edit',
      'message',
    ])
    expect(harness.store.getEntries().filter((entry) => entry.type === 'message'))
      .toHaveLength(4)

    const editedEvents = harness.events.filter((event) => event.type === 'context_edited')
    expect(editedEvents).toHaveLength(1)
    expect(editedEvents[0]).toMatchObject({ count: 1, source: 'live-compact', turn: 1 })
    expect(harness.session.messages.map((message) => message.role))
      .toEqual(['user', 'assistant', 'toolResult', 'assistant'])
    expect(result.messages).toEqual(harness.session.messages)
  })

  test('Given 宿主注入 sanitizeImages/persona/projectInstruction/payloadTransformers When prompt Then 请求上下文按管线生效', async () => {
    const harness = createHarness({
      steps: [{ done: assistantText('ok') }],
      session: {
        systemPrompt: 'BASE',
        compaction: { autoThreshold: false },
        pipelineHooks: {
          sanitizeImages: (messages) => messages.map((message) => {
            if (message.role !== 'user' || typeof message.content === 'string') {
              return message
            }
            return {
              ...message,
              content: message.content.map((block) =>
                block.type === 'image'
                  ? { type: 'text' as const, text: '[image sanitized]' }
                  : block),
            }
          }),
          injectPersonaPrimer: (input) => ({
            systemPrompt: `${input.systemPrompt ?? ''}\nPERSONA`,
          }),
          projectInstructionHook: (input) => ({
            systemPrompt: `${input.systemPrompt ?? ''}\nPROJECT`,
          }),
          payloadTransformers: [
            (payload) => ({
              ...(payload as Record<string, unknown>),
              transformed: true,
            }),
          ],
        },
      },
    })
    const userMessage: KernelUserMessage = {
      role: 'user',
      content: [
        { type: 'text', text: '看图片' },
        { type: 'image', data: 'abc', mimeType: 'image/png' },
      ],
      timestamp: 1,
      uuid: 'img-user',
    }
    const result = await harness.session.prompt(userMessage)
    expect(result.terminalReason).toBe('completed')
    expect(harness.calls).toHaveLength(1)
    const context = harness.calls[0]?.context
    expect(context?.systemPrompt).toBe('BASE\nPERSONA\nPROJECT')
    const first = context?.messages[0]
    expect(first?.role === 'user' ? first.content : undefined)
      .toEqual([
        { type: 'text', text: '看图片' },
        { type: 'text', text: '[image sanitized]' },
      ])
    expect(harness.calls[0]?.payload).toEqual({ probe: true, transformed: true })
  })

  test('Given followUp 队列消息 When 无工具回合收尾前注入 Then 写入 store 并在下一轮请求生效', async () => {
    let sessionRef: KernelSession | undefined
    let enqueued = false
    const harness = createHarness({
      steps: [
        { done: assistantText('first') },
        { done: assistantText('second') },
      ],
      session: {
        compaction: { autoThreshold: false },
        onEvent: (event) => {
          if (!enqueued && event.type === 'message_end' && sessionRef) {
            enqueued = true
            sessionRef.enqueue('补充问题', 'followUp')
          }
        },
      },
    })
    sessionRef = harness.session
    const result = await harness.session.prompt('主问题')
    expect(enqueued).toBe(true)
    expect(result.terminalReason).toBe('completed')
    expect(result.turns).toBe(2)
    expect(harness.calls).toHaveLength(2)
    expect(harness.calls[1]?.context.messages.map((message) => message.role))
      .toEqual(['user', 'assistant', 'user'])
    const followMsg = harness.calls[1]?.context.messages[2]
    expect(followMsg?.role === 'user' ? followMsg.content : undefined).toBe('补充问题')
    expect(harness.store.getEntries()
      .filter((entry) => entry.type === 'message')
      .map((entry) => entry.message.role))
      .toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(harness.session.messages.map((message) => message.role))
      .toEqual(['user', 'assistant', 'user', 'assistant'])
  })
})

describe('KernelSession OutputRecovery 端到端', () => {
  test('Given 连续两次输出触顶且第二次纯 thinking When prompt Then 两段式恢复并自动续跑完成', async () => {
    const max100Model: Model<Api> = { ...fakeModel, id: 'max-100', maxTokens: 100 }
    const harness = createHarness({
      model: max100Model,
      steps: [
        { done: lengthMessage([{ type: 'text', text: '被截断正文' }], 100) },
        { done: lengthMessage([{ type: 'thinking', thinking: '继续推理' }], 100) },
        { done: assistantText('最终完成') },
      ],
      session: { compaction: { autoThreshold: false } },
    })
    const result = await harness.session.prompt('长任务')
    expect(result.terminalReason).toBe('completed')
    expect(result.outputRecoveries).toBe(2)
    expect(result.turns).toBe(3)
    expect(harness.calls).toHaveLength(3)

    expect(harness.calls[1]?.context.messages.map((message) => message.role))
      .toEqual(['user', 'assistant', 'user'])
    const recovery1 = harness.calls[1]?.context.messages[2]
    expect(recovery1?.role === 'user' ? recovery1.content : undefined)
      .toBe(OUTPUT_RECOVERY_INSTRUCTION)
    const lastCallMessages = harness.calls[2]?.context.messages ?? []
    expect(lastCallMessages.map((message) => message.role))
      .toEqual(['user', 'assistant', 'user', 'assistant', 'user'])
    const recovery2 = lastCallMessages[4]
    expect(recovery2?.role === 'user' ? recovery2.content : undefined)
      .toBe(OUTPUT_RECOVERY_FINAL_INSTRUCTION)

    const customEntries = harness.store.getEntries()
      .filter((entry) => entry.type === 'message' && entry.message.role === 'custom')
    expect(customEntries).toHaveLength(2)
    const customTypes = customEntries.map((entry) =>
      entry.type === 'message' && entry.message.role === 'custom'
        ? entry.message.customType
        : '')
    expect(customTypes).toEqual([
      'live-compact-output-recovery',
      'live-compact-output-recovery-final',
    ])
    expect(customEntries.every((entry) =>
      entry.type === 'message'
      && entry.message.role === 'custom'
      && entry.message.display === false)).toBe(true)

    const recoveryEvents = harness.events.filter((event) => event.type === 'output_recovery')
    expect(recoveryEvents.map((event) =>
      event.type === 'output_recovery' ? [event.action, event.kind, event.attempt] : [])).toEqual([
      ['recovered', 'output-recovery', 1],
      ['recovered', 'output-recovery-final', 2],
    ])
    expect(harness.session.messages.map((message) => message.role))
      .toEqual(['user', 'assistant', 'custom', 'assistant', 'custom', 'assistant'])
  })
})

describe('KernelSession Compaction 端到端', () => {
  test('Given 上下文溢出错误 When prompt Then 自动压缩并携带续跑提示词继续完成', async () => {
    const harness = createHarness({
      steps: [
        { error: assistantError('prompt is too long: 210000 tokens > 200000 maximum') },
        { done: assistantText('继续后完成') },
      ],
      gatewayOptions: {
        complete: summaryComplete('溢出压缩摘要'),
        isContextOverflow: (message) =>
          message.errorMessage?.includes('prompt is too long') ?? false,
      },
      session: {
        compaction: { autoThreshold: false, keepRecentTokens: 1 },
      },
    })
    const result = await harness.session.prompt('长对话内容')
    expect(result.terminalReason).toBe('completed')
    expect(result.automaticCompactions).toBe(1)
    expect(result.turns).toBe(2)
    expect(harness.calls).toHaveLength(2)
    expect(harness.completeCalls).toHaveLength(1)

    const compactionEntry = harness.store.getEntries()
      .find((entry) => entry.type === 'compaction')
    expect(compactionEntry).toMatchObject({
      type: 'compaction',
      summary: '溢出压缩摘要',
      reason: 'overflow',
    })
    expect(harness.calls[1]?.context.messages.map((message) => message.role))
      .toEqual(['user', 'assistant', 'user'])
    const summaryMessage = harness.calls[1]?.context.messages[0]
    expect(summaryMessage?.role === 'user' && typeof summaryMessage.content === 'string'
      ? summaryMessage.content
      : '').toContain('溢出压缩摘要')
    const continuation = harness.calls[1]?.context.messages[2]
    expect(continuation?.role === 'user' ? continuation.content : undefined)
      .toBe(COMPACTION_CONTINUATION_PROMPT)

    const compactionEvents = harness.events.filter((event) =>
      event.type === 'compaction_start' || event.type === 'compaction_end')
    expect(compactionEvents[0]).toMatchObject({ type: 'compaction_start', reason: 'overflow' })
    expect(compactionEvents[1]).toMatchObject({
      type: 'compaction_end',
      reason: 'overflow',
      status: 'compacted',
      entryId: compactionEntry?.id,
    })
    // 续跑提示词以用户消息写入 single-source store
    expect(harness.store.getEntries()
      .filter((entry) => entry.type === 'message')
      .map((entry) => entry.message.role))
      .toEqual(['user', 'assistant', 'user', 'assistant'])
  })

  test('Given 低 contextWindow 且阈值触发 When 回合结束 Then 自动写入 threshold compaction', async () => {
    const store = SessionTreeStore.inMemory({ sessionId: 'threshold', cwd: '/workspace', createdAt: 1 })
    store.appendMessage({ role: 'user', content: `历史用户${'x'.repeat(400)}`, timestamp: 1 })
    store.appendMessage(assistantText(`历史助手${'y'.repeat(400)}`))
    const smallWindow: Model<Api> = { ...fakeModel, id: 'small-window', contextWindow: 100 }
    const harness = createHarness({
      store,
      model: smallWindow,
      steps: [{ done: assistantText('ok') }],
      gatewayOptions: { complete: summaryComplete('阈值压缩摘要') },
      session: {
        compaction: {
          autoThreshold: true,
          reserveTokens: 10,
          keepRecentTokens: 1,
        },
      },
    })
    const result = await harness.session.prompt('当前问题')
    expect(result.terminalReason).toBe('completed')
    expect(harness.completeCalls).toHaveLength(1)
    const compactionEntry = store.getEntries().find((entry) => entry.type === 'compaction')
    expect(compactionEntry).toMatchObject({
      type: 'compaction',
      summary: '阈值压缩摘要',
      reason: 'threshold',
    })
    const endEvent = harness.events.find((event) =>
      event.type === 'compaction_end' && event.reason === 'threshold')
    expect(endEvent).toMatchObject({ status: 'compacted' })
    expect(result.messages).toHaveLength(2)
    const summary = result.messages[0]
    expect(summary?.role === 'user' && typeof summary.content === 'string' ? summary.content : '')
      .toContain('阈值压缩摘要')
    expect(result.messages[1]?.role).toBe('assistant')
    expect(validateToolCallPairing(result.messages).ok).toBe(true)
  })

  test('Given CompactContext 工具终止当前轮 When 工具结算 Then 自动压缩并续跑完成', async () => {
    const compactTool = {
      name: 'CompactContext',
      label: '压缩上下文',
      description: '请求压缩并终止当前主循环',
      parameters: Type.Object({}),
      execute: async () => ({
        content: [{ type: 'text' as const, text: 'compressed' }],
        terminate: true,
      }),
    }
    const harness = createHarness({
      steps: [
        { done: assistantToolUse([{ id: 'cc-1', name: 'CompactContext', arguments: {} }]) },
        { done: assistantText('压缩后继续完成') },
      ],
      gatewayOptions: { complete: summaryComplete('工具压缩摘要') },
      session: {
        tools: [compactTool],
        compaction: { autoThreshold: false, keepRecentTokens: 1 },
      },
    })
    const result = await harness.session.prompt('需要压缩的任务')
    expect(result.terminalReason).toBe('completed')
    expect(result.automaticCompactions).toBe(1)
    expect(result.turns).toBe(2)
    expect(harness.completeCalls).toHaveLength(1)
    const compactionEntry = harness.store.getEntries()
      .find((entry) => entry.type === 'compaction')
    expect(compactionEntry).toMatchObject({ reason: 'tool', summary: '工具压缩摘要' })
    expect(harness.calls[1]?.context.messages.map((message) => message.role))
      .toEqual(['user', 'assistant', 'toolResult', 'user'])
    const continuation = harness.calls[1]?.context.messages[3]
    expect(continuation?.role === 'user' ? continuation.content : undefined)
      .toBe(COMPACTION_CONTINUATION_PROMPT)
    expect(validateToolCallPairing(result.messages).ok).toBe(true)
    // 压缩后保留的 assistant toolCall 与 toolResult 配对完整
    const assistantTool = result.messages.find((message) => message.role === 'assistant')
    expect(assistantTool?.role === 'assistant'
      ? assistantTool.content.some((block) => block.type === 'toolCall' && block.id === 'cc-1')
      : false).toBe(true)
    const toolResult = result.messages.find((message) => message.role === 'toolResult')
    expect(toolResult?.role === 'toolResult' ? toolResult.toolCallId : undefined).toBe('cc-1')
    const compactEnd = harness.events.find((event) =>
      event.type === 'compaction_end' && event.reason === 'tool')
    expect(compactEnd).toMatchObject({ status: 'compacted' })
  })

  test('Given 空会话 When 手动 compact Then 发出 start/end noop 事件且不调用模型', async () => {
    const harness = createHarness({ steps: [] })
    const result = await harness.session.compact()
    expect(result).toEqual({ status: 'noop', reason: 'empty' })
    expect(harness.completeCalls).toHaveLength(0)
    const start = harness.events.find((event) => event.type === 'compaction_start')
    expect(start).toMatchObject({ reason: 'manual' })
    const end = harness.events.find((event) => event.type === 'compaction_end')
    expect(end).toMatchObject({ reason: 'manual', status: 'noop', noopReason: 'empty' })
  })
})

describe('KernelSession fork / rewind 委派', () => {
  test('Given 会话完成一轮 When fork 与 rewind Then 导出分支文件并切换 leaf 投影', async () => {
    const workspace = await createTempWorkspace()
    try {
      const harness = createHarness({
        steps: [{ done: assistantText('回答') }],
        session: { compaction: { autoThreshold: false } },
      })
      const result = await harness.session.prompt('问题')
      expect(result.terminalReason).toBe('completed')
      const assistantEntry = harness.store.getEntries()
        .find((entry) => entry.type === 'message' && entry.message.role === 'assistant')
      if (!assistantEntry) throw new Error('缺少 assistant 条目')

      const destPath = path.join(workspace.dir, 'fork.jsonl')
      const forked = harness.session.fork(destPath, { sessionId: 'fork-session' })
      expect(forked.getEntries()).toHaveLength(2)
      expect(forked.getHeader().forkedFrom?.entryId).toBe(assistantEntry.id)
      await fs.access(destPath)

      if (assistantEntry.type !== 'message') {
        throw new Error('条目类型错误')
      }
      const rewound = harness.session.rewind(assistantEntry.uuid)
      expect(rewound.id).toBe(assistantEntry.id)
      expect(harness.store.getLeafId()).toBe(assistantEntry.id)
      expect(harness.session.messages.map((message) => message.role))
        .toEqual(['user', 'assistant'])
    } finally {
      await workspace.cleanup()
    }
  })
})
