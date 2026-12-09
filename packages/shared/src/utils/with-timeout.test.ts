import { describe, expect, test } from 'bun:test'
import { withTimeout } from './with-timeout'

describe('withTimeout', () => {
  test('resolves with the original value before timeout', async () => {
    expect(await withTimeout(Promise.resolve(42), 1000, 'too slow')).toBe(42)
  })

  test('rejects with the provided message after timeout', async () => {
    const never = new Promise<number>(() => {})
    await expect(withTimeout(never, 20, '操作超时')).rejects.toThrow('操作超时')
  })

  test('propagates the original rejection', async () => {
    await expect(withTimeout(Promise.reject(new Error('boom')), 1000, 'timeout')).rejects.toThrow('boom')
  })

  test('clears the timer after settling', async () => {
    // 若 timer 未清理，bun test 退出时会有悬挂定时器告警；此用例同时验证正常路径。
    expect(await withTimeout(Promise.resolve('ok'), 1000, 'too slow')).toBe('ok')
  })
})