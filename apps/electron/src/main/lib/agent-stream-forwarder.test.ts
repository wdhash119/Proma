import { describe, expect, test } from 'bun:test'
import type { AgentStreamEvent } from '@proma/shared'
import { AgentStreamForwarder, normalizeVisibleEmbeddedSessionIds } from './agent-stream-forwarder'

type TimerHandle = ReturnType<typeof setTimeout>

interface DeferredTimer {
  id: number
  callback: () => void
  delayMs: number
  cancelled: boolean
}

function createFakeScheduler() {
  let nextId = 0
  const timers = new Map<number, DeferredTimer>()
  return {
    timers,
    schedule(callback: () => void, delayMs: number): TimerHandle {
      const id = ++nextId
      timers.set(id, { id, callback, delayMs, cancelled: false })
      return id as unknown as TimerHandle
    },
    cancel(timer: TimerHandle): void {
      const entry = timers.get(timer as unknown as number)
      if (entry) entry.cancelled = true
    },
    activeTimers(): DeferredTimer[] {
      return [...timers.values()].filter((timer) => !timer.cancelled && timers.has(timer.id))
    },
    fire(timer: DeferredTimer): void {
      if (timer.cancelled || !timers.has(timer.id)) return
      timers.delete(timer.id)
      timer.callback()
    },
    takeActive(): DeferredTimer {
      const active = this.activeTimers()
      expect(active.length).toBeGreaterThan(0)
      return active[active.length - 1]!
    },
  }
}

function partialEvent(sessionId: string, delta: string, uuid = 'delta-1'): AgentStreamEvent {
  return {
    sessionId,
    payload: {
      kind: 'sdk_delta',
      delta: {
        uuid,
        runStartedAt: 1,
        runGeneration: 1,
        deltas: [delta],
      },
    },
  } as unknown as AgentStreamEvent
}

function terminalEvent(sessionId: string): AgentStreamEvent {
  return {
    sessionId,
    payload: {
      kind: 'sdk_message',
      message: { role: 'assistant', type: 'assistant', content: [] },
    },
  } as unknown as AgentStreamEvent
}

describe('AgentStreamForwarder 可见性切换与合并语义', () => {
  test('Given 前台 delta 已排队 When 后台重排 Then 保留 pending 且只延后计时不丢数据', () => {
    let now = 1_000
    const scheduler = createFakeScheduler()
    const forwarder = new AgentStreamForwarder({
      now: () => now,
      schedule: (cb, delay) => scheduler.schedule(cb, delay),
      cancel: (timer) => scheduler.cancel(timer),
    })
    const sent: AgentStreamEvent[] = []

    // 首次发送建立 lastSentAt 基准。
    forwarder.forward(partialEvent('s1', 'a'), (event) => sent.push(event), true)
    scheduler.fire(scheduler.takeActive())
    expect(sent).toHaveLength(1)

    now = 1_010
    forwarder.forward(partialEvent('s1', 'b'), (event) => sent.push(event), true)
    const first = scheduler.takeActive()
    expect(first.delayMs).toBe(40)
    expect(sent).toHaveLength(1)

    now = 1_020
    forwarder.reprioritize('s1', false)
    expect(sent).toHaveLength(1)
    expect(scheduler.timers.get(first.id)?.cancelled).toBe(true)
    const rescheduled = scheduler.takeActive()
    // 后台间隔 250ms，距 lastSentAt 已过 20ms，剩余 230ms；pending 内容保持未丢弃。
    expect(rescheduled.delayMs).toBe(230)

    scheduler.fire(rescheduled)
    expect(sent).toHaveLength(2)
    expect((sent[1]!.payload as unknown as { delta: { deltas: string[] } }).delta.deltas).toEqual(['b'])
  })

  test('Given 后台 pending 快照 When 切入前台 promote Then 立即发送不再等待剩余计时', () => {
    let now = 2_000
    const scheduler = createFakeScheduler()
    const forwarder = new AgentStreamForwarder({
      now: () => now,
      schedule: (cb, delay) => scheduler.schedule(cb, delay),
      cancel: (timer) => scheduler.cancel(timer),
    })
    const sent: AgentStreamEvent[] = []

    forwarder.forward(partialEvent('s2', 'first'), (event) => sent.push(event), false)
    scheduler.fire(scheduler.takeActive())
    expect(sent).toHaveLength(1)

    now = 2_010
    forwarder.forward(partialEvent('s2', 'bg'), (event) => sent.push(event), false)
    const pending = scheduler.takeActive()
    expect(pending.delayMs).toBe(240)
    expect(sent).toHaveLength(1)

    forwarder.promote('s2')
    expect(sent).toHaveLength(2)
    expect(scheduler.timers.get(pending.id)?.cancelled).toBe(true)
    // promote 在 2010ms 发送并刷新 lastSentAt，2020ms 的新 delta 仍按 50ms 窗口等待剩余 40ms。
    now = 2_020
    forwarder.forward(partialEvent('s2', 'next'), (event) => sent.push(event), true)
    expect(sent).toHaveLength(2)
    expect(scheduler.takeActive().delayMs).toBe(40)
  })

  test('Given 同一 delta uuid 连续到达 When 合并 Then 保留双方增量只安排一次发送', () => {
    let now = 3_000
    const scheduler = createFakeScheduler()
    const forwarder = new AgentStreamForwarder({
      now: () => now,
      schedule: (cb, delay) => scheduler.schedule(cb, delay),
      cancel: (timer) => scheduler.cancel(timer),
    })
    const sent: AgentStreamEvent[] = []

    forwarder.forward(partialEvent('s3', 'a'), (event) => sent.push(event), true)
    forwarder.forward(partialEvent('s3', 'b'), (event) => sent.push(event), true)
    expect(scheduler.activeTimers()).toHaveLength(1)

    scheduler.fire(scheduler.takeActive())
    expect(sent).toHaveLength(1)
    expect((sent[0]!.payload as unknown as { delta: { deltas: string[] } }).delta.deltas).toEqual(['a', 'b'])
  })

  test('Given 存在 pending delta When 终态到达 Then 先 flush delta 再发送终态保持顺序', () => {
    const scheduler = createFakeScheduler()
    const forwarder = new AgentStreamForwarder({
      now: () => 4_000,
      schedule: (cb, delay) => scheduler.schedule(cb, delay),
      cancel: (timer) => scheduler.cancel(timer),
    })
    const sent: AgentStreamEvent[] = []

    forwarder.forward(partialEvent('s4', 'partial'), (event) => sent.push(event), true)
    const pending = scheduler.takeActive()
    forwarder.forward(terminalEvent('s4'), (event) => sent.push(event), true)

    expect(sent).toHaveLength(2)
    expect(sent[0]!.payload.kind).toBe('sdk_delta')
    expect(sent[1]!.payload.kind).toBe('sdk_message')
    expect(scheduler.timers.get(pending.id)?.cancelled).toBe(true)
    expect(scheduler.activeTimers()).toHaveLength(0)
  })

  test('Given 会话被 clear When 计时器到点或再次 promote Then 不发送旧 pending', () => {
    const scheduler = createFakeScheduler()
    const forwarder = new AgentStreamForwarder({
      now: () => 5_000,
      schedule: (cb, delay) => scheduler.schedule(cb, delay),
      cancel: (timer) => scheduler.cancel(timer),
    })
    const sent: AgentStreamEvent[] = []

    forwarder.forward(partialEvent('s5', 'old'), (event) => sent.push(event), true)
    const pending = scheduler.takeActive()
    forwarder.clear('s5')

    expect(scheduler.timers.get(pending.id)?.cancelled).toBe(true)
    forwarder.promote('s5')
    scheduler.fire(pending)
    expect(sent).toHaveLength(0)
  })
})

function partialMessageEvent(sessionId: string, text: string): AgentStreamEvent {
  return {
    sessionId,
    payload: {
      kind: 'sdk_message',
      message: { role: 'assistant', type: 'assistant', content: [{ type: 'text', text }], _partial: true },
    },
  } as unknown as AgentStreamEvent
}

describe('AgentStreamForwarder 不可见会话缓冲与可见释放', () => {
  test('Given 会话不可见 When 连续 partial 到达 Then 不创建定时器也不发送，可见释放时只发合并后的最新快照', () => {
    const scheduler = createFakeScheduler()
    const forwarder = new AgentStreamForwarder({
      now: () => 6_000,
      schedule: (cb, delay) => scheduler.schedule(cb, delay),
      cancel: (timer) => scheduler.cancel(timer),
    })
    const sent: AgentStreamEvent[] = []

    forwarder.forward(partialEvent('s6', 'a'), (event) => sent.push(event), false, false)
    forwarder.forward(partialEvent('s6', 'b'), (event) => sent.push(event), false, false)
    forwarder.forward(partialEvent('s6', 'c'), (event) => sent.push(event), false, false)

    expect(sent).toHaveLength(0)
    expect(scheduler.activeTimers()).toHaveLength(0)

    forwarder.release('s6')
    expect(sent).toHaveLength(1)
    expect((sent[0]!.payload as unknown as { delta: { deltas: string[] } }).delta.deltas).toEqual(['a', 'b', 'c'])
    expect(scheduler.activeTimers()).toHaveLength(0)
  })

  test('Given 可见会话正在等待发送 When suspend Then 取消定时器但保留 pending，恢复可见时立即释放合并快照', () => {
    let now = 7_000
    const scheduler = createFakeScheduler()
    const forwarder = new AgentStreamForwarder({
      now: () => now,
      schedule: (cb, delay) => scheduler.schedule(cb, delay),
      cancel: (timer) => scheduler.cancel(timer),
    })
    const sent: AgentStreamEvent[] = []

    forwarder.forward(partialEvent('s7', 'a'), (event) => sent.push(event), true)
    scheduler.fire(scheduler.takeActive())
    expect(sent).toHaveLength(1)

    now = 7_010
    forwarder.forward(partialEvent('s7', 'b'), (event) => sent.push(event), true)
    const pendingTimer = scheduler.takeActive()
    expect(pendingTimer.delayMs).toBe(40)

    now = 7_020
    forwarder.suspend('s7')
    expect(scheduler.timers.get(pendingTimer.id)?.cancelled).toBe(true)
    expect(scheduler.activeTimers()).toHaveLength(0)
    expect(sent).toHaveLength(1)

    // 挂起期间新 delta 继续合并进原快照，但不会触发任何发送。
    now = 7_100
    forwarder.forward(partialEvent('s7', 'c'), (event) => sent.push(event), true, false)
    expect(sent).toHaveLength(1)
    expect(scheduler.activeTimers()).toHaveLength(0)

    forwarder.release('s7')
    expect(sent).toHaveLength(2)
    expect((sent[1]!.payload as unknown as { delta: { deltas: string[] } }).delta.deltas).toEqual(['b', 'c'])
  })

  test('Given 挂起中的会话 When reprioritize Then 仍不启动定时器保持纯缓冲', () => {
    const scheduler = createFakeScheduler()
    const forwarder = new AgentStreamForwarder({
      now: () => 8_000,
      schedule: (cb, delay) => scheduler.schedule(cb, delay),
      cancel: (timer) => scheduler.cancel(timer),
    })
    const sent: AgentStreamEvent[] = []

    forwarder.forward(partialEvent('s8', 'a'), (event) => sent.push(event), false, false)
    forwarder.reprioritize('s8', true)
    forwarder.reprioritize('s8', false)

    expect(sent).toHaveLength(0)
    expect(scheduler.activeTimers()).toHaveLength(0)
  })

  test('Given 不可见会话缓存了 partial When 终态到达 Then 先 flush 合并快照再发终态并清空，之后释放不重复发过期 partial', () => {
    const scheduler = createFakeScheduler()
    const forwarder = new AgentStreamForwarder({
      now: () => 9_000,
      schedule: (cb, delay) => scheduler.schedule(cb, delay),
      cancel: (timer) => scheduler.cancel(timer),
    })
    const sent: AgentStreamEvent[] = []

    forwarder.forward(partialEvent('s9', 'a'), (event) => sent.push(event), false, false)
    forwarder.forward(partialEvent('s9', 'b'), (event) => sent.push(event), false, false)
    expect(sent).toHaveLength(0)

    forwarder.forward(terminalEvent('s9'), (event) => sent.push(event), false, false)

    expect(sent).toHaveLength(2)
    expect(sent[0]!.payload.kind).toBe('sdk_delta')
    expect((sent[0]!.payload as unknown as { delta: { deltas: string[] } }).delta.deltas).toEqual(['a', 'b'])
    expect(sent[1]!.payload.kind).toBe('sdk_message')
    expect(scheduler.activeTimers()).toHaveLength(0)

    forwarder.release('s9')
    expect(sent).toHaveLength(2)
  })

  test('Given 不可见会话出现新 uuid delta When 旧 pending 被替换 Then 丢弃过期 partial 不发送', () => {
    const scheduler = createFakeScheduler()
    const forwarder = new AgentStreamForwarder({
      now: () => 10_000,
      schedule: (cb, delay) => scheduler.schedule(cb, delay),
      cancel: (timer) => scheduler.cancel(timer),
    })
    const sent: AgentStreamEvent[] = []

    forwarder.forward(partialEvent('s10', 'old', 'uuid-1'), (event) => sent.push(event), false, false)
    forwarder.forward(partialEvent('s10', 'new', 'uuid-2'), (event) => sent.push(event), false, false)
    expect(sent).toHaveLength(0)
    expect(scheduler.activeTimers()).toHaveLength(0)

    forwarder.release('s10')
    expect(sent).toHaveLength(1)
    expect((sent[0]!.payload as unknown as { delta: { uuid: string; deltas: string[] } }).delta.uuid).toBe('uuid-2')
    expect((sent[0]!.payload as unknown as { delta: { uuid: string; deltas: string[] } }).delta.deltas).toEqual(['new'])
  })

  test('Given 嵌入可见的后台会话 When partial 到达并释放 Then 恢复后按 250ms 后台频率继续发送', () => {
    let now = 11_000
    const scheduler = createFakeScheduler()
    const forwarder = new AgentStreamForwarder({
      now: () => now,
      schedule: (cb, delay) => scheduler.schedule(cb, delay),
      cancel: (timer) => scheduler.cancel(timer),
    })
    const sent: AgentStreamEvent[] = []

    forwarder.forward(partialEvent('s11', 'a'), (event) => sent.push(event), false, false)
    expect(scheduler.activeTimers()).toHaveLength(0)

    // 变为嵌入可见：立即释放合并快照。
    forwarder.release('s11')
    expect(sent).toHaveLength(1)

    // 后续 delta 以 4fps（250ms 窗口）节流。
    now = 11_010
    forwarder.forward(partialEvent('s11', 'b'), (event) => sent.push(event), false, true)
    expect(scheduler.takeActive().delayMs).toBe(240)
  })

  test('Given partial 快照为 _partial sdk_message When 不可见 Then 只保留最新快照不发送', () => {
    const scheduler = createFakeScheduler()
    const forwarder = new AgentStreamForwarder({
      now: () => 12_000,
      schedule: (cb, delay) => scheduler.schedule(cb, delay),
      cancel: (timer) => scheduler.cancel(timer),
    })
    const sent: AgentStreamEvent[] = []

    forwarder.forward(partialMessageEvent('s12', 'one'), (event) => sent.push(event), false, false)
    forwarder.forward(partialMessageEvent('s12', 'two'), (event) => sent.push(event), false, false)
    expect(sent).toHaveLength(0)
    expect(scheduler.activeTimers()).toHaveLength(0)

    forwarder.release('s12')
    expect(sent).toHaveLength(1)
    expect((sent[0]!.payload as unknown as { message: { content: Array<{ text: string }> } }).message.content[0]!.text).toBe('two')
  })

  test('Given 挂起中的会话被 clear When 之后 release 或新 partial 到达 Then 不发送过期快照', () => {
    const scheduler = createFakeScheduler()
    const forwarder = new AgentStreamForwarder({
      now: () => 13_000,
      schedule: (cb, delay) => scheduler.schedule(cb, delay),
      cancel: (timer) => scheduler.cancel(timer),
    })
    const sent: AgentStreamEvent[] = []

    forwarder.forward(partialEvent('s13', 'stale'), (event) => sent.push(event), false, false)
    forwarder.clear('s13')
    forwarder.release('s13')
    expect(sent).toHaveLength(0)

    forwarder.forward(partialEvent('s13', 'fresh'), (event) => sent.push(event), false, true)
    scheduler.fire(scheduler.takeActive())
    expect(sent).toHaveLength(1)
    expect((sent[0]!.payload as unknown as { delta: { deltas: string[] } }).delta.deltas).toEqual(['fresh'])
  })
})

describe('normalizeVisibleEmbeddedSessionIds 参数校验', () => {
  test('Given 重复与分散的会话 ID When 归一化 Then 去重并保持顺序', () => {
    expect(normalizeVisibleEmbeddedSessionIds(['s1', 's2', 's1'])).toEqual(['s1', 's2'])
    expect(normalizeVisibleEmbeddedSessionIds([])).toEqual([])
  })

  test('Given 非法入参 When 归一化 Then 抛错拒绝', () => {
    expect(() => normalizeVisibleEmbeddedSessionIds('s1')).toThrow()
    expect(() => normalizeVisibleEmbeddedSessionIds([1])).toThrow()
    expect(() => normalizeVisibleEmbeddedSessionIds([''])).toThrow()
  })

  test('Given 超过数量上限 When 归一化 Then 抛错拒绝', () => {
    const tooMany = Array.from({ length: 65 }, (_, index) => `session-${index}`)
    expect(() => normalizeVisibleEmbeddedSessionIds(tooMany)).toThrow()
  })
})
