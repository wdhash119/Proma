import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clearMemoryIndex } from './memory-index-service'
import { peekWorkspaceMemoryDirectory, setMemoryRootsForTesting } from './memory-service'
import {
  DEFAULT_LOCAL_EMBEDDING_BASE_URL,
  assertLocalEmbeddingUrl,
  cosineSimilarity,
  requestLocalEmbeddings,
  resolveOpenAiEmbeddingsEndpoint,
  searchMemoryHybridAsync,
} from './memory-local-embedding'

const makeTestUrl = (host: string, port?: number, path = '', scheme = 'http:'): string =>
  `${scheme}//${host}${port ? `:${port}` : ''}${path}`

describe('memory-local-embedding (OpenAI 兼容本地/局域网 Embedding 语义路与隐私边界)', () => {
  const testSlug = `test-local-embed-${Date.now()}`
  let tempDir = ''
  let dbPath = ''

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'proma-local-embed-'))
    dbPath = join(tempDir, 'memory-index.sqlite')
    // 使用临时记忆根目录，避免在真实 ~/.proma/agent-workspaces 下创建或清理文件
    const globalMemoryDir = join(tempDir, 'global')
    const projectMemoryRoot = join(tempDir, 'workspaces')
    setMemoryRootsForTesting({
      globalMemoryDir,
      projectMemoryDir: (slug: string) => join(projectMemoryRoot, slug, 'memory'),
    })
    const memDir = peekWorkspaceMemoryDirectory(testSlug)
    mkdirSync(memDir, { recursive: true })

    writeFileSync(
      join(memDir, 'MEMORY.md'),
      '# 项目记忆索引\n- [[alpha.md]]\n- [[bridge.md]]\n- [[gamma.md]]\n',
      'utf-8',
    )
    writeFileSync(
      join(memDir, 'alpha.md'),
      [
        '# Alpha',
        '',
        '## 熔断降级策略',
        '- 网关超时触发自动降级保护，联动 [[bridge.md]] 的限流配置。',
      ].join('\n'),
      'utf-8',
    )
    writeFileSync(
      join(memDir, 'bridge.md'),
      [
        '# Bridge',
        '',
        '## 令牌桶限流器',
        '- 令牌桶限流器同时承接 [[alpha.md]] 降级流量并向 [[gamma.md]] 上报指标。',
      ].join('\n'),
      'utf-8',
    )
    writeFileSync(
      join(memDir, 'gamma.md'),
      [
        '# Gamma',
        '',
        '## 遥测指标归档',
        '- 遥测系统按分钟归档异常丢包率，来源 [[bridge.md]]。',
      ].join('\n'),
      'utf-8',
    )
  })

  afterEach(() => {
    clearMemoryIndex(dbPath)
    setMemoryRootsForTesting(undefined)
    rmSync(tempDir, { recursive: true, force: true })
  })

  test('assertLocalEmbeddingUrl 允许本机回环与同局域网私有地址，并严格拦截公网地址', () => {
    expect(assertLocalEmbeddingUrl('')).toBe(DEFAULT_LOCAL_EMBEDDING_BASE_URL)
    expect(assertLocalEmbeddingUrl(makeTestUrl('localhost', 8000, '/v1'))).toBe(makeTestUrl('localhost', 8000, '/v1'))
    expect(assertLocalEmbeddingUrl(`${makeTestUrl('127.0.0.1', 8080, '/v1')}/`)).toBe(makeTestUrl('127.0.0.1', 8080, '/v1'))
    expect(assertLocalEmbeddingUrl(makeTestUrl('[::1]', 8000, '/v1'))).toBe(makeTestUrl('[::1]', 8000, '/v1'))
    // RFC 1918 局域网地址与内网主机名
    expect(assertLocalEmbeddingUrl(makeTestUrl('192.168.1.50', 8000, '/v1'))).toBe(makeTestUrl('192.168.1.50', 8000, '/v1'))
    expect(assertLocalEmbeddingUrl(makeTestUrl('10.0.0.8', 8000, '/v1'))).toBe(makeTestUrl('10.0.0.8', 8000, '/v1'))
    expect(assertLocalEmbeddingUrl(makeTestUrl('172.16.8.12', 8000, '/v1'))).toBe(makeTestUrl('172.16.8.12', 8000, '/v1'))
    expect(assertLocalEmbeddingUrl(makeTestUrl('ws-devguet', 8000, '/v1'))).toBe(makeTestUrl('ws-devguet', 8000, '/v1'))
    expect(assertLocalEmbeddingUrl(makeTestUrl('gpu-box.local', 8000, '/v1'))).toBe(makeTestUrl('gpu-box.local', 8000, '/v1'))

    // 严格拦截公网域名与公网 IP
    expect(() => assertLocalEmbeddingUrl(makeTestUrl('api.openai.com', 443, '/v1', 'https:'))).toThrow('本机回环或同局域网私有地址')
    expect(() => assertLocalEmbeddingUrl(makeTestUrl('example.com', 443, '', 'https:'))).toThrow('本机回环或同局域网私有地址')
    expect(() => assertLocalEmbeddingUrl(makeTestUrl('8.8.8.8', 8000, '/v1'))).toThrow('本机回环或同局域网私有地址')
    expect(() => assertLocalEmbeddingUrl(makeTestUrl('172.32.0.1', 8000, '/v1'))).toThrow('本机回环或同局域网私有地址')
  })

  test('resolveOpenAiEmbeddingsEndpoint 自动规范化 /v1 路径避免重复拼接', () => {
    expect(resolveOpenAiEmbeddingsEndpoint(makeTestUrl('192.168.1.50', 8000))).toBe(makeTestUrl('192.168.1.50', 8000, '/v1/embeddings'))
    expect(resolveOpenAiEmbeddingsEndpoint(makeTestUrl('192.168.1.50', 8000, '/v1'))).toBe(makeTestUrl('192.168.1.50', 8000, '/v1/embeddings'))
    expect(resolveOpenAiEmbeddingsEndpoint(makeTestUrl('192.168.1.50', 8000, '/v1/embeddings'))).toBe(makeTestUrl('192.168.1.50', 8000, '/v1/embeddings'))
  })

  test('cosineSimilarity 正确处理同向、正交与空/不等长向量', () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1, 6)
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0, 6)
    expect(cosineSimilarity([], [])).toBe(0)
    expect(cosineSimilarity([1, 2], [1])).toBe(0)
  })

  test('requestLocalEmbeddings 显式开启回退时：OpenAI 404 后回退 Ollama /api/embed', async () => {
    const calledPaths: string[] = []
    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const pathname = new URL(url).pathname
      calledPaths.push(pathname)
      if (pathname.endsWith('/v1/embeddings')) {
        return new Response(JSON.stringify({ error: 'not found' }), { status: 404 })
      }
      return new Response(
        JSON.stringify({
          embeddings: [
            [1, 0],
            [0, 1],
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }) as typeof fetch

    const vectors = await requestLocalEmbeddings(['hello', 'world'], {
      baseUrl: makeTestUrl('192.168.1.50', 11434, '/v1'),
      model: 'bge-m3',
      ollamaFallbackEnabled: true,
      fetchImpl: mockFetch,
    })

    expect(calledPaths).toEqual(['/v1/embeddings', '/api/embed'])
    expect(vectors).toEqual([[1, 0], [0, 1]])
  })

  test('requestLocalEmbeddings 默认不回退 Ollama：404 时仅请求 /v1/embeddings 并抛错', async () => {
    const calledPaths: string[] = []
    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const pathname = new URL(url).pathname
      calledPaths.push(pathname)
      return new Response(JSON.stringify({ error: 'not found' }), { status: 404 })
    }) as typeof fetch

    await expect(requestLocalEmbeddings(['hello'], {
      baseUrl: makeTestUrl('192.168.1.50', 11434, '/v1'),
      model: 'bge-m3',
      fetchImpl: mockFetch,
    })).rejects.toThrow('Ollama 回退未开启')
    expect(calledPaths).toEqual(['/v1/embeddings'])
  })

  test('requestLocalEmbeddings 显式开启回退时禁止重定向且网络异常也回退 Ollama', async () => {
    const seenInits: Array<RequestInit | undefined> = []
    let callCount = 0
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seenInits.push(init)
      callCount += 1
      if (callCount === 1) throw new Error('ECONNRESET')
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      expect(new URL(url).pathname).toBe('/api/embed')
      return new Response(
        JSON.stringify({ embeddings: [[1, 2]] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }) as typeof fetch

    const vectors = await requestLocalEmbeddings(['hello'], {
      baseUrl: makeTestUrl('127.0.0.55', 8000, '/v1'),
      ollamaFallbackEnabled: true,
      fetchImpl: mockFetch,
    })
    expect(vectors).toEqual([[1, 2]])
    expect(callCount).toBe(2)
    expect(seenInits[0]?.redirect).toBe('error')
    expect(seenInits[1]?.redirect).toBe('error')
  })

  test('缺失小节按 batchSize 分批嵌入并逐批写入缓存，第二批起不再重复携带查询文本', async () => {
    const batchSizes: number[] = []
    const mockFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { input?: string[] }
      const inputs = Array.isArray(parsed.input) ? parsed.input : []
      batchSizes.push(inputs.length)
      return new Response(
        JSON.stringify({
          data: inputs.map((text, index) => ({ index, embedding: text.includes('熔断降级') ? [1, 0] : [0, 1] })),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }) as typeof fetch

    await searchMemoryHybridAsync('弹性保护与可观测性', testSlug, 10, {
      dbPath,
      localEmbedding: {
        enabled: true,
        baseUrl: makeTestUrl('127.0.0.56', 8000, '/v1'),
        model: 'bge-m3',
        batchSize: 2,
        fetchImpl: mockFetch,
      },
    })
    // 首批 = 查询 + 2 小节，后续批次只含小节文本
    expect(batchSizes.length).toBeGreaterThan(1)
    expect(batchSizes[0]).toBe(3)
    expect(batchSizes.slice(1).every((size) => size <= 2)).toBe(true)
  })

  test('零词法重叠查询通过局域网 OpenAI 兼容服务召回种子并触发二跳图谱桥接，且二次查询命中 SQLite 向量缓存', async () => {
    const batchSizes: number[] = []
    const calledPaths: string[] = []
    const encodeText = (text: string): number[] => {
      // 模拟语义空间：无任何共同词法的“弹性保护与可观测性”同时贴近 alpha.md 与 gamma.md
      if (text.includes('弹性保护与可观测性')) return [0.7, 0.7, 0]
      if (text.includes('熔断降级策略')) return [1, 0, 0]
      if (text.includes('遥测指标归档')) return [0, 1, 0]
      if (text.includes('令牌桶限流器')) return [0, 0, 1]
      return [0, 0, 1]
    }

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      calledPaths.push(new URL(url).pathname)
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { input?: string[] }
      const inputs = Array.isArray(parsed.input) ? parsed.input : []
      batchSizes.push(inputs.length)
      return new Response(
        JSON.stringify({
          data: inputs.map((text, index) => ({ index, embedding: encodeText(text) })),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }) as typeof fetch

    // 首次检索：走局域网 OpenAI 兼容 /v1/embeddings，命中 alpha.md 与 gamma.md，并经图扩散物化 bridge.md
    const firstHits = await searchMemoryHybridAsync('弹性保护与可观测性', testSlug, 10, {
      dbPath,
      localEmbedding: {
        enabled: true,
        baseUrl: makeTestUrl('192.168.1.50', 8000, '/v1'),
        model: 'Qwen3-Embedding-0.6B',
        minCosineSimilarity: 0.5,
        fetchImpl: mockFetch,
      },
    })

    const targets = firstHits.map((h) => h.target)
    expect(calledPaths[0]).toBe('/v1/embeddings')
    expect(targets).toContain('alpha.md')
    expect(targets).toContain('gamma.md')
    expect(firstHits.some((h) => h.target === 'bridge.md' && h.matchRole === 'bridge')).toBe(true)
    expect(batchSizes[0]).toBeGreaterThan(1)

    // 二次检索：所有小节向量已命中 SQLite 缓存，仅对查询文本发起 1 条向量请求
    const secondHits = await searchMemoryHybridAsync('弹性保护与可观测性', testSlug, 10, {
      dbPath,
      localEmbedding: {
        enabled: true,
        baseUrl: makeTestUrl('192.168.1.50', 8000, '/v1'),
        model: 'Qwen3-Embedding-0.6B',
        minCosineSimilarity: 0.5,
        fetchImpl: mockFetch,
      },
    })

    expect(batchSizes[1]).toBe(1)
    expect(secondHits.map((h) => h.target)).toContain('alpha.md')
  })

  test('本地/局域网 Embedding 服务不可达时静默降级至标准词法+FTS5检索，且关闭状态下零网络调用', async () => {
    let fetchCalls = 0
    const failingFetch = (async () => {
      fetchCalls += 1
      throw new Error('ECONNREFUSED')
    }) as unknown as typeof fetch

    // 关闭状态：不触发任何 fetch
    const disabledHits = await searchMemoryHybridAsync('熔断降级', testSlug, 10, {
      dbPath,
      localEmbedding: {
        enabled: false,
        fetchImpl: failingFetch,
      },
    })
    expect(fetchCalls).toBe(0)
    expect(disabledHits.some((h) => h.target === 'alpha.md')).toBe(true)

    // 开启但服务离线：自动降级返回词法+FTS5结果且不抛错
    const degradedHits = await searchMemoryHybridAsync('熔断降级', testSlug, 10, {
      dbPath,
      localEmbedding: {
        enabled: true,
        baseUrl: makeTestUrl('192.168.1.50', 8000, '/v1'),
        fetchImpl: failingFetch,
      },
    })
    expect(fetchCalls).toBeGreaterThan(0)
    expect(degradedHits.some((h) => h.target === 'alpha.md')).toBe(true)
  })
})
