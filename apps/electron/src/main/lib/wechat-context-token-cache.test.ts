import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { WeChatContextTokenCache } from './wechat-context-token-cache'

describe('微信 contextToken 内存缓存', () => {
  test('remember/get 复用令牌；刷新同一 chat 不增加容量占用', () => {
    let now = 1_000
    const cache = new WeChatContextTokenCache({ ttlMs: 5_000, maxEntries: 2, now: () => now })
    cache.remember('chat-a', 'tok-1')
    expect(cache.get('chat-a')).toBe('tok-1')
    now += 1_000
    cache.remember('chat-a', 'tok-2')
    expect(cache.size).toBe(1)
    expect(cache.get('chat-a')).toBe('tok-2')
  })

  test('超过 TTL 后返回空并清理过期条目', () => {
    let now = 1_000
    const cache = new WeChatContextTokenCache({ ttlMs: 1_000, now: () => now })
    cache.remember('chat-a', 'tok')
    now += 1_001
    expect(cache.get('chat-a')).toBe('')
    expect(cache.has('chat-a')).toBe(false)
    expect(cache.size).toBe(0)
  })

  test('超过容量上限时淘汰最旧条目，clear 清空全部令牌', () => {
    const cache = new WeChatContextTokenCache({ maxEntries: 2, now: () => 1_000 })
    cache.remember('chat-a', 'a')
    cache.remember('chat-b', 'b')
    cache.remember('chat-c', 'c')
    expect(cache.size).toBe(2)
    expect(cache.get('chat-a')).toBe('')
    expect(cache.get('chat-b')).toBe('b')
    expect(cache.get('chat-c')).toBe('c')
    cache.clear()
    expect(cache.size).toBe(0)
  })

  test('桥接层 start() 在已连接时幂等返回，避免重复启动长轮询', () => {
    const source = readFileSync(join(import.meta.dir, 'wechat-bridge.ts'), 'utf-8')
    expect(source).toContain("if (this.polling && this.client && this.state.status === 'connected') return")
  })
})
