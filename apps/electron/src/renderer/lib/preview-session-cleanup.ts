/**
 * preview-session-cleanup — 会话级预览缓存清理
 *
 * 从 DiffTabContent 抽出的纯函数与滚动位置缓存。左侧栏关闭标签页时只需要清理缓存，
 * 不应为此静态引入整条预览渲染链（CodeMirror/ink-mde/katex/@pierre/diffs 等）。
 */

import { clearPreviewContentCacheForSession } from '@/lib/preview-content-cache'
import { clearMarkdownEditorStateForSession } from '@/lib/markdown-editor-state'

/** 滚动位置持久化，按会话、路径与预览解析范围隔离。 */
export const scrollPositionCache = new Map<string, { top: number; left: number }>()

export function scrollCacheKey(sessionId: string, filePath: string, scope = ''): string {
  return `${sessionId}:${filePath}:${scope}`
}

/**
 * 清除指定 session 的预览缓存，供 useCloseTab 调用。
 */
export function clearPreviewCacheForSession(sessionId: string): void {
  const prefix = `${sessionId}:`
  for (const key of scrollPositionCache.keys()) {
    if (key.startsWith(prefix)) scrollPositionCache.delete(key)
  }
  clearPreviewContentCacheForSession(sessionId)
  clearMarkdownEditorStateForSession(sessionId)
}
