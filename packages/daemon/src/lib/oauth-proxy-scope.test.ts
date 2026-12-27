import { describe, expect, test } from 'bun:test'

// 绕过其他测试文件对 './oauth-proxy-scope' 的 mock.module 污染：
// 用 query parameter 强制重新加载真实模块。
const { buildOAuthNoProxy, readNoProxyEnvironment, runWithOAuthProxyScope } = await import(`./oauth-proxy-scope.ts?_real=${Date.now()}`)
const { getPiRequestProxyDispatcher } = await import('./adapters/pi-request-proxy')

describe('OAuth proxy scope', () => {
  test('Given a user NO_PROXY list When building OAuth exclusions Then preserves it and includes every loopback host', () => {
    expect(buildOAuthNoProxy('internal.example,localhost')).toBe('internal.example,localhost,127.0.0.1,[::1]')
  })

  test('Given a NO_PROXY wildcard When building OAuth exclusions Then preserves its all-direct meaning', () => {
    expect(buildOAuthNoProxy('*')).toBe('*')
  })

  test('Given both NO_PROXY environment variable spellings When resolving exclusions Then prefers lowercase like Undici', () => {
    expect(readNoProxyEnvironment({
      NO_PROXY: 'uppercase.example',
      no_proxy: 'lowercase.example',
    })).toBe('lowercase.example')
  })

  test('Given an application proxy When running OAuth Then scopes the entire operation to that proxy', async () => {
    await expect(runWithOAuthProxyScope(async () => {
      expect(getPiRequestProxyDispatcher()).toBeDefined()
      return 'token'
    }, { getProxyUrl: async () => 'http://127.0.0.1:7890' })).resolves.toBe('token')

    expect(getPiRequestProxyDispatcher()).toBeUndefined()
  })

  test('Given no configured proxy When running OAuth Then preserves direct networking while retaining loopback exclusions', async () => {
    await expect(runWithOAuthProxyScope(async () => {
      expect(getPiRequestProxyDispatcher()).toBeUndefined()
      return 'token'
    }, { getProxyUrl: async () => undefined })).resolves.toBe('token')
  })
})
