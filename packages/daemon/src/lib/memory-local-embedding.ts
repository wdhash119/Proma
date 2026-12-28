/**
 * 可选本地 / 同局域网 Embedding 语义检索路（默认关闭，优先 OpenAI 兼容 `/v1/embeddings`）。
 *
 * 设计约束：
 * 1. 隐私边界：仅允许本机回环（localhost / 127.0.0.1 / [::1]）或同局域网私有地址
 *    （RFC 1918 10.x / 172.16-31.x / 192.168.x、Link-Local 169.254.x、IPv6 ULA/LLA、.local/.lan 或无点内网主机名），
 *    严格拦截公网域名与公网 IP，绝不向外部公网服务外发记忆正文。
 * 2. 协议优先：默认只调用 OpenAI 兼容 `/v1/embeddings`（自动规范化末尾 `/v1` 或 `/v1/embeddings`）；
 *    仅当用户显式开启 `ollamaFallbackEnabled` 时，失败或结构不兼容才回退尝试 Ollama `/api/embed`。
 * 3. 纯派生缓存：小节向量按 `(model@端点, sha256(heading + content))` 缓存于 `cache/memory-index.sqlite`
 *    的 `memory_chunk_embeddings` 表，可随时删除重建，不承载真相。
 * 4. 自动降级：服务未启动、超时（默认 5s）或接口异常时，静默回退至标准 `searchMemoryHybrid`（词法 + FTS5 + 局部图扩散）。
 * 5. 外发硬化：请求禁止重定向（`redirect: 'error'`），避免局域网端点通过 307/308 把含记忆正文的 POST 转送到公网；
 *    响应体限制最大字节数；主机名白名单依赖本地 DNS 可信，不做解析后 IP 复核。
 */

import { createHash } from 'node:crypto'
import { getSettings } from './settings-service'
import {
  DEFAULT_LOCAL_EMBEDDING_BASE_URL,
  DEFAULT_LOCAL_EMBEDDING_MODEL,
  assertLocalEmbeddingUrl,
  resolveOllamaEmbedEndpoint,
  resolveOpenAiEmbeddingsEndpoint,
} from './memory-embedding-url'
import {
  listMemoryChunksForEmbedding,
  loadCachedChunkEmbeddings,
  saveCachedChunkEmbeddings,
  searchMemoryHybrid,
  type MemoryHybridSearchHit,
  type MemoryHybridSearchOptions,
  type MemorySemanticScore,
} from './memory-index-service'

export {
  DEFAULT_LOCAL_EMBEDDING_BASE_URL,
  DEFAULT_LOCAL_EMBEDDING_MODEL,
  assertLocalEmbeddingUrl,
  resolveOllamaEmbedEndpoint,
  resolveOpenAiEmbeddingsEndpoint,
}
export const LOCAL_EMBEDDING_TIMEOUT_MS = 5000
export const LOCAL_EMBEDDING_MIN_COSINE = 0.25
/** 单次 Embedding 请求最多携带的小节文本条数（每批独立超时）。 */
export const LOCAL_EMBEDDING_BATCH_SIZE = 16
const LOCAL_EMBEDDING_MAX_RESPONSE_BYTES = 8 * 1024 * 1024

export interface LocalEmbeddingRuntimeConfig {
  enabled: boolean
  baseUrl?: string
  model?: string
  /** 是否显式允许 OpenAI 兼容端点失败时回退 Ollama `/api/embed`（默认 false）。 */
  ollamaFallbackEnabled?: boolean
  timeoutMs?: number
  minCosineSimilarity?: number
  /** 单批最多嵌入的小节文本数（默认 LOCAL_EMBEDDING_BATCH_SIZE）。 */
  batchSize?: number
  fetchImpl?: typeof fetch
}

export interface SearchMemoryHybridAsyncOptions extends MemoryHybridSearchOptions {
  /** 显式覆盖全局本地/局域网 Embedding 配置（测试或调用方直传用）。 */
  localEmbedding?: LocalEmbeddingRuntimeConfig
}

/** 计算两个等长向量的余弦相似度；维度不匹配或零向量返回 0。 */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i += 1) {
    const va = a[i]!
    const vb = b[i]!
    dot += va * vb
    normA += va * va
    normB += vb * vb
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB)
  if (!Number.isFinite(denom) || denom <= 0) return 0
  return dot / denom
}

/** 为记忆小节生成稳定内容指纹，用于 SQLite 向量缓存命中。 */
export function computeChunkContentHash(chunk: { heading: string; content: string }): string {
  return createHash('sha256')
    .update(chunk.heading)
    .update('\u0000')
    .update(chunk.content)
    .digest('hex')
    .slice(0, 32)
}

function isNumberArray(value: unknown): value is number[] {
  return Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'number' && Number.isFinite(item))
}

function parseOpenAiEmbedResponse(payload: unknown, expectedCount: number): number[][] | null {
  if (!payload || typeof payload !== 'object') return null
  const record = payload as { data?: unknown }
  if (!Array.isArray(record.data) || record.data.length !== expectedCount) return null
  const rows = record.data
    .map((entry, fallbackIdx) => {
      if (!entry || typeof entry !== 'object') return null
      const obj = entry as { index?: unknown; embedding?: unknown }
      if (!isNumberArray(obj.embedding)) return null
      const index = typeof obj.index === 'number' && Number.isFinite(obj.index) ? obj.index : fallbackIdx
      return { index, embedding: obj.embedding }
    })
    .filter((item): item is { index: number; embedding: number[] } => item !== null)
  if (rows.length !== expectedCount) return null
  rows.sort((a, b) => a.index - b.index)
  return rows.map((row) => row.embedding)
}

function parseOllamaEmbedResponse(payload: unknown, expectedCount: number): number[][] | null {
  if (!payload || typeof payload !== 'object') return null
  const record = payload as { embeddings?: unknown; embedding?: unknown }
  if (Array.isArray(record.embeddings) && record.embeddings.length === expectedCount) {
    if (record.embeddings.every(isNumberArray)) {
      return record.embeddings
    }
  }
  if (expectedCount === 1 && isNumberArray(record.embedding)) {
    return [record.embedding]
  }
  return null
}

async function fetchJsonWithTimeout(
  url: string,
  body: Record<string, unknown>,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<{ status: number; ok: boolean; payload: unknown }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
      // 禁止跟随重定向：防止局域网端点用 307/308 把含记忆正文的 POST 转送到公网
      redirect: 'error',
    })
    const declaredLength = Number(response.headers?.get?.('content-length') ?? '')
    if (Number.isFinite(declaredLength) && declaredLength > LOCAL_EMBEDDING_MAX_RESPONSE_BYTES) {
      throw new Error('本地/局域网 Embedding 响应体过大，已拒绝读取')
    }
    let payload: unknown = null
    try {
      const rawBody = await response.text()
      if (rawBody.length > LOCAL_EMBEDDING_MAX_RESPONSE_BYTES) {
        throw new Error('本地/局域网 Embedding 响应体过大，已拒绝读取')
      }
      payload = rawBody ? JSON.parse(rawBody) : null
    } catch (parseOrSizeError) {
      if (parseOrSizeError instanceof Error && parseOrSizeError.message.includes('响应体过大')) {
        throw parseOrSizeError
      }
      payload = null
    }
    return { status: response.status, ok: response.ok, payload }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 调用本机或同局域网 Embedding 服务批量生成文本向量。
 * 默认仅请求 OpenAI 兼容 `/v1/embeddings`；只有显式开启 `ollamaFallbackEnabled` 时，
 * 才会在非 2xx、结构不兼容或网络异常时回退尝试 Ollama `/api/embed`。
 */
export async function requestLocalEmbeddings(
  texts: string[],
  config: {
    baseUrl?: string
    model?: string
    timeoutMs?: number
    ollamaFallbackEnabled?: boolean
    fetchImpl?: typeof fetch
  } = {},
): Promise<number[][]> {
  if (texts.length === 0) return []
  const baseUrl = assertLocalEmbeddingUrl(config.baseUrl)
  const model = (config.model ?? '').trim() || DEFAULT_LOCAL_EMBEDDING_MODEL
  const timeoutMs = typeof config.timeoutMs === 'number' && config.timeoutMs > 0
    ? config.timeoutMs
    : LOCAL_EMBEDDING_TIMEOUT_MS
  const fetchImpl = config.fetchImpl ?? fetch

  let openAiStatus = 0
  let openAiError: string | undefined
  try {
    const openAiRes = await fetchJsonWithTimeout(
      resolveOpenAiEmbeddingsEndpoint(baseUrl),
      { model, input: texts },
      timeoutMs,
      fetchImpl,
    )
    openAiStatus = openAiRes.status
    if (openAiRes.ok) {
      const vectors = parseOpenAiEmbedResponse(openAiRes.payload, texts.length)
      if (vectors) return vectors
    }
  } catch (error) {
    openAiError = error instanceof Error ? error.message : String(error)
  }

  const openAiDetail = openAiError ?? `状态 ${openAiStatus}`
  if (config.ollamaFallbackEnabled !== true) {
    throw new Error(`本地/局域网 Embedding 请求失败（OpenAI 兼容 ${openAiDetail}；Ollama 回退未开启）`)
  }

  let ollamaStatus = 0
  let ollamaError: string | undefined
  try {
    const ollamaRes = await fetchJsonWithTimeout(
      resolveOllamaEmbedEndpoint(baseUrl),
      { model, input: texts },
      timeoutMs,
      fetchImpl,
    )
    ollamaStatus = ollamaRes.status
    if (ollamaRes.ok) {
      const vectors = parseOllamaEmbedResponse(ollamaRes.payload, texts.length)
      if (vectors) return vectors
    }
  } catch (error) {
    ollamaError = error instanceof Error ? error.message : String(error)
  }

  const ollamaDetail = ollamaError ?? `状态 ${ollamaStatus}`
  throw new Error(
    `本地/局域网 Embedding 请求失败（OpenAI 兼容 ${openAiDetail}，Ollama 回退 ${ollamaDetail}）`,
  )
}

function resolveGlobalEmbeddingConfig(
  override?: LocalEmbeddingRuntimeConfig,
): LocalEmbeddingRuntimeConfig {
  if (override) return override
  try {
    const settings = getSettings().memoryEmbedding
    return {
      enabled: settings?.enabled === true,
      ollamaFallbackEnabled: settings?.ollamaFallbackEnabled === true,
      baseUrl: settings?.baseUrl,
      model: settings?.model,
    }
  } catch {
    return { enabled: false }
  }
}

/**
 * 异步混合记忆检索：
 * - 当全局未开启本地/局域网 Embedding（默认）时，零开销直接委托 `searchMemoryHybrid`。
 * - 开启后，通过 OpenAI 兼容本地/局域网服务计算查询向量与未缓存小节向量，命中 SQLite 向量缓存后注入第 3 路 `semanticScorer`，
 *   与词法 + FTS5 + 局部图扩散无缝融合；任何网络/超时/服务未启动异常均自动降级。
 */
export async function searchMemoryHybridAsync(
  query: string,
  workspaceSlug?: string,
  limit = 20,
  options?: SearchMemoryHybridAsyncOptions,
): Promise<MemoryHybridSearchHit[]> {
  const trimmed = query.trim()
  if (!trimmed) return []

  const runtimeConfig = resolveGlobalEmbeddingConfig(options?.localEmbedding)
  if (!runtimeConfig.enabled) {
    return searchMemoryHybrid(trimmed, workspaceSlug, limit, options)
  }

  try {
    const model = (runtimeConfig.model ?? '').trim() || DEFAULT_LOCAL_EMBEDDING_MODEL
    const baseUrl = assertLocalEmbeddingUrl(runtimeConfig.baseUrl)
    // 缓存键带上端点标识：同名模型换服务地址后不复用旧服务产生的向量
    const cacheModelId = `${model}@${baseUrl}`
    const batchSize = typeof runtimeConfig.batchSize === 'number' && runtimeConfig.batchSize > 0
      ? Math.max(1, Math.floor(runtimeConfig.batchSize))
      : LOCAL_EMBEDDING_BATCH_SIZE
    const dbOptions = {
      ...(options?.dbPath ? { dbPath: options.dbPath } : {}),
      ...(options?.openDatabase ? { openDatabase: options.openDatabase } : {}),
    }

    const chunks = listMemoryChunksForEmbedding(workspaceSlug, dbOptions)
    if (chunks.length === 0) {
      return searchMemoryHybrid(trimmed, workspaceSlug, limit, options)
    }

    const chunkHashes = chunks.map((chunk) => computeChunkContentHash(chunk))
    const cachedMap = loadCachedChunkEmbeddings(cacheModelId, chunkHashes, dbOptions)

    const missingIndices: number[] = []
    const missingTexts: string[] = []
    const seenMissingHash = new Set<string>()
    for (let i = 0; i < chunks.length; i += 1) {
      const hash = chunkHashes[i]!
      if (cachedMap.has(hash) || seenMissingHash.has(hash)) continue
      seenMissingHash.add(hash)
      missingIndices.push(i)
      const chunk = chunks[i]!
      const text = chunk.heading ? `${chunk.heading}\n${chunk.content}` : chunk.content
      missingTexts.push(text.slice(0, 2000))
    }

    // 分批请求：每批独立超时并即时落盘缓存，避免大工作区单请求超时导致永久降级
    let queryVector: number[] | undefined
    const requestConfig = {
      baseUrl,
      model,
      timeoutMs: runtimeConfig.timeoutMs,
      ollamaFallbackEnabled: runtimeConfig.ollamaFallbackEnabled === true,
      fetchImpl: runtimeConfig.fetchImpl,
    }
    const pendingEntries: Array<{ contentHash: string; vector: number[] }> = []
    let batchStart = 0
    let firstBatch = true
    while (firstBatch || batchStart < missingTexts.length) {
      firstBatch = false
      const batchIndices = missingIndices.slice(batchStart, batchStart + batchSize)
      const batchTexts = missingTexts.slice(batchStart, batchStart + batchSize)
      batchStart += batchSize
      const includeQuery = queryVector === undefined
      const inputs = includeQuery ? [trimmed, ...batchTexts] : batchTexts
      try {
        const vectors = await requestLocalEmbeddings(inputs, requestConfig)
        const offset = includeQuery ? 1 : 0
        if (includeQuery) {
          const firstVector = vectors[0]
          if (!firstVector || firstVector.length === 0) break
          queryVector = firstVector
        }
        for (let j = 0; j < batchIndices.length; j += 1) {
          const chunkIdx = batchIndices[j]!
          const vec = vectors[offset + j]
          if (!vec || vec.length === 0) continue
          const hash = chunkHashes[chunkIdx]!
          cachedMap.set(hash, vec)
          pendingEntries.push({ contentHash: hash, vector: vec })
        }
        if (pendingEntries.length > 0) {
          saveCachedChunkEmbeddings(cacheModelId, pendingEntries, dbOptions)
          pendingEntries.length = 0
        }
      } catch (batchError) {
        if (queryVector === undefined) throw batchError
        // 后续批次失败：保留已成功批次的向量缓存，本次用已有缓存尽量召回
        console.warn('[MemoryEmbedding] 本地/局域网 Embedding 后续批次失败，已使用已缓存向量:', batchError)
        break
      }
    }

    if (!queryVector || queryVector.length === 0) {
      return searchMemoryHybrid(trimmed, workspaceSlug, limit, options)
    }

    const minCosine = typeof runtimeConfig.minCosineSimilarity === 'number'
      ? runtimeConfig.minCosineSimilarity
      : LOCAL_EMBEDDING_MIN_COSINE

    const semanticScores: MemorySemanticScore[] = []
    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i]!
      const vec = cachedMap.get(chunkHashes[i]!)
      if (!vec || vec.length !== queryVector.length) continue
      const sim = cosineSimilarity(queryVector, vec)
      if (sim >= minCosine) {
        semanticScores.push({
          workspaceSlug: chunk.workspaceSlug,
          target: chunk.target,
          startLine: chunk.startLine,
          score: sim,
        })
      }
    }

    return searchMemoryHybrid(trimmed, workspaceSlug, limit, {
      ...options,
      semanticScorer: () => semanticScores,
    })
  } catch (error) {
    console.warn('[MemoryEmbedding] 本地/局域网 Embedding 语义路不可用，自动降级为词法+FTS5+图扩散检索:', error)
    return searchMemoryHybrid(trimmed, workspaceSlug, limit, options)
  }
}
