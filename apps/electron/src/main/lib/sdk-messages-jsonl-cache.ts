/**
 * 会话 SDKMessage JSONL 解析缓存（含追加后的前缀增量解析）。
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
 * 缓存有界：条目数上限 + 总字节预算（以消息文件大小为代理指标），超限按 LRU 淘汰；
 * 单文件超过总预算时不进入缓存，调用方仍能拿到本次读取结果。
 */

import { createHash, type Hash } from 'node:crypto'
import { readFileSync, type Stats } from 'node:fs'
import { readFile } from 'node:fs/promises'
import type { SDKMessage } from '@proma/shared'

/** 判定缓存是否可复用的磁盘签名。 */
export type SdkMessagesFileStats = Pick<Stats, 'mtimeMs' | 'size'>

/** 已解析前缀的边界与指纹。 */
export interface SdkMessagesJsonlPrefix {
  /** 已解析前缀的 UTF-8 字节长度，边界位于完整换行之后。 */
  parsedBytes: number
  /** 前缀字节的 sha256 十六进制指纹。 */
  sha256: string
  /** 截至 parsedBytes 的累积哈希状态；copy() 后继续 update 尾部即可得到新指纹。 */
  hashState: Hash
}

export interface SdkMessagesJsonlCacheEntry {
  mtimeMs: number
  size: number
  messages: SDKMessage[]
  /** null 表示文件末尾不是完整换行，禁止增量复用，只能全量解析。 */
  prefix: SdkMessagesJsonlPrefix | null
}

/** 把 JSONL 文本行解析为 SDKMessage；由调用方决定容错策略与旧格式转换。 */
export type SdkMessagesLineParser = (lines: string[], context: string) => SDKMessage[]

export interface SdkMessagesJsonlCacheOptions {
  maxEntries: number
  maxTotalBytes: number
  parseLines: SdkMessagesLineParser
}

export interface SdkMessagesReadResult {
  messages: SDKMessage[]
  /** true 表示复用了已解析前缀，仅解析新增尾部完整行。 */
  incremental: boolean
}

function splitJsonlLines(bytes: Buffer): string[] {
  return bytes.toString('utf-8').split('\n').filter((line) => line.trim())
}

export class SdkMessagesJsonlCache {
  private readonly entries = new Map<string, SdkMessagesJsonlCacheEntry>()
  private totalBytes = 0

  constructor(private readonly options: SdkMessagesJsonlCacheOptions) {}

  /**
   * 仅在 mtimeMs + size 完全一致时命中并刷新 LRU；不一致时保留条目供增量读取复用。
   */
  lookup(filePath: string, stats: SdkMessagesFileStats): SDKMessage[] | undefined {
    const cached = this.entries.get(filePath)
    if (!cached) return undefined
    if (cached.mtimeMs !== stats.mtimeMs || cached.size !== stats.size) return undefined
    this.touch(filePath, cached)
    return cached.messages
  }

  /** 文件被本进程改写、删除或读取失败后调用，彻底移除缓存条目。 */
  invalidate(filePath: string): void {
    const existing = this.entries.get(filePath)
    if (!existing) return
    this.entries.delete(filePath)
    this.totalBytes = Math.max(0, this.totalBytes - existing.size)
  }

  readSync(filePath: string, stats: SdkMessagesFileStats, context: string): SdkMessagesReadResult {
    return this.readBuffer(filePath, stats, context, readFileSync(filePath))
  }

  async readAsync(filePath: string, stats: SdkMessagesFileStats, context: string): Promise<SdkMessagesReadResult> {
    return this.readBuffer(filePath, stats, context, await readFile(filePath))
  }

  private readBuffer(
    filePath: string,
    stats: SdkMessagesFileStats,
    context: string,
    bytes: Buffer,
  ): SdkMessagesReadResult {
    // 读取期间文件若继续变化，本次结果仍返回给调用方，但不写入缓存，避免用过期 stats 缓存新内容。
    const statsMatchesBytes = bytes.length === stats.size
    const cached = this.entries.get(filePath)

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
        this.store(filePath, stats, messages, prefix)
        return { messages, incremental: true }
      }
    }

    const messages = this.options.parseLines(splitJsonlLines(bytes), context)
    if (statsMatchesBytes) {
      this.store(filePath, stats, messages, buildPrefix(bytes))
    } else {
      this.invalidate(filePath)
    }
    return { messages, incremental: false }
  }

  private isPrefixUnchanged(bytes: Buffer, prefix: SdkMessagesJsonlPrefix): boolean {
    if (prefix.parsedBytes > bytes.length) return false
    return sha256Hex(bytes.subarray(0, prefix.parsedBytes)) === prefix.sha256
  }

  private store(
    filePath: string,
    stats: SdkMessagesFileStats,
    messages: SDKMessage[],
    prefix: SdkMessagesJsonlPrefix | null,
  ): void {
    this.invalidate(filePath)
    // 单个超大会话不进入缓存，避免与预算较劲。
    if (stats.size > this.options.maxTotalBytes) return
    this.entries.set(filePath, {
      mtimeMs: stats.mtimeMs,
      size: stats.size,
      messages,
      prefix,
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
