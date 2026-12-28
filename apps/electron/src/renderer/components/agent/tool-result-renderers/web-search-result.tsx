/**
 * WebSearch 工具结果渲染器 — 搜索结果卡片
 *
 * 优先消费结构化 details（WebSearch outcome）：移除「blocks.length < 2」的误杀，
 * 1 条结果也能正常渲染；结果标题与 URL 可点击并在外部浏览器打开；
 * 展示来源域名 / 发布日期 / 来源引擎标签以及降级或限流提示条。
 * details 缺失时回退解析模型可见文本（保留对 JSON 数组与 { results: [...] } 的兼容）。
 */

import * as React from 'react'
import { AlertTriangle, ExternalLink, Globe, Info } from 'lucide-react'
import {
  WEB_SEARCH_ERROR_CODE_LABELS,
  WEB_SEARCH_PROVIDER_LABELS,
} from '@proma/shared'
import { CollapsibleResult } from './collapsible-result'

interface WebSearchResultRendererProps {
  result: string
  isError: boolean
  /** 工具结果结构化 details（WebSearch outcome）；缺失时回退文本解析 */
  details?: unknown
}

export interface SearchResultView {
  title: string
  url: string
  snippet: string
  source?: string
  publishedAt?: string
}

export interface TriedProviderView {
  provider: string
  label: string
  status: string
  statusLabel: string
  detail?: string
  durationMs: number
}

export interface WebSearchView {
  ok: boolean
  engineLabel?: string
  durationMs?: number
  cached?: boolean
  fallbackUsed?: boolean
  /** 文本回退时解析到的降级/失败补充说明 */
  fallbackNotice?: string
  resultCount: number
  results: SearchResultView[]
  triedProviders: TriedProviderView[]
  note?: string
  error?: string
  hint?: string
  /** 失败文本中除首行外的补充说明 */
  errorDetail?: string
}

const ENGINE_LABELS = WEB_SEARCH_PROVIDER_LABELS as Record<string, string>
const ERROR_LABELS = WEB_SEARCH_ERROR_CODE_LABELS as Record<string, string>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function hostnameOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.replace(/^www\./i, '') || undefined
  } catch {
    return undefined
  }
}

function toSearchResult(raw: unknown): SearchResultView | null {
  if (!isRecord(raw)) return null
  const title = asString(raw.title) ?? asString(raw.name)
  const url = asString(raw.url) ?? asString(raw.link)
  if (!title && !url) return null
  const snippet = asString(raw.snippet) ?? asString(raw.description) ?? asString(raw.content) ?? ''
  const source = asString(raw.source)
  const publishedAt = asString(raw.publishedAt) ?? asString(raw.published_date) ?? asString(raw.date)
  return {
    title: title ?? url ?? '',
    url: url ?? '',
    snippet,
    ...(source ? { source } : {}),
    ...(publishedAt ? { publishedAt } : {}),
  }
}

function normalizeTriedProvider(raw: unknown): TriedProviderView | null {
  if (!isRecord(raw)) return null
  const provider = asString(raw.provider)
  const status = asString(raw.status)
  if (!provider || !status) return null
  const durationMs = typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) ? raw.durationMs : 0
  const detail = asString(raw.detail)
  const statusLabel = status === 'ok' ? '成功' : (ERROR_LABELS[status] ?? status)
  return {
    provider,
    label: ENGINE_LABELS[provider] ?? provider,
    status,
    statusLabel,
    ...(detail ? { detail } : {}),
    durationMs,
  }
}

function parseDetailsView(details: unknown): WebSearchView | null {
  if (!isRecord(details) || typeof details.ok !== 'boolean') return null
  const triedProviders = Array.isArray(details.triedProviders)
    ? details.triedProviders.map(normalizeTriedProvider).filter((entry): entry is TriedProviderView => entry !== null)
    : []

  if (details.ok) {
    if (!Array.isArray(details.results)) return null
    const results = details.results
      .map(toSearchResult)
      .filter((entry): entry is SearchResultView => entry !== null)
      .map((entry) => (entry.source ? entry : { ...entry, ...(hostnameOf(entry.url) ? { source: hostnameOf(entry.url) } : {}) }))
    const providerId = asString(details.provider)
    const okEntry = [...triedProviders].reverse().find((entry) => entry.status === 'ok')
    return {
      ok: true,
      ...(providerId ? { engineLabel: ENGINE_LABELS[providerId] ?? providerId } : {}),
      ...(okEntry ? { durationMs: okEntry.durationMs } : {}),
      ...(details.cached === true ? { cached: true } : {}),
      ...(details.fallbackUsed === true ? { fallbackUsed: true } : {}),
      resultCount: results.length,
      results,
      triedProviders,
      ...(asString(details.note) ? { note: asString(details.note) } : {}),
    }
  }

  return {
    ok: false,
    resultCount: 0,
    results: [],
    triedProviders,
    error: asString(details.error) ?? '检索失败',
    ...(asString(details.hint) ? { hint: asString(details.hint) } : {}),
  }
}

/** 尝试解析搜索结果（支持 JSON 数组、{ results: [...] } 包装与逐条文本格式）。 */
function parseSearchResults(text: string): SearchResultView[] | null {
  // 尝试 JSON 解析：既接受纯数组，也接受 { results: [...] } 包装。
  try {
    const parsed: unknown = JSON.parse(text)
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { results?: unknown }).results)
        ? (parsed as { results: unknown[] }).results
        : null
    if (list) {
      return list
        .map(toSearchResult)
        .filter((entry): entry is SearchResultView => entry !== null)
    }
  } catch {
    // 非 JSON，尝试文本解析
  }

  // 尝试解析常见的文本格式（标题 + URL + 摘要，按段落分隔）；1 条结果也必须能渲染。
  const blocks = text.split(/\n{2,}/).filter(Boolean)
  if (blocks.length === 0) return null

  const results: SearchResultView[] = []
  for (const block of blocks) {
    const lines = block.split('\n').filter(Boolean)
    if (lines.length < 2) continue
    const urlLine = lines.find((line) => /https?:\/\//.test(line))
    const titleLine = lines.find((line) => !/https?:\/\//.test(line) && line.length > 0)
    if (!urlLine || !titleLine) continue
    const urlMatch = urlLine.match(/(https?:\/\/\S+)/)
    const url = urlMatch?.[1] ?? urlLine.trim()
    const extraLines = lines.filter((line) => line !== urlLine && line !== titleLine)
    results.push({
      title: titleLine.replace(/^\d+\.\s*/, '').replace(/\*\*/g, ''),
      url,
      snippet: extraLines.join(' ').slice(0, 240),
      ...(hostnameOf(url) ? { source: hostnameOf(url) } : {}),
    })
  }

  return results.length > 0 ? results : null
}

/** 从模型可见文本解析引擎元信息与结果（details 缺失时的回退路径）。 */
function parseTextView(text: string): WebSearchView | null {
  const headerMatch = /\[来源引擎:\s*([^\]\n·]+?)(?:\s*·\s*耗时\s*(\d+)ms)?(?:\s*·\s*缓存命中)?\s*\]/.exec(text)
  const fallbackMatch = /\[降级说明\]\s*([^\n]+)/.exec(text)
  const triedLineMatch = /\[尝试引擎\]\s*([^\n]+)/.exec(text)

  const results = parseSearchResults(text)
  if (results && results.length > 0) {
    const durationMs = headerMatch?.[2] ? Number.parseInt(headerMatch[2], 10) : undefined
    return {
      ok: true,
      ...(headerMatch?.[1]?.trim() ? { engineLabel: headerMatch[1].trim() } : {}),
      ...(durationMs !== undefined && Number.isFinite(durationMs) ? { durationMs } : {}),
      ...(text.includes('缓存命中') ? { cached: true } : {}),
      ...(fallbackMatch ? { fallbackUsed: true, fallbackNotice: fallbackMatch[1]?.trim() } : {}),
      resultCount: results.length,
      results,
      triedProviders: [],
    }
  }

  // 失败文本：「检索失败：...」首行 + [尝试引擎] + 提示
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean)
  const firstLine = lines[0]
  if ((firstLine && firstLine.startsWith('检索失败')) || triedLineMatch) {
    const hintLine = lines.find((line) => line.includes('受管浏览器'))
    const rest = lines.slice(1).filter((line) => line !== hintLine)
    return {
      ok: false,
      resultCount: 0,
      results: [],
      triedProviders: [],
      error: firstLine ?? '检索失败',
      ...(triedLineMatch?.[1] ? { fallbackNotice: triedLineMatch[1].trim() } : {}),
      ...(rest.length > 0 ? { errorDetail: rest.join('\n') } : {}),
      ...(hintLine ? { hint: hintLine } : {}),
    }
  }

  return null
}

/** 统一视图构建：优先结构化 details，再回退文本解析。 */
export function buildWebSearchView(result: string, isError: boolean, details?: unknown): WebSearchView | null {
  if (isError) return null
  const fromDetails = parseDetailsView(details)
  if (fromDetails) return fromDetails

  const text = result.trim()
  if (!text) return null
  return parseTextView(text)
}

function openExternalUrl(url: string): void {
  if (!/^https?:\/\//i.test(url)) return
  void window.electronAPI.openExternal(url).catch(() => undefined)
}

function TriedProviderList({ entries }: { entries: TriedProviderView[] }): React.ReactElement {
  return (
    <ul className="space-y-1 text-[11px] leading-relaxed text-muted-foreground">
      {entries.map((entry, index) => (
        <li key={`${entry.provider}-${index}`} className="break-words">
          <span className="text-foreground/70">{entry.label}</span>
          {' '}
          <span className={entry.status === 'ok' ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-700 dark:text-amber-300'}>
            {entry.statusLabel}
          </span>
          {entry.detail ? `：${entry.detail}` : ''}
          {` · ${entry.durationMs}ms`}
        </li>
      ))}
    </ul>
  )
}

function MetaChip({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <span className="rounded bg-muted/60 px-1.5 py-0.5 text-[10px] leading-none text-muted-foreground">
      {children}
    </span>
  )
}

function FallbackBanner({ view }: { view: WebSearchView }): React.ReactElement | null {
  const failed = view.triedProviders.filter((entry) => entry.status !== 'ok')
  const limited = failed.some((entry) => entry.status === 'rate_limited' || entry.status === 'captcha_challenge')
  if (!view.fallbackUsed && failed.length === 0 && !view.fallbackNotice) return null

  return (
    <div className="space-y-1 rounded-md border border-amber-500/25 bg-amber-500/10 px-2.5 py-2 text-[11px] leading-relaxed text-amber-800 dark:text-amber-200">
      <div className="flex items-center gap-1.5 font-medium">
        <AlertTriangle className="size-3 shrink-0" />
        <span>
          {limited
            ? '部分引擎限流或触发验证码，已自动降级到可用引擎'
            : '已触发降级，切换到下一个可用引擎'}
        </span>
      </div>
      {failed.length > 0 && <TriedProviderList entries={failed} />}
      {view.fallbackNotice && <div className="break-words opacity-80">跳过原因：{view.fallbackNotice}</div>}
    </div>
  )
}

export function WebSearchResultRenderer({ result, isError, details }: WebSearchResultRendererProps): React.ReactElement {
  const view = React.useMemo(() => buildWebSearchView(result, isError, details), [result, isError, details])

  if (isError) {
    return (
      <pre className="rounded-md p-3 text-[12px] font-mono text-destructive/80 bg-destructive/5 whitespace-pre-wrap break-all overflow-x-auto">
        {result}
      </pre>
    )
  }

  // 无法解析为搜索结果时 fallback
  if (!view) {
    return (
      <CollapsibleResult
        content={result}
        renderContent={(text) => (
          <pre className="rounded-md p-3 text-[12px] font-mono text-foreground/60 bg-muted/30 whitespace-pre-wrap break-all overflow-x-auto">
            {text}
          </pre>
        )}
      />
    )
  }

  if (!view.ok) {
    return (
      <div className="space-y-2 rounded-md border border-destructive/20 bg-destructive/5 p-3">
        <div className="flex items-start gap-1.5 text-[12px] text-destructive">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 break-words">{view.error}</span>
        </div>
        {view.triedProviders.length > 0 && (
          <div className="rounded bg-background/40 px-2 py-1.5">
            <TriedProviderList entries={view.triedProviders} />
          </div>
        )}
        {view.fallbackNotice && (
          <div className="text-[11px] break-words text-muted-foreground">{view.fallbackNotice}</div>
        )}
        {view.errorDetail && (
          <div className="whitespace-pre-wrap break-words text-[11px] text-muted-foreground">{view.errorDetail}</div>
        )}
        {view.hint && (
          <div className="flex items-start gap-1.5 text-[11px] leading-relaxed text-muted-foreground">
            <Info className="mt-0.5 size-3 shrink-0" />
            <span>{view.hint}</span>
          </div>
        )}
      </div>
    )
  }

  if (view.results.length === 0) {
    return (
      <div className="flex items-start gap-1.5 rounded-md bg-muted/20 p-2.5 text-[12px] text-muted-foreground">
        <Info className="mt-0.5 size-3.5 shrink-0" />
        <span>{view.note ?? '没有结果。'}</span>
      </div>
    )
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[11px] text-muted-foreground/70">{view.resultCount} 条结果</span>
        {view.engineLabel && <MetaChip>来源引擎：{view.engineLabel}</MetaChip>}
        {view.durationMs !== undefined && <MetaChip>{view.durationMs}ms</MetaChip>}
        {view.cached && <MetaChip>缓存命中</MetaChip>}
        {view.fallbackUsed && <MetaChip>已降级</MetaChip>}
      </div>

      <FallbackBanner view={view} />

      {view.results.map((item, i) => (
        <div key={`${item.url}-${i}`} className="rounded-md bg-muted/20 p-2.5 space-y-1">
          <div className="flex items-start gap-1.5">
            <Globe className="mt-0.5 size-3 shrink-0 text-muted-foreground/50" />
            <button
              type="button"
              onClick={() => openExternalUrl(item.url)}
              className="group min-w-0 flex-1 text-left text-[12px] font-medium text-foreground/85 hover:text-primary"
              title={item.url || item.title}
            >
              <span className="line-clamp-2 break-words">{item.title}</span>
              <ExternalLink className="ml-1 inline size-3 shrink-0 align-[-1px] opacity-50 group-hover:opacity-100" />
            </button>
          </div>
          {item.url && (
            <button
              type="button"
              onClick={() => openExternalUrl(item.url)}
              className="block max-w-full truncate text-left font-mono text-[11px] text-primary/70 hover:text-primary hover:underline"
              title={item.url}
            >
              {item.url}
            </button>
          )}
          {item.snippet && (
            <div className="text-[11px] text-muted-foreground/70 leading-relaxed line-clamp-2">
              {item.snippet}
            </div>
          )}
          {(item.source || item.publishedAt || view.engineLabel) && (
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              {item.source && <MetaChip>{item.source}</MetaChip>}
              {item.publishedAt && <MetaChip>{item.publishedAt}</MetaChip>}
              {view.engineLabel && <MetaChip>{view.engineLabel}</MetaChip>}
            </div>
          )}
        </div>
      ))}
    </div>
  )
}
