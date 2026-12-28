/**
 * 会话消息搜索（迷你地图定位）相关类型
 *
 * 与具体会话实现解耦：数据源只返回命中元数据，
 * 不向 UI 泄露完整历史正文。
 */

/** 搜索结果里的消息角色 */
type SessionMessageSearchRole = 'user' | 'assistant' | 'system'

/**
 * 消息搜索结果
 */
export interface SessionMessageSearchResult {
  /** 消息 ID */
  messageId: string
  /** 消息角色 */
  role: SessionMessageSearchRole
  /** 匹配上下文片段，完整保留命中的查询文本 */
  snippet: string
  /** snippet 内匹配起始位置 */
  matchStart: number
  /** 匹配长度 */
  matchLength: number
}

export interface SessionMessageSearchResponse {
  /** 当前查询返回的最佳命中 */
  results: SessionMessageSearchResult[]
  /** 为防止主进程资源耗尽，是否只检索了当前会话的可索引前缀 */
  truncated: boolean
  /** 查询文本过长，已拒绝模糊匹配以保护事件循环 */
  queryTooLong: boolean
}

/** 跨工作区会话全文检索命中的消息角色 */
export type TranscriptSearchHitRole = 'user' | 'assistant'

/**
 * 跨工作区会话全文检索命中（派生 FTS5 索引）。
 * 同一 messageId 多个分块命中时只返回得分最高的分块。
 */
export interface TranscriptGlobalSearchHit {
  sessionId: string
  sessionTitle: string
  /** 命中会话归属的工作区 ID（无法解析时回退为工作区 slug） */
  workspaceId: string
  /** 命中会话归属的工作区 slug */
  workspaceSlug: string
  messageId: string
  role: TranscriptSearchHitRole
  /** 匹配上下文片段，完整保留命中的查询文本 */
  snippet: string
  /** snippet 内匹配起始位置 */
  matchStart: number
  /** 匹配长度 */
  matchLength: number
  score: number
  archived: boolean
  createdAt: number
  /** 命中分块序号（schema_version=2 起提供） */
  chunkIndex?: number
  /** 命中分块相对消息起始的字符偏移 */
  charOffset?: number
}

/** 跨工作区会话全文检索入参 */
export interface TranscriptGlobalSearchInput {
  query: string
  /** 限定工作区（slug 或 id） */
  workspaceSlug?: string
  /** 限定消息角色 */
  role?: TranscriptSearchHitRole
  /** 是否包含已归档会话，默认 false */
  includeArchived?: boolean
  since?: string | number
  until?: string | number
  limit?: number
}
