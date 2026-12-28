/**
 * 轻量 HTML 提取器（零依赖，用于 DuckDuckGo / Bing 结果页解析）。
 *
 * 相比直接写正则匹配整页，这里先按标签栈扫描出元素边界，再按 class 令牌筛选：
 * - 正确处理 `<div>` 嵌套：内层 `</div>` 不会提前截断外层结果块；
 * - 属性解析兼容单引号、双引号与无引号值；
 * - 注释与脚本内容不参与匹配（先剥离注释，脚本里的 `<` 不影响标签扫描）。
 *
 * 仅覆盖搜索结果页这类结构规整的静态 HTML，不追求完整浏览器级容忍度。
 */

import { decodeHtmlEntities } from '../html-entities'

export interface HtmlElement {
  /** 小写标签名 */
  tag: string
  /** 小写属性名 → 原始属性值（未解码实体） */
  attributes: Record<string, string>
  /** 元素内部 HTML（不含起止标签） */
  innerHtml: string
}

export interface ExtractHtmlElementsOptions {
  /** 只提取这些标签名（小写） */
  tags: readonly string[]
  /** 额外按 class 属性筛选；正则直接对 class 字符串整体匹配 */
  classPattern?: RegExp
}

const VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
])

const TAG_PATTERN = /<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g
const ATTRIBUTE_PATTERN = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g

/** 解析标签内的属性串（不含标签名本身）。 */
export function parseHtmlAttributes(raw: string): Record<string, string> {
  const attributes: Record<string, string> = {}
  const trimmed = raw.trim().replace(/\/$/, '')
  if (!trimmed) return attributes

  ATTRIBUTE_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null = ATTRIBUTE_PATTERN.exec(trimmed)
  while (match) {
    const name = (match[1] ?? '').toLowerCase()
    if (name && !(name in attributes)) {
      attributes[name] = match[2] ?? match[3] ?? match[4] ?? ''
    }
    match = ATTRIBUTE_PATTERN.exec(trimmed)
  }
  return attributes
}

function matchesClass(attributes: Record<string, string>, pattern: RegExp | undefined): boolean {
  if (!pattern) return true
  const value = attributes.class ?? attributes.classname ?? ''
  return pattern.test(value)
}

/**
 * 按标签名与 class 提取元素。
 *
 * @param html 原始 HTML
 * @param options 目标标签与可选 class 过滤
 */
export function extractHtmlElements(html: string, options: ExtractHtmlElementsOptions): HtmlElement[] {
  // 注释会包裹被注释掉的结果块，先剥离避免误提取；索引都基于剥离后的字符串。
  const source = html.replace(/<!--[\s\S]*?-->/g, '')
  const targetTags = new Set(options.tags.map((tag) => tag.toLowerCase()))
  const elements: HtmlElement[] = []

  interface Frame {
    tag: string
    attributes: Record<string, string>
    innerStart: number
    candidate: boolean
  }
  const stack: Frame[] = []

  TAG_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null = TAG_PATTERN.exec(source)
  while (match) {
    const tagIndex = match.index
    const isClosing = match[1] === '/'
    const tagName = (match[2] ?? '').toLowerCase()
    const rawAttributes = match[3] ?? ''

    if (isClosing) {
      for (let index = stack.length - 1; index >= 0; index -= 1) {
        const frame = stack[index]
        if (frame?.tag !== tagName) continue
        // 丢弃未闭合的内层帧（结构残缺时不丢外层结果块）。
        stack.length = index + 1
        const closed = stack.pop()
        if (closed?.candidate) {
          elements.push({
            tag: closed.tag,
            attributes: closed.attributes,
            innerHtml: source.slice(closed.innerStart, tagIndex),
          })
        }
        break
      }
      match = TAG_PATTERN.exec(source)
      continue
    }

    // 非目标标签不入栈：它们的闭合标签也无需配对，不影响目标标签的嵌套判断。
    if (!targetTags.has(tagName)) {
      match = TAG_PATTERN.exec(source)
      continue
    }

    const attributes = parseHtmlAttributes(rawAttributes)
    const selfClosing = /\/\s*$/.test(rawAttributes) || VOID_ELEMENTS.has(tagName)
    const candidate = targetTags.has(tagName) && matchesClass(attributes, options.classPattern)

    if (selfClosing) {
      if (candidate) elements.push({ tag: tagName, attributes, innerHtml: '' })
      match = TAG_PATTERN.exec(source)
      continue
    }

    stack.push({ tag: tagName, attributes, innerStart: tagIndex + match[0].length, candidate })
    match = TAG_PATTERN.exec(source)
  }

  return elements
}

/** 取第一个匹配元素；没有时返回 undefined。 */
export function findFirstHtmlElement(
  html: string,
  options: ExtractHtmlElementsOptions,
): HtmlElement | undefined {
  return extractHtmlElements(html, options)[0]
}

/** HTML → 纯文本：去标签、解实体、折叠空白。 */
export function htmlToPlainText(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim()
}

/** 元素内文纯文本。 */
export function elementText(element: HtmlElement): string {
  return htmlToPlainText(element.innerHtml)
}
