/**
 * 启动期安装用户文件 fs 路由（仅进程入口模块第一行引入）。
 *
 * 依赖 createRequire 动态加载 `original-fs`，避免 esbuild 把它当普通 npm 包解析；
 * 不静态依赖 electron，因此可同时服务于 main 与 utility 进程。加载失败时静默降级，
 * 绝不影响启动。
 */

import { createRequire } from 'node:module'
import {
  collectOwnAsarArchives,
  installAsarFsGuard,
  type AsarFsGuardHandle,
  type FsModuleLike,
} from './asar-fs-guard'

function loadFsModules(): { patchedFs: FsModuleLike; rawFs: FsModuleLike } | null {
  try {
    const runtimeRequire = createRequire(__filename)
    const patchedFs = runtimeRequire('node:fs') as FsModuleLike
    const rawFs = runtimeRequire('original-fs') as FsModuleLike
    if (!patchedFs || typeof patchedFs !== 'object' || !rawFs || typeof rawFs !== 'object') return null
    return { patchedFs, rawFs }
  } catch {
    // 测试环境（bun/node 无 Electron）没有 original-fs，直接跳过。
    return null
  }
}

let guardHandle: AsarFsGuardHandle | null = null

function installForCurrentProcess(): void {
  const modules = loadFsModules()
  if (!modules) return

  const ownArchives = collectOwnAsarArchives([__filename, __dirname])
  guardHandle = installAsarFsGuard({
    ownArchivePaths: ownArchives,
    patchedFs: modules.patchedFs,
    rawFs: modules.rawFs,
  })
  if (ownArchives.length > 0) {
    console.log(`[asar-fs-guard] 已隔离用户 .asar 文件（原生 fs），自身归档: ${ownArchives.join(', ')}`)
  }
}

try {
  installForCurrentProcess()
} catch (error) {
  console.warn('[asar-fs-guard] 安装用户文件 fs 路由失败，继续使用 Electron 默认 fs:', error)
}

/** 供诊断或测试查询当前安装句柄。 */
export function getAsarFsGuardHandle(): AsarFsGuardHandle | null {
  return guardHandle
}
