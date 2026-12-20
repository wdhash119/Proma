import { afterAll, describe, expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import type { SDKMessage } from '@proma/shared'
import { SdkMessagesJsonlCache, type SdkMessagesJsonlCacheOptions } from './sdk-messages-jsonl-cache'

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

  test('Given 总字节超预算 When 读取新文件 Then 按 LRU 淘汰且保留最近条目', () => {
    const files = ['a', 'b'].map((name) => nextFile(`budget-${name}`))
    const line = row({ type: 'user', text: 'x'.repeat(40) })
    for (const filePath of files) writeRows(filePath, [line])
    const size = statSync(files[0]!).size
    const { cache } = createCache({ maxEntries: 8, maxTotalBytes: Math.floor(size * 1.5) })

    cache.readSync(files[0]!, statSync(files[0]!), 'ctx')
    cache.readSync(files[1]!, statSync(files[1]!), 'ctx')

    expect(cache.lookup(files[0]!, statSync(files[0]!))).toBeUndefined()
    expect(cache.lookup(files[1]!, statSync(files[1]!))).toBeDefined()
  })

  test('Given 单文件超过总预算 When 读取 Then 不进入缓存但返回完整结果且不驱逐其他条目', () => {
    const small = nextFile('small')
    const big = nextFile('big')
    writeRows(small, [row({ type: 'user', text: '小' })])
    writeRows(big, [row({ type: 'user', text: '大'.repeat(200) })])
    const smallSize = statSync(small).size
    const { cache } = createCache({ maxEntries: 8, maxTotalBytes: Math.floor(smallSize * 1.5) })

    cache.readSync(small, statSync(small), 'ctx')
    const bigResult = cache.readSync(big, statSync(big), 'ctx')

    expect(bigResult.messages).toHaveLength(1)
    expect(cache.lookup(big, statSync(big))).toBeUndefined()
    expect(cache.lookup(small, statSync(small))).toBeDefined()
  })
})
