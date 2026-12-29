import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import {
  buildJsBundleArgs,
  buildLauncherArgs,
  launcherFileName,
  resolveCliBuildPaths,
} from './build-cli'

const electronDir = resolve(import.meta.dir, '..')
const normalizeSlashes = (value: string): string => value.replace(/\\/g, '/')
const repoRoot = resolve(electronDir, '../..')
const builderConfigPath = resolve(electronDir, 'electron-builder.yml')
const launcherSourcePath = resolve(electronDir, 'scripts/cli-launcher/launcher.rs')

/** 去掉 YAML 行注释后的有效配置行，避免把约束说明注释本身当成配置。 */
function effectiveYamlLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+#.*$/, '').trimEnd())
    .filter((line) => line.trim().length > 0 && !line.trimStart().startsWith('#'))
}

describe('proma CLI 构建路径与参数', () => {
  test('Windows 产出 proma-cli.mjs + proma.exe，POSIX 产出 proma-cli.mjs + proma', () => {
    const win = resolveCliBuildPaths('C:/repo/apps/electron', 'win32')
    expect(normalizeSlashes(win.outDir).endsWith('resources/bin')).toBe(true)
    expect(basename(win.jsBundleOut)).toBe('proma-cli.mjs')
    expect(basename(win.launcherOut)).toBe('proma.exe')
    expect(normalizeSlashes(win.cliEntry).endsWith('apps/cli/src/index.ts')).toBe(true)

    for (const platform of ['darwin', 'linux'] as const) {
      const posix = resolveCliBuildPaths('/repo/apps/electron', platform)
      expect(basename(posix.jsBundleOut)).toBe('proma-cli.mjs')
      expect(basename(posix.launcherOut)).toBe('proma')
      expect(launcherFileName(platform)).toBe('proma')
    }
  })

  test('真实仓库路径下 CLI 入口与 launcher 源码都存在', () => {
    const paths = resolveCliBuildPaths(electronDir)
    expect(existsSync(paths.cliEntry)).toBe(true)
    expect(existsSync(paths.launcherSource)).toBe(true)
    expect(paths.launcherSource).toBe(launcherSourcePath)
  })

  test('JS bundle 使用 bun build --target=node --format=esm，不 compile 也不 minify', () => {
    const args = buildJsBundleArgs('/repo/apps/cli/src/index.ts', '/repo/out/proma-cli.mjs')
    expect(args[0]).toBe('build')
    expect(args).toContain('/repo/apps/cli/src/index.ts')
    expect(args).toContain('--target=node')
    expect(args).toContain('--format=esm')
    expect(args).toContain('--outfile=/repo/out/proma-cli.mjs')
    expect(args).not.toContain('--compile')
    expect(args).not.toContain('--minify')
  })

  test('launcher 由 rustc 以仅 std 方式编译；Windows 额外关闭 MSVC 的 .pdb 产出', () => {
    const source = '/repo/apps/electron/scripts/cli-launcher/launcher.rs'
    const winArgs = buildLauncherArgs(source, '/repo/out/proma.exe', 'win32')
    expect(winArgs).toContain('--edition=2021')
    expect(winArgs).toContain('-O')
    expect(winArgs).toContain('strip=symbols')
    expect(winArgs).toContain('panic=abort')
    expect(winArgs).toContain('link-arg=/DEBUG:NONE')
    expect(winArgs.slice(-3)).toEqual(['-o', '/repo/out/proma.exe', source])

    const linuxArgs = buildLauncherArgs(source, '/repo/out/proma', 'linux')
    expect(linuxArgs).not.toContain('link-arg=/DEBUG:NONE')
    expect(linuxArgs[linuxArgs.indexOf('-o') + 1]).toBe('/repo/out/proma')
  })
})

describe('原生 launcher 契约', () => {
  test('只依赖 Rust 标准库，注入 ELECTRON_RUN_AS_NODE 并透传参数与退出码', () => {
    const source = readFileSync(launcherSourcePath, 'utf8')
    expect(source).not.toContain('extern crate')
    expect(source).toContain('use std::env;')
    expect(source).toContain('const RUN_AS_NODE_ENV: &str = "ELECTRON_RUN_AS_NODE";')
    expect(source).toContain('command.env(RUN_AS_NODE_ENV, "1");')
    expect(source).toContain('const SCRIPT_FILE_NAME: &str = "proma-cli.mjs";')
    expect(source).toContain('env::args_os().skip(1)')
    expect(source).toContain('std::process::exit(exit_code(status))')
  })

  test('按三平台安装布局定位 Electron 主程序，并解引用符号链接', () => {
    const source = readFileSync(launcherSourcePath, 'utf8')
    expect(source).toContain('install_dir.join("Proma.exe")')
    expect(source).toContain('install_dir.join("MacOS").join("Proma")')
    expect(source).toContain('install_dir.join("proma"), install_dir.join("Proma")')
    expect(source).toContain('bin_dir.join(SCRIPT_FILE_NAME)')
    expect(source).toContain('fs::canonicalize')
  })
})

describe('打包与发布配置契约', () => {
  test('electron-builder 打包 resources/bin 且 mac 签名清单包含 POSIX launcher', () => {
    const raw = readFileSync(builderConfigPath, 'utf8')
    const effective = effectiveYamlLines(raw).join('\n')
    expect(effective).toContain('- from: resources/bin')
    expect(effective).toContain('to: bin')
    expect(effective).toMatch(/binaries:\n(?:\s+- .+\n)*\s+- resources\/bin\/proma\b/)
  })

  test('禁止关闭 Electron RunAsNode fuse，且不显式配置 electronFuses', () => {
    const raw = readFileSync(builderConfigPath, 'utf8')
    const effective = effectiveYamlLines(raw).join('\n')
    expect(effective).not.toContain('electronFuses')
    expect(effective).not.toContain('runAsNode')
    expect(raw).toContain('RunAsNode')
    expect(raw).toContain('ELECTRON_RUN_AS_NODE=1')
  })

  test('build:cli 脚本名与发布工作流的 Rust 工具链步骤保持就位', () => {
    const pkg = JSON.parse(readFileSync(resolve(electronDir, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>
    }
    expect(pkg.scripts['build:cli']).toBe('bun run scripts/build-cli.ts')

    const workflow = readFileSync(resolve(repoRoot, '.github/workflows/release.yml'), 'utf8')
    expect(workflow.split('dtolnay/rust-toolchain@stable').length - 1).toBeGreaterThanOrEqual(4)

    const distScript = readFileSync(resolve(electronDir, 'scripts/dist.ts'), 'utf8')
    expect(distScript).not.toContain('bun --compile')
  })

  test('build:headless 打包 Headless Daemon 入口、复用 build:main 的 external 并进入 build 链', () => {
    const pkg = JSON.parse(readFileSync(resolve(electronDir, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>
    }
    const headlessScript = pkg.scripts['build:headless'] ?? ''
    expect(headlessScript.length).toBeGreaterThan(0)
    expect(headlessScript).toContain('src/headless/proma-daemon.ts')
    expect(headlessScript).toContain('--bundle')
    expect(headlessScript).toContain('--platform=node')
    expect(headlessScript).toContain('--format=cjs')
    expect(headlessScript).toContain('--outfile=dist/proma-daemon.cjs')

    const mainScript = pkg.scripts['build:main'] ?? ''
    const mainExternals = mainScript.match(/--external:\S+/g) ?? []
    expect(mainExternals.length).toBeGreaterThan(0)
    for (const external of mainExternals) {
      expect(headlessScript).toContain(external)
    }

    const buildScript = pkg.scripts['build'] ?? ''
    const headlessIndex = buildScript.indexOf('bun run build:headless')
    const resourcesIndex = buildScript.indexOf('bun run build:resources')
    expect(headlessIndex).toBeGreaterThan(-1)
    expect(resourcesIndex).toBeGreaterThan(headlessIndex)
  })

  test('文档不再声明 resources/bin 是 115MB 自包含二进制', () => {
    const doc = readFileSync(resolve(repoRoot, 'docs/closed-source-parity.md'), 'utf8')
    expect(doc).toContain('proma-cli.mjs')
    expect(doc).toContain('ELECTRON_RUN_AS_NODE=1')
    expect(doc).not.toContain('`resources/bin/proma.exe` 115MB、')
  })
})
