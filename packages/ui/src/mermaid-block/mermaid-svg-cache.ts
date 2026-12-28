/**
 * Mermaid SVG 模块级 LRU 缓存
 *
 * 同一段源码在消息列表重复挂载或明暗主题切换回来时直接复用已生成 SVG，
 * 避免重复触发 beautiful-mermaid / mermaid 解析与渲染。
 * 只由调用方在确认 SVG 可用后写入；容量按条数上限约束。
 */

/** 缓存条数上限（每项是完整 SVG 文本，不宜过多） */
export const MERMAID_SVG_CACHE_MAX_ENTRIES = 32

const svgCache = new Map<string, string>()

/** 缓存 key：同时区分源码与明暗主题 */
export function mermaidSvgCacheKey(code: string, dark: boolean): string {
  return `${dark ? 'dark' : 'light'}\u0000${code}`
}

/** 读取缓存并刷新 LRU 顺序；未命中返回 null */
export function getCachedMermaidSvg(code: string, dark: boolean): string | null {
  const key = mermaidSvgCacheKey(code, dark)
  const cached = svgCache.get(key)
  if (cached === undefined) return null
  svgCache.delete(key)
  svgCache.set(key, cached)
  return cached
}

/** 写入缓存并淘汰最久未使用项 */
export function setCachedMermaidSvg(code: string, dark: boolean, svg: string): void {
  const key = mermaidSvgCacheKey(code, dark)
  if (svgCache.has(key)) svgCache.delete(key)
  svgCache.set(key, svg)
  while (svgCache.size > MERMAID_SVG_CACHE_MAX_ENTRIES) {
    const oldest = svgCache.keys().next()
    if (oldest.done) break
    svgCache.delete(oldest.value)
  }
}

/** 清空缓存（测试辅助） */
export function resetMermaidSvgCache(): void {
  svgCache.clear()
}

/** 读取当前缓存条数（测试辅助） */
export function getMermaidSvgCacheSize(): number {
  return svgCache.size
}
