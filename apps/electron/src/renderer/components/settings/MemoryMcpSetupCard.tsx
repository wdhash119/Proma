/**
 * 「跨工具共享记忆（MCP）」配置生成器卡片。
 *
 * 面向 Claude Code / Codex CLI / Cursor / Antigravity 生成用户级 MCP 配置片段，
 * 零污染项目仓库 `AGENTS.md`。默认仅开启只读 4 工具，按需切换 `--allow-propose`。
 */

import * as React from 'react'
import { AlertCircle, Check, CheckCircle2, ChevronDown, ChevronUp, Copy, Terminal } from 'lucide-react'
import { toast } from 'sonner'
import type { MemoryMcpSetupInfo } from '@proma/shared'
import { SettingsCard, SettingsSection } from './primitives'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { copyTextToClipboard } from '@/lib/clipboard'
import { cn } from '@/lib/utils'

type McpClientKind = 'claude-code' | 'codex-cli' | 'cursor' | 'antigravity'
type McpPermissionMode = 'readonly' | 'propose'

const CLIENT_META: Record<McpClientKind, { label: string; configPath: string }> = {
  'claude-code': {
    label: 'Claude Code',
    configPath: '~/.claude.json（用户级 mcpServers）',
  },
  'codex-cli': {
    label: 'Codex CLI',
    configPath: '~/.codex/config.toml',
  },
  cursor: {
    label: 'Cursor',
    configPath: '~/.cursor/mcp.json',
  },
  antigravity: {
    label: 'Antigravity',
    configPath: '~/.gemini/antigravity/mcp_config.json',
  },
}

function escapeTomlString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function buildConfigSnippet(
  client: McpClientKind,
  cliCommand: string,
  permissionMode: McpPermissionMode,
): string {
  const args = permissionMode === 'propose'
    ? ['memory-mcp', '--allow-propose']
    : ['memory-mcp']

  if (client === 'codex-cli') {
    const argsToml = args.map((item) => `"${escapeTomlString(item)}"`).join(', ')
    return `[mcp_servers.proma-memory]
command = "${escapeTomlString(cliCommand)}"
args = [${argsToml}]`
  }

  return JSON.stringify(
    {
      mcpServers: {
        'proma-memory': {
          command: cliCommand,
          args,
        },
      },
    },
    null,
    2,
  )
}

interface MemoryMcpSetupCardProps {
  /** 是否默认折叠（减少一次性配置对设置页纵向空间的占用）。 */
  defaultCollapsed?: boolean
}

export function MemoryMcpSetupCard({ defaultCollapsed = false }: MemoryMcpSetupCardProps): React.ReactElement {
  const [setupInfo, setSetupInfo] = React.useState<MemoryMcpSetupInfo | null>(null)
  const [error, setError] = React.useState('')
  const [client, setClient] = React.useState<McpClientKind>('claude-code')
  const [permissionMode, setPermissionMode] = React.useState<McpPermissionMode>('readonly')
  const [copied, setCopied] = React.useState(false)
  const [expanded, setExpanded] = React.useState(!defaultCollapsed)

  React.useEffect(() => {
    let cancelled = false
    window.electronAPI.getMemoryMcpSetupInfo()
      .then((info) => {
        if (cancelled) return
        setSetupInfo(info)
        setError('')
      })
      .catch((err) => {
        if (cancelled) return
        setError(err instanceof Error ? err.message : '读取 MCP 接入信息失败')
      })
    return () => { cancelled = true }
  }, [])

  const cliCommand = setupInfo?.cliPath || 'proma'
  const snippet = React.useMemo(
    () => buildConfigSnippet(client, cliCommand, permissionMode),
    [client, cliCommand, permissionMode],
  )

  const handleCopy = React.useCallback(async (): Promise<void> => {
    try {
      await copyTextToClipboard(snippet)
      setCopied(true)
      toast.success(`已复制 ${CLIENT_META[client].label} MCP 配置片段`)
      setTimeout(() => setCopied(false), 1800)
    } catch {
      toast.error('复制失败，请手动选中复制')
    }
  }, [client, snippet])

  return (
    <SettingsSection
      title="跨工具共享记忆（MCP）"
      description="通过本地 Stdio MCP 将 Proma 记忆共享给外部 CLI / IDE Agent。配置写入各外部客户端的用户级设置，零污染项目仓库 AGENTS.md。"
      action={(
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? <ChevronUp className="mr-1 size-3.5" /> : <ChevronDown className="mr-1 size-3.5" />}
          {expanded ? '收起配置' : '展开配置'}
        </Button>
      )}
    >
      <SettingsCard divided={false} className="space-y-4 p-4">
        {error && (
          <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {error}
          </div>
        )}

        {/* CLI 路径与本地服务状态 */}
        <div className="flex flex-col gap-2 rounded-lg border border-border/60 bg-muted/30 p-3 text-xs sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Terminal className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="font-medium text-foreground">内置 proma CLI</span>
              {setupInfo && (
                setupInfo.cliExists ? (
                  <Badge variant="secondary" className="gap-1 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300">
                    <CheckCircle2 className="size-3" />
                    已就绪
                  </Badge>
                ) : (
                  <Badge variant="secondary" className="gap-1 bg-amber-500/12 text-amber-700 dark:text-amber-300">
                    <AlertCircle className="size-3" />
                    未构建（开发态可先运行 build:cli）
                  </Badge>
                )
              )}
            </div>
            <div className="truncate font-mono text-[11px] text-muted-foreground" title={cliCommand}>
              {cliCommand}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2 text-[11px] text-muted-foreground">
            <span
              className={cn(
                'size-2 rounded-full',
                setupInfo?.apiServerRunning ? 'bg-emerald-500' : 'bg-muted-foreground/40',
              )}
            />
            <span>
              {setupInfo?.apiServerRunning
                ? `在线 API：${setupInfo.apiBaseUrl ?? '运行中'}`
                : '离线模式（自动平滑降级为只读快照）'}
            </span>
          </div>
        </div>

        {expanded && (
          <>
        {/* 权限档位 */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-xs font-medium text-foreground">权限档位</div>
          <div className="inline-flex rounded-lg bg-muted p-1" role="radiogroup" aria-label="Memory MCP 权限档位">
            {([
              { value: 'readonly', label: '仅只读（推荐）' },
              { value: 'propose', label: '允许提交候选（--allow-propose）' },
            ] as const).map((option) => (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={permissionMode === option.value}
                onClick={() => setPermissionMode(option.value)}
                className={cn(
                  'rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
                  permissionMode === option.value
                    ? 'bg-background text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>

        {/* 客户端标签与配置片段 */}
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex flex-wrap rounded-lg bg-muted p-1" role="tablist" aria-label="外部客户端">
              {(Object.keys(CLIENT_META) as McpClientKind[]).map((key) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={client === key}
                  onClick={() => {
                    setClient(key)
                    setCopied(false)
                  }}
                  className={cn(
                    'rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
                    client === key
                      ? 'bg-background text-foreground shadow-sm'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {CLIENT_META[key].label}
                </button>
              ))}
            </div>

            <Button size="sm" variant="outline" className="h-7 gap-1.5 text-xs" onClick={() => void handleCopy()}>
              {copied ? <Check className="size-3.5 text-emerald-600 dark:text-emerald-400" /> : <Copy className="size-3.5" />}
              {copied ? '已复制' : '复制配置'}
            </Button>
          </div>

          <div className="text-[11px] text-muted-foreground">
            目标文件：<span className="font-mono">{CLIENT_META[client].configPath}</span>
          </div>

          <pre className="overflow-x-auto rounded-lg border border-border/60 bg-muted/40 p-3 font-mono text-[11px] leading-relaxed text-foreground">
            <code>{snippet}</code>
          </pre>

          <p className="text-[11px] leading-relaxed text-muted-foreground">
            {permissionMode === 'propose'
              ? '允许外部客户端提交候选经验至 .candidates/external-mcp.jsonl，不会直接改写任何主记忆文件；如需在线受控写入（proma_memory_update），可手动追加 --allow-write 并配置 PROMA_API_TOKEN。'
              : '仅暴露 list_workspaces / context / search / inspect 四个只读工具；未启动 Proma 时自动降级读取本地静态快照。'}
          </p>
        </div>
          </>
        )}
      </SettingsCard>
    </SettingsSection>
  )
}
