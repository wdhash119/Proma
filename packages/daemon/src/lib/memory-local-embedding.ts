/**
 * 可选本地 / 同局域网 Embedding 语义检索路（默认关闭，优先 OpenAI 兼容 `/v1/embeddings`）。
 *
 * 设计约束：
 * 1. 隐私边界：仅允许本机回环（localhost / 127.0.0.1 / [::1]）或同局域网私有地址
 *    （RFC 1918 10.x / 172.16-31.x / 192.168.x、Link-Local 169.254.x、IPv6 ULA/LLA、.local/.lan 或无点内网主机名），
 *    严格拦截公网域名与公网 IP，绝不向外部公网服务外发记忆正文。
 * 2. 协议优先：默认调用 OpenAI 兼容 `/v1/embeddings`（自动规范化末尾 `/v1` 或 `/v1/embeddings`），
 *    仅在返回 404 或结构不兼容时回退尝试 Ollama `/api/embed`。
 * 3. 纯派生缓存：小节向量按 `(model_id, sha256(heading + content))` 缓存于 `cache/memory-index.sqlite`
 *    的 `memory_chunk_embeddings` 表，可随时删除重建，不承载真相。
 * 4. 自动降级：服务未启动、超时（默认 5s）或接口异常时，静默回退至标准 `searchMemoryHybrid`（词法 + FTS5 + 局部图扩散）。
 */

import { createHash } from 'node:crypto'
import { getWorkspaceMemorySettings } from './agent-workspace-manager'
import {
  listMemoryChunksForEmbedding,
  loadCachedChunkEmbeddings,
  saveCachedChunkEmbeddings,
  searchMemoryHybrid,
  type MemoryHybridSearchHit,
  type MemoryHybridSearchOptions,
  type MemorySemanticScore,
} from './memory-index-service'

const DEFAULT_SCHEME = 'http:'
const DEFAULT_HOST = '127.0.0.1'
const DEFAULT_OPENAI_COMPAT_PORT = 8000

export const DEFAULT_LOCAL_EMBEDDING_BASE_URL = `${DEFAULT_SCHEME}//${DEFAULT_HOST}:${DEFAULT_OPENAI_COMPAT_PORT}/v1`
export const DEFAULT_LOCAL_EMBEDDING_MODEL = 'bge-m3'
export const LOCAL_EMBEDDING_TIMEOUT_MS = 5000
export const LOCAL_EMBEDDING_MIN_COSINE = 0.25

const ALLOWED_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])
const LAN_HOSTNAME_SUFFIXES = ['.local', '.lan', '.internal', '.home.arpa']

export interface LocalEmbeddingRuntimeConfig {
  enabled: boolean
  baseUrl?: string
  model?: string
  timeoutMs?: number
  minCosineSimilarity?: number
  fetchImpl?: typeof fetch
}

export interface SearchMemoryHybridAsyncOptions extends MemoryHybridSearchOptions {
  /** 显式覆盖工作区本地/局域网 Embedding 配置（测试或调用方直传用）。 */
  localEmbedding?: LocalEmbeddingRuntimeConfig
}

function parseIpv4Octets(hostname: string): [number, number, number, number] | null {
  const parts = hostname.split('.')
  if (parts.length !== 4) return null
  const octets: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const value = Number(part)
    if (!Number.isInteger(value) || value < 0 || value > 255) return null
    octets.push(value)
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!]
}

function isPrivateOrLanHostname(rawHostname: string): boolean {
  const hostname = rawHostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!hostname) return false
  if (ALLOWED_LOOPBACK_HOSTS.has(rawHostname.toLowerCase()) || ALLOWED_LOOPBACK_HOSTS.has(hostname)) {
    return true
  }

  // IPv4 私有网段与链路本地网段：127.0.0.0/8, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 169.254.0.0/16
  const ipv4 = parseIpv4Octets(hostname)
  if (ipv4) {
    const [a, b] = ipv4
    if (a === 127 || a === 10) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 169 && b === 254) return true
    return false
  }

  // IPv6 回环、ULA（fc00::/7）与链路本地（fe80::/10）
  if (hostname.includes(':')) {
    return (
      hostname === '::1' ||
      hostname.startsWith('fc') ||
      hostname.startsWith('fd') ||
      hostname.startsWith('fe80:')
    )
  }

  // 局域网 mDNS / 内网后缀或无点单段主机名（如 ws-devguet）
  if (LAN_HOSTNAME_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) {
    return true
  }
  if (!hostname.includes('.') && /^[a-z0-9-]+$/i.test(hostname)) {
    return true
  }

  return false
}

/**
 * 校验并规范化本地 / 同局域网 Embedding 服务地址：
 * 仅允许本机回环或局域网私有地址，禁止公网地址。
 */
export function assertLocalEmbeddingUrl(rawUrl?: string): string {
  const trimmed = (rawUrl ?? '').trim()
  if (!trimmed) return DEFAULT_LOCAL_EMBEDDING_BASE_URL

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('本地/局域网 Embedding 服务地址格式无效，请提供合法的本机或局域网地址')
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Embedding 服务地址仅支持 http 或 https 协议')
  }

  if (!isPrivateOrLanHostname(parsed.hostname)) {
    throw new Error('Embedding 语义路仅允许本机回环或同局域网私有地址（如 localhost / 127.0.0.1 / 192.168.x.x / 10.x.x.x），禁止向公网发送记忆正文')
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, '')
  return `${parsed.origin}${normalizedPath}`
}

/** 根据用户配置的基地址解析 OpenAI 兼容 `/v1/embeddings` 完整端点（避免重复拼接 `/v1`）。 */
export function resolveOpenAiEmbeddingsEndpoint(normalizedBaseUrl: string): string {
  const lower = normalizedBaseUrl.toLowerCase()
  if (lower.endsWith('/embeddings')) return normalizedBaseUrl
  if (lower.endsWith('/v1')) return `${normalizedBaseUrl}/embeddings`
  return `${normalizedBaseUrl}/v1/embeddings`
}

/** 根据用户配置的基地址解析 Ollama `/api/embed` 回退端点。 */
export function resolveOllamaEmbedEndpoint(normalizedBaseUrl: string): string {
  const stripped = normalizedBaseUrl.replace(/\/v1(\/embeddings)?$/i, '')
  return `${stripped}/api/embed`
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
    })
    let payload: unknown = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    return { status: response.status, ok: response.ok, payload }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 调用本机或同局域网 Embedding 服务批量生成文本向量。
 * 默认优先请求 OpenAI 兼容 `/v1/embeddings`；若端点不存在（404）或结构不匹配，则自动回退尝试 Ollama `/api/embed`。
 */
export async function requestLocalEmbeddings(
  texts: string[],
  config: {
    baseUrl?: string
    model?: string
    timeoutMs?: number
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

  const openAiUrl = resolveOpenAiEmbeddingsEndpoint(baseUrl)
  const openAiRes = await fetchJsonWithTimeout(
    openAiUrl,
    { model, input: texts },
    timeoutMs,
    fetchImpl,
  )
  if (openAiRes.ok) {
    const vectors = parseOpenAiEmbedResponse(openAiRes.payload, texts.length)
    if (vectors) return vectors
  }

  const ollamaUrl = resolveOllamaEmbedEndpoint(baseUrl)
  const ollamaRes = await fetchJsonWithTimeout(
    ollamaUrl,
    { model, input: texts },
    timeoutMs,
    fetchImpl,
  )
  if (ollamaRes.ok) {
    const vectors = parseOllamaEmbedResponse(ollamaRes.payload, texts.length)
    if (vectors) return vectors
  }

  throw new Error(
    `本地/局域网 Embedding 请求失败（OpenAI 兼容状态 ${openAiRes.status}，Ollama 回退状态 ${ollamaRes.status}）`,
  )
}

function resolveWorkspaceEmbeddingConfig(
  workspaceSlug: string | undefined,
  override?: LocalEmbeddingRuntimeConfig,
): LocalEmbeddingRuntimeConfig {
  if (override) return override
  const slug = workspaceSlug?.trim()
  if (!slug) return { enabled: false }
  try {
    const settings = getWorkspaceMemorySettings(slug)
    return {
      enabled: settings.localEmbeddingEnabled === true,
      baseUrl: settings.localEmbeddingBaseUrl,
      model: settings.localEmbeddingModel,
    }
  } catch {
    return { enabled: false }
  }
}

/**
 * 异步混合记忆检索：
 * - 当工作区未开启本地/局域网 Embedding（默认）时，零开销直接委托 `searchMemoryHybrid`。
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

  const runtimeConfig = resolveWorkspaceEmbeddingConfig(workspaceSlug, options?.localEmbedding)
  if (!runtimeConfig.enabled) {
    return searchMemoryHybrid(trimmed, workspaceSlug, limit, options)
  }

  try {
    const model = (runtimeConfig.model ?? '').trim() || DEFAULT_LOCAL_EMBEDDING_MODEL
    const dbOptions = {
      ...(options?.dbPath ? { dbPath: options.dbPath } : {}),
      ...(options?.openDatabase ? { openDatabase: options.openDatabase } : {}),
    }

    const chunks = listMemoryChunksForEmbedding(workspaceSlug, dbOptions)
    if (chunks.length === 0) {
      return searchMemoryHybrid(trimmed, workspaceSlug, limit, options)
    }

    const chunkHashes = chunks.map((chunk) => computeChunkContentHash(chunk))
    const cachedMap = loadCachedChunkEmbeddings(model, chunkHashes, dbOptions)

    const missingIndices: number[] = []
    const missingTexts: string[] = []
    const seenMissingHash = new Map<string, number>()
    for (let i = 0; i < chunks.length; i += 1) {
      const hash = chunkHashes[i]!
      if (cachedMap.has(hash) || seenMissingHash.has(hash)) continue
      seenMissingHash.set(hash, missingIndices.length)
      missingIndices.push(i)
      const chunk = chunks[i]!
      const text = chunk.heading ? `${chunk.heading}\n${chunk.content}` : chunk.content
      missingTexts.push(text.slice(0, 2000))
    }

    const batchInputs = [trimmed, ...missingTexts]
    const vectors = await requestLocalEmbeddings(batchInputs, {
      baseUrl: runtimeConfig.baseUrl,
      model,
      timeoutMs: runtimeConfig.timeoutMs,
      fetchImpl: runtimeConfig.fetchImpl,
    })

    const queryVector = vectors[0]
    if (!queryVector || queryVector.length === 0) {
      return searchMemoryHybrid(trimmed, workspaceSlug, limit, options)
    }

    const newlyComputed: Array<{ contentHash: string; vector: number[] }> = []
    for (let j = 0; j < missingIndices.length; j += 1) {
      const chunkIdx = missingIndices[j]!
      const hash = chunkHashes[chunkIdx]!
      const vec = vectors[j + 1]
      if (!vec || vec.length === 0) continue
      cachedMap.set(hash, vec)
      newlyComputed.push({ contentHash: hash, vector: vec })
    }
    if (newlyComputed.length > 0) {
      saveCachedChunkEmbeddings(model, newlyComputed, dbOptions)
    }

    const minCosine = typeof runtimeConfig.minCosineSimilarity === 'number'
      ? runtimeConfig.minCosineSimilarity
      : LOCAL_EMBEDDING_MIN_COSINE

    const semanticScores: MemorySemanticScore[] = []
    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i]!
      const vec = cachedMap.get(chunkHashes[i]!)
      if (!vec) continue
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
