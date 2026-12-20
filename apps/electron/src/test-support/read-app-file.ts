/**
 * 读取 apps/electron 内文件源码的测试 helper（T-2 第3批从 16 个测试文件抽取）。
 *
 * 本文件位于 `apps/electron/src/test-support`，`appRoot` 即 `apps/electron` 根目录；
 * main 与 renderer 两侧测试都按相对路径引用，不再各自定义 `appRoot` 与 `readAppFile`。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** apps/electron 根目录（本文件向上两级：src/test-support → apps/electron）。 */
export const appRoot = join(import.meta.dir, '../..')

/** 读取相对 apps/electron 的文件内容（UTF-8）。 */
export function readAppFile(relativePath: string): string {
  return readFileSync(join(appRoot, relativePath), 'utf8')
}
