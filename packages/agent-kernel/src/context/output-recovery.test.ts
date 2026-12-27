import { describe, expect, test } from 'bun:test'
import type { KernelAssistantContentBlock } from '../types/content.ts'
import type { KernelAssistantMessage } from '../types/message.ts'
import { SessionTreeStore } from '../session/session-tree-store.ts'
import { makeUsage } from '../loop/test-helpers.ts'
import {
  MAX_OUTPUT_RECOVERIES,
  OUTPUT_RECOVERY_CUSTOM_TYPE,
  OUTPUT_RECOVERY_FINAL_CUSTOM_TYPE,
  OUTPUT_RECOVERY_FINAL_INSTRUCTION,
  OUTPUT_RECOVERY_INSTRUCTION,
  OutputRecoveryController,
  buildSelfInjectedDetails,
  classifyCustomProjectedEntry,
  classifyRecoveryMessage,
} from './output-recovery.ts'

function lengthMessage(
  content: KernelAssistantContentBlock[],
  outputTokens: number,
): KernelAssistantMessage {
  return {
    role: 'assistant',
    content,
    api: 'openai-responses',
    provider: 'p',
    model: 'm',
    usage: { ...makeUsage(), output: outputTokens },
    stopReason: 'length',
    timestamp: 1,
  }
}

const textContent: KernelAssistantContentBlock[] = [{ type: 'text', text: '被截断的输出' }]
const thinkingContent: KernelAssistantContentBlock[] = [{ type: 'thinking', thinking: '内部推理' }]

describe('OutputRecoveryController 介入条件', () => {
  test('Given 非 length/aborted/有工具调用/有待处理输入 When evaluate Then 跳过且不消耗次数', () => {
    const controller = new OutputRecoveryController({ now: () => 100 })
    expect(controller.evaluate({
      message: { ...lengthMessage(textContent, 100), stopReason: 'stop' },
      maxTokens: 100,
      hasPendingUserInput: false,
      aborted: false,
    })).toMatchObject({ action: 'skip', reason: 'not_length' })
    expect(controller.evaluate({
      message: undefined,
      maxTokens: 100,
      hasPendingUserInput: false,
      aborted: false,
    })).toMatchObject({ action: 'skip', reason: 'no_message' })
    expect(controller.evaluate({
      message: lengthMessage(textContent, 100),
      maxTokens: 100,
      hasPendingUserInput: false,
      aborted: true,
    })).toMatchObject({ action: 'skip', reason: 'aborted' })
    const toolCallMessage = lengthMessage([
      { type: 'toolCall', id: 'c1', name: 'read', arguments: {} },
    ], 100)
    expect(controller.evaluate({
      message: toolCallMessage,
      maxTokens: 100,
      hasPendingUserInput: false,
      aborted: false,
    })).toMatchObject({ action: 'skip', reason: 'tool_calls' })
    expect(controller.evaluate({
      message: lengthMessage(textContent, 100),
      maxTokens: 100,
      hasPendingUserInput: true,
      aborted: false,
    })).toMatchObject({ action: 'skip', reason: 'pending_input' })
    expect(controller.attempts).toBe(0)
  })

  test('Given usage/output/maxTokens 边界异常 When evaluate Then 返回对应 skip reason', () => {
    const controller = new OutputRecoveryController()
    expect(controller.evaluate({
      message: { ...lengthMessage(textContent, 100), usage: { ...makeUsage(), output: Number.NaN } },
      maxTokens: 100,
      hasPendingUserInput: false,
      aborted: false,
    })).toMatchObject({ action: 'skip', reason: 'usage_unknown' })
    expect(controller.evaluate({
      message: lengthMessage(textContent, 0),
      maxTokens: 100,
      hasPendingUserInput: false,
      aborted: false,
    })).toMatchObject({ action: 'skip', reason: 'output_zero_overflow', outputTokens: 0 })
    expect(controller.evaluate({
      message: lengthMessage(textContent, 100),
      maxTokens: 0,
      hasPendingUserInput: false,
      aborted: false,
    })).toMatchObject({ action: 'skip', reason: 'model_unknown' })
    expect(controller.evaluate({
      message: lengthMessage(textContent, 99),
      maxTokens: 100,
      hasPendingUserInput: false,
      aborted: false,
    })).toMatchObject({ action: 'skip', reason: 'output_below_max', outputTokens: 99, maxTokens: 100 })
    expect(controller.attempts).toBe(0)
  })
})

describe('OutputRecoveryController 两段式恢复与上限', () => {
  test('Given 首次触顶 When evaluate Then 生成 output-recovery 注入消息', () => {
    const controller = new OutputRecoveryController({ now: () => 123 })
    const decision = controller.evaluate({
      message: lengthMessage(textContent, 100),
      maxTokens: 100,
      hasPendingUserInput: false,
      aborted: false,
    })
    expect(decision.action).toBe('recover')
    if (decision.action !== 'recover') {
      return
    }
    expect(decision.kind).toBe('output-recovery')
    expect(decision.attempt).toBe(1)
    expect(decision.outputTokens).toBe(100)
    expect(decision.maxTokens).toBe(100)
    expect(decision.message).toMatchObject({
      role: 'custom',
      customType: OUTPUT_RECOVERY_CUSTOM_TYPE,
      content: OUTPUT_RECOVERY_INSTRUCTION,
      display: false,
      details: buildSelfInjectedDetails('output-recovery'),
      timestamp: 123,
    })
    expect(controller.attempts).toBe(1)
    expect(classifyRecoveryMessage(decision.message)).toBe('output-recovery')
  })

  test('Given 首次恢复后仅纯 thinking 的第二次触顶 When evaluate Then 升级为 output-recovery-final', () => {
    const controller = new OutputRecoveryController({ now: () => 200 })
    const store = SessionTreeStore.inMemory({ sessionId: 'rec', cwd: '/x', createdAt: 1 })
    const first = controller.evaluate({
      message: lengthMessage(textContent, 100),
      maxTokens: 100,
      hasPendingUserInput: false,
      aborted: false,
    })
    if (first.action !== 'recover') {
      throw new Error('首次恢复应当触发')
    }
    store.appendMessage(first.message)
    const secondMessage = lengthMessage(thinkingContent, 100)
    const secondAppend = store.appendMessage(secondMessage)
    const decision = controller.evaluate({
      message: secondMessage,
      maxTokens: 100,
      hasPendingUserInput: false,
      aborted: false,
      projectedEntries: store.buildProjection(secondAppend.id).entries,
    })
    expect(decision.action).toBe('recover')
    if (decision.action !== 'recover') {
      return
    }
    expect(decision.kind).toBe('output-recovery-final')
    expect(decision.attempt).toBe(2)
    expect(decision.message).toMatchObject({
      customType: OUTPUT_RECOVERY_FINAL_CUSTOM_TYPE,
      content: OUTPUT_RECOVERY_FINAL_INSTRUCTION,
      display: false,
      details: buildSelfInjectedDetails('output-recovery-final'),
    })
  })

  test('Given 第二次触顶非纯 thinking 或中途有用户/工具输入 When evaluate Then 跳过最终恢复', () => {
    const setup = () => {
      const controller = new OutputRecoveryController()
      const store = SessionTreeStore.inMemory({ sessionId: 'rec', cwd: '/x', createdAt: 1 })
      const first = controller.evaluate({
        message: lengthMessage(textContent, 100),
        maxTokens: 100,
        hasPendingUserInput: false,
        aborted: false,
      })
      if (first.action !== 'recover') {
        throw new Error('首次恢复应当触发')
      }
      store.appendMessage(first.message)
      return { controller, store }
    }

    const shape = setup()
    const mixed = lengthMessage([
      { type: 'thinking', thinking: '分析' },
      { type: 'text', text: '正文' },
    ], 100)
    const mixedAppend = shape.store.appendMessage(mixed)
    expect(shape.controller.evaluate({
      message: mixed,
      maxTokens: 100,
      hasPendingUserInput: false,
      aborted: false,
      projectedEntries: shape.store.buildProjection(mixedAppend.id).entries,
    })).toMatchObject({ action: 'skip', reason: 'recovery_final_shape' })

    const userInput = setup()
    const second = lengthMessage(thinkingContent, 100)
    const secondAppend = userInput.store.appendMessage(second)
    userInput.store.appendMessage({ role: 'user', content: '插队输入', timestamp: 2 })
    expect(userInput.controller.evaluate({
      message: second,
      maxTokens: 100,
      hasPendingUserInput: false,
      aborted: false,
      projectedEntries: userInput.store.buildProjection().entries,
    })).toMatchObject({
      action: 'skip',
      reason: 'recovery_final_interrupted',
      detail: 'user_input',
    })
    // 工具结果同样视为中断
    expect(userInput.controller.evaluate({
      message: second,
      maxTokens: 100,
      hasPendingUserInput: false,
      aborted: false,
      toolResultsCount: 1,
      projectedEntries: userInput.store.buildProjection(secondAppend.id).entries,
    })).toMatchObject({
      action: 'skip',
      reason: 'recovery_final_interrupted',
      detail: 'tool_results',
    })

    const markerMissing = setup()
    expect(markerMissing.controller.evaluate({
      message: lengthMessage(thinkingContent, 100),
      maxTokens: 100,
      hasPendingUserInput: false,
      aborted: false,
      projectedEntries: [],
    })).toMatchObject({
      action: 'skip',
      reason: 'recovery_final_interrupted',
      detail: 'marker_missing',
    })
  })

  test('Given 已完成两次恢复 When 第三次仍触顶 Then 返回 recovery_cap 且不再生成恢复消息', () => {
    const controller = new OutputRecoveryController()
    const store = SessionTreeStore.inMemory({ sessionId: 'cap', cwd: '/x', createdAt: 1 })
    const first = controller.evaluate({
      message: lengthMessage(textContent, 100),
      maxTokens: 100,
      hasPendingUserInput: false,
      aborted: false,
    })
    if (first.action !== 'recover') throw new Error('第一次恢复失败')
    store.appendMessage(first.message)
    const secondMsg = lengthMessage(thinkingContent, 100)
    const secondEntry = store.appendMessage(secondMsg)
    const second = controller.evaluate({
      message: secondMsg,
      maxTokens: 100,
      hasPendingUserInput: false,
      aborted: false,
      projectedEntries: store.buildProjection(secondEntry.id).entries,
    })
    if (second.action !== 'recover') throw new Error('第二次恢复失败')
    store.appendMessage(second.message)
    expect(controller.attempts).toBe(MAX_OUTPUT_RECOVERIES)
    const thirdMsg = lengthMessage(thinkingContent, 100)
    const thirdEntry = store.appendMessage(thirdMsg)
    const third = controller.evaluate({
      message: thirdMsg,
      maxTokens: 100,
      hasPendingUserInput: false,
      aborted: false,
      projectedEntries: store.buildProjection(thirdEntry.id).entries,
    })
    expect(third).toMatchObject({
      action: 'skip',
      reason: 'recovery_cap',
      cap: true,
      attempt: 2,
      outputTokens: 100,
      maxTokens: 100,
    })
    expect(controller.attempts).toBe(2)
    controller.resetRun()
    expect(controller.attempts).toBe(0)
  })
})

describe('自注入消息严格识别', () => {
  test('Given 注入消息字段被篡改 When classifyRecoveryMessage/classifyCustomProjectedEntry Then 判为不可信', () => {
    const controller = new OutputRecoveryController()
    const decision = controller.evaluate({
      message: lengthMessage(textContent, 100),
      maxTokens: 100,
      hasPendingUserInput: false,
      aborted: false,
    })
    if (decision.action !== 'recover') throw new Error('恢复决策未生成')
    const injected = decision.message

    expect(classifyRecoveryMessage({ ...injected, content: '篡改内容' })).toBeUndefined()
    expect(classifyRecoveryMessage({ ...injected, display: true })).toBeUndefined()
    expect(classifyRecoveryMessage({
      ...injected,
      details: { producer: 'proma-live-compact', kind: 'output-recovery', version: 2 },
    })).toBeUndefined()
    expect(classifyRecoveryMessage({ ...injected, customType: 'other' })).toBeUndefined()

    const store = SessionTreeStore.inMemory({ sessionId: 'strict', cwd: '/x', createdAt: 1 })
    const entry = store.appendMessage(injected)
    const projection = store.buildProjection()
    const projected = projection.entries.find((item) => item.sourceEntry.id === entry.id)
    if (!projected) throw new Error('投影条目缺失')
    expect(classifyCustomProjectedEntry(projected)).toBe('self')

    const tamperedEntry = store.appendMessage({ ...injected, content: '被篡改', uuid: 'tampered' })
    const tamperedProjection = store.buildProjection()
    const tampered = tamperedProjection.entries.find((item) => item.sourceEntry.id === tamperedEntry.id)
    if (!tampered) throw new Error('投影条目缺失')
    expect(classifyCustomProjectedEntry(tampered)).toBe('untrusted')
  })
})
