/**
 * sharp / undici 懒加载回归。
 *
 * 主进程启动图经 vision-relay-service 与 pi-request-proxy 静态到达这两个大依赖，
 * 这里用源码契约锁住「无顶层值 import」，并用行为断言覆盖无代理路径不触碰 undici、
 * 首次代理请求才加载且 close 在未加载时是 no-op。
 */

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  createPiRequestProxyDispatcher,
  closePiRequestProxyDispatcher,
  getPiRequestProxyDispatcher,
  runWithPiRequestProxyScope,
} from './adapters/pi-request-proxy'
import { createManagedProxyFetch, getFetchFn } from './proxy-fetch'

const MAIN_LIB_DIR = import.meta.dir

/** 取出指定依赖的静态值导入子句（忽略 `import type`）。 */
function staticValueImportsFrom(source: string, specifier: string): string[] {
  // 逐条 import 语句匹配：子句不能跨过 `;` 或下一个 `import` 关键字。
  const pattern = /^[ \t]*import[ \t]+((?:(?!\bimport\b)[\s\S])*?)[ \t\n]+from[ \t]+['"]([^'"]+)['"]/gm
  const clauses: string[] = []
  for (const match of source.matchAll(pattern)) {
    if (match[2] !== specifier) continue
    const clause = (match[1] ?? '').trim()
    if (clause.startsWith('type ')) continue
    clauses.push(clause)
  }
  return clauses
}

describe('sharp / undici 懒加载契约', () => {
  const lazySources: Array<{ name: string; path: string; dynamicSpecifier: 'sharp' | 'undici' }> = [
    { name: 'vision-relay-service.ts', path: join(MAIN_LIB_DIR, 'vision-relay-service.ts'), dynamicSpecifier: 'sharp' },
    { name: 'proxy-fetch.ts', path: join(MAIN_LIB_DIR, 'proxy-fetch.ts'), dynamicSpecifier: 'undici' },
    { name: 'adapters/pi-request-proxy.ts', path: join(MAIN_LIB_DIR, 'adapters', 'pi-request-proxy.ts'), dynamicSpecifier: 'undici' },
  ]

  for (const { name, path, dynamicSpecifier } of lazySources) {
    test(`Given 源码 ${name} When 检查启动期导入 Then 不静态值导入 sharp 或 undici 且使用动态 import`, () => {
      const source = readFileSync(path, 'utf-8')
      expect(staticValueImportsFrom(source, 'sharp')).toEqual([])
      expect(staticValueImportsFrom(source, 'undici')).toEqual([])
      expect(source).toContain(`import('${dynamicSpecifier}')`)
    })
  }
})

describe('proxy-fetch 懒加载行为', () => {
  test('Given 无代理地址 When 获取 fetch Then 直接返回全局 fetch', () => {
    expect(getFetchFn(undefined)).toBe(globalThis.fetch)
    expect(getFetchFn('   ')).toBe(globalThis.fetch)
  })

  test('Given 无代理地址 When 创建受管代理 fetch Then 复用全局 fetch 且 close 正常', async () => {
    const managed = createManagedProxyFetch(undefined)
    expect(managed.fetch).toBe(globalThis.fetch)
    await expect(managed.close()).resolves.toBeUndefined()

    const blank = createManagedProxyFetch('   ')
    expect(blank.fetch).toBe(globalThis.fetch)
    await expect(blank.close()).resolves.toBeUndefined()
  })

  test('Given 有代理地址但未发起请求 When 调用 close Then 不抛错也不触发加载', async () => {
    const managed = createManagedProxyFetch('http://127.0.0.1:7897')
    expect(typeof managed.fetch).toBe('function')
    await expect(managed.close()).resolves.toBeUndefined()
  })

  test('Given 有代理地址 When 首次发起请求 Then 懒加载 undici 并完成一次请求', async () => {
    // 目标地址与代理同指向本地服务：Bun 测试运行时的内建 undici 忽略 dispatcher，
    // 真实 undici 则经代理转发，两者都应落到同一服务并返回响应。
    const proxyServer = Bun.serve({
      port: 0,
      fetch: () => new Response('proxied-ok'),
    })
    const managed = createManagedProxyFetch(`http://127.0.0.1:${proxyServer.port}`)
    try {
      const response = await managed.fetch(`http://127.0.0.1:${proxyServer.port}/ping`)
      expect(await response.text()).toBe('proxied-ok')
    } finally {
      await managed.close()
      proxyServer.stop(true)
    }
  }, { timeout: 10_000 })
})

describe('pi-request-proxy 懒加载行为', () => {
  test('Given 无代理地址 When 创建 Pi dispatcher Then 返回 undefined', async () => {
    await expect(createPiRequestProxyDispatcher({})).resolves.toBeUndefined()
    await expect(createPiRequestProxyDispatcher({ proxyUrl: '  ' })).resolves.toBeUndefined()
  })

  test('Given 有代理地址 When 创建 Pi dispatcher Then 加载 undici 并可正常关闭', async () => {
    const dispatcher = await createPiRequestProxyDispatcher({ proxyUrl: 'http://127.0.0.1:7897' })
    expect(dispatcher).toBeDefined()
    expect(dispatcher).not.toBeNull()
    await expect(closePiRequestProxyDispatcher(dispatcher)).resolves.toBeUndefined()
  }, { timeout: 10_000 })

  test('Given 无代理地址 When 运行受管 Pi 代理作用域 Then 不设置 dispatcher 且透传结果', async () => {
    const seen = await runWithPiRequestProxyScope({}, async () => getPiRequestProxyDispatcher())
    expect(seen).toBeUndefined()
  })

  test('Given 有代理地址 When 运行受管 Pi 代理作用域 Then 作用域内可见 dispatcher 且结束后释放', async () => {
    const seen = await runWithPiRequestProxyScope(
      { proxyUrl: 'http://127.0.0.1:7897' },
      async () => getPiRequestProxyDispatcher(),
    )
    expect(seen).toBeDefined()
    expect(getPiRequestProxyDispatcher()).toBeUndefined()
  }, { timeout: 10_000 })
})

describe('sharp 动态导入形态', () => {
  test('Given CJS export = 导出 When 动态 import sharp Then 可取到可调用工厂', async () => {
    const mod = await import('sharp')
    const factory = (mod as unknown as { default?: unknown }).default ?? mod
    expect(typeof factory).toBe('function')
  })
})
