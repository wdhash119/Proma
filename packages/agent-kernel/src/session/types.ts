/**
 * 单源树状会话（v2 JSONL）的类型定义。
 */
import type { KernelContentBlock } from '../types/content.ts'
import type { KernelCompactionReason } from '../types/events.ts'
import type { KernelJsonValue } from '../types/json.ts'
import type { KernelMessage } from '../types/message.ts'

export const SESSION_TREE_VERSION = 2 as const

/** 分叉来源记录。 */
export interface SessionForkOrigin {
  sessionId: string
  entryId: string
}

/** v2 JSONL 第一行 header。 */
export interface SessionTreeHeader {
  type: 'header'
  version: 2
  sessionId: string
  cwd: string
  createdAt: number
  forkedFrom?: SessionForkOrigin
}

/** 所有树条目的公共字段。 */
export interface SessionTreeEntryBase {
  id: string
  parentId: string | null
  timestamp: number
}

/** 对话消息条目：直接携带 UI uuid，无需额外映射表。 */
export interface SessionMessageEntry extends SessionTreeEntryBase {
  type: 'message'
  uuid: string
  message: KernelMessage
}

/** 压缩边界条目。 */
export interface SessionCompactionEntry extends SessionTreeEntryBase {
  type: 'compaction'
  summary: string
  firstKeptEntryId: string
  tokensBefore: number
  estimatedTokensAfter?: number
  reason: KernelCompactionReason
}

export type SessionCompactionInput = Omit<
  SessionCompactionEntry,
  'type' | 'id' | 'parentId' | 'timestamp'
>

/** context_edit 可写入的替换内容。 */
export type SessionContextEditableContent = string | KernelContentBlock[]

export interface SessionContextEditReplacement {
  content: SessionContextEditableContent
}

export type SessionContextEditSource = 'live-compact' | 'system'

/** 仅追加的上下文投影编辑：不改写原始消息条目。 */
export interface SessionContextEditEntry extends SessionTreeEntryBase {
  type: 'context_edit'
  targetId: string
  /** null 表示把目标条目从模型上下文中省略。 */
  replacement: SessionContextEditReplacement | null
  source: SessionContextEditSource
}

/** 分支检查点（审计/UI 可跳转）。 */
export interface SessionBranchCheckpointEntry extends SessionTreeEntryBase {
  type: 'branch_checkpoint'
  label?: string
  targetEntryId: string
}

/** 可审计的系统事件（spine_cut / compact_boundary 等）。 */
export interface SessionSystemEventEntry extends SessionTreeEntryBase {
  type: 'system_event'
  subtype: string
  payload: KernelJsonValue
}

export type SessionTreeEntry =
  | SessionMessageEntry
  | SessionCompactionEntry
  | SessionContextEditEntry
  | SessionBranchCheckpointEntry
  | SessionSystemEventEntry

/** 逐条目投影结果：与 @proma/live-compact 需要的视图对齐。 */
export interface ProjectedSessionEntry {
  sourceEntry: SessionTreeEntry
  messages: KernelMessage[]
}

/** 一次投影的完整结果。 */
export interface SessionProjection {
  entries: ProjectedSessionEntry[]
  messages: KernelMessage[]
}

export type SessionEntryType = SessionTreeEntry['type']
