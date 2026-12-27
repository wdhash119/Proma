/**
 * 读取 apps/electron 与 daemon 业务库内文件源码的测试 helper。
 *
 * M5 起业务模块位于 packages/daemon/src/lib，测试按历史路径 `src/main/lib/...` 读取时
 * 会先查 apps/electron（桌面壳），不存在再回落到 daemon 库，从旧 lib 迁出的测试与
 * 仍留在 apps/electron 的测试共用同一实现。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const repoRoot = join(import.meta.dir, '../../../../..')

/** apps/electron 根目录。 */
export const appRoot = join(repoRoot, 'apps/electron')

/** packages/daemon/src/lib 根目录。 */
const daemonLibRoot = join(repoRoot, 'packages/daemon/src/lib')

/** 解析相对 apps/electron 的路径；旧的 src/main/lib/* 路径在 apps/electron 缺失时回落到 daemon 库。 */
export function resolveAppFile(relativePath: string): string {
  const appPath = join(appRoot, relativePath)
  if (existsSync(appPath)) return appPath
  const legacyPrefix = 'src/main/lib/'
  if (relativePath.startsWith(legacyPrefix)) {
    const daemonPath = join(daemonLibRoot, relativePath.slice(legacyPrefix.length))
    if (existsSync(daemonPath)) return daemonPath
  }
  return appPath
}

/** 读取相对 apps/electron 的文件内容（UTF-8），旧 lib 路径自动回落 daemon 库。 */
export function readAppFile(relativePath: string): string {
  return readFileSync(resolveAppFile(relativePath), 'utf8')
}
