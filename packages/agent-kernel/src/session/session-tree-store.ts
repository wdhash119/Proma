/**
 * SessionTreeStore：Proma v2 单源树状会话存储。
 *
 * 一条 JSONL 首行 header + 逐行 append-only 条目；消息条目直接携带 UI uuid。
 * 支持分支投影、context_edit 叠加（绝不改写原始条目）、fork 导出与 leaf 指针回退。
 */
import { randomUUID } from 'node:crypto'
import type {
  KernelContentBlock,
  KernelImageBlock,
  KernelTextBlock,
  KernelThinkingBlock,
  KernelToolCallBlock,
} from '../types/content.ts'
import type { KernelJsonValue } from '../types/json.ts'
import type { KernelMessage } from '../types/message.ts'
import {
  appendSessionEntryLine,
  isRecord,
  readSessionFileLines,
  writeSessionTreeFileAtomic,
} from './persistence.ts'
import {
  SESSION_TREE_VERSION,
  type ProjectedSessionEntry,
  type SessionBranchCheckpointEntry,
  type SessionCompactionEntry,
  type SessionCompactionInput,
  type SessionContextEditEntry,
  type SessionContextEditReplacement,
  type SessionContextEditSource,
  type SessionForkOrigin,
  type SessionMessageEntry,
  type SessionProjection,
  type SessionSystemEventEntry,
  type SessionTreeEntry,
  type SessionTreeHeader,
} from './types.ts'

const COMPACTION_REASONS = new Set(['manual', 'threshold', 'overflow', 'tool'])
const CONTEXT_EDIT_SOURCES = new Set(['live-compact', 'system'])
const MESSAGE_ROLES = new Set(['user', 'assistant', 'toolResult', 'custom'])

export interface SessionTreeCreateOptions {
  filePath?: string
  cwd?: string
  sessionId?: string
  createdAt?: number
  forkedFrom?: SessionForkOrigin
  idFactory?: () => string
  uuidFactory?: () => string
  now?: () => number
}

export type SessionTreeInMemoryOptions = Omit<SessionTreeCreateOptions, 'filePath'>

export interface SessionForkOptions {
  sessionId?: string
  cwd?: string
  createdAt?: number
  idFactory?: () => string
  uuidFactory?: () => string
  now?: () => number
}

export interface SessionMessageAppendOptions {
  parentId?: string | null
  uuid?: string
  timestamp?: number
  id?: string
}

function defaultIdFactory(): string {
  return randomUUID().slice(0, 8)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function validateForkOrigin(value: unknown, lineNumber: number): SessionForkOrigin | undefined {
  if (value === undefined) {
    return undefined
  }
  if (!isRecord(value) || typeof value.sessionId !== 'string' || typeof value.entryId !== 'string') {
    throw new Error(`会话文件第 ${lineNumber} 行 header.forkedFrom 格式非法`)
  }
  return { sessionId: value.sessionId, entryId: value.entryId }
}

function validateHeaderValue(value: unknown, lineNumber: number, filePath: string): SessionTreeHeader {
  if (!isRecord(value) || value.type !== 'header') {
    throw new Error(`会话文件第 ${lineNumber} 行缺少合法 v2 header（${filePath}）`)
  }
  if (value.version !== SESSION_TREE_VERSION) {
    throw new Error(
      `不支持的会话文件版本：${String(value.version)}（${filePath}，需要 ${SESSION_TREE_VERSION}）`,
    )
  }
  if (typeof value.sessionId !== 'string' || value.sessionId.length === 0) {
    throw new Error(`会话文件第 ${lineNumber} 行 header.sessionId 非法（${filePath}）`)
  }
  if (typeof value.cwd !== 'string') {
    throw new Error(`会话文件第 ${lineNumber} 行 header.cwd 非法（${filePath}）`)
  }
  if (typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt)) {
    throw new Error(`会话文件第 ${lineNumber} 行 header.createdAt 非法（${filePath}）`)
  }
  const forkedFrom = validateForkOrigin(value.forkedFrom, lineNumber)
  return {
    type: 'header',
    version: 2,
    sessionId: value.sessionId,
    cwd: value.cwd,
    createdAt: value.createdAt,
    ...(forkedFrom ? { forkedFrom } : {}),
  }
}

function validateEntryValue(value: unknown, lineNumber: number): SessionTreeEntry {
  if (!isRecord(value)) {
    throw new Error(`会话文件第 ${lineNumber} 行条目不是 JSON 对象`)
  }
  if (typeof value.id !== 'string' || value.id.length === 0) {
    throw new Error(`会话文件第 ${lineNumber} 行条目缺少 id`)
  }
  if (value.parentId !== null && typeof value.parentId !== 'string') {
    throw new Error(`会话文件第 ${lineNumber} 行条目 ${value.id} 的 parentId 非法`)
  }
  if (typeof value.timestamp !== 'number' || !Number.isFinite(value.timestamp)) {
    throw new Error(`会话文件第 ${lineNumber} 行条目 ${value.id} 的 timestamp 非法`)
  }
  switch (value.type) {
    case 'message': {
      if (typeof value.uuid !== 'string' || !isRecord(value.message)) {
        throw new Error(`会话文件第 ${lineNumber} 行 message 条目缺少 uuid/message`)
      }
      if (typeof value.message.role !== 'string' || !MESSAGE_ROLES.has(value.message.role)) {
        throw new Error(`会话文件第 ${lineNumber} 行 message 条目 ${value.id} 的 role 非法`)
      }
      return value as unknown as SessionMessageEntry
    }
    case 'compaction': {
      if (typeof value.summary !== 'string' || typeof value.firstKeptEntryId !== 'string') {
        throw new Error(`会话文件第 ${lineNumber} 行 compaction 条目缺少 summary/firstKeptEntryId`)
      }
      if (typeof value.tokensBefore !== 'number' || !Number.isFinite(value.tokensBefore)) {
        throw new Error(`会话文件第 ${lineNumber} 行 compaction 条目 tokensBefore 非法`)
      }
      if (typeof value.reason !== 'string' || !COMPACTION_REASONS.has(value.reason)) {
        throw new Error(`会话文件第 ${lineNumber} 行 compaction 条目 reason 非法`)
      }
      if (value.estimatedTokensAfter !== undefined
        && (typeof value.estimatedTokensAfter !== 'number'
          || !Number.isFinite(value.estimatedTokensAfter))) {
        throw new Error(`会话文件第 ${lineNumber} 行 compaction 条目 estimatedTokensAfter 非法`)
      }
      return value as unknown as SessionCompactionEntry
    }
    case 'context_edit': {
      if (typeof value.targetId !== 'string' || value.targetId.length === 0) {
        throw new Error(`会话文件第 ${lineNumber} 行 context_edit 条目缺少 targetId`)
      }
      if (typeof value.source !== 'string' || !CONTEXT_EDIT_SOURCES.has(value.source)) {
        throw new Error(`会话文件第 ${lineNumber} 行 context_edit 条目 source 非法`)
      }
      if (value.replacement !== null) {
        if (!isRecord(value.replacement)) {
          throw new Error(`会话文件第 ${lineNumber} 行 context_edit replacement 非法`)
        }
        const content = value.replacement.content
        if (typeof content !== 'string' && !Array.isArray(content)) {
          throw new Error(`会话文件第 ${lineNumber} 行 context_edit replacement.content 非法`)
        }
      }
      return value as unknown as SessionContextEditEntry
    }
    case 'branch_checkpoint': {
      if (typeof value.targetEntryId !== 'string' || value.targetEntryId.length === 0) {
        throw new Error(`会话文件第 ${lineNumber} 行 branch_checkpoint 缺少 targetEntryId`)
      }
      if (value.label !== undefined && typeof value.label !== 'string') {
        throw new Error(`会话文件第 ${lineNumber} 行 branch_checkpoint label 非法`)
      }
      return value as unknown as SessionBranchCheckpointEntry
    }
    case 'system_event': {
      if (typeof value.subtype !== 'string' || value.subtype.length === 0) {
        throw new Error(`会话文件第 ${lineNumber} 行 system_event 缺少 subtype`)
      }
      if (!Object.prototype.hasOwnProperty.call(value, 'payload')) {
        throw new Error(`会话文件第 ${lineNumber} 行 system_event 缺少 payload`)
      }
      return value as unknown as SessionSystemEventEntry
    }
    default:
      throw new Error(`会话文件第 ${lineNumber} 行条目类型未知：${String(value.type)}`)
  }
}

function isTextOrImageBlock(block: KernelContentBlock): block is KernelTextBlock | KernelImageBlock {
  return block.type === 'text' || block.type === 'image'
}

function isAssistantContentBlock(
  block: KernelContentBlock,
): block is KernelTextBlock | KernelThinkingBlock | KernelToolCallBlock {
  return block.type === 'text' || block.type === 'thinking' || block.type === 'toolCall'
}

/** 把 context_edit replacement 应用到单条消息副本（绝不修改原始消息对象）。 */
function applyEditToMessage(
  message: KernelMessage,
  edit: SessionContextEditEntry,
): KernelMessage | undefined {
  if (edit.replacement === null) {
    return undefined
  }
  const replacement = edit.replacement.content
  switch (message.role) {
    case 'user': {
      const content = typeof replacement === 'string'
        ? replacement
        : replacement.filter(isTextOrImageBlock).map((block) => ({ ...block }))
      return { ...message, content }
    }
    case 'assistant': {
      const content = typeof replacement === 'string'
        ? [{ type: 'text' as const, text: replacement }]
        : replacement.filter(isAssistantContentBlock).map((block) => ({ ...block }))
      return { ...message, content }
    }
    case 'toolResult': {
      const content = typeof replacement === 'string'
        ? [{ type: 'text' as const, text: replacement }]
        : replacement.filter(isTextOrImageBlock).map((block) => ({ ...block }))
      return { ...message, content }
    }
    case 'custom': {
      const content = typeof replacement === 'string'
        ? replacement
        : replacement.filter(isTextOrImageBlock).map((block) => ({ ...block }))
      return { ...message, content }
    }
  }
}

function compactionSummaryMessage(entry: SessionCompactionEntry): KernelMessage {
  return {
    role: 'user',
    content: `[上下文压缩摘要]（压缩前约 ${entry.tokensBefore} tokens）\n${entry.summary}`,
    timestamp: entry.timestamp,
    uuid: `compaction:${entry.id}`,
  }
}

function validateCompactionInput(input: SessionCompactionInput): void {
  if (typeof input.summary !== 'string') {
    throw new Error('compaction.summary 必须是字符串')
  }
  if (typeof input.firstKeptEntryId !== 'string' || input.firstKeptEntryId.length === 0) {
    throw new Error('compaction.firstKeptEntryId 必须是非空条目 id')
  }
  if (typeof input.tokensBefore !== 'number' || !Number.isFinite(input.tokensBefore)) {
    throw new Error('compaction.tokensBefore 必须是有限数字')
  }
  if (input.estimatedTokensAfter !== undefined
    && (typeof input.estimatedTokensAfter !== 'number' || !Number.isFinite(input.estimatedTokensAfter))) {
    throw new Error('compaction.estimatedTokensAfter 必须是有限数字')
  }
  if (!COMPACTION_REASONS.has(input.reason)) {
    throw new Error(`compaction.reason 非法：${String(input.reason)}`)
  }
}

function validateContextEditReplacement(
  replacement: SessionContextEditReplacement | null,
): void {
  if (replacement === null) {
    return
  }
  if (typeof replacement !== 'object' || replacement === null) {
    throw new Error('context_edit.replacement 必须是 { content } 或 null')
  }
  const content = replacement.content
  if (typeof content !== 'string' && !Array.isArray(content)) {
    throw new Error('context_edit.replacement.content 必须是字符串或内容块数组')
  }
}

export class SessionTreeStore {
  private readonly header: SessionTreeHeader
  private readonly entries: SessionTreeEntry[] = []
  private readonly entryMap = new Map<string, SessionTreeEntry>()
  private readonly filePath?: string
  private readonly idFactory: () => string
  private readonly uuidFactory: () => string
  private readonly now: () => number
  private leafId: string | null = null

  private constructor(options: {
    header: SessionTreeHeader
    entries: readonly SessionTreeEntry[]
    filePath?: string
    leafId?: string | null
    idFactory?: () => string
    uuidFactory?: () => string
    now?: () => number
  }) {
    this.header = options.header
    this.entries = [...options.entries]
    for (const entry of this.entries) {
      this.entryMap.set(entry.id, entry)
    }
    this.filePath = options.filePath
    this.idFactory = options.idFactory ?? defaultIdFactory
    this.uuidFactory = options.uuidFactory ?? (() => randomUUID())
    this.now = options.now ?? (() => Date.now())
    this.leafId = options.leafId !== undefined
      ? options.leafId
      : (this.entries[this.entries.length - 1]?.id ?? null)
  }

  /** 创建新的 v2 会话（可选持久化文件以原子方式写入 header）。 */
  static create(options: SessionTreeCreateOptions = {}): SessionTreeStore {
    const now = options.now ?? (() => Date.now())
    const uuidFactory = options.uuidFactory ?? (() => randomUUID())
    const idFactory = options.idFactory ?? defaultIdFactory
    const header: SessionTreeHeader = {
      type: 'header',
      version: 2,
      sessionId: options.sessionId ?? uuidFactory(),
      cwd: options.cwd ?? process.cwd(),
      createdAt: options.createdAt ?? now(),
      ...(options.forkedFrom ? { forkedFrom: { ...options.forkedFrom } } : {}),
    }
    if (options.filePath) {
      writeSessionTreeFileAtomic(options.filePath, header, [])
    }
    return new SessionTreeStore({
      header,
      entries: [],
      ...(options.filePath ? { filePath: options.filePath } : {}),
      leafId: null,
      idFactory,
      uuidFactory,
      now,
    })
  }

  /** 创建仅内存会话。 */
  static inMemory(options: SessionTreeInMemoryOptions = {}): SessionTreeStore {
    return SessionTreeStore.create({ ...options, filePath: undefined })
  }

  /** 打开已有 v2 JSONL 会话；缺失文件、损坏行、非法条目均给出明确诊断。 */
  static open(filePath: string): SessionTreeStore {
    const lines = readSessionFileLines(filePath)
    if (lines.length === 0) {
      throw new Error(`会话文件为空或缺少 header：${filePath}`)
    }
    const [headerLine] = lines
    if (!headerLine) {
      throw new Error(`会话文件为空或缺少 header：${filePath}`)
    }
    const header = validateHeaderValue(headerLine.value, headerLine.lineNumber, filePath)
    const entries: SessionTreeEntry[] = []
    const lineById = new Map<string, number>()
    for (const line of lines.slice(1)) {
      const entry = validateEntryValue(line.value, line.lineNumber)
      if (lineById.has(entry.id)) {
        throw new Error(
          `会话文件第 ${line.lineNumber} 行条目 id 重复：${entry.id}（首次出现在第 ${lineById.get(entry.id)} 行）`,
        )
      }
      lineById.set(entry.id, line.lineNumber)
      entries.push(entry)
    }
    const messageUuids = new Set<string>()
    for (const entry of entries) {
      if (entry.type === 'message') {
        messageUuids.add(entry.uuid)
        if (entry.message.uuid) {
          messageUuids.add(entry.message.uuid)
        }
      }
    }
    for (const entry of entries) {
      const lineNumber = lineById.get(entry.id) ?? 0
      if (entry.parentId !== null && !lineById.has(entry.parentId)) {
        throw new Error(
          `会话文件第 ${lineNumber} 行条目 ${entry.id} 的 parentId 不存在：${entry.parentId}`,
        )
      }
      if (entry.type === 'compaction' && !lineById.has(entry.firstKeptEntryId)) {
        throw new Error(
          `会话文件第 ${lineNumber} 行 compaction 的 firstKeptEntryId 不存在：${entry.firstKeptEntryId}`,
        )
      }
      if (
        entry.type === 'context_edit'
        && !lineById.has(entry.targetId)
        && !messageUuids.has(entry.targetId)
      ) {
        throw new Error(
          `会话文件第 ${lineNumber} 行 context_edit 的 targetId 不存在：${entry.targetId}`,
        )
      }
      if (entry.type === 'branch_checkpoint' && !lineById.has(entry.targetEntryId)) {
        throw new Error(
          `会话文件第 ${lineNumber} 行 branch_checkpoint 的 targetEntryId 不存在：${entry.targetEntryId}`,
        )
      }
    }
    return new SessionTreeStore({
      header,
      entries,
      filePath,
      leafId: entries[entries.length - 1]?.id ?? null,
    })
  }

  getFilePath(): string | undefined {
    return this.filePath
  }

  getHeader(): SessionTreeHeader {
    return {
      ...this.header,
      ...(this.header.forkedFrom ? { forkedFrom: { ...this.header.forkedFrom } } : {}),
    }
  }

  getEntries(): readonly SessionTreeEntry[] {
    return [...this.entries]
  }

  getLeafId(): string | null {
    return this.leafId
  }

  getEntry(entryId: string): SessionTreeEntry | undefined {
    return this.entryMap.get(entryId)
  }

  findEntryByMessageUuid(uuid: string): SessionMessageEntry | undefined {
    for (let index = this.entries.length - 1; index >= 0; index--) {
      const entry = this.entries[index]
      if (entry?.type === 'message' && (entry.uuid === uuid || entry.message.uuid === uuid)) {
        return entry
      }
    }
    return undefined
  }

  /** 解析条目 id 或消息 uuid 为目标条目。 */
  resolveEntryRef(entryOrMessageUuid: string): SessionTreeEntry {
    const byId = this.entryMap.get(entryOrMessageUuid)
    if (byId) {
      return byId
    }
    const byMessage = this.findEntryByMessageUuid(entryOrMessageUuid)
    if (byMessage) {
      return byMessage
    }
    throw new Error(`找不到目标条目或消息：${entryOrMessageUuid}`)
  }

  private nextEntryId(): string {
    for (let attempt = 0; attempt < 100; attempt++) {
      const id = this.idFactory()
      if (!this.entryMap.has(id)) {
        return id
      }
    }
    return randomUUID()
  }

  /** 追加条目（先落盘后更新内存，保证持久化失败时内存不超前）。 */
  private appendEntry(entry: SessionTreeEntry): void {
    if (this.entryMap.has(entry.id)) {
      throw new Error(`条目 id 已存在：${entry.id}`)
    }
    if (this.filePath) {
      appendSessionEntryLine(this.filePath, entry)
    }
    this.entries.push(entry)
    this.entryMap.set(entry.id, entry)
    this.leafId = entry.id
  }

  private resolveParentId(parentId: string | null | undefined): string | null {
    if (parentId === undefined) {
      return this.leafId
    }
    if (parentId !== null && !this.entryMap.has(parentId)) {
      throw new Error(`父条目不存在：${parentId}`)
    }
    return parentId
  }

  appendMessage(
    message: KernelMessage,
    options: SessionMessageAppendOptions = {},
  ): SessionMessageEntry {
    const parentId = this.resolveParentId(options.parentId)
    const uuid = options.uuid
      ?? (message.uuid && message.uuid.length > 0 ? message.uuid : undefined)
      ?? this.uuidFactory()
    const normalizedMessage = { ...message, uuid } as KernelMessage
    const entry: SessionMessageEntry = {
      type: 'message',
      id: options.id ?? this.nextEntryId(),
      parentId,
      timestamp: options.timestamp ?? this.now(),
      uuid,
      message: normalizedMessage,
    }
    this.appendEntry(entry)
    return entry
  }

  appendCompaction(input: SessionCompactionInput): SessionCompactionEntry {
    validateCompactionInput(input)
    if (!this.entryMap.has(input.firstKeptEntryId)) {
      throw new Error(`compaction.firstKeptEntryId 不存在：${input.firstKeptEntryId}`)
    }
    const entry: SessionCompactionEntry = {
      type: 'compaction',
      id: this.nextEntryId(),
      parentId: this.leafId,
      timestamp: this.now(),
      summary: input.summary,
      firstKeptEntryId: input.firstKeptEntryId,
      tokensBefore: input.tokensBefore,
      ...(input.estimatedTokensAfter !== undefined
        ? { estimatedTokensAfter: input.estimatedTokensAfter }
        : {}),
      reason: input.reason,
    }
    this.appendEntry(entry)
    return entry
  }

  appendContextEdit(
    targetId: string,
    replacement: SessionContextEditReplacement | null,
    source: SessionContextEditSource = 'system',
  ): SessionContextEditEntry {
    let resolvedTargetId = targetId
    if (!this.entryMap.has(resolvedTargetId)) {
      const byMessage = this.findEntryByMessageUuid(resolvedTargetId)
      if (byMessage) {
        resolvedTargetId = byMessage.id
      } else {
        throw new Error(`context_edit.targetId 不存在：${targetId}`)
      }
    }
    if (!CONTEXT_EDIT_SOURCES.has(source)) {
      throw new Error(`context_edit.source 非法：${String(source)}`)
    }
    validateContextEditReplacement(replacement)
    const entry: SessionContextEditEntry = {
      type: 'context_edit',
      id: this.nextEntryId(),
      parentId: this.leafId,
      timestamp: this.now(),
      targetId: resolvedTargetId,
      replacement: replacement === null
        ? null
        : {
            content: typeof replacement.content === 'string'
              ? replacement.content
              : replacement.content.map((block) => ({ ...block })),
          },
      source,
    }
    this.appendEntry(entry)
    return entry
  }

  appendBranchCheckpoint(
    targetEntryId: string,
    label?: string,
  ): SessionBranchCheckpointEntry {
    if (!this.entryMap.has(targetEntryId)) {
      throw new Error(`branch_checkpoint.targetEntryId 不存在：${targetEntryId}`)
    }
    const entry: SessionBranchCheckpointEntry = {
      type: 'branch_checkpoint',
      id: this.nextEntryId(),
      parentId: this.leafId,
      timestamp: this.now(),
      targetEntryId,
      ...(label !== undefined ? { label } : {}),
    }
    this.appendEntry(entry)
    return entry
  }

  appendSystemEvent(
    subtype: string,
    payload: KernelJsonValue = {},
  ): SessionSystemEventEntry {
    if (typeof subtype !== 'string' || subtype.length === 0) {
      throw new Error('system_event.subtype 必须是非空字符串')
    }
    const entry: SessionSystemEventEntry = {
      type: 'system_event',
      id: this.nextEntryId(),
      parentId: this.leafId,
      timestamp: this.now(),
      subtype,
      payload,
    }
    this.appendEntry(entry)
    return entry
  }

  /** 返回从根到指定 leaf（默认当前 leaf）的条目路径。 */
  getBranch(leafId?: string | null): SessionTreeEntry[] {
    if (leafId === null) {
      return []
    }
    let leafEntryId: string | null
    if (leafId !== undefined) {
      if (!this.entryMap.has(leafId)) {
        throw new Error(`找不到叶子条目：${leafId}`)
      }
      leafEntryId = leafId
    } else {
      leafEntryId = this.leafId
    }
    if (!leafEntryId) {
      return []
    }
    const path: SessionTreeEntry[] = []
    const seen = new Set<string>()
    let current: string | null = leafEntryId
    while (current) {
      if (seen.has(current)) {
        throw new Error(`会话树存在环：${current}`)
      }
      seen.add(current)
      const entry = this.entryMap.get(current)
      if (!entry) {
        throw new Error(`会话树缺少条目：${current}`)
      }
      path.push(entry)
      current = entry.parentId
    }
    return path.reverse()
  }

  /**
   * 构建模型可见投影：
   * - 沿 leaf 回溯到根；
   * - 若有最近一次 compaction，则以摘要作为边界前文，仅保留 firstKeptEntryId 及之后条目；
   * - 依次叠加 context_edit 对目标条目的投影内容替换（原始 JSONL 不变）。
   */
  buildProjection(leafId?: string | null): SessionProjection {
    const path = this.getBranch(leafId)
    let compactionIndex = -1
    for (let index = 0; index < path.length; index++) {
      if (path[index]?.type === 'compaction') {
        compactionIndex = index
      }
    }
    let contextEntries: SessionTreeEntry[]
    if (compactionIndex < 0) {
      contextEntries = path
    } else {
      const compaction = path[compactionIndex] as SessionCompactionEntry
      const collected: SessionTreeEntry[] = [compaction]
      let foundFirstKept = false
      for (let index = 0; index < compactionIndex; index++) {
        const entry = path[index]
        if (!entry) {
          continue
        }
        if (entry.id === compaction.firstKeptEntryId) {
          foundFirstKept = true
        }
        if (foundFirstKept) {
          collected.push(entry)
        }
      }
      for (let index = compactionIndex + 1; index < path.length; index++) {
        const entry = path[index]
        if (entry) {
          collected.push(entry)
        }
      }
      contextEntries = collected
    }

    const edits = new Map<string, SessionContextEditEntry>()
    for (const entry of contextEntries) {
      if (entry.type !== 'context_edit') {
        continue
      }
      // 兼容 targetId 传 entry.id 或消息 uuid 两种寻址
      let targetEntryId = entry.targetId
      if (!this.entryMap.has(targetEntryId)) {
        const byUuid = this.findEntryByMessageUuid(targetEntryId)
        if (byUuid) {
          targetEntryId = byUuid.id
        }
      }
      edits.set(targetEntryId, entry)
    }

    const projected: ProjectedSessionEntry[] = contextEntries.map((sourceEntry, index) => {
      let messages: KernelMessage[]
      if (sourceEntry.type === 'compaction') {
        // 仅最新 compaction（落在投影首位）贡献摘要；保留区间内更早的 compaction 不再贡献
        messages = index === 0 ? [compactionSummaryMessage(sourceEntry)] : []
      } else if (sourceEntry.type === 'message') {
        const edit = edits.get(sourceEntry.id)
        if (!edit) {
          messages = [sourceEntry.message]
        } else {
          const edited = applyEditToMessage(sourceEntry.message, edit)
          messages = edited ? [edited] : []
        }
      } else {
        messages = []
      }
      return { sourceEntry, messages }
    })

    return {
      entries: projected,
      messages: projected.flatMap((entry) => entry.messages),
    }
  }

  /** 切换当前 leaf 指针（纯树操作，不删除任何条目）。 */
  rewindTo(entryOrMessageUuid: string): SessionTreeEntry {
    const target = this.resolveEntryRef(entryOrMessageUuid)
    this.leafId = target.id
    return target
  }

  /** 把根→目标条目的路径导出为新分支文件（原子写），返回新会话存储。 */
  forkBranch(
    entryOrMessageUuid: string,
    destFilePath: string,
    options: SessionForkOptions = {},
  ): SessionTreeStore {
    if (this.filePath && destFilePath === this.filePath) {
      throw new Error('分叉目标不能覆盖当前会话文件')
    }
    const target = this.resolveEntryRef(entryOrMessageUuid)
    const branchEntries = this.getBranch(target.id)
    const idFactory = options.idFactory ?? this.idFactory
    const uuidFactory = options.uuidFactory ?? this.uuidFactory
    const now = options.now ?? this.now
    const header: SessionTreeHeader = {
      type: 'header',
      version: 2,
      sessionId: options.sessionId ?? uuidFactory(),
      cwd: options.cwd ?? this.header.cwd,
      createdAt: options.createdAt ?? now(),
      forkedFrom: {
        sessionId: this.header.sessionId,
        entryId: target.id,
      },
    }
    writeSessionTreeFileAtomic(destFilePath, header, branchEntries)
    const forked = SessionTreeStore.open(destFilePath)
    return new SessionTreeStore({
      header,
      entries: forked.getEntries(),
      filePath: destFilePath,
      leafId: forked.getLeafId(),
      idFactory,
      uuidFactory,
      now,
    })
  }
}

/** 独立辅助：校验投影消息中的 toolCall / toolResult 配对不变量。 */
export function validateToolCallPairing(messages: readonly KernelMessage[]): {
  ok: boolean
  orphanToolResultIds: string[]
  danglingToolCallIds: string[]
} {
  const openCalls = new Set<string>()
  const orphanToolResultIds: string[] = []
  for (const message of messages) {
    if (message.role === 'assistant') {
      for (const block of message.content) {
        if (block.type === 'toolCall') {
          openCalls.add(block.id)
        }
      }
    } else if (message.role === 'toolResult') {
      if (openCalls.has(message.toolCallId)) {
        openCalls.delete(message.toolCallId)
      } else {
        orphanToolResultIds.push(message.toolCallId)
      }
    }
  }
  const danglingToolCallIds = [...openCalls]
  return {
    ok: orphanToolResultIds.length === 0 && danglingToolCallIds.length === 0,
    orphanToolResultIds,
    danglingToolCallIds,
  }
}

// 模块级便捷函数别名（便于只 import 函数式入口的调用方）
export function createSessionTree(options: SessionTreeCreateOptions = {}): SessionTreeStore {
  return SessionTreeStore.create(options)
}

export function openSessionTree(filePath: string): SessionTreeStore {
  return SessionTreeStore.open(filePath)
}

export function createInMemorySessionTree(options: SessionTreeInMemoryOptions = {}): SessionTreeStore {
  return SessionTreeStore.inMemory(options)
}

/** 异常路径诊断辅助（供 legacy reader 复用）。 */
export function formatSessionError(error: unknown): string {
  return errorMessage(error)
}
