import type { AgentStreamEvent } from '@proma/shared'

interface AgentStreamEventBatcherOptions {
  dispatch: (event: AgentStreamEvent) => void
  /** 将单帧 flush 中的多会话 dispatch 合并为一次 React 批量提交。 */
  batchFlush?: (callback: () => void) => void
  requestFrame?: (callback: FrameRequestCallback) => number
  cancelFrame?: (handle: number) => void
  /** 帧调度被后台节流时的交付兜底。 */
  scheduleFallback?: (callback: () => void, delayMs: number) => number
  cancelFallback?: (handle: number) => void
  fallbackDelayMs?: number
}

function isPartialAssistantEvent(event: AgentStreamEvent): boolean {
  return event.payload.kind === 'sdk_delta'
    || (event.payload.kind === 'sdk_message'
      && (event.payload.message as Record<string, unknown>)._partial === true)
}

function cloneDeltaEntry(event: AgentStreamEvent): AgentStreamEvent {
  if (event.payload.kind !== 'sdk_delta') return event
  return {
    ...event,
    payload: {
      kind: 'sdk_delta',
      delta: {
        ...event.payload.delta,
        deltas: event.payload.delta.deltas.slice(),
      },
    },
  }
}

function mergePendingEvents(current: AgentStreamEvent, next: AgentStreamEvent): AgentStreamEvent {
  if (current.payload.kind !== 'sdk_delta' || next.payload.kind !== 'sdk_delta') {
    return cloneDeltaEntry(next)
  }
  if (current.payload.delta.uuid !== next.payload.delta.uuid) return cloneDeltaEntry(next)
  if (current.payload.delta.runStartedAt !== next.payload.delta.runStartedAt) return cloneDeltaEntry(next)
  const mergedDeltas = current.payload.delta.deltas
  mergedDeltas.push(...next.payload.delta.deltas)
  return {
    ...next,
    payload: {
      kind: 'sdk_delta',
      delta: {
        ...next.payload.delta,
        deltas: mergedDeltas,
      },
    },
  }
}

/**
 * renderer 每帧最多处理每个会话的一组 Delta；非 Delta 会先交付尚未发送的增量。
 * 这样后台流即使抵达同一帧，也不会丢失 token 或覆盖状态事件顺序。
 */
export function createAgentStreamEventBatcher(options: AgentStreamEventBatcherOptions) {
  const pending = new Map<string, AgentStreamEvent>()
  const requestFrame = options.requestFrame ?? window.requestAnimationFrame
  const cancelFrame = options.cancelFrame ?? window.cancelAnimationFrame
  const scheduleFallback = options.scheduleFallback ?? ((callback, delayMs) => window.setTimeout(callback, delayMs))
  const cancelFallback = options.cancelFallback ?? ((handle) => window.clearTimeout(handle))
  const fallbackDelayMs = options.fallbackDelayMs ?? 100
  let frame: number | null = null
  let fallback: number | null = null

  /** rAF 与 timeout 是同一批 pending events 的竞速调度器；任一方获胜都必须撤销另一方。 */
  const cancelScheduledFlush = (): void => {
    if (frame !== null) cancelFrame(frame)
    if (fallback !== null) cancelFallback(fallback)
    frame = null
    fallback = null
  }

  const flush = (): void => {
    // 后台时 fallback 会先运行；若不撤销被冻结的 rAF，窗口恢复后会集中执行所有旧回调。
    cancelScheduledFlush()
    const events = [...pending.values()]
    pending.clear()
    if (events.length === 0) return
    const run = (): void => {
      for (const event of events) options.dispatch(event)
    }
    if (options.batchFlush) options.batchFlush(run)
    else run()
  }

  return {
    push(event: AgentStreamEvent): void {
      if (!isPartialAssistantEvent(event)) {
        const existing = pending.get(event.sessionId)
        if (existing) {
          pending.delete(event.sessionId)
          options.dispatch(existing)
        }
        options.dispatch(event)
        return
      }
      const existing = pending.get(event.sessionId)
      if (
        existing?.payload.kind === 'sdk_delta'
        && (event.payload.kind !== 'sdk_delta'
          || existing.payload.delta.uuid !== event.payload.delta.uuid
          || existing.payload.delta.runStartedAt !== event.payload.delta.runStartedAt)
      ) {
        pending.delete(event.sessionId)
        options.dispatch(existing)
        pending.set(event.sessionId, cloneDeltaEntry(event))
      } else {
        pending.set(event.sessionId, existing ? mergePendingEvents(existing, event) : cloneDeltaEntry(event))
      }
      if (frame === null) {
        frame = requestFrame(flush)
        // backgroundThrottling 可能暂停 requestAnimationFrame；定时器确保
        // Agent 仍在运行时 renderer 至少能周期性收到可见增量。
        fallback = scheduleFallback(flush, fallbackDelayMs)
      }
    },
    clear(sessionId: string): void {
      pending.delete(sessionId)
      if (pending.size === 0) cancelScheduledFlush()
    },
    dispose(): void {
      cancelScheduledFlush()
      pending.clear()
    },
  }
}
