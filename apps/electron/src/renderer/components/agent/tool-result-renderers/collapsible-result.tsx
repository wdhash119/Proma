/**
 * 可折叠长内容包装器
 *
 * 替代硬截断 2000 字符的方案：
 * - 短内容直接展示
 * - 长内容默认折叠，显示前 N 行 + 长度指示器
 * - 点击展开/收起全部内容
 */

import * as React from 'react'
import { ChevronDown, ChevronUp } from 'lucide-react'
import { cn } from '@/lib/utils'

const DEFAULT_COLLAPSIBLE_THRESHOLD = 3_000
const DEFAULT_COLLAPSIBLE_PREVIEW_LINES = 15

/** 与默认折叠视图一致的实际可见文本，供结果提示去重，避免引用折叠区外的正文。 */
export function getCollapsiblePreviewContent(
  content: string,
  threshold = DEFAULT_COLLAPSIBLE_THRESHOLD,
  previewLines = DEFAULT_COLLAPSIBLE_PREVIEW_LINES,
): string {
  if (content.length <= threshold) return content
  const lines = content.split('\n')
  if (lines.length <= previewLines) return content
  return lines.slice(0, previewLines).join('\n')
}

interface CollapsibleResultProps {
  /** 内容文本 */
  content: string
  /** 折叠阈值（字符数），超过此值时启用折叠，默认 3000 */
  threshold?: number
  /** 折叠时显示的行数，默认 15 */
  previewLines?: number
  /** 自定义渲染函数，接收内容文本返回 JSX */
  renderContent: (text: string) => React.ReactNode
  /** 外层 className */
  className?: string
  /** 可选：向工具行同步内层展开状态，供结果外警示去重。 */
  onExpandedChange?: (expanded: boolean) => void
}

export function CollapsibleResult({
  content,
  threshold = DEFAULT_COLLAPSIBLE_THRESHOLD,
  previewLines = DEFAULT_COLLAPSIBLE_PREVIEW_LINES,
  renderContent,
  className,
  onExpandedChange,
}: CollapsibleResultProps): React.ReactElement {
  const safeContent = content ?? ''
  const [expanded, setExpanded] = React.useState(false)
  // 只有预览确实会截断内容时才需要折叠：长单行/少行结果（如压缩 JSON）不足 previewLines，
  // 折叠后与完整内容完全相同，不应出现点击无效的「展开全部」。
  const needsCollapse = React.useMemo(() => {
    if (safeContent.length <= threshold) return false
    return safeContent.split('\n').length > previewLines
  }, [safeContent, threshold, previewLines])

  const displayContent = React.useMemo(() => {
    if (expanded) return safeContent
    return getCollapsiblePreviewContent(safeContent, threshold, previewLines)
  }, [safeContent, expanded, threshold, previewLines])

  return (
    <div className={cn('relative', className)}>
      {renderContent(displayContent)}

      {needsCollapse && (
        <button
          type="button"
          onClick={() => {
            const next = !expanded
            setExpanded(next)
            onExpandedChange?.(next)
          }}
          className="mt-2 flex items-center gap-1 text-[11px] text-foreground/35 transition-colors hover:text-foreground/55"
        >
          {expanded ? (
            <>
              <ChevronUp className="size-3" />
              收起
            </>
          ) : (
            <>
              <ChevronDown className="size-3" />
              展开全部
            </>
          )}
        </button>
      )}
    </div>
  )
}
