import { describe, expect, test } from 'bun:test'
import {
  createEmbeddedAgentStreamVisibilityTracker,
  embeddedAgentStreamVisibility,
  registerEmbeddedAgentStreamVisibility,
  reportEmbeddedAgentSessionsToMain,
} from './embedded-agent-stream-visibility'

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

describe('嵌入 AgentView 可见性上报追踪器', () => {
  test('Given 同一会话登记两次 When microtask 合并 Then 只上报一次去重 id', async () => {
    const reports: string[][] = []
    const tracker = createEmbeddedAgentStreamVisibilityTracker((ids) => { reports.push(ids) })

    const releaseFirst = tracker.register('session-a')
    const releaseSecond = tracker.register('session-a')
    await flushMicrotasks()

    expect(reports).toEqual([['session-a']])
    expect(tracker.getVisibleSessionIds()).toEqual(['session-a'])

    // 引用计数 2 → 1 时仍可见，不产生多余 IPC。
    releaseFirst()
    await flushMicrotasks()
    expect(reports).toEqual([['session-a']])

    // 最后一个引用释放后上报空列表。
    releaseSecond()
    await flushMicrotasks()
    expect(reports).toEqual([['session-a'], []])
  })

  test('Given 同一轮登记多个会话 When microtask 合并 Then 只发送一次且 id 已排序', async () => {
    const reports: string[][] = []
    const tracker = createEmbeddedAgentStreamVisibilityTracker((ids) => { reports.push(ids) })

    const releaseB = tracker.register('session-b')
    const releaseA = tracker.register('session-a')
    await flushMicrotasks()

    expect(reports).toEqual([['session-a', 'session-b']])

    releaseA()
    releaseB()
    await flushMicrotasks()
    expect(reports).toEqual([['session-a', 'session-b'], []])
  })

  test('Given 释放函数被重复调用 When 再次执行释放 Then 不会把其他引用减到负数', async () => {
    const reports: string[][] = []
    const tracker = createEmbeddedAgentStreamVisibilityTracker((ids) => { reports.push(ids) })

    const releaseFirst = tracker.register('session-a')
    const releaseSecond = tracker.register('session-a')
    await flushMicrotasks()
    releaseFirst()
    releaseFirst()
    releaseFirst()

    expect(tracker.getVisibleSessionIds()).toEqual(['session-a'])
    releaseSecond()
    await flushMicrotasks()
    expect(tracker.getVisibleSessionIds()).toEqual([])
    expect(reports).toEqual([['session-a'], []])
  })

  test('Given 卸载后同一 microtask 内重新登记同一会话 When 合并上报 Then 集合未变化不发送 IPC', async () => {
    const reports: string[][] = []
    const tracker = createEmbeddedAgentStreamVisibilityTracker((ids) => { reports.push(ids) })

    const release = tracker.register('session-a')
    await flushMicrotasks()
    expect(reports).toEqual([['session-a']])

    release()
    // 模拟切换时旧视图卸载、新视图挂载发生在同一轮同步中。
    const releaseAgain = tracker.register('session-a')
    await flushMicrotasks()

    expect(reports).toEqual([['session-a']])
    expect(tracker.getVisibleSessionIds()).toEqual(['session-a'])
    releaseAgain()
    await flushMicrotasks()
    expect(reports).toEqual([['session-a'], []])
  })

  test('Given 空 sessionId When 登记 Then 被忽略且不触发上报', async () => {
    const reports: string[][] = []
    const tracker = createEmbeddedAgentStreamVisibilityTracker((ids) => { reports.push(ids) })

    const release = tracker.register('')
    await flushMicrotasks()

    expect(tracker.getVisibleSessionIds()).toEqual([])
    expect(reports).toEqual([])
    release()
    await flushMicrotasks()
    expect(reports).toEqual([])
  })

  test('Given reporter 抛错 When 上报失败 Then 不抛出且下一个变化可重试同一集合', async () => {
    const originalConsoleError = console.error
    const errors: unknown[][] = []
    console.error = (...args: unknown[]) => { errors.push(args) }
    const reports: string[][] = []
    let shouldFail = true
    const tracker = createEmbeddedAgentStreamVisibilityTracker((ids) => {
      if (shouldFail) throw new Error('mock report failure')
      reports.push(ids)
    })

    try {
      const release = tracker.register('session-a')
      await flushMicrotasks()
      expect(errors).toHaveLength(1)

      shouldFail = false
      release()
      await flushMicrotasks()
      expect(reports).toEqual([[]])
    } finally {
      console.error = originalConsoleError
    }
  })
})

describe('默认上报器安全跳过', () => {
  test('Given window 不存在 When 调用默认上报器 Then 不抛出异常', () => {
    const globalScope = globalThis as unknown as { window?: unknown }
    const previousWindow = globalScope.window
    delete globalScope.window
    try {
      expect(() => reportEmbeddedAgentSessionsToMain(['session-a'])).not.toThrow()
    } finally {
      if (previousWindow !== undefined) globalScope.window = previousWindow
    }
  })

  test('Given preload 缺少嵌入可见性 IPC When 调用默认上报器 Then 安全跳过', async () => {
    const globalScope = globalThis as unknown as { window?: unknown }
    const previousWindow = globalScope.window
    globalScope.window = { electronAPI: {} }
    try {
      const tracker = createEmbeddedAgentStreamVisibilityTracker()
      const release = tracker.register('session-a')
      await flushMicrotasks()
      expect(tracker.getVisibleSessionIds()).toEqual(['session-a'])
      release()
      await flushMicrotasks()
      expect(tracker.getVisibleSessionIds()).toEqual([])
    } finally {
      if (previousWindow === undefined) delete globalScope.window
      else globalScope.window = previousWindow
    }
  })

  test('Given 共享追踪器 When 嵌入视图登记/卸载 Then 通过 window.electronAPI 上报并清理', async () => {
    const globalScope = globalThis as unknown as { window?: unknown }
    const previousWindow = globalScope.window
    const calls: string[][] = []
    globalScope.window = {
      electronAPI: {
        setVisibleAgentStreamEmbeddedSessions: (ids: string[]) => {
          calls.push(ids)
          return Promise.resolve()
        },
      },
    }
    embeddedAgentStreamVisibility.reset()
    try {
      const releaseA = registerEmbeddedAgentStreamVisibility('embed-a')
      const releaseB = registerEmbeddedAgentStreamVisibility('embed-b')
      await flushMicrotasks()
      expect(calls).toEqual([['embed-a', 'embed-b']])

      releaseA()
      await flushMicrotasks()
      expect(calls).toEqual([['embed-a', 'embed-b'], ['embed-b']])

      releaseB()
      await flushMicrotasks()
      expect(calls).toEqual([['embed-a', 'embed-b'], ['embed-b'], []])
    } finally {
      embeddedAgentStreamVisibility.reset()
      if (previousWindow === undefined) delete globalScope.window
      else globalScope.window = previousWindow
    }
  })
})
