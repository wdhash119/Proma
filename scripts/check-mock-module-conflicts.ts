#!/usr/bin/env bun
/**
 * 检查 mock.module 跨文件冲突：同一模块被多个测试文件 mock 时，
 * Bun 的 mock.module 在同一测试进程内跨文件持续生效，后注册的 mock 会覆盖先注册的，
 * 导致先跑的用例拿到错误的依赖（全量跑失败、单跑通过）。
 *
 * 判定规则：
 * - 同一文件内重复 mock 同一模块只算一次（不因重复书写误报）；
 * - 相对 specifier 按所在文件目录解析成绝对路径再比较，不同目录各自的 './local-config' 不算同一模块；
 * - 路径归一化：去掉常见扩展名（'../../zzmod' 与 '../../zzmod.ts' 是同一模块），并解析 '@/xxx' 别名；
 * - 裸包名按原样比较，Node 内置模块把 'os' 与 'node:os' 归一成同一模块。
 *
 * 退出码：
 * - 0：没有新增冲突。既有冲突记在 mock-module-conflicts-baseline.json 里，属待治理债务；
 * - 1：发现 baseline 之外的新冲突；
 * - 2：扫描或解析失败（与「发现冲突」区分，工具自身崩溃不能被误读成冲突）。
 *
 * ## 警告级检查：单文件 mock 的潜在泄漏链
 *
 * 「同一模块被 ≥2 个测试文件 mock」只是冲突的一种形态。更隐蔽的是**只被 1 个文件 mock**、
 * 但其它测试文件仍期望真身：注册后同进程里后加载该模块的文件都会拿到假实现，表现为
 * 「单跑绿、全量换序跑失败」（2026-12 一次 306 文件换序 68 例失败全部属于这一类）。
 *
 * 因此本脚本额外扫描：对每个「只被 1 个测试文件 mock」的模块，找出**不 mock 它、却会用到它**
 * 的其它测试文件，分两层呈现：
 * - 直接层：测试文件直接 `import` 该模块；
 * - 间接层：测试文件 import 了某个生产模块 P，而 P import 该模块（原缺陷里最长的链就是这种）。
 *
 * 这类问题按设计**不改变退出码**（历史存量多、且是否真的受害取决于加载顺序），只往 stderr
 * 打印清单。判定用源码文本启发式：剥离注释后识别 `import … from '…'`、`import '…'` 与
 * `import('…')`，排除 `import type` 与全 `type` 具名说明符的语句。模板串插值、
 * `type X = import('…').Y` 这类纯类型位置无法完全区分，可能有少量误报。
 *
 * 用法：
 *   bun scripts/check-mock-module-conflicts.ts                    # 检查（冲突失败 + 泄漏链警告）
 *   bun scripts/check-mock-module-conflicts.ts --print-baseline    # 打印当前冲突的 baseline JSON
 *   bun run test:mock-conflicts                                    # 仓库根脚本入口
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'

export const REPO_ROOT = resolve(import.meta.dir, '..')
export const BASELINE_PATH = join(import.meta.dir, 'mock-module-conflicts-baseline.json')

const TEST_FILE_PATTERN = /\.test\.tsx?$/
const SKIPPED_DIRS = new Set(['node_modules', '.git', '.worktrees', 'dist', 'build', 'out', '.turbo'])
const STRIPPED_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']

/**
 * 与 apps/electron/tsconfig.json 的 compilerOptions.paths 对齐的别名表。
 * 长前缀在前：'@/types/foo' 属于 src/types，其余 '@/*' 属于 src/renderer。
 */
const MODULE_ALIASES: ReadonlyArray<{ prefix: string; target: string }> = [
  { prefix: '@/types/', target: 'apps/electron/src/types/' },
  { prefix: '@/', target: 'apps/electron/src/renderer/' },
]

/** mock.module 的调用点；反引号里带 ${} 的模板串无法静态解析，交由 match 后过滤。 */
const MOCK_CALL_PATTERN = /\bmock\s*\.\s*module\(\s*(['"`])([^'"`]*)\1/g

/** `import X from '…'` / `import * as X from '…'` / `import X, { Y } from '…'`（`import type` 由负向断言排除）。 */
const NAMED_IMPORT_PATTERN = /\bimport\s+(?!type\b)([^;'"]*?)\s+from\s+(['"])([^'"\n]+)\2/g
/** 副作用导入 `import '…'`。 */
const SIDE_EFFECT_IMPORT_PATTERN = /\bimport\s+(['"])([^'"\n]+)\1/g
/** 动态导入 `import('…')`（含 `await import('…')`）。 */
const DYNAMIC_IMPORT_PATTERN = /\bimport\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g
/** 仓库内文件的模块键特征：`apps/…`、`packages/…` 这类相对仓库根的路径。 */
const REPO_MODULE_KEY_PATTERN = /^(?:apps|packages|scripts|docs|assets|release-notes)\//

export interface ScanWarning {
  path: string
  reason: string
}

/** readdir 目录项的最小结构：只用到名称与三类类型判定，避开 Dirent 泛型在不同 @types/node 下的差异。 */
interface DirEntry {
  name: string
  isDirectory(): boolean
  isFile(): boolean
  isSymbolicLink(): boolean
}

export interface MockConflict {
  /** 归一化后的模块键：仓库相对路径、裸包名或 node:xxx */
  module: string
  /** 引用该模块的测试文件（仓库相对路径，已排序） */
  files: string[]
}

export interface MockConflictBaseline {
  /** baseline 的用途与治理说明（JSON 本身不能写注释，用该字段承载） */
  _note?: string
  /** 模块键 → 已接受的文件列表 */
  conflicts: Record<string, string[]>
}

export interface BaselineEvaluation {
  /** baseline 之外的新冲突：需要修 */
  newConflicts: MockConflict[]
  /** 已被 baseline 接受的既有冲突 */
  covered: MockConflict[]
  /** baseline 里已失效的条目（文件不再 mock 该模块）：只提示，不失败 */
  staleEntries: string[]
}

/** 模块类别：决定警告文案如何标注（本地模块 / 第三方包 / Node 内置）。 */
export type ModuleKind = 'local' | 'third-party' | 'builtin'

/** 一个「只被 1 个测试文件 mock」的模块，与仍会把真身当预期的其它测试文件。 */
export interface PotentialLeak {
  /** 归一化后的模块键 */
  module: string
  kind: ModuleKind
  /** 唯一 mock 该模块的测试文件（污染源） */
  mocker: string
  /** 直接 import 该模块的其它测试文件（已排序） */
  directImporters: string[]
  /** 经生产模块间接触达的测试文件：file 导入了 via，而 via 导入了该模块（已排序去重） */
  indirectImporters: Array<{ file: string; via: string }>
}

function toRepoPath(absolutePath: string, root: string): string {
  const rel = relative(root, absolutePath)
  return rel.split(sep).join('/')
}

function stripExtension(path: string): string {
  for (const ext of STRIPPED_EXTENSIONS) {
    if (path.endsWith(ext)) return path.slice(0, -ext.length)
  }
  return path
}

/**
 * 把源码里的注释替换成空白（保留换行，便于将来报行号），字符串内容原样保留。
 *
 * 为什么要剥：注释里写「这里不再 mock.module('electron')」会被 `MOCK_CALL_PATTERN` 当成
 * 真的注册点，既会凭空制造冲突，也会让本文件新增的单文件泄漏检查指向不存在的污染源。
 * 字符串原样保留，所以 `'mock.module'` 这类夹具拼接仍然能被识别。
 */
export function stripComments(source: string): string {
  let output = ''
  let index = 0
  let quote: string | null = null

  while (index < source.length) {
    const char = source[index]
    const next = source[index + 1]

    if (quote) {
      output += char
      if (char === '\\') {
        output += next ?? ''
        index += 2
        continue
      }
      if (char === quote) quote = null
      index += 1
      continue
    }

    if (char === '/' && next === '/') {
      while (index < source.length && source[index] !== '\n') index += 1
      continue
    }
    if (char === '/' && next === '*') {
      index += 2
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) {
        if (source[index] === '\n') output += '\n'
        index += 1
      }
      index += 2
      continue
    }

    if (char === "'" || char === '"' || char === '`') quote = char
    output += char
    index += 1
  }
  return output
}

/** 模块类别：仓库内文件键算本地模块，`node:` 开头算内置，其余都当第三方包。 */
export function moduleKind(moduleKey: string): ModuleKind {
  if (moduleKey.startsWith('node:')) return 'builtin'
  if (REPO_MODULE_KEY_PATTERN.test(moduleKey)) return 'local'
  return 'third-party'
}

/**
 * `{ type A, type B }` 这类全类型具名说明符：Bun/TS 会把整个 import 语句擦除，
 * 不算运行期依赖；混合（`{ type A, B }`）仍按运行期依赖计算。
 */
function isTypeOnlyClause(clause: string): boolean {
  const trimmed = clause.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false
  const items = trimmed.slice(1, -1).split(',').map((item) => item.trim()).filter(Boolean)
  return items.length > 0 && items.every((item) => item.startsWith('type '))
}

/**
 * 把 specifier 归一化成可比较的模块键。
 *
 * 相对路径按 fromFile 所在目录解析，因此不同目录各自的 './xxx' 不会误判为同一模块；
 * 同时去掉扩展名，让 '../../zzmod' 与 '../../zzmod.ts' 落到同一个键上。
 */
export function canonicalModuleKey(specifier: string, fromFile: string, root = REPO_ROOT): string {
  for (const alias of MODULE_ALIASES) {
    if (specifier.startsWith(alias.prefix)) {
      const rest = specifier.slice(alias.prefix.length)
      return toRepoPath(stripExtension(resolve(root, alias.target + rest)), root)
    }
  }
  if (specifier.startsWith('./') || specifier.startsWith('../') || specifier === '.' || specifier === '..') {
    return toRepoPath(stripExtension(resolve(dirname(fromFile), specifier)), root)
  }
  // 绝对路径（如 file:/// 或 /abs/path）不是常见写法，按仓库相对路径归一化后比较即可。
  if (specifier.startsWith('/')) {
    return toRepoPath(stripExtension(resolve(specifier)), root)
  }
  if (specifier.startsWith('node:')) return specifier
  if (builtinModules.includes(specifier)) return `node:${specifier}`
  return specifier
}

/**
 * 递归收集测试文件（`.test.ts` / `.test.tsx`）。
 *
 * 目录项按 dirent 判断类型，符号链接再 statSync 跟随；跟随失败的悬空链接只记 warning 跳过，
 * 不让 ENOENT 直接终止扫描（否则工具崩溃会被误当成「发现冲突」）。
 */
export function findTestFiles(dir: string, root = REPO_ROOT, warnings: ScanWarning[] = []): string[] {
  return findFiles(dir, root, (name) => TEST_FILE_PATTERN.test(name), warnings)
}

/** 递归收集非测试的 TS/TSX 源文件：用于建立「生产模块 → 依赖」的间接层。 */
export function findSourceFiles(dir: string, root = REPO_ROOT, warnings: ScanWarning[] = []): string[] {
  return findFiles(
    dir,
    root,
    (name) => /\.tsx?$/.test(name) && !TEST_FILE_PATTERN.test(name),
    warnings,
  )
}

function findFiles(
  dir: string,
  root: string,
  matches: (name: string) => boolean,
  warnings: ScanWarning[],
): string[] {
  const results: string[] = []
  let entries: DirEntry[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    warnings.push({ path: toRepoPath(dir, root), reason: `无法读取目录: ${(error as Error).message}` })
    return results
  }

  for (const entry of entries) {
    if (SKIPPED_DIRS.has(entry.name)) continue
    const full = join(dir, entry.name)
    let isDirectory = entry.isDirectory()
    let isFile = entry.isFile()

    if (entry.isSymbolicLink()) {
      try {
        const followed = statSync(full)
        isDirectory = followed.isDirectory()
        isFile = followed.isFile()
      } catch (error) {
        // 悬空符号链接：目标不存在时 statSync 抛 ENOENT，跳过并继续扫描其余文件。
        warnings.push({ path: toRepoPath(full, root), reason: `符号链接不可跟随，已跳过: ${(error as Error).message}` })
        continue
      }
    }

    if (isDirectory) results.push(...findFiles(full, root, matches, warnings))
    else if (isFile && matches(entry.name)) results.push(full)
  }
  return results
}

function readFileOrWarn(file: string, root: string, warnings: ScanWarning[]): string | null {
  try {
    return readFileSync(file, 'utf-8')
  } catch (error) {
    warnings.push({ path: toRepoPath(file, root), reason: `无法读取文件: ${(error as Error).message}` })
    return null
  }
}

/** 提取单个测试文件里的 mock.module 模块键（同文件内去重，注释内容不算）。 */
export function collectMockedModules(file: string, root = REPO_ROOT, warnings: ScanWarning[] = []): string[] {
  const raw = readFileOrWarn(file, root, warnings)
  if (raw === null) return []
  const content = stripComments(raw)

  const keys = new Set<string>()
  MOCK_CALL_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = MOCK_CALL_PATTERN.exec(content)) !== null) {
    const specifier = match[2]
    // 无法静态解析的模板串（含插值）直接跳过，避免制造假冲突。
    if (!specifier || specifier.includes('${')) continue
    keys.add(canonicalModuleKey(specifier, file, root))
  }
  return [...keys]
}

/**
 * 提取单个文件里所有**运行期** import 的模块键（已归一化，同文件内去重）。
 *
 * 覆盖 `import … from '…'`、`import '…'`、`import('…')`；排除 `import type …` 与
 * `{ type A, type B }` 这类全类型说明符（两者都会被转译后擦除）。
 */
export function collectImportedModules(file: string, root = REPO_ROOT, warnings: ScanWarning[] = []): string[] {
  const raw = readFileOrWarn(file, root, warnings)
  if (raw === null) return []
  const content = stripComments(raw)
  const keys = new Set<string>()

  const collect = (pattern: RegExp, specifierGroup: number, clause?: (match: RegExpExecArray) => string): void => {
    pattern.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = pattern.exec(content)) !== null) {
      const specifier = match[specifierGroup]
      if (!specifier || specifier.includes('${')) continue
      if (clause && isTypeOnlyClause(clause(match))) continue
      keys.add(canonicalModuleKey(specifier, file, root))
    }
  }

  collect(NAMED_IMPORT_PATTERN, 3, (match) => match[1] ?? '')
  collect(SIDE_EFFECT_IMPORT_PATTERN, 2)
  collect(DYNAMIC_IMPORT_PATTERN, 2)

  return [...keys]
}

/** 扫描整棵仓库，返回模块键 → 引用它的测试文件集合。 */
export function collectModuleOwners(
  testFiles: string[],
  root = REPO_ROOT,
  warnings: ScanWarning[] = [],
): Map<string, Set<string>> {
  const owners = new Map<string, Set<string>>()
  for (const file of testFiles) {
    const rel = toRepoPath(file, root)
    for (const key of collectMockedModules(file, root, warnings)) {
      const bucket = owners.get(key)
      if (bucket) bucket.add(rel)
      else owners.set(key, new Set([rel]))
    }
  }
  return owners
}

/** 同一个键被多个（去重后的）文件 mock 即冲突。 */
export function findMockConflicts(
  testFiles: string[],
  root = REPO_ROOT,
  warnings: ScanWarning[] = [],
): MockConflict[] {
  const conflicts: MockConflict[] = []
  for (const [module, owners] of collectModuleOwners(testFiles, root, warnings)) {
    if (owners.size > 1) conflicts.push({ module, files: [...owners].sort() })
  }
  return conflicts.sort((a, b) => a.module.localeCompare(b.module))
}

/** 导入方条目：原文件路径 + 可被其它文件引用的模块键（去扩展名后的仓库相对路径）。 */
interface ImporterRef {
  file: string
  fileKey: string
}

/**
 * 建立「模块键 → 导入它的文件」索引（测试文件与生产模块各建一份）。
 *
 * 同时记录导入方自己的模块键（`stripExtension(file)`）：其它文件的 import 不带扩展名，
 * 不归一化就会拿不到「谁能间接触达它」——这正是长链泄漏（A → 生产模块 → 被 mock 模块）
 * 必须用到的那层。
 */
function collectImporterIndex(
  files: string[],
  root: string,
  warnings: ScanWarning[],
): Map<string, ImporterRef[]> {
  const index = new Map<string, ImporterRef[]>()
  for (const file of files) {
    const rel = toRepoPath(file, root)
    const ref: ImporterRef = { file: rel, fileKey: stripExtension(rel) }
    for (const key of collectImportedModules(file, root, warnings)) {
      const bucket = index.get(key)
      if (bucket) bucket.push(ref)
      else index.set(key, [ref])
    }
  }
  return index
}

export interface PotentialLeakReport {
  /** 只被 1 个测试文件 mock 的模块键（已排序） */
  singleMocked: string[]
  /** 其中仍存在「其它测试文件会把假实现当真身」的模块（已排序） */
  leaks: PotentialLeak[]
}

export interface PotentialLeakOptions {
  /** 生产模块源文件；省略时按 root 递归收集（自测夹具可传 [] 跳过） */
  sourceFiles?: string[]
}

/**
 * 找出单文件 mock 的潜在泄漏链（不参与退出码判定）。
 *
 * 两个层次对应真实事故里的两种形状：
 * - 直接层：另一个测试文件 import 被 mock 的模块（拿到的直接是假实现）；
 * - 间接层：另一个测试文件 import 生产模块 P，P import 被 mock 的模块（长链；如
 *   `platform-bot-config.test.ts` ← `slack-bridge.ts` ← `slack-config.ts`）。
 */
export function findPotentialLeaks(
  testFiles: string[],
  root = REPO_ROOT,
  warnings: ScanWarning[] = [],
  options: PotentialLeakOptions = {},
): PotentialLeakReport {
  const owners = collectModuleOwners(testFiles, root, warnings)
  const singleMocked = [...owners.entries()]
    .filter(([, files]) => files.size === 1)
    .map(([module]) => module)
    .sort((a, b) => a.localeCompare(b))
  if (singleMocked.length === 0) return { singleMocked, leaks: [] }

  const testImporters = collectImporterIndex(testFiles, root, warnings)
  const sourceFiles = options.sourceFiles ?? findSourceFiles(root, root, warnings)
  const productionImporters = collectImporterIndex(sourceFiles, root, warnings)

  const leaks: PotentialLeak[] = []
  for (const module of singleMocked) {
    const mocker = [...(owners.get(module) ?? [])][0]!
    const directImporters = (testImporters.get(module) ?? [])
      .map((ref) => ref.file)
      .filter((file) => file !== mocker)
      .sort()

    const indirect = new Map<string, string>()
    for (const via of productionImporters.get(module) ?? []) {
      for (const importer of testImporters.get(via.fileKey) ?? []) {
        if (importer.file === mocker || directImporters.includes(importer.file)) continue
        if (!indirect.has(importer.file)) indirect.set(importer.file, via.file)
      }
    }
    const indirectImporters = [...indirect.entries()]
      .map(([file, via]) => ({ file, via }))
      .sort((a, b) => a.file.localeCompare(b.file))

    if (directImporters.length === 0 && indirectImporters.length === 0) continue
    leaks.push({ module, kind: moduleKind(module), mocker, directImporters, indirectImporters })
  }
  return { singleMocked, leaks }
}

/** 直接 import 清单最多列几个（避免单次运行刷屏）。 */
const MAX_DIRECT_LISTED = 6
/** 间接链最多举几个例子。 */
const MAX_INDIRECT_EXAMPLES = 3

const KIND_LABEL: Record<ModuleKind, string> = {
  local: '本地模块',
  'third-party': '第三方包',
  builtin: 'Node 内置模块',
}

/** 把泄漏链渲染成可直接输出到 stderr 的告警行；无泄漏时返回空数组。 */
export function formatLeakWarningLines(report: PotentialLeakReport): string[] {
  if (report.leaks.length === 0) return []
  const lines: string[] = []
  lines.push(
    `! 单文件 mock 的潜在泄漏链：${report.singleMocked.length} 个模块只被 1 个测试文件 mock，`
    + `其中 ${report.leaks.length} 个仍有测试文件会把它当真身（警告，不影响退出码）`,
  )

  for (const leak of report.leaks) {
    lines.push(`  - ${leak.module}（${KIND_LABEL[leak.kind]}）`)
    lines.push(`    污染源: ${leak.mocker}`)
    if (leak.directImporters.length > 0) {
      const listed = leak.directImporters.slice(0, MAX_DIRECT_LISTED).join('、')
      const rest = leak.directImporters.length - MAX_DIRECT_LISTED
      lines.push(`    直接 import 真身: ${leak.directImporters.length} 个测试文件 —— ${listed}${rest > 0 ? ` …（其余 ${rest} 个省略）` : ''}`)
    }
    if (leak.indirectImporters.length > 0) {
      const examples = leak.indirectImporters
        .slice(0, MAX_INDIRECT_EXAMPLES)
        .map((item) => `${item.file} → ${item.via}`)
        .join('、')
      lines.push(`    间接（经生产模块）: ${leak.indirectImporters.length} 个测试文件，例：${examples}`)
    }
    lines.push(
      '    建议: 优先让 mock 方改用真实模块 + 临时 HOME 隔离；确实需要替身时收口到 test-support/ 单点 helper'
      + '（行为句柄 + 每例复位），不要直接 mock.module。',
    )
  }

  const quiet = report.singleMocked.length - report.leaks.length
  if (quiet > 0) {
    lines.push(`  （另有 ${quiet} 个模块的 mock 方是该模块唯一的测试消费方，暂无可触达的受害文件）`)
  }
  return lines
}

/** 读取 baseline；文件不存在视作空 baseline，损坏则抛错（由调用方按内部错误退出）。 */
export function loadBaseline(path = BASELINE_PATH): MockConflictBaseline {
  if (!existsSync(path)) return { conflicts: {} }
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf-8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`baseline 格式非法（应为对象）: ${path}`)
  }
  const conflicts = (parsed as MockConflictBaseline).conflicts
  if (!conflicts || typeof conflicts !== 'object' || Array.isArray(conflicts)) {
    throw new Error(`baseline 缺少 conflicts 对象: ${path}`)
  }
  for (const [module, files] of Object.entries(conflicts)) {
    if (!Array.isArray(files) || files.some((file) => typeof file !== 'string')) {
      throw new Error(`baseline 条目 ${module} 不是字符串数组: ${path}`)
    }
  }
  return { _note: (parsed as MockConflictBaseline)._note, conflicts }
}

/**
 * 按 baseline 判定哪些冲突是新增的。
 *
 * 语义是「baseline 里的文件集合必须覆盖当前文件集合」：给已 baseline 的模块再新增一个
 * mock 文件仍会失败，否则 baseline 会随时间变成「这个模块随便 mock」的免死金牌。
 */
export function evaluateAgainstBaseline(
  conflicts: MockConflict[],
  baseline: MockConflictBaseline,
): BaselineEvaluation {
  const newConflicts: MockConflict[] = []
  const covered: MockConflict[] = []
  const currentModules = new Set<string>()

  for (const conflict of conflicts) {
    currentModules.add(conflict.module)
    const accepted = new Set(baseline.conflicts[conflict.module] ?? [])
    const allAccepted = accepted.size > 0 && conflict.files.every((file) => accepted.has(file))
    if (allAccepted) covered.push(conflict)
    else newConflicts.push(conflict)
  }

  const staleEntries: string[] = []
  for (const [module, files] of Object.entries(baseline.conflicts)) {
    if (!currentModules.has(module)) {
      staleEntries.push(`${module}（已无冲突）`)
      continue
    }
    const current = new Set(conflicts.find((conflict) => conflict.module === module)?.files ?? [])
    const removed = files.filter((file) => !current.has(file))
    if (removed.length > 0) staleEntries.push(`${module}（这些文件已不再 mock: ${removed.join(', ')}）`)
  }

  return { newConflicts, covered, staleEntries }
}

/** baseline JSON 文本：键与文件都排序，保证可复现的 diff。 */
export function formatBaseline(conflicts: MockConflict[], note: string): string {
  const conflictsObject: Record<string, string[]> = {}
  for (const conflict of [...conflicts].sort((a, b) => a.module.localeCompare(b.module))) {
    conflictsObject[conflict.module] = [...conflict.files].sort()
  }
  return `${JSON.stringify({ _note: note, conflicts: conflictsObject }, null, 2)}\n`
}

function printWarnings(warnings: ScanWarning[], log: (message: string) => void = console.warn): void {
  if (warnings.length === 0) return
  log(`! ${warnings.length} 个扫描告警（不影响结论）：`)
  for (const warning of warnings) log(`  - ${warning.path}: ${warning.reason}`)
}

export interface MainOptions {
  /** 被扫描的根目录，测试用临时夹具替换 */
  root?: string
  /** baseline 文件路径，测试用临时夹具替换 */
  baselinePath?: string
  /** 输出端口，测试可静音 */
  log?: (message: string) => void
  logError?: (message: string) => void
  /** 生产模块源文件；省略时递归收集。自测夹具只需测试文件时传 []。 */
  sourceFiles?: string[]
}

/** 主流程；返回值即退出码（0 无新增冲突 / 1 新增冲突；抛错由调用方映射为 2）。 */
export function main(argv: string[], options: MainOptions = {}): number {
  const root = options.root ?? REPO_ROOT
  const baselinePath = options.baselinePath ?? BASELINE_PATH
  const log = options.log ?? console.log
  const logError = options.logError ?? console.error
  const logWarn = options.logError ?? console.warn
  const wantBaseline = argv.includes('--print-baseline')
  const warnings: ScanWarning[] = []
  const testFiles = findTestFiles(root, root, warnings)
  const conflicts = findMockConflicts(testFiles, root, warnings)
  printWarnings(warnings, logWarn)

  if (wantBaseline) {
    const note = 'mock.module 既有跨文件冲突 baseline：这些模块已被多个测试文件 mock，属待治理债务（优先改成参数注入或合并到同一文件）。新增文件 mock 这些模块仍会失败，禁止直接把新条目塞进来。'
    process.stdout.write(formatBaseline(conflicts, note))
    return 0
  }

  // 警告级检查：单文件 mock 的潜在泄漏链。只写 stderr，不影响退出码（存量多少取决于加载顺序，
  // 不适合当硬门禁）；--print-baseline 的 stdout 要保持纯 JSON，故放在它之后。
  const leakReport = findPotentialLeaks(testFiles, root, warnings, { sourceFiles: options.sourceFiles })
  for (const line of formatLeakWarningLines(leakReport)) logWarn(line)

  const baseline = loadBaseline(baselinePath)
  const { newConflicts, covered, staleEntries } = evaluateAgainstBaseline(conflicts, baseline)

  if (covered.length > 0) {
    logWarn(`! ${covered.length} 个既有冲突在 baseline 内（待治理，详见 scripts/mock-module-conflicts-baseline.json）：`)
    for (const conflict of covered) logWarn(`  - ${conflict.module}（${conflict.files.length} 个文件）`)
  }
  if (staleEntries.length > 0) {
    logWarn('! baseline 有可收缩条目（不影响退出码，建议清理）：')
    for (const entry of staleEntries) logWarn(`  - ${entry}`)
  }

  if (newConflicts.length === 0) {
    log(`✓ 无新增 mock.module 跨文件冲突（扫描 ${testFiles.length} 个测试文件）`)
    return 0
  }

  logError(`✗ 发现 ${newConflicts.length} 个新增 mock.module 跨文件冲突：\n`)
  for (const conflict of newConflicts) {
    logError(`  ${conflict.module}:`)
    for (const file of conflict.files) logError(`    - ${file}`)
  }
  logError('\n提示：同一模块被多个测试文件 mock.module 时，后注册的 mock 会覆盖先注册的，')
  logError('导致全量跑失败、单跑通过。修复方式：参数注入、合并到同一文件、或在 preload 中做进程级隔离。')
  return 1
}

if (import.meta.main) {
  try {
    process.exit(main(process.argv.slice(2)))
  } catch (error) {
    // 扫描/解析失败必须与「发现冲突」区分：退出码 2 表示工具自身出错。
    console.error('✗ mock.module 冲突检查脚本内部错误：', error)
    process.exit(2)
  }
}
