/**
 * 上游漂移检查：把 `UPSTREAM.json` 的 `integrity` 登记与工作树实际内容对齐。
 *
 * 为什么需要它：本包托管上游 pi-live-compact 的算法层，允许存在**已登记**的 Proma
 * 补丁（当前为 PORTING.md #43：`src/plan.ts`、`src/select.ts`），但任何未登记的改动
 * 都会让「设置页同步上游」的语义失真——同步只替换算法四件，手改会在下次同步被覆盖。
 * 因此这里把「上游 pinned 内容」与「Proma 当前内容」都写成 sha256 基线：
 *
 * - `status: "identical"`：当前文件与 pinned 上游逐字节一致；
 * - `status: "import-paths"`：只把上游的 `"../extensions/<name>.ts"` 导入改写成
 *   `"../src/<name>.ts"`（测试随包落到 `src/` 的路径本地化），把这条改写逆转回来后
 *   必须与 pinned 上游逐字节一致；
 * - `status: "proma-patch"`：显式补丁，必须带 `portingRefs` 指向 PORTING.md 台账行。
 *
 * 默认完全离线：只重算当前文件 hash，并与登记值比对。同步流程拿到上游文件后，可用
 * `--upstream <dir>` 再校验一次 pinned upstream hash（本脚本不联网，也不引入网络依赖）。
 *
 * 用法：
 *   bun run check:live-compact-upstream                       # 离线校验当前文件
 *   bun run check:live-compact-upstream --upstream <目录>      # 追加校验上游 pinned 文件
 *   bun packages/live-compact/scripts/check-upstream-drift.ts --upstream <目录>
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 受管文件的登记状态。 */
export const INTEGRITY_STATUSES = ['identical', 'import-paths', 'proma-patch'] as const

/** 受管文件的登记状态。 */
export type IntegrityStatus = (typeof INTEGRITY_STATUSES)[number]

/** 单个受管文件的溯源与哈希登记。 */
export interface UpstreamIntegrityFile {
  /** 上游仓库内的相对路径（如 `extensions/plan.ts`）。 */
  upstreamPath: string
  /** pinned 上游该文件的 sha256（十六进制小写）。 */
  upstreamSha256: string
  /** Proma 当前该文件的 sha256（十六进制小写）。 */
  currentSha256: string
  /** 当前文件相对 pinned 上游的关系。 */
  status: IntegrityStatus
  /** 对应 PORTING.md 台账行（`#43` 形式）；`proma-patch` 必填。 */
  portingRefs: string[]
  /** 可选说明（只给人和台账看，不参与判定）。 */
  note?: string
}

/** `UPSTREAM.json` 的 `integrity` 段。 */
export interface UpstreamIntegrity {
  algorithm: 'sha256'
  /** hash 证据来源（人工核对用，不参与判定）。 */
  evidence: string[]
  /** 受管相对路径 → 登记。 */
  files: Record<string, UpstreamIntegrityFile>
}

/** `UPSTREAM.json` 中本脚本消费的字段。 */
export interface UpstreamManifest {
  name: string
  repo: string
  commit: string
  version: string
  files: string[]
  integrity: UpstreamIntegrity
}

/** 一条漂移问题。 */
export interface DriftIssue {
  /** 出问题的受管文件；结构与台账级问题用 `-`。 */
  file: string
  message: string
  hint?: string
}

/** 一次检查的结果。 */
export interface DriftReport {
  ok: boolean
  checked: string[]
  issues: DriftIssue[]
}

/** 检查入参：文件读取注入，便于测试模拟漂移而不动真实文件。 */
export interface DriftCheckInput {
  manifest: UpstreamManifest
  /** PORTING.md 全文，用来校验 `portingRefs` 指向的台账行确实存在。 */
  portingLedger: string
  /** 读当前工作树里的受管文件（相对包根）。 */
  readCurrent: (relativePath: string) => Uint8Array
  /** 读 pinned 上游文件（相对上游仓库根）；省略则跳过上游侧校验。 */
  readUpstream?: (relativePath: string) => Uint8Array
}

/** 这些状态要求「逆本地化后与 pinned 上游逐字节一致」。 */
const UPSTREAM_EQUIVALENT_STATUSES: readonly IntegrityStatus[] = ['identical', 'import-paths']

const SHA256_PATTERN = /^[0-9a-f]{64}$/
const PORTING_REF_PATTERN = /^#\d+$/
const PORTING_ROW_PATTERN = /^\|\s*(\d+)\s*\|/gm

/** 计算 sha256 十六进制小写。 */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * 把 Proma 的导入本地化改写逆转回上游形态：`"../src/plan.ts"` → `"../extensions/plan.ts"`。
 *
 * 只改写被受管文件 basename 命中的说明符，不做其它文本归一化——换行、空白、注释
 * 的差异都不该被这条规则掩盖，否则「只改了 import」这个结论就不再可信。
 */
export function restoreUpstreamImports(text: string, moduleName: string): string {
  const localized = `"../src/${moduleName}.ts"`
  const upstream = `"../extensions/${moduleName}.ts"`
  return text.split(localized).join(upstream)
}

/**
 * 从上游路径取出用于导入本地化逆转的模块名：
 * `extensions/plan.ts` → `plan`，`tests/plan.test.ts` → `plan`（测试文件导入的是被它测的算法件）。
 */
function moduleNameOf(upstreamPath: string): string {
  const base = upstreamPath.slice(upstreamPath.lastIndexOf('/') + 1)
  const withoutExtension = base.endsWith('.ts') ? base.slice(0, -3) : base
  return withoutExtension.endsWith('.test') ? withoutExtension.slice(0, -'.test'.length) : withoutExtension
}

/** 解析 PORTING.md 里出现过的台账编号。 */
export function collectPortingRowIds(portingLedger: string): Set<string> {
  const ids = new Set<string>()
  for (const match of portingLedger.matchAll(PORTING_ROW_PATTERN)) {
    const id = match[1]
    if (id !== undefined) ids.add(`#${id}`)
  }
  return ids
}

/** 结构校验：字段缺失或格式不对属于「登记本身坏了」，要单独报出来。 */
function validateEntry(
  file: string,
  entry: UpstreamIntegrityFile | undefined,
  portingIds: Set<string>,
): DriftIssue[] {
  if (!entry) {
    return [
      {
        file,
        message: 'UPSTREAM.json 的 integrity.files 缺少该受管文件的登记',
        hint: '补上 upstreamPath / upstreamSha256 / currentSha256 / status / portingRefs；未登记的文件不允许存在。',
      },
    ]
  }

  const issues: DriftIssue[] = []
  if (typeof entry.upstreamPath !== 'string' || entry.upstreamPath.length === 0) {
    issues.push({ file, message: '登记缺少 upstreamPath（上游仓库内的相对路径）' })
  }
  for (const key of ['upstreamSha256', 'currentSha256'] as const) {
    if (!SHA256_PATTERN.test(entry[key] ?? '')) {
      issues.push({ file, message: `登记的 ${key} 不是 64 位十六进制 sha256` })
    }
  }
  if (!INTEGRITY_STATUSES.includes(entry.status)) {
    issues.push({
      file,
      message: `登记的 status 非法：${String(entry.status)}`,
      hint: `只允许 ${INTEGRITY_STATUSES.join(' / ')}。`,
    })
  }
  if (!Array.isArray(entry.portingRefs)) {
    issues.push({ file, message: '登记的 portingRefs 必须是数组' })
  } else {
    for (const ref of entry.portingRefs) {
      if (!PORTING_REF_PATTERN.test(ref)) {
        issues.push({ file, message: `portingRefs 里的 ${JSON.stringify(ref)} 不是 #<编号> 形式` })
        continue
      }
      if (!portingIds.has(ref)) {
        issues.push({
          file,
          message: `portingRefs 引用了 PORTING.md 不存在的台账行 ${ref}`,
          hint: '先在 PORTING.md 补台账行，再在 UPSTREAM.json 引用它。',
        })
      }
    }
    if (entry.status === 'proma-patch' && entry.portingRefs.length === 0) {
      issues.push({
        file,
        message: 'status 为 proma-patch 但 portingRefs 为空',
        hint: 'Proma 补丁必须在 PORTING.md 有台账行（当前算法补丁为 #43）。',
      })
    }
  }
  return issues
}

/** 核心校验：不改文件、不联网，只按登记重算并比对。 */
export function checkUpstreamDrift(input: DriftCheckInput): DriftReport {
  const { manifest, portingLedger, readCurrent, readUpstream } = input
  const issues: DriftIssue[] = []
  const checked: string[] = []

  if (manifest.integrity?.algorithm !== 'sha256') {
    issues.push({
      file: '-',
      message: 'UPSTREAM.json 的 integrity.algorithm 必须是 sha256',
    })
  }

  const managed = Array.isArray(manifest.files) ? manifest.files : []
  const registered = manifest.integrity?.files ?? {}
  const portingIds = collectPortingRowIds(portingLedger)

  for (const file of managed) {
    const entry = registered[file]
    issues.push(...validateEntry(file, entry, portingIds))
    if (!entry) continue

    checked.push(file)
    let currentBytes: Uint8Array
    try {
      currentBytes = readCurrent(file)
    } catch (error) {
      issues.push({
        file,
        message: `读取当前文件失败：${error instanceof Error ? error.message : String(error)}`,
        hint: '受管文件必须存在；删除文件也要同步删除 UPSTREAM.json 的登记。',
      })
      continue
    }

    const currentHash = sha256Hex(currentBytes)
    if (currentHash !== entry.currentSha256) {
      issues.push({
        file,
        message: `current sha256 与登记不一致（登记 ${entry.currentSha256.slice(0, 12)}…，实际 ${currentHash.slice(0, 12)}…）`,
        hint: `若这是有意改动：更新 UPSTREAM.json 的 integrity.files["${file}"]（currentSha256，必要时 status 与 portingRefs），并在 PORTING.md 登记理由；否则还原该文件。`,
      })
    }

    if (UPSTREAM_EQUIVALENT_STATUSES.includes(entry.status)) {
      const restoredHash = sha256Hex(
        new TextEncoder().encode(
          restoreUpstreamImports(new TextDecoder().decode(currentBytes), moduleNameOf(entry.upstreamPath)),
        ),
      )
      if (restoredHash !== entry.upstreamSha256) {
        issues.push({
          file,
          message: `声明 status=${entry.status}，但逆转导入本地化后与 pinned 上游不一致（pinned ${entry.upstreamSha256.slice(0, 12)}…，实际 ${restoredHash.slice(0, 12)}…）`,
          hint: '确认改动是本地化改写（import-paths），还是真的改了算法（应登记为 proma-patch 并补 PORTING.md 台账）。',
        })
      }
      if (entry.status === 'identical' && currentHash !== entry.upstreamSha256) {
        issues.push({
          file,
          message: 'status=identical 但当前文件 sha256 与 pinned 上游不相同',
          hint: '逐字节一致的声明必须成立；有改写请登记为 import-paths 或 proma-patch。',
        })
      }
    }

    if (readUpstream) {
      let upstreamBytes: Uint8Array
      try {
        upstreamBytes = readUpstream(entry.upstreamPath)
      } catch (error) {
        issues.push({
          file,
          message: `读取上游文件 ${entry.upstreamPath} 失败：${error instanceof Error ? error.message : String(error)}`,
          hint: `确认 --upstream 指向 pi-live-compact ${manifest.commit.slice(0, 7)} 的检出目录。`,
        })
        continue
      }
      const upstreamHash = sha256Hex(upstreamBytes)
      if (upstreamHash !== entry.upstreamSha256) {
        issues.push({
          file,
          message: `上游 ${entry.upstreamPath} 的 sha256 与 pinned 登记不一致（登记 ${entry.upstreamSha256.slice(0, 12)}…，实际 ${upstreamHash.slice(0, 12)}…）`,
          hint: '上游来源不是 UPSTREAM.json 记录的 commit，或本地登记被改坏了；不要用当前文件反填上游 hash。',
        })
      }
    }
  }

  for (const file of Object.keys(registered)) {
    if (!managed.includes(file)) {
      issues.push({
        file,
        message: 'integrity.files 登记了 files 列表之外的路径',
        hint: '受管集合以 UPSTREAM.json 的 files 为准；要么把它加进 files，要么删掉这条登记。',
      })
    }
  }

  return { ok: issues.length === 0, checked, issues }
}

/** CLI 依赖注入（测试用）。 */
export interface DriftCliOptions {
  /** 包根（含 UPSTREAM.json / PORTING.md / src / tests）。 */
  packageRoot?: string
  /** 上游检出根（含 extensions/ 与 tests/）。 */
  upstreamRoot?: string
  stdout?: (line: string) => void
  stderr?: (line: string) => void
  readFile?: (absolutePath: string) => Uint8Array
}

const CLI_USAGE = '用法：bun run check:live-compact-upstream [--upstream <pi-live-compact 检出目录>]'

/** 默认包根：脚本位于 `<package>/scripts/`。 */
export function defaultPackageRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..')
}

function readText(read: (absolutePath: string) => Uint8Array, absolutePath: string): string {
  return new TextDecoder().decode(read(absolutePath))
}

/** 执行一次 CLI 检查并返回退出码：0 通过，1 有漂移，2 用法/环境错误。 */
export async function runDriftCheckCli(argv: readonly string[], options: DriftCliOptions = {}): Promise<number> {
  const stdout = options.stdout ?? ((line: string) => console.log(line))
  const stderr = options.stderr ?? ((line: string) => console.error(line))
  const read = options.readFile ?? ((absolutePath: string) => readFileSync(absolutePath))

  let upstreamRoot = options.upstreamRoot
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--upstream') {
      const value = argv[index + 1]
      if (!value) {
        stderr(`缺少 --upstream 的值。${CLI_USAGE}`)
        return 2
      }
      upstreamRoot = value
      index += 1
      continue
    }
    if (arg === '--help' || arg === '-h') {
      stdout(CLI_USAGE)
      return 0
    }
    stderr(`未知参数：${arg}。${CLI_USAGE}`)
    return 2
  }

  const packageRoot = options.packageRoot ?? defaultPackageRoot()
  const manifestPath = join(packageRoot, 'UPSTREAM.json')
  const ledgerPath = join(packageRoot, 'PORTING.md')
  const upstreamBase = upstreamRoot === undefined ? undefined : resolve(upstreamRoot)

  try {
    if (!existsSync(manifestPath)) throw new Error(`找不到 ${manifestPath}`)
    const manifest = JSON.parse(readText(read, manifestPath)) as UpstreamManifest
    const portingLedger = readText(read, ledgerPath)

    if (upstreamBase !== undefined && (!existsSync(upstreamBase) || !statSync(upstreamBase).isDirectory())) {
      stderr(`--upstream 不是目录：${upstreamBase}`)
      return 2
    }

    const report = checkUpstreamDrift({
      manifest,
      portingLedger,
      readCurrent: (relativePath) => read(join(packageRoot, relativePath)),
      readUpstream:
        upstreamBase === undefined
          ? undefined
          : (relativePath) => read(join(upstreamBase, relativePath)),
    })

    stdout(
      `Live Compact 上游漂移检查：${manifest.name}@${manifest.version}（commit ${manifest.commit.slice(0, 7)}），受管 ${report.checked.length} 个文件${upstreamBase === undefined ? '，离线模式' : '，含上游侧校验'}。`,
    )
    for (const file of report.checked) {
      const entry = manifest.integrity.files[file]
      const refs = entry && entry.portingRefs.length > 0 ? ` ${entry.portingRefs.join(' ')}` : ''
      stdout(`  ✓ ${file}（${entry?.status ?? '未登记'}${refs}）`)
    }

    if (report.ok) {
      stdout('通过：当前内容与 UPSTREAM.json 登记一致，未登记的改动会让本检查失败。')
      return 0
    }

    stderr('')
    stderr(`✗ 发现 ${report.issues.length} 处不一致：`)
    for (const issue of report.issues) {
      stderr(`  ${issue.file}：${issue.message}`)
      if (issue.hint) stderr(`    处理：${issue.hint}`)
    }
    return 1
  } catch (error) {
    stderr(`检查无法执行：${error instanceof Error ? error.message : String(error)}`)
    return 2
  }
}

if (import.meta.main) {
  process.exit(await runDriftCheckCli(process.argv.slice(2)))
}
