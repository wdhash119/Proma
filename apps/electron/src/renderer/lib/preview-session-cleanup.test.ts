import { describe, expect, test } from 'bun:test'
import {
  clearPreviewCacheForSession,
  scrollCacheKey,
  scrollPositionCache,
} from './preview-session-cleanup'
import { getPreviewContentCache, setPreviewContentCache } from './preview-content-cache'

describe('preview-session-cleanup', () => {
  test('Given 两个会话的滚动与内容缓存 When 清理其中一个 Then 只清目标会话', () => {
    const keyA = scrollCacheKey('session-a', '/a.md', 'preview')
    const keyB = scrollCacheKey('session-b', '/b.md', 'preview')
    expect(keyA).toBe('session-a:/a.md:preview')
    scrollPositionCache.set(keyA, { top: 120, left: 0 })
    scrollPositionCache.set(keyB, { top: 40, left: 0 })
    setPreviewContentCache('session-a:preview:/a.md@v1:', { oldContent: '', newContent: 'a' })

    clearPreviewCacheForSession('session-a')

    expect(scrollPositionCache.has(keyA)).toBe(false)
    expect(scrollPositionCache.get(keyB)?.top).toBe(40)
    expect(getPreviewContentCache('session-a:preview:/a.md@v1:')).toBeUndefined()
    scrollPositionCache.delete(keyB)
  })
})
