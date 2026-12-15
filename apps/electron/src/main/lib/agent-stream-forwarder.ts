import type { AgentStreamEvent, AgentStreamPayload, SDKMessage } from '@proma/shared'

const FOREGROUND_PARTIAL_INTERVAL_MS = 50
const BACKGROUND_PARTIAL_INTERVAL_MS = 250
/** 嵌入可见会话列表的防御上限：超出即视为异常入参。 */
const MAX_VISIBLE_EMBEDDED_SESSION_IDS = 64

type TimerHandle = ReturnType<typeof setTimeout>

interface PendingPartial {
  event: AgentStreamEvent
  send: (event: AgentStreamEvent) => void
  timer?: TimerHandle
}

interface AgentStreamForwarderOptions {
  now?: () => number
  schedule?: (callback: () => void, delayMs: number) => TimerHandle
  cancel?: (timer: TimerHandle) => void
}

function isPartialAssistantPayload(payload: AgentStreamPayload): boolean {
  if (payload.kind === 'sdk_delta') return true
  return payload.kind === 'sdk_message'
    && (payload.message as SDKMessage & { _partial?: unknown })._partial === true
}

/**
 * 校验并归一化 renderer 上报的嵌入可见会话列表。
 *
 * 仅接受非空字符串，去重并限制数量，非法入参直接抛错由 IPC handler 拒绝。
 */
export function normalizeVisibleEmbeddedSessionIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new Error('嵌入可见 Agent 会话列表非法')
  const unique = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string' || item.length === 0) {
      throw new Error('嵌入可见 Agent 会话 ID 非法')
    }
    unique.add(item)
    if (unique.size > MAX_VISIBLE_EMBEDDED_SESSION_IDS) {
      throw new Error(`嵌入可见 Agent 会话数量超过上限 ${MAX_VISIBLE_EMBEDDED_SESSION_IDS}`)
    }
  }
  return [...unique]
}

/**
 * 在 main → renderer 边界合并 Pi 的原生 Delta。
 *
 * 前台会话保持 20fps，后台可见会话降为 4fps；完全不可见（既非前台也不在嵌入
 * 可见集合）的会话只合并缓存 pending，不启动定时器也不发送 IPC，等 visibility
 * 恢复时再释放最新合并快照。终态等非 partial 事件始终直接发送，并在发送前
 * flush 尚未交付的 Delta，保证高频增量不会被中间状态事件覆盖。
 */
export class AgentStreamForwarder {
  private readonly pending = new Map<string, PendingPartial>()
  private readonly lastSentAt = new Map<string, number>()
  /** 当前不可见、仅缓冲合并快照的会话。 */
  private readonly suspended = new Set<string>()
  private readonly now: () => number
  private readonly schedule: (callback: () => void, delayMs: number) => TimerHandle
  private readonly cancel: (timer: TimerHandle) => void

  constructor(options: AgentStreamForwarderOptions = {}) {
    this.now = options.now ?? Date.now
    this.schedule = options.schedule ?? ((callback, delayMs) => setTimeout(callback, delayMs))
    this.cancel = options.cancel ?? clearTimeout
  }

  /**
   * 转发一条流事件。
   *
   * @param foreground 是否前台会话（20fps）；否则可见时按后台 4fps 发送。
   * @param visible 会话对当前投递目标是否可见；false 时 partial 只缓冲不发送。
   */
  forward(
    event: AgentStreamEvent,
    send: (event: AgentStreamEvent) => void,
    foreground: boolean,
    visible = true,
  ): void {
    const { sessionId, payload } = event
    if (!isPartialAssistantPayload(payload)) {
      // 保持 Delta 与紧随其后的终态/状态事件顺序，避免 permission 或 result 抢掉待发送 Delta。
      if (this.pending.has(sessionId)) this.emit(sessionId)
      this.clear(sessionId)
      send(event)
      return
    }

    const hidden = this.resolveHidden(sessionId, visible)
    const existing = this.pending.get(sessionId)
    if (hidden && existing?.timer) {
      // 隐藏期间不保留发送定时器，只保留合并后的 pending；恢复可见时再重排。
      this.cancel(existing.timer)
      delete existing.timer
    }

    let next: PendingPartial
    if (!existing) {
      next = { event, send }
      this.pending.set(sessionId, next)
    } else if (
      existing.event.payload.kind === 'sdk_delta'
      && payload.kind === 'sdk_delta'
      && existing.event.payload.delta.uuid === payload.delta.uuid
      && existing.event.payload.delta.runStartedAt === payload.delta.runStartedAt
      && existing.event.payload.delta.runGeneration === payload.delta.runGeneration
    ) {
      // 同一 delta uuid 连续到达：按顺序拼接增量，复用同一个 pending 与计时器。
      const current = existing.event.payload.delta
      existing.event = {
        ...event,
        payload: {
          kind: 'sdk_delta',
          delta: {
            ...payload.delta,
            deltas: [...current.deltas, ...payload.delta.deltas],
          },
        },
      }
      existing.send = send
      next = existing
    } else if (existing.event.payload.kind === 'sdk_message') {
      // 非 delta 的 partial 快照互相覆盖，保留既有计时器。
      existing.event = event
      existing.send = send
      next = existing
    } else {
      // 旧 delta 被新消息打断：可见时先交付旧快照保持顺序；隐藏时不发过期 partial，只保留最新快照。
      if (!hidden) this.emit(sessionId)
      next = { event, send }
      this.pending.set(sessionId, next)
    }

    if (!hidden && !next.timer) this.schedulePending(sessionId, next, foreground)
  }

  /** 会话切换前后台时按新频率重排尚未发送的快照。 */
  reprioritize(sessionId: string, foreground: boolean): void {
    const pending = this.pending.get(sessionId)
    if (!pending) return
    if (pending.timer) {
      this.cancel(pending.timer)
      delete pending.timer
    }
    // 挂起期间保持无定时器，等 release 释放快照。
    if (this.suspended.has(sessionId)) return
    this.schedulePending(sessionId, pending, foreground)
  }

  /**
   * 会话变为不可见：取消发送定时器但保留已合并的 pending，
   * 后续 partial 继续合并进同一快照，不再触发 IPC。
   */
  suspend(sessionId: string): void {
    this.suspended.add(sessionId)
    const pending = this.pending.get(sessionId)
    if (pending?.timer) {
      this.cancel(pending.timer)
      delete pending.timer
    }
  }

  /** 会话恢复可见（前台或嵌入可见）：删除挂起标记并立即交付最新合并快照。 */
  release(sessionId: string): void {
    this.suspended.delete(sessionId)
    if (this.pending.has(sessionId)) this.emit(sessionId)
  }

  /** 当前会话切到前台时立即交付已合并快照，避免等待后台的 250ms 窗口。 */
  promote(sessionId: string): void {
    this.release(sessionId)
  }

  clear(sessionId: string): void {
    const pending = this.pending.get(sessionId)
    if (pending?.timer) this.cancel(pending.timer)
    this.pending.delete(sessionId)
    this.lastSentAt.delete(sessionId)
    this.suspended.delete(sessionId)
  }

  /** 解析本次事件的可见性：可见即清除挂起标记，不可见则标记为挂起。 */
  private resolveHidden(sessionId: string, visible: boolean): boolean {
    if (visible) {
      this.suspended.delete(sessionId)
      return false
    }
    this.suspended.add(sessionId)
    return true
  }

  private schedulePending(sessionId: string, pending: PendingPartial, foreground: boolean): void {
    const intervalMs = foreground ? FOREGROUND_PARTIAL_INTERVAL_MS : BACKGROUND_PARTIAL_INTERVAL_MS
    const elapsed = this.now() - (this.lastSentAt.get(sessionId) ?? 0)
    pending.timer = this.schedule(() => this.emit(sessionId), Math.max(0, intervalMs - elapsed))
  }

  private emit(sessionId: string): void {
    const pending = this.pending.get(sessionId)
    if (!pending) return
    this.pending.delete(sessionId)
    if (pending.timer) this.cancel(pending.timer)
    this.lastSentAt.set(sessionId, this.now())
    pending.send(pending.event)
  }
}
