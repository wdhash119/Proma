/**
 * 工作区路径模糊评分（fzf 风格，零依赖纯 TS）
 *
 * 评分分级（由高到低）：
 * 1. 文件名精确匹配
 * 2. 文件名前缀
 * 3. 文件名驼峰/分隔符首字母缩写（如 wss → web-search-service.ts）
 * 4. 文件名连续子串
 * 5. 相对路径分段匹配（如 lib/web → packages/daemon/src/lib/web-search-service.ts）
 * 6. 文件名子序列
 * 7. 路径子序列
 *
 * 同时返回命中字符下标，供渲染层高亮：名称命中时写入 matchIndices（相对 name），
 * 路径命中时写入 pathMatchIndices（相对 path，统一按 '/' 分隔的路径）。
 */

/** 模糊匹配结果 */
export interface PathFuzzyMatch {
  /** 综合得分，越高越靠前 */
  score: number
  /** 命中字符在 name 中的下标（名称未命中时为空数组） */
  matchIndices: number[]
  /** 命中字符在 path 中的下标（路径命中时给出，名称命中时为空数组） */
  pathMatchIndices: number[]
}

/** 生成一个与文本等长的匹配结果：命中全部字符 */
function contiguousIndices(start: number, length: number): number[] {
  const indices: number[] = []
  for (let i = 0; i < length; i++) indices.push(start + i)
  return indices
}

/**
 * 按分隔符与驼峰边界拆出首字母序列。
 * 例：web-search-service.ts → letters "wsst"，indices [0,4,11,19]
 */
export function buildSegmentInitials(name: string): { letters: string; indices: number[] } {
  let letters = ''
  const indices: number[] = []
  let atSegmentStart = true
  for (let i = 0; i < name.length; i++) {
    const ch = name[i] ?? ''
    if (!ch) continue
    const isSeparator = ch === '-' || ch === '_' || ch === '.' || ch === ' ' || ch === '/' || ch === '\\'
    if (isSeparator) {
      atSegmentStart = true
      continue
    }
    const prev = i > 0 ? (name[i - 1] ?? '') : ''
    const next = name[i + 1] ?? ''
    const prevUpperOrDigit = /[A-Z0-9]/.test(prev)
    const isUpperBoundary = /[A-Z]/.test(ch) && (/[a-z]/.test(prev) || (prevUpperOrDigit && /[a-z]/.test(next)))
    if (atSegmentStart || isUpperBoundary) {
      letters += ch.toLowerCase()
      indices.push(i)
    }
    atSegmentStart = false
  }
  return { letters, indices }
}

/** 子序列匹配：返回贪心匹配到的字符下标，匹配失败返回 null */
export function subsequenceIndices(query: string, text: string): number[] | null {
  if (query.length === 0) return []
  const indices: number[] = []
  let qi = 0
  for (let i = 0; i < text.length && qi < query.length; i++) {
    const target = query[qi] ?? ''
    if (text[i] === target) {
      indices.push(i)
      qi++
    }
  }
  return qi === query.length ? indices : null
}

/** 子序列断点惩罚：连续命中越多分数越高 */
function gapPenalty(indices: number[]): number {
  let gap = 0
  for (let i = 1; i < indices.length; i++) {
    const delta = (indices[i] ?? 0) - (indices[i - 1] ?? 0)
    if (delta > 1) gap += delta - 1
  }
  return gap
}

/** 将路径按 '/' 切成段，附带各段在原始路径中的起始下标 */
function splitPathSegments(path: string): Array<{ text: string; start: number }> {
  const segments: Array<{ text: string; start: number }> = []
  let start = 0
  for (let i = 0; i <= path.length; i++) {
    if (i === path.length || (path[i] ?? '') === '/') {
      if (i > start) segments.push({ text: path.slice(start, i), start })
      start = i + 1
    }
  }
  return segments
}

/** 将查询拆成路径段关键字（按 '/'、'\\'、空格分隔） */
function tokenizeQuery(query: string): string[] {
  return query
    .split(/[\s/\\]+/)
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token.length > 0)
}

/**
 * 路径分段匹配：所有关键字按顺序命中连续的路径段前缀（最后一段允许前缀匹配）。
 * 返回命中的路径字符下标；未命中返回 null。
 */
function matchPathSegments(tokens: string[], pathLower: string): number[] | null {
  if (tokens.length === 0) return null
  const segments = splitPathSegments(pathLower)
  const matched: number[] = []
  let segIndex = 0
  for (const token of tokens) {
    let found = false
    while (segIndex < segments.length) {
      const segment = segments[segIndex]
      segIndex++
      if (!segment) break
      const hit = segment.text.startsWith(token) || segment.text.includes(token)
      if (hit) {
        const offset = segment.text.startsWith(token) ? 0 : segment.text.indexOf(token)
        const start = segment.start + offset
        for (let i = 0; i < token.length; i++) matched.push(start + i)
        found = true
        break
      }
    }
    if (!found) return null
  }
  return matched
}

/**
 * 对单个候选条目打分。
 *
 * @param query 用户输入（原始大小写均可）
 * @param name 条目文件名（含扩展名、目录则为目录名）
 * @param path 条目相对路径或绝对路径（评分时统一按 '/' 处理）
 * @returns 命中返回评分结果，未命中返回 null
 */
export function scorePathMatch(query: string, name: string, path: string): PathFuzzyMatch | null {
  const q = query.trim().toLowerCase()
  if (!q) return null
  const normalizedPath = path.replace(/\\/g, '/')
  const qPath = q.replace(/\\/g, '/')
  const nameLower = name.toLowerCase()
  const pathLower = normalizedPath.toLowerCase()

  // 1. 文件名精确匹配
  if (nameLower === q) {
    return { score: 10_000, matchIndices: contiguousIndices(0, name.length), pathMatchIndices: [] }
  }

  // 2. 文件名前缀
  if (nameLower.startsWith(q)) {
    const boundaryBonus = q.length === nameLower.length || /[-_.\s]/.test(nameLower[q.length] ?? '') ? 120 : 0
    return {
      score: 8_500 + boundaryBonus - Math.min(400, name.length * 4),
      matchIndices: contiguousIndices(0, q.length),
      pathMatchIndices: [],
    }
  }

  // 3. 驼峰/分隔符首字母缩写
  const initials = buildSegmentInitials(name)
  if (q.length >= 2 && initials.letters.startsWith(q.replace(/[\s/\\]/g, ''))) {
    const acronym = q.replace(/[\s/\\]/g, '')
    const coverage = Math.round((acronym.length / Math.max(1, initials.letters.length)) * 100)
    return {
      score: 7_000 + coverage - Math.min(300, name.length * 3),
      matchIndices: initials.indices.slice(0, acronym.length),
      pathMatchIndices: [],
    }
  }

  // 4. 文件名连续子串
  const substringIndex = nameLower.indexOf(q)
  if (substringIndex >= 0) {
    const boundaryBonus = substringIndex === 0 || /[-_.\s]/.test(nameLower[substringIndex - 1] ?? '') ? 150 : 0
    return {
      score: 6_000 + boundaryBonus - substringIndex * 6 - Math.min(200, name.length * 2),
      matchIndices: contiguousIndices(substringIndex, q.length),
      pathMatchIndices: [],
    }
  }

  // 5. 相对路径分段匹配（如 lib/web）
  const tokens = tokenizeQuery(qPath)
  if (tokens.length > 0) {
    const segmentMatch = matchPathSegments(tokens, pathLower)
    if (segmentMatch) {
      const segmentCount = pathLower.split('/').length
      return {
        score: 4_500 - Math.min(300, segmentCount * 12) - Math.min(300, pathLower.length),
        matchIndices: [],
        pathMatchIndices: segmentMatch,
      }
    }
  }

  // 6. 文件名子序列（fzf 风格）
  const nameSub = subsequenceIndices(q, nameLower)
  if (nameSub) {
    return {
      score: 3_500 - gapPenalty(nameSub) * 8 - Math.min(200, name.length * 2),
      matchIndices: nameSub,
      pathMatchIndices: [],
    }
  }

  // 7. 路径子序列
  const pathSub = subsequenceIndices(qPath, pathLower)
  if (pathSub) {
    return {
      score: 2_000 - gapPenalty(pathSub) * 4 - Math.min(300, pathLower.length),
      matchIndices: [],
      pathMatchIndices: pathSub,
    }
  }

  return null
}
