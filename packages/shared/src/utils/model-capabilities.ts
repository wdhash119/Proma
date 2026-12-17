/**
 * 模型能力手动覆盖的规范化。
 *
 * 渠道配置来自本地 JSON 与渲染进程 IPC，写入与消费前统一校验：
 * 非法字段丢弃，全部无效时返回 undefined（等价于跟随自动检测）。
 */

import type { ModelCapabilityOverrides, ModelCategory, ModelModality } from '../types/channel'

/** token 数上限：防御异常配置把上下文/输出撑到不合理的量级。 */
const MAX_TOKEN_VALUE = 100_000_000
const VALID_CATEGORIES = new Set<ModelCategory>(['chat', 'image', 'video', 'audio'])
const VALID_MODALITIES = new Set<ModelModality>(['text', 'image', 'video', 'audio'])

function normalizeTokenValue(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const rounded = Math.floor(value)
  if (rounded <= 0 || rounded > MAX_TOKEN_VALUE) return undefined
  return rounded
}

function normalizeCategory(value: unknown): ModelCategory | undefined {
  if (typeof value !== 'string') return undefined
  return VALID_CATEGORIES.has(value as ModelCategory) ? (value as ModelCategory) : undefined
}

function normalizeModalities(value: unknown): ModelModality[] | undefined {
  if (!Array.isArray(value)) return undefined
  const seen = new Set<ModelModality>()
  for (const item of value) {
    if (typeof item === 'string' && VALID_MODALITIES.has(item as ModelModality)) {
      seen.add(item as ModelModality)
    }
  }
  return seen.size > 0 ? Array.from(seen) : undefined
}

/** 规范化手动能力覆盖；无有效字段时返回 undefined。 */
export function normalizeModelCapabilityOverrides(value: unknown): ModelCapabilityOverrides | undefined {
  if (!value || typeof value !== 'object') return undefined
  const source = value as Record<string, unknown>
  const result: ModelCapabilityOverrides = {}
  const category = normalizeCategory(source.category)
  if (category !== undefined) result.category = category
  const contextWindow = normalizeTokenValue(source.contextWindow)
  if (contextWindow !== undefined) result.contextWindow = contextWindow
  const maxOutputTokens = normalizeTokenValue(source.maxOutputTokens)
  if (maxOutputTokens !== undefined) result.maxOutputTokens = maxOutputTokens
  if (typeof source.imageInput === 'boolean') result.imageInput = source.imageInput
  const inputModalities = normalizeModalities(source.inputModalities)
  if (inputModalities !== undefined) result.inputModalities = inputModalities
  const outputModalities = normalizeModalities(source.outputModalities)
  if (outputModalities !== undefined) result.outputModalities = outputModalities
  if (typeof source.reasoning === 'boolean') result.reasoning = source.reasoning
  return Object.keys(result).length > 0 ? result : undefined
}

/** 是否存在有效的手动能力覆盖。 */
export function hasModelCapabilityOverrides(value: ModelCapabilityOverrides | undefined): boolean {
  return normalizeModelCapabilityOverrides(value) !== undefined
}