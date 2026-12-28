import { afterEach, describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { TooltipProvider } from '@/components/ui/tooltip'
import { observeIntersectionOnce } from './file-path-chip-utils'
import {
  ResolvableFilePathChip,
  resetFilePathResolutionCacheForTest,
  seedFilePathResolutionCacheForTest,
} from './file-path-chip'

interface FakeObserverRecord {
  callback: IntersectionObserverCallback
  observed: Element[]
  disconnected: boolean
}

/** 可控的 IntersectionObserver 假实现，用于验证首次可见才触发回调 */
function installFakeIntersectionObserver(): {
  records: FakeObserverRecord[]
  emit: (record: FakeObserverRecord, isIntersecting: boolean) => void
  restore: () => void
} {
  const host = globalThis as typeof globalThis & { IntersectionObserver?: typeof IntersectionObserver }
  const original = host.IntersectionObserver
  const records: FakeObserverRecord[] = []

  class FakeIntersectionObserver {
    private record: FakeObserverRecord
    constructor(callback: IntersectionObserverCallback) {
      this.record = { callback, observed: [], disconnected: false }
      records.push(this.record)
    }
    observe(element: Element): void {
      this.record.observed.push(element)
    }
    unobserve(): void {}
    disconnect(): void {
      this.record.disconnected = true
    }
    takeRecords(): IntersectionObserverEntry[] {
      return []
    }
  }

  host.IntersectionObserver = FakeIntersectionObserver as unknown as typeof IntersectionObserver

  return {
    records,
    emit(record, isIntersecting) {
      record.callback(
        [{ isIntersecting } as IntersectionObserverEntry],
        {} as unknown as IntersectionObserver,
      )
    },
    restore() {
      if (original === undefined) Reflect.deleteProperty(host, 'IntersectionObserver')
      else host.IntersectionObserver = original
    },
  }
}

const originalWindow = globalThis.window

afterEach(() => {
  if (originalWindow === undefined) {
    Reflect.deleteProperty(globalThis, 'window')
  } else {
    globalThis.window = originalWindow
  }
})

describe('observeIntersectionOnce：首次进入视口才触发解析', () => {
  test('Given 元素未进入视口 When 观察生效 Then 不触发回调，进入后只触发一次并断开', () => {
    const fake = installFakeIntersectionObserver()
    try {
      const element = {} as Element
      let calls = 0
      const stop = observeIntersectionOnce(element, () => { calls += 1 })

      expect(fake.records).toHaveLength(1)
      const record = fake.records[0]!
      expect(record.observed).toEqual([element])

      fake.emit(record, false)
      expect(calls).toBe(0)
      expect(record.disconnected).toBe(false)

      fake.emit(record, true)
      expect(calls).toBe(1)
      expect(record.disconnected).toBe(true)

      fake.emit(record, true)
      expect(calls).toBe(1)
      stop()
    } finally {
      fake.restore()
    }
  })

  test('Given 观察期间卸载 When 调用清理函数 Then 断开 observer 且后续可见不触发', () => {
    const fake = installFakeIntersectionObserver()
    try {
      const element = {} as Element
      let calls = 0
      const stop = observeIntersectionOnce(element, () => { calls += 1 })
      stop()
      const record = fake.records[0]!
      expect(record.disconnected).toBe(true)
      fake.emit(record, true)
      expect(calls).toBe(0)
    } finally {
      fake.restore()
    }
  })

  test('Given IntersectionObserver 不可用 When 观察 Then 回退立即触发', () => {
    const host = globalThis as typeof globalThis & { IntersectionObserver?: typeof IntersectionObserver }
    const original = host.IntersectionObserver
    Reflect.deleteProperty(host, 'IntersectionObserver')
    try {
      let calls = 0
      const stop = observeIntersectionOnce({} as Element, () => { calls += 1 })
      expect(calls).toBe(1)
      stop()
    } finally {
      if (original !== undefined) host.IntersectionObserver = original
    }
  })

  test('Given 观察目标缺失 When 观察 Then 立即触发', () => {
    let calls = 0
    observeIntersectionOnce(null, () => { calls += 1 })
    expect(calls).toBe(1)
  })
})

describe('ResolvableFilePathChip 缓存命中与 fallback', () => {
  test('Given 缓存已记录文件存在 When 挂载渲染 Then 立即升级为 Chip', () => {
    resetFilePathResolutionCacheForTest()
    seedFilePathResolutionCacheForTest('src/a.ts', ['/repo'], 'session-1', { exists: true, resolvedPath: '/repo/src/a.ts' })

    const html = renderToStaticMarkup(
      <TooltipProvider>
        <ResolvableFilePathChip
          filePath="src/a.ts"
          basePaths={['/repo']}
          sessionId="session-1"
          fallback={<code>src/a.ts</code>}
        />
      </TooltipProvider>,
    )

    expect(html).toContain('<button')
    expect(html).not.toContain('<code>src/a.ts</code>')
    resetFilePathResolutionCacheForTest()
  })

  test('Given 缓存未命中 When 首次渲染 Then 保持 fallback 外观且不立即渲染 Chip', () => {
    resetFilePathResolutionCacheForTest()

    const html = renderToStaticMarkup(
      <TooltipProvider>
        <ResolvableFilePathChip
          filePath="src/missing.ts"
          basePaths={['/repo']}
          sessionId="session-1"
          fallback={<code>src/missing.ts</code>}
        />
      </TooltipProvider>,
    )

    expect(html).toContain('<code>src/missing.ts</code>')
    expect(html).not.toContain('<button')
  })
})
