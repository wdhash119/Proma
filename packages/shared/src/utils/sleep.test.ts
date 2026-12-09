import { describe, expect, test } from 'bun:test'
import { sleep } from './sleep'

describe('sleep', () => {
  test('resolves after the requested duration', async () => {
    const start = Date.now()
    await sleep(30)
    expect(Date.now() - start).toBeGreaterThanOrEqual(25)
  })

  test('rejects with AbortError when signal is already aborted', async () => {
    const ac = new AbortController()
    ac.abort()
    await expect(sleep(1000, ac.signal)).rejects.toThrow('Aborted')
  })

  test('rejects with AbortError when aborted during sleep', async () => {
    const ac = new AbortController()
    const pending = sleep(5000, ac.signal)
    setTimeout(() => ac.abort(), 20)
    await expect(pending).rejects.toThrow('Aborted')
  })

  test('resolves normally without a signal', async () => {
    await expect(sleep(10)).resolves.toBeUndefined()
  })
})