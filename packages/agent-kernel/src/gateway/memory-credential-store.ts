/**
 * 内存 CredentialStore：实现 pi-ai 的 CredentialStore 读写契约，
 * 按 providerId 串行化写入，供在没有注入持久化 store 时作为默认实现。
 */
import type {
  AuthOperationOptions,
  Credential,
  CredentialInfo,
  CredentialStore,
} from '@earendil-works/pi-ai'

/** 创建一个内存 CredentialStore（每个 providerId 同一时刻只有一个写操作在跑）。 */
export function createMemoryCredentialStore(): CredentialStore {
  const credentials = new Map<string, Credential>()
  const chains = new Map<string, Promise<void>>()

  function throwIfAborted(signal?: AbortSignal): void {
    signal?.throwIfAborted()
  }

  /** 按 providerId 排队执行写操作，前序失败不阻塞后续任务。 */
  async function enqueue<T>(
    providerId: string,
    task: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    // 声明为 async 保证中止错误以 rejected Promise 形式抛出，而不是同步抛出。
    throwIfAborted(signal)
    const previous = chains.get(providerId) ?? Promise.resolve()
    const run = (async () => {
      await previous.catch(() => undefined)
      throwIfAborted(signal)
      return await task()
    })()
    const tail = run.then(
      () => undefined,
      () => undefined,
    )
    chains.set(providerId, tail)
    void tail.then(() => {
      if (chains.get(providerId) === tail) {
        chains.delete(providerId)
      }
    })
    return run
  }

  return {
    async read(
      providerId: string,
      options?: AuthOperationOptions,
    ): Promise<Credential | undefined> {
      throwIfAborted(options?.signal)
      return credentials.get(providerId)
    },

    async list(
      options?: AuthOperationOptions,
    ): Promise<readonly CredentialInfo[]> {
      throwIfAborted(options?.signal)
      return [...credentials.entries()].map(([providerId, credential]): CredentialInfo => ({
        providerId,
        type: credential.type,
      }))
    },

    modify(
      providerId: string,
      fn: (current: Credential | undefined) => Promise<Credential | undefined>,
      options?: AuthOperationOptions,
    ): Promise<Credential | undefined> {
      return enqueue(
        providerId,
        async () => {
          const current = credentials.get(providerId)
          const next = await fn(current)
          throwIfAborted(options?.signal)
          if (next !== undefined) {
            credentials.set(providerId, next)
          }
          // 与 pi-ai InMemoryCredentialStore 语义一致：返回 undefined 表示不修改，解析为写后凭据。
          return next ?? current
        },
        options?.signal,
      )
    },

    delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
      return enqueue(
        providerId,
        async () => {
          credentials.delete(providerId)
        },
        options?.signal,
      )
    },
  }
}
