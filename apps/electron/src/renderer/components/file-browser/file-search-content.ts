/**
 * 文件搜索栏的纯逻辑辅助（无 React 依赖，便于单测）
 *
 * - parseQuery：解析 `grep:` 前缀并决定有效模式；
 * - formatContentHitLabel：生成 file:line 标签；
 * - buildHighlightSegments：把命中下标转换为高亮文本片段。
 */

import type { FileContentSearchHit } from '@proma/shared'

/** 搜索模式：文件名 / 文件内容 */
export type FileSearchMode = 'filename' | 'content'

/** 内容搜索前缀：输入 grep: 自动切换到内容模式 */
export const CONTENT_QUERY_PREFIX = 'grep:'

/** 解析输入：`grep:` 前缀自动进入内容模式，其余去掉前缀后作为真实查询 */
export function parseQuery(rawQuery: string, mode: FileSearchMode): { effectiveMode: FileSearchMode; effectiveQuery: string } {
  const trimmed = rawQuery.trim()
  if (trimmed.toLowerCase().startsWith(CONTENT_QUERY_PREFIX)) {
    return { effectiveMode: 'content', effectiveQuery: trimmed.slice(CONTENT_QUERY_PREFIX.length).trim() }
  }
  return { effectiveMode: mode, effectiveQuery: trimmed }
}

/** 生成内容命中的 file:line 展示标签 */
export function formatContentHitLabel(hit: Pick<FileContentSearchHit, 'name' | 'line'>): string {
  return `${hit.name}:${hit.line}`
}

/** 高亮文本片段 */
export interface HighlightSegment {
  text: string
  highlighted: boolean
}

/** 将命中字符下标转换为连续片段，供渲染层逐段高亮 */
export function buildHighlightSegments(text: string, indices?: number[]): HighlightSegment[] {
  if (text.length === 0) return []
  if (!indices || indices.length === 0) return [{ text, highlighted: false }]
  const highlightSet = new Set(indices.filter((index) => index >= 0 && index < text.length))
  if (highlightSet.size === 0) return [{ text, highlighted: false }]
  const segments: HighlightSegment[] = []
  let segmentStart = 0
  let segmentHit = highlightSet.has(0)
  for (let i = 1; i <= text.length; i++) {
    const hit = i < text.length && highlightSet.has(i)
    if (i === text.length || hit !== segmentHit) {
      segments.push({ text: text.slice(segmentStart, i), highlighted: segmentHit })
      segmentStart = i
      segmentHit = hit
    }
  }
  return segments
}
