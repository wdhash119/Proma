import { describe, expect, test } from 'bun:test'
import { SessionTreeStore } from '@proma/agent-kernel'
import {
  estimateKernelContextUsageTokens,
  estimateKernelMessageTokens,
} from './kernel-context-usage'

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }

function createStore(): SessionTreeStore {
  return SessionTreeStore.inMemory({ sessionId: 'ctx-usage', cwd: '/x', createdAt: 1 })
}

describe('kernel-context-usage 上下文占用解析', () => {
  test('Given 最近 assistant 带有真实 usage When 解析 Then 使用真实 prompt tokens 加尾部估算', () => {
    const store = createStore()
    store.appendMessage({ role: 'user', content: 'hello', timestamp: 1 })
    store.appendMessage({
      role: 'assistant',
      content: [{ type: 'text', text: 'world' }],
      api: 'openai-completions',
      provider: 'faux',
      model: 'fake',
      usage: {
        input: 750,
        output: 232,
        cacheRead: 196_352,
        cacheWrite: 0,
        totalTokens: 197_334,
        cost: ZERO_COST,
      },
      stopReason: 'stop',
      timestamp: 2,
    })
    // 尾部新消息：40 个 ASCII 字符 → 10 tokens
    store.appendMessage({ role: 'user', content: 'x'.repeat(40), timestamp: 3 })

    expect(estimateKernelContextUsageTokens(store)).toBe(750 + 196_352 + 10)
  })

  test('Given usage 之后发生 context_edit When 解析 Then 回退到按消息内容估算而非 JSON/4', () => {
    const store = createStore()
    const userEntry = store.appendMessage({ role: 'user', content: 'hello', timestamp: 1 })
    store.appendMessage({
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      api: 'openai-completions',
      provider: 'faux',
      model: 'fake',
      usage: {
        input: 1000,
        output: 20,
        cacheRead: 4000,
        cacheWrite: 0,
        totalTokens: 5020,
        cost: ZERO_COST,
      },
      stopReason: 'stop',
      timestamp: 2,
    })
    store.appendContextEdit(userEntry.id, { content: 'hello' }, 'system')

    const projection = store.buildProjection()
    const expected = projection.messages.reduce(
      (sum, message) => sum + estimateKernelMessageTokens(message),
      0,
    )
    expect(estimateKernelContextUsageTokens(store)).toBe(expected)
    expect(expected).toBeLessThan(100)
  })
})
