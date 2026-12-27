/**
 * 用户文件 fs 路由核心（不依赖 Electron，便于单测注入）。
 *
 * Electron 会给主进程的 `fs` / `fs.promises` 打 asar 补丁：任何包含 `.asar`
 * 路径段的访问都会被当作归档打开，并在主进程生命周期内缓存底层文件句柄
 * （句柄不含 FILE_SHARE_DELETE）。Proma 的工作区与会话工作台会出现 `.asar`
 * 构建产物（例如 electron-builder 的 `out/win-unpacked/resources/*.asar`）；
 * 主进程一旦读过它们，所在目录在 Proma 运行期间就无法重命名/删除，后续打包
 * 会稳定报 EBUSY。
 *
 * 修复策略：只对 Proma 自身的 `app.asar`（读取内置资源所必需）保留 Electron
 * asar 语义，其余路径一律交给 `original-fs` 的原生实现。用户目录里的 `.asar`
 * 因此按普通二进制文件处理，不再被挂载为目录，也不会留下持久句柄。
 */

import { sep, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 与 Node fs 方法同形的通用函数签名。 */
type FsFunction = (...args: unknown[]) => unknown

/** 运行时可注入的 fs 模块形状（真实模块或单测桩）。 */
export type FsModuleLike = Record<string, unknown>

/** 一个受路径路由保护的 fs 方法。 */
interface PathMethodSpec {
  name: string
  /** 参与路由判断的参数下标（路径或 URL 所在位置）。 */
  pathArgIndexes: readonly number[]
}

export interface AsarFsGuardOptions {
  /** 继续使用 Electron asar 补丁的自身归档绝对路径（通常为 .../resources/app.asar）。 */
  ownArchivePaths: readonly string[]
  /** Electron 打过 asar 补丁的 fs 模块（require('node:fs')）。 */
  patchedFs: FsModuleLike
  /** 原生 fs 模块（require('original-fs')）。 */
  rawFs: FsModuleLike
}

export interface AsarFsGuardHandle {
  /** 实际接管的方法清单，例如 `fs.statSync`、`fs.promises.readFile`。 */
  wrappedMethods: string[]
  /** 还原被改写的 fs 模块方法（主要给单测与热重载使用）。 */
  dispose(): void
}

const SINGLE_PATH_METHODS = [
  'access',
  'accessSync',
  'appendFile',
  'appendFileSync',
  'chmod',
  'chmodSync',
  'chown',
  'chownSync',
  'createReadStream',
  'createWriteStream',
  'exists',
  'existsSync',
  'glob',
  'globSync',
  'lchmod',
  'lchmodSync',
  'lchown',
  'lchownSync',
  'lstat',
  'lstatSync',
  'lutimes',
  'lutimesSync',
  'mkdir',
  'mkdirSync',
  'mkdtemp',
  'mkdtempSync',
  'open',
  'openAsBlob',
  'openSync',
  'opendir',
  'opendirSync',
  'readFile',
  'readFileSync',
  'readdir',
  'readdirSync',
  'readlink',
  'readlinkSync',
  'realpath',
  'realpathSync',
  'rm',
  'rmSync',
  'rmdir',
  'rmdirSync',
  'stat',
  'statSync',
  'statfs',
  'statfsSync',
  'truncate',
  'truncateSync',
  'unlink',
  'unlinkSync',
  'unwatchFile',
  'utimes',
  'utimesSync',
  'watch',
  'watchFile',
  'writeFile',
  'writeFileSync',
] as const

const TWO_PATH_METHODS = [
  'copyFile',
  'copyFileSync',
  'cp',
  'cpSync',
  'link',
  'linkSync',
  'rename',
  'renameSync',
  'symlink',
  'symlinkSync',
] as const

const PATH_METHOD_SPECS: readonly PathMethodSpec[] = [
  ...SINGLE_PATH_METHODS.map((name): PathMethodSpec => ({ name, pathArgIndexes: [0] })),
  ...TWO_PATH_METHODS.map((name): PathMethodSpec => ({ name, pathArgIndexes: [0, 1] })),
]

/** 路径传递形态：字符串、Buffer/TypedArray 或 file: URL（fs 支持的全部 PathLike）。 */
function pathArgumentToString(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (value instanceof URL) {
    try {
      return fileURLToPath(value)
    } catch {
      return null
    }
  }
  if (Buffer.isBuffer(value)) return value.toString()
  if (value instanceof Uint8Array) return Buffer.from(value).toString()
  return null
}

/** 归一化为可比较的绝对路径；Windows 大小写不敏感。 */
function comparablePath(value: string): string {
  const resolved = resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isWithinOwnArchive(candidate: string, ownArchives: readonly string[]): boolean {
  return ownArchives.some((archive) => candidate === archive || candidate.startsWith(`${archive}${sep}`))
}

/**
 * 判定一次 fs 调用应该走哪一侧：
 * - 参数里没有任何路径（例如直接操作 fd）：保持 Electron 现有实现；
 * - 有路径且任一路径位于自身 app.asar 内：走打过补丁的 fs（保留 asar 语义）；
 * - 其余情况：一律走 original-fs 的原生实现。
 */
function shouldUsePatchedFs(spec: PathMethodSpec, args: readonly unknown[], ownArchives: readonly string[]): boolean {
  const pathValues: string[] = []
  for (const index of spec.pathArgIndexes) {
    const value = pathArgumentToString(args[index])
    if (value !== null) pathValues.push(value)
  }
  if (pathValues.length === 0) return true
  return pathValues.some((value) => isWithinOwnArchive(comparablePath(value), ownArchives))
}

interface RestoreEntry {
  host: FsModuleLike
  key: string
  descriptor: PropertyDescriptor | undefined
}

interface WrapperContext {
  ownArchives: readonly string[]
  patchedHost: FsModuleLike
  rawHost: FsModuleLike
  /** 已包装的 patched 函数 → 包装结果，避免函数静态属性递归自我包装时死循环。 */
  wrappedBySource: WeakMap<object, FsFunction>
}

function isFsFunction(value: unknown): value is FsFunction {
  return typeof value === 'function'
}

function wrapPathFunction(
  patchedFn: FsFunction,
  rawFn: FsFunction,
  spec: PathMethodSpec,
  context: WrapperContext,
): FsFunction {
  const existing = context.wrappedBySource.get(patchedFn)
  if (existing) return existing

  const wrapped: FsFunction = function (this: unknown, ...args: unknown[]): unknown {
    const usePatched = shouldUsePatchedFs(spec, args, context.ownArchives)
    const target = usePatched ? patchedFn : rawFn
    const host = usePatched ? context.patchedHost : context.rawHost
    return Reflect.apply(target, host, args)
  }
  context.wrappedBySource.set(patchedFn, wrapped)

  // 保留 realpath.native、util.promisify.custom 等函数静态属性；静态函数同样做路径路由。
  for (const key of Reflect.ownKeys(patchedFn)) {
    if (key === 'length' || key === 'name' || key === 'prototype' || key === 'arguments' || key === 'caller') continue
    const descriptor = Object.getOwnPropertyDescriptor(patchedFn, key)
    if (!descriptor) continue
    if (isFsFunction(descriptor.value)) {
      const rawStatic = Reflect.get(rawFn, key)
      if (isFsFunction(rawStatic)) {
        descriptor.value = wrapPathFunction(descriptor.value, rawStatic, spec, context)
      }
    }
    try {
      Object.defineProperty(wrapped, key, descriptor)
    } catch {
      // 个别只读内建属性无法复制时不阻塞主流程；path 路由不受影响。
    }
  }

  return wrapped
}

function installOnModule(
  patchedHost: FsModuleLike,
  rawHost: FsModuleLike,
  prefix: string,
  context: WrapperContext,
  restoreEntries: RestoreEntry[],
  wrappedMethods: string[],
): void {
  for (const spec of PATH_METHOD_SPECS) {
    const patchedValue = patchedHost[spec.name]
    const rawValue = rawHost[spec.name]
    if (!isFsFunction(patchedValue) || !isFsFunction(rawValue)) continue

    const originalDescriptor = Object.getOwnPropertyDescriptor(patchedHost, spec.name)
    const wrapped = wrapPathFunction(patchedValue, rawValue, spec, context)
    try {
      Object.defineProperty(patchedHost, spec.name, {
        ...originalDescriptor,
        value: wrapped,
      })
    } catch {
      continue
    }
    restoreEntries.push({ host: patchedHost, key: spec.name, descriptor: originalDescriptor })
    wrappedMethods.push(`${prefix}.${spec.name}`)
  }
}

/**
 * 安装用户文件 asar 隔离路由。
 *
 * 会就地改写 `patchedFs` 与 `patchedFs.promises` 上的路径类方法；返回值可用于
 * 单测还原或重复安装时清理。
 */
export function installAsarFsGuard(options: AsarFsGuardOptions): AsarFsGuardHandle {
  const ownArchives = Array.from(new Set(
    options.ownArchivePaths
      .filter((item): item is string => typeof item === 'string' && item.length > 0)
      .map((item) => comparablePath(item)),
  ))
  const restoreEntries: RestoreEntry[] = []
  const wrappedMethods: string[] = []
  const context: WrapperContext = {
    ownArchives,
    patchedHost: options.patchedFs,
    rawHost: options.rawFs,
    wrappedBySource: new WeakMap(),
  }

  installOnModule(options.patchedFs, options.rawFs, 'fs', context, restoreEntries, wrappedMethods)

  const patchedPromises = options.patchedFs.promises
  const rawPromises = options.rawFs.promises
  if (patchedPromises && rawPromises && typeof patchedPromises === 'object' && typeof rawPromises === 'object') {
    installOnModule(
      patchedPromises as FsModuleLike,
      rawPromises as FsModuleLike,
      'fs.promises',
      context,
      restoreEntries,
      wrappedMethods,
    )
  }

  return {
    wrappedMethods,
    dispose(): void {
      for (const entry of restoreEntries.reverse()) {
        if (entry.descriptor) {
          Object.defineProperty(entry.host, entry.key, entry.descriptor)
        } else {
          Reflect.deleteProperty(entry.host, entry.key)
        }
      }
      restoreEntries.length = 0
    },
  }
}

/**
 * 从入口文件所在路径回溯出自身 asar 归档根路径。
 *
 * 例：`F:\Harness\Proma\resources\app.asar\dist\main.cjs`
 *  → `F:\Harness\Proma\resources\app.asar`。
 * 开发模式（无 .asar 路径段）返回空数组，此时所有路径都走原生 fs。
 */
export function collectOwnAsarArchives(pathCandidates: readonly (string | null | undefined)[]): string[] {
  const archives = new Set<string>()
  for (const candidate of pathCandidates) {
    if (!candidate) continue
    const segments = candidate.replace(/\\/g, '/').split('/')
    const asarIndex = segments.findIndex((segment) => segment.toLowerCase().endsWith('.asar'))
    if (asarIndex < 0) continue
    const archivePath = segments.slice(0, asarIndex + 1).join('/')
    if (!archivePath) continue
    archives.add(resolve(archivePath))
  }
  return Array.from(archives)
}
