/**
 * 会话 Markdown 强调分隔符修复。
 *
 * 1. normalizeMalformedStrongDelimiters：修复模型常见的畸形粗体
 *    `**Label:**value` 与富文本编辑残留的 `\*\*Label: \*\*value`。
 * 2. normalizeInlineEmphasisDelimiters：转义会被误判为强调的代码式分隔符：
 *    - 两侧紧邻 ASCII 字母/数字的词内星号串（`h*hd`、`96*4`、`2**10`），
 *      避免算式被 CommonMark 当作强调起止符，把整段文字吞成斜体/粗体；
 *    - 单 token 的双下划线标识符（`__init__`、`__shared__`、`__syncthreads()`），
 *      避免它们被当成 strong 并吞掉下划线。
 *
 * 两者都跳过围栏代码、缩进代码、多行数学块、行内代码、HTML 标签、链接目标与单行公式。
 */

const DIRECT_STRONG_RE = /(?<!\\)\*\*([^*\r\n]*?[,:;!?\u3002\uFF01\uFF1F\uFF1A\uFF1B\u3001\uFF09\])}\u3011}])\s*\*\*(?=[\p{L}\p{N}])/gu
const ESCAPED_STRONG_RE = /\\\*\\\*([^*\r\n]*?[,:;!?\u3002\uFF01\uFF1F\uFF1A\uFF1B\u3001\uFF09\])}\u3011}])\s*\\\*\\\*(?=[\p{L}\p{N}])/gu

/** 词内星号的判定：只有两侧都是 ASCII 字母/数字才算算式（中文 `这是*重点*内容` 不受影响） */
const ASCII_ALNUM_RE = /[A-Za-z0-9]/

/** 剥掉行首的 blockquote 前缀（`> ` 可连续多层） */
function stripBlockquotePrefix(line: string): string {
  return line.replace(/^(?: {0,3}> ?)+/, '')
}

/**
 * 逐行判断哪些行属于「受保护区域」：围栏代码、缩进代码与多行数学块。
 *
 * 不能简单把所有 4 空格开头的行都当缩进代码：CommonMark 里缩进代码不能打断段落，
 * 列表项 / 引用块内紧跟正文的 4+ 空格续行仍是段落正文（模型常见的
 * `- item\n      **注意:**值` 或 7 空格缩进的思考段落就是这种情况）。
 */
export function classifyProtectedMarkdownLines(lines: readonly string[]): boolean[] {
  const protectedLines: boolean[] = []
  let fence: { marker: '`' | '~'; length: number } | null = null
  let paragraphOpen = false
  let mathBlockOpen = false

  for (const line of lines) {
    const unquoted = stripBlockquotePrefix(line)

    if (fence) {
      protectedLines.push(true)
      const closeMarker = unquoted.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/)?.[1]
      if (closeMarker && closeMarker[0] === fence.marker && closeMarker.length >= fence.length) {
        fence = null
        paragraphOpen = false
      }
      continue
    }

    if (mathBlockOpen) {
      protectedLines.push(true)
      if (unquoted.includes('$$')) {
        mathBlockOpen = false
        paragraphOpen = false
      }
      continue
    }

    const fenceMarker = unquoted.match(/^ {0,3}(`{3,}|~{3,})/)?.[1]
    if (fenceMarker) {
      fence = { marker: fenceMarker[0] as '`' | '~', length: fenceMarker.length }
      protectedLines.push(true)
      paragraphOpen = false
      continue
    }

    if (unquoted.trim().length === 0) {
      protectedLines.push(false)
      paragraphOpen = false
      continue
    }

    // 行首 `$$` 且本行没有闭合：多行数学块开始。单行 `$$...$$` / `$...$`
    // 由行内保护正则处理，这里只拦跨行块，避免转义破坏 LaTeX 源码。
    const trimmedUnquoted = unquoted.trimStart()
    if (trimmedUnquoted.startsWith('$$')) {
      const delimiterCount = unquoted.split('$$').length - 1
      protectedLines.push(true)
      if (delimiterCount % 2 === 1) {
        mathBlockOpen = true
      }
      paragraphOpen = false
      continue
    }

    if (/^(?: {4}|\t)/.test(unquoted)) {
      protectedLines.push(!paragraphOpen)
      continue
    }

    // 非缩进行：更新「段落是否仍开放」，供后续缩进行判断能否成为缩进代码。
    if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(unquoted)) {
      // ATX 标题闭合后，后续缩进行是缩进代码
      paragraphOpen = false
    } else if (/^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(unquoted)) {
      // 分隔线 / Setext 标题下划线
      paragraphOpen = false
    } else if (/^ {0,3}(?:=+|-+)[ \t]*$/.test(unquoted)) {
      paragraphOpen = false
    } else {
      // 列表项（含空 marker）、引用行与普通文本都开启了段落：
      // 其后的缩进续行是段落正文，不是缩进代码。
      paragraphOpen = true
    }
    protectedLines.push(false)
  }

  return protectedLines
}

function normalizeText(text: string): string {
  return text
    .replace(ESCAPED_STRONG_RE, (_match, content: string) => `**${content}** `)
    .replace(DIRECT_STRONG_RE, (_match, content: string) => `**${content}** `)
}

/**
 * 注意：链接目标分支的两个字符分支首字符互斥（`\\[^\r\n]` vs `[^)\r\n\\]`），
 * 末尾 `\\?` 只至多回退一个孤立反斜杠，保持与原语义等价且对未闭合链接线性，
 * 避免连续反斜杠或 `\a` 交替输入上的指数级回溯。改动时不得去掉 `\\?`。
 */
const protectedInline = /(`+)(.*?)\1|<\/?[A-Za-z][^>\r\n]*>|(!?\[[^\]\r\n]*\]\()((?:\\[^\r\n]|[^)\r\n\\])*\\?)(\))/g

/** 行内代码、HTML 标签、链接目标与单行数学公式的统一保护正则 */
const protectedEmphasisInline = /(`+)(.*?)\1|<\/?[A-Za-z][^>\r\n]*>|(!?\[[^\]\r\n]*\]\()((?:\\[^\r\n]|[^)\r\n\\])*\\?)(\))|\$\$[^$\r\n]*?\$\$|(?<!\\)\$(?![\s$])[^$\r\n]*?(?<!\s)(?<!\\)\$(?!\d)/g

function normalizeInlineText(line: string): string {
  let normalized = ''
  let cursor = 0
  // Protect code, raw HTML tags, and Markdown link/image destinations. The
  // visible link label remains eligible for correction; only its destination
  // must retain byte-for-byte semantics.
  for (const match of line.matchAll(protectedInline)) {
    const start = match.index ?? 0
    normalized += normalizeText(line.slice(cursor, start))

    if (match[3] !== undefined) {
      normalized += normalizeText(match[3]) + (match[4] ?? '') + (match[5] ?? '')
    } else {
      normalized += match[0]
    }

    cursor = start + match[0].length
  }

  return normalized + normalizeText(line.slice(cursor))
}

/** 把两侧紧邻 ASCII 字母数字的星号串转义成字面量（`h*hd` → `h\*hd`） */
function escapeIntrawordAsterisks(text: string): string {
  let output = ''
  let cursor = 0
  let index = 0
  while (index < text.length) {
    if (text[index] !== '*') {
      index += 1
      continue
    }
    let end = index + 1
    while (end < text.length && text[end] === '*') end += 1
    const before = index > 0 ? text[index - 1]! : ''
    const after = end < text.length ? text[end]! : ''
    if (ASCII_ALNUM_RE.test(before) && ASCII_ALNUM_RE.test(after)) {
      output += text.slice(cursor, index) + '\\*'.repeat(end - index)
      cursor = end
    }
    index = end
  }
  return output + text.slice(cursor)
}

/** 完整双下划线标识符：`__init__`、`__shared__`、`__shfl_down_sync__`（单 token、不含空白） */
const WRAPPED_DUNDER_RE = /(?<![A-Za-z0-9_\\])__([A-Za-z](?:[A-Za-z0-9_]*[A-Za-z0-9])?)__(?![A-Za-z0-9_])/g

/** 函数式前导双下划线标识符：`__syncthreads()`、`__half2float(x)` */
const CALL_DUNDER_RE = /(?<![A-Za-z0-9_\\])__([A-Za-z][A-Za-z0-9_]*)(?=\()/g

/**
 * 把代码标识符形态的双下划线转义为字面量，避免 `__shared__`、`__init__`
 * 被 CommonMark 当作 strong 分隔符并吞掉下划线。
 *
 * 只匹配不含空白的单 token（完整 `__name__` 或函数调用 `__func(`）：
 * 故意的多词 `__强调短语__` 与 `**粗体**` 不受影响。
 */
function escapeDunderIdentifiers(text: string): string {
  return text
    .replace(WRAPPED_DUNDER_RE, (_match, inner: string) => `\\_\\_${inner}\\_\\_`)
    .replace(CALL_DUNDER_RE, (_match, inner: string) => `\\_\\_${inner}`)
}

function escapeInlineEmphasisDelimiters(text: string): string {
  return escapeDunderIdentifiers(escapeIntrawordAsterisks(text))
}

function normalizeInlineEmphasis(line: string): string {
  let normalized = ''
  let cursor = 0
  for (const match of line.matchAll(protectedEmphasisInline)) {
    const start = match.index ?? 0
    normalized += escapeInlineEmphasisDelimiters(line.slice(cursor, start))
    if (match[3] !== undefined) {
      // 链接/图片：可见 label 仍可含算式或标识符，仅保护目标 URL
      normalized += escapeInlineEmphasisDelimiters(match[3]) + (match[4] ?? '') + (match[5] ?? '')
    } else {
      normalized += match[0]
    }
    cursor = start + match[0].length
  }
  return normalized + escapeInlineEmphasisDelimiters(line.slice(cursor))
}

function normalizeOutsideProtectedLines(
  markdown: string,
  normalizeLine: (line: string) => string,
): string {
  const lines = markdown.split('\n')
  const protectedLines = classifyProtectedMarkdownLines(lines)
  return lines
    .map((line, index) => (protectedLines[index] ? line : normalizeLine(line)))
    .join('\n')
}

/**
 * Normalizes high-confidence malformed `**...**` sequences outside fenced,
 * indented, and inline code. Markdown preview and chat messages use this
 * function before parsing.
 */
export function normalizeMalformedStrongDelimiters(markdown: string): string {
  if (!markdown.includes('**') && !markdown.includes('\\*')) return markdown

  return normalizeOutsideProtectedLines(markdown, normalizeInlineText)
}

/**
 * 转义会被 CommonMark 误判为强调的代码式分隔符（词内星号串 + 双下划线标识符）。
 *
 * 词内星号只处理两侧都是 ASCII 字母/数字的星号串（`h*hd`、`96*4`、`2**10`），
 * 保留正常的 `*斜体*`、`**粗体**` 以及中文无空格写法 `这是*重点*内容`；
 * 双下划线只处理单 token 标识符（`__init__`、`__shared__`、`__syncthreads()`）。
 * 围栏代码、缩进代码、多行数学块、行内代码、HTML 标签、链接目标与单行公式
 * 都会跳过，保证源码与公式语义不被改写。
 */
export function normalizeInlineEmphasisDelimiters(markdown: string): string {
  if (!markdown.includes('*') && !markdown.includes('__')) return markdown

  return normalizeOutsideProtectedLines(markdown, normalizeInlineEmphasis)
}
