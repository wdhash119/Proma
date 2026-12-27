/**
 * SessionApiDialog — 会话级外部 API 访问管理弹窗
 *
 * 允许为当前 Proma 会话生成独立的 Scoped API Key、配置权限与并发策略、
 * 一键复制 OpenAI SDK / cURL 调用片段，以及吊销已有 Key。
 */

import * as React from 'react'
import { useAtomValue } from 'jotai'
import { Check, Copy, KeyRound, Plus, Power, Sparkles, Trash2, Webhook } from 'lucide-react'
import { toast } from 'sonner'
import {
  GLOBAL_EXTERNAL_API_SESSION_ID,
  type AgentExecutionMode,
  type ExternalApiConcurrencyPolicy,
  type ExternalApiPermissionPolicy,
  type ExternalApiServerStatus,
  type ExternalApiTokenScope,
  type SessionApiTokenSummary,
} from '@proma/shared'
import { normalizeDelegationPolicy, resolveAgentExecutionMode } from '@proma/shared'
import { agentSessionsAtom, agentWorkspacesAtom } from '@/atoms/agent-atoms'
import { Badge } from '@/components/ui/badge'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { copyTextToClipboard } from '@/lib/clipboard'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'

interface SessionApiDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  sessionId: string
  sessionTitle: string
}

type SnippetTab = 'openai-python' | 'curl-native' | 'curl-openai' | 'proma-cli' | 'mcp-config'

const PERMISSION_LABELS: Record<ExternalApiPermissionPolicy, string> = {
  bypassPermissions: '自动放行工具',
  plan: '仅规划只读',
  inherit: '继承会话权限',
}

const CONCURRENCY_LABELS: Record<ExternalApiConcurrencyPolicy, string> = {
  queue: '忙碌时排队',
  reject: '忙碌时返回 409',
}

const EXECUTION_MODE_LABELS: Record<AgentExecutionMode, string> = {
  standard: '标准',
  delegation: '委派',
  collaboration: '协同',
  deep_research: '深研',
}

function formatTime(timestamp?: number): string {
  if (!timestamp) return '尚未使用'
  try {
    return new Date(timestamp).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return ''
  }
}

export function SessionApiDialog({
  open,
  onOpenChange,
  sessionId,
  sessionTitle,
}: SessionApiDialogProps): React.ReactElement {
  const sessions = useAtomValue(agentSessionsAtom)
  const workspaces = useAtomValue(agentWorkspacesAtom)
  const currentSession = React.useMemo(
    () => sessions.find((session) => session.id === sessionId),
    [sessions, sessionId],
  )
  const isStewardSession = React.useMemo(() => {
    const workspaceId = currentSession?.workspaceId
    if (!workspaceId) return false
    return workspaces.some((workspace) => workspace.id === workspaceId && workspace.kind === 'steward')
  }, [currentSession, workspaces])
  const dispatchedExecutionMode = React.useMemo<AgentExecutionMode>(
    () => resolveAgentExecutionMode(normalizeDelegationPolicy(currentSession?.delegationPolicy)),
    [currentSession?.delegationPolicy],
  )
  const [serverStatus, setServerStatus] = React.useState<ExternalApiServerStatus | null>(null)
  const [tokens, setTokens] = React.useState<SessionApiTokenSummary[]>([])
  const [loading, setLoading] = React.useState(false)
  const [creating, setCreating] = React.useState(false)
  const [togglingServer, setTogglingServer] = React.useState(false)
  const [revokingId, setRevokingId] = React.useState<string | null>(null)
  const [confirmRevokeId, setConfirmRevokeId] = React.useState<string | null>(null)

  const [scopeTab, setScopeTab] = React.useState<ExternalApiTokenScope>('session')
  const [tokenName, setTokenName] = React.useState('')
  const [permissionPolicy, setPermissionPolicy] = React.useState<ExternalApiPermissionPolicy>('inherit')
  const [concurrencyPolicy, setConcurrencyPolicy] = React.useState<ExternalApiConcurrencyPolicy>('queue')

  const [freshToken, setFreshToken] = React.useState<string | null>(null)
  const [revealFreshToken, setRevealFreshToken] = React.useState(false)
  const [showCreateConfirm, setShowCreateConfirm] = React.useState(false)
  const [snippetTab, setSnippetTab] = React.useState<SnippetTab>('openai-python')
  const [copiedKey, setCopiedKey] = React.useState<string | null>(null)
  /** 已签发 Key 的显示状态：按 tokenId 记录，关闭弹窗或切换作用域时清空 */
  const [revealedKeyIds, setRevealedKeyIds] = React.useState<Record<string, boolean>>({})

  const activeScopeSessionId = scopeTab === 'global' ? GLOBAL_EXTERNAL_API_SESSION_ID : sessionId
  const scopeTabRef = React.useRef(scopeTab)
  scopeTabRef.current = scopeTab
  const loadSeqRef = React.useRef(0)

  const loadData = React.useCallback(async (): Promise<void> => {
    const seq = ++loadSeqRef.current
    setLoading(true)
    try {
      const [status, list] = await Promise.all([
        window.electronAPI.getExternalApiStatus(),
        window.electronAPI.listSessionApiTokens(activeScopeSessionId),
      ])
      if (seq !== loadSeqRef.current) return
      setServerStatus(status)
      setTokens(list)
    } catch (error) {
      if (seq !== loadSeqRef.current) return
      console.error('[SessionApiDialog] 加载 API 状态失败:', error)
      toast.error('加载 API 配置失败')
    } finally {
      if (seq === loadSeqRef.current) setLoading(false)
    }
  }, [activeScopeSessionId])

  React.useEffect(() => {
    if (open) {
      setFreshToken(null)
      setRevealFreshToken(false)
      setRevealedKeyIds({})
      void loadData()
    } else {
      // 关闭弹窗不保留已展开的明文 Key
      setFreshToken(null)
      setRevealFreshToken(false)
      setRevealedKeyIds({})
      setCopiedKey(null)
      setConfirmRevokeId(null)
      setShowCreateConfirm(false)
    }
  }, [open, loadData])

  const copyText = React.useCallback(async (id: string, text: string): Promise<void> => {
    try {
      await copyTextToClipboard(text)
      setCopiedKey(id)
      toast.success('已复制到剪贴板')
      setTimeout(() => setCopiedKey((prev) => (prev === id ? null : prev)), 1800)
    } catch {
      toast.error('复制失败')
    }
  }, [])

  const handleToggleServer = async (): Promise<void> => {
    if (!serverStatus || togglingServer) return
    setTogglingServer(true)
    try {
      const next = await window.electronAPI.updateExternalApiConfig({
        enabled: !serverStatus.running,
      })
      setServerStatus(next)
      toast.success(next.running ? `本地 API 服务已启动 (${next.baseUrl})` : '本地 API 服务已停止')
    } catch (error) {
      toast.error('切换服务状态失败', {
        description: error instanceof Error ? error.message : '未知错误',
      })
    } finally {
      setTogglingServer(false)
    }
  }

  const performCreateToken = async (): Promise<void> => {
    if (creating) return
    const requestScope = scopeTab
    const requestSessionId = activeScopeSessionId
    setCreating(true)
    try {
      const result = await window.electronAPI.createSessionApiToken({
        scope: requestScope,
        sessionId: requestSessionId,
        name: tokenName.trim() || (requestScope === 'global' ? '全局编排 Agent' : '外部 Agent 调用'),
        permissionPolicy,
        concurrencyPolicy,
      })
      setServerStatus(result.serverStatus)
      if (scopeTabRef.current === requestScope) {
        setFreshToken(result.token)
        setRevealFreshToken(false)
        setTokens((prev) => [result.record, ...prev])
        setTokenName('')
        toast.success(requestScope === 'global' ? '已生成全局编排 API Key' : '已生成会话 API Key', {
          description: '可随时在下方列表再次显示或复制',
        })
      } else {
        // 创建期间切换了作用域：不把旧作用域结果混入当前列表，重新拉取当前列表。
        toast.success('API Key 已生成', { description: '请切回对应作用域查看与保存' })
        void loadData()
      }
    } catch (error) {
      toast.error('生成 API Key 失败', {
        description: error instanceof Error ? error.message : '未知错误',
      })
    } finally {
      setCreating(false)
    }
  }

  const handleCreateToken = async (): Promise<void> => {
    if (creating) return
    // 全局作用域跨全部会话，或选择自动放行工具时，必须二次确认。
    if (scopeTab === 'global' || permissionPolicy === 'bypassPermissions') {
      setShowCreateConfirm(true)
      return
    }
    await performCreateToken()
  }

  const handleConfirmCreateToken = async (): Promise<void> => {
    setShowCreateConfirm(false)
    await performCreateToken()
  }

  const handleRevokeToken = async (tokenId: string): Promise<void> => {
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
        setRevealedKeyIds((prev) => {
          if (!prev[tokenId]) return prev
          const next = { ...prev }
          delete next[tokenId]
          return next
        })
        if (freshToken && tokens.find((item) => item.id === tokenId)) {
          setFreshToken(null)
          setRevealFreshToken(false)
        }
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

  const baseUrl = serverStatus?.baseUrl ?? `http://${serverStatus?.host ?? '127.0.0.1'}:${serverStatus?.port ?? 18765}`
  const maskedFreshToken = freshToken
    ? `${freshToken.slice(0, 8)}${'•'.repeat(16)}`
    : '<YOUR_SESSION_API_KEY>'
  const displayToken = freshToken && revealFreshToken ? freshToken : '<YOUR_SESSION_API_KEY>'

  const snippets: Record<SnippetTab, string> = isStewardSession ? {
    'openai-python': `# 当前会话是智能会话：负责跨项目异步调度；派出结果会以 role="worker" 群聊回复呈现
from openai import OpenAI

client = OpenAI(
    base_url="${baseUrl}/v1",
    api_key="${displayToken}",
)

resp = client.chat.completions.create(
    model="proma-session:${sessionId}",
    messages=[{"role": "user", "content": "检查各项目状态，必要时派发修复并汇总"}],
)
print(resp.choices[0].message.content)

# 后台派发任务与群聊回复请继续读取 REST API：
# GET ${baseUrl}/v1/sessions/${sessionId}/steward/relays?status=running
# GET ${baseUrl}/v1/sessions/${sessionId}/messages?limit=50`,
    'curl-native': `# 向智能会话发送跨项目调度指令（异步派发结果以 role="worker" 回复）
curl -X POST "${baseUrl}/v1/sessions/${sessionId}/runs" \\
  -H "Authorization: Bearer ${displayToken}" \\
  -H "Content-Type: application/json" \\
  -d '{"message":"检查各项目并异步派发修复，完成后汇总","mode":"sync"}'

# 查看运行中派发任务（可用 /cancel 中止）与群聊回复（含 role="worker"）
curl "${baseUrl}/v1/sessions/${sessionId}/steward/relays?status=running" \\
  -H "Authorization: Bearer ${displayToken}"
curl "${baseUrl}/v1/sessions/${sessionId}/messages?limit=50" \\
  -H "Authorization: Bearer ${displayToken}"`,
    'curl-openai': `# 通过 OpenAI SSE 调用智能会话（跨项目异步调度）
curl -X POST "${baseUrl}/v1/chat/completions" \\
  -H "Authorization: Bearer ${displayToken}" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"proma-session:${sessionId}","stream":true,"messages":[{"role":"user","content":"请派发跨项目任务并汇总结果"}]}'`,
    'proma-cli': `# 向智能会话派发跨项目任务，并查看后台派发与群聊回复
PROMA_API_TOKEN="${displayToken}" proma api ask ${sessionId} "检查各项目并派发修复" --stream
PROMA_API_TOKEN="${displayToken}" proma api relays ${sessionId} --status running
PROMA_API_TOKEN="${displayToken}" proma api execution-mode ${sessionId} --mode collaboration`,
    'mcp-config': JSON.stringify({
      mcpServers: {
        [`proma-${sessionId.slice(0, 8)}`]: {
          command: 'proma',
          args: ['mcp'],
          env: {
            PROMA_API_TOKEN: displayToken,
            PROMA_API_URL: baseUrl,
          },
        },
      },
    }, null, 2),
  } : {
    'openai-python': `from openai import OpenAI

client = OpenAI(
    base_url="${baseUrl}/v1",
    api_key="${displayToken}",
)

resp = client.chat.completions.create(
    model="proma-session:${sessionId}",
    messages=[{"role": "user", "content": "请汇报当前工作区进展"}],
)
print(resp.choices[0].message.content)`,
    'curl-native': `curl -X POST "${baseUrl}/v1/sessions/${sessionId}/runs" \\
  -H "Authorization: Bearer ${displayToken}" \\
  -H "Content-Type: application/json" \\
  -d '{"message":"请汇报当前工作区进展","mode":"sync"}'`,
    'curl-openai': `curl -X POST "${baseUrl}/v1/chat/completions" \\
  -H "Authorization: Bearer ${displayToken}" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"proma-session:${sessionId}","stream":true,"messages":[{"role":"user","content":"请汇报当前工作区进展"}]}'`,
    'proma-cli': `PROMA_API_TOKEN="${displayToken}" proma api ask ${sessionId} "请汇报当前工作区进展" --stream`,
    'mcp-config': JSON.stringify({
      mcpServers: {
        [`proma-${sessionId.slice(0, 8)}`]: {
          command: 'proma',
          args: ['mcp'],
          env: {
            PROMA_API_TOKEN: displayToken,
            PROMA_API_URL: baseUrl,
          },
        },
      },
    }, null, 2),
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Webhook className="size-4 text-primary" />
            <span>会话 API 访问</span>
          </DialogTitle>
          <DialogDescription>
            为「{sessionTitle}」签发独立 Scoped Key，供其他 Agent 通过原生 REST/SSE 或 OpenAI 兼容协议直接调用本会话。
          </DialogDescription>
        </DialogHeader>

        {isStewardSession && (
          <div className="rounded-lg border border-primary/25 bg-primary/[0.04] px-3 py-2.5 text-xs">
            <div className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
              <Sparkles className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
              <span>智能会话能力</span>
              <Badge variant="outline" className="h-4 px-1.5 py-0 text-[10px] font-medium">
                跨项目调度中枢
              </Badge>
              <Badge variant="outline" className="h-4 px-1.5 py-0 text-[10px] font-medium">
                自身标准模式
              </Badge>
              <Badge variant="outline" className="h-4 px-1.5 py-0 text-[10px] font-medium">
                派出执行模式：{EXECUTION_MODE_LABELS[dispatchedExecutionMode]}
              </Badge>
            </div>
            <p className="mt-1.5 leading-relaxed text-muted-foreground">
              MCP 握手会自动告知主控者当前智能会话的能力与管辖项目；已开放群聊回复读取（派出会话以{' '}
              <code className="rounded bg-background px-1 py-0.5 text-[10px]">role: "worker"</code>{' '}
              直接回复）、派发监控与中止，以及派出执行模式控制。
            </p>
          </div>
        )}

        {/* 本地服务状态栏 */}
        <div className="flex items-center justify-between gap-3 rounded-lg border border-border/70 bg-muted/30 px-3 py-2.5 text-xs">
          <div className="flex items-center gap-2 min-w-0">
            <span
              className={`size-2 shrink-0 rounded-full ${serverStatus?.running ? 'bg-emerald-500' : 'bg-muted-foreground/40'}`}
            />
            <span className="font-medium text-foreground">
              {serverStatus?.running ? '本地服务运行中' : '本地服务未启动'}
            </span>
            <code className="truncate rounded bg-background px-1.5 py-0.5 text-[11px] text-muted-foreground border border-border/50">
              {baseUrl}
            </code>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 text-xs gap-1.5 shrink-0"
            disabled={togglingServer || loading}
            onClick={() => void handleToggleServer()}
          >
            <Power className="size-3" />
            {serverStatus?.running ? '停止服务' : '启动服务'}
          </Button>
        </div>

        {serverStatus?.error && (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            服务异常：{serverStatus.error}
          </div>
        )}

        {/* 作用域切换：当前会话 Key / 全局编排 Key */}
        <div className="flex items-center justify-between gap-2">
          <div role="tablist" aria-label="API Key 作用域" className="inline-flex rounded-lg border border-border/70 bg-muted/30 p-0.5 text-xs">
            <button
              type="button"
              role="tab"
              aria-selected={scopeTab === 'session'}
              disabled={creating}
              onClick={() => {
                setScopeTab('session')
                setFreshToken(null)
                setRevealFreshToken(false)
                setRevealedKeyIds({})
                setConfirmRevokeId(null)
                setShowCreateConfirm(false)
              }}
              className={`rounded-md px-3 py-1 transition-colors disabled:opacity-50 ${
                scopeTab === 'session'
                  ? 'bg-background text-foreground font-medium shadow-xs'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              当前会话 Key（推荐）
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={scopeTab === 'global'}
              disabled={creating}
              onClick={() => {
                setScopeTab('global')
                setFreshToken(null)
                setRevealFreshToken(false)
                setRevealedKeyIds({})
                setConfirmRevokeId(null)
                setShowCreateConfirm(false)
              }}
              className={`rounded-md px-3 py-1 transition-colors disabled:opacity-50 ${
                scopeTab === 'global'
                  ? 'bg-background text-foreground font-medium shadow-xs'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              全局编排 Key（跨会话）
            </button>
          </div>
          {scopeTab === 'global' && (
            <span className="text-[11px] text-amber-600 dark:text-amber-400">
              可列举、创建、删除并调用全部会话
            </span>
          )}
        </div>

        {/* 生成新 Key */}
        <div className="space-y-3 rounded-lg border border-border/70 p-3">
          <div className="text-xs font-medium text-foreground">
            {scopeTab === 'global' ? '生成新的全局编排 API Key' : '生成新的会话 API Key'}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <input
              type="text"
              value={tokenName}
              onChange={(e) => setTokenName(e.target.value)}
              placeholder="备注名称（如 外部 Agent）"
              aria-label="API Key 备注名称"
              maxLength={48}
              className="h-8 rounded-md border border-input bg-background px-2.5 text-xs outline-none focus:border-primary"
            />
            <Select
              value={permissionPolicy}
              onValueChange={(v) => setPermissionPolicy(v as ExternalApiPermissionPolicy)}
            >
              <SelectTrigger aria-label="权限策略" className="h-8 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="inherit">继承会话权限</SelectItem>
                <SelectItem value="plan">仅规划只读 (plan)</SelectItem>
                <SelectItem value="bypassPermissions">自动放行工具（高风险）</SelectItem>
              </SelectContent>
            </Select>
            <Select
              value={concurrencyPolicy}
              onValueChange={(v) => setConcurrencyPolicy(v as ExternalApiConcurrencyPolicy)}
            >
              <SelectTrigger aria-label="并发策略" className="h-8 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="queue">忙碌时排队等待</SelectItem>
                <SelectItem value="reject">忙碌时返回 409</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="flex justify-end">
            <Button
              type="button"
              size="sm"
              className="h-8 text-xs gap-1.5"
              disabled={creating}
              onClick={() => void handleCreateToken()}
            >
              <Plus className="size-3.5" />
              {creating ? '生成中...' : scopeTab === 'global' ? '生成全局编排 API Key' : '生成会话 API Key'}
            </Button>
          </div>
        </div>

        {/* 刚生成的 Key（默认隐藏，可切换显示并复制） */}
        {freshToken && (
          <div className="space-y-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/5 p-3">
            <div className="text-xs font-medium text-emerald-700 dark:text-emerald-400">
              新 API Key 已生成（可随时在下方列表再次显示或复制）
            </div>
            <div className="flex items-center gap-2">
              <code className="flex-1 truncate rounded bg-background px-2 py-1.5 text-xs border border-border select-all">
                {revealFreshToken ? freshToken : maskedFreshToken}
              </code>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-8 text-xs shrink-0"
                onClick={() => setRevealFreshToken((prev) => !prev)}
              >
                {revealFreshToken ? '隐藏' : '显示'}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 text-xs gap-1 shrink-0"
                onClick={() => void copyText('fresh-token', freshToken)}
              >
                {copiedKey === 'fresh-token' ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                复制 Key
              </Button>
            </div>
          </div>
        )}

        {/* 调用示例 */}
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div role="tablist" aria-label="调用示例语言" className="flex flex-wrap items-center gap-1">
              {([
                ['openai-python', 'OpenAI Python'],
                ['curl-native', 'REST cURL'],
                ['curl-openai', 'OpenAI SSE'],
                ['proma-cli', 'proma CLI'],
                ['mcp-config', 'MCP 配置'],
              ] as const).map(([tab, label]) => (
                <button
                  key={tab}
                  type="button"
                  role="tab"
                  aria-selected={snippetTab === tab}
                  onClick={() => setSnippetTab(tab)}
                  className={`rounded-md px-2.5 py-1 text-xs transition-colors ${
                    snippetTab === tab
                      ? 'bg-primary text-primary-foreground font-medium'
                      : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 text-xs gap-1"
              onClick={() => void copyText(`snippet-${snippetTab}`, snippets[snippetTab])}
            >
              {copiedKey === `snippet-${snippetTab}` ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
              复制代码
            </Button>
          </div>
          <pre className="overflow-x-auto rounded-lg border border-border/70 bg-muted/40 p-3 text-[11px] leading-relaxed text-foreground">
            <code>{snippets[snippetTab]}</code>
          </pre>
        </div>

        {/* 已有 Key 列表 */}
        <div className="space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-foreground">
              {scopeTab === 'global' ? `全局编排 API Key（${tokens.length}）` : `本会话已签发的 API Key（${tokens.length}）`}
            </span>
          </div>
          {tokens.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border/70 px-3 py-4 text-center text-xs text-muted-foreground">
              当前会话还没有生成 API Key。点击上方按钮生成后，即可从外部调用此会话。
            </div>
          ) : (
            <div className="divide-y divide-border/60 rounded-lg border border-border/70">
              {tokens.map((item) => {
                const fullToken = item.token
                const revealed = Boolean(fullToken && revealedKeyIds[item.id])
                return (
                  <div key={item.id} className="space-y-2 px-3 py-2.5 text-xs">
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
                          <span>{PERMISSION_LABELS[item.permissionPolicy]}</span>
                          <span>·</span>
                          <span>{CONCURRENCY_LABELS[item.concurrencyPolicy]}</span>
                          <span>·</span>
                          <span>调用 {item.requestCount} 次</span>
                          <span>·</span>
                          <span>最近：{formatTime(item.lastUsedAt)}</span>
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
                              onClick={() => setRevealedKeyIds((prev) => ({ ...prev, [item.id]: !prev[item.id] }))}
                            >
                              {revealed ? '隐藏' : '显示'}
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-7 px-2 text-xs gap-1"
                              onClick={() => void copyText(`token-${item.id}`, fullToken)}
                            >
                              {copiedKey === `token-${item.id}` ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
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
                          onClick={() => void handleRevokeToken(item.id)}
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
          )}
        </div>
      </DialogContent>

      <AlertDialog open={showCreateConfirm} onOpenChange={setShowCreateConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {scopeTab === 'global' && permissionPolicy === 'bypassPermissions'
                ? '创建全局自动放行 API Key？'
                : scopeTab === 'global'
                  ? '创建全局编排 API Key？'
                  : '授予自动放行工具权限？'}
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-xs">
                {scopeTab === 'global' && (
                  <p>全局编排 Key 可列举、创建、删除并调用你的全部会话，也能控制微信桥接与向任意微信聊天推送消息。请仅在可信外部 Agent 中使用并妥善保管。</p>
                )}
                {permissionPolicy === 'bypassPermissions' && (
                  <p>自动放行工具（bypassPermissions）意味着外部调用无需你的确认即可执行工具，可能读写本地文件、运行命令或访问外部网络。</p>
                )}
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction onClick={() => void handleConfirmCreateToken()}>
              确认创建
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Dialog>
  )
}
