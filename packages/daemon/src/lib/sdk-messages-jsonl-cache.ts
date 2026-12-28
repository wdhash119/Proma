/**
 * 会话 SDKMessage JSONL 解析缓存（含追加后的前缀增量解析与增量世代历史）。
 *
 * 缓存条目记录最近一次解析结果的磁盘签名（mtimeMs + size）以及“已解析前缀”：
 * - 前缀以 UTF-8 字节偏移记录，边界固定落在最后一个完整换行处；
 * - 同时保存该前缀的完整 sha256 指纹、累积哈希状态，以及头部/尾部固定窗口样本哈希
 *   （默认 64KB），用于在不读取整份前缀的前提下验证前缀未被改写。
 *
 * 读取路径：
 * - 磁盘签名完全一致：直接返回缓存的消息数组（保持原对象身份与 LRU 顺序）；
 * - 仅追加（size 增大、采样窗口指纹一致、尾部以完整换行结束）：只读取新增尾部字节与
 *   校验采样窗口，只解析新增尾部行，与已解析前缀合并为新数组，复用前缀消息对象；
 * - 截断、等长回写、外部改写、末行不完整、文件末尾不是完整换行：回退全量解析。
 *
 * 异步读取的重 CPU 解析通过可选的 `parseBytesAsync`（通常是 worker_threads）执行；
 * 未提供时退回合作式分片异步切行 + 调用方 `parseLines`。全量解析的完整 sha256
 * 也按分片让出事件循环计算，避免在 Electron 主进程主线程长时间阻塞。
 *
 * 增量世代（generations）：
 * - 每个条目维护一条有界的世代历史（最旧在前，上限 generationHistoryLimit，默认 16）。
 *   每个世代记录当时的 revision、前缀字节长度、消息条数与前缀 sha256，用于回答
 *   “持有旧 revision 的调用方能否只接收基线之后的追加尾部”。
 * - 追加链上旧世代仍是当前文件的前缀，因此命中任一历史世代都可直接从最新数组
 *   slice(该世代 messageCount) 得到合并尾部，无需重新读盘或解析。
 * - 全量重建（前缀改写、截断、等长改写、半行、无尾换行）会把历史重置为仅当前世代；
 *   `invalidate` 删除整个条目，世代历史一并丢弃。
 *
 * 并发：
 * - 同一文件路径的异步读取按进入顺序串行执行“读盘 → 校验 → 解析 → 写入缓存”临界区，
 *   不同会话互不阻塞；同步读取保持原子执行。
 * - 写入缓存带 mtime no-clobber：已有条目来自更新的文件状态时跳过写入，避免较慢的旧读取
 *   覆盖新条目与其世代历史；`statsMatchesBytes=false` 的读取不写缓存，也不会清掉更新的条目。
 *
 * 缓存有界：条目数上限 + 总字节预算（按解析后消息实际体积的轻量估算值记账，O(n) 遍历
 * 字符串长度与结构开销，不对每条消息重新 stringify），超限按 LRU 淘汰；
 * 单条（单个会话）估算体积超过总预算时不进入缓存，调用方仍能拿到本次读取结果。
 */

import { createHash, type Hash } from 'node:crypto'
import { readFileSync, type Stats } from 'node:fs'
import { open, readFile } from 'node:fs/promises'
import type { SDKMessage } from '@proma/shared'
import {
  splitJsonlLinesCooperatively,
  yieldToEventLoop,
} from './sdk-messages-jsonl-parse-async'

/** 判定缓存是否可复用的磁盘签名。 */
export type SdkMessagesFileStats = Pick<Stats, 'mtimeMs' | 'size'>

/** 由磁盘签名生成会话消息文件 revision；主进程 revision 语义的唯一来源。 */
export function buildSdkMessagesFileRevision(stats: SdkMessagesFileStats): string {
  return `${stats.mtimeMs}:${stats.size}`
}

/** 前缀采样窗口大小：验证前缀未变时只读头部与尾部各至多 64KB。 */
export const SDK_MESSAGES_PREFIX_SAMPLE_BYTES = 64 * 1024

/** 已解析前缀头部/尾部固定窗口的样本指纹。 */
export interface SdkMessagesPrefixSample {
  /** 采样窗口字节数（默认 SDK_MESSAGES_PREFIX_SAMPLE_BYTES）。 */
  windowBytes: number
  /** 前缀头部 min(windowBytes, parsedBytes) 字节的 sha256。 */
  headSha256: string
  /** 前缀尾部 min(windowBytes, parsedBytes) 字节的 sha256。 */
  tailSha256: string
}

/** 已解析前缀的边界与指纹。 */
export interface SdkMessagesJsonlPrefix {
  /** 已解析前缀的 UTF-8 字节长度，边界位于完整换行之后。 */
  parsedBytes: number
  /** 前缀字节的 sha256 十六进制指纹。 */
  sha256: string
  /** 截至 parsedBytes 的累积哈希状态；copy() 后继续 update 尾部即可得到新指纹。 */
  hashState: Hash
  /** 前缀头部/尾部固定窗口样本哈希；缺失时增量校验回退全量 sha256。 */
  sample?: SdkMessagesPrefixSample
}

/** 追加链上某一世代文件的前缀元数据。 */
export interface SdkMessagesJsonlGeneration {
  /** 该世代文件的 revision（默认 `${mtimeMs}:${size}`）。 */
  revision: string
  /** 该世代完整行前缀的 UTF-8 字节长度（等于其文件 size，边界在换行后）。 */
  parsedBytes: number
  /** 该世代解析出的消息条数。 */
  messageCount: number
  /** 该世代前缀字节的 sha256。 */
  sha256: string
}

export interface SdkMessagesJsonlCacheEntry {
  mtimeMs: number
  size: number
  messages: SDKMessage[]
  /** null 表示文件末尾不是完整换行，禁止增量复用，只能全量解析。 */
  prefix: SdkMessagesJsonlPrefix | null
  /** 追加链上的世代历史，最旧在前，最多 generationHistoryLimit 条。 */
  generations: SdkMessagesJsonlGeneration[]
  /** 解析后消息体积的估算字节数，用于总预算记账。 */
  estimatedBytes: number
}

/** 精确命中时返回的缓存状态快照（世代数组按引用返回，缓存更新时总是整体替换而非原地修改）。 */
export interface SdkMessagesJsonlCachedState {
  messages: SDKMessage[]
  generations: SdkMessagesJsonlGeneration[]
}

/** 把 JSONL 文本行解析为 SDKMessage；由调用方决定容错策略与旧格式转换。 */
export type SdkMessagesLineParser = (lines: string[], context: string) => SDKMessage[]

/**
 * 异步按字节解析整段 JSONL 为 SDKMessage。
 * 生产调用方用 worker_threads 在此执行切行与 JSON.parse，主线程只做归一与合并。
 */
export type SdkMessagesBytesAsyncParser = (
  bytes: Buffer,
  context: string,
) => Promise<SDKMessage[]>

/** 异步文件读取钩子；可按区间读取，也便于测试注入计数/可观测实现。 */
export interface SdkMessagesCacheIo {
  /** 读取整个文件（全量解析路径）。 */
  readAll(filePath: string): Promise<Buffer>
  /** 从 start 开始最多读取 length 字节（增量尾部与采样窗口校验）。 */
  readRange(filePath: string, start: number, length: number): Promise<Buffer>
}

const EMPTY_BUFFER = Buffer.alloc(0)

/** 默认异步读取实现：全量用 readFile，区间读取用 open + read(offset)，不读取整个文件。 */
export const defaultSdkMessagesCacheIo: SdkMessagesCacheIo = {
  readAll: (filePath) => readFile(filePath),
  async readRange(filePath, start, length) {
    if (length <= 0) return EMPTY_BUFFER
    const handle = await open(filePath, 'r')
    try {
      const buffer = Buffer.alloc(length)
      const { bytesRead } = await handle.read(buffer, 0, length, start)
      return bytesRead === length ? buffer : buffer.subarray(0, bytesRead)
    } finally {
      await handle.close()
    }
  },
}

export interface SdkMessagesJsonlCacheOptions {
  maxEntries: number
  maxTotalBytes: number
  parseLines: SdkMessagesLineParser
  /** 每个条目保留的世代历史上限（含当前世代），默认 16。 */
  generationHistoryLimit?: number
  /** 可注入的异步读取实现；缺省使用 defaultSdkMessagesCacheIo。 */
  io?: Partial<SdkMessagesCacheIo>
  /** 可选的异步按字节解析器（如 worker_threads）；缺省回退合作式分片切行 + parseLines。 */
  parseBytesAsync?: SdkMessagesBytesAsyncParser
}

/** 异步/同步读取的调用方上下文选项。 */
export interface SdkMessagesReadOptions {
  /** 本次读取对应的文件 revision；缺省按 stats 生成，与 manager 的 revision 公式一致。 */
  revision?: string
  /** 调用方已知的旧 revision；命中世代历史且校验通过时返回 baseGeneration。 */
  knownRevision?: string
  /** 调用方已知的旧快照消息条数；与命中世代的 messageCount 不一致时不返回 baseGeneration。 */
  knownMessageCount?: number
}

export interface SdkMessagesReadResult {
  messages: SDKMessage[]
  /** true 表示复用已解析前缀或完整缓存，未全量重新解析文件。 */
  incremental: boolean
  /** 仅当本次读取未破坏旧世代链、knownRevision 命中历史且条数校验通过时返回。 */
  baseGeneration?: SdkMessagesJsonlGeneration
}

/** 默认世代历史上限（含当前世代）。 */
export const SDK_MESSAGES_GENERATION_HISTORY_LIMIT = 16

const ESTIMATE_OBJECT_BASE_BYTES = 16
const ESTIMATE_ARRAY_ITEM_BYTES = 8
const ESTIMATE_STRING_BYTES_PER_CHAR = 2
const ESTIMATE_NUMBER_BYTES = 8
const ESTIMATE_BOOLEAN_BYTES = 4
const ESTIMATE_NULL_BYTES = 4
const ESTIMATE_MAX_DEPTH = 32

function estimateValueBytes(value: unknown, depth: number): number {
  if (value === null) return ESTIMATE_NULL_BYTES
  const valueType = typeof value
  if (valueType === 'string') return (value as string).length * ESTIMATE_STRING_BYTES_PER_CHAR
  if (valueType === 'number') return ESTIMATE_NUMBER_BYTES
  if (valueType === 'boolean') return ESTIMATE_BOOLEAN_BYTES
  if (valueType === 'bigint') return ESTIMATE_NUMBER_BYTES * 2
  if (valueType !== 'object') return 0
  if (depth >= ESTIMATE_MAX_DEPTH) return ESTIMATE_OBJECT_BASE_BYTES
  if (Array.isArray(value)) {
    let total = ESTIMATE_OBJECT_BASE_BYTES
    for (let i = 0; i < value.length; i += 1) {
      total += ESTIMATE_ARRAY_ITEM_BYTES + estimateValueBytes(value[i], depth + 1)
    }
    return total
  }
  let total = ESTIMATE_OBJECT_BASE_BYTES
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) {
    total += key.length * ESTIMATE_STRING_BYTES_PER_CHAR + estimateValueBytes(record[key], depth + 1)
  }
  return total
}

/**
 * 估算已解析消息数组的体积字节（UTF-16 字符长度 + 结构开销），用于缓存预算记账。
 * O(n) 轻量遍历，不对每条消息重新 JSON.stringify。
 */
export function estimateSdkMessageBytes(messages: readonly SDKMessage[]): number {
  let total = 0
  for (const message of messages) total += estimateValueBytes(message, 0)
  return total
}

function splitJsonlLines(bytes: Buffer): string[] {
  return bytes.toString('utf-8').split('\n').filter((line) => line.trim())
}

/** 在世代历史里解析调用方基线；未命中或条数不一致返回 undefined。 */
function resolveBaseGeneration(
  generations: SdkMessagesJsonlGeneration[],
  options: SdkMessagesReadOptions | undefined,
): SdkMessagesJsonlGeneration | undefined {
  const knownRevision = options?.knownRevision
  if (!knownRevision) return undefined
  const match = generations.find((generation) => generation.revision === knownRevision)
  if (!match) return undefined
  const knownMessageCount = options?.knownMessageCount
  if (knownMessageCount !== undefined && knownMessageCount !== match.messageCount) return undefined
  return match
}

export class SdkMessagesJsonlCache {
  private readonly entries = new Map<string, SdkMessagesJsonlCacheEntry>()
  /** 所有条目估算体积之和，对应 maxTotalBytes 预算。 */
  private totalEstimatedBytes = 0
  /** 每个文件路径的异步读取串行链；链结束（无论成败）后清理空闲条目。 */
  private readonly asyncQueues = new Map<string, Promise<void>>()
  private readonly io: SdkMessagesCacheIo

  constructor(private readonly options: SdkMessagesJsonlCacheOptions) {
    this.io = { ...defaultSdkMessagesCacheIo, ...(options.io ?? {}) }
  }

  /**
   * 仅在 mtimeMs + size 完全一致时命中并刷新 LRU；不一致时保留条目供增量读取复用。
   */
  lookup(filePath: string, stats: SdkMessagesFileStats): SDKMessage[] | undefined {
    return this.lookupState(filePath, stats)?.messages
  }

  /** 精确命中时返回缓存消息数组与世代历史，供调用方解析增量基线。 */
  lookupState(filePath: string, stats: SdkMessagesFileStats): SdkMessagesJsonlCachedState | undefined {
    const cached = this.entries.get(filePath)
    if (!cached) return undefined
    if (cached.mtimeMs !== stats.mtimeMs || cached.size !== stats.size) return undefined
    this.touch(filePath, cached)
    return { messages: cached.messages, generations: cached.generations }
  }

  /** 当前所有缓存条目的估算体积之和（用于测试与诊断预算）。 */
  getTotalEstimatedBytes(): number {
    return this.totalEstimatedBytes
  }

  /** 文件被本进程改写、删除或读取失败后调用，彻底移除缓存条目与世代历史。 */
  invalidate(filePath: string): void {
    const existing = this.entries.get(filePath)
    if (!existing) return
    this.entries.delete(filePath)
    this.totalEstimatedBytes = Math.max(0, this.totalEstimatedBytes - existing.estimatedBytes)
  }

  readSync(
    filePath: string,
    stats: SdkMessagesFileStats,
    context: string,
    options?: SdkMessagesReadOptions,
  ): SdkMessagesReadResult {
    return this.readBuffer(filePath, stats, context, readFileSync(filePath), options)
  }

  async readAsync(
    filePath: string,
    stats: SdkMessagesFileStats,
    context: string,
    options?: SdkMessagesReadOptions,
  ): Promise<SdkMessagesReadResult> {
    // 同一文件的异步读取串行化：按进入顺序逐个读取最新磁盘字节并更新缓存/世代，
    // 避免两个并发 readBuffer 同时基于旧条目构造世代并互相覆盖；不同文件互不阻塞。
    return this.enqueue(filePath, () => this.readAsyncQueued(filePath, stats, context, options))
  }

  private enqueue<T>(filePath: string, task: () => Promise<T>): Promise<T> {
    const previous = this.asyncQueues.get(filePath) ?? Promise.resolve()
    const run = previous.then(task)
    // 串行链只关心“前一个任务已结束”，不传播前一个任务的失败。
    const settled = run.then(() => undefined, () => undefined)
    this.asyncQueues.set(filePath, settled)
    void settled.then(() => {
      if (this.asyncQueues.get(filePath) === settled) this.asyncQueues.delete(filePath)
    })
    return run
  }

  private readBuffer(
    filePath: string,
    stats: SdkMessagesFileStats,
    context: string,
    bytes: Buffer,
    options?: SdkMessagesReadOptions,
  ): SdkMessagesReadResult {
    const revision = options?.revision ?? buildSdkMessagesFileRevision(stats)
    // 读取期间文件若继续变化，本次结果仍返回给调用方，但不写入缓存，避免用过期 stats 缓存新内容。
    const statsMatchesBytes = bytes.length === stats.size
    const cached = this.entries.get(filePath)

    // 精确命中：并发读取时前一个请求已把同一签名写入缓存，直接复用而不重解析（保留世代历史）。
    if (statsMatchesBytes && cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
      return {
        messages: cached.messages,
        incremental: true,
        baseGeneration: resolveBaseGeneration(cached.generations, options),
      }
    }

    if (
      statsMatchesBytes
      && cached?.prefix
      && cached.prefix.parsedBytes === cached.size
      && stats.size > cached.size
      && this.isPrefixUnchangedInBytes(bytes, cached.prefix)
    ) {
      const tail = bytes.subarray(cached.prefix.parsedBytes)
      // 只有尾部以完整换行结束才可增量解析；末行不完整（含外部写入半行）一律回退全量。
      if (tail.length > 0 && tail[tail.length - 1] === 0x0a) {
        const appended = this.options.parseLines(splitJsonlLines(tail), context)
        const messages = cached.messages.concat(appended)
        const nextHash = cached.prefix.hashState.copy()
        nextHash.update(tail)
        const hashState = nextHash.copy()
        const prefix: SdkMessagesJsonlPrefix = {
          parsedBytes: bytes.length,
          sha256: nextHash.digest('hex'),
          hashState,
          sample: buildPrefixSampleFromBytes(bytes),
        }
        // 旧世代仍是当前文件的前缀（追加链），保留历史并追加当前世代。
        const previousGenerations = this.ensureCurrentGeneration(cached)
        const generations = this.pushGeneration(previousGenerations, {
          revision,
          parsedBytes: bytes.length,
          messageCount: messages.length,
          sha256: prefix.sha256,
        })
        this.store(
          filePath,
          stats,
          messages,
          prefix,
          generations,
          cached.estimatedBytes + estimateSdkMessageBytes(appended),
        )
        return {
          messages,
          incremental: true,
          baseGeneration: resolveBaseGeneration(generations, options),
        }
      }
    }

    // 全量解析：无缓存、前缀不一致、截断、等长改写、半行、无尾换行或读取期间文件变化。
    // 历史重置为仅当前世代（无完整换行前缀时为空），旧 revision 自然查不到而退化为完整快照。
    const messages = this.options.parseLines(splitJsonlLines(bytes), context)
    const prefix = buildPrefix(bytes)
    const generations: SdkMessagesJsonlGeneration[] = prefix
      ? [{
          revision,
          parsedBytes: prefix.parsedBytes,
          messageCount: messages.length,
          sha256: prefix.sha256,
        }]
      : []
    const estimatedBytes = estimateSdkMessageBytes(messages)
    if (statsMatchesBytes) {
      this.store(filePath, stats, messages, prefix, generations, estimatedBytes)
    } else {
      const existing = this.entries.get(filePath)
      // 仅在现有条目并不比本次 stats 更新时才失效，避免旧读取清掉新读取建立的缓存与世代。
      if (!existing || existing.mtimeMs <= stats.mtimeMs) {
        this.invalidate(filePath)
      }
    }
    return {
      messages,
      incremental: false,
      baseGeneration: resolveBaseGeneration(generations, options),
    }
  }

  private async readAsyncQueued(
    filePath: string,
    stats: SdkMessagesFileStats,
    context: string,
    options?: SdkMessagesReadOptions,
  ): Promise<SdkMessagesReadResult> {
    const revision = options?.revision ?? buildSdkMessagesFileRevision(stats)
    const cached = this.entries.get(filePath)

    // 队列内前一个读取已写入同一签名：直接复用，无需再次读盘。
    if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
      return {
        messages: cached.messages,
        incremental: true,
        baseGeneration: resolveBaseGeneration(cached.generations, options),
      }
    }

    // 追加路径：只读采样窗口与新增尾部，不整文件读取、不重算整段前缀哈希。
    if (
      cached?.prefix
      && cached.prefix.parsedBytes === cached.size
      && cached.prefix.sample
      && stats.size > cached.size
    ) {
      const appended = await this.tryAppendAsync(filePath, stats, revision, context, cached, options)
      if (appended) return appended
    }

    const bytes = await this.io.readAll(filePath)
    return this.readFullAsync(filePath, stats, revision, context, bytes, options)
  }

  /**
   * 尝试增量追加读取；返回 null 表示校验不通过或边界不满足，调用方回退全量读取。
   */
  private async tryAppendAsync(
    filePath: string,
    stats: SdkMessagesFileStats,
    revision: string,
    context: string,
    cached: SdkMessagesJsonlCacheEntry,
    options?: SdkMessagesReadOptions,
  ): Promise<SdkMessagesReadResult | null> {
    const prefix = cached.prefix!
    const sample = prefix.sample!
    const oldLength = prefix.parsedBytes
    const windowBytes = sample.windowBytes > 0 ? sample.windowBytes : SDK_MESSAGES_PREFIX_SAMPLE_BYTES
    const sampleLength = Math.min(windowBytes, oldLength)

    let headBytes: Buffer = EMPTY_BUFFER
    let tailSampleBytes: Buffer = EMPTY_BUFFER
    try {
      if (sampleLength > 0) {
        headBytes = await this.io.readRange(filePath, 0, sampleLength)
        if (headBytes.length !== sampleLength) return null
        const tailStart = oldLength - sampleLength
        tailSampleBytes = tailStart === 0
          ? headBytes
          : await this.io.readRange(filePath, tailStart, sampleLength)
        if (tailSampleBytes.length !== sampleLength) return null
      }
    } catch {
      return null
    }
    if (
      sha256Hex(headBytes) !== sample.headSha256
      || sha256Hex(tailSampleBytes) !== sample.tailSha256
    ) {
      return null
    }

    const expectedTailBytes = stats.size - oldLength
    let tail: Buffer
    try {
      // 多读 1 字节用于探测读取期间文件是否又增长（stats 过期）。
      const read = await this.io.readRange(filePath, oldLength, expectedTailBytes + 1)
      if (read.length !== expectedTailBytes) return null
      tail = read
    } catch {
      return null
    }
    if (tail.length === 0) return null
    // 只有尾部以完整换行结束才可增量解析；末行不完整（含外部写入半行）一律回退全量。
    if (tail[tail.length - 1] !== 0x0a) return null

    const appended = await this.parseBytesAsyncSafe(tail, context)
    const messages = cached.messages.concat(appended)
    const nextHash = prefix.hashState.copy()
    await updateHashChunkedAsync(nextHash, tail)
    const hashState = nextHash.copy()
    const sha256 = nextHash.digest('hex')
    const nextPrefix: SdkMessagesJsonlPrefix = {
      parsedBytes: oldLength + tail.length,
      sha256,
      hashState,
      sample: extendPrefixSample(sample, oldLength, headBytes, tailSampleBytes, tail),
    }
    // 旧世代仍是当前文件的前缀（追加链），保留历史并追加当前世代。
    const previousGenerations = this.ensureCurrentGeneration(cached)
    const generations = this.pushGeneration(previousGenerations, {
      revision,
      parsedBytes: nextPrefix.parsedBytes,
      messageCount: messages.length,
      sha256,
    })
    this.store(
      filePath,
      stats,
      messages,
      nextPrefix,
      generations,
      cached.estimatedBytes + estimateSdkMessageBytes(appended),
    )
    return {
      messages,
      incremental: true,
      baseGeneration: resolveBaseGeneration(generations, options),
    }
  }

  private async readFullAsync(
    filePath: string,
    stats: SdkMessagesFileStats,
    revision: string,
    context: string,
    bytes: Buffer,
    options?: SdkMessagesReadOptions,
  ): Promise<SdkMessagesReadResult> {
    const statsMatchesBytes = bytes.length === stats.size
    const cached = this.entries.get(filePath)
    if (statsMatchesBytes && cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
      return {
        messages: cached.messages,
        incremental: true,
        baseGeneration: resolveBaseGeneration(cached.generations, options),
      }
    }

    const hasTrailingNewline = bytes.length === 0 || bytes[bytes.length - 1] === 0x0a
    const [messages, hashOutcome] = await Promise.all([
      this.parseBytesAsyncSafe(bytes, context),
      hasTrailingNewline ? hashBytesChunkedAsync(bytes) : Promise.resolve(null),
    ])
    const prefix: SdkMessagesJsonlPrefix | null = hashOutcome
      ? {
          parsedBytes: bytes.length,
          sha256: hashOutcome.sha256,
          hashState: hashOutcome.hash,
          sample: buildPrefixSampleFromBytes(bytes),
        }
      : null
    const generations: SdkMessagesJsonlGeneration[] = prefix
      ? [{
          revision,
          parsedBytes: prefix.parsedBytes,
          messageCount: messages.length,
          sha256: prefix.sha256,
        }]
      : []
    const estimatedBytes = estimateSdkMessageBytes(messages)
    if (statsMatchesBytes) {
      this.store(filePath, stats, messages, prefix, generations, estimatedBytes)
    } else {
      const existing = this.entries.get(filePath)
      if (!existing || existing.mtimeMs <= stats.mtimeMs) {
        this.invalidate(filePath)
      }
    }
    return {
      messages,
      incremental: false,
      baseGeneration: resolveBaseGeneration(generations, options),
    }
  }

  /**
   * 异步按字节解析：优先调用方注入的 worker 解析器；失败或未提供时回退合作式分片切行 + parseLines。
   */
  private async parseBytesAsyncSafe(bytes: Buffer, context: string): Promise<SDKMessage[]> {
    if (this.options.parseBytesAsync) {
      try {
        return await this.options.parseBytesAsync(bytes, context)
      } catch (error) {
        console.warn('[SdkMessagesJsonlCache] 异步解析失败，回退合作式分片解析:', error)
      }
    }
    const lines = await splitJsonlLinesCooperatively(bytes)
    return this.options.parseLines(lines, context)
  }

  /** 同步路径的前缀校验：有采样窗口时只校验头尾窗口，无样本时回退整段 sha256。 */
  private isPrefixUnchangedInBytes(bytes: Buffer, prefix: SdkMessagesJsonlPrefix): boolean {
    if (prefix.parsedBytes > bytes.length) return false
    const sample = prefix.sample
    if (!sample) return sha256Hex(bytes.subarray(0, prefix.parsedBytes)) === prefix.sha256
    const windowBytes = sample.windowBytes > 0 ? sample.windowBytes : SDK_MESSAGES_PREFIX_SAMPLE_BYTES
    const length = Math.min(windowBytes, prefix.parsedBytes)
    const head = bytes.subarray(0, length)
    const tail = bytes.subarray(prefix.parsedBytes - length, prefix.parsedBytes)
    return sha256Hex(head) === sample.headSha256 && sha256Hex(tail) === sample.tailSha256
  }

  /** 为缺少世代历史的旧条目补齐当前世代，保证追加链历史连续。 */
  private ensureCurrentGeneration(cached: SdkMessagesJsonlCacheEntry): SdkMessagesJsonlGeneration[] {
    if (cached.generations.length > 0) return cached.generations
    if (!cached.prefix) return []
    return [{
      revision: buildSdkMessagesFileRevision({ mtimeMs: cached.mtimeMs, size: cached.size }),
      parsedBytes: cached.prefix.parsedBytes,
      messageCount: cached.messages.length,
      sha256: cached.prefix.sha256,
    }]
  }

  /** 追加世代并按上限丢弃最旧条目。 */
  private pushGeneration(
    existing: SdkMessagesJsonlGeneration[],
    next: SdkMessagesJsonlGeneration,
  ): SdkMessagesJsonlGeneration[] {
    const limit = Math.max(1, this.options.generationHistoryLimit ?? SDK_MESSAGES_GENERATION_HISTORY_LIMIT)
    const combined = [...existing, next]
    return combined.length > limit ? combined.slice(combined.length - limit) : combined
  }

  private store(
    filePath: string,
    stats: SdkMessagesFileStats,
    messages: SDKMessage[],
    prefix: SdkMessagesJsonlPrefix | null,
    generations: SdkMessagesJsonlGeneration[],
    estimatedBytes: number,
  ): void {
    const existing = this.entries.get(filePath)
    // no-clobber：已有条目来自更新的文件状态时保留现有条目与世代，不用较旧的读取覆盖。
    if (existing && existing.mtimeMs > stats.mtimeMs) return
    this.invalidate(filePath)
    // 单个会话估算体积超过总预算时不进入缓存，避免驱逐其他条目后自己仍放不下。
    if (estimatedBytes > this.options.maxTotalBytes) return
    this.entries.set(filePath, {
      mtimeMs: stats.mtimeMs,
      size: stats.size,
      messages,
      prefix,
      generations,
      estimatedBytes,
    })
    this.totalEstimatedBytes += estimatedBytes
    while (
      this.entries.size > this.options.maxEntries
      || this.totalEstimatedBytes > this.options.maxTotalBytes
    ) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.invalidate(oldest)
    }
  }

  private touch(filePath: string, cached: SdkMessagesJsonlCacheEntry): void {
    // 刷新 LRU 顺序：重新插入使其成为最近使用项。
    this.entries.delete(filePath)
    this.entries.set(filePath, cached)
  }
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

const HASH_CHUNK_BYTES = 1024 * 1024

/** 分片更新哈希并在块间让出事件循环，避免大文件哈希长时间阻塞主线程。 */
async function updateHashChunkedAsync(hash: Hash, bytes: Uint8Array): Promise<void> {
  if (bytes.length <= HASH_CHUNK_BYTES) {
    hash.update(bytes)
    return
  }
  for (let offset = 0; offset < bytes.length; offset += HASH_CHUNK_BYTES) {
    const end = Math.min(bytes.length, offset + HASH_CHUNK_BYTES)
    hash.update(bytes.subarray(offset, end))
    if (end < bytes.length) await yieldToEventLoop()
  }
}

/** 异步计算完整 sha256 并保留未 finalize 的哈希状态，供后续追加增量续算。 */
async function hashBytesChunkedAsync(bytes: Buffer): Promise<{ sha256: string; hash: Hash }> {
  const hash = createHash('sha256')
  await updateHashChunkedAsync(hash, bytes)
  const sha256 = hash.copy().digest('hex')
  return { sha256, hash }
}

function buildPrefixSampleFromBytes(bytes: Buffer): SdkMessagesPrefixSample {
  const length = Math.min(SDK_MESSAGES_PREFIX_SAMPLE_BYTES, bytes.length)
  const head = bytes.subarray(0, length)
  const tail = bytes.subarray(bytes.length - length)
  return {
    windowBytes: SDK_MESSAGES_PREFIX_SAMPLE_BYTES,
    headSha256: sha256Hex(head),
    tailSha256: sha256Hex(tail),
  }
}

/**
 * 由已验证的旧前缀头尾窗口与新增尾部拼接出新前缀的采样指纹，无需再次读盘。
 */
function extendPrefixSample(
  sample: SdkMessagesPrefixSample,
  oldBytesLength: number,
  validatedHead: Buffer,
  validatedTail: Buffer,
  appendedTail: Buffer,
): SdkMessagesPrefixSample {
  const windowBytes = sample.windowBytes > 0 ? sample.windowBytes : SDK_MESSAGES_PREFIX_SAMPLE_BYTES
  const newLength = oldBytesLength + appendedTail.length
  const nextHead = oldBytesLength >= windowBytes
    ? validatedHead
    : Buffer.concat([validatedHead, appendedTail]).subarray(0, Math.min(windowBytes, newLength))
  let nextTail: Buffer
  if (appendedTail.length >= windowBytes) {
    nextTail = appendedTail.subarray(appendedTail.length - windowBytes)
  } else {
    // 旧前缀不足一个窗口时 validatedHead/Tail 即完整旧前缀；否则 validatedTail 是旧前缀最后 windowBytes 字节。
    const base = oldBytesLength >= windowBytes ? validatedTail : validatedHead
    const combined = Buffer.concat([base, appendedTail])
    nextTail = combined.length > windowBytes
      ? combined.subarray(combined.length - windowBytes)
      : combined
  }
  return {
    windowBytes,
    headSha256: sha256Hex(nextHead),
    tailSha256: sha256Hex(nextTail),
  }
}

/**
 * 只有文件为空或以换行结尾时才建立可增量复用的前缀；
 * 末尾没有换行的文件可能包含半行，解析结果与“完整行前缀”不一致，禁止复用。
 */
function buildPrefix(bytes: Buffer): SdkMessagesJsonlPrefix | null {
  if (bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a) return null
  const hash = createHash('sha256')
  hash.update(bytes)
  const hashState = hash.copy()
  return {
    parsedBytes: bytes.length,
    sha256: hash.digest('hex'),
    hashState,
    sample: buildPrefixSampleFromBytes(bytes),
  }
}
