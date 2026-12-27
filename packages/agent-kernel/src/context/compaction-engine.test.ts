import { describe, expect, test } from 'bun:test'
import type { Api, Model } from '@earendil-works/pi-ai'
import type { PiAiGateway } from '../types/gateway.ts'
import type { KernelAssistantMessage, KernelContext, KernelMessage } from '../types/message.ts'
import type { KernelStreamOptions } from '../types/gateway.ts'
import {
  COMPACTION_CONTINUATION_PROMPT,
  MAX_AUTOMATIC_COMPACTION_CONTINUATIONS,
  compactSession,
  estimateMessageTokens,
  estimateMessagesTokens,
  findSafeCompactionCut,
  planCompactionContinuation,
  shouldTriggerThresholdCompaction,
} from './compaction-engine.ts'
import { SessionTreeStore, validateToolCallPairing } from '../session/session-tree-store.ts'
import { assistantText, fakeModel, makeUsage } from '../loop/test-helpers.ts'

const model: Model<Api> = fakeModel

interface SummaryCall {
  model: Model<Api>
  context: KernelContext
  options: KernelStreamOptions
}

function createSummaryGateway(
  options: {
    summary?: string
    response?: (model: Model<Api>, context: KernelContext) => KernelAssistantMessage | Promise<KernelAssistantMessage>
  } = {},
): { gateway: Pick<PiAiGateway, 'complete'>; calls: SummaryCall[] } {
  const calls: SummaryCall[] = []
  const gateway: Pick<PiAiGateway, 'complete'> = {
    complete: async (requestModel, context, requestOptions = {}) => {
      calls.push({ model: requestModel, context, options: requestOptions })
      if (options.response) {
        return await options.response(requestModel, context)
      }
      return {
        role: 'assistant',
        content: [{ type: 'text', text: options.summary ?? '结构化交接摘要' }],
        api: requestModel.api,
        provider: requestModel.provider,
        model: requestModel.id,
        usage: makeUsage(),
        stopReason: 'stop',
        timestamp: Date.now(),
      }
    },
  }
  return { gateway, calls }
}

function makeToolCallMessage(callIds: string[]): KernelAssistantMessage {
  return {
    role: 'assistant',
    content: callIds.map((callId) => ({
      type: 'toolCall' as const,
      id: callId,
      name: 'read',
      arguments: {},
    })),
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: makeUsage(),
    stopReason: 'toolUse',
    timestamp: 10,
  }
}

function makeToolResultMessage(callId: string, text: string): KernelMessage {
  return {
    role: 'toolResult',
    toolCallId: callId,
    toolName: 'read',
    content: [{ type: 'text', text }],
    isError: false,
    timestamp: 11,
  }
}

describe('findSafeCompactionCut 配对不变量', () => {
  test('Given 候选切点落在 assistant(toolCall) 与 toolResult 之间 When 计算 Then 前移到 assistant 条目', () => {
    const store = SessionTreeStore.inMemory({ sessionId: 's', cwd: '/x', createdAt: 1 })
    const m1 = store.appendMessage({ role: 'user', content: 'u'.repeat(80), timestamp: 1 })
    const m2 = store.appendMessage(makeToolCallMessage(['call-1']))
    const m3 = store.appendMessage(makeToolResultMessage('call-1', 'r'.repeat(20)))
    const m4 = store.appendMessage(assistantText('done'))

    const keep = estimateMessageTokens(m4.message) + 1
    const cut = findSafeCompactionCut(store.getBranch(), keep)
    expect(cut).not.toBeNull()
    expect(cut?.firstKeptEntryId).toBe(m2.id)
    expect(cut?.keptEntryIds).toEqual([m2.id, m3.id, m4.id])
    expect(cut?.summarizedEntryIds).toEqual([m1.id])

    store.appendCompaction({
      summary: '摘要',
      firstKeptEntryId: cut?.firstKeptEntryId ?? m2.id,
      tokensBefore: 100,
      reason: 'manual',
    })
    const projection = store.buildProjection()
    expect(projection.messages.map((message) => message.role))
      .toEqual(['user', 'assistant', 'toolResult', 'assistant'])
    expect(validateToolCallPairing(projection.messages).ok).toBe(true)
  })

  test('Given 多个 toolResult 同属一个 assistant When 候选落在第二个结果 Then 前移到 assistant 保留完整组', () => {
    const store = SessionTreeStore.inMemory({ sessionId: 's', cwd: '/x', createdAt: 1 })
    const m1 = store.appendMessage({ role: 'user', content: 'u'.repeat(80), timestamp: 1 })
    const m2 = store.appendMessage(makeToolCallMessage(['call-1', 'call-2']))
    const m3 = store.appendMessage(makeToolResultMessage('call-1', 'first'))
    const m4 = store.appendMessage(makeToolResultMessage('call-2', 'second'))
    const m5 = store.appendMessage(assistantText('done'))

    const keep = estimateMessageTokens(m5.message) + 1
    const cut = findSafeCompactionCut(store.getBranch(), keep)
    expect(cut?.firstKeptEntryId).toBe(m2.id)
    expect(cut?.keptEntryIds).toEqual([m2.id, m3.id, m4.id, m5.id])
    expect(cut?.summarizedEntryIds).toEqual([m1.id])
  })

  test('Given 工具组完整位于较早区间 When 最近消息为 user Then 切点可安全落在 user 前', () => {
    const store = SessionTreeStore.inMemory({ sessionId: 's', cwd: '/x', createdAt: 1 })
    const m1 = store.appendMessage({ role: 'user', content: 'first', timestamp: 1 })
    const m2 = store.appendMessage(makeToolCallMessage(['call-1']))
    const m3 = store.appendMessage(makeToolResultMessage('call-1', 'ok'))
    const m4 = store.appendMessage({ role: 'user', content: 'recent question '.repeat(5), timestamp: 2 })

    const keep = estimateMessageTokens(m4.message)
    const cut = findSafeCompactionCut(store.getBranch(), keep)
    expect(cut?.firstKeptEntryId).toBe(m4.id)
    expect(cut?.summarizedEntryIds).toEqual([m1.id, m2.id, m3.id])
    expect(cut?.keptEntryIds).toEqual([m4.id])
    const prefixProjection = store.buildProjection(store.getEntry(m4.id)?.parentId ?? null)
    expect(validateToolCallPairing(prefixProjection.messages).ok).toBe(true)
  })

  test('Given keepRecentTokens 覆盖全部消息或无消息 When 计算 Then 返回边界或 null', () => {
    const store = SessionTreeStore.inMemory({ sessionId: 's', cwd: '/x', createdAt: 1 })
    const m1 = store.appendMessage({ role: 'user', content: 'hello', timestamp: 1 })
    const all = findSafeCompactionCut(store.getBranch(), 1_000_000)
    expect(all?.firstKeptEntryId).toBe(m1.id)
    expect(all?.summarizedEntryIds).toEqual([])
    expect(findSafeCompactionCut([], 100)).toBeNull()
  })
})

describe('shouldTriggerThresholdCompaction', () => {
  test('Given 上下文/窗口/预留阈值 When 判断 Then 按阈值边界返回', () => {
    expect(shouldTriggerThresholdCompaction(800, 1000, 200)).toBe(true)
    expect(shouldTriggerThresholdCompaction(799, 1000, 200)).toBe(false)
    expect(shouldTriggerThresholdCompaction(0, 1000, 200)).toBe(false)
    expect(shouldTriggerThresholdCompaction(100, 0, 200)).toBe(false)
    expect(shouldTriggerThresholdCompaction(100, 1000, 1200)).toBe(true)
  })
})

describe('compactSession 压缩核心', () => {
  function createCompactionFixture(): {
    store: SessionTreeStore
    keepRecentTokens: number
    messageIds: string[]
  } {
    const store = SessionTreeStore.inMemory({
      sessionId: 'compact-sess',
      cwd: '/x',
      createdAt: 1,
      idFactory: (() => {
        let n = 0
        return () => `e${++n}`
      })(),
      uuidFactory: (() => {
        let n = 0
        return () => `u${++n}`
      })(),
      now: () => 100,
    })
    const m1 = store.appendMessage({ role: 'user', content: `A${'x'.repeat(200)}`, timestamp: 1 })
    const m2 = store.appendMessage(assistantText(`B${'y'.repeat(200)}`))
    const m3 = store.appendMessage({ role: 'user', content: 'recent question', timestamp: 2 })
    const m4 = store.appendMessage(assistantText('recent answer'))
    const keepRecentTokens = estimateMessagesTokens([m3.message, m4.message])
    return { store, keepRecentTokens, messageIds: [m1.id, m2.id, m3.id, m4.id] }
  }

  test('Given 可压缩上下文 When compactSession Then 调用摘要模型并落盘 compaction 边界', async () => {
    const { store, keepRecentTokens, messageIds } = createCompactionFixture()
    const { gateway, calls } = createSummaryGateway({ summary: '交接摘要内容' })
    const result = await compactSession({
      store,
      gateway,
      model,
      reason: 'manual',
      keepRecentTokens,
      customInstructions: '保留 TODO 列表',
      now: () => 500,
    })
    expect(result.status).toBe('compacted')
    if (result.status !== 'compacted') {
      return
    }
    expect(result.summary).toBe('交接摘要内容')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.context.systemPrompt).toContain('保留 TODO 列表')
    const sentMessages = calls[0]?.context.messages ?? []
    expect(sentMessages.some((message) => message.role === 'user' && message.uuid === 'u1')).toBe(true)
    expect(sentMessages.some((message) => message.role === 'assistant' && message.uuid === 'u2')).toBe(true)
    const instruction = sentMessages[sentMessages.length - 1]
    expect(instruction?.role === 'user' && typeof instruction.content === 'string'
      ? instruction.content
      : '').toContain('交接摘要')

    expect(result.entry).toMatchObject({
      type: 'compaction',
      summary: '交接摘要内容',
      firstKeptEntryId: messageIds[2],
      reason: 'manual',
      tokensBefore: result.tokensBefore,
      estimatedTokensAfter: result.tokensAfter,
    })
    expect(store.getEntries().at(-1)?.id).toBe(result.entry.id)
    const projection = store.buildProjection()
    expect(projection.messages[0]?.role).toBe('user')
    expect(typeof projection.messages[0]?.content === 'string' ? projection.messages[0].content : '')
      .toContain('交接摘要内容')
    expect(projection.messages.slice(1).map((message) => message.uuid))
      .toEqual(['u3', 'u4'])
  })

  test('Given 空会话或上下文过小或已压缩 When compactSession Then 返回明确 noop 且不调用模型', async () => {
    const empty = SessionTreeStore.inMemory({ sessionId: 'empty', cwd: '/x', createdAt: 1 })
    const { gateway, calls } = createSummaryGateway()
    expect(await compactSession({ store: empty, gateway, model, reason: 'manual' }))
      .toEqual({ status: 'noop', reason: 'empty' })
    expect(calls).toHaveLength(0)

    const small = SessionTreeStore.inMemory({ sessionId: 'small', cwd: '/x', createdAt: 1 })
    small.appendMessage({ role: 'user', content: 'tiny', timestamp: 1 })
    expect(await compactSession({
      store: small,
      gateway,
      model,
      reason: 'manual',
      keepRecentTokens: 1_000_000,
    })).toEqual({ status: 'noop', reason: 'too_small' })
    expect(calls).toHaveLength(0)

    const { store, keepRecentTokens } = createCompactionFixture()
    const first = await compactSession({ store, gateway, model, reason: 'threshold', keepRecentTokens })
    expect(first.status).toBe('compacted')
    const callCountAfterFirst = calls.length
    const second = await compactSession({ store, gateway, model, reason: 'threshold', keepRecentTokens })
    expect(second).toEqual({ status: 'noop', reason: 'already_compacted' })
    expect(calls).toHaveLength(callCountAfterFirst)
  })

  test('Given 摘要调用失败或取消 When compactSession Then 抛错且不写入 compaction 条目', async () => {
    const { store, keepRecentTokens } = createCompactionFixture()
    const entriesBefore = store.getEntries().length

    const errorGateway = createSummaryGateway({
      response: (requestModel) => ({
        role: 'assistant',
        content: [],
        api: requestModel.api,
        provider: requestModel.provider,
        model: requestModel.id,
        usage: makeUsage(),
        stopReason: 'error',
        errorMessage: '摘要模型失败',
        timestamp: 1,
      }),
    })
    await expect(compactSession({
      store,
      gateway: errorGateway.gateway,
      model,
      reason: 'overflow',
      keepRecentTokens,
    })).rejects.toThrow('生成压缩摘要失败：摘要模型失败')
    expect(store.getEntries()).toHaveLength(entriesBefore)

    const controller = new AbortController()
    controller.abort(new Error('用户取消'))
    const okGateway = createSummaryGateway()
    await expect(compactSession({
      store,
      gateway: okGateway.gateway,
      model,
      reason: 'manual',
      keepRecentTokens,
      signal: controller.signal,
    })).rejects.toThrow('用户取消')
    expect(store.getEntries()).toHaveLength(entriesBefore)
    expect(okGateway.calls).toHaveLength(0)

    const abortGateway: Pick<PiAiGateway, 'complete'> = {
      complete: async (_requestModel, _context, requestOptions = {}) => {
        await new Promise<void>((_resolve, reject) => {
          const signal = requestOptions.signal
          if (signal?.aborted) {
            reject(new Error('摘要调用已取消'))
            return
          }
          signal?.addEventListener('abort', () => reject(new Error('摘要调用已取消')), { once: true })
        })
        throw new Error('unreachable')
      },
    }
    const midController = new AbortController()
    const pending = compactSession({
      store,
      gateway: abortGateway,
      model,
      reason: 'manual',
      keepRecentTokens,
      signal: midController.signal,
    })
    midController.abort()
    await expect(pending).rejects.toThrow('摘要调用已取消')
    expect(store.getEntries()).toHaveLength(entriesBefore)
  })
})

describe('自动压缩续跑规划', () => {
  test('Given CompactContext 工具触发 When 未达上限 Then 规划续跑提示词，达到 20 次上限则停止', () => {
    const first = planCompactionContinuation({ continuationCount: 0, trigger: 'tool' })
    expect(first.shouldContinue).toBe(true)
    expect(first.prompt).toBe(COMPACTION_CONTINUATION_PROMPT)
    expect(first.continuationNumber).toBe(1)
    expect(first.maxContinuations).toBe(MAX_AUTOMATIC_COMPACTION_CONTINUATIONS)

    const last = planCompactionContinuation({ continuationCount: 19, trigger: 'overflow' })
    expect(last.shouldContinue).toBe(true)
    expect(last.continuationNumber).toBe(20)

    const capped = planCompactionContinuation({
      continuationCount: 20,
      trigger: 'tool',
    })
    expect(capped).toEqual({
      shouldContinue: false,
      reason: 'max_continuations',
      maxContinuations: 20,
    })

    const configured = planCompactionContinuation({
      continuationCount: 20,
      trigger: 'tool',
      maxContinuations: 100,
    })
    expect(configured.maxContinuations).toBe(20)
    expect(configured.shouldContinue).toBe(false)

    const threshold = planCompactionContinuation({ continuationCount: 0, trigger: 'threshold' })
    expect(threshold.shouldContinue).toBe(false)
    expect(threshold.reason).toBe('not_applicable')
  })
})
