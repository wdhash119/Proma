/**
 * AbortSignal 辅助函数 BDD 测试。
 */

import { describe, expect, test } from 'bun:test'
import { onAbort } from './abort-utils'

describe('abort-utils', () => {
  describe('onAbort', () => {
    test('Given 未触发的 signal When 注册 handler Then handler 不被调用', () => {
      const controller = new AbortController()
      let called = false
      onAbort(controller.signal, () => { called = true })
      expect(called).toBe(false)
    })

    test('Given 已触发的 signal When 注册 handler Then handler 被调用一次', () => {
      const controller = new AbortController()
      let callCount = 0
      onAbort(controller.signal, () => { callCount++ })
      controller.abort()
      expect(callCount).toBe(1)
    })

    test('Given 已触发的 signal When handler 多次检查 Then handler 只执行一次', () => {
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
})
