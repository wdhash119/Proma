import { describe, expect, test } from 'bun:test'
import { Type } from 'typebox'
import type { KernelAssistantMessage, KernelToolSpec } from '../types/index.ts'
import { defineKernelTool } from '../types/tool.ts'
import { createPiAiGateway } from './pi-ai-gateway.ts'
import { makeAssistantMessage, makeModel, makeUsage } from './test-fixtures.ts'
import { isContextOverflow, validateToolArguments } from './validation.ts'

const model = makeModel({ id: 'test-model', provider: 'test-provider' })

const calcTool: KernelToolSpec = {
  name: 'calc',
  description: '计算两数之和',
  parameters: Type.Object({
    count: Type.Number(),
    label: Type.String(),
  }),
}

describe('内核工具定义', () => {
  test('Given defineKernelTool When 调用 execute Then 参数按 TypeBox schema 推断且执行结果可用', async () => {
    const addTool = defineKernelTool({
      name: 'add',
      label: '加法',
      description: '计算两个数字之和',
      promptSnippet: 'add: 计算两数之和',
      parameters: Type.Object({
        a: Type.Number(),
        b: Type.Number(),
      }),
      readOnly: true,
      deferred: false,
      namespace: 'math',
      annotations: { readOnlyHint: true },
      execute: async (params, context) => {
        expect(context.toolCallId).toBe('call-1')
        return {
          content: [{ type: 'text', text: String(params.a + params.b) }],
        }
      },
    })

    expect(addTool.label).toBe('加法')
    expect(addTool.readOnly).toBe(true)
    const result = await addTool.execute({ a: 1, b: 2 }, { toolCallId: 'call-1' })
    expect(result.content).toEqual([{ type: 'text', text: '3' }])
  })
})

describe('validateToolArguments 封装', () => {
  test('Given 合法参数 When 校验 Then 返回校验后的参数', async () => {
    const validated = await validateToolArguments(calcTool, {
      type: 'toolCall',
      id: 'call-1',
      name: 'calc',
      arguments: { count: 2, label: 'ok' },
    })
    expect(validated).toEqual({ count: 2, label: 'ok' })
  })

  test('Given 可强制转换的字符串数字 When 校验 Then 按 JSON Schema 强制转换', async () => {
    const validated = await validateToolArguments(calcTool, {
      type: 'toolCall',
      id: 'call-1',
      name: 'calc',
      arguments: { count: '3', label: 'ok' },
    })
    expect(validated).toEqual({ count: 3, label: 'ok' })
  })

  test('Given 缺失必填字段 When 校验 Then 抛出包含工具名与字段路径的错误', async () => {
    await expect(validateToolArguments(calcTool, {
      type: 'toolCall',
      id: 'call-1',
      name: 'calc',
      arguments: { count: 2 },
    })).rejects.toThrow('Validation failed for tool "calc"')
  })

  test('Given argumentsError When 校验 Then 直接以参数错误失败', async () => {
    await expect(validateToolArguments(calcTool, {
      type: 'toolCall',
      id: 'call-1',
      name: 'calc',
      arguments: {},
      argumentsError: 'Unexpected end of JSON input',
    })).rejects.toThrow('Invalid arguments for tool "calc": Unexpected end of JSON input')
  })
})

describe('isContextOverflow 封装', () => {
  const overflowError = makeAssistantMessage(model, [], {
    stopReason: 'error',
    errorMessage: 'prompt is too long: 210000 tokens > 200000 maximum',
  })
  const rateLimitError = makeAssistantMessage(model, [], {
    stopReason: 'error',
    errorMessage: 'rate limit exceeded, please retry later',
  })
  const silentOverflow = makeAssistantMessage(model, [], {
    stopReason: 'stop',
    usage: makeUsage({ input: 130_000, cacheRead: 0, totalTokens: 130_000 }),
  })
  const normal = makeAssistantMessage(model, [], { stopReason: 'stop' })

  test('Given 错误消息命中上下文溢出模式 When 判断 Then 返回 true', async () => {
    expect(await isContextOverflow(overflowError)).toBe(true)
  })

  test('Given 限流错误或正常回复 When 判断 Then 返回 false', async () => {
    expect(await isContextOverflow(rateLimitError)).toBe(false)
    expect(await isContextOverflow(normal, 128_000)).toBe(false)
  })

  test('Given 静默溢出 usage 超过 contextWindow When 判断 Then 返回 true，未提供 window 时为 false', async () => {
    expect(await isContextOverflow(silentOverflow, 128_000)).toBe(true)
    expect(await isContextOverflow(silentOverflow)).toBe(false)
  })

  test('Given 网关方法 When 调用校验与溢出判定 Then 与导出封装行为一致', async () => {
    const gateway = await createPiAiGateway()
    const validated = await gateway.validateToolArguments(calcTool, {
      type: 'toolCall',
      id: 'call-1',
      name: 'calc',
      arguments: { count: 2, label: 'ok' },
    })
    expect(validated).toEqual({ count: 2, label: 'ok' })

    const message: KernelAssistantMessage = overflowError
    expect(await gateway.isContextOverflow(message)).toBe(true)
  })
})
