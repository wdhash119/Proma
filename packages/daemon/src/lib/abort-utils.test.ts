/**
 * AbortSignal 辅助函数 BDD 测试。
 */

import { describe, expect, test } from 'bun:test'
import { onAbort } from './abort-utils'

describe('abort-utils', () => {
  describe('onAbort 注册后触发', () => {
    test('Given 未中止的 signal When 注册 handler Then 立即不调用', () => {
      const controller = new AbortController()
      let called = false
      onAbort(controller.signal, () => { called = true })
      expect(called).toBe(false)
    })

    test('Given 先注册后中止 When signal 触发 Then handler 被调用一次', () => {
      const controller = new AbortController()
      let callCount = 0
      onAbort(controller.signal, () => { callCount++ })
      controller.abort()
      expect(callCount).toBe(1)
    })

    test('Given 先注册后中止 When 重复 abort Then handler 仍只执行一次', () => {
      const controller = new AbortController()
      let callCount = 0
      onAbort(controller.signal, () => { callCount++ })
      controller.abort()
      controller.abort()
      expect(callCount).toBe(1)
    })

    test('Given 注册后手动清理 When signal 触发 Then handler 不被调用', () => {
      const controller = new AbortController()
      let called = false
      const cleanup = onAbort(controller.signal, () => { called = true })
      cleanup()
      controller.abort()
      expect(called).toBe(false)
    })

    test('Given 注册后手动清理 When 再次清理 Then 不抛异常', () => {
      const controller = new AbortController()
      const cleanup = onAbort(controller.signal, () => {})
      cleanup()
      expect(() => cleanup()).not.toThrow()
    })
  })

  describe('onAbort 已中止后再注册', () => {
    test('Given 已经中止的 signal When 注册 handler Then handler 在 onAbort 返回前同步执行一次', () => {
      const controller = new AbortController()
      controller.abort()
      const order: string[] = []
      onAbort(controller.signal, () => { order.push('handler') })
      order.push('after-register')
      expect(order).toEqual(['handler', 'after-register'])
    })

    test('Given 已经中止的 signal When 注册 handler Then 后续再 abort 不重复执行', () => {
      const controller = new AbortController()
      controller.abort()
      let callCount = 0
      onAbort(controller.signal, () => { callCount++ })
      controller.abort()
      expect(callCount).toBe(1)
    })

    test('Given 已经中止的 signal When 调用返回的清理函数 Then 不抛异常且不影响已执行结果', () => {
      const controller = new AbortController()
      controller.abort()
      let callCount = 0
      const cleanup = onAbort(controller.signal, () => { callCount++ })
      expect(() => cleanup()).not.toThrow()
      expect(() => cleanup()).not.toThrow()
      expect(callCount).toBe(1)
    })

    test('Given 已中止的 signal 与另一路新 signal When 分别注册 Then 已中止那路立即执行、另一路仍等触发', () => {
      const aborted = new AbortController()
      aborted.abort()
      const pending = new AbortController()
      const calls: string[] = []
      onAbort(aborted.signal, () => { calls.push('aborted') })
      onAbort(pending.signal, () => { calls.push('pending') })
      expect(calls).toEqual(['aborted'])
      pending.abort()
      expect(calls).toEqual(['aborted', 'pending'])
    })
  })
})
