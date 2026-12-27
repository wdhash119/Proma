/**
 * M5 静态边界门禁脚本：防止 Electron 依赖回流到无头核心包或后端业务库。
 *
 * 校验规则：
 * 1. `packages/*` 下禁止出现任何 `from 'electron'` 或 `require('electron')`；
 * 2. `apps/electron/src/main/lib/` 只允许最终桌面壳白名单文件存在（业务模块已迁往
 *    `packages/daemon/src/lib/`），白名单外任何 .ts/.tsx 文件（含测试）直接失败；
 * 3. `apps/electron/src/main/platform/` 下只有 `electron-*.ts` 适配层允许引用 electron，
 *    其余可直接用于 Headless Daemon 的模块必须保持零 Electron 依赖。
 *
 * 用法：
 *   bun scripts/check-daemon-electron-boundary.ts
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const REPO_ROOT = join(import.meta.dir, '..')
const ELECTRON_REF_RE = /(?:from\s+['"]electron['"]|require\(\s*['"]electron['"]\))/

/**
 * M5 后允许留在 apps/electron/src/main/lib 的桌面壳白名单（相对 main/lib/）。
 * 只允许缩减，禁止新增；需要 Electron 能力的新逻辑应写入宿主适配层或改用 HostPlatform。
 */
const DESKTOP_SHELL_FILES = new Set<string>([
  'attachment-service.ts',
  'dock-badge-service.ts',
  'global-shortcut-service.ts',
  'microphone-permission-service.ts',
  'quick-task-window.ts',
  'quick-task-window.test.ts',
  'text-insertion-service.ts',
  'text-output-host.ts',
  'text-output-host.test.ts',
  'text-output-service.ts',
  'updater/auto-updater.ts',
  'updater/updater-ipc.ts',
  'voice-dictation-window.ts',
])

function walkTsFiles(dir: string, out: string[] = [], skipTestSupport = true): string[] {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return out
  }
  for (const name of entries) {
    if (name === 'node_modules' || name === 'dist' || name === '.git') continue
    if (skipTestSupport && name === 'test-support') continue
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) {
      walkTsFiles(full, out, skipTestSupport)
    } else if (/\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name)) {
      out.push(full)
    }
  }
  return out
}

function main(): void {
  const violations: string[] = []

  // 1. 检查 packages/*：零 Electron 红线
  const packagesDir = join(REPO_ROOT, 'packages')
  for (const file of walkTsFiles(packagesDir)) {
    const content = readFileSync(file, 'utf8')
    if (ELECTRON_REF_RE.test(content)) {
      violations.push(`[packages 禁令] ${relative(REPO_ROOT, file)} 不允许引用 electron`)
    }
  }

  // 2. 检查 apps/electron/src/main/lib/*：只允许桌面壳白名单文件存在
  const mainLibDir = join(REPO_ROOT, 'apps', 'electron', 'src', 'main', 'lib')
  let shellHits = 0
  const scanAllFiles = (dir: string): void => {
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const name of entries) {
      if (name === 'node_modules' || name === 'dist' || name === '.git') continue
      const full = join(dir, name)
      const st = statSync(full)
      if (st.isDirectory()) {
        scanAllFiles(full)
        continue
      }
      if (!/\.(ts|tsx)$/.test(name)) continue
      const rel = relative(mainLibDir, full).replace(/\\/g, '/')
      if (!DESKTOP_SHELL_FILES.has(rel)) {
        violations.push(
          `[桌面壳白名单] apps/electron/src/main/lib/${rel} 不在桌面壳白名单内；后端业务模块应迁往 packages/daemon/src/lib`,
        )
        continue
      }
      shellHits += 1
      if (name === 'test-support') continue
    }
  }
  scanAllFiles(mainLibDir)

  // 3. 检查 apps/electron/src/main/platform/*：只有 electron-*.ts 适配层可引用 electron
  const mainPlatformDir = join(REPO_ROOT, 'apps', 'electron', 'src', 'main', 'platform')
  for (const file of walkTsFiles(mainPlatformDir)) {
    const rel = relative(mainPlatformDir, file).replace(/\\/g, '/')
    if (/^electron-[^/]+\.ts$/.test(rel)) continue
    const content = readFileSync(file, 'utf8')
    if (ELECTRON_REF_RE.test(content)) {
      violations.push(
        `[platform 边界] apps/electron/src/main/platform/${rel} 不允许引用 electron（仅 electron-*.ts 适配层允许）`,
      )
    }
  }

  if (violations.length > 0) {
    console.error('Electron 边界门禁校验失败：')
    for (const v of violations) {
      console.error(`  - ${v}`)
    }
    process.exit(1)
  }

  console.log(
    `Electron 边界门禁校验通过：packages/* 零引用；桌面壳白名单 ${shellHits}/${DESKTOP_SHELL_FILES.size} 个文件。`,
  )
}

main()
