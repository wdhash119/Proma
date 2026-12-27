/**
 * 内置模型目录查询封装（懒加载 `@earendil-works/pi-ai/providers/all`）。
 */
import type { Api, Model } from '@earendil-works/pi-ai'
import type { BuiltinProvider } from '@earendil-works/pi-ai/providers/all'
import { loadPiAiBuiltinCatalog } from './pi-ai-loader.ts'

/** 查询 pi-ai 内置目录中的全部 Provider 名称。 */
export async function getBuiltinProviders(): Promise<readonly BuiltinProvider[]> {
  const catalog = await loadPiAiBuiltinCatalog()
  return catalog.getBuiltinProviders()
}

/** 查询 pi-ai 内置目录中某个 Provider 的模型列表。 */
export async function getBuiltinModels(
  provider: BuiltinProvider,
): Promise<readonly Model<Api>[]> {
  const catalog = await loadPiAiBuiltinCatalog()
  if (!catalog.getBuiltinProviders().includes(provider)) {
    throw new Error(`未知的内置 Provider：${String(provider)}`)
  }
  return catalog.getBuiltinModels(provider)
}
