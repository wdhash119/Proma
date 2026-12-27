import { describe, expect, test } from 'bun:test'
import type { Api, Model } from '@earendil-works/pi-ai'
import type { KernelPayloadHook } from '../types/gateway.ts'
import { composePayloadHooks } from './payload-hooks.ts'
import { makeModel } from './test-fixtures.ts'

const model: Model<Api> = makeModel({ id: 'm', provider: 'p' })

describe('onPayload 钩子链', () => {
  test('Given 空钩子列表 When 组合 Then 返回 undefined', () => {
    expect(composePayloadHooks([])).toBeUndefined()
  })

  test('Given 多个异步钩子 When 执行 Then 按顺序链式改写且 undefined 保持当前 payload', async () => {
    const seen: string[] = []
    const h1: KernelPayloadHook = async (payload, targetModel) => {
      seen.push(`h1:${targetModel.id}`)
      await new Promise((resolve) => setTimeout(resolve, 1))
      return { ...(payload as Record<string, unknown>), trace: ['h1'] }
    }
    const h2: KernelPayloadHook = (payload) => {
      seen.push('h2')
      const trace = (payload as { trace: string[] }).trace
      return { ...(payload as Record<string, unknown>), trace: [...trace, 'h2'] }
    }
    const h3: KernelPayloadHook = () => {
      seen.push('h3')
      return undefined
    }
    const h4: KernelPayloadHook = (payload) => {
      seen.push('h4')
      const trace = (payload as { trace: string[] }).trace
      return { ...(payload as Record<string, unknown>), trace: [...trace, 'h4'] }
    }

    const composed = composePayloadHooks([h1, h2, h3, h4])
    expect(composed).toBeDefined()
    const result = await composed?.({ base: true, trace: [] }, model)
    expect(seen).toEqual(['h1:m', 'h2', 'h3', 'h4'])
    expect(result).toEqual({ base: true, trace: ['h1', 'h2', 'h4'] })
  })

  test('Given 单钩子 When 组合 Then 直接复用原钩子', () => {
    const hook: KernelPayloadHook = (payload) => payload
    expect(composePayloadHooks([hook])).toBe(hook)
  })

  test('Given 钩子抛错 When 执行 Then 错误向上传播而不被吞掉', async () => {
    const composed = composePayloadHooks([
      () => undefined,
      () => {
        throw new Error('payload hook boom')
      },
    ])
    await expect(async () => await composed?.({}, model)).toThrow('payload hook boom')
  })
})
