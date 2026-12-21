#!/usr/bin/env bun
/**
 * 构建 proma CLI 的打包产物（resources/bin/），随桌面安装包分发。
 *
 * 设计（见 docs/closed-source-parity.md 与 T-25 spike）：
 * - `proma-cli.mjs`：用 `bun build --target=node --format=esm`（不 minify）把
 *   apps/cli 连同其 workspace 依赖（@proma/session-core / @proma/shared）打成
 *   单个自包含 ESM 脚本；CLI 代码不含任何 Bun 专有 API，Node 24（Electron 内置）
 *   可直接运行。保留未压缩形态以保留可读堆栈。
 * - 原生 launcher（Win `proma.exe` / POSIX `proma`）：由
 *   `scripts/cli-launcher/launcher.rs` 用 rustc（仅 std）编译，负责定位安装目录内的
 *   Electron 主程序并以 `ELECTRON_RUN_AS_NODE=1` 运行同目录的 `proma-cli.mjs`，
 *   原样透传参数、继承 stdio、透传退出码。它替代原先每平台约 110 MiB 的
 *   `bun build --compile` 二进制，同时保留真实的 PE/ELF/Mach-O 可执行入口
 *   （WSL bash 直接 exec `PROMA_CLI` 的合约依赖真实可执行文件）。
 * - 输出到 apps/electron/resources/bin/，由 electron-builder 经 extraResources
 *   打进 process.resourcesPath/bin/，运行时由主进程注入 PROMA_CLI 暴露给 skill。
 * - 本机架构编译：CI 每个 runner 即目标平台，各自产出宿主架构产物，无需交叉编译。
 *
 * 在 electron app 的 build 链中调用（见 package.json build:cli）。
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, statSync, unlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'

const color = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  cyan: '\x1b[36m',
}

export interface CliBuildPaths {
  electronDir: string
  repoRoot: string
  cliEntry: string
  outDir: string
  jsBundleOut: string
  launcherOut: string
  launcherSource: string
}

/** 解析全部输入/输出路径；参数化 electron 目录与目标平台便于测试。 */
export function resolveCliBuildPaths(
  electronDir: string,
  platform: NodeJS.Platform = process.platform,
): CliBuildPaths {
  const repoRoot = resolve(electronDir, '../..')
  const outDir = join(electronDir, 'resources/bin')
  return {
    electronDir,
    repoRoot,
    cliEntry: join(repoRoot, 'apps/cli/src/index.ts'),
    outDir,
    jsBundleOut: join(outDir, 'proma-cli.mjs'),
    launcherOut: join(outDir, launcherFileName(platform)),
    launcherSource: join(electronDir, 'scripts/cli-launcher/launcher.rs'),
  }
}

/** launcher 产物文件名：Windows 为 `proma.exe`，其余平台为 `proma`，与 getBundledCliPath 合约一致。 */
export function launcherFileName(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'proma.exe' : 'proma'
}

/** `bun build` 参数：Node 目标 ESM 单文件，不 minify，不做 `--compile`。 */
export function buildJsBundleArgs(cliEntry: string, outFile: string): string[] {
  return ['build', cliEntry, '--target=node', '--format=esm', `--outfile=${outFile}`]
}

/**
 * `rustc` 参数：仅 std 的单文件 launcher，优化体积并剥离符号。
 * Windows 额外传 `/DEBUG:NONE`，避免 MSVC 链接器在产物旁生成会被 extraResources 打进包的 `.pdb`。
 */
export function buildLauncherArgs(
  launcherSource: string,
  outFile: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const args = ['--edition=2021', '-O', '-C', 'strip=symbols', '-C', 'panic=abort']
  if (platform === 'win32') args.push('-C', 'link-arg=/DEBUG:NONE')
  args.push('-o', outFile, launcherSource)
  return args
}

function fail(msg: string): never {
  console.error(`${color.red}${color.bold}[build:cli] ${msg}${color.reset}`)
  process.exit(1)
}

function describeSpawnError(error: NodeJS.ErrnoException): string {
  if (error.code === 'ENOENT') return '找不到可执行文件（ENOENT）'
  return error.message
}

function main(): void {
  const paths = resolveCliBuildPaths(resolve(import.meta.dir, '..'))
  const { cliEntry, outDir, jsBundleOut, launcherOut, launcherSource, repoRoot } = paths

  if (!existsSync(cliEntry)) fail(`找不到 CLI 入口: ${cliEntry}`)
  if (!existsSync(launcherSource)) fail(`找不到 launcher 源码: ${launcherSource}`)

  mkdirSync(outDir, { recursive: true })

  // ── 1. JS bundle：apps/cli + workspace 依赖 → 单文件 ESM ──
  console.log(`${color.cyan}[build:cli]${color.reset} 打包 proma CLI → ${color.dim}${jsBundleOut}${color.reset}`)
  const bundleStarted = Date.now()
  const bundleResult = spawnSync('bun', buildJsBundleArgs(cliEntry, jsBundleOut), {
    cwd: repoRoot,
    stdio: 'inherit',
  })
  if (bundleResult.error) {
    fail(`无法启动 bun: ${describeSpawnError(bundleResult.error as NodeJS.ErrnoException)}`)
  }
  if (bundleResult.status !== 0) {
    fail(`bun build 失败（exit ${bundleResult.status}）`)
  }
  if (!existsSync(jsBundleOut)) {
    fail(`bun build 完成但未产出 JS bundle: ${jsBundleOut}`)
  }

  // ── 2. 原生 launcher：rustc 编译 scripts/cli-launcher/launcher.rs ──
  console.log(`${color.cyan}[build:cli]${color.reset} 编译原生 launcher → ${color.dim}${launcherOut}${color.reset}`)
  const launcherStarted = Date.now()
  const launcherResult = spawnSync('rustc', buildLauncherArgs(launcherSource, launcherOut, process.platform), {
    cwd: resolve(launcherSource, '..'),
    stdio: 'inherit',
  })
  if (launcherResult.error) {
    const err = launcherResult.error as NodeJS.ErrnoException
    if (err.code === 'ENOENT') {
      fail('找不到 rustc；构建 proma CLI launcher 需要 Rust 工具链（stable），请安装 rustup 或检查 CI 的 Rust 安装步骤')
    }
    fail(`无法启动 rustc: ${err.message}`)
  }
  if (launcherResult.status !== 0) {
    fail(`rustc 编译 launcher 失败（exit ${launcherResult.status}）`)
  }
  if (!existsSync(launcherOut)) {
    fail(`rustc 完成但未产出 launcher: ${launcherOut}`)
  }
  if (process.platform === 'win32') {
    // 清理旧版/异常构建残留的符号文件，避免被打包进 extraResources。
    const pdbOut = launcherOut.replace(/\.exe$/i, '.pdb')
    if (existsSync(pdbOut)) {
      try {
        unlinkSync(pdbOut)
      } catch {
        console.warn(`${color.yellow}[build:cli] 无法删除残留符号文件: ${pdbOut}${color.reset}`)
      }
    }
  } else {
    chmodSync(launcherOut, 0o755)
  }

  const jsKb = (statSync(jsBundleOut).size / 1024).toFixed(1)
  const launcherKb = (statSync(launcherOut).size / 1024).toFixed(1)
  const bundleElapsed = ((Date.now() - bundleStarted) / 1000).toFixed(1)
  const launcherElapsed = ((Date.now() - launcherStarted) / 1000).toFixed(1)
  console.log(
    `${color.green}${color.bold}[build:cli] ✓${color.reset} proma-cli.mjs (${jsKb}KB, ${bundleElapsed}s) + ${launcherFileName()} (${launcherKb}KB, ${launcherElapsed}s)`,
  )
}

if (import.meta.main) {
  main()
}
