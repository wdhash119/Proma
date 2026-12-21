/**
 * 会话 SDKMessage JSONL 解析缓存（含追加后的前缀增量解析与增量世代历史）。
 *
 * 缓存条目记录最近一次解析结果的磁盘签名（mtimeMs + size）以及“已解析前缀”：
 * - 前缀以 UTF-8 字节偏移记录，边界固定落在最后一个完整换行处；
 * - 同时保存该前缀的 sha256 指纹与累积哈希状态，用于验证磁盘前缀未被改写。
 *
 * 读取路径：
 * - 磁盘签名完全一致：直接返回缓存的消息数组（保持原对象身份与 LRU 顺序）；
 * - 仅追加（size 增大、前缀指纹一致、尾部以完整换行结束）：只解析新增尾部行，
 *   与已解析前缀合并为新数组，复用前缀消息对象；
 * - 截断、等长回写、外部改写、末行不完整、文件末尾不是完整换行：回退全量解析。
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
 * 缓存有界：条目数上限 + 总字节预算（以消息文件大小为代理指标），超限按 LRU 淘汰；
 * 单文件超过总预算时不进入缓存，调用方仍能拿到本次读取结果。
 */

import { createHash, type Hash } from 'node:crypto'
import { readFileSync, type Stats } from 'node:fs'
import { readFile } from 'node:fs/promises'
import type { SDKMessage } from '@proma/shared'

/** 判定缓存是否可复用的磁盘签名。 */
export type SdkMessagesFileStats = Pick<Stats, 'mtimeMs' | 'size'>

/** 由磁盘签名生成会话消息文件 revision；主进程 revision 语义的唯一来源。 */
export function buildSdkMessagesFileRevision(stats: SdkMessagesFileStats): string {
  return `${stats.mtimeMs}:${stats.size}`
}

/** 已解析前缀的边界与指纹。 */
export interface SdkMessagesJsonlPrefix {
  /** 已解析前缀的 UTF-8 字节长度，边界位于完整换行之后。 */
  parsedBytes: number
  /** 前缀字节的 sha256 十六进制指纹。 */
  sha256: string
  /** 截至 parsedBytes 的累积哈希状态；copy() 后继续 update 尾部即可得到新指纹。 */
  hashState: Hash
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
}

/** 精确命中时返回的缓存状态快照（世代数组按引用返回，缓存更新时总是整体替换而非原地修改）。 */
export interface SdkMessagesJsonlCachedState {
  messages: SDKMessage[]
  generations: SdkMessagesJsonlGeneration[]
}

/** 把 JSONL 文本行解析为 SDKMessage；由调用方决定容错策略与旧格式转换。 */
export type SdkMessagesLineParser = (lines: string[], context: string) => SDKMessage[]

export interface SdkMessagesJsonlCacheOptions {
  maxEntries: number
  maxTotalBytes: number
  parseLines: SdkMessagesLineParser
  /** 每个条目保留的世代历史上限（含当前世代），默认 16。 */
  generationHistoryLimit?: number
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
  private totalBytes = 0
  /** 每个文件路径的异步读取串行链；链结束（无论成败）后清理空闲条目。 */
  private readonly asyncQueues = new Map<string, Promise<void>>()

  constructor(private readonly options: SdkMessagesJsonlCacheOptions) {}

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

  /** 文件被本进程改写、删除或读取失败后调用，彻底移除缓存条目与世代历史。 */
  invalidate(filePath: string): void {
    const existing = this.entries.get(filePath)
    if (!existing) return
    this.entries.delete(filePath)
    this.totalBytes = Math.max(0, this.totalBytes - existing.size)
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
    return this.enqueue(filePath, async () => {
      const bytes = await readFile(filePath)
      return this.readBuffer(filePath, stats, context, bytes, options)
    })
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
      && this.isPrefixUnchanged(bytes, cached.prefix)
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
        }
        // 旧世代仍是当前文件的前缀（追加链），保留历史并追加当前世代。
        const previousGenerations = this.ensureCurrentGeneration(cached)
        const generations = this.pushGeneration(previousGenerations, {
          revision,
          parsedBytes: bytes.length,
          messageCount: messages.length,
          sha256: prefix.sha256,
        })
        this.store(filePath, stats, messages, prefix, generations)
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
    if (statsMatchesBytes) {
      this.store(filePath, stats, messages, prefix, generations)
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

  private isPrefixUnchanged(bytes: Buffer, prefix: SdkMessagesJsonlPrefix): boolean {
    if (prefix.parsedBytes > bytes.length) return false
    return sha256Hex(bytes.subarray(0, prefix.parsedBytes)) === prefix.sha256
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
  ): void {
    const existing = this.entries.get(filePath)
    // no-clobber：已有条目来自更新的文件状态时保留现有条目与世代，不用较旧的读取覆盖。
    if (existing && existing.mtimeMs > stats.mtimeMs) return
    this.invalidate(filePath)
    // 单个超大会话不进入缓存，避免与预算较劲。
    if (stats.size > this.options.maxTotalBytes) return
    this.entries.set(filePath, {
      mtimeMs: stats.mtimeMs,
      size: stats.size,
      messages,
      prefix,
      generations,
    })
    this.totalBytes += stats.size
    while (
      this.entries.size > this.options.maxEntries
      || this.totalBytes > this.options.maxTotalBytes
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
  }
}
