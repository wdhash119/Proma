/**
 * 全局搜索面板纯逻辑（P2）
 *
 * 从 SearchDialog 抽离触发判断、150ms 防抖与多域结果合并，
 * 便于在不依赖 DOM 的测试中直接验证行为契约。
 */

import { isSearchQueryLongEnough } from '@proma/shared'
import type { AgentSessionMeta, MemorySearchResultItem } from '@proma/shared'

export { isSearchQueryLongEnough }

/** 输入后自动搜索的防抖时长（毫秒） */
export const SEARCH_DIALOG_DEBOUNCE_MS = 150

export type SearchDomainTab = 'all' | 'sessions' | 'memory' | 'files'
export type SearchRoleFilter = 'all' | 'user' | 'assistant'
export type SearchTimeRange = '7d' | '30d' | 'all'

const DAY_MS = 24 * 60 * 60 * 1000

/** 将时间范围筛选转换为 since 时间戳（毫秒）；`all` 返回 undefined */
export function resolveSearchSinceMs(range: SearchTimeRange, now = Date.now()): number | undefined {
  if (range === '7d') return now - 7 * DAY_MS
  if (range === '30d') return now - 30 * DAY_MS
  return undefined
}

/** 可手动触发搜索（Enter / 点击按钮）的查询判断 */
export function canTriggerSearch(query: string): boolean {
  return isSearchQueryLongEnough(query)
}

export interface DebouncedSearchTrigger {
  /** 延迟触发；重复调用会重置计时器 */
  schedule(): void
  /** 取消尚未触发的计时器 */
  cancel(): void
  /** 立即触发并清除挂起计时器 */
  triggerNow(): void
}

/**
 * 可注入计时器的防抖触发器，默认 150ms。
 * 计时器实现可替换，便于测试精确验证防抖与取消行为。
 */
export function createDebouncedSearchTrigger(
  onFire: () => void,
  delayMs: number = SEARCH_DIALOG_DEBOUNCE_MS,
  timers: {
    setTimeout: (handler: () => void, timeout: number) => ReturnType<typeof setTimeout>
    clearTimeout: (timer: ReturnType<typeof setTimeout>) => void
  } = { setTimeout, clearTimeout },
): DebouncedSearchTrigger {
  let timer: ReturnType<typeof setTimeout> | null = null

  const cancel = (): void => {
    if (timer !== null) {
      timers.clearTimeout(timer)
      timer = null
    }
  }

  return {
    schedule: () => {
      cancel()
      timer = timers.setTimeout(() => {
        timer = null
        onFire()
      }, delayMs)
    },
    cancel,
    triggerNow: () => {
      cancel()
      onFire()
    },
  }
}

/** 标题候选项（由前端会话列表按标题匹配得到） */
export interface SessionTitleCandidate {
  sessionId: string
  title: string
  archived?: boolean
  workspaceId?: string
  updatedAt: number
}

/** 正文命中项（来自主进程 FTS5 / 降级扫描） */
export interface SessionContentHit {
  sessionId: string
  sessionTitle: string
  messageId: string
  role: string
  snippet: string
  matchStart: number
  matchLength: number
  archived?: boolean
}

/** 合并后的会话搜索行：同一会话的标题命中与正文命中合并展示 */
export interface MergedSessionSearchResult {
  sessionId: string
  title: string
  titleMatched: boolean
  archived?: boolean
  hits: SessionContentHit[]
  /** 命中条数角标 */
  hitCount: number
  updatedAt: number
}

/** 按标题与筛选条过滤会话候选项（纯函数，供面板与测试共用） */
export function buildTitleCandidates(params: {
  sessions: readonly AgentSessionMeta[]
  matchesTitle: (title: string, query: string) => boolean
  query: string
  workspaceId?: string | null
  onlyCurrentWorkspace: boolean
  includeArchived: boolean
  sinceMs?: number
  limit?: number
}): SessionTitleCandidate[] {
  const limit = params.limit ?? 20
  return params.sessions
    .filter((session) => !params.onlyCurrentWorkspace || !params.workspaceId || session.workspaceId === params.workspaceId)
    .filter((session) => params.includeArchived || session.archived !== true)
    .filter((session) => params.sinceMs === undefined || session.updatedAt >= params.sinceMs)
    .filter((session) => params.matchesTitle(session.title, params.query))
    .map((session) => ({
      sessionId: session.id,
      title: session.title,
      archived: session.archived,
      workspaceId: session.workspaceId,
      updatedAt: session.updatedAt,
    }))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, limit)
}

/**
 * 合并标题命中与正文命中：
 * - 同一会话同时命中标题与正文时保留正文摘要，不再丢弃；
 * - 标题命中项排在前面（保持传入顺序），仅正文命中的会话按正文结果顺序追加；
 * - 同一会话的相同 messageId 只保留一条摘要，命中条数用于角标。
 */
export function mergeSessionSearchResults(
  titleMatches: readonly SessionTitleCandidate[],
  contentHits: readonly SessionContentHit[],
): MergedSessionSearchResult[] {
  const merged = new Map<string, MergedSessionSearchResult>()

  for (const candidate of titleMatches) {
    merged.set(candidate.sessionId, {
      sessionId: candidate.sessionId,
      title: candidate.title,
      titleMatched: true,
      archived: candidate.archived,
      hits: [],
      hitCount: 0,
      updatedAt: candidate.updatedAt,
    })
  }

  for (const hit of contentHits) {
    const existing = merged.get(hit.sessionId)
    if (!existing) {
      merged.set(hit.sessionId, {
        sessionId: hit.sessionId,
        title: hit.sessionTitle,
        titleMatched: false,
        archived: hit.archived,
        hits: [hit],
        hitCount: 1,
        updatedAt: 0,
      })
      continue
    }
    if (existing.hits.some((item) => item.messageId === hit.messageId)) continue
    existing.hits.push(hit)
    existing.hitCount = existing.hits.length
  }

  return [...merged.values()].map((item) => ({
    ...item,
    hitCount: item.hits.length,
  }))
}

/** 按当前工作区过滤记忆命中：保留全局画像与当前项目命中 */
export function filterMemoryHitsForWorkspace(
  items: readonly MemorySearchResultItem[],
  workspaceSlug: string | null,
  onlyCurrentWorkspace: boolean,
): MemorySearchResultItem[] {
  if (!onlyCurrentWorkspace || !workspaceSlug) return [...items]
  return items.filter((item) => !item.workspaceSlug || item.workspaceSlug === workspaceSlug)
}
