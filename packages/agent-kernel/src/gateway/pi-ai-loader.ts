/**
 * pi-ai 运行时模块统一动态加载器。
 *
 * 这是整个内核唯一直接 import `@earendil-works/pi-ai` 值的地方之一（位于 gateway/ 内），
 * 通过 `await import(...)` 延迟到首次使用，避免 Electron CJS 主进程打包时产生静态 ESM 值导入。
 */
import type * as PiAiModule from '@earendil-works/pi-ai'
import type * as PiAiBuiltinCatalogModule from '@earendil-works/pi-ai/providers/all'

export type PiAiCoreModule = typeof PiAiModule
export type PiAiBuiltinCatalogModuleType = typeof PiAiBuiltinCatalogModule

let corePromise: Promise<PiAiCoreModule> | undefined

/** 懒加载并缓存 `@earendil-works/pi-ai` 核心模块。 */
export function loadPiAiCore(): Promise<PiAiCoreModule> {
  corePromise ??= importPiAiCore()
  return corePromise
}

async function importPiAiCore(): Promise<PiAiCoreModule> {
  const module = await import('@earendil-works/pi-ai')
  return module
}

let builtinCatalogPromise: Promise<PiAiBuiltinCatalogModuleType> | undefined

/** 懒加载并缓存 `@earendil-works/pi-ai/providers/all` 内置目录模块。 */
export function loadPiAiBuiltinCatalog(): Promise<PiAiBuiltinCatalogModuleType> {
  builtinCatalogPromise ??= importPiAiBuiltinCatalog()
  return builtinCatalogPromise
}

async function importPiAiBuiltinCatalog(): Promise<PiAiBuiltinCatalogModuleType> {
  const module = await import('@earendil-works/pi-ai/providers/all')
  return module
}
