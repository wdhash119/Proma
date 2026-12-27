import { describe, expect, mock, test } from 'bun:test'
import type { Dispatcher } from 'undici'
import {
  getPiRequestProxyDispatcher,
  runWithManagedPiRequestProxy,
  runWithPiRequestProxy,
} from './pi-request-proxy'

describe('Pi request proxy', () => {
  test('Given two concurrent Pi requests When each enters a proxy scope Then dispatchers do not cross-contaminate', async () => {
    const first = {} as Dispatcher
    const second = {} as Dispatcher

    const [firstSeen, secondSeen] = await Promise.all([
      runWithPiRequestProxy(first, async () => {
        await Bun.sleep(10)
        return getPiRequestProxyDispatcher()
      }),
      runWithPiRequestProxy(second, async () => {
        await Bun.sleep(1)
        return getPiRequestProxyDispatcher()
      }),
    ])

    expect(firstSeen).toBe(first)
    expect(secondSeen).toBe(second)
    expect(getPiRequestProxyDispatcher()).toBeUndefined()
  })

  test('Given a managed proxy dispatcher When the operation resolves Then closes it after leaving its async scope', async () => {
    const close = mock(() => Promise.resolve())
    const dispatcher = { close } as unknown as Dispatcher

    await expect(runWithManagedPiRequestProxy(dispatcher, async () => {
      expect(getPiRequestProxyDispatcher()).toBe(dispatcher)
      return 'done'
    })).resolves.toBe('done')

    expect(close).toHaveBeenCalledTimes(1)
    expect(getPiRequestProxyDispatcher()).toBeUndefined()
  })

  test('Given a managed proxy dispatcher When the operation fails Then still closes it', async () => {
    const close = mock(() => Promise.resolve())
    const dispatcher = { close } as unknown as Dispatcher

    await expect(runWithManagedPiRequestProxy(dispatcher, async () => {
      throw new Error('OAuth failed')
    })).rejects.toThrow('OAuth failed')

    expect(close).toHaveBeenCalledTimes(1)
  })

})
