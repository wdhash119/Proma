/**
 * 模型能力自动检测摘要的渲染层共享缓存与批量加载。
 *
 * - 同一 provider/model 的结果在 renderer 生命周期内复用，避免 ChannelForm 与
 *   ModelCapabilitiesDialog 重复发 IPC；
 * - 并发请求通过 per-key Promise 单飞，只对未命中且无 in-flight 的模型发起一次批量 IPC；
 * - 失败结果不缓存，后续再次调用可重试。
 */

import * as React from 'react'
import type { ModelCapabilitySummary, ProviderType } from '@proma/shared'

export type ModelCapabilityBatchFetcher = (
  provider: ProviderType,
  modelIds: string[],
) => Promise<Record<string, ModelCapabilitySummary>>

const summaryCache = new Map<string, ModelCapabilitySummary>()
const inflightSummaries = new Map<string, Promise<ModelCapabilitySummary | null>>()

function cacheKey(provider: ProviderType, modelId: string): string {
  return `${provider}\u0000${modelId.trim().toLowerCase()}`
}

function normalizeModelIds(modelIds: readonly string[]): string[] {
  const seen = new Set<string>()
  const ids: string[] = []
  for (const raw of modelIds) {
    const id = typeof raw === 'string' ? raw.trim() : ''
    if (!id) continue
    const lower = id.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    ids.push(id)
  }
  return ids
}

async function defaultBatchFetcher(
  provider: ProviderType,
  modelIds: string[],
): Promise<Record<string, ModelCapabilitySummary>> {
  const result = await window.electronAPI.resolveModelCapabilitiesBatch(provider, modelIds)
  return result.summaries
}

export function getCachedModelCapabilitySummary(
  provider: ProviderType,
  modelId: string,
): ModelCapabilitySummary | undefined {
  return summaryCache.get(cacheKey(provider, modelId))
}

export function clearModelCapabilitySummaryCache(): void {
  summaryCache.clear()
  inflightSummaries.clear()
}

/**
 * 批量获取模型能力摘要：先同步返回缓存命中项，仅对缓存与 in-flight 都未命中的 ID 发起批量 IPC。
 * 解析失败的模型不会出现在返回结果中（也不缓存）。
 */
export async function loadModelCapabilitySummaries(
  provider: ProviderType,
  modelIds: readonly string[],
  fetcher: ModelCapabilityBatchFetcher = defaultBatchFetcher,
): Promise<Record<string, ModelCapabilitySummary>> {
  const ids = normalizeModelIds(modelIds)
  const result: Record<string, ModelCapabilitySummary> = {}
  if (ids.length === 0) return result

  const newIds = ids.filter((id) => {
    const key = cacheKey(provider, id)
    return !summaryCache.has(key) && !inflightSummaries.has(key)
  })

  if (newIds.length > 0) {
    let settleBatch!: (summaries: Record<string, ModelCapabilitySummary> | null) => void
    const batchResult = new Promise<Record<string, ModelCapabilitySummary> | null>((resolve) => {
      settleBatch = resolve
    })

    for (const id of newIds) {
      const key = cacheKey(provider, id)
      const promise = batchResult
        .then((summaries) => {
          const summary = summaries?.[id]
          if (summary) summaryCache.set(key, summary)
          return summary ?? null
        })
        .finally(() => {
          inflightSummaries.delete(key)
        })
      inflightSummaries.set(key, promise)
    }

    // 异步启动批请求，确保上面所有共享 Promise 已注册后再落地结果。
    void Promise.resolve()
      .then(() => fetcher(provider, newIds))
      .then((summaries) => settleBatch(summaries))
      .catch((error) => {
        console.warn('[模型能力] 批量解析失败:', error)
        settleBatch(null)
      })
  }

  const entries = await Promise.all(ids.map(async (id) => {
    const key = cacheKey(provider, id)
    const cached = summaryCache.get(key)
    if (cached) return [id, cached] as const
    const pending = inflightSummaries.get(key)
    const summary = pending ? await pending : null
    return [id, summary] as const
  }))
  for (const [id, summary] of entries) {
    if (summary) result[id] = summary
  }
  return result
}

/**
 * 订阅若干模型的能力摘要：缓存命中立即展示，未命中项合并防抖后一次批量请求；
 * 卸载或依赖变化只忽略过期响应，不清空共享缓存。
 */
export function useModelCapabilitySummaries(
  provider: ProviderType,
  modelIds: readonly string[],
  debounceMs = 300,
): Record<string, ModelCapabilitySummary> {
  const idsKey = normalizeModelIds(modelIds).join('\u0000')
  const [summaries, setSummaries] = React.useState<Record<string, ModelCapabilitySummary>>(() => {
    const initial: Record<string, ModelCapabilitySummary> = {}
    const ids = idsKey ? idsKey.split('\u0000') : []
    for (const id of ids) {
      const cached = summaryCache.get(cacheKey(provider, id))
      if (cached) initial[id] = cached
    }
    return initial
  })

  React.useEffect(() => {
    const ids = idsKey ? idsKey.split('\u0000') : []
    if (ids.length === 0) {
      setSummaries({})
      return
    }
    // 先同步填充缓存命中项，避免重挂载/切换时闪空。
    const cachedOnly: Record<string, ModelCapabilitySummary> = {}
    for (const id of ids) {
      const cached = summaryCache.get(cacheKey(provider, id))
      if (cached) cachedOnly[id] = cached
    }
    setSummaries(cachedOnly)

    let cancelled = false
    const timer = setTimeout(() => {
      void loadModelCapabilitySummaries(provider, ids).then((next) => {
        if (!cancelled) setSummaries(next)
      })
    }, debounceMs)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [provider, idsKey, debounceMs])

  return summaries
}
