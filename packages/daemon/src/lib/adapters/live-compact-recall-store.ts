/**
 * Live Compact 原文存档 sidecar 适配器（PORTING #48，Proma 自有胶层）。
 *
 * 上游 `@proma/live-compact` 的 `RecallStore`（`packages/live-compact/src/recall.ts`）
 * 是 best-effort 的：`put` 先写内存再 `appendFileSync`，append 失败也照常返回，
 * 于是卡片上的 ref 可能是永远取不回的指针；重复记录按后写覆盖（last-write-wins），
 * 同一 ref 的内容能被静默换掉；sidecar 也没有容量上限。
 *
 * 本适配器只替换**存档侧**的持久化与取回语义，不碰算法层：
 *
 * - 记录格式 v2 `{version:2, id, label, text, bytes, sha256}`：bytes 是原文 UTF-8 字节数，
 *   sha256 绑定原文。读到 hash/字节数不符的记录时不返回内容（看得到的是 `corrupt`，
 *   不是可疑原文）。旧 v1 `{id,label,text}` 继续可读，但标为 `legacy`：
 *   我们只能证明「这段文本就是当初记下的文本」这个量级以下的东西都不成立，不声称完整性证明。
 * - 内存态与磁盘态一次提交：`putMany` 先整体原子重写 sidecar，写成功后才更新内存。
 *   任何一步失败（冲突 / 校验冲突 / 容量 / 写失败）都返回失败，调用方据此**不产出这一刀的草案**，
 *   因此不会出现「卡片已经带着 ref 生效、存档却没落盘」的中间态；
 *   失败的批次不改动任何内存状态（下一次判定看到的还是上一份快照）。
 * - 同 id 同内容幂等去重（legacy 记录顺带升级为 verified）；同 id 不同内容进冲突态：
 *   该 ref 在**本次请求内**不再可取，也拒绝涉及它的新切割。绝不静默重绑定——卡片里的 ref
 *   指向的是被切掉的那段历史，换一份内容回去比取不到更糟。冲突状态来自载入时盘上的重复记录，
 *   因此跨重启持续存在；写入侧遇到冲突只拒绝本批，不伪造新状态。
 * - 校验失败的记录可以被同 id 的**自证** v2 记录覆盖（新记录的 hash 与自身原文一致，
 *   旧坏行同时从 sidecar 摘掉），与载入时的「verified 救回」规则一致；但若坏行里仍留有
 *   可解析的 `sha256`，新记录的 hash 必须与它相同——不一致就是同一 ref 的另一份内容，
 *   覆盖等于静默重绑定，按 `corrupt` 拒绝。
 * - 每会话 sidecar 默认 64 MiB、单条 8 MiB；超限时**不驱逐旧存档**（旧卡片还在上下文里），
 *   只拒绝需要新增存档的当前刀。容量不会被任何路径回收：存档是卡片引用的数据，
 *   不是可淘汰的日志，占满后由官方压缩兜底（见 PORTING #48）。
 * - 单写者防御：`bind` 记下 sidecar 的 size/mtime；`putMany` 写盘前比对，发现外部变化
 *   （别的进程/旧实例追写）就先按磁盘现状重载，再判定本批，避免用旧快照覆盖别人的记录。
 * - `toFile` 的文件名用原文 sha256（`spine-recall-<hash>.txt`），ref 只用于查表、
 *   不参与路径拼接：手改过的 id（`../../x`）无法造成路径穿越。用户要求导出的文件不自动删除。
 *
 * 性能取舍（有意为之）：每次切割**全量重写** sidecar，单次写入量等于历史存档总和。
 * 存档条目数受卡片数 × 3 与容量上限双重约束，换来的是「一次原子提交」与「内存/磁盘不会
 * 半新半旧」。每次请求新建工厂时会整份读档并逐条算 hash（见 PORTING #48 的成本说明）；
 * 若要改成增量追加或懒加载，必须先解决「append 成功但进程崩溃时内存与磁盘分叉」，
 * 那正是本适配器要消除的故障，因此这里选择全量重写 + 容量上限兜底。
 *
 * 崩溃语义：原子写走 `safe-file` 的 temp+rename，**进程崩溃安全**（不会写出半个文件），
 * 但**不是断电安全**（没有 fsync）；进程级崩溃留下的只会是完整旧文件或完整新文件。
 */

import { createHash } from 'node:crypto'
import { appendFileSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isCompactJsonText, readableView, RECALL_INLINE_LIMIT, safeSliceStart } from '@proma/live-compact'
import type { RecallItem } from '@proma/live-compact'
import { writeTextFileAtomic } from '../safe-file'
import { estimateLiveCompactTokens } from './live-compact-token-estimator'

/** 每会话 sidecar 的默认上限：64 MiB。 */
export const DEFAULT_RECALL_MAX_SIDECAR_BYTES = 64 * 1024 * 1024

/** 单条存档的默认上限：8 MiB。超过这个体量的工具结果不该整段进存档。 */
export const DEFAULT_RECALL_MAX_ITEM_BYTES = 8 * 1024 * 1024

/** 记录完整性：v2 自洽记录为 verified，旧 v1 记录为 legacy（不声称完整性证明）。 */
type RecallIntegrity = 'verified' | 'legacy'

/** 取回失败的原因：机器可判，直接进 `spine_recall` 的 details 与文案。 */
type RecallLookupReason = 'missing' | 'corrupt' | 'conflict' | 'unreadable'

/** 写入失败的原因：调用方按此决定是否放弃当前刀并记短 reason。 */
type RecallStoreFailure = 'conflict' | 'corrupt' | 'capacity' | 'write_failed' | 'read_only'

/** 每页默认最大返回行数（参考上游 penro-vault 分页口径）。 */
export const DEFAULT_RECALL_PAGE_LINES = 160

/** 单页内联估算 token 软预算上限（避免一次回读把大输出重新灌回上下文）。 */
export const DEFAULT_RECALL_PAGE_MAX_TOKENS = 3900

/** `recallStoreResult` 的可选分页/过滤参数。 */
export interface RecallReadOptions {
  toFile?: boolean
  /** 1-based 起始行号（默认 1）；query 模式下为过滤后序列的 1-based 位置（续读提示会给出正确值）。 */
  offset?: number
  /** 最大返回行数（默认 160）。 */
  limit?: number
  /** 可选字面量关键词过滤（仅返回命中行及前后少量上下文）。 */
  query?: string
  /** 1-based 起始列（默认 1），仅作用于本页第一行；用于超长行被截断后的续读。 */
  column?: number
  /** 是否强制启用 structure-view 可读排版；缺省时仅对紧凑长 JSON 自动启用。 */
  structureView?: boolean
}

/** 一次取回的结果；`found` 保留上游契约，`reason` 是新增的机器可判原因。 */
interface RecallStoreResult {
  text: string
  found: boolean
  /** 实际命中的存档 ref（支持裸 toolCallId 回退命中 `ingress:<id>`）。 */
  resolvedRef?: string
  reason?: RecallLookupReason | 'write_failed'
}

/** 一次存档提交的结果。`ok: false` 时调用方必须放弃当前刀的草案。 */
type RecallStorePutResult =
  | { ok: true; stored: number }
  | { ok: false; reason: RecallStoreFailure; detail?: string }

/** 查表结果：命中时给条目，未命中时给原因。 */
interface RecallStoreLookup {
  item?: RecallItem
  reason?: RecallLookupReason
}

/** sidecar 的文件戳：用于发现「别人也写过这份档案」。 */
interface RecallSidecarStamp {
  size: number
  mtimeMs: number
}

/** 适配器依赖注入面；缺省全部走真实实现。 */
interface LiveCompactRecallStoreOptions {
  /** 每会话 sidecar 上限（字节）。 */
  maxSidecarBytes?: number
  /** 单条存档上限（UTF-8 字节）。 */
  maxItemBytes?: number
  /** 原子写实现；默认 `safe-file` 的 temp+rename。 */
  writeText?: (filePath: string, content: string) => void
  /** 追加写实现；默认 `appendFileSync`。当未自定义 writeText 或显式传入 appendText 时走增量追加路径。 */
  appendText?: (filePath: string, content: string) => void
  /** 读实现；返回 undefined 表示文件不存在。读取抛错会被当作「sidecar 不可用」降级。 */
  readText?: (filePath: string) => string | undefined
  /** 文件戳实现；返回 undefined 表示文件不存在（或不可 stat）。 */
  statFile?: (filePath: string) => RecallSidecarStamp | undefined
}

/** 一条已载入的存档；`raw` 是该条目在 sidecar 里的当前行，冲突时按原样保留。 */
interface StoredRecall {
  item: RecallItem
  integrity: RecallIntegrity
  raw: string
  /** 原文 UTF-8 字节数（写盘与容量核算复用，避免每次全量重写都重算）。 */
  bytes: number
  /** 原文 sha256（只在 v2 记录里出现；载入校验与重写复用同一份结果）。 */
  sha256: string
  /** 是否已完成 sha256 与原文一致性校验；v2 载入默认延迟至命中 lookup/冲突检查时校验。 */
  hashVerified: boolean
}

/** 按原样保留、不参与取回的行（冲突双方、校验失败记录），带 id 以便自证记录替换它。 */
interface PreservedLine {
  id: string
  line: string
}

/** v2 记录形状（写盘用）。 */
interface RecallArchiveRecordV2 {
  version: 2
  id: string
  label: string
  text: string
  bytes: number
  sha256: string
}

/** v1 记录形状（只写回，legacy 条目不升级为 v2，除非同文的自证记录把它升级）。 */
interface RecallArchiveRecordV1 {
  id: string
  label: string
  text: string
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 只留错误类名/错误码：事件日志与返回值都不允许带工具正文或堆栈。 */
function shortErrorLabel(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && code.length > 0) return code
    const name = (error as { name?: unknown }).name
    if (typeof name === 'string' && name.length > 0) return name
  }
  return 'error'
}

/** 构造一条内存条目：新建或全量校验时算好 bytes/sha256。 */
function storedRecall(item: RecallItem, integrity: RecallIntegrity, raw: string): StoredRecall {
  return {
    item,
    integrity,
    raw,
    bytes: utf8Bytes(item.text),
    sha256: integrity === 'verified' ? sha256Hex(item.text) : '',
    hashVerified: true,
  }
}

/** 默认读实现：不存在按空档案处理，其余错误上抛给 bind 降级。 */
function readTextFromDisk(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, 'utf8')
  } catch (error) {
    if (typeof error === 'object'
      && error !== null
      && (error as { code?: unknown }).code === 'ENOENT') {
      return undefined
    }
    throw error
  }
}

/** 默认文件戳实现：不存在或 stat 失败都按「看不到文件」处理。 */
function statFromDisk(filePath: string): RecallSidecarStamp | undefined {
  try {
    const stat = statSync(filePath)
    return { size: stat.size, mtimeMs: stat.mtimeMs }
  } catch {
    return undefined
  }
}

/**
 * 会话级原文存档。
 *
 * 生命周期：`pi-agent-adapter` 每次 `query()` 重建扩展工厂，所以本实例活**一次请求**；
 * `bind` 到会话文件后在 `session_start` / `turn_end` / `spine_recall` 三处幂等重绑
 * （同一文件是空操作）。内存态（只读标记、冲突标记、条目表）都只覆盖本次请求。
 */
export class LiveCompactRecallStore {
  private readonly maxSidecarBytes: number
  private readonly maxItemBytes: number
  private readonly writeText: (filePath: string, content: string) => void
  private readonly appendText: (filePath: string, content: string) => void
  private readonly usesCustomWriteText: boolean
  private readonly readText: (filePath: string) => string | undefined
  private readonly statFile: (filePath: string) => RecallSidecarStamp | undefined

  private items = new Map<string, StoredRecall>()
  /** 同 id 异文的 ref：既不可取回，也不再接受新切割。 */
  private conflictedIds = new Set<string>()
  /** 完整性校验失败（hash/字节数不符、未知版本）的 ref。 */
  private corruptIds = new Set<string>()
  /**
   * 校验失败记录里仍然可解析的 `sha256`（原文证据）。
   *
   * 用途只有一个：同 id 的新记录只有在「它的 hash 与坏行记下的 hash 一致」时才允许覆盖坏行——
   * 那种情况下新记录与坏行指向同一份原文（典型是 text/bytes 被截断或手改），覆盖是修复；
   * 不一致说明这是同一 ref 的另一份内容，正是「引用重绑定」，必须拒绝（`corrupt`）。
   * 坏行连 hash 都解析不出来时没有可比证据，按自证记录覆盖处理。
   */
  private corruptEvidence = new Map<string, Set<string>>()
  /**
   * 无法安全重建的原始行（冲突双方的原文、校验失败的记录）。重写时按原样追加，
   * 既保留人工排查的可能，也让冲突状态跨重启持续存在；这些行同样计入容量。
   */
  private preserved: PreservedLine[] = []
  private sidecar: string | null = null
  private dir: string | null = null
  private degraded: RecallLookupReason | null = null
  /** 载入/提交后的 sidecar 文件戳，用于发现外部追写。 */
  private stamp: RecallSidecarStamp | undefined = undefined
  /** 当前 sidecar 在盘上的估算字节数（用于增量追加容量判定）。 */
  private sidecarBytes = 0
  /** 载入文本是否存在未换行结尾或坏行（有则优先全量原子重写一次以清理文件）。 */
  private requiresRewriteCleanup = false

  constructor(options: LiveCompactRecallStoreOptions = {}) {
    this.maxSidecarBytes = options.maxSidecarBytes ?? DEFAULT_RECALL_MAX_SIDECAR_BYTES
    this.maxItemBytes = options.maxItemBytes ?? DEFAULT_RECALL_MAX_ITEM_BYTES
    this.writeText = options.writeText ?? writeTextFileAtomic
    this.usesCustomWriteText = options.writeText !== undefined && options.appendText === undefined
    this.appendText = options.appendText ?? ((filePath, content) => appendFileSync(filePath, content, 'utf8'))
    this.readText = options.readText ?? readTextFromDisk
    this.statFile = options.statFile ?? statFromDisk
  }

  /** 绑定的 sidecar 路径（未绑定会话文件时为 null，即纯内存态）。 */
  get sidecarPath(): string | null {
    return this.sidecar
  }

  /** 内存里的条目数（含冲突态条目：它们留在内存里，但不可取回）。 */
  get size(): number {
    return this.items.size
  }

  /** 只读降级：sidecar 读不出来时不再写（整体重写会静默丢掉未知的历史存档）。 */
  get readOnly(): boolean {
    return this.degraded !== null
  }

  /** 降级原因，供工具 details 与日志暴露。 */
  get degradedReason(): RecallLookupReason | null {
    return this.degraded
  }

  /**
   * 绑定会话文件并载入 sidecar。
   *
   * 同一文件重复绑定是空操作（与上游一致）。读取失败不抛错：降级为只读并记原因，
   * 让 turn 继续跑，只是不再新增存档。降级在本次绑定内保持（不逐轮重试：读失败若
   * 是瞬时的，重试成功后整体重写仍可能拿旧内存覆盖磁盘），换会话文件重新绑定时复位。
   */
  bind(sessionFile: string | undefined): void {
    if (!sessionFile) return
    const sidecar = `${sessionFile}.spine.jsonl`
    if (sidecar === this.sidecar) return
    this.sidecar = sidecar
    this.dir = dirname(sessionFile)
    this.reload()
  }

  /** 查一个 ref：命中给条目（首次查表时完成延迟 sha256 校验），未命中给机器可判原因。 */
  lookup(ref: string): RecallStoreLookup {
    if (this.degraded) return { reason: this.degraded }
    const direct = this.lookupExact(ref)
    if (direct.item || direct.reason !== 'missing') return direct
    // 兼容裸 toolCallId：未显式带 ingress: 前缀时自动回退查 ingress:<ref>。
    if (ref.length > 0 && !ref.startsWith('ingress:')) {
      return this.lookupExact(`ingress:${ref}`)
    }
    return direct
  }

  private lookupExact(ref: string): RecallStoreLookup {
    if (this.conflictedIds.has(ref)) return { reason: 'conflict' }
    if (this.corruptIds.has(ref)) return { reason: 'corrupt' }
    const entry = this.verifyStoredEntry(ref)
    if (this.corruptIds.has(ref)) return { reason: 'corrupt' }
    if (!entry) return { reason: 'missing' }
    return { item: entry.item }
  }

  /** 与上游同形的取条目（冲突/损坏/降级都返回 undefined）。 */
  get(id: string): RecallItem | undefined {
    return this.lookup(id).item
  }

  /** 最近若干条可用的存档（新的在前），用于「没找到」时提示可用 ref。 */
  list(limit = 8): RecallItem[] {
    if (limit <= 0) return []
    const available: RecallItem[] = []
    const keys = Array.from(this.items.keys())
    for (let index = keys.length - 1; index >= 0; index -= 1) {
      const id = keys[index]
      if (!id || this.conflictedIds.has(id) || this.corruptIds.has(id)) continue
      const entry = this.verifyStoredEntry(id)
      if (!entry) continue
      available.push(entry.item)
      if (available.length >= limit) break
    }
    return available
  }

  /** 该 ref 的完整性档位：verified（v2 自洽）/ legacy（旧 v1，无完整性证明）。 */
  integrityOf(id: string): RecallIntegrity | undefined {
    return this.verifyStoredEntry(id)?.integrity
  }

  /**
   * 延迟 sha256 校验：v2 记录载入时只校字节数与 hex 格式，首次读取/碰撞检查时才算一次 sha256。
   * 校验不通过则把条目撤出 items、转记为 corrupt 并保留证据行，语义与载入期全量校验完全一致。
   */
  private verifyStoredEntry(id: string): StoredRecall | undefined {
    const entry = this.items.get(id)
    if (!entry) return undefined
    if (entry.hashVerified || entry.integrity !== 'verified') return entry
    if (sha256Hex(entry.item.text) === entry.sha256) {
      entry.hashVerified = true
      return entry
    }
    this.items.delete(id)
    this.markCorrupt(id, entry.raw, entry.sha256)
    return undefined
  }

  /**
   * 一刀的全部存档一次原子提交。
   *
   * 顺序刻意如此：先用磁盘现状校正快照 → 冲突/单条/总量判定 → 整体渲染 → 原子写 → 写成功才提交内存。
   * 失败时**不提交本批的任何改动**（唯一的例外：写盘前发现磁盘已被外部改过，就按磁盘重载——
   * 那是「对齐现实」，不是把本批写进去），调用方据此不出草案；既有存档与既有 ref 仍然可取。
   */
  putMany(items: RecallItem[]): RecallStorePutResult {
    if (items.length === 0) return { ok: true, stored: 0 }
    if (this.degraded) return { ok: false, reason: 'read_only', detail: this.degraded }
    // 单写者防御：外部（另一进程 / 旧请求的实例）在我们载入之后动过 sidecar，
    // 就按磁盘现状重载再判定本批；否则整体重写会静默抹掉对方追写的记录。
    if (this.sidecar && this.diskChanged()) {
      if (!this.reload()) return { ok: false, reason: 'read_only', detail: this.degraded ?? 'unreadable' }
    }

    const pending = new Map<string, StoredRecall>()
    const upgrades = new Set<string>()
    const rescued = new Set<string>()
    for (const item of items) {
      const existing = this.verifyStoredEntry(item.id)
      if (existing) {
        if (existing.item.text === item.text) {
          // 同 id 同内容：幂等去重；legacy 记录顺带升级为 verified（内容已由 hash 背书）。
          if (existing.integrity === 'legacy') upgrades.add(item.id)
          continue
        }
        // 同 id 不同内容：只拒绝本批，不改内存、不写盘（不拿新内容做新基准）。
        return { ok: false, reason: 'conflict' }
      }
      if (this.conflictedIds.has(item.id)) return { ok: false, reason: 'conflict' }
      const duplicate = pending.get(item.id)
      if (duplicate) {
        if (duplicate.item.text === item.text) continue
        return { ok: false, reason: 'conflict' }
      }
      const entry = storedRecall(item, 'verified', '')
      if (entry.bytes > this.maxItemBytes) {
        return { ok: false, reason: 'capacity', detail: 'item_too_large' }
      }
      if (this.corruptIds.has(item.id)) {
        // 校验失败的旧记录允许被自证的新记录覆盖（与载入时的 verified 救回规则一致），
        // 但坏行记下的 hash 必须与新记录一致：不一致就是同一 ref 的另一份内容，
        // 覆盖等于静默重绑定，拒绝（`corrupt`）。摘除坏行与状态变更都在写盘成功之后。
        const evidence = this.corruptEvidence.get(item.id)
        if (evidence && evidence.size > 0 && !evidence.has(entry.sha256)) {
          return { ok: false, reason: 'corrupt' }
        }
        rescued.add(item.id)
      }
      pending.set(item.id, entry)
    }
    if (pending.size === 0 && upgrades.size === 0) return { ok: true, stored: 0 }

    const nextItems: StoredRecall[] = []
    for (const entry of this.items.values()) {
      nextItems.push(
        upgrades.has(entry.item.id)
          ? storedRecall(entry.item, 'verified', '')
          : entry,
      )
    }
    nextItems.push(...pending.values())
    const nextPreserved = this.preserved.filter((entry) => !rescued.has(entry.id))

    if (!this.sidecar) {
      // 没有会话文件：内存态（与上游一致）。重启后自然消失，卡片 ref 只在本请求有效。
      this.commitMemory(nextItems, nextPreserved, rescued)
      return { ok: true, stored: pending.size }
    }

    const canAppend = !this.usesCustomWriteText
      && this.stamp !== undefined
      && !this.requiresRewriteCleanup
      && upgrades.size === 0
      && rescued.size === 0
      && pending.size > 0

    if (canAppend) {
      const appendLines = Array.from(pending.values(), (entry) => {
        const line = this.lineFor(entry)
        entry.raw = line
        return line
      })
      const appendChunk = `${appendLines.join('\n')}\n`
      const appendBytes = utf8Bytes(appendChunk)
      if (this.sidecarBytes + appendBytes > this.maxSidecarBytes) {
        return { ok: false, reason: 'capacity' }
      }
      try {
        this.appendText(this.sidecar, appendChunk)
      } catch (error) {
        return { ok: false, reason: 'write_failed', detail: shortErrorLabel(error) }
      }
      const expectedBytes = this.sidecarBytes + appendBytes
      const after = this.currentStamp()
      if (after && after.size !== expectedBytes) {
        this.reload()
        return { ok: true, stored: pending.size }
      }
      this.commitMemory(nextItems, nextPreserved, rescued)
      this.sidecarBytes = after?.size ?? expectedBytes
      this.stamp = after
      return { ok: true, stored: pending.size }
    }

    const rendered = this.render(nextItems, nextPreserved)
    const contentBytes = utf8Bytes(rendered.content)
    if (contentBytes > this.maxSidecarBytes) {
      if (pending.size === 0) {
        // 只有 legacy→verified 升级时不为容量放弃切割：跳过升级，legacy 记录继续保持可读。
        return { ok: true, stored: 0 }
      }
      // 不驱逐旧存档：旧卡片还在上下文里，删掉它们等于把已有 ref 变成死指针。
      return { ok: false, reason: 'capacity' }
    }
    try {
      this.writeText(this.sidecar, rendered.content)
    } catch (error) {
      return { ok: false, reason: 'write_failed', detail: shortErrorLabel(error) }
    }
    const after = this.currentStamp()
    if (after && after.size !== contentBytes) {
      // 写完到 stat 之间又被追写了：内存快照已经落后，按磁盘重载（本次提交的记录仍在盘上，
      // 对方的记录也不会在下一刀被我们的旧快照覆盖）。
      this.reload()
      return { ok: true, stored: pending.size }
    }
    nextItems.forEach((entry, index) => {
      entry.raw = rendered.lines[index] ?? this.lineFor(entry)
    })
    this.commitMemory(nextItems, nextPreserved, rescued)
    this.sidecarBytes = after?.size ?? contentBytes
    this.stamp = after
    this.requiresRewriteCleanup = false
    return { ok: true, stored: pending.size }
  }

  /**
   * 把一条存档写成独立文件，返回路径。
   *
   * 文件名是原文 sha256，不含 ref：ref 由模型从卡片上抄，手改（`../../x`、`a/b`）
   * 都进不了路径。每次调用都原子重写同一个文件，不自动删除用户已要求导出的文件。
   */
  dump(item: RecallItem): string {
    const path = join(this.dir ?? process.cwd(), `spine-recall-${sha256Hex(item.text)}.txt`)
    this.writeText(path, item.text)
    return path
  }

  /** 提交内存态：条目表、保留行、被救回的 corrupt 标记。 */
  private commitMemory(
    items: StoredRecall[],
    preserved: PreservedLine[],
    rescued: Set<string>,
  ): void {
    for (const entry of items) {
      if (entry.raw.length === 0) entry.raw = this.lineFor(entry)
    }
    this.items = new Map(items.map((entry) => [entry.item.id, entry]))
    this.preserved = preserved
    for (const id of rescued) {
      this.corruptIds.delete(id)
      this.corruptEvidence.delete(id)
    }
  }

  /** 重新载入 sidecar（切会话文件、或发现外部改动）；返回 false 表示读不出来、已降级。 */
  private reload(): boolean {
    this.items = new Map()
    this.conflictedIds = new Set()
    this.corruptIds = new Set()
    this.corruptEvidence = new Map()
    this.preserved = []
    this.degraded = null
    this.stamp = undefined
    this.sidecarBytes = 0
    this.requiresRewriteCleanup = false
    if (!this.sidecar) return true
    // 先取文件戳再读内容：如果别人恰好在这两步之间追写，戳会比内容旧，
    // 下一次 putMany 的 diskChanged 会再校正一次——方向安全（宁可多读一次，也不漏别人的记录）。
    const before = this.currentStamp()
    let text: string | undefined
    try {
      text = this.readText(this.sidecar)
    } catch {
      // 读不出来就整体重写 = 用空档案覆盖未知的历史存档，旧卡片上的 ref 会静默失效；
      // 宁可本次请求不再新增存档（调用方按 recall_write_failed 放弃切割）。
      this.degraded = 'unreadable'
      return false
    }
    if (text !== undefined) {
      this.load(text)
      this.sidecarBytes = before?.size ?? utf8Bytes(text)
    }
    this.stamp = before
    return true
  }

  /** 当前 sidecar 文件戳；未绑定或无文件时为 undefined。 */
  private currentStamp(): RecallSidecarStamp | undefined {
    if (!this.sidecar) return undefined
    return this.statFile(this.sidecar)
  }

  /** 载入之后 sidecar 是否被外部改过（增删都算；mtime/大小任一变化即重载）。 */
  private diskChanged(): boolean {
    const current = this.currentStamp()
    const previous = this.stamp
    if (current === undefined || previous === undefined) return current !== previous
    return current.size !== previous.size || current.mtimeMs !== previous.mtimeMs
  }

  /** 把整份档案渲染成 sidecar 文本；同时返回与 `items` 对齐的行（供回填 `raw`）。 */
  private render(
    items: StoredRecall[],
    preserved: PreservedLine[],
  ): { content: string; lines: string[] } {
    const lines = items.map((entry) => this.lineFor(entry))
    const all = [...lines, ...preserved.map((entry) => entry.line)]
    return { content: all.length === 0 ? '' : `${all.join('\n')}\n`, lines }
  }

  /** 单条记录的序列化行；legacy 条目仍按 v1 形状写回，不补算 hash。 */
  private lineFor(entry: StoredRecall): string {
    const { id, label, text } = entry.item
    if (entry.integrity === 'legacy') {
      const record: RecallArchiveRecordV1 = { id, label, text }
      return JSON.stringify(record)
    }
    const record: RecallArchiveRecordV2 = {
      version: 2,
      id,
      label,
      text,
      bytes: entry.bytes,
      sha256: entry.sha256,
    }
    return JSON.stringify(record)
  }

  /**
   * 载入 sidecar 文本。
   *
   * 不可解析的行（撕裂尾行、中间行损坏）只跳过本行、在下次重写时被丢弃——
   * 它们已经无法还原成条目，留着只会让文件永远带着同一处坏字节。
   * 未知 `version` 或校验失败的记录则**按原样保留**：内容可能对人工排查有价值，
   * 也可能只是被人改过，保留但不取回是唯一不需要判断真伪的处理。
   */
  private load(text: string): void {
    if (text.length > 0 && !text.endsWith('\n')) {
      this.requiresRewriteCleanup = true
    }
    for (const line of text.split('\n')) {
      if (line.trim().length === 0) continue
      this.ingest(line)
    }
  }

  /** 单行载入：v2 快速结构+字节数检查（sha256 延迟到读取/碰撞时算）、v1 兼容、幂等去重、冲突判定。 */
  private ingest(line: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      this.requiresRewriteCleanup = true
      return
    }
    if (!isRecord(parsed)) {
      this.requiresRewriteCleanup = true
      return
    }
    const id = typeof parsed.id === 'string' ? parsed.id : ''
    const text = typeof parsed.text === 'string' ? parsed.text : undefined
    if (id.length === 0 || text === undefined) {
      this.requiresRewriteCleanup = true
      return
    }
    const label = typeof parsed.label === 'string' ? parsed.label : ''

    let integrity: RecallIntegrity = 'legacy'
    let parsedSha256 = ''
    let parsedBytes = 0
    if (parsed.version !== undefined) {
      const sha256 = typeof parsed.sha256 === 'string' ? parsed.sha256 : ''
      if (parsed.version !== 2 || !/^[0-9a-f]{64}$/.test(sha256)) {
        this.markCorrupt(id, line, sha256)
        return
      }
      const bytes = typeof parsed.bytes === 'number' ? parsed.bytes : Number.NaN
      const actualBytes = utf8Bytes(text)
      if (!Number.isFinite(bytes) || bytes !== actualBytes) {
        this.markCorrupt(id, line, sha256)
        return
      }
      integrity = 'verified'
      parsedSha256 = sha256
      parsedBytes = actualBytes
    }

    if (this.conflictedIds.has(id)) {
      // 已经处于冲突态的 ref：多出来的行照原样保留，不参与取回。
      this.preserved.push({ id, line })
      return
    }

    // 遇到已有条目或已损坏条目时，立刻完成既有条目与当前行的 sha256 校验，准确区分冲突/幂等/救回。
    const hasCollisionOrCorrupt = this.items.has(id) || this.corruptIds.has(id)
    let incomingHashVerified = integrity !== 'verified'
    if (integrity === 'verified' && hasCollisionOrCorrupt) {
      if (parsedSha256 !== sha256Hex(text)) {
        this.markCorrupt(id, line, parsedSha256)
        return
      }
      incomingHashVerified = true
    }

    const existing = this.verifyStoredEntry(id)
    if (!existing) {
      if (this.corruptIds.has(id) && integrity === 'verified') {
        // 可自证的新记录可以救回一个此前校验失败的 ref（例如人工修复了 sidecar）：
        // 坏行按 id 摘掉，并标记需要一次全量重写以把盘上坏行清理掉。
        this.corruptIds.delete(id)
        this.corruptEvidence.delete(id)
        this.preserved = this.preserved.filter((entry) => entry.id !== id)
        this.requiresRewriteCleanup = true
      }
      if (this.corruptIds.has(id)) {
        this.preserved.push({ id, line })
        return
      }
      this.items.set(id, integrity === 'verified'
        ? {
            item: { id, label, text },
            integrity,
            raw: line,
            bytes: parsedBytes,
            sha256: parsedSha256,
            hashVerified: incomingHashVerified,
          }
        : storedRecall({ id, label, text }, integrity, line))
      return
    }
    if (existing.item.text === text) {
      // 同 id 同内容：幂等去重。v2 记录在场时把 legacy 升级为 verified——内容已由 hash 背书。
      if (integrity === 'verified' && existing.integrity === 'legacy') {
        this.items.set(id, {
          ...existing,
          integrity,
          raw: line,
          bytes: parsedBytes,
          sha256: parsedSha256,
          hashVerified: incomingHashVerified,
        })
      }
      return
    }

    // 同 id 不同内容：冲突态。绝不 last-write-wins，也不假装其中一份是对的。
    this.items.delete(id)
    this.conflictedIds.add(id)
    this.corruptIds.delete(id)
    this.corruptEvidence.delete(id)
    this.preserved.push({ id, line: existing.raw }, { id, line })
  }

  /** 校验失败的记录：不可取回，但按原样保留在 sidecar 里供人工排查。 */
  private markCorrupt(id: string, line: string, evidenceSha?: string): void {
    this.requiresRewriteCleanup = true
    this.preserved.push({ id, line })
    if (this.items.has(id) || this.conflictedIds.has(id)) return
    this.corruptIds.add(id)
    if (evidenceSha && /^[0-9a-f]{64}$/.test(evidenceSha)) {
      const evidence = this.corruptEvidence.get(id) ?? new Set<string>()
      evidence.add(evidenceSha)
      this.corruptEvidence.set(id, evidence)
    }
  }
}

function estimateRecallPageTokens(text: string): number {
  return Math.max(1, estimateLiveCompactTokens(text))
}

/**
 * 按行分页/字面量过滤格式化存档原文，并受单页 token 软预算约束。
 *
 * 预算用 CJK 感知估算器（与切割/入站同一口径）：纯 len/4 会把中文页的实际 token
 * 低估约 2.5 倍，违背分页防二次膨胀的初衷。超长单行按预算切片并给出
 * nextOffset + nextColumn 续读指针（column 入参消费）；query 模式下 offset 是
 * 过滤后序列的位置而非行号，续读提示给出的 offset 与入参语义自洽。
 */
export function formatRecallPage(
  text: string,
  options: { offset?: number; limit?: number; query?: string; column?: number; structureView?: boolean },
): {
  body: string
  totalLines: number
  startLine: number
  endLine: number
  truncated: boolean
  matchedCount?: number
  nextOffset?: number
  nextColumn?: number
} {
  const useStructureView = options.column === undefined && (
    options.structureView === true
    || (options.structureView !== false && isCompactJsonText(text))
  )
  const sourceText = useStructureView ? readableView(text) : text
  const allLines = sourceText.length === 0 ? [''] : sourceText.split(/\r?\n/)
  const totalLines = allLines.length
  const query = typeof options.query === 'string' && options.query.length > 0
    ? options.query
    : undefined
  const lowerQuery = query?.toLowerCase()

  const indices: number[] = []
  let matchedCount: number | undefined
  if (lowerQuery !== undefined) {
    const picked = new Set<number>()
    let hits = 0
    for (let i = 0; i < totalLines; i += 1) {
      if ((allLines[i] ?? '').toLowerCase().includes(lowerQuery)) {
        hits += 1
        if (i > 0) picked.add(i - 1)
        picked.add(i)
        if (i + 1 < totalLines) picked.add(i + 1)
      }
    }
    matchedCount = hits
    indices.push(...Array.from(picked).sort((a, b) => a - b))
    if (indices.length === 0) {
      return {
        body: `（未找到包含 "${query}" 的行；共 ${totalLines} 行）`,
        totalLines,
        startLine: 0,
        endLine: 0,
        truncated: false,
        matchedCount: 0,
      }
    }
  } else {
    for (let i = 0; i < totalLines; i += 1) indices.push(i)
  }

  const rawOffset = typeof options.offset === 'number' && Number.isFinite(options.offset)
    ? Math.floor(options.offset)
    : 1
  const rawLimit = typeof options.limit === 'number' && Number.isFinite(options.limit)
    ? Math.floor(options.limit)
    : DEFAULT_RECALL_PAGE_LINES
  const rawColumn = typeof options.column === 'number' && Number.isFinite(options.column) && options.column >= 1
    ? Math.floor(options.column)
    : 1
  let startPos = lowerQuery !== undefined
    ? Math.max(0, Math.min(indices.length, rawOffset - 1))
    : Math.max(0, Math.min(totalLines, rawOffset - 1))
  // column 只作用于本页第一行；若该行已被读完（剩余长度不足），顺移到下一行/位置。
  if (rawColumn > 1) {
    while (startPos < indices.length && (allLines[indices[startPos]!]?.length ?? 0) <= rawColumn - 1) {
      startPos += 1
    }
  }
  const pageLimit = Math.max(1, Math.min(1000, rawLimit))
  const maxTokensBudget = DEFAULT_RECALL_PAGE_MAX_TOKENS

  const rendered: string[] = []
  let usedTokens = 0
  let prevIdx = -1
  let consumed = 0
  let nextOffset: number | undefined
  let nextColumn: number | undefined
  let firstLineNo = 0
  let lastLineNo = 0

  for (let pos = startPos; pos < indices.length && consumed < pageLimit; pos += 1) {
    const idx = indices[pos]!
    const lineText = allLines[idx] ?? ''
    const effectiveText = pos === startPos && rawColumn > 1 ? lineText.slice(rawColumn - 1) : lineText
    const prefix = lowerQuery !== undefined ? `${idx + 1}: ` : ''
    const gap = lowerQuery !== undefined && prevIdx >= 0 && idx > prevIdx + 1 ? '...\n' : ''
    const piece = `${gap}${prefix}${effectiveText}`
    const addedTokens = estimateLiveCompactTokens((rendered.length > 0 ? '\n' : '') + piece)

    if (usedTokens + addedTokens > maxTokensBudget) {
      if (rendered.length === 0) {
        // 单行超预算：二分找最大可容切片，续读指针留在同一行/位置并给出绝对列号。
        const frameText = `${gap}${prefix}`
        let lo = 1
        let hi = effectiveText.length
        let sliceLen = 1
        while (lo <= hi) {
          const mid = (lo + hi) >> 1
          if (estimateLiveCompactTokens(frameText + effectiveText.slice(0, mid)) <= maxTokensBudget) {
            sliceLen = mid
            lo = mid + 1
          } else {
            hi = mid - 1
          }
        }
        rendered.push(`${frameText}${effectiveText.slice(0, sliceLen)}`)
        firstLineNo = idx + 1
        lastLineNo = idx + 1
        nextOffset = lowerQuery !== undefined ? pos + 1 : idx + 1
        nextColumn = rawColumn + sliceLen
        consumed += 1
        break
      }
      nextOffset = lowerQuery !== undefined ? pos + 1 : idx + 1
      break
    }

    rendered.push(piece)
    usedTokens += addedTokens
    if (firstLineNo === 0) firstLineNo = idx + 1
    lastLineNo = idx + 1
    prevIdx = idx
    consumed += 1
  }

  if (nextOffset === undefined && startPos + consumed < indices.length) {
    const nextIdx = indices[startPos + consumed]!
    nextOffset = lowerQuery !== undefined ? startPos + consumed + 1 : nextIdx + 1
  }

  if (rendered.length === 0) {
    return {
      body: `（offset 已超出末尾：共 ${totalLines} 行）`,
      totalLines,
      startLine: 0,
      endLine: 0,
      truncated: false,
      ...(matchedCount !== undefined ? { matchedCount } : {}),
    }
  }

  const truncated = nextOffset !== undefined || nextColumn !== undefined
  return {
    body: rendered.join('\n'),
    totalLines,
    startLine: firstLineNo,
    endLine: lastLineNo,
    truncated,
    ...(matchedCount !== undefined ? { matchedCount } : {}),
    ...(nextOffset !== undefined ? { nextOffset } : {}),
    ...(nextColumn !== undefined ? { nextColumn } : {}),
  }
}

/**
 * `recallResult` 的 Proma 替代：保留 `{text, found}` 契约，新增机器可判 `reason` 与按行分页/过滤。
 *
 * 文案沿用上游结构（内联原文 / 写文件后给路径 / 未找到时提示可用 ref），
 * 差别只有两点：文件路径用 hash 命名，失败时给出 reason 而不是含糊的「没找到」。
 */
export function recallStoreResult(
  store: LiveCompactRecallStore,
  ref: string,
  optionsOrToFile: boolean | RecallReadOptions = false,
): RecallStoreResult {
  const options: RecallReadOptions = typeof optionsOrToFile === 'boolean'
    ? { toFile: optionsOrToFile }
    : optionsOrToFile
  const toFile = options.toFile === true
  const hasPageParams = options.offset !== undefined || options.limit !== undefined || options.column !== undefined || (typeof options.query === 'string' && options.query.length > 0)

  const lookup = store.lookup(ref)
  const item = lookup.item
  if (item) {
    if (!toFile && hasPageParams) {
      const legacy = store.integrityOf(item.id) === 'legacy'
        ? '（legacy 存档，未做完整性校验）'
        : ''
      const page = formatRecallPage(item.text, options)
      const metaParts = [
        `共 ${page.totalLines} 行`,
        page.startLine > 0 ? `当前 L${page.startLine}–L${page.endLine}` : (page.matchedCount !== undefined ? '无匹配行' : '超出末尾'),
      ]
      if (page.matchedCount !== undefined) metaParts.push(`命中 ${page.matchedCount} 行`)
      const continueHint = page.truncated
        ? `\n[续读提示：还有后续内容，请调用 spine_recall(ref="${item.id}", offset=${page.nextOffset ?? page.endLine + 1}${page.nextColumn ? `, limit=1, column=${page.nextColumn}` : ''}${options.query ? `, query=${JSON.stringify(options.query)}` : ''})]`
        : ''
      return {
        found: true,
        resolvedRef: item.id,
        text: `这是 ${item.label} 被切掉的存档原文${legacy}（${metaParts.join('，')}，约 ${estimateRecallPageTokens(page.body)} tok）：\n${page.body}${continueHint}`,
      }
    }
    if (!toFile && item.text.length <= RECALL_INLINE_LIMIT) {
      const legacy = store.integrityOf(item.id) === 'legacy'
        ? '（legacy 存档，未做完整性校验）'
        : ''
      return {
        found: true,
        resolvedRef: item.id,
        text: `这是 ${item.label} 被切掉的存档原文${legacy}：\n${item.text}`,
      }
    }
    try {
      const path = store.dump(item)
      return {
        found: true,
        resolvedRef: item.id,
        text: `${item.label} 的存档原文共 ${item.text.length} 字，已写入 ${path}，用 read 工具读取（可带 offset/limit 分段）。开头预览：\n${safeSliceStart(item.text, 500)}`,
      }
    } catch {
      // 导出失败不能让工具调用崩掉：原文仍在内存里，先给预览。
      return {
        found: true,
        resolvedRef: item.id,
        reason: 'write_failed',
        text: `${item.label} 的存档原文已找到（共 ${item.text.length} 字），但写入文件失败；开头预览：\n${safeSliceStart(item.text, 500)}`,
      }
    }
  }

  const available = store.list(8).map((entry) => `${entry.id}＝${entry.label}`).join('；')
  const hint = available ? `当前可用存档：${available}。` : '当前没有任何存档。'
  switch (lookup.reason) {
    case 'corrupt':
      return {
        found: false,
        reason: 'corrupt',
        text: `ref=${ref} 的存档校验失败（记录里的 sha256 或字节数与原文不符），已拒绝返回可能被改写的内容。${hint}请核对 Spine 卡片上的 ref，或重新读取源文件。`,
      }
    case 'conflict':
      return {
        found: false,
        reason: 'conflict',
        text: `ref=${ref} 存在冲突记录（同一 ref 有多份不同内容），已拒绝返回任何一份。${hint}请核对 Spine 卡片上的 ref，或重新读取源文件。`,
      }
    case 'unreadable':
      return {
        found: false,
        reason: 'unreadable',
        text: `ref=${ref} 的存档当前不可用：sidecar 读取失败，本次请求已降级为只读，不再新增存档。${hint}`,
      }
    default:
      return {
        found: false,
        reason: 'missing',
        text: `没有找到 ref=${ref} 的存档。${hint}请核对 Spine 卡片上的 ref。`,
      }
  }
}

/** 存档失败原因 → 决策事件里的短 reason（不含正文，便于按原因聚合）。 */
export function recallFailureEventReason(reason: RecallStoreFailure): string {
  switch (reason) {
    case 'conflict':
      return 'recall_conflict'
    case 'corrupt':
      return 'recall_corrupt'
    case 'capacity':
      return 'recall_capacity'
    case 'write_failed':
      return 'recall_write_failed'
    case 'read_only':
      return 'recall_write_failed'
  }
}