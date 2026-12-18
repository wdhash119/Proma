/**
 * 微信聊天最近 contextToken 的内存缓存（有容量与 TTL 上限，纯模块便于单测）。
 * 用于外部 API 主动推送时复用用户最近一条入站消息的上下文令牌。
 */

export const WECHAT_CONTEXT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000
export const WECHAT_CONTEXT_TOKENS_MAX = 200

interface ContextTokenEntry {
  token: string
  updatedAt: number
}

export class WeChatContextTokenCache {
  private readonly entries = new Map<string, ContextTokenEntry>()
  private readonly ttlMs: number
  private readonly maxEntries: number
  private readonly now: () => number

  constructor(options: { ttlMs?: number; maxEntries?: number; now?: () => number } = {}) {
    this.ttlMs = options.ttlMs ?? WECHAT_CONTEXT_TOKEN_TTL_MS
    this.maxEntries = options.maxEntries ?? WECHAT_CONTEXT_TOKENS_MAX
    this.now = options.now ?? Date.now
  }

  remember(chatId: string, token: string): void {
    if (!chatId || !token) return
    this.entries.delete(chatId)
    this.entries.set(chatId, { token, updatedAt: this.now() })
    this.prune()
  }

  get(chatId: string): string {
    const entry = this.entries.get(chatId)
    if (!entry) return ''
    if (this.now() - entry.updatedAt > this.ttlMs) {
      this.entries.delete(chatId)
      return ''
    }
    return entry.token
  }

  has(chatId: string): boolean {
    return Boolean(this.get(chatId))
  }

  prune(): void {
    const now = this.now()
    for (const [chatId, entry] of this.entries) {
      if (now - entry.updatedAt > this.ttlMs) this.entries.delete(chatId)
    }
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }

  clear(): void {
    this.entries.clear()
  }

  get size(): number {
    return this.entries.size
  }
}
