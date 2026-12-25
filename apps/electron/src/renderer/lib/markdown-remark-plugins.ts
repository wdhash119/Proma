/**
 * 会话 Markdown 渲染使用的轻量 remark 插件。
 *
 * 1. remarkGuardInlineMath：把明显是货币金额、环境变量、专业术语片段的
 *    inlineMath（`remark-math` 默认启用单美元行内公式）降级回普通文本，
 *    避免 `价格 $5 到 $10`、`export $PATH 和 $HOME` 被 KaTeX 当成公式渲染。
 * 2. remarkHeadingIds：为标题生成稳定的 GitHub 风格 slug id，让正文里的
 *    `[跳到结论](#结论)` 锚点链接可以定位。
 * 3. remarkHtmlBreaks：把模型常输出的 `<br>` / `<br/>` 转成 CommonMark break
 *    节点，避免在没有 rehype-raw 时原样显示成标签文本。
 */

interface MdastNode {
  type: string
  value?: string
  depth?: number
  children?: MdastNode[]
  data?: {
    hProperties?: Record<string, unknown>
  }
}

/** LaTeX/数学表达式里几乎必然出现的字符（出现就不当作普通文本） */
const LATEX_SIGNAL_RE = /[\\^_{}=+*/<>|~]/

/** 中日韩文字与全角标点：没有 LaTeX 信号时基本可判定为自然语言 */
const CJK_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF\u3040-\u30FF]/

/** 金额区间片段，例如 `5-`（来自 `$5-$10`） */
const CURRENCY_RANGE_RE = /^\s*\d[\d.,]*\s*[-–—]\s*$/

/**
 * 判断一个 remark-math inlineMath 节点的内容是否其实是普通文本。
 *
 * 保守策略：只降级有明确文本信号的片段，纯公式（`x`、`a+b`、`\alpha`、
 * `f(x)`）全部保留，避免误伤正常数学表达。
 */
export function isLikelyProseInlineMath(value: string): boolean {
  if (!value) return false
  if (LATEX_SIGNAL_RE.test(value)) return false
  if (CJK_RE.test(value)) return true
  if (CURRENCY_RANGE_RE.test(value)) return true
  // 两个相邻金额（如 `$5 $10`）之间的片段是带尾随空格的纯数字
  if (/^\d[\d.,]*\s+$/.test(value)) return true

  const trimmed = value.trim()
  if (!trimmed) return false
  // shell 路径列表片段：$PATH:$HOME -> 公式内容为 `PATH:`
  if (/[:;]$/.test(trimmed)) return true
  if (!/\s/.test(trimmed)) return false

  // 含空白的片段：单字母变量并排（如 `x y`）仍按数学保留，其余多 token 视为自然语言，
  // 覆盖 `5 and `、`PATH and `、`100 USD` 这类货币/环境变量场景。
  const tokens = trimmed.split(/\s+/)
  return tokens.length >= 2 && !tokens.every((token) => token.length === 1)
}

function walkMdast(node: MdastNode, visitor: (node: MdastNode) => void): void {
  visitor(node)
  if (!node.children) return
  for (const child of node.children) walkMdast(child, visitor)
}

/** 将疑似普通文本的 inlineMath 节点还原为带美元符号的文本节点 */
export function remarkGuardInlineMath() {
  return (tree: MdastNode): void => {
    const visit = (node: MdastNode): void => {
      if (!node.children) return
      for (let index = 0; index < node.children.length; index += 1) {
        const child = node.children[index]!
        if (child.type === 'inlineMath' && typeof child.value === 'string' && isLikelyProseInlineMath(child.value)) {
          node.children[index] = { type: 'text', value: `$${child.value}$` }
        } else {
          visit(child)
        }
      }
    }
    visit(tree)
  }
}

/** GitHub 风格标题 slug：小写，去掉标点，空白转连字符 */
export function slugifyHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function extractMdastText(node: MdastNode): string {
  if (typeof node.value === 'string') return node.value
  if (!node.children) return ''
  return node.children.map(extractMdastText).join('')
}

/** 为标题节点写入可锚定的 id；同文档内重名标题按 GitHub 习惯追加 -1、-2 */
export function remarkHeadingIds() {
  return (tree: MdastNode): void => {
    const seen = new Map<string, number>()
    walkMdast(tree, (node) => {
      if (node.type !== 'heading') return
      const base = slugifyHeading(extractMdastText(node)) || 'section'
      const count = seen.get(base) ?? 0
      seen.set(base, count + 1)
      const id = count === 0 ? base : `${base}-${count}`
      const existing = node.data?.hProperties?.id
      if (typeof existing === 'string' && existing.length > 0) return
      node.data = {
        ...node.data,
        hProperties: {
          ...node.data?.hProperties,
          id,
        },
      }
    })
  }
}

const BR_HTML_RE = /^<br\s*\/?\s*>$/i

/** 将 `<br>`、`<br/>` 等内联 HTML 转成 markdown break 节点 */
export function remarkHtmlBreaks() {
  return (tree: MdastNode): void => {
    const visit = (node: MdastNode): void => {
      if (!node.children) return
      for (let index = 0; index < node.children.length; index += 1) {
        const child = node.children[index]!
        if (child.type === 'html' && typeof child.value === 'string' && BR_HTML_RE.test(child.value.trim())) {
          node.children[index] = { type: 'break' }
        } else {
          visit(child)
        }
      }
    }
    visit(tree)
  }
}

/**
 * 把普通 text 节点里的换行转成 break 节点（跳过代码子树），
 * 用于 AskUserQuestion 这类需要保留多行输入的轻量 Markdown 预览。
 */
export function remarkSoftLineBreaks() {
  return (tree: MdastNode): void => {
    const visit = (node: MdastNode): void => {
      if (!node.children) return
      for (let index = 0; index < node.children.length; index += 1) {
        const child = node.children[index]!
        if (child.type === 'text' && typeof child.value === 'string' && child.value.includes('\n')) {
          const lines = child.value.split('\n')
          const parts: MdastNode[] = []
          for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
            if (lineIndex > 0) parts.push({ type: 'break' })
            const line = lines[lineIndex]!
            if (line.length > 0) parts.push({ type: 'text', value: line })
          }
          node.children.splice(index, 1, ...parts)
          index += parts.length - 1
        } else if (child.type !== 'code' && child.type !== 'inlineCode') {
          visit(child)
        }
      }
    }
    visit(tree)
  }
}
