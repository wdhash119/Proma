import { describe, expect, test } from 'bun:test'
import { createMemoryCredentialStore } from './memory-credential-store.ts'

describe('内存 CredentialStore 契约', () => {
  test('Given 空 store When 读写删 Then 返回与 pi-ai InMemoryCredentialStore 一致', async () => {
    const store = createMemoryCredentialStore()

    expect(await store.read('anthropic')).toBeUndefined()
    expect(await store.list()).toEqual([])

    const stored = await store.modify('openai-codex', async () => ({
      type: 'oauth',
      access: 'access-1',
      refresh: 'refresh-1',
      expires: 1234567890,
    }))
    expect(stored).toMatchObject({ type: 'oauth', access: 'access-1', refresh: 'refresh-1' })
    expect(await store.read('openai-codex')).toMatchObject({ access: 'access-1' })
    expect(await store.list()).toEqual([{ providerId: 'openai-codex', type: 'oauth' }])

    // modify 返回 undefined 表示不修改，解析为写前当前凭据
    const unchanged = await store.modify('openai-codex', async () => undefined)
    expect(unchanged).toMatchObject({ access: 'access-1' })
    expect(await store.read('openai-codex')).toMatchObject({ access: 'access-1' })

    // modify 收到当前凭据，可做读-改-写
    const rotated = await store.modify('openai-codex', async (current) => {
      if (current?.type !== 'oauth') {
        return undefined
      }
      return { ...current, access: 'access-2', refresh: 'refresh-2' }
    })
    expect(rotated).toMatchObject({ access: 'access-2', refresh: 'refresh-2' })

    await store.delete('openai-codex')
    expect(await store.read('openai-codex')).toBeUndefined()
    expect(await store.list()).toEqual([])
  })

  test('Given 同一 provider 并发 modify When 提交 Then 写操作串行执行且后者基于前者结果', async () => {
    const store = createMemoryCredentialStore()
    const order: string[] = []

    await store.modify('xai', async () => ({
      type: 'api_key',
      key: 'initial',
    }))

    const first = store.modify('xai', async (current) => {
      order.push('first-start')
      await new Promise((resolve) => setTimeout(resolve, 10))
      const key = current?.type === 'api_key' ? current.key ?? '' : ''
      order.push('first-end')
      return { type: 'api_key', key: `${key}+first` }
    })
    const second = store.modify('xai', async (current) => {
      order.push('second-start')
      const key = current?.type === 'api_key' ? current.key ?? '' : ''
      order.push('second-end')
      return { type: 'api_key', key: `${key}+second` }
    })

    const results = await Promise.all([first, second])
    expect(order).toEqual(['first-start', 'first-end', 'second-start', 'second-end'])
    expect(results[1]).toEqual({ type: 'api_key', key: 'initial+first+second' })
    expect(await store.read('xai')).toEqual({ type: 'api_key', key: 'initial+first+second' })
  })

  test('Given 不同 provider 并发写 When 提交 Then 互不阻塞且各自独立持久化', async () => {
    const store = createMemoryCredentialStore()
    const results = await Promise.all([
      store.modify('openai-codex', async () => ({ type: 'api_key', key: 'codex' })),
      store.modify('xai', async () => ({ type: 'api_key', key: 'xai' })),
    ])
    expect(results).toEqual([
      { type: 'api_key', key: 'codex' },
      { type: 'api_key', key: 'xai' },
    ])
    const list = await store.list()
    expect(list.map((item) => item.providerId).sort()).toEqual(['openai-codex', 'xai'])
  })

  test('Given 已中止 signal When 调用读写 Then 抛出中止错误且不修改数据', async () => {
    const store = createMemoryCredentialStore()
    const controller = new AbortController()
    controller.abort(new Error('测试中止'))

    expect(await store.read('xai', { signal: controller.signal }).catch((error: unknown) => error))
      .toBeInstanceOf(Error)
    await store.modify('xai', async () => ({ type: 'api_key', key: 'never' }), {
      signal: controller.signal,
    }).catch(() => undefined)
    expect(await store.read('xai')).toBeUndefined()
  })
})
