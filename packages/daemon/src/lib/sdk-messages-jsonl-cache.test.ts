import { afterAll, describe, expect, test } from 'bun:test'
import { appendFileSync, closeSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import type { SDKMessage } from '@proma/shared'
import {
  SDK_MESSAGES_PREFIX_SAMPLE_BYTES,
  SdkMessagesJsonlCache,
  estimateSdkMessageBytes,
  type SdkMessagesCacheIo,
  type SdkMessagesFileStats,
  type SdkMessagesJsonlCacheOptions,
} from './sdk-messages-jsonl-cache'
import { parseJsonlBytesLenientAsync } from './sdk-messages-jsonl-parse-async'

const tempDir = mkdtempSync(join(os.tmpdir(), 'proma-sdk-jsonl-cache-'))
let fileSeq = 0

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

function nextFile(name: string): string {
  fileSeq += 1
  return join(tempDir, `${fileSeq}-${name}.jsonl`)
}

function row(message: Record<string, unknown>): string {
  return JSON.stringify(message)
}

function writeRows(filePath: string, rows: string[]): void {
  writeFileSync(filePath, rows.join('\n') + '\n', 'utf-8')
}

function createCache(overrides: Partial<SdkMessagesJsonlCacheOptions> = {}): {
  cache: SdkMessagesJsonlCache
  parseBatches: string[][]
} {
  const parseBatches: string[][] = []
  const cache = new SdkMessagesJsonlCache({
    maxEntries: 8,
    maxTotalBytes: 1024 * 1024,
    parseLines: (lines) => {
      parseBatches.push([...lines])
      const records: SDKMessage[] = []
      for (const line of lines) {
        try {
          records.push(JSON.parse(line) as SDKMessage)
        } catch {
          // 模拟调用方的容错解析：损坏行/半行跳过。
        }
      }
      return records
    },
    ...overrides,
  })
  return { cache, parseBatches }
}

interface RecordingIo {
  io: Partial<SdkMessagesCacheIo>
  fullReads: string[]
  rangeReads: Array<{ path: string; start: number; length: number }>
}

/** 记录全量读取与区间读取，证明追加路径不会整文件读取。 */
function createRecordingIo(): RecordingIo {
  const fullReads: string[] = []
  const rangeReads: Array<{ path: string; start: number; length: number }> = []
  const io: Partial<SdkMessagesCacheIo> = {
    readAll: async (filePath) => {
      fullReads.push(filePath)
      return readFileSync(filePath)
    },
    readRange: async (filePath, start, length) => {
      rangeReads.push({ path: filePath, start, length })
      if (length <= 0) return Buffer.alloc(0)
      const fd = openSync(filePath, 'r')
      try {
        const buffer = Buffer.alloc(length)
        const bytesRead = readSync(fd, buffer, 0, length, start)
        return bytesRead === length ? buffer : buffer.subarray(0, bytesRead)
      } finally {
        closeSync(fd)
      }
    },
  }
  return { io, fullReads, rangeReads }
}

function messageFromLine(line: string): SDKMessage {
  return JSON.parse(line) as SDKMessage
}

describe('SdkMessagesJsonlCache 缓存命中与优先级', () => {
  test('Given 磁盘签名未变化 When lookup Then 返回同一数组且不重新解析', () => {
    const filePath = nextFile('lookup-hit')
    writeRows(filePath, [row({ type: 'user', text: '一' })])
    const { cache, parseBatches } = createCache()
    const stats = statSync(filePath)

    const first = cache.readSync(filePath, stats, 'ctx')
    const second = cache.lookup(filePath, stats)

    expect(first.incremental).toBe(false)
    expect(second).toBe(first.messages)
    expect(parseBatches).toHaveLength(1)
    expect(parseBatches[0]).toHaveLength(1)
  })

  test('Given 会话已缓存 When invalidate Then 下次读取全量解析而非增量', () => {
    const filePath = nextFile('invalidate')
    writeRows(filePath, [row({ type: 'user', text: '一' })])
    const { cache, parseBatches } = createCache()

    const first = cache.readSync(filePath, statSync(filePath), 'ctx')
    cache.invalidate(filePath)
    appendFileSync(filePath, row({ type: 'assistant', text: '二' }) + '\n', 'utf-8')
    const second = cache.readSync(filePath, statSync(filePath), 'ctx')

    expect(second.incremental).toBe(false)
    expect(parseBatches).toHaveLength(2)
    expect(parseBatches[1]).toHaveLength(2)
    expect(second.messages[0]).not.toBe(first.messages[0])
  })
})

describe('SdkMessagesJsonlCache 追加增量解析', () => {
  test('Given 缓存已解析前缀 When 文件追加完整行 Then 只解析新增尾部并复用前缀对象', () => {
    const filePath = nextFile('append')
    writeRows(filePath, [row({ type: 'user', text: '第一轮' }), row({ type: 'assistant', text: '第一轮回复' })])
    const { cache, parseBatches } = createCache()

    const first = cache.readSync(filePath, statSync(filePath), 'session-a')
    appendFileSync(filePath, row({ type: 'user', text: '第二轮' }) + '\n', 'utf-8')
    const second = cache.readSync(filePath, statSync(filePath), 'session-a')

    expect(second.incremental).toBe(true)
    expect(parseBatches).toHaveLength(2)
    expect(parseBatches[1]).toEqual([row({ type: 'user', text: '第二轮' })])
    expect(second.messages).toHaveLength(3)
    expect(second.messages[0]).toBe(first.messages[0]!)
    expect(second.messages[1]).toBe(first.messages[1]!)
    expect(second.messages).not.toBe(first.messages)
    // 旧数组保持不变，避免调用方持有的历史快照被就地改写。
    expect(first.messages).toHaveLength(2)
  })

  test('Given 两次追加之间未读取 When 一次读取 Then 合并全部新增行且顺序正确', () => {
    const filePath = nextFile('multi-append')
    writeRows(filePath, [row({ type: 'user', text: '起点' })])
    const { cache, parseBatches } = createCache()
    const first = cache.readSync(filePath, statSync(filePath), 'ctx')

    appendFileSync(filePath, row({ type: 'assistant', text: '一' }) + '\n', 'utf-8')
    appendFileSync(filePath, row({ type: 'user', text: '二' }) + '\n', 'utf-8')
    const second = cache.readSync(filePath, statSync(filePath), 'ctx')

    expect(second.incremental).toBe(true)
    expect(parseBatches).toHaveLength(2)
    expect(parseBatches[1]).toEqual([
      row({ type: 'assistant', text: '一' }),
      row({ type: 'user', text: '二' }),
    ])
    expect(second.messages.map((message) => (message as { text?: string }).text)).toEqual(['起点', '一', '二'])
    expect(second.messages[0]).toBe(first.messages[0]!)
  })

  test('Given 前缀包含多字节 UTF-8 When 追加中文与 emoji 行 Then 字节偏移不破坏行边界', () => {
    const filePath = nextFile('utf8')
    const firstRow = row({ type: 'user', text: '你好🙂世界' })
    const secondRow = row({ type: 'assistant', text: '追加中文🚀内容' })
    const thirdRow = row({ type: 'user', text: '第三行漢字' })
    writeRows(filePath, [firstRow])
    const { cache, parseBatches } = createCache()

    const first = cache.readSync(filePath, statSync(filePath), 'ctx')
    appendFileSync(filePath, secondRow + '\n', 'utf-8')
    const second = cache.readSync(filePath, statSync(filePath), 'ctx')
    appendFileSync(filePath, thirdRow + '\n', 'utf-8')
    const third = cache.readSync(filePath, statSync(filePath), 'ctx')

    expect(second.incremental).toBe(true)
    expect(third.incremental).toBe(true)
    expect(parseBatches[1]).toEqual([secondRow])
    expect(parseBatches[2]).toEqual([thirdRow])
    expect(second.messages[0]).toBe(first.messages[0]!)
    expect(second.messages[1]).toBe(third.messages[1]!)
    expect(second.messages.map((message) => (message as { text?: string }).text)).toEqual(['你好🙂世界', '追加中文🚀内容'])
    expect(third.messages.map((message) => (message as { text?: string }).text)).toEqual(['你好🙂世界', '追加中文🚀内容', '第三行漢字'])
  })

  test('Given 空文件 When 追加首行 Then 从空前缀增量解析', () => {
    const filePath = nextFile('empty')
    writeFileSync(filePath, '', 'utf-8')
    const { cache, parseBatches } = createCache()

    const first = cache.readSync(filePath, statSync(filePath), 'ctx')
    expect(first.messages).toEqual([])
    expect(first.incremental).toBe(false)

    appendFileSync(filePath, row({ type: 'user', text: '首行' }) + '\n', 'utf-8')
    const second = cache.readSync(filePath, statSync(filePath), 'ctx')

    expect(second.incremental).toBe(true)
    expect(parseBatches).toHaveLength(2)
    expect(second.messages).toHaveLength(1)
    expect(second.messages[0]).not.toBe(first.messages[0])
  })

  test('Given 追加尾部含损坏行 When 容错解析 Then 跳过坏行并继续推进前缀', () => {
    const filePath = nextFile('bad-tail')
    writeRows(filePath, [row({ type: 'user', text: '起点' })])
    const { cache, parseBatches } = createCache()
    const first = cache.readSync(filePath, statSync(filePath), 'ctx')

    appendFileSync(filePath, '{ 损坏行\n' + row({ type: 'assistant', text: '可读' }) + '\n', 'utf-8')
    const second = cache.readSync(filePath, statSync(filePath), 'ctx')
    expect(second.incremental).toBe(true)
    expect(second.messages.map((message) => message.type)).toEqual(['user', 'assistant'])
    expect(second.messages[0]).toBe(first.messages[0]!)

    appendFileSync(filePath, row({ type: 'user', text: '后续' }) + '\n', 'utf-8')
    const third = cache.readSync(filePath, statSync(filePath), 'ctx')
    expect(third.incremental).toBe(true)
    // 坏行不会因前缀未推进而在下一次追加时被重复解析。
    expect(parseBatches).toHaveLength(3)
    expect(parseBatches[2]).toEqual([row({ type: 'user', text: '后续' })])
    expect(third.messages).toHaveLength(3)
  })
})

describe('SdkMessagesJsonlCache 回退全量解析边界', () => {
  test('Given 外部改写前缀且文件增长 When 读取 Then 指纹不一致回退全量解析', () => {
    const filePath = nextFile('prefix-tamper')
    writeRows(filePath, [row({ type: 'user', text: '原始前缀' })])
    const { cache, parseBatches } = createCache()
    const first = cache.readSync(filePath, statSync(filePath), 'ctx')

    writeRows(filePath, [
      row({ type: 'user', text: '被外部替换的更长的前缀内容' }),
      row({ type: 'assistant', text: '新增' }),
    ])
    const second = cache.readSync(filePath, statSync(filePath), 'ctx')

    expect(second.incremental).toBe(false)
    expect(parseBatches).toHaveLength(2)
    expect(parseBatches[1]).toHaveLength(2)
    expect(second.messages[0]).not.toBe(first.messages[0])
    expect(second.messages.map((message) => (message as { text?: string }).text)).toEqual(['被外部替换的更长的前缀内容', '新增'])
  })

  test('Given 文件被截断变短 When 读取 Then 回退全量解析', () => {
    const filePath = nextFile('truncated')
    writeRows(filePath, [
      row({ type: 'user', text: '一' }),
      row({ type: 'assistant', text: '二' }),
      row({ type: 'user', text: '三' }),
    ])
    const { cache, parseBatches } = createCache()
    const first = cache.readSync(filePath, statSync(filePath), 'ctx')

    writeRows(filePath, [row({ type: 'user', text: '一' })])
    const second = cache.readSync(filePath, statSync(filePath), 'ctx')

    expect(second.incremental).toBe(false)
    expect(parseBatches).toHaveLength(2)
    expect(second.messages).toHaveLength(1)
    expect(second.messages[0]).not.toBe(first.messages[0])
  })

  test('Given 文件被等长改写 When mtime 变化 Then 回退全量解析', () => {
    const filePath = nextFile('same-size-rewrite')
    writeRows(filePath, [row({ type: 'user', text: '旧值' })])
    const { cache, parseBatches } = createCache()
    const first = cache.readSync(filePath, statSync(filePath), 'ctx')

    writeRows(filePath, [row({ type: 'user', text: '新值' })])
    const future = new Date(Date.now() + 5_000)
    utimesSync(filePath, future, future)
    const second = cache.readSync(filePath, statSync(filePath), 'ctx')

    expect(second.incremental).toBe(false)
    expect(parseBatches).toHaveLength(2)
    expect(second.messages[0]).not.toBe(first.messages[0])
    expect((second.messages[0] as { text?: string }).text).toBe('新值')
  })

  test('Given 追加尾部没有换行（半行） When 读取 Then 回退全量解析且下次仍全量', () => {
    const filePath = nextFile('partial-tail')
    writeRows(filePath, [row({ type: 'user', text: '完整行' })])
    const { cache, parseBatches } = createCache()
    const first = cache.readSync(filePath, statSync(filePath), 'ctx')

    appendFileSync(filePath, '{"type":"assistant"', 'utf-8')
    const second = cache.readSync(filePath, statSync(filePath), 'ctx')
    expect(second.incremental).toBe(false)
    expect(parseBatches).toHaveLength(2)
    expect(parseBatches[1]).toHaveLength(2)
    expect(second.messages).toHaveLength(1)
    expect(second.messages[0]).not.toBe(first.messages[0])

    // 半行被补齐为完整行后，因前缀不可复用仍需全量解析并得到完整结果。
    appendFileSync(filePath, ',"text":"补齐"}\n', 'utf-8')
    const third = cache.readSync(filePath, statSync(filePath), 'ctx')
    expect(third.incremental).toBe(false)
    expect(third.messages).toHaveLength(2)
    expect((third.messages[1] as { text?: string }).text).toBe('补齐')
  })

  test('Given 文件末尾无换行但为完整 JSON When 读取 Then 结果完整且后续增长回退全量', () => {
    const filePath = nextFile('no-trailing-newline')
    writeFileSync(filePath, row({ type: 'user', text: '无换行' }), 'utf-8')
    const { cache, parseBatches } = createCache()

    const first = cache.readSync(filePath, statSync(filePath), 'ctx')
    expect(first.incremental).toBe(false)
    expect(first.messages).toHaveLength(1)
    expect(cache.lookup(filePath, statSync(filePath))).toBe(first.messages)

    appendFileSync(filePath, '\n' + row({ type: 'assistant', text: '补换行后追加' }) + '\n', 'utf-8')
    const second = cache.readSync(filePath, statSync(filePath), 'ctx')
    expect(second.incremental).toBe(false)
    expect(parseBatches).toHaveLength(2)
    expect(parseBatches[1]).toHaveLength(2)
    expect(second.messages.map((message) => message.type)).toEqual(['user', 'assistant'])
  })
})

describe('SdkMessagesJsonlCache LRU 与预算', () => {
  test('Given 超过条目上限 When 读取新文件 Then 淘汰最久未使用条目', () => {
    const { cache } = createCache({ maxEntries: 2 })
    const files = ['a', 'b', 'c', 'd'].map((name) => nextFile(`lru-${name}`))
    for (const filePath of files) writeRows(filePath, [row({ type: 'user', text: 'x' })])

    cache.readSync(files[0]!, statSync(files[0]!), 'ctx')
    cache.readSync(files[1]!, statSync(files[1]!), 'ctx')
    // 命中 files[0] 刷新 LRU 顺序，使 files[1] 成为最旧条目。
    expect(cache.lookup(files[0]!, statSync(files[0]!))).toBeDefined()
    cache.readSync(files[2]!, statSync(files[2]!), 'ctx')

    expect(cache.lookup(files[1]!, statSync(files[1]!))).toBeUndefined()
    expect(cache.lookup(files[0]!, statSync(files[0]!))).toBeDefined()
    expect(cache.lookup(files[2]!, statSync(files[2]!))).toBeDefined()

    cache.readSync(files[3]!, statSync(files[3]!), 'ctx')
    expect(cache.lookup(files[0]!, statSync(files[0]!))).toBeUndefined()
    expect(cache.lookup(files[2]!, statSync(files[2]!))).toBeDefined()
    expect(cache.lookup(files[3]!, statSync(files[3]!))).toBeDefined()
  })

  test('Given 总估算字节超预算 When 读取新文件 Then 按 LRU 淘汰且保留最近条目', () => {
    const files = ['a', 'b'].map((name) => nextFile(`budget-${name}`))
    const line = row({ type: 'user', text: 'x'.repeat(40) })
    for (const filePath of files) writeRows(filePath, [line])
    const estimated = estimateSdkMessageBytes([messageFromLine(line)])
    const { cache } = createCache({ maxEntries: 8, maxTotalBytes: Math.floor(estimated * 1.5) })

    cache.readSync(files[0]!, statSync(files[0]!), 'ctx')
    cache.readSync(files[1]!, statSync(files[1]!), 'ctx')

    expect(cache.lookup(files[0]!, statSync(files[0]!))).toBeUndefined()
    expect(cache.lookup(files[1]!, statSync(files[1]!))).toBeDefined()
    expect(cache.getTotalEstimatedBytes()).toBe(estimated)
  })

  test('Given 文件体积大于总预算但解析估算体积更小 When 读取 Then 仍按估算体积进入缓存', () => {
    const filePath = nextFile('budget-estimated-vs-file-size')
    const message = { type: 'user', text: 'x' }
    const estimated = estimateSdkMessageBytes([message as SDKMessage])
    writeFileSync(filePath, row(message) + ' '.repeat(10_000) + '\n', 'utf-8')
    expect(statSync(filePath).size).toBeGreaterThan(estimated * 2)
    const { cache } = createCache({ maxEntries: 8, maxTotalBytes: estimated + 1 })

    const result = cache.readSync(filePath, statSync(filePath), 'ctx')

    expect(result.messages).toHaveLength(1)
    expect(cache.lookup(filePath, statSync(filePath))).toBe(result.messages)
    expect(cache.getTotalEstimatedBytes()).toBe(estimated)
  })

  test('Given 单文件估算体积超过总预算 When 读取 Then 不进入缓存但返回完整结果且不驱逐其他条目', () => {
    const small = nextFile('small')
    const big = nextFile('big')
    const smallLine = row({ type: 'user', text: '小' })
    const bigLine = row({ type: 'user', text: '大'.repeat(200) })
    writeRows(small, [smallLine])
    writeRows(big, [bigLine])
    const smallEstimate = estimateSdkMessageBytes([messageFromLine(smallLine)])
    const bigEstimate = estimateSdkMessageBytes([messageFromLine(bigLine)])
    expect(bigEstimate).toBeGreaterThan(smallEstimate + 1)
    const { cache } = createCache({ maxEntries: 8, maxTotalBytes: smallEstimate + 1 })

    cache.readSync(small, statSync(small), 'ctx')
    const bigResult = cache.readSync(big, statSync(big), 'ctx')

    expect(bigResult.messages).toHaveLength(1)
    expect(cache.lookup(big, statSync(big))).toBeUndefined()
    expect(cache.lookup(small, statSync(small))).toBeDefined()
    expect(cache.getTotalEstimatedBytes()).toBe(smallEstimate)
  })
})

describe('SdkMessagesJsonlCache 世代历史', () => {
  function generationRevisions(cache: SdkMessagesJsonlCache, filePath: string, stats: SdkMessagesFileStats): string[] {
    return (cache.lookupState(filePath, stats)?.generations ?? []).map((generation) => generation.revision)
  }

  test('Given 首次读取完成 When lookupState Then 暴露当前世代与消息数组', () => {
    const filePath = nextFile('generation-current')
    writeRows(filePath, [row({ type: 'user', text: '一' }), row({ type: 'assistant', text: '二' })])
    const { cache } = createCache()
    const stats = statSync(filePath)

    const result = cache.readSync(filePath, stats, 'ctx')
    const state = cache.lookupState(filePath, stats)

    expect(state?.messages).toBe(result.messages)
    expect(state?.generations).toHaveLength(1)
    const generation = state!.generations[0]!
    expect(generation.revision).toBe(`${stats.mtimeMs}:${stats.size}`)
    expect(generation.parsedBytes).toBe(stats.size)
    expect(generation.messageCount).toBe(2)
    expect(generation.sha256).toMatch(/^[0-9a-f]{64}$/)
  })

  test('Given 单次追加 When 增量读取 Then 保留旧世代并追加新世代且前缀对象不变', () => {
    const filePath = nextFile('generation-append')
    writeRows(filePath, [row({ type: 'user', text: '一' }), row({ type: 'assistant', text: '二' })])
    const { cache } = createCache()
    const firstStats = statSync(filePath)
    const first = cache.readSync(filePath, firstStats, 'ctx')

    appendFileSync(filePath, row({ type: 'user', text: '三' }) + '\n', 'utf-8')
    const secondStats = statSync(filePath)
    const second = cache.readSync(filePath, secondStats, 'ctx')
    const state = cache.lookupState(filePath, secondStats)

    expect(second.incremental).toBe(true)
    expect(second.messages[0]).toBe(first.messages[0]!)
    expect(state?.generations.map((generation) => generation.messageCount)).toEqual([2, 3])
    expect(generationRevisions(cache, filePath, secondStats)).toEqual([
      `${firstStats.mtimeMs}:${firstStats.size}`,
      `${secondStats.mtimeMs}:${secondStats.size}`,
    ])
    expect(state?.generations[0]!.parsedBytes).toBe(firstStats.size)
    expect(state?.generations[1]!.parsedBytes).toBe(secondStats.size)
  })

  test('Given 连续多次追加 When 携带最早 revision 读取 Then 命中世代并返回旧基线', () => {
    const filePath = nextFile('generation-chain')
    writeRows(filePath, [row({ type: 'user', text: '起点' })])
    const { cache } = createCache()
    const firstStats = statSync(filePath)
    cache.readSync(filePath, firstStats, 'ctx')
    const firstRevision = `${firstStats.mtimeMs}:${firstStats.size}`

    appendFileSync(filePath, row({ type: 'assistant', text: '二' }) + '\n', 'utf-8')
    const secondStats = statSync(filePath)
    const second = cache.readSync(filePath, secondStats, 'ctx', {
      knownRevision: firstRevision,
      knownMessageCount: 1,
    })
    expect(second.baseGeneration?.revision).toBe(firstRevision)
    expect(second.baseGeneration?.messageCount).toBe(1)

    appendFileSync(filePath, row({ type: 'user', text: '三' }) + '\n', 'utf-8')
    const thirdStats = statSync(filePath)
    const third = cache.readSync(filePath, thirdStats, 'ctx', { knownRevision: firstRevision })
    expect(third.incremental).toBe(true)
    expect(third.messages).toHaveLength(3)
    expect(third.baseGeneration?.revision).toBe(firstRevision)
    expect(third.baseGeneration?.parsedBytes).toBe(firstStats.size)
    expect(cache.lookupState(filePath, thirdStats)?.generations.map((generation) => generation.messageCount))
      .toEqual([1, 2, 3])
    // 基线命中但条数不一致时不返回 baseGeneration。
    const mismatched = cache.readSync(filePath, thirdStats, 'ctx', {
      knownRevision: firstRevision,
      knownMessageCount: 2,
    })
    expect(mismatched.baseGeneration).toBeUndefined()
    // 未知 revision 不返回 baseGeneration。
    expect(cache.readSync(filePath, thirdStats, 'ctx', { knownRevision: 'stale-revision' }).baseGeneration)
      .toBeUndefined()
  })

  test('Given 世代数超过历史上限 When 追加新世代 Then 丢弃最旧世代且保留其余', () => {
    const filePath = nextFile('generation-evict')
    writeRows(filePath, [row({ type: 'user', text: '一' })])
    const { cache } = createCache({ generationHistoryLimit: 2 })
    const firstStats = statSync(filePath)
    cache.readSync(filePath, firstStats, 'ctx')
    const firstRevision = `${firstStats.mtimeMs}:${firstStats.size}`

    appendFileSync(filePath, row({ type: 'assistant', text: '二' }) + '\n', 'utf-8')
    const secondStats = statSync(filePath)
    cache.readSync(filePath, secondStats, 'ctx', { knownRevision: firstRevision })

    appendFileSync(filePath, row({ type: 'user', text: '三' }) + '\n', 'utf-8')
    const thirdStats = statSync(filePath)
    const third = cache.readSync(filePath, thirdStats, 'ctx', { knownRevision: firstRevision })

    expect(third.baseGeneration).toBeUndefined()
    const state = cache.lookupState(filePath, thirdStats)
    expect(state?.generations.map((generation) => generation.messageCount)).toEqual([2, 3])
    const secondRevision = `${secondStats.mtimeMs}:${secondStats.size}`
    expect(generationRevisions(cache, filePath, thirdStats)).toContain(secondRevision)
    expect(generationRevisions(cache, filePath, thirdStats)).not.toContain(firstRevision)
  })

  test('Given 全量重建 Various 边界 When 读取完成 Then 世代历史重置为仅当前世代', () => {
    // 前缀改写：更长且开头不同。
    const rewritten = nextFile('generation-rewrite')
    writeRows(rewritten, [row({ type: 'user', text: '原始' })])
    const { cache: rewriteCache } = createCache()
    const rewrittenFirstStats = statSync(rewritten)
    rewriteCache.readSync(rewritten, rewrittenFirstStats, 'ctx')
    writeRows(rewritten, [row({ type: 'user', text: '被改写的更长前缀内容' }), row({ type: 'assistant', text: '新' })])
    const rewrittenSecondStats = statSync(rewritten)
    rewriteCache.readSync(rewritten, rewrittenSecondStats, 'ctx')
    expect(rewriteCache.lookupState(rewritten, rewrittenSecondStats)?.generations.map((g) => g.messageCount))
      .toEqual([2])
    expect(generationRevisions(rewriteCache, rewritten, rewrittenSecondStats))
      .toEqual([`${rewrittenSecondStats.mtimeMs}:${rewrittenSecondStats.size}`])

    // 截断。
    const truncated = nextFile('generation-truncate')
    writeRows(truncated, [row({ type: 'user', text: '一' }), row({ type: 'assistant', text: '二' })])
    const { cache: truncateCache } = createCache()
    truncateCache.readSync(truncated, statSync(truncated), 'ctx')
    writeRows(truncated, [row({ type: 'user', text: '一' })])
    const truncatedStats = statSync(truncated)
    truncateCache.readSync(truncated, truncatedStats, 'ctx')
    expect(truncateCache.lookupState(truncated, truncatedStats)?.generations).toHaveLength(1)
    expect(truncateCache.lookupState(truncated, truncatedStats)?.generations[0]?.messageCount).toBe(1)

    // 等长改写（mtime 变化）。
    const sameSize = nextFile('generation-same-size')
    writeRows(sameSize, [row({ type: 'user', text: '旧值' })])
    const { cache: sameSizeCache } = createCache()
    sameSizeCache.readSync(sameSize, statSync(sameSize), 'ctx')
    writeRows(sameSize, [row({ type: 'user', text: '新值' })])
    const future = new Date(Date.now() + 5_000)
    utimesSync(sameSize, future, future)
    const sameSizeStats = statSync(sameSize)
    sameSizeCache.readSync(sameSize, sameSizeStats, 'ctx')
    expect(sameSizeCache.lookupState(sameSize, sameSizeStats)?.generations.map((g) => g.messageCount)).toEqual([1])

    // 半行尾部：无完整换行前缀，不建立世代。
    const partial = nextFile('generation-partial')
    writeRows(partial, [row({ type: 'user', text: '完整行' })])
    const { cache: partialCache } = createCache()
    partialCache.readSync(partial, statSync(partial), 'ctx')
    appendFileSync(partial, '{"type":"assistant"', 'utf-8')
    const partialStats = statSync(partial)
    partialCache.readSync(partial, partialStats, 'ctx')
    expect(partialCache.lookupState(partial, partialStats)?.generations).toEqual([])

    // 无尾换行：同样不建立世代。
    const noNewline = nextFile('generation-no-newline')
    writeFileSync(noNewline, row({ type: 'user', text: '无换行' }), 'utf-8')
    const { cache: noNewlineCache } = createCache()
    const noNewlineStats = statSync(noNewline)
    noNewlineCache.readSync(noNewline, noNewlineStats, 'ctx')
    expect(noNewlineCache.lookupState(noNewline, noNewlineStats)?.generations).toEqual([])

    // 空文件：空前缀可增量，世代存在且条数为 0。
    const empty = nextFile('generation-empty')
    writeFileSync(empty, '', 'utf-8')
    const { cache: emptyCache } = createCache()
    const emptyStats = statSync(empty)
    emptyCache.readSync(empty, emptyStats, 'ctx')
    expect(emptyCache.lookupState(empty, emptyStats)?.generations.map((g) => g.messageCount)).toEqual([0])
    expect(emptyCache.lookupState(empty, emptyStats)?.generations[0]?.parsedBytes).toBe(0)
  })

  test('Given 缓存已含世代 When invalidate Then 条目与世代一并清除', () => {
    const filePath = nextFile('generation-invalidate')
    writeRows(filePath, [row({ type: 'user', text: '一' })])
    const { cache } = createCache()
    const stats = statSync(filePath)
    cache.readSync(filePath, stats, 'ctx')

    cache.invalidate(filePath)

    expect(cache.lookupState(filePath, stats)).toBeUndefined()
  })
})

describe('SdkMessagesJsonlCache 并发与 no-clobber', () => {
  function writeWithMtime(filePath: string, rows: string[], mtimeMs: number): void {
    writeRows(filePath, rows)
    const stamp = new Date(mtimeMs)
    utimesSync(filePath, stamp, stamp)
  }

  test('Given 同一文件并发 readAsync When 文件已追加 Then 串行完成、仅一次增量解析且世代一致', async () => {
    const filePath = nextFile('concurrent-same-stats')
    writeRows(filePath, [row({ type: 'user', text: '一' })])
    const { cache, parseBatches } = createCache()
    cache.readSync(filePath, statSync(filePath), 'ctx')

    appendFileSync(filePath, row({ type: 'assistant', text: '二' }) + '\n', 'utf-8')
    const stats = statSync(filePath)
    const [first, second] = await Promise.all([
      cache.readAsync(filePath, stats, 'ctx'),
      cache.readAsync(filePath, stats, 'ctx'),
    ])

    expect(first.messages).toHaveLength(2)
    expect(second.messages).toBe(first.messages)
    // 首次全量 + 一次增量尾部解析；第二个并发读取直接命中缓存，不重复解析。
    expect(parseBatches).toHaveLength(2)
    expect(cache.lookupState(filePath, stats)?.generations.map((generation) => generation.messageCount))
      .toEqual([1, 2])
  })

  test('Given 缓存已有较新条目 When 用旧 stats 读取（字节数与 stats 不符） Then 不覆盖较新条目与世代', async () => {
    const filePath = nextFile('no-clobber-stale-read')
    const base = 1_700_000_000_000
    writeWithMtime(filePath, [row({ type: 'user', text: '一' })], base)
    const firstStats = statSync(filePath)
    const { cache } = createCache()
    cache.readSync(filePath, firstStats, 'ctx')

    appendFileSync(filePath, row({ type: 'assistant', text: '二' }) + '\n', 'utf-8')
    writeWithMtime(filePath, [row({ type: 'user', text: '一' }), row({ type: 'assistant', text: '二' })], base + 5_000)
    const secondStats = statSync(filePath)
    expect(secondStats.mtimeMs).toBeGreaterThan(firstStats.mtimeMs)
    const second = cache.readSync(filePath, secondStats, 'ctx')
    expect(second.incremental).toBe(true)

    // 旧 stats（size/mtime 均是旧状态）读取当前已更新的文件：
    // bytes.length !== stats.size，本次结果不写缓存，也不失效较新条目。
    const stale = await cache.readAsync(filePath, firstStats, 'ctx')
    expect(stale.incremental).toBe(false)
    expect(stale.messages).toHaveLength(2)

    const state = cache.lookupState(filePath, secondStats)
    expect(state?.messages).toBe(second.messages)
    expect(state?.generations.map((generation) => generation.messageCount)).toEqual([1, 2])
  })

  test('Given 缓存条目 mtime 较新 When 用更旧 mtime 的等长 stats 读取 Then store no-clobber 保留原条目', () => {
    const filePath = nextFile('no-clobber-store')
    const base = 1_700_100_000_000
    writeWithMtime(filePath, [row({ type: 'user', text: '一' })], base)
    const { cache } = createCache()
    const stats = statSync(filePath)
    const first = cache.readSync(filePath, stats, 'ctx')

    const olderStats: SdkMessagesFileStats = { mtimeMs: stats.mtimeMs - 1_000, size: stats.size }
    const reread = cache.readSync(filePath, olderStats, 'ctx')

    // 结果仍返回给调用方，但缓存保留较新条目（同一数组对象与世代）。
    expect(reread.messages).toHaveLength(1)
    expect(cache.lookupState(filePath, stats)?.messages).toBe(first.messages)
    expect(cache.lookupState(filePath, stats)?.generations.map((generation) => generation.messageCount))
      .toEqual([1])
  })

  test('Given 缓存已有较新条目 When 旧 stats 读取期间文件再次变化（statsMatchesBytes=false） Then 不清掉较新条目', async () => {
    const filePath = nextFile('no-clobber-invalidate')
    const base = 1_700_200_000_000
    writeWithMtime(filePath, [row({ type: 'user', text: '一' })], base)
    const { cache } = createCache()
    const firstStats = statSync(filePath)
    cache.readSync(filePath, firstStats, 'ctx')

    // 写入一个更新的状态建立新条目。
    writeWithMtime(filePath, [row({ type: 'user', text: '一' }), row({ type: 'assistant', text: '二' })], base + 8_000)
    const secondStats = statSync(filePath)
    const second = cache.readSync(filePath, secondStats, 'ctx')

    // 用更旧 mtime 且 size 与当前字节不一致的 stats 模拟慢读取：
    // statsMatchesBytes=false，existing.mtimeMs > stats.mtimeMs，不失效新条目。
    const olderMismatchStats: SdkMessagesFileStats = { mtimeMs: secondStats.mtimeMs - 1_000, size: secondStats.size - 1 }
    await cache.readAsync(filePath, olderMismatchStats, 'ctx')

    const state = cache.lookupState(filePath, secondStats)
    expect(state?.messages).toBe(second.messages)
    expect(state?.generations.map((generation) => generation.messageCount)).toEqual([1, 2])
  })

  test('Given 单文件超过预算 When 用旧 revision 读取 Then 返回结果但不建立可增量历史', async () => {
    const small = nextFile('budget-delta-small')
    const big = nextFile('budget-delta-big')
    const smallLine = row({ type: 'user', text: '小' })
    const bigLine = row({ type: 'user', text: '大'.repeat(200) })
    writeRows(small, [smallLine])
    writeRows(big, [bigLine])
    const smallEstimate = estimateSdkMessageBytes([messageFromLine(smallLine)])
    const { cache } = createCache({ maxEntries: 8, maxTotalBytes: smallEstimate + 1 })

    const bigStats = statSync(big)
    const first = cache.readSync(big, bigStats, 'ctx')
    expect(first.messages).toHaveLength(1)

    appendFileSync(big, row({ type: 'assistant', text: '追加' }) + '\n', 'utf-8')
    const secondStats = statSync(big)
    const second = await cache.readAsync(big, secondStats, 'ctx', {
      knownRevision: `${bigStats.mtimeMs}:${bigStats.size}`,
      knownMessageCount: 1,
    })
    expect(second.messages).toHaveLength(2)
    expect(second.baseGeneration).toBeUndefined()
    expect(cache.lookupState(big, secondStats)).toBeUndefined()
  })
})

describe('SdkMessagesJsonlCache 异步追加去整文件读取', () => {
  test('Given 大前缀已缓存 When readAsync 读取追加 Then 只读采样窗口与尾部区间且不整文件读取', async () => {
    const filePath = nextFile('async-append-range')
    const rows = Array.from({ length: 600 }, (_, index) =>
      row({ type: 'user', text: `第${index}行-${'x'.repeat(400)}` }))
    writeRows(filePath, rows)
    const { io, fullReads, rangeReads } = createRecordingIo()
    const { cache, parseBatches } = createCache({ io })

    const first = await cache.readAsync(filePath, statSync(filePath), 'ctx')
    expect(first.incremental).toBe(false)
    expect(fullReads).toHaveLength(1)
    expect(rangeReads).toHaveLength(0)

    const prefixSize = statSync(filePath).size
    expect(prefixSize).toBeGreaterThan(SDK_MESSAGES_PREFIX_SAMPLE_BYTES * 2)
    const appendedLine = row({ type: 'assistant', text: '追加尾部' })
    appendFileSync(filePath, appendedLine + '\n', 'utf-8')
    const second = await cache.readAsync(filePath, statSync(filePath), 'ctx')

    expect(second.incremental).toBe(true)
    expect(second.messages).toHaveLength(rows.length + 1)
    expect(second.messages[0]).toBe(first.messages[0]!)
    // 追加路径不再整文件读取。
    expect(fullReads).toHaveLength(1)
    // 只读取头尾采样窗口（各 64KB）与新增尾部区间，未以单个大区间读取整个前缀。
    expect(rangeReads.some((read) => read.start === 0 && read.length === SDK_MESSAGES_PREFIX_SAMPLE_BYTES)).toBe(true)
    expect(rangeReads.some((read) =>
      read.start === prefixSize - SDK_MESSAGES_PREFIX_SAMPLE_BYTES
      && read.length === SDK_MESSAGES_PREFIX_SAMPLE_BYTES)).toBe(true)
    expect(rangeReads.some((read) => read.start === prefixSize)).toBe(true)
    expect(rangeReads.every((read) => read.length <= SDK_MESSAGES_PREFIX_SAMPLE_BYTES)).toBe(true)
    const totalRangeBytes = rangeReads.reduce((sum, read) => sum + read.length, 0)
    expect(totalRangeBytes).toBeLessThan(prefixSize)
    expect(parseBatches).toHaveLength(2)
    expect(parseBatches[1]).toEqual([appendedLine])
  })

  test('Given 注入异步解析器 When readAsync 全量与追加 Then 尾部仅传新增字节且结果与同步一致', async () => {
    const filePath = nextFile('async-parser-injection')
    const firstRows = [row({ type: 'user', text: '一' }), row({ type: 'assistant', text: '二' })]
    writeRows(filePath, firstRows)
    const asyncCalls: Buffer[] = []
    const { cache, parseBatches } = createCache({
      parseBytesAsync: async (bytes) => {
        asyncCalls.push(Buffer.from(bytes))
        return bytes
          .toString('utf-8')
          .split('\n')
          .filter((line) => line.trim())
          .map((line) => JSON.parse(line) as SDKMessage)
      },
    })

    const first = await cache.readAsync(filePath, statSync(filePath), 'ctx')
    expect(first.incremental).toBe(false)
    expect(asyncCalls).toHaveLength(1)
    expect(asyncCalls[0]!.toString('utf-8')).toBe(firstRows.join('\n') + '\n')
    expect(parseBatches).toHaveLength(0)

    const appendedLine = row({ type: 'assistant', text: '三' })
    appendFileSync(filePath, appendedLine + '\n', 'utf-8')
    const second = await cache.readAsync(filePath, statSync(filePath), 'ctx')
    expect(second.incremental).toBe(true)
    expect(second.messages).toHaveLength(3)
    expect(second.messages[0]).toBe(first.messages[0]!)
    expect(asyncCalls).toHaveLength(2)
    expect(asyncCalls[1]!.toString('utf-8')).toBe(appendedLine + '\n')
    expect(parseBatches).toHaveLength(0)
  })

  test('Given 追加路径下前缀被外部改写 When readAsync Then 采样指纹不一致回退全量读取', async () => {
    const filePath = nextFile('async-prefix-tamper')
    writeRows(filePath, [row({ type: 'user', text: '原始前缀' })])
    const { io, fullReads } = createRecordingIo()
    const { cache, parseBatches } = createCache({ io })
    const first = await cache.readAsync(filePath, statSync(filePath), 'ctx')

    writeRows(filePath, [
      row({ type: 'user', text: '被外部替换的更长的前缀内容' }),
      row({ type: 'assistant', text: '新增' }),
    ])
    const second = await cache.readAsync(filePath, statSync(filePath), 'ctx')

    expect(second.incremental).toBe(false)
    expect(fullReads).toHaveLength(2)
    expect(parseBatches).toHaveLength(2)
    expect(second.messages[0]).not.toBe(first.messages[0])
    expect(second.messages.map((message) => (message as { text?: string }).text))
      .toEqual(['被外部替换的更长的前缀内容', '新增'])
  })

  test('Given 追加路径下文件被截断 When readAsync Then 回退全量读取', async () => {
    const filePath = nextFile('async-truncated')
    writeRows(filePath, [
      row({ type: 'user', text: '一' }),
      row({ type: 'assistant', text: '二' }),
      row({ type: 'user', text: '三' }),
    ])
    const { io, fullReads } = createRecordingIo()
    const { cache, parseBatches } = createCache({ io })
    const first = await cache.readAsync(filePath, statSync(filePath), 'ctx')

    writeRows(filePath, [row({ type: 'user', text: '一' })])
    const second = await cache.readAsync(filePath, statSync(filePath), 'ctx')

    expect(second.incremental).toBe(false)
    expect(fullReads).toHaveLength(2)
    expect(parseBatches).toHaveLength(2)
    expect(second.messages).toHaveLength(1)
    expect(second.messages[0]).not.toBe(first.messages[0])
  })

  test('Given 追加路径下等长改写 When mtime 变化 Then readAsync 回退全量读取', async () => {
    const filePath = nextFile('async-same-size')
    writeRows(filePath, [row({ type: 'user', text: '旧值' })])
    const { io, fullReads } = createRecordingIo()
    const { cache, parseBatches } = createCache({ io })
    const first = await cache.readAsync(filePath, statSync(filePath), 'ctx')

    writeRows(filePath, [row({ type: 'user', text: '新值' })])
    const future = new Date(Date.now() + 5_000)
    utimesSync(filePath, future, future)
    const second = await cache.readAsync(filePath, statSync(filePath), 'ctx')

    expect(second.incremental).toBe(false)
    expect(fullReads).toHaveLength(2)
    expect(parseBatches).toHaveLength(2)
    expect(second.messages[0]).not.toBe(first.messages[0])
    expect((second.messages[0] as { text?: string }).text).toBe('新值')
  })

  test('Given 追加尾部没有换行 When readAsync 读取 Then 回退全量且补齐换行后仍全量', async () => {
    const filePath = nextFile('async-partial-tail')
    writeRows(filePath, [row({ type: 'user', text: '完整行' })])
    const { io, fullReads } = createRecordingIo()
    const { cache, parseBatches } = createCache({ io })
    const first = await cache.readAsync(filePath, statSync(filePath), 'ctx')

    appendFileSync(filePath, '{"type":"assistant"', 'utf-8')
    const second = await cache.readAsync(filePath, statSync(filePath), 'ctx')
    expect(second.incremental).toBe(false)
    expect(fullReads).toHaveLength(2)
    expect(parseBatches).toHaveLength(2)
    expect(second.messages).toHaveLength(1)
    expect(second.messages[0]).not.toBe(first.messages[0])

    appendFileSync(filePath, ',"text":"补齐"}\n', 'utf-8')
    const third = await cache.readAsync(filePath, statSync(filePath), 'ctx')
    expect(third.incremental).toBe(false)
    expect(fullReads).toHaveLength(3)
    expect(third.messages).toHaveLength(2)
    expect((third.messages[1] as { text?: string }).text).toBe('补齐')
  })

  test('Given 文件末尾原本无换行 When 追加换行与行 Then readAsync 回退全量解析', async () => {
    const filePath = nextFile('async-no-trailing-newline')
    writeFileSync(filePath, row({ type: 'user', text: '无换行' }), 'utf-8')
    const { io, fullReads } = createRecordingIo()
    const { cache, parseBatches } = createCache({ io })

    const first = await cache.readAsync(filePath, statSync(filePath), 'ctx')
    expect(first.incremental).toBe(false)
    expect(first.messages).toHaveLength(1)
    expect(cache.lookup(filePath, statSync(filePath))).toBe(first.messages)

    appendFileSync(filePath, '\n' + row({ type: 'assistant', text: '补换行后追加' }) + '\n', 'utf-8')
    const second = await cache.readAsync(filePath, statSync(filePath), 'ctx')
    expect(second.incremental).toBe(false)
    expect(fullReads).toHaveLength(2)
    expect(parseBatches).toHaveLength(2)
    expect(second.messages.map((message) => message.type)).toEqual(['user', 'assistant'])
  })
})

describe('SdkMessagesJsonl 容错解析 worker 与合作式回退', () => {
  test('Given 混合坏行与多字节内容 When worker 解析 Then 与同步参考及合作式回退一致', async () => {
    const validUser = row({ type: 'user', text: '你好🙂世界' })
    const validAssistant = row({ type: 'assistant', text: '回复内容' })
    const raw = [validUser, '{ 损坏行', '', '   ', validAssistant, '{"type":"user"'].join('\n') + '\n'
    const bytes = Buffer.from(raw, 'utf-8')

    const workerResult = await parseJsonlBytesLenientAsync(bytes)
    const cooperativeResult = await parseJsonlBytesLenientAsync(bytes, { preferWorker: false })

    const expectedRecords: unknown[] = []
    const expectedErrors: Array<{ lineNumber: number; message: string }> = []
    const syncLines = bytes.toString('utf-8').split('\n').filter((line) => line.trim())
    for (let i = 0; i < syncLines.length; i += 1) {
      try {
        expectedRecords.push(JSON.parse(syncLines[i]!))
      } catch (error) {
        expectedErrors.push({ lineNumber: i + 1, message: error instanceof Error ? error.message : String(error) })
      }
    }

    expect(expectedRecords).toHaveLength(2)
    expect(expectedErrors.map((issue) => issue.lineNumber)).toEqual([2, 4])
    expect(workerResult.records).toEqual(expectedRecords)
    expect(workerResult.errors).toEqual(expectedErrors)
    expect(cooperativeResult.records).toEqual(expectedRecords)
    expect(cooperativeResult.errors).toEqual(expectedErrors)
  })
})
