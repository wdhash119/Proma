import { describe, expect, test } from 'bun:test'
import type { AgentStreamEvent } from '@proma/shared'
import { createAgentStreamEventBatcher } from './agent-stream-event-batcher'

function createDeltaEvent(
  sessionId: string,
  uuid: string,
  textDeltas: string[],
  runStartedAt = 1000,
): AgentStreamEvent {
  return {
    sessionId,
    payload: {
      kind: 'sdk_delta',
      delta: {
        uuid,
        runStartedAt,
        deltas: textDeltas.map((delta) => ({
          type: 'text_delta' as const,
          contentIndex: 0,
          delta,
        })),
      },
    },
  }
}

describe('createAgentStreamEventBatcher', () => {
  test('Given 同帧内同一消息的多个 sdk_delta When 合并后 flush Then 按顺序一次性交付且不改写调用方入参数组', () => {
    const dispatched: AgentStreamEvent[] = []
    let batchCalls = 0
    let scheduledFlush: FrameRequestCallback | null = null

    const batcher = createAgentStreamEventBatcher({
      dispatch: (event) => dispatched.push(event),
      batchFlush: (run) => {
        batchCalls += 1
        run()
      },
      requestFrame: (cb) => {
        scheduledFlush = cb
        return 1
      },
      cancelFrame: () => {},
      scheduleFallback: () => 2,
      cancelFallback: () => {},
    })

    const e1 = createDeltaEvent('s1', 'm1', ['你'])
    const e2 = createDeltaEvent('s1', 'm1', ['好'])
    const e3 = createDeltaEvent('s1', 'm1', ['世界'])
    const originalDeltas = e1.payload.kind === 'sdk_delta' ? [...e1.payload.delta.deltas] : []

    batcher.push(e1)
    batcher.push(e2)
    batcher.push(e3)

    expect(dispatched).toHaveLength(0)
    scheduledFlush!(16)

    expect(batchCalls).toBe(1)
    expect(dispatched).toHaveLength(1)
    expect(dispatched[0]?.payload.kind).toBe('sdk_delta')
    if (dispatched[0]?.payload.kind === 'sdk_delta') {
      expect(dispatched[0].payload.delta.deltas.map((d) => (d as { delta: string }).delta)).toEqual(['你', '好', '世界'])
    }
    if (e1.payload.kind === 'sdk_delta') {
      expect(e1.payload.delta.deltas).toEqual(originalDeltas)
    }
  })

  test('Given 多会话并发 delta 与非 partial 控制事件 When flush Then 多会话合并在单次 batchFlush 内交付且顺序正确', () => {
    const dispatched: AgentStreamEvent[] = []
    let batchCalls = 0
    let scheduledFlush: FrameRequestCallback | null = null

    const batcher = createAgentStreamEventBatcher({
      dispatch: (event) => dispatched.push(event),
      batchFlush: (run) => {
        batchCalls += 1
        run()
      },
      requestFrame: (cb) => {
        scheduledFlush = cb
        return 1
      },
      cancelFrame: () => {},
      scheduleFallback: () => 2,
      cancelFallback: () => {},
    })

    batcher.push(createDeltaEvent('s1', 'm1', ['A']))
    batcher.push(createDeltaEvent('s2', 'm2', ['B']))
    batcher.push({
      sessionId: 's1',
      payload: {
        kind: 'proma_event',
        event: { type: 'complete', sessionId: 's1' } as unknown as Extract<AgentStreamEvent['payload'], { kind: 'proma_event' }>['event'],
      },
    })

    // s1 非 partial 到来时先排空 s1 的挂起增量，保证顺序先于 complete
    expect(dispatched.map((e) => `${e.sessionId}:${e.payload.kind}`)).toEqual([
      's1:sdk_delta',
      's1:proma_event',
    ])

    scheduledFlush!(16)
    expect(batchCalls).toBe(1)
    expect(dispatched.map((e) => `${e.sessionId}:${e.payload.kind}`)).toEqual([
      's1:sdk_delta',
      's1:proma_event',
      's2:sdk_delta',
    ])
  })
})
