import { describe, expect, test } from 'bun:test'
import { FileMutationLock } from './file-mutation-lock.ts'

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

describe('FileMutationLock 路径写锁', () => {
  test('Given 同一规范路径两个并发写任务 When 执行 Then 严格串行', async () => {
    const lock = new FileMutationLock()
    const order: string[] = []
    let active = 0
    let maxActive = 0
    const task = (name: string, wait: number) => async (): Promise<string> => {
      active += 1
      maxActive = Math.max(maxActive, active)
      order.push(`${name}-start`)
      await delay(wait)
      order.push(`${name}-end`)
      active -= 1
      return name
    }
    const results = await Promise.all([
      lock.withLock('/tmp/same.txt', task('first', 15)),
      lock.withLock('/tmp/same.txt', task('second', 1)),
    ])
    expect(results).toEqual(['first', 'second'])
    expect(maxActive).toBe(1)
    expect(order).toEqual(['first-start', 'first-end', 'second-start', 'second-end'])
  })

  test('Given 不同路径任务 When 并发执行 Then 互不阻塞', async () => {
    const lock = new FileMutationLock()
    let active = 0
    let maxActive = 0
    const task = async (): Promise<void> => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await delay(10)
      active -= 1
    }
    await Promise.all([
      lock.withLock('/a.txt', task),
      lock.withLock('/b.txt', task),
    ])
    expect(maxActive).toBe(2)
  })

  test('Given 前序任务抛错 When 后续任务排队 Then 后续仍执行并清理锁表', async () => {
    const lock = new FileMutationLock()
    const first = lock.withLock('/x', async () => {
      await delay(5)
      throw new Error('boom')
    })
    await expect(first).rejects.toThrow('boom')
    await expect(lock.withLock('/x', async () => 'after-error')).resolves.toBe('after-error')
    await delay(0)
    expect(lock.size).toBe(0)
  })
})
