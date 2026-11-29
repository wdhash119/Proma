#!/usr/bin/env bun
/**
 * 从单源生成 / 校验 Proma 的 pi-ai retry 补丁。
 *
 * 单源：`apps/electron/src/main/lib/retry-patterns.ts` 的 `PI_RETRY_PATCH_GROUPS`。
 * 输入：上游 pristine 的 `dist/utils/retry.js`（含 `RETRYABLE_PROVIDER_ERROR_PATTERN`）。
 * 输出：`patches/@earendil-works%2Fpi-ai@<version>.patch`。
 *
 * 为什么需要 pristine 输入：当前 `node_modules/@earendil-works/pi-ai/dist/utils/retry.js`
 * 已经打过补丁，直接读它会把 Proma 自己刚写入的 6 条当成「上游已有」，从而误报全部已吸收、
 * 生成空补丁。因此脚本按以下优先级取 pristine：
 *
 * 1. `--input <file>`：显式指定未打补丁的 retry.js；
 * 2. Bun 安装缓存 `<cache>/@earendil-works/pi-ai@<version>@@*`（排除 `_patch_hash` 目录）；
 * 3. 反推：读取已打补丁的 node_modules 文件 + 磁盘 patch，按 patch 的新增行原位删除后
 *    还原 pristine，并要求「用还原结果重新生成的 patch 与磁盘 patch 逐字节相同」。
 *    该模式下上游吸收判定不可用（还原结果按定义不含我们的条目），报告中会明确标注。
 *
 * 以上三种都不写用户全局 node_modules；只有显式 `--output` 才会写 patch 文件。
 *
 * 用法：
 *   bun scripts/gen-pi-ai-patch.ts                       # 只打印报告，不写文件
 *   bun scripts/gen-pi-ai-patch.ts --check               # 校验磁盘 patch 是否需要重生成，过期退出 1
 *   bun scripts/gen-pi-ai-patch.ts --output <path>       # 写入指定 patch 文件
 *   bun scripts/gen-pi-ai-patch.ts --output <path> --check
 *   bun scripts/gen-pi-ai-patch.ts --input <pristine.js> # 显式指定 pristine 上游文件
 *
 * 退出码：0 通过；1 需要重生成或存在错误；2 用法错误。
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  PI_RETRY_PATCH_ENTRIES,
  PI_RETRY_PATCH_GROUPS,
  PI_RETRY_PATCH_SOURCES,
  type RetryPatternEntry,
  type RetryPatternGroup,
} from '../apps/electron/src/main/lib/retry-patterns'

/** 上游受补丁文件在包内的相对路径，也是 patch 头里的 a/b 路径。 */
export const UPSTREAM_RELATIVE_PATH = 'dist/utils/retry.js'

/** 补丁依赖名。 */
export const PATCH_DEPENDENCY = '@earendil-works/pi-ai'

/** 只有 Proma 补丁会写入的注释前缀；出现即说明文件已打补丁。 */
export const PATCH_MARKER = '// Proma patch:'

/** 上游数组的声明行（trim 后比较）。 */
const ARRAY_START = 'const RETRYABLE_PROVIDER_ERROR_PATTERN = buildProviderErrorPattern(['

/** 上游数组的结束行（trim 后比较）。 */
const ARRAY_END = ']);'

/** hunk 前后保留的上下文行数，与 git 默认一致。 */
const DIFF_CONTEXT = 3

/** 单条 JS 字符串字面量行：只接受 `"..." ,` 形状，注释与其他语法一律忽略。 */
const STRING_LITERAL_LINE = /^\s*("(?:[^"\\]|\\.)*"),\s*$/

/** hunk 头。 */
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

/** 上游数组体。 */
export interface UpstreamRetryArray {
  /** 数组体首行在文件内的 0-based 行号。 */
  bodyStartLine: number
  /** 数组体原文行（不含声明行与结束行）。 */
  lines: readonly string[]
}

/** 一条待插入 patch 的新增块。 */
export interface PatchInsertion {
  /** 插入位置：完整文件的 0-based 行号，新增行插在该行之前。 */
  at: number
  /** 新增行原文（已带缩进，不含 `+` 前缀）。 */
  lines: string[]
}

/** 补丁依赖与 patch 路径登记。 */
export interface PatchConfig {
  dependency: string
  version: string
  patchPath: string
}

/** pristine 输入来源。 */
export interface PristineInput {
  text: string
  kind: 'explicit' | 'bun-cache' | 'derived-from-patch'
  path: string
  /** derived 模式下无法判定上游是否已吸收条目。 */
  absorption: 'available' | 'unavailable'
  note: string
}

/** 某条目示例被上游命中的覆盖情况。 */
export interface SampleCoverage {
  id: string
  hit: number
  total: number
}

/** 上游吸收判定结果。 */
export interface AbsorptionReport {
  /** 上游仍命中不了全部示例，必须继续写进 patch。 */
  kept: RetryPatternEntry[]
  /** 上游已经命中全部示例，可以从 patch 移除（单源保留供终态分类）。 */
  absorbed: RetryPatternEntry[]
  /** 上游只覆盖了部分变体，仍算 kept，仅用于报告。 */
  partial: SampleCoverage[]
}

/** 一次生成结果。 */
export interface GenerationResult {
  patchText: string
  insertions: PatchInsertion[]
  absorption: AbsorptionReport
}

/** 解转义 JS 字符串字面量内容（不含首尾引号）。 */
export function unescapeJsString(raw: string): string {
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charAt(i)
    if (ch !== '\\') {
      out += ch
      continue
    }
    const next = raw.charAt(i + 1)
    if (next === '"' || next === '\\') {
      out += next
      i += 1
      continue
    }
    // 其余转义（如 \s、\.）对正则有意义，原样保留反斜杠。
    out += `\\${next}`
    i += 1
  }
  return out
}

/** 从上游源码里取出 `RETRYABLE_PROVIDER_ERROR_PATTERN` 的数组体。 */
export function extractRetryArray(text: string): UpstreamRetryArray {
  if (text.includes('\r')) {
    throw new Error('上游 retry.js 使用 CRLF 换行；生成的 patch 会与 bun 应用结果不一致，请先转成 LF')
  }
  const all = text.split('\n')
  const startIndex = all.findIndex((line) => line.trim() === ARRAY_START)
  if (startIndex < 0) {
    throw new Error(`未找到 ${ARRAY_START}，输入可能不是 pi-ai 的 retry.js`)
  }
  const endIndex = all.findIndex((line, index) => index > startIndex && line.trim() === ARRAY_END)
  if (endIndex < 0) {
    throw new Error('未找到 RETRYABLE_PROVIDER_ERROR_PATTERN 数组的结束行')
  }
  return { bodyStartLine: startIndex + 1, lines: all.slice(startIndex + 1, endIndex) }
}

/** 取数组体里的字面量行：正则 source（已解转义）+ 文件内 0-based 行号。 */
export function parseArrayLiterals(
  array: UpstreamRetryArray,
): Array<{ literal: string; lineIndex: number }> {
  const literals: Array<{ literal: string; lineIndex: number }> = []
  array.lines.forEach((line, index) => {
    const match = STRING_LITERAL_LINE.exec(line)
    if (!match || match[1] === undefined) return
    literals.push({
      literal: unescapeJsString(match[1].slice(1, -1)),
      lineIndex: array.bodyStartLine + index,
    })
  })
  return literals
}

/**
 * 按上游的真实拼接方式（`patterns.join("|")`）构造上游可重试正则。
 *
 * 单源条目是否「已被上游覆盖」= 上游正则能否命中该条目的**全部**示例。
 */
export function buildUpstreamPattern(array: UpstreamRetryArray): RegExp {
  const sources = parseArrayLiterals(array).map((entry) => entry.literal)
  try {
    return new RegExp(sources.join('|'), 'i')
  } catch (error) {
    throw new Error(`上游数组无法拼成正则：${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * 单源自检。
 *
 * - id 唯一；
 * - source 是合法正则，且能命中自己的每一条示例；
 * - 示例之间互相不覆盖：任一条目的示例不能被其他条目的 source 命中，否则「已吸收」报告
 *   会二义（例如 `stream_read_error` 是 `upstream_stream_read_error` 的子串）。
 */
export function validateSingleSource(
  entries: readonly RetryPatternEntry[] = PI_RETRY_PATCH_ENTRIES,
): string[] {
  const problems: string[] = []
  const ids = new Set<string>()
  const patterns = new Map<string, RegExp>()
  for (const entry of entries) {
    if (ids.has(entry.id)) problems.push(`id 重复：${entry.id}`)
    ids.add(entry.id)
    try {
      patterns.set(entry.id, new RegExp(entry.source, 'i'))
    } catch (error) {
      problems.push(`${entry.id} 的 source 不是合法正则：${String(error)}`)
    }
  }
  for (const entry of entries) {
    if (entry.samples.length === 0) problems.push(`${entry.id} 没有命中示例`)
    const own = patterns.get(entry.id)
    for (const sample of entry.samples) {
      if (own && !own.test(sample)) {
        problems.push(`${entry.id} 的 source 命中不了自己的示例：${sample}`)
      }
    }
  }
  for (const entry of entries) {
    for (const other of entries) {
      if (other.id === entry.id) continue
      const pattern = patterns.get(other.id)
      for (const sample of entry.samples) {
        if (pattern && pattern.test(sample)) {
          problems.push(`${entry.id} 的示例「${sample}」被 ${other.id} 的 source 覆盖，吸收判定会二义`)
        }
      }
    }
  }
  return problems
}

/**
 * 判定单源里哪些条目已被上游完整覆盖。
 *
 * 只有上游命中条目的**全部**示例才算已吸收；只命中一个变体不算，仍整条保留。
 * 多出的一条正则只是把这一种写法让给上游，其余变体依旧靠补丁兜住。
 */
export function analyzeAbsorption(
  array: UpstreamRetryArray,
  entries: readonly RetryPatternEntry[] = PI_RETRY_PATCH_ENTRIES,
): AbsorptionReport {
  const upstream = buildUpstreamPattern(array)
  const kept: RetryPatternEntry[] = []
  const absorbed: RetryPatternEntry[] = []
  const partial: SampleCoverage[] = []
  for (const entry of entries) {
    const hit = entry.samples.filter((sample) => upstream.test(sample)).length
    const total = entry.samples.length
    if (total > 0 && hit === total) {
      absorbed.push(entry)
      continue
    }
    kept.push(entry)
    if (hit > 0) partial.push({ id: entry.id, hit, total })
  }
  return { kept, absorbed, partial }
}

/**
 * 依据锚点计算插入位置。
 *
 * 锚点必须在上游数组里唯一定位；找不到或多处匹配都直接报错，避免生成错位 patch。
 */
export function planInsertions(
  fullLines: readonly string[],
  absorbedIds: ReadonlySet<string>,
  groups: readonly RetryPatternGroup[] = PI_RETRY_PATCH_GROUPS,
): PatchInsertion[] {
  const array = extractRetryArray(fullLines.join('\n'))
  const literals = parseArrayLiterals(array)
  const anchorLines = new Map<string, number>()
  for (const item of literals) {
    if (anchorLines.has(item.literal)) {
      throw new Error(`上游数组里字面量重复出现两次，锚点不唯一：${item.literal}`)
    }
    anchorLines.set(item.literal, item.lineIndex)
  }

  const insertions: PatchInsertion[] = []
  for (const group of groups) {
    const kept = group.entries.filter((entry) => !absorbedIds.has(entry.id))
    if (kept.length === 0) continue
    const anchorLine = anchorLines.get(group.anchor)
    if (anchorLine === undefined) {
      throw new Error(
        `锚点在上游数组里不存在：${group.anchor}。上游可能删除了该行，需要同步更新 retry-patterns.ts 的单源 anchor`,
      )
    }
    const anchorText = fullLines[anchorLine]
    if (anchorText === undefined) {
      throw new Error(`锚点行号越界：${group.anchor}`)
    }
    const indent = /^\s*/.exec(anchorText)?.[0] ?? '    '
    insertions.push({
      at: anchorLine + 1,
      lines: [
        `${indent}// Proma patch: ${group.comment}`,
        // 用 JSON.stringify 生成 JS 字符串字面量：source 里的反斜杠与引号由它统一转义，
        // 避免手拼引号在 `\S`、`"` 之类写法上产生非法 JS 或错误正则。
        ...kept.map((entry) => `${indent}${JSON.stringify(entry.source)},`),
      ],
    })
  }
  return insertions
}

function countInsertionsBefore(insertions: readonly PatchInsertion[], position: number): number {
  return insertions
    .filter((insertion) => insertion.at <= position)
    .reduce((total, insertion) => total + insertion.lines.length, 0)
}

function formatHunkRange(start: number, count: number): string {
  // git 在行数为 1 时省略 ",1"。
  return count === 1 ? `${start}` : `${start},${count}`
}

/** 把插入点渲染成单文件 unified diff 的 hunk 部分（不含 diff/---/+++ 头）。 */
export function renderHunks(
  fullLines: readonly string[],
  insertions: readonly PatchInsertion[],
): string[] {
  const insertsByLine = new Map<number, string[]>()
  for (const insertion of insertions) {
    const existing = insertsByLine.get(insertion.at)
    if (existing) existing.push(...insertion.lines)
    else insertsByLine.set(insertion.at, [...insertion.lines])
  }
  const positions = [...insertsByLine.keys()].sort((left, right) => left - right)
  if (positions.length === 0) return []

  const ranges: Array<{ start: number; end: number }> = []
  for (const position of positions) {
    const start = Math.max(0, position - DIFF_CONTEXT)
    const end = Math.min(fullLines.length, position + DIFF_CONTEXT)
    const last = ranges[ranges.length - 1]
    if (last && start <= last.end) {
      last.end = Math.max(last.end, end)
      continue
    }
    ranges.push({ start, end })
  }

  return ranges.map((range) => {
    const body: string[] = []
    let oldCount = 0
    const addedCount = insertions
      .filter((insertion) => insertion.at >= range.start && insertion.at <= range.end)
      .reduce((total, insertion) => total + insertion.lines.length, 0)
    for (let index = range.start; index <= range.end; index += 1) {
      const added = insertsByLine.get(index)
      if (added) body.push(...added.map((line) => `+${line}`))
      if (index === range.end) break
      const line = fullLines[index]
      if (line === undefined) break
      body.push(` ${line}`)
      oldCount += 1
    }
    const oldStart = range.start + 1
    const newStart = oldStart + countInsertionsBefore(insertions, range.start - 1)
    const header = `@@ -${formatHunkRange(oldStart, oldCount)} +${formatHunkRange(
      newStart,
      oldCount + addedCount,
    )} @@`
    return [header, ...body].join('\n')
  })
}

/** 渲染完整 patch 文本（含 git 头）。 */
export function renderPatch(
  relativePath: string,
  fullLines: readonly string[],
  insertions: readonly PatchInsertion[],
): string {
  const hunks = renderHunks(fullLines, insertions)
  if (hunks.length === 0) {
    throw new Error('没有任何需要插入的条目；上游已全部吸收，应该删除整个 patch 并从 patchedDependencies 移除')
  }
  return [
    `diff --git a/${relativePath} b/${relativePath}`,
    `--- a/${relativePath}`,
    `+++ b/${relativePath}`,
    ...hunks,
    '',
  ].join('\n')
}

/** 从 package.json 的 patchedDependencies 取当前补丁依赖与 patch 路径。 */
export function readPatchConfig(repoRoot: string): PatchConfig {
  const packageJsonPath = join(repoRoot, 'package.json')
  const parsed: unknown = JSON.parse(readFileSync(packageJsonPath, 'utf8'))
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error(`${packageJsonPath} 不是对象`)
  }
  const patched = Reflect.get(parsed, 'patchedDependencies')
  if (typeof patched !== 'object' || patched === null) {
    throw new Error('package.json 缺少 patchedDependencies')
  }
  for (const [dependency, relativePath] of Object.entries(patched)) {
    if (typeof relativePath !== 'string') continue
    if (!dependency.startsWith(`${PATCH_DEPENDENCY}@`)) continue
    return {
      dependency,
      version: dependency.slice(PATCH_DEPENDENCY.length + 1),
      patchPath: join(repoRoot, relativePath),
    }
  }
  throw new Error(`patchedDependencies 里没有 ${PATCH_DEPENDENCY}`)
}

function bunInstallCacheRoot(): string {
  const bunInstall = process.env.BUN_INSTALL
  if (bunInstall && bunInstall.length > 0) return join(bunInstall, 'install', 'cache')
  return join(homedir(), '.bun', 'install', 'cache')
}

function assertPristine(text: string, description: string): void {
  if (text.includes(PATCH_MARKER)) {
    throw new Error(
      `${description} 已带 Proma 补丁标记（"${PATCH_MARKER}"），不能当作 pristine 输入；请用 --input 指向未打补丁的 ${UPSTREAM_RELATIVE_PATH}`,
    )
  }
  extractRetryArray(text)
}

/**
 * 从「已打补丁的文件 + 磁盘 patch」反推 pristine。
 *
 * 只删除 patch 里 `+` 开头的行，其余行要求与已打补丁文件逐行一致；不认识的 patch 行
 * （删除行、多 hunk 重叠）会直接报错，避免静默出错数据。
 */
export function derivePristineFromPatch(patchedText: string, patchText: string): string {
  const patched = patchedText.split('\n')
  const hunks = parseHunks(patchText)
  if (hunks.length === 0) throw new Error('patch 里没有 hunk，无法反推 pristine')
  const out: string[] = []
  let cursor = 0
  for (const hunk of hunks) {
    const start = hunk.newStart - 1
    if (start < cursor) throw new Error('patch 的 hunk 位置重叠，无法反推 pristine')
    out.push(...patched.slice(cursor, start))
    let index = start
    for (const line of hunk.lines) {
      if (line.kind === 'add') {
        index += 1
        continue
      }
      if (line.kind === 'remove') {
        throw new Error('patch 含删除行，反推 pristine 不支持该形状')
      }
      const actual = patched[index]
      if (actual !== line.text) {
        throw new Error(
          `patch 与已打补丁文件不一致（第 ${index + 1} 行期望 "${line.text}"，实际 "${actual ?? ''}"）`,
        )
      }
      out.push(line.text)
      index += 1
    }
    cursor = index
  }
  out.push(...patched.slice(cursor))
  return out.join('\n')
}

interface PatchHunkLine {
  kind: 'add' | 'remove' | 'context'
  text: string
}

interface PatchHunk {
  newStart: number
  lines: PatchHunkLine[]
}

/** 解析 unified diff 的 hunk（只关心新增/上下文行与新文件行号）。 */
export function parseHunks(patchText: string): PatchHunk[] {
  const lines = patchText.split('\n')
  const hunks: PatchHunk[] = []
  let current: PatchHunk | undefined
  for (const line of lines) {
    const header = HUNK_HEADER.exec(line)
    if (header) {
      const newStart = Number(header[3])
      current = { newStart, lines: [] }
      hunks.push(current)
      continue
    }
    if (!current) continue
    if (line.startsWith('diff --git ') || line.startsWith('--- ') || line.startsWith('+++ ')) {
      current = undefined
      continue
    }
    if (line.startsWith('+')) {
      current.lines.push({ kind: 'add', text: line.slice(1) })
      continue
    }
    if (line.startsWith('-')) {
      current.lines.push({ kind: 'remove', text: line.slice(1) })
      continue
    }
    if (line.length === 0) {
      // 空行只可能是文本末尾的换行残留，真实上下文空行在 diff 里是单个空格。
      current = undefined
      continue
    }
    if (line.startsWith(' ')) {
      current.lines.push({ kind: 'context', text: line.slice(1) })
    }
  }
  return hunks
}

/** 取 patch 里新增的字符串字面量（不含注释行），用于发现磁盘 patch 的额外条目。 */
export function parsePatchAddedLiterals(patchText: string): string[] {
  const literals: string[] = []
  for (const hunk of parseHunks(patchText)) {
    for (const line of hunk.lines) {
      if (line.kind !== 'add') continue
      const match = STRING_LITERAL_LINE.exec(line.text)
      if (!match || match[1] === undefined) continue
      literals.push(unescapeJsString(match[1].slice(1, -1)))
    }
  }
  return literals
}

function readInstalledVersion(packageDir: string): string | undefined {
  const manifest = join(packageDir, 'package.json')
  if (!existsSync(manifest)) return undefined
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifest, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const version = Reflect.get(parsed, 'version')
    return typeof version === 'string' ? version : undefined
  } catch {
    return undefined
  }
}

/** 磁盘 patch 的现状判定。 */
export interface PatchAssessment {
  /** 磁盘 patch 原文；不存在时为 undefined。 */
  diskPatchText?: string
  /** 磁盘 patch 与生成结果逐字节一致。 */
  identical: boolean
  /** 磁盘 patch 里出现、但单源没有的新增条目（手工改动或单源丢失的迹象）。 */
  extra: readonly string[]
}

/**
 * 比对磁盘 patch 与生成结果。
 *
 * 把「过期」和「不安全」分开：过期只需重新生成；出现单源之外的新增条目则说明 patch 被
 * 手工改过或单源不完全，直接覆盖会静默丢掉别人加的措辞，因此写文件前必须先人工处理。
 */
export function assessPatchState(options: {
  patchPath: string
  generatedPatchText: string
  sources?: readonly string[]
}): PatchAssessment {
  if (!existsSync(options.patchPath)) {
    return { identical: false, extra: [] }
  }
  const diskPatchText = readFileSync(options.patchPath, 'utf8')
  const known = new Set(options.sources ?? PI_RETRY_PATCH_SOURCES)
  const extra = parsePatchAddedLiterals(diskPatchText).filter((literal) => !known.has(literal))
  return { diskPatchText, identical: diskPatchText === options.generatedPatchText, extra }
}

/** 解析 pristine 输入：显式路径 → Bun 缓存 → 从现有 patch 反推。 */
export function resolvePristineInput(options: {
  repoRoot: string
  version: string
  explicitPath?: string
}): PristineInput {
  if (options.explicitPath) {
    const path = resolve(options.explicitPath)
    if (!existsSync(path)) throw new Error(`--input 指向的文件不存在：${path}`)
    const text = readFileSync(path, 'utf8')
    assertPristine(text, path)
    return {
      text,
      kind: 'explicit',
      path,
      absorption: 'available',
      note: '显式 --input，视为 pristine 上游',
    }
  }

  const scope = PATCH_DEPENDENCY.slice(0, PATCH_DEPENDENCY.lastIndexOf('/'))
  const name = PATCH_DEPENDENCY.slice(PATCH_DEPENDENCY.lastIndexOf('/') + 1)
  // Bun 缓存布局：<cache>/@scope/name@version@@<registry-hash>@@@1/；打补丁的副本另带
  // `_patch_hash=...` 后缀，必须排除，否则会把 Proma 自己的补丁当成上游内容。
  const scopedCache = join(bunInstallCacheRoot(), ...scope.split('/'))
  const candidates: string[] = []
  if (existsSync(scopedCache)) {
    for (const entry of readdirSync(scopedCache)) {
      if (!entry.startsWith(`${name}@${options.version}@@`)) continue
      if (entry.includes('_patch_hash')) continue
      candidates.push(join(scopedCache, entry, ...UPSTREAM_RELATIVE_PATH.split('/')))
    }
  }
  for (const candidate of candidates.sort()) {
    if (!existsSync(candidate)) continue
    const text = readFileSync(candidate, 'utf8')
    if (text.includes(PATCH_MARKER)) continue
    try {
      extractRetryArray(text)
    } catch {
      continue
    }
    return {
      text,
      kind: 'bun-cache',
      path: candidate,
      absorption: 'available',
      note: 'Bun 安装缓存中的未打补丁副本',
    }
  }

  const installedPackageDir = join(options.repoRoot, 'node_modules', ...PATCH_DEPENDENCY.split('/'))
  const installed = join(installedPackageDir, ...UPSTREAM_RELATIVE_PATH.split('/'))
  if (!existsSync(installed)) {
    throw new Error(
      `找不到 pristine 输入：Bun 缓存里没有 pi-ai@${options.version} 的未打补丁副本，node_modules 里也没有已安装文件。请用 --input 指定未打补丁的 ${UPSTREAM_RELATIVE_PATH}`,
    )
  }
  // 反推只在「已安装的就是当前待生成版本」时才有意义，否则会把别的版本内容当成 pristine。
  const installedVersion = readInstalledVersion(installedPackageDir)
  if (installedVersion !== undefined && installedVersion !== options.version) {
    throw new Error(
      `node_modules 里安装的是 ${PATCH_DEPENDENCY}@${installedVersion}，与 patchedDependencies 的 ${options.version} 不一致，无法反推 pristine；请先 bun install 或 --input 指定上游原件`,
    )
  }
  const patchedText = readFileSync(installed, 'utf8')
  if (!patchedText.includes(PATCH_MARKER)) {
    return {
      text: patchedText,
      kind: 'explicit',
      path: installed,
      absorption: 'available',
      note: 'node_modules 当前未打补丁，直接作为 pristine',
    }
  }
  const config = readPatchConfig(options.repoRoot)
  if (!existsSync(config.patchPath)) {
    throw new Error(
      `node_modules 已打补丁但找不到 ${config.patchPath}，无法反推 pristine；请用 --input 指定未打补丁的上游文件`,
    )
  }
  const derived = derivePristineFromPatch(patchedText, readFileSync(config.patchPath, 'utf8'))
  assertPristine(derived, `由 ${config.patchPath} 反推的 pristine`)
  return {
    text: derived,
    kind: 'derived-from-patch',
    path: installed,
    absorption: 'unavailable',
    note: `由已打补丁的 node_modules 与 ${config.patchPath} 反推；此模式下判定不了上游是否已吸收条目`,
  }
}

/** 生成 patch 全文与吸收报告。 */
export function generatePatch(options: { pristineText: string }): GenerationResult {
  const array = extractRetryArray(options.pristineText)
  const absorption = analyzeAbsorption(array)
  const absorbedIds = new Set(absorption.absorbed.map((entry) => entry.id))
  const fullLines = options.pristineText.split('\n')
  const insertions = planInsertions(fullLines, absorbedIds)
  return {
    patchText: renderPatch(UPSTREAM_RELATIVE_PATH, fullLines, insertions),
    insertions,
    absorption,
  }
}

interface CliOptions {
  check: boolean
  output?: string
  input?: string
  repo?: string
  help: boolean
}

/** 解析命令行参数；未知参数按用法错误处理。 */
export function parseCliArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = { check: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--check') {
      options.check = true
      continue
    }
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    if (arg === '--output' || arg === '--input' || arg === '--repo') {
      const value = argv[index + 1]
      if (!value) throw new Error(`${arg} 需要一个路径参数`)
      if (arg === '--output') options.output = value
      else if (arg === '--input') options.input = value
      else options.repo = value
      index += 1
      continue
    }
    throw new Error(`未知参数：${String(arg)}`)
  }
  return options
}

const HELP_TEXT = `用法：bun scripts/gen-pi-ai-patch.ts [--check] [--output <path>] [--input <pristine retry.js>] [--repo <dir>]

  无参数            打印单源、上游覆盖判定与 patch 差异只读报告，不写文件
  --check           校验磁盘 patch 是否与单源一致；不通过退出码 1。
                    该模式要求可用的 pristine：由现有 patch 反推的输入判不出上游覆盖，直接判 1
  --output <path>   把生成的 patch 写入指定文件；存在安全错误（如磁盘 patch 含单源外条目），
                    或 pristine 由现有 patch 反推时，拒绝写入
  --input <path>    指定未打补丁的上游 ${UPSTREAM_RELATIVE_PATH}
  --repo <dir>      指定仓库根（默认脚本所在仓库），多 checkout 或测试用

退出码：0 通过；1 未通过/需要重新生成；2 用法或输入错误`

function main(argv: readonly string[]): number {
  const options = parseCliArgs(argv)
  if (options.help) {
    console.log(HELP_TEXT)
    return 0
  }

  const repoRoot = options.repo ? resolve(options.repo) : resolve(import.meta.dir, '..')
  const config = readPatchConfig(repoRoot)
  const problems = validateSingleSource()
  if (problems.length > 0) {
    for (const problem of problems) console.error(`✗ 单源问题：${problem}`)
    return 1
  }

  const input = resolvePristineInput({
    repoRoot,
    version: config.version,
    explicitPath: options.input,
  })
  const generated = generatePatch({ pristineText: input.text })
  const assessment = assessPatchState({
    patchPath: config.patchPath,
    generatedPatchText: generated.patchText,
  })

  console.log(`补丁依赖：${config.dependency}`)
  console.log(`patch 文件：${config.patchPath}`)
  console.log(`pristine 输入：${input.path}（${input.note}）`)
  console.log(`单源条目：${PI_RETRY_PATCH_ENTRIES.length} 条`)
  for (const entry of PI_RETRY_PATCH_ENTRIES) {
    const absorbed = generated.absorption.absorbed.some((item) => item.id === entry.id)
    const status = input.absorption === 'unavailable' ? '未知  ' : absorbed ? '已吸收' : '保留  '
    console.log(`  ${status} ${entry.id}  /${entry.source}/  ${entry.samples.length} 个示例`)
  }

  if (input.absorption === 'unavailable') {
    console.log(
      '⚠ 当前 pristine 由现有 patch 反推，无法判定上游是否已覆盖条目；--check 与 --output 都需要 --input 指向上游原件',
    )
  } else if (generated.absorption.absorbed.length > 0) {
    console.log(
      `上游已完整覆盖、可从 patch 移除（单源保留供终态分类）：${generated.absorption.absorbed
        .map((entry) => entry.id)
        .join('、')}`,
    )
  } else {
    console.log('上游仍覆盖不了全部示例，patch 里的条目都要保留')
  }
  if (generated.absorption.partial.length > 0) {
    for (const coverage of generated.absorption.partial) {
      console.log(
        `  上游只覆盖了部分变体（不吸收，整条保留）：${coverage.id} ${coverage.hit}/${coverage.total}`,
      )
    }
  }

  const safetyErrors: string[] = []
  if (assessment.extra.length > 0) {
    safetyErrors.push(
      `磁盘 patch 含单源之外的新增条目：${assessment.extra.join('、')}。先确认这些措辞的来源并补进单源，再重新生成`,
    )
  }
  if (assessment.diskPatchText === undefined) {
    console.log('磁盘 patch 不存在，将按单源新建')
  } else if (assessment.identical) {
    console.log('磁盘 patch 与生成结果逐字节相同')
  } else {
    console.log('磁盘 patch 已过期，需要按单源重新生成')
  }
  for (const error of safetyErrors) console.error(`✗ ${error}`)

  if (options.output) {
    if (safetyErrors.length > 0) {
      console.error('✗ 存在安全错误，未写入任何文件')
      return 1
    }
    if (input.absorption === 'unavailable') {
      console.error(
        '✗ --output 需要显式 pristine 输入：反推出的 pristine 按定义不含补丁条目，写出的 patch 只是磁盘现状的复述，发现不了上游已覆盖的条目。请用 --input 指向未打补丁的上游 retry.js',
      )
      return 1
    }
    if (generated.absorption.absorbed.length > 0 && input.absorption === 'available') {
      console.log('⚠ 存在上游已覆盖条目，写入的 patch 会显著缩小；确认上游确实覆盖全部示例后再提交')
    }
    const outputPath = resolve(options.output)
    writeFileSync(outputPath, generated.patchText, 'utf8')
    console.log(`已写入：${outputPath}`)
    return 0
  }

  if (!options.check) {
    console.log('[只读报告完成] 未指定 --output/--check，未写入任何文件')
    return 0
  }

  if (input.absorption === 'unavailable') {
    console.error(
      '✗ --check 需要显式 pristine 输入：当前 pristine 由现有 patch 反推，反推结果按定义不含补丁条目，判定不了上游是否已覆盖。请用 --input 指向未打补丁的上游 retry.js',
    )
    return 1
  }
  if (safetyErrors.length > 0) return 1
  if (!assessment.identical) {
    console.error('✗ 磁盘 patch 与单源不一致，请运行 --output <patch 路径> 重新生成')
    return 1
  }
  console.log('校验通过')
  return 0
}

if (import.meta.main) {
  try {
    process.exit(main(process.argv.slice(2)))
  } catch (error) {
    console.error(`✗ ${error instanceof Error ? error.message : String(error)}`)
    process.exit(2)
  }
}
