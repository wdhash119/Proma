import { describe, expect, test } from 'bun:test'
import { Type } from 'typebox'
import type { KernelMessage } from '../types/message.ts'
import { SessionTreeStore } from '../session/session-tree-store.ts'
import { OutputRecoveryController } from './output-recovery.ts'
import { ContextPipeline, convertSelfInjectedMessages } from './context-pipeline.ts'
import { fakeModel, makeUsage } from '../loop/test-helpers.ts'

function messageText(message: KernelMessage | undefined): string {
  if (!message) return ''
  if (message.role === 'user') {
    return typeof message.content === 'string'
      ? message.content
      : message.content.map((block) => (block.type === 'text' ? block.text : `[${block.type}]`)).join('|')
  }
  if (message.role === 'assistant') {
    return message.content.map((block) => (block.type === 'text' ? block.text : `[${block.type}]`)).join('|')
  }
  if (message.role === 'custom') {
    return typeof message.content === 'string'
      ? message.content
      : message.content.map((block) => (block.type === 'text' ? block.text : `[${block.type}]`)).join('|')
  }
  return message.content.map((block) => (block.type === 'text' ? block.text : `[${block.type}]`)).join('|')
}

describe('ContextPipeline 请求构建与宿主钩子', () => {
  test('Given 含图片/自注入恢复消息的投影 When build Then 依次执行 sanitizeImages → persona → projectInstruction 并转换恢复消息', async () => {
    const store = SessionTreeStore.inMemory({ sessionId: 'pipe', cwd: '/workspace', createdAt: 1 })
    store.appendMessage({
      role: 'user',
      content: [
        { type: 'text', text: '请看图' },
        { type: 'image', data: 'base64-data', mimeType: 'image/png' },
      ],
      timestamp: 1,
    })
    const recovery = new OutputRecoveryController({ now: () => 20 }).evaluate({
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: '截断' }],
        api: fakeModel.api,
        provider: fakeModel.provider,
        model: fakeModel.id,
        usage: { ...makeUsage(), output: 100 },
        stopReason: 'length',
        timestamp: 2,
      },
      maxTokens: 100,
      hasPendingUserInput: false,
      aborted: false,
    })
    if (recovery.action !== 'recover') throw new Error('应触发恢复')
    store.appendMessage(recovery.message)
    store.appendMessage({
      role: 'custom',
      customType: 'session-note',
      content: '仅展示注释',
      display: true,
      timestamp: 21,
    })

    const order: string[] = []
    const pipeline = new ContextPipeline({
      systemPrompt: 'BASE',
      hooks: {
        sanitizeImages: (messages) => {
          order.push('sanitize')
          return messages.map((message) => {
            if (message.role !== 'user' || typeof message.content === 'string') {
              return message
            }
            return {
              ...message,
              content: message.content.map((block) =>
                block.type === 'image' ? { type: 'text' as const, text: '[image removed]' } : block),
            }
          })
        },
        injectPersonaPrimer: (input) => {
          order.push('persona')
          expect(input.systemPrompt).toBe('BASE')
          return { systemPrompt: `${input.systemPrompt ?? ''}\nPERSONA` }
        },
        projectInstructionHook: (input) => {
          order.push('project')
          expect(input.systemPrompt).toContain('PERSONA')
          return { systemPrompt: `${input.systemPrompt ?? ''}\nPROJECT` }
        },
      },
    })

    const built = await pipeline.build({
      store,
      turn: 1,
      tools: [{ name: 'read', description: '读取', parameters: Type.Object({}) }],
    })
    expect(order).toEqual(['sanitize', 'persona', 'project'])
    expect(built.context.systemPrompt).toBe('BASE\nPERSONA\nPROJECT')
    expect(built.context.tools?.map((tool) => tool.name)).toEqual(['read'])
    expect(built.context.messages.map((message) => message.role))
      .toEqual(['user', 'user', 'custom'])
    expect(messageText(built.context.messages[0])).toBe('请看图|[image removed]')
    expect(built.context.messages[1]?.role === 'user'
      ? built.context.messages[1].content
      : undefined).toContain('上一条回复因触发输出长度上限被截断')
    expect(built.context.messages[2]?.role).toBe('custom')
  })

  test('Given 被篡改的恢复 custom 消息 When convertSelfInjectedMessages Then 只有严格匹配项转换为 user', () => {
    const recovery = new OutputRecoveryController().evaluate({
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'x' }],
        api: 'a',
        provider: 'p',
        model: 'm',
        usage: { ...makeUsage(), output: 10 },
        stopReason: 'length',
        timestamp: 1,
      },
      maxTokens: 10,
      hasPendingUserInput: false,
      aborted: false,
    })
    if (recovery.action !== 'recover') throw new Error('应触发恢复')
    const converted = convertSelfInjectedMessages([
      recovery.message,
      { ...recovery.message, content: '被篡改' },
      { role: 'custom', customType: 'other', content: '普通注释', timestamp: 2 },
    ])
    expect(converted.map((message) => message.role)).toEqual(['user', 'custom', 'custom'])
    expect(converted[0]?.role === 'user' ? converted[0].content : undefined)
      .toBe(recovery.message.content)
  })
})

describe('ContextPipeline liveCompact 与 payloadTransformers', () => {
  test('Given liveCompactHook 追加 context_edit When runLiveCompact Then 返回新增编辑条目与数量', async () => {
    const store = SessionTreeStore.inMemory({ sessionId: 'live', cwd: '/x', createdAt: 1 })
    const target = store.appendMessage({
      role: 'user',
      content: 'x'.repeat(500),
      timestamp: 1,
    })
    let calls = 0
    const pipeline = new ContextPipeline({
      hooks: {
        liveCompactHook: (input) => {
          calls += 1
          if (calls > 1) {
            return { edited: 0 }
          }
          input.store.appendContextEdit(target.id, {
            content: [{ type: 'text', text: '[live compact card]' }],
          }, 'live-compact')
          return { edited: 1 }
        },
      },
    })
    const first = await pipeline.runLiveCompact({
      store,
      projection: store.buildProjection(),
      turn: 1,
    })
    expect(first.editedCount).toBe(1)
    expect(first.entries).toHaveLength(1)
    expect(first.entries[0]).toMatchObject({
      type: 'context_edit',
      targetId: target.id,
      source: 'live-compact',
    })
    const second = await pipeline.runLiveCompact({
      store,
      projection: store.buildProjection(),
    })
    expect(second.editedCount).toBe(0)
    expect(second.entries).toEqual([])
    const liveMessages = store.buildProjection().messages
    const firstLive = liveMessages[0]
    expect(firstLive?.role === 'user' ? firstLive.content : undefined)
      .toEqual([{ type: 'text', text: '[live compact card]' }])
  })

  test('Given payloadTransformers When transformPayload / composePayloadHook Then 链式改写且 undefined 保持当前值', async () => {
    const pipeline = new ContextPipeline({
      hooks: {
        payloadTransformers: [
          async (payload) => {
            const record = payload as { steps?: string[] }
            return {
              ...(payload as Record<string, unknown>),
              steps: [...(record.steps ?? []), 'a'],
            }
          },
          () => undefined,
          (payload) => {
            const record = payload as { steps?: string[] }
            return {
              ...(payload as Record<string, unknown>),
              steps: [...(record.steps ?? []), 'c'],
            }
          },
        ],
      },
    })
    const transformed = await pipeline.transformPayload({ base: true }, fakeModel)
    expect(transformed).toEqual({ base: true, steps: ['a', 'c'] })

    const composed = pipeline.composePayloadHook(async (payload) => ({
      ...(payload as Record<string, unknown>),
      steps: ['base'],
    }))
    const result = await composed?.({ base: true }, fakeModel)
    expect(result).toEqual({ base: true, steps: ['base', 'a', 'c'] })

    const noTransformers = new ContextPipeline({})
    const baseHook = (payload: unknown): unknown => payload
    expect(noTransformers.composePayloadHook(baseHook)).toBe(baseHook)
    expect(await noTransformers.transformPayload({ untouched: true }, fakeModel))
      .toEqual({ untouched: true })
  })
})
