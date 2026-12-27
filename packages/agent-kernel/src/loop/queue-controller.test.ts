import { describe, expect, test } from 'bun:test'
import { QueueController } from './queue-controller.ts'

describe('QueueController 可编辑队列', () => {
  test('Given 依次入队 steer/followUp When list/drain Then 保持 FIFO 与模式隔离', () => {
    const queue = new QueueController({ createUuid: (() => {
      let index = 0
      return () => `q-${++index}`
    })(), now: () => 1000 })
    const first = queue.enqueue('第一条', 'steer')
    const second = queue.enqueue('第二条', 'followUp')
    const third = queue.enqueue('第三条', 'steer')
    expect([first.uuid, second.uuid, third.uuid]).toEqual(['q-1', 'q-2', 'q-3'])
    expect(first.message).toEqual({ role: 'user', content: '第一条', timestamp: 1000, uuid: 'q-1' })

    const listed = queue.list()
    expect(listed.map((item) => item.uuid)).toEqual(['q-1', 'q-2', 'q-3'])
    // list 返回浅拷贝：数组与队列项都不是内部引用
    expect(queue.list()).not.toBe(listed)
    expect(queue.list()[0]).not.toBe(listed[0])

    const steer = queue.drain('steer')
    expect(steer.map((item) => item.uuid)).toEqual(['q-1', 'q-3'])
    expect(queue.list().map((item) => item.uuid)).toEqual(['q-2'])
    expect(queue.drain('followUp').map((item) => item.uuid)).toEqual(['q-2'])
    expect(queue.size).toBe(0)
  })

  test('Given 队列项 When cancel(messageUuid) Then 只移除命中项并返回状态', () => {
    const queue = new QueueController()
    const first = queue.enqueue('a', 'steer')
    const second = queue.enqueue({ role: 'user', content: 'b', timestamp: 1 }, 'followUp')
    expect(queue.cancel('not-exist')).toBe(false)
    expect(queue.cancel(first.uuid)).toBe(true)
    expect(queue.list().map((item) => item.uuid)).toEqual([second.uuid])
    expect(queue.cancel(second.uuid)).toBe(true)
    expect(queue.list()).toEqual([])
  })

  test('Given clear When 调用 Then 队列立即清空', () => {
    const queue = new QueueController()
    queue.enqueue('a', 'steer')
    queue.enqueue('b', 'followUp')
    queue.clear()
    expect(queue.size).toBe(0)
    expect(queue.list()).toEqual([])
  })
})
