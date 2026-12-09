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
 * 用法：
 *   bun scripts/check-mock-module-conflicts.ts                    # 检查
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
 * 递归收集测试文件。
 *
 * 目录项按 dirent 判断类型，符号链接再 statSync 跟随；跟随失败的悬空链接只记 warning 跳过，
 * 不让 ENOENT 直接终止扫描（否则工具崩溃会被误当成「发现冲突」）。
 */
export function findTestFiles(dir: string, root = REPO_ROOT, warnings: ScanWarning[] = []): string[] {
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

    if (isDirectory) results.push(...findTestFiles(full, root, warnings))
    else if (isFile && TEST_FILE_PATTERN.test(entry.name)) results.push(full)
  }
  return results
}

/** 提取单个测试文件里的 mock.module 模块键（同文件内去重）。 */
export function collectMockedModules(file: string, root = REPO_ROOT, warnings: ScanWarning[] = []): string[] {
  let content: string
  try {
    content = readFileSync(file, 'utf-8')
  } catch (error) {
    warnings.push({ path: toRepoPath(file, root), reason: `无法读取文件: ${(error as Error).message}` })
    return []
  }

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
