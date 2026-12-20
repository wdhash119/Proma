/**
 * 代理 Fetch 工具
 *
 * 基于 undici ProxyAgent 创建支持 HTTP 代理的 fetch 函数。
 * 用于渠道配置了代理地址时，让 AI API 请求走指定代理。
 *
 * undici 体积较大且冷加载耗时约 0.35 s，因此改为首次真正发起代理请求时才动态 import
 * 并缓存模块；无代理路径（返回全局 fetch）与未发起请求就 close 的路径都不加载 undici。
 */

import type { Dispatcher, RequestInfo, RequestInit } from 'undici'

type UndiciModule = typeof import('undici')

export interface ManagedProxyFetch {
  fetch: typeof globalThis.fetch
  close: () => Promise<void>
}

let undiciModulePromise: Promise<UndiciModule> | undefined

/** 首次代理请求时才加载 undici 并缓存；加载失败时清空缓存，允许后续请求重试。 */
function loadUndici(): Promise<UndiciModule> {
  if (!undiciModulePromise) {
    undiciModulePromise = import('undici').catch((error: unknown) => {
      undiciModulePromise = undefined
      throw error
    })
  }
  return undiciModulePromise
}

interface LazyProxyChannel {
  fetch: typeof globalThis.fetch
  close: () => Promise<void>
}

/**
 * 创建惰性代理通道：调用时不加载 undici，直到首次 fetch 才加载模块并构造 ProxyAgent。
 * 未发起过请求时 close 为 no-op，不会触发 undici 加载。
 */
function createLazyProxyChannel(proxyUrl: string): LazyProxyChannel {
  let loadedPromise: Promise<{ undici: UndiciModule; dispatcher: Dispatcher }> | undefined

  const load = (): Promise<{ undici: UndiciModule; dispatcher: Dispatcher }> => {
    if (!loadedPromise) {
      loadedPromise = loadUndici().then((undici) => ({
        undici,
        dispatcher: new undici.ProxyAgent(proxyUrl) as unknown as Dispatcher,
      }))
      // 构造或加载失败时清空缓存，避免把一次失败永久固化。
      void loadedPromise.catch(() => {
        loadedPromise = undefined
      })
    }
    return loadedPromise
  }

  const proxyFetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    return load().then(({ undici, dispatcher }) => undici.fetch(
      input as Parameters<UndiciModule['fetch']>[0],
      { ...init, dispatcher } as Parameters<UndiciModule['fetch']>[1],
    ))
  }) as unknown as typeof globalThis.fetch

  const close = async (): Promise<void> => {
    if (!loadedPromise) return
    const loaded = await loadedPromise.catch(() => undefined)
    if (!loaded) return
    await (loaded.dispatcher as Dispatcher & { close?: () => Promise<void> }).close?.().catch(() => undefined)
  }

  return { fetch: proxyFetch, close }
}

/**
 * 创建可释放的请求级代理 fetch。短生命周期操作（例如 MCP 验证）必须在 finally
 * 调用 close，长期 MCP 连接则由 connection 生命周期持有并在 close 时释放。
 */
export function createManagedProxyFetch(proxyUrl?: string): ManagedProxyFetch {
  const normalizedProxyUrl = proxyUrl?.trim()
  if (!normalizedProxyUrl) return { fetch, close: async () => undefined }

  return createLazyProxyChannel(normalizedProxyUrl)
}

/**
 * 创建代理 fetch 函数
 *
 * @param proxyUrl 代理地址（如 http://127.0.0.1:7890）
 * @returns 走代理的 fetch 函数，签名兼容全局 fetch
 */
function createProxyFetch(proxyUrl: string): typeof globalThis.fetch {
  return createLazyProxyChannel(proxyUrl).fetch
}

/**
 * 根据代理地址获取 fetch 函数
 *
 * 如果 proxyUrl 有值则返回代理 fetch，否则返回全局 fetch。
 */
export function getFetchFn(proxyUrl?: string): typeof globalThis.fetch {
  if (proxyUrl?.trim()) {
    return createProxyFetch(proxyUrl.trim())
  }
  return fetch
}
