import { describe, expect, test } from 'bun:test'
import type { Channel } from '@proma/shared'
import { subscribeChannelEventsRefresh } from './channel-events-sync'

/** 造一个只有 id 的渠道快照，列表刷新只关心数量与 id。 */
function channel(id: string): Channel {
  return {
    id,
    name: id,
    provider: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'cipher',
    models: [],
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  }
}

/** 可手动控制 resolve 时机的 listChannels 桩，用于验证在途请求合并。 */
function deferredListChannels() {
  const pending: Array<(channels: Channel[]) => void> = []
  const rejecters: Array<(error: unknown) => void> = []
  let calls = 0
  return {
    get calls(): number {
      return calls
    },
    listChannels: (): Promise<Channel[]> => {
      calls += 1
      return new Promise<Channel[]>((resolve, reject) => {
        pending.push(resolve)
        rejecters.push(reject)
      })
    },
    resolveNext(channels: Channel[]): void {
      const resolve = pending.shift()
      rejecters.shift()
      if (!resolve) throw new Error('没有在途请求可结算')
      resolve(channels)
    },
    rejectNext(error: unknown): void {
      const reject = rejecters.shift()
      pending.shift()
      if (!reject) throw new Error('没有在途请求可结算')
      reject(error)
    },
    resolveAll(channels: Channel[]): void {
      while (pending.length > 0) {
        pending.shift()!(channels)
        rejecters.shift()
      }
    },
  }
}

/** 让出几个微任务轮次，等待 then/finally 链跑完。 */
async function flush(times = 4): Promise<void> {
  for (let i = 0; i < times; i += 1) await Promise.resolve()
}

describe('渠道变更全局刷新', () => {
  test('Given 已订阅 channel:changed When 主进程广播一次变更 Then 重拉渠道列表并写回 atom', async () => {
    let listener: ((channelId: string) => void) | undefined
    const applied: Channel[][] = []
    let listed = 0

    const unsubscribe = subscribeChannelEventsRefresh({
      subscribe: (next) => {
        listener = next
        return () => {
          listener = undefined
        }
      },
      listChannels: () => {
        listed += 1
        return Promise.resolve([channel('xai-1')])
      },
      applyChannels: (channels) => applied.push(channels),
    })

    // 订阅本身不触发请求：首次加载由启动流程负责，避免与初始化竞态。
    expect(listed).toBe(0)
    expect(listener).toBeDefined()

    listener!('xai-1')
    await flush()

    expect(listed).toBe(1)
    expect(applied.map((channels) => channels.map((c) => c.id))).toEqual([['xai-1']])
    unsubscribe()
  })

  test('Given 刷新请求在飞 When 连续收到多个变更事件 Then 只补拉一次而不是每个事件一次', async () => {
    let listener: ((channelId: string) => void) | undefined
    const applied: string[][] = []
    const stub = deferredListChannels()

    const unsubscribe = subscribeChannelEventsRefresh({
      subscribe: (next) => {
        listener = next
        return () => {
          listener = undefined
        }
      },
      listChannels: stub.listChannels,
      applyChannels: (channels) => applied.push(channels.map((c) => c.id)),
    })

    listener!('a')
    listener!('b')
    listener!('c')
    expect(stub.calls).toBe(1)

    stub.resolveNext([channel('a')])
    await flush()
    // 飞行期间的事件合并成一次补拉。
    expect(stub.calls).toBe(2)

    stub.resolveNext([channel('a'), channel('b')])
    await flush()
    expect(stub.calls).toBe(2)
    expect(applied).toEqual([['a'], ['a', 'b']])
    unsubscribe()
  })

  test('Given 已退订 When 之后再来事件或旧响应返回 Then 不再请求也不再写回 atom', async () => {
    let listener: ((channelId: string) => void) | undefined
    let unsubscribed = 0
    const applied: Channel[][] = []
    const stub = deferredListChannels()

    const unsubscribe = subscribeChannelEventsRefresh({
      subscribe: (next) => {
        listener = next
        return () => {
          unsubscribed += 1
        }
      },
      listChannels: stub.listChannels,
      applyChannels: (channels) => applied.push(channels),
    })
    const capturedListener = listener!

    capturedListener('a')
    expect(stub.calls).toBe(1)

    unsubscribe()
    // 重复调用退订不再向下传递，避免 StrictMode 双清理触发两次 removeListener。
    unsubscribe()
    expect(unsubscribed).toBe(1)

    stub.resolveNext([channel('a')])
    await flush()
    expect(applied).toEqual([])

    capturedListener('b')
    expect(stub.calls).toBe(1)
  })

  test('Given 读取渠道列表失败 When 事件到达 Then 上报错误且不写回 atom', async () => {
    let listener: ((channelId: string) => void) | undefined
    const applied: Channel[][] = []
    const errors: unknown[] = []
    const stub = deferredListChannels()

    const unsubscribe = subscribeChannelEventsRefresh({
      subscribe: (next) => {
        listener = next
        return () => {
          listener = undefined
        }
      },
      listChannels: stub.listChannels,
      applyChannels: (channels) => applied.push(channels),
      onError: (error) => errors.push(error),
    })

    listener!('a')
    stub.rejectNext(new Error('IPC 不可用'))
    await flush()

    expect(applied).toEqual([])
    expect(errors).toHaveLength(1)
    unsubscribe()
  })
})
