/**
 * ApiConnectionSettings - 远程连接中的 API 连接管理面板
 *
 * 集中展示本地 API 服务状态、当前启用 API 连接的会话及其调用方式，
 * 支持再次显示/复制已签发的 API Key、吊销 Key 与启停本地服务。
 */

import * as React from 'react'
import { toast } from 'sonner'
import { Check, Copy, KeyRound, Power, RefreshCw, Trash2 } from 'lucide-react'
import type { AgentSessionMeta, ExternalApiServerStatus, SessionApiTokenSummary } from '@proma/shared'
import { cn } from '@/lib/utils'
import { copyTextToClipboard } from '@/lib/clipboard'
import { Button } from '@/components/ui/button'
import { SettingsCard, SettingsRow, SettingsSection } from './primitives'
import {
  API_CONCURRENCY_LABELS,
  API_PERMISSION_LABELS,
  buildApiConnectionSnippet,
  describeApiConnectionMethods,
  formatApiTokenTime,
  groupApiTokensBySession,
  type ApiConnectionMethodId,
  type ApiConnectionSessionGroup,
} from './api-connection-settings'

interface ApiSessionGroupCardProps {
  group: ApiConnectionSessionGroup
  baseUrl: string
  revealedTokenIds: Record<string, boolean>
  copiedId: string | null
  revokingId: string | null
  confirmRevokeId: string | null
  onToggleReveal: (tokenId: string) => void
  onCopy: (id: string, text: string) => void
  onRevoke: (tokenId: string) => void
}

/** 单个会话（或全局编排）的连接方式与 Key 列表卡片 */
function ApiSessionGroupCard({
  group,
  baseUrl,
  revealedTokenIds,
  copiedId,
  revokingId,
  confirmRevokeId,
  onToggleReveal,
  onCopy,
  onRevoke,
}: ApiSessionGroupCardProps): React.ReactElement {
  const [methodId, setMethodId] = React.useState<ApiConnectionMethodId>('openai')
  const [showSnippet, setShowSnippet] = React.useState(false)

  const methods = React.useMemo(
    () => describeApiConnectionMethods(group.sessionId, baseUrl),
    [group.sessionId, baseUrl],
  )
  const activeMethod = methods.find((method) => method.id === methodId) ?? methods[0]!

  // 示例代码里只有用户主动点开某个 Key 的明文时才嵌入该 Key，否则用占位符。
  const revealedToken = group.tokens.find((item) => item.token && revealedTokenIds[item.id])?.token
  const snippet = buildApiConnectionSnippet(activeMethod.id, {
    sessionId: group.sessionId,
    baseUrl,
    token: revealedToken,
  })

  const isGlobal = group.scope === 'global'
  return (
    <div className="rounded-xl border border-border/70 bg-card overflow-hidden">
      {/* 会话头部 */}
      <div className="px-4 py-3 border-b border-border/40">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-sm font-medium text-foreground truncate">{group.title}</span>
          <span
            className={cn(
              'rounded px-1.5 py-0.5 text-[11px]',
              isGlobal
                ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
                : 'bg-muted text-muted-foreground',
            )}
          >
            {isGlobal ? '全局编排' : '会话级'}
          </span>
          {group.sessionMissing && (
            <span className="rounded bg-destructive/10 px-1.5 py-0.5 text-[11px] text-destructive">
              会话不存在
            </span>
          )}
          <span className="ml-auto text-[11px] text-muted-foreground">
            {group.tokens.length} 个 Key
          </span>
        </div>
        <div className="mt-1.5 flex items-center gap-2 min-w-0 text-[11px] text-muted-foreground">
          <span className="shrink-0">会话 ID</span>
          <code className="truncate rounded bg-muted px-1.5 py-0.5">{group.sessionId}</code>
        </div>
        {isGlobal && (
          <p className="mt-1.5 text-[11px] text-amber-600 dark:text-amber-400">
            全局编排 Key 可列举、创建、删除并调用全部会话，也能控制微信桥接，请妥善保管。
          </p>
        )}
      </div>

      {/* 连接方式 */}
      <div className="px-4 py-3 space-y-2 bg-muted/20 border-b border-border/40">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div
            role="tablist"
            aria-label={`${group.title} 连接方式`}
            className="inline-flex flex-wrap items-center gap-1"
          >
            {methods.map((method) => (
              <button
                key={method.id}
                type="button"
                role="tab"
                aria-selected={activeMethod.id === method.id}
                onClick={() => setMethodId(method.id)}
                className={cn(
                  'rounded-md px-2 py-1 text-xs transition-colors',
                  activeMethod.id === method.id
                    ? 'bg-primary text-primary-foreground font-medium'
                    : 'text-muted-foreground hover:bg-muted hover:text-foreground',
                )}
              >
                {method.label}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 text-xs"
              onClick={() => setShowSnippet((prev) => !prev)}
            >
              {showSnippet ? '收起示例' : '查看示例'}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 text-xs gap-1"
              onClick={() => onCopy(`snippet-${group.sessionId}-${activeMethod.id}`, snippet)}
            >
              {copiedId === `snippet-${group.sessionId}-${activeMethod.id}`
                ? <Check className="size-3.5" />
                : <Copy className="size-3.5" />}
              复制示例
            </Button>
          </div>
        </div>
        <div className="space-y-1 text-[11px] text-muted-foreground">
          <div>{activeMethod.description}</div>
          <code className="block break-all rounded bg-background px-2 py-1 border border-border/60 text-foreground/80">
            {activeMethod.endpoint}
          </code>
        </div>
        {showSnippet && (
          <pre className="overflow-x-auto rounded-lg border border-border/70 bg-background p-3 text-[11px] leading-relaxed text-foreground">
            <code>{snippet}</code>
          </pre>
        )}
      </div>

      {/* 该会话的 Key 列表 */}
      <div className="divide-y divide-border/40">
        {group.tokens.map((item) => {
          const fullToken = item.token
          const revealed = Boolean(fullToken && revealedTokenIds[item.id])
          return (
            <div key={item.id} className="space-y-2 px-4 py-3 text-xs">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2">
                    <KeyRound className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="font-medium truncate">{item.name}</span>
                    <code className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                      {item.tokenPrefix}
                    </code>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                    <span>{API_PERMISSION_LABELS[item.permissionPolicy]}</span>
                    <span>·</span>
                    <span>{API_CONCURRENCY_LABELS[item.concurrencyPolicy]}</span>
                    <span>·</span>
                    <span>调用 {item.requestCount} 次</span>
                    <span>·</span>
                    <span>最近：{formatApiTokenTime(item.lastUsedAt)}</span>
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  {fullToken ? (
                    <>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs"
                        onClick={() => onToggleReveal(item.id)}
                      >
                        {revealed ? '隐藏' : '显示'}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs gap-1"
                        onClick={() => onCopy(`token-${item.id}`, fullToken)}
                      >
                        {copiedId === `token-${item.id}` ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                        复制
                      </Button>
                    </>
                  ) : (
                    <span
                      className="px-1 text-[11px] text-muted-foreground"
                      title="该 Key 由旧版本签发，未保存可回显的密钥；请吊销后重新生成"
                    >
                      旧版 Key 不可回显
                    </span>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs text-destructive hover:text-destructive hover:bg-destructive/10 shrink-0"
                    disabled={revokingId !== null}
                    onClick={() => onRevoke(item.id)}
                  >
                    <Trash2 className="size-3.5 mr-1" />
                    {revokingId === item.id ? '吊销中...' : confirmRevokeId === item.id ? '确认吊销' : '吊销'}
                  </Button>
                </div>
              </div>
              {fullToken && revealed && (
                <code className="block break-all rounded bg-background px-2 py-1.5 text-[11px] border border-border select-all">
                  {fullToken}
                </code>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

export function ApiConnectionSettings(): React.ReactElement {
  const [status, setStatus] = React.useState<ExternalApiServerStatus | null>(null)
  const [tokens, setTokens] = React.useState<SessionApiTokenSummary[]>([])
  const [sessions, setSessions] = React.useState<AgentSessionMeta[]>([])
  const [loading, setLoading] = React.useState(true)
  const [togglingServer, setTogglingServer] = React.useState(false)
  const [revokingId, setRevokingId] = React.useState<string | null>(null)
  const [confirmRevokeId, setConfirmRevokeId] = React.useState<string | null>(null)
  const [copiedId, setCopiedId] = React.useState<string | null>(null)
  const [revealedTokenIds, setRevealedTokenIds] = React.useState<Record<string, boolean>>({})

  const loadData = React.useCallback(async (): Promise<void> => {
    setLoading(true)
    try {
      const [nextStatus, nextTokens, nextSessions] = await Promise.all([
        window.electronAPI.getExternalApiStatus(),
        window.electronAPI.listAllSessionApiTokens(),
        window.electronAPI.listAgentSessions(),
      ])
      setStatus(nextStatus)
      setTokens(nextTokens)
      setSessions(nextSessions)
    } catch (error) {
      console.error('[ApiConnectionSettings] 加载 API 连接信息失败:', error)
      toast.error('加载 API 连接信息失败')
    } finally {
      setLoading(false)
    }
  }, [])

  React.useEffect(() => {
    void loadData()
  }, [loadData])

  const copyText = React.useCallback(async (id: string, text: string): Promise<void> => {
    try {
      await copyTextToClipboard(text)
      setCopiedId(id)
      toast.success('已复制到剪贴板')
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1800)
    } catch {
      toast.error('复制失败')
    }
  }, [])

  const handleToggleServer = async (): Promise<void> => {
    if (!status || togglingServer) return
    setTogglingServer(true)
    try {
      const next = await window.electronAPI.updateExternalApiConfig({ enabled: !status.running })
      setStatus(next)
      toast.success(next.running ? `本地 API 服务已启动 (${next.baseUrl})` : '本地 API 服务已停止')
    } catch (error) {
      toast.error('切换服务状态失败', {
        description: error instanceof Error ? error.message : '未知错误',
      })
    } finally {
      setTogglingServer(false)
    }
  }

  const handleRevoke = async (tokenId: string): Promise<void> => {
    if (revokingId) return
    if (confirmRevokeId !== tokenId) {
      setConfirmRevokeId(tokenId)
      return
    }
    setRevokingId(tokenId)
    try {
      const removed = await window.electronAPI.revokeSessionApiToken(tokenId)
      if (removed) {
        setTokens((prev) => prev.filter((item) => item.id !== tokenId))
        setRevealedTokenIds((prev) => {
          if (!prev[tokenId]) return prev
          const next = { ...prev }
          delete next[tokenId]
          return next
        })
        toast.success('已吊销该 API Key')
      } else {
        toast.error('吊销失败：未找到该 API Key')
      }
    } catch (error) {
      toast.error('吊销失败', {
        description: error instanceof Error ? error.message : '未知错误',
      })
    } finally {
      setRevokingId(null)
      setConfirmRevokeId(null)
    }
  }

  const baseUrl = status?.baseUrl ?? `http://${status?.host ?? '127.0.0.1'}:${status?.port ?? 18765}`
  const groups = React.useMemo(() => groupApiTokensBySession(tokens, sessions), [tokens, sessions])

  return (
    <div className="space-y-8">
      <SettingsSection
        title="API"
        description="外部 Agent 通过本地 REST/SSE 或 OpenAI 兼容协议访问 Proma 会话，并在这里集中管理已启用 API 连接的会话。"
      >
        <SettingsCard>
          <SettingsRow
            label={status?.running ? '本地服务运行中' : '本地服务未启动'}
            icon={
              <span
                className={cn(
                  'inline-block size-2.5 rounded-full',
                  status?.running ? 'bg-emerald-500' : 'bg-muted-foreground/40',
                )}
              />
            }
            description={
              <span className="space-y-0.5">
                <span className="block">监听地址</span>
                <code className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-foreground">{baseUrl}</code>
              </span>
            }
          >
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 text-xs gap-1.5"
              disabled={togglingServer || loading}
              onClick={() => void handleToggleServer()}
            >
              <Power className="size-3.5" />
              {status?.running ? '停止服务' : '启动服务'}
            </Button>
          </SettingsRow>
        </SettingsCard>
        {status?.error && (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            服务异常：{status.error}
          </div>
        )}
      </SettingsSection>

      <SettingsSection
        title="启用 API 连接的会话"
        description="查看每个会话的连接方式与已签发 Key，可再次显示、复制密钥或吊销。"
        action={
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 text-xs gap-1.5"
            disabled={loading}
            onClick={() => void loadData()}
          >
            <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
            刷新
          </Button>
        }
      >
        {loading ? (
          <div className="rounded-xl border border-dashed border-border/70 px-4 py-6 text-center text-xs text-muted-foreground">
            正在加载 API 连接信息…
          </div>
        ) : groups.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border/70 px-4 py-6 text-center text-xs text-muted-foreground">
            还没有会话启用 API 连接。在任意会话右上角打开「API 访问」生成 Key 后，这里会集中显示该会话及其连接方式。
          </div>
        ) : (
          <div className="space-y-3">
            <div className="text-[11px] text-muted-foreground">
              共 {groups.filter((group) => group.scope === 'session').length} 个会话
              {groups.some((group) => group.scope === 'global') ? '（另有全局编排 Key）' : ''}
              {' · '}
              {tokens.length} 个 Key
            </div>
            {groups.map((group) => (
              <ApiSessionGroupCard
                key={group.sessionId}
                group={group}
                baseUrl={baseUrl}
                revealedTokenIds={revealedTokenIds}
                copiedId={copiedId}
                revokingId={revokingId}
                confirmRevokeId={confirmRevokeId}
                onToggleReveal={(tokenId) =>
                  setRevealedTokenIds((prev) => ({ ...prev, [tokenId]: !prev[tokenId] }))
                }
                onCopy={(id, text) => void copyText(id, text)}
                onRevoke={(tokenId) => void handleRevoke(tokenId)}
              />
            ))}
          </div>
        )}
      </SettingsSection>
    </div>
  )
}
