/**
 * 会话消息 Markdown 源码规范化。
 *
 * 放在 MessageMarkdown 的节流解析之后执行：流式期间 useSmoothStream 每帧都会更新
 * 显示文本，若在这里之前规范化，长消息的 LaTeX/粗体修复会按帧全量重算。
 */

import { normalizeLatexDelimiters } from './normalize-latex'
import { normalizeInlineEmphasisDelimiters, normalizeMalformedStrongDelimiters } from './markdown-emphasis'

/**
 * 只裁剪首尾空行，保留首行缩进与尾行空格。
 *
 * 旧的 `.trim()` 会把以缩进代码块开头的消息首行四个空格吃掉，
 * 也会删掉行尾两个空格这种 Markdown 硬换行。
 */
export function trimOuterBlankLines(source: string): string {
  return source
    .replace(/^(?:[ \t]*\r?\n)+/, '')
    .replace(/(?:\r?\n[ \t]*)+$/, '')
}

/** 会话消息完整规范化：裁剪空行 + 修复畸形粗体 + 规范化 LaTeX 分隔符 + 转义代码式强调分隔符 */
export function normalizeChatMarkdownSource(source: string): string {
  return normalizeInlineEmphasisDelimiters(
    normalizeLatexDelimiters(normalizeMalformedStrongDelimiters(trimOuterBlankLines(source)))
  )
}
