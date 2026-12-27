import { describe, expect, test } from 'bun:test'
import type { AssistantMessage, StopReason } from '@earendil-works/pi-ai'
import { isContextOverflow } from '@earendil-works/pi-ai'
import {
  isPiContextOverflow as isPiContextOverflowWithMatcher,
  shouldTreatCurrentTurnResultAsOverflow as shouldTreatCurrentTurnResultAsOverflowWithMatcher,
} from './pi-context-overflow'

// 生产由 adapter 动态 import 后注入上游匹配器；测试直接注入真实的 pi-ai 实现，
// 保持下面所有 2 参调用点不变。
const isPiContextOverflow = (message: AssistantMessage, contextWindow: number | undefined): boolean =>
  isPiContextOverflowWithMatcher(message, contextWindow, isContextOverflow)
const shouldTreatCurrentTurnResultAsOverflow = (message: AssistantMessage, contextWindow: number | undefined): boolean =>
  shouldTreatCurrentTurnResultAsOverflowWithMatcher(message, contextWindow, isContextOverflow)

interface AssistantMessageOptions {
  stopReason: StopReason
  input?: number
  output?: number
  cacheRead?: number
  errorMessage?: string
  provider?: string
}

function assistantMessage(options: AssistantMessageOptions): AssistantMessage {
  const input = options.input ?? 0
  const output = options.output ?? 0
  const cacheRead = options.cacheRead ?? 0
  return {
    role: 'assistant',
    content: [],
    api: 'anthropic-messages',
    provider: options.provider ?? 'anthropic',
    model: 'test-model',
    usage: {
      input,
      output,
      cacheRead,
      cacheWrite: 0,
      totalTokens: input + output + cacheRead,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: options.stopReason,
    errorMessage: options.errorMessage,
    timestamp: 0,
  }
}

const WINDOW = 200_000

/** 错误/截断 fixture 的两个入口必须一致；stop 另行验证「分类命中但不进错误 gate」。 */
function expectDecision(
  message: AssistantMessage,
  contextWindow: number | undefined,
  expected: boolean,
): void {
  expect(isPiContextOverflow(message, contextWindow)).toBe(expected)
  expect(shouldTreatCurrentTurnResultAsOverflow(message, contextWindow)).toBe(expected)
}

describe('Pi 上下文溢出组合判定', () => {
  describe('z.ai 静默溢出（stop）', () => {
    test('输入加缓存读取超过窗口的 stop 结果视为溢出，但不进入错误恢复 gate', () => {
      const message = assistantMessage({ stopReason: 'stop', input: 199_000, cacheRead: 2_000, output: 120 })
      expect(isPiContextOverflow(message, WINDOW)).toBe(true)
      expect(shouldTreatCurrentTurnResultAsOverflow(message, WINDOW)).toBe(false)
    })

    test('输入恰好等于窗口不算溢出（上游按严格大于判定）', () => {
      const message = assistantMessage({ stopReason: 'stop', input: 198_000, cacheRead: 2_000, output: 120 })
      expectDecision(message, WINDOW, false)
    })

    test('普通成功响应不误判', () => {
      const message = assistantMessage({ stopReason: 'stop', input: 12_000, cacheRead: 1_000, output: 800 })
      expectDecision(message, WINDOW, false)
    })

    test('未知窗口时不按用量推断溢出', () => {
      const message = assistantMessage({ stopReason: 'stop', input: 199_000, cacheRead: 2_000, output: 120 })
      expectDecision(message, undefined, false)
    })
  })

  describe('MiMo length + 零输出（旧窄判定不回归）', () => {
    test('输入填满窗口且无输出时视为溢出', () => {
      const message = assistantMessage({ stopReason: 'length', input: 199_000, cacheRead: 1_000, output: 0 })
      expectDecision(message, WINDOW, true)
    })

    test('输入刚好占满 99% 仍视为溢出', () => {
      const message = assistantMessage({ stopReason: 'length', input: 198_000, cacheRead: 0, output: 0 })
      expectDecision(message, WINDOW, true)
    })

    test('零输出但输入未到 99% 不视为溢出', () => {
      const message = assistantMessage({ stopReason: 'length', input: 150_000, cacheRead: 0, output: 0 })
      expectDecision(message, WINDOW, false)
    })

    test('有输出的 length 是普通截断，不是溢出', () => {
      const message = assistantMessage({ stopReason: 'length', input: 199_000, cacheRead: 1_000, output: 512 })
      expectDecision(message, WINDOW, false)
    })
  })

  describe('错误文案', () => {
    test.each([
      'prompt is too long: 213462 tokens > 200000 maximum',
      'Your input exceeds the context window of this model',
      'This model\'s maximum prompt length is 131072 but the request contains 537812 tokens',
    ])('既有 prompt-too-long 文案仍判为溢出：%s', (errorMessage) => {
      expectDecision(assistantMessage({ stopReason: 'error', errorMessage }), WINDOW, true)
    })

    test('旧文案表未覆盖、仅上游识别的供应商文案也判为溢出', () => {
      const message = assistantMessage({
        stopReason: 'error',
        errorMessage: 'invalid_parameter_error: Range of input length should be [1, 131072]',
      })
      expectDecision(message, WINDOW, true)
    })

    test('错误文案缺窗口参数也能识别', () => {
      const message = assistantMessage({ stopReason: 'error', errorMessage: 'prompt is too long' })
      expectDecision(message, undefined, true)
    })

    test('与上下文无关的服务端错误不判为溢出', () => {
      const message = assistantMessage({ stopReason: 'error', errorMessage: 'API error 500: internal server error' })
      expectDecision(message, WINDOW, false)
    })
  })

  describe('非溢出终态', () => {
    test.each([
      'API error 429: rate limit exceeded',
      'Too many requests, please retry later',
      'upstream connect error or disconnect/reset before headers',
    ])('限流与网络错误不判为溢出：%s', (errorMessage) => {
      expectDecision(assistantMessage({ stopReason: 'error', errorMessage }), WINDOW, false)
    })

    test('已知残留：Bedrock 限流文案含 too many tokens，仍会被旧文案表命中', () => {
      // 迁移前的 isPromptTooLongError 只做子串包含，上游则用 NON_OVERFLOW_PATTERNS
      // 排除限流。这里按现状固定行为，收窄文案表不在本项范围内。
      const message = assistantMessage({
        stopReason: 'error',
        errorMessage: 'ThrottlingException: Too many tokens, please wait before trying again.',
      })
      expectDecision(message, WINDOW, true)
    })

    test('pending / deferred 回合不构成溢出终态', () => {
      for (const stopReason of ['pending', 'deferred'] as const) {
        const message = assistantMessage({ stopReason, input: 199_000, cacheRead: 2_000, output: 0 })
        expect(shouldTreatCurrentTurnResultAsOverflow(message, WINDOW)).toBe(false)
      }
    })

    test('用户中断的重回合不因用量超窗被当成溢出', () => {
      const message = assistantMessage({ stopReason: 'aborted', input: 199_000, cacheRead: 2_000, output: 0 })
      expectDecision(message, WINDOW, false)
    })

    test('工具调用回合不因用量超窗被当成溢出', () => {
      const message = assistantMessage({ stopReason: 'toolUse', input: 199_000, cacheRead: 2_000, output: 40 })
      expectDecision(message, WINDOW, false)
    })
  })

  describe('缺用量字段的历史消息', () => {
    const withoutUsage = {
      role: 'assistant',
      content: [],
      stopReason: 'length',
      timestamp: 0,
    } as unknown as AssistantMessage

    test('不读取缺失的 usage，也不抛错', () => {
      expect(isPiContextOverflow(withoutUsage, WINDOW)).toBe(false)
      expect(shouldTreatCurrentTurnResultAsOverflow(withoutUsage, WINDOW)).toBe(false)
    })

    test('错误文案判定不依赖 usage', () => {
      const message = { ...withoutUsage, stopReason: 'error', errorMessage: 'prompt is too long' } as AssistantMessage
      expect(isPiContextOverflow(message, WINDOW)).toBe(true)
    })

    test('缺 usage 时仍可使用上游独有的供应商错误文案', () => {
      const message = {
        ...withoutUsage,
        stopReason: 'error',
        errorMessage: 'Range of input length should be [1, 131072]',
      } as AssistantMessage
      expect(isPiContextOverflow(message, WINDOW)).toBe(true)
      expect(shouldTreatCurrentTurnResultAsOverflow(message, WINDOW)).toBe(true)
    })
  })
})
