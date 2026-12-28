/**
 * 预览行定位辅助
 *
 * 在预览容器（含 PierreFile 的 shadow DOM）内查找指定行元素并滚动到视口中央，
 * 同时短暂高亮命中行，供文件内容搜索结果跳转使用。
 */

/** 收集容器与其所有 shadow root（与 PreviewFindBar 的发现策略保持一致） */
function collectSearchRoots(container: HTMLElement): Array<HTMLElement | ShadowRoot> {
  const roots: Array<HTMLElement | ShadowRoot> = [container]
  const visit = (root: HTMLElement | ShadowRoot, depth: number): void => {
    if (depth > 8) return
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT)
    let node = walker.nextNode()
    while (node) {
      const element = node as HTMLElement
      if (element.shadowRoot) {
        roots.push(element.shadowRoot)
        visit(element.shadowRoot, depth + 1)
      }
      node = walker.nextNode()
    }
  }
  visit(container, 0)
  return roots
}

/**
 * 滚动到指定行并短暂高亮。
 * @returns 找到对应行元素并完成滚动时返回 true
 */
export function scrollPreviewToLine(container: HTMLElement, line: number): boolean {
  if (!Number.isFinite(line) || line <= 0) return false
  const targetLine = Math.floor(line)
  for (const root of collectSearchRoots(container)) {
    const element = root.querySelector(`[data-line="${targetLine}"]`)
    if (!element || !(element instanceof HTMLElement)) continue
    element.scrollIntoView({ block: 'center', inline: 'nearest' })
    const previousOutline = element.style.outline
    const previousOffset = element.style.outlineOffset
    element.style.outline = '2px solid var(--primary, rgba(249, 115, 22, 0.65))'
    element.style.outlineOffset = '-2px'
    window.setTimeout(() => {
      element.style.outline = previousOutline
      element.style.outlineOffset = previousOffset
    }, 1400)
    return true
  }
  return false
}
