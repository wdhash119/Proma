/**
 * 工作区受控 Transcript 检索与上下文窗口读取服务（Memory v2 P1-a）。
 *
 * 复用现有会话 JSONL 持久化文件：
 * - 通过 getAgentWorkspaceBySlug 同时归一化匹配 workspace.id 与 workspace.slug；
 * - 默认排除 memoryDreamMode 会话与委派子会话（parentSessionId），避免自我污染；
 * - 全部使用会话内稳定 messageId（uuid / id / message.id），不使用易漂移的数组下标；
 * - 剥离 base64 图片数据并裁剪超长文本片段（<= 1000 字符）。
 */

import { createReadStream, existsSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import type { AgentSessionMeta, AgentWorkspace } from '@proma/shared'
import { getAgentSessionMeta, listAgentSessions } from './agent-session-manager'
import { getAgentWorkspaceBySlug } from './agent-workspace-manager'
import { getAgentSessionMessagesPath } from './config-paths'
import { searchWorkspaceTranscriptIndex } from './transcript-index-service'

/** 当工作区符合条件的历史会话数达到该阈值时，优先使用派生 FTS5 索引（不可用时自动降级为流式扫描）。 */
const TRANSCRIPT_INDEX_AUTO_SESSION_THRESHOLD = 50

const DEFAULT_SEARCH_LIMIT = 10
const MAX_SEARCH_LIMIT = 30
const MAX_HITS_PER_SESSION = 3
const MAX_SCANNED_SESSIONS = 120
const DEFAULT_READ_RADIUS = 3
const MAX_READ_RADIUS = 8
const MAX_SNIPPET_CHARS = 1000
const MAX_MESSAGE_TEXT_CHARS = 1000

const BASE64_DATA_URI_RE = /data:[a-zA-Z0-9.+/-]+;base64,[A-Za-z0-9+/=\s]+/g

export interface WorkspaceTranscriptSearchInput {
  workspaceSlug: string
  query: string
  limit?: number
  since?: string | number
  until?: string | number
  excludeSessionId?: string
  /** 显式要求优先走派生 FTS5 索引（默认在会话数 >= 50 时自动启用）。 */
  preferIndex?: boolean
  /** 覆盖自动启用 FTS5 索引的会话数量阈值（主要用于测试）。 */
  indexSessionThreshold?: number
}

export interface WorkspaceTranscriptSearchHit {
  sessionId: string
  title: string
  messageId: string
  role: 'user' | 'assistant'
  createdAt: number
  snippet: string
  score: number
}

interface WorkspaceTranscriptReadInput {
  workspaceSlug: string
  sessionId: string
  aroundMessageId: string
  radius?: number
}

interface WorkspaceTranscriptMessage {
  messageId: string
  role: 'user' | 'assistant'
  createdAt: number
  text: string
}

interface WorkspaceTranscriptReadResult {
  sessionId: string
  title: string
  totalMessages: number
  startIndex: number
  endIndex: number
  messages: WorkspaceTranscriptMessage[]
}

export interface TranscriptSearchDeps {
  listSessions?: () => AgentSessionMeta[]
  getSessionMeta?: (sessionId: string) => AgentSessionMeta | undefined
  getWorkspaceBySlug?: (slug: string) => AgentWorkspace | undefined
  getMessagesPath?: (sessionId: string) => string
  searchIndex?: (input: WorkspaceTranscriptSearchInput) => WorkspaceTranscriptSearchHit[] | null
}

function getDeps(overrides?: TranscriptSearchDeps): Required<Omit<TranscriptSearchDeps, 'searchIndex'>> & Pick<TranscriptSearchDeps, 'searchIndex'> {
  return {
    listSessions: overrides?.listSessions ?? listAgentSessions,
    getSessionMeta: overrides?.getSessionMeta ?? getAgentSessionMeta,
    getWorkspaceBySlug: overrides?.getWorkspaceBySlug ?? getAgentWorkspaceBySlug,
    getMessagesPath: overrides?.getMessagesPath ?? getAgentSessionMessagesPath,
    ...(overrides?.searchIndex ? { searchIndex: overrides.searchIndex } : {}),
  }
}

/**
 * 归一化工作区匹配集合：历史 AgentSessionMeta.workspaceId 可能是工作区 ID 或 slug。
 */
export function resolveWorkspaceSessionMatchIds(
  workspaceSlug: string,
  getWorkspaceBySlugFn: (slug: string) => AgentWorkspace | undefined = getAgentWorkspaceBySlug,
): Set<string> {
  const normalizedSlug = workspaceSlug.trim()
  const ids = new Set<string>()
  if (!normalizedSlug) return ids
  ids.add(normalizedSlug)
  const workspace = getWorkspaceBySlugFn(normalizedSlug)
  if (workspace?.id) ids.add(workspace.id)
  if (workspace?.slug) ids.add(workspace.slug)
  return ids
}

export function isEligibleTranscriptSession(
  session: AgentSessionMeta,
  matchIds: Set<string>,
  options?: {
    excludeSessionId?: string
    includeDelegation?: boolean
    includeDream?: boolean
  },
): boolean {
  if (!session.workspaceId || !matchIds.has(session.workspaceId)) return false
  if (session.isDraft) return false
  if (options?.excludeSessionId && session.id === options.excludeSessionId) return false
  if (!options?.includeDream && session.memoryDreamMode === true) return false
  if (!options?.includeDelegation && (session.parentSessionId || session.sourceDelegationId)) return false
  return true
}

export function parseTranscriptBoundaryMs(value?: string | number): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  const asNum = Number(trimmed)
  if (Number.isFinite(asNum) && /^\d+$/.test(trimmed)) return asNum
  const parsed = Date.parse(trimmed)
  return Number.isFinite(parsed) ? parsed : undefined
}

/** 剥离内嵌 base64 数据并修剪首尾空白，不做长度截断。 */
export function stripTranscriptBase64(raw: string): string {
  return raw.replace(BASE64_DATA_URI_RE, '[base64-omitted]').trim()
}

/**
 * 清理文本中的 base64 内嵌数据并按上限截断。
 */
export function sanitizeTranscriptText(raw: string, maxChars = MAX_MESSAGE_TEXT_CHARS): string {
  const stripped = stripTranscriptBase64(raw)
  if (stripped.length <= maxChars) return stripped
  return `${stripped.slice(0, Math.max(0, maxChars - 1))}…`
}

interface RawJsonlRecord {
  id?: string
  uuid?: string
  role?: string
  type?: string
  content?: unknown
  createdAt?: number
  _createdAt?: number
  timestamp?: number
  message?: {
    id?: string
    role?: string
    content?: unknown
  }
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const b = block as { type?: string; text?: string }
    if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
      parts.push(b.text)
    }
  }
  return parts.join('\n')
}

function extractTranscriptMessage(
  parsed: RawJsonlRecord,
  fallbackCreatedAt: number,
  maxChars?: number,
): WorkspaceTranscriptMessage | null {
  let role: 'user' | 'assistant' | null = null
  let rawText = ''

  if (parsed.type === 'user' || parsed.role === 'user') {
    // 跳过仅包含 tool_result 的 SDK 内部回传消息，只保留真实用户文本
    const blocks = parsed.message?.content ?? parsed.content
    if (Array.isArray(blocks) && blocks.some((b) => b && typeof b === 'object' && (b as { type?: string }).type === 'tool_result')) {
      return null
    }
    role = 'user'
    rawText = extractTextFromContent(blocks)
  } else if (parsed.type === 'assistant' || parsed.role === 'assistant') {
    role = 'assistant'
    rawText = extractTextFromContent(parsed.message?.content ?? parsed.content)
  } else {
    return null
  }

  // 未传 maxChars 时保留完整文本（供派生 FTS5 索引做滑窗分块），传值时保持截断语义
  const text = maxChars === undefined ? stripTranscriptBase64(rawText) : sanitizeTranscriptText(rawText, maxChars)
  if (!text) return null

  const messageId = (typeof parsed.uuid === 'string' && parsed.uuid.trim())
    || (typeof parsed.id === 'string' && parsed.id.trim())
    || (typeof parsed.message?.id === 'string' && parsed.message.id.trim())
    || ''
  if (!messageId) return null

  const createdAt = typeof parsed._createdAt === 'number'
    ? parsed._createdAt
    : typeof parsed.createdAt === 'number'
      ? parsed.createdAt
      : typeof parsed.timestamp === 'number'
        ? parsed.timestamp
        : fallbackCreatedAt

  return { messageId, role, createdAt, text }
}

export function tokenizeTranscriptQuery(query: string): string[] {
  const normalized = query.trim().toLowerCase()
  if (!normalized) return []
  const parts = normalized.split(/[\s,，。；;、]+/).filter((part) => part.length > 0)
  return [...new Set(parts.length > 0 ? parts : [normalized])]
}

export function scoreTranscriptSnippet(text: string, queryLower: string, tokens: string[]): { score: number; snippet: string } | null {
  const lower = text.toLowerCase()
  let matchIndex = lower.indexOf(queryLower)
  let score = 0

  if (matchIndex !== -1) {
    score += 10
  }

  let matchedTokens = 0
  for (const token of tokens) {
    const idx = lower.indexOf(token)
    if (idx !== -1) {
      matchedTokens += 1
      if (matchIndex === -1) matchIndex = idx
    }
  }

  if (matchedTokens === 0 && matchIndex === -1) return null
  score += (matchedTokens / Math.max(1, tokens.length)) * 5

  const contextBefore = 120
  const contextAfter = Math.min(MAX_SNIPPET_CHARS - contextBefore - 20, 480)
  const start = Math.max(0, matchIndex - contextBefore)
  const end = Math.min(text.length, matchIndex + queryLower.length + contextAfter)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < text.length ? '…' : ''
  const snippet = sanitizeTranscriptText(`${prefix}${text.slice(start, end)}${suffix}`, MAX_SNIPPET_CHARS)

  return { score: Number(score.toFixed(2)), snippet }
}

/**
 * 解析单个 JSONL 会话文件并按 messageId 去重（保留最新一条），供 P1-a 上下文读取与 P1-b FTS5 索引共用。
 * 默认不做长度截断，索引侧通过滑窗分块处理长消息；需要限制上下文时通过 maxMessageChars 指定。
 */
export function parseTranscriptMessagesFromFile(
  filePath: string,
  fallbackCreatedAt: number,
  options?: { maxMessageChars?: number },
): WorkspaceTranscriptMessage[] {
  if (!existsSync(filePath)) return []
  const raw = readFileSync(filePath, 'utf-8')
  const messages: WorkspaceTranscriptMessage[] = []
  const seenIds = new Map<string, number>()

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    let parsed: RawJsonlRecord
    try {
      parsed = JSON.parse(line) as RawJsonlRecord
    } catch {
      continue
    }
    const msg = extractTranscriptMessage(parsed, fallbackCreatedAt, options?.maxMessageChars)
    if (!msg) continue
    const existingIndex = seenIds.get(msg.messageId)
    if (existingIndex !== undefined) {
      messages[existingIndex] = msg
    } else {
      seenIds.set(msg.messageId, messages.length)
      messages.push(msg)
    }
  }

  return messages
}

/**
 * 列出工作区内可用于 Dreaming 或 Transcript 检索的近期主会话（按 updatedAt 降序）。
 */
export function listRecentWorkspaceTranscriptSessions(
  workspaceSlug: string,
  options?: { sinceMs?: number; limit?: number; excludeSessionId?: string },
  overrides?: TranscriptSearchDeps,
): AgentSessionMeta[] {
  const deps = getDeps(overrides)
  const matchIds = resolveWorkspaceSessionMatchIds(workspaceSlug, deps.getWorkspaceBySlug)
  if (matchIds.size === 0) return []
  const limit = Math.max(1, Math.min(options?.limit ?? 50, 200))
  const sinceMs = options?.sinceMs

  return deps.listSessions()
    .filter((session) => isEligibleTranscriptSession(session, matchIds, { excludeSessionId: options?.excludeSessionId }))
    .filter((session) => sinceMs === undefined || session.updatedAt >= sinceMs)
    .slice(0, limit)
}

/**
 * 在当前工作区范围内流式检索历史会话正文，返回带稳定 messageId 的命中片段。
 */
export async function searchWorkspaceTranscripts(
  input: WorkspaceTranscriptSearchInput,
  overrides?: TranscriptSearchDeps,
): Promise<WorkspaceTranscriptSearchHit[]> {
  const query = input.query.trim()
  if (!query) return []

  const deps = getDeps(overrides)
  const matchIds = resolveWorkspaceSessionMatchIds(input.workspaceSlug, deps.getWorkspaceBySlug)
  if (matchIds.size === 0) return []

  const limit = Math.max(1, Math.min(Math.floor(input.limit ?? DEFAULT_SEARCH_LIMIT), MAX_SEARCH_LIMIT))
  const sinceMs = parseTranscriptBoundaryMs(input.since)
  const untilMs = parseTranscriptBoundaryMs(input.until)
  const queryLower = query.toLowerCase()
  const tokens = tokenizeTranscriptQuery(query)

  const eligibleCandidates = deps.listSessions()
    .filter((session) => isEligibleTranscriptSession(session, matchIds, { excludeSessionId: input.excludeSessionId }))
    .filter((session) => (sinceMs === undefined || session.updatedAt >= sinceMs))
    .filter((session) => (untilMs === undefined || session.createdAt <= untilMs))

  // P1-b：当会话数达到阈值或显式开启时优先走派生 FTS5 索引；不可用或异常时自动降级回流式扫描
  const indexThreshold = input.indexSessionThreshold ?? TRANSCRIPT_INDEX_AUTO_SESSION_THRESHOLD
  if (input.preferIndex === true || eligibleCandidates.length >= indexThreshold) {
    try {
      const indexHits = deps.searchIndex
        ? deps.searchIndex(input)
        : searchWorkspaceTranscriptIndex(input, {
            listSessions: deps.listSessions,
            getSessionMeta: deps.getSessionMeta,
            getWorkspaceBySlug: deps.getWorkspaceBySlug,
            getMessagesPath: deps.getMessagesPath,
          })
      if (indexHits !== null) {
        return indexHits
      }
    } catch {
      // 自动降级回流式扫描
    }
  }

  const candidates = eligibleCandidates.slice(0, MAX_SCANNED_SESSIONS)

  const hits: WorkspaceTranscriptSearchHit[] = []

  for (const session of candidates) {
    const filePath = deps.getMessagesPath(session.id)
    if (!existsSync(filePath)) continue

    const sessionHits = new Map<string, WorkspaceTranscriptSearchHit>()
    const stream = createReadStream(filePath, { encoding: 'utf-8' })
    const rl = createInterface({ input: stream, crlfDelay: Infinity })

    try {
      for await (const line of rl) {
        if (!line.trim()) continue
        let parsed: RawJsonlRecord
        try {
          parsed = JSON.parse(line) as RawJsonlRecord
        } catch {
          continue
        }
        const msg = extractTranscriptMessage(parsed, session.updatedAt)
        if (!msg) continue
        if (sinceMs !== undefined && msg.createdAt < sinceMs) continue
        if (untilMs !== undefined && msg.createdAt > untilMs) continue

        const scored = scoreTranscriptSnippet(msg.text, queryLower, tokens)
        if (!scored) continue

        const prev = sessionHits.get(msg.messageId)
        if (!prev || scored.score > prev.score) {
          sessionHits.set(msg.messageId, {
            sessionId: session.id,
            title: session.title,
            messageId: msg.messageId,
            role: msg.role,
            createdAt: msg.createdAt,
            snippet: scored.snippet,
            score: scored.score,
          })
        }
      }
    } finally {
      rl.close()
      stream.destroy()
    }

    const topSessionHits = [...sessionHits.values()]
      .sort((a, b) => b.score - a.score || b.createdAt - a.createdAt)
      .slice(0, MAX_HITS_PER_SESSION)
    hits.push(...topSessionHits)
  }

  return hits
    .sort((a, b) => b.score - a.score || b.createdAt - a.createdAt)
    .slice(0, limit)
}

/**
 * 按稳定 messageId 读取当前工作区指定会话的局部上下文窗口。
 */
export function readWorkspaceTranscriptWindow(
  input: WorkspaceTranscriptReadInput,
  overrides?: TranscriptSearchDeps,
): WorkspaceTranscriptReadResult {
  const deps = getDeps(overrides)
  const sessionId = input.sessionId.trim()
  const aroundMessageId = input.aroundMessageId.trim()
  if (!sessionId) throw new Error('sessionId 必填')
  if (!aroundMessageId) throw new Error('aroundMessageId 必填')

  const matchIds = resolveWorkspaceSessionMatchIds(input.workspaceSlug, deps.getWorkspaceBySlug)
  const session = deps.getSessionMeta(sessionId)
  if (!session || !isEligibleTranscriptSession(session, matchIds)) {
    throw new Error('目标会话不存在或不属于当前工作区，无法读取')
  }

  const filePath = deps.getMessagesPath(sessionId)
  if (!existsSync(filePath)) {
    return {
      sessionId,
      title: session.title,
      totalMessages: 0,
      startIndex: 0,
      endIndex: 0,
      messages: [],
    }
  }

  const raw = readFileSync(filePath, 'utf-8')
  const messages: WorkspaceTranscriptMessage[] = []
  const seenIds = new Map<string, number>()

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    let parsed: RawJsonlRecord
    try {
      parsed = JSON.parse(line) as RawJsonlRecord
    } catch {
      continue
    }
    const msg = extractTranscriptMessage(parsed, session.updatedAt, MAX_MESSAGE_TEXT_CHARS)
    if (!msg) continue
    const existingIndex = seenIds.get(msg.messageId)
    if (existingIndex !== undefined) {
      messages[existingIndex] = msg
    } else {
      seenIds.set(msg.messageId, messages.length)
      messages.push(msg)
    }
  }

  const anchorIndex = seenIds.get(aroundMessageId)
  if (anchorIndex === undefined) {
    throw new Error(`未在会话 ${sessionId} 中找到消息 ${aroundMessageId}`)
  }

  const radius = Math.max(0, Math.min(Math.floor(input.radius ?? DEFAULT_READ_RADIUS), MAX_READ_RADIUS))
  const startIndex = Math.max(0, anchorIndex - radius)
  const endIndex = Math.min(messages.length - 1, anchorIndex + radius)

  return {
    sessionId,
    title: session.title,
    totalMessages: messages.length,
    startIndex,
    endIndex,
    messages: messages.slice(startIndex, endIndex + 1),
  }
}
