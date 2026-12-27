/**
 * 项目根 `AGENTS.md`（项目地图）只读健康诊断与 Diff 提案审阅卡片。
 *
 * - 只读展示健康状态、字符预算进度、遗留注释块、旧外层规则与兼容 CLAUDE.md 提示。
 * - 支持一键生成确定性清理/合并提案，或按需触发受控只读起草/瘦身/复查/迁移提案。
 * - 所有写入必须经用户审阅行级 Diff 并点击「批准应用」后才由主进程原子落盘。
 */

import * as React from 'react'
import { toast } from 'sonner'
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileCode2,
  FolderOpen,
  Loader2,
  RefreshCw,
  Scissors,
  Sparkles,
  X,
} from 'lucide-react'
import type {
  ProjectMapHealthStatus,
  ProjectMapHealthSummary,
  ProjectMapProposal,
  ProjectMapProposalKind,
} from '@proma/shared'
import { Button } from '@/components/ui/button'
import { SettingsCard } from '@/components/settings/primitives'
import { cn } from '@/lib/utils'

interface ProjectMapHealthCardProps {
  workspaceSlug: string
  onApplied?: () => void
}

const STATUS_META: Record<ProjectMapHealthStatus, { label: string; className: string }> = {
  healthy: {
    label: '健康',
    className: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
  },
  missing: {
    label: '缺失',
    className: 'bg-muted text-muted-foreground',
  },
  empty: {
    label: '内容为空',
    className: 'bg-amber-500/12 text-amber-700 dark:text-amber-300',
  },
  too_short: {
    label: '内容过短',
    className: 'bg-amber-500/12 text-amber-700 dark:text-amber-300',
  },
  over_budget: {
    label: '超出 4000 字预算',
    className: 'bg-destructive/12 text-destructive',
  },
  review_due: {
    label: '超 7 天待复查',
    className: 'bg-amber-500/12 text-amber-700 dark:text-amber-300',
  },
  unwritable: {
    label: '不可安全修改',
    className: 'bg-destructive/12 text-destructive',
  },
}

const PROPOSAL_KIND_LABELS: Record<ProjectMapProposalKind, string> = {
  strip_legacy_blocks: '清理旧注释块',
  migrate_outer_agents: '旧外层规则合并',
  create: '起草项目地图',
  slim_down: '瘦身下沉',
  refresh: '复查更新',
  migrate_claude: 'CLAUDE.md 迁移',
}

type DiffLineKind = 'context' | 'add' | 'remove' | 'ellipsis'

interface DiffLine {
  kind: DiffLineKind
  text: string
  oldLine?: number
  newLine?: number
}

const MAX_LCS_CELLS = 250_000
const DIFF_CONTEXT_LINES = 3

/**
 * 轻量纯前端行级 Diff（LCS + 上下文折叠）。
 * 超大规模文本自动退化为前后缀裁剪展示，避免渲染线程卡顿。
 */
function computeLineDiff(before: string, after: string): DiffLine[] {
  const beforeLines = before ? before.replace(/\r\n/g, '\n').split('\n') : []
  const afterLines = after ? after.replace(/\r\n/g, '\n').split('\n') : []

  if (before === after) return []

  const raw: DiffLine[] = []
  let prefix = 0
  while (
    prefix < beforeLines.length
    && prefix < afterLines.length
    && beforeLines[prefix] === afterLines[prefix]
  ) {
    prefix += 1
  }

  let beforeEnd = beforeLines.length
  let afterEnd = afterLines.length
  while (
    beforeEnd > prefix
    && afterEnd > prefix
    && beforeLines[beforeEnd - 1] === afterLines[afterEnd - 1]
  ) {
    beforeEnd -= 1
    afterEnd -= 1
  }

  for (let i = 0; i < prefix; i++) {
    raw.push({ kind: 'context', text: beforeLines[i]!, oldLine: i + 1, newLine: i + 1 })
  }

  const midBefore = beforeLines.slice(prefix, beforeEnd)
  const midAfter = afterLines.slice(prefix, afterEnd)

  if (midBefore.length * midAfter.length <= MAX_LCS_CELLS) {
    const m = midBefore.length
    const n = midAfter.length
    const dp = new Uint32Array((m + 1) * (n + 1))
    const stride = n + 1
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (midBefore[i] === midAfter[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)]! + 1
        } else {
          const down = dp[(i + 1) * stride + j]!
          const right = dp[i * stride + (j + 1)]!
          dp[i * stride + j] = down >= right ? down : right
        }
      }
    }
    let i = 0
    let j = 0
    while (i < m && j < n) {
      if (midBefore[i] === midAfter[j]) {
        raw.push({ kind: 'context', text: midBefore[i]!, oldLine: prefix + i + 1, newLine: prefix + j + 1 })
        i += 1
        j += 1
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
        raw.push({ kind: 'remove', text: midBefore[i]!, oldLine: prefix + i + 1 })
        i += 1
      } else {
        raw.push({ kind: 'add', text: midAfter[j]!, newLine: prefix + j + 1 })
        j += 1
      }
    }
    while (i < m) {
      raw.push({ kind: 'remove', text: midBefore[i]!, oldLine: prefix + i + 1 })
      i += 1
    }
    while (j < n) {
      raw.push({ kind: 'add', text: midAfter[j]!, newLine: prefix + j + 1 })
      j += 1
    }
  } else {
    for (let i = 0; i < midBefore.length; i++) {
      raw.push({ kind: 'remove', text: midBefore[i]!, oldLine: prefix + i + 1 })
    }
    for (let j = 0; j < midAfter.length; j++) {
      raw.push({ kind: 'add', text: midAfter[j]!, newLine: prefix + j + 1 })
    }
  }

  for (let i = beforeEnd; i < beforeLines.length; i++) {
    raw.push({
      kind: 'context',
      text: beforeLines[i]!,
      oldLine: i + 1,
      newLine: afterEnd + (i - beforeEnd) + 1,
    })
  }

  // 折叠连续未变化上下文，仅保留变更前后 3 行。
  const keep = new Array<boolean>(raw.length).fill(false)
  for (let i = 0; i < raw.length; i++) {
    if (raw[i]!.kind !== 'context') {
      const start = Math.max(0, i - DIFF_CONTEXT_LINES)
      const end = Math.min(raw.length - 1, i + DIFF_CONTEXT_LINES)
      for (let k = start; k <= end; k++) keep[k] = true
    }
  }

  const collapsed: DiffLine[] = []
  let skipping = false
  for (let i = 0; i < raw.length; i++) {
    if (keep[i]) {
      collapsed.push(raw[i]!)
      skipping = false
    } else if (!skipping) {
      collapsed.push({ kind: 'ellipsis', text: '… 未变更行已折叠 …' })
      skipping = true
    }
  }
  return collapsed
}

export function ProjectMapHealthCard({
  workspaceSlug,
  onApplied,
}: ProjectMapHealthCardProps): React.ReactElement {
  const [health, setHealth] = React.useState<ProjectMapHealthSummary | null>(null)
  const [proposals, setProposals] = React.useState<ProjectMapProposal[]>([])
  const [loading, setLoading] = React.useState(true)
  const [generatingKind, setGeneratingKind] = React.useState<ProjectMapProposalKind | null>(null)
  const [busyProposalId, setBusyProposalId] = React.useState<string | null>(null)
  const [expandedProposalIds, setExpandedProposalIds] = React.useState<Set<string>>(new Set())

  const loadData = React.useCallback(async (showSpinner = false) => {
    if (showSpinner) setLoading(true)
    try {
      const [nextHealth, nextProposals] = await Promise.all([
        window.electronAPI.getProjectMapHealth(workspaceSlug),
        window.electronAPI.listProjectMapProposals(workspaceSlug),
      ])
      setHealth(nextHealth)
      setProposals(nextProposals)
      setExpandedProposalIds((prev) => {
        if (prev.size > 0) return prev
        const firstPending = nextProposals.find((p) => p.status === 'pending')
        return firstPending ? new Set([firstPending.id]) : prev
      })
    } catch (error) {
      console.error('[ProjectMapHealthCard] 读取项目地图健康状态失败:', error)
    } finally {
      if (showSpinner) setLoading(false)
    }
  }, [workspaceSlug])

  React.useEffect(() => {
    setExpandedProposalIds(new Set())
    void loadData(true)
  }, [loadData])

  React.useEffect(() => {
    const unsubscribe = window.electronAPI.onProjectMapUpdated((event) => {
      if (event.workspaceSlug === workspaceSlug) {
        void loadData(false)
      }
    })
    return unsubscribe
  }, [workspaceSlug, loadData])

  const handleGenerate = async (kind: ProjectMapProposalKind): Promise<void> => {
    if (generatingKind !== null) return
    setGeneratingKind(kind)
    try {
      const result = await window.electronAPI.generateProjectMapProposal({ workspaceSlug, kind })
      if (result.status === 'error') {
        toast.error(result.message ?? '生成项目地图提案失败')
      } else if (result.status === 'empty') {
        toast.info(result.message ?? '当前无需生成修改提案')
      } else if (result.proposal) {
        toast.success(`已生成「${PROPOSAL_KIND_LABELS[kind]}」待审提案`)
        setExpandedProposalIds((prev) => new Set(prev).add(result.proposal!.id))
      }
      await loadData(false)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '生成提案失败')
    } finally {
      setGeneratingKind(null)
    }
  }

  const handleApply = async (proposalId: string): Promise<void> => {
    if (busyProposalId !== null) return
    setBusyProposalId(proposalId)
    try {
      const result = await window.electronAPI.applyProjectMapProposal({ workspaceSlug, proposalId })
      if (result.status === 'applied') {
        toast.success('已批准并更新项目根 AGENTS.md（原文件已备份）')
        onApplied?.()
      } else if (result.status === 'stale') {
        toast.warning(result.message ?? '文件已被修改，提案已标记过期')
      } else {
        toast.error(result.message ?? '应用提案失败')
      }
      await loadData(false)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '应用提案失败')
    } finally {
      setBusyProposalId(null)
    }
  }

  const handleDismiss = async (proposalId: string): Promise<void> => {
    if (busyProposalId !== null) return
    setBusyProposalId(proposalId)
    try {
      await window.electronAPI.dismissProjectMapProposal({ workspaceSlug, proposalId })
      toast.info('已忽略该提案')
      await loadData(false)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '忽略提案失败')
    } finally {
      setBusyProposalId(null)
    }
  }

  const toggleExpand = (proposalId: string): void => {
    setExpandedProposalIds((prev) => {
      const next = new Set(prev)
      if (next.has(proposalId)) next.delete(proposalId)
      else next.add(proposalId)
      return next
    })
  }

  const pendingProposals = React.useMemo(
    () => proposals.filter((p) => p.status === 'pending'),
    [proposals],
  )

  if (loading && !health) {
    return (
      <SettingsCard divided={false}>
        <div className="flex items-center gap-2 p-4 text-xs text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin" />
          正在诊断项目根 AGENTS.md...
        </div>
      </SettingsCard>
    )
  }

  if (!health) {
    return <></>
  }

  const statusMeta = STATUS_META[health.status]
  const hasLegacyBlocks = health.legacyBlocks.hasMemoryBlock || health.legacyBlocks.hasKnowledgeBlock
  const budgetRatio = Math.min(100, Math.round((health.characterCount / Math.max(1, health.budgetChars)) * 100))

  const primaryAction: { kind: ProjectMapProposalKind; label: string } | null =
    health.status === 'unwritable'
      ? null
      : health.status === 'missing' || health.status === 'empty' || health.status === 'too_short'
        ? { kind: 'create', label: '生成起草提案' }
        : health.status === 'over_budget'
          ? { kind: 'slim_down', label: '生成瘦身下沉提案' }
          : { kind: 'refresh', label: '生成复查更新提案' }

  return (
    <SettingsCard divided={false}>
      <div className="flex flex-col gap-3 p-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <FileCode2 className="size-4 shrink-0 text-foreground/70" />
              <span className="text-sm font-medium text-foreground">项目根 AGENTS.md（项目地图）</span>
              <span className={cn('rounded-full px-2 py-0.5 text-[11px] font-medium', statusMeta.className)}>
                {statusMeta.label}
              </span>
              {health.status === 'healthy' && (
                <CheckCircle2 className="size-3.5 text-emerald-600 dark:text-emerald-400" />
              )}
            </div>
            <div className="mt-1 flex items-center gap-1.5 text-[11px] text-muted-foreground">
              <span className="truncate font-mono" title={health.path}>{health.path}</span>
              <button
                type="button"
                onClick={() => window.electronAPI.showItemInFolder(health.path)}
                className="inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                aria-label="打开项目根 AGENTS.md 所在位置"
                title="打开所在位置"
              >
                <FolderOpen className="size-3" />
              </button>
            </div>
            {health.exists && (
              <div className="mt-2 max-w-md">
                <div className="mb-1 flex items-center justify-between text-[11px] text-muted-foreground">
                  <span>净非空白字符（已排除旧注释块）</span>
                  <span className={cn('font-mono', health.status === 'over_budget' && 'font-medium text-destructive')}>
                    {health.characterCount} / {health.budgetChars}
                  </span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                  <div
                    className={cn(
                      'h-full rounded-full transition-all',
                      health.status === 'over_budget'
                        ? 'bg-destructive'
                        : health.status === 'too_short' || health.status === 'review_due'
                          ? 'bg-amber-500'
                          : 'bg-emerald-500',
                    )}
                    style={{ width: `${budgetRatio}%` }}
                  />
                </div>
              </div>
            )}
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="ghost"
              className="h-8 px-2"
              title="重新诊断"
              disabled={generatingKind !== null}
              onClick={() => void loadData(false)}
            >
              <RefreshCw className="size-3.5" />
            </Button>
            {primaryAction && (
              <Button
                size="sm"
                onClick={() => void handleGenerate(primaryAction.kind)}
                disabled={generatingKind !== null}
              >
                {generatingKind === primaryAction.kind
                  ? <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                  : <Sparkles className="mr-1.5 size-3.5" />}
                {generatingKind === primaryAction.kind ? '生成中...' : primaryAction.label}
              </Button>
            )}
          </div>
        </div>

        <div className="text-xs leading-relaxed text-muted-foreground">
          项目根 <span className="font-mono">AGENTS.md</span> 默认只读，所有修改均先生成 Diff 提案，经你批准并自动备份原文件后才原子写入。
        </div>

        {hasLegacyBlocks && (
          <div className="flex flex-col gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-2 text-xs text-amber-800 dark:text-amber-200">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              <span>
                检测到历史版本写入的 Proma 私有注释块（
                {[
                  health.legacyBlocks.hasMemoryBlock ? 'proma:memory' : null,
                  health.legacyBlocks.hasKnowledgeBlock ? 'proma:knowledge-maintenance' : null,
                ].filter(Boolean).join('、')}
                ），建议清理以恢复跨工具可移植性。
              </span>
            </div>
            <Button
              size="sm"
              variant="outline"
              className="h-7 shrink-0 text-xs"
              disabled={generatingKind !== null}
              onClick={() => void handleGenerate('strip_legacy_blocks')}
            >
              {generatingKind === 'strip_legacy_blocks'
                ? <Loader2 className="mr-1 size-3 animate-spin" />
                : <Scissors className="mr-1 size-3" />}
              预览清理旧 Proma 注释块
            </Button>
          </div>
        )}

        {health.legacyOuterAgentsPaths.length > 0 && (
          <div className="flex flex-col gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-2 text-xs text-amber-800 dark:text-amber-200">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              <span>
                发现 Proma 工作区外层存在待合并的旧 AGENTS.md（{health.legacyOuterAgentsPaths.length} 份），批准合并后将可恢复归档至 instruction-archive/。
              </span>
            </div>
            <Button
              size="sm"
              variant="outline"
              className="h-7 shrink-0 text-xs"
              disabled={generatingKind !== null}
              onClick={() => void handleGenerate('migrate_outer_agents')}
            >
              {generatingKind === 'migrate_outer_agents'
                ? <Loader2 className="mr-1 size-3 animate-spin" />
                : <Sparkles className="mr-1 size-3" />}
              生成旧外层规则合并提案
            </Button>
          </div>
        )}

        {health.hasLegacyClaudeMd && (
          <div className="flex flex-col gap-2 rounded-lg border border-border/70 bg-muted/40 p-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="text-xs text-foreground/85">
              项目根存在兼容文件 <span className="font-mono">CLAUDE.md</span> 且尚未建立有效 AGENTS.md；迁移会保留原文件不删除。
            </div>
            <Button
              size="sm"
              variant="outline"
              className="h-7 shrink-0 text-xs"
              disabled={generatingKind !== null}
              onClick={() => void handleGenerate('migrate_claude')}
            >
              {generatingKind === 'migrate_claude'
                ? <Loader2 className="mr-1 size-3 animate-spin" />
                : <Sparkles className="mr-1 size-3" />}
              生成 CLAUDE.md 迁移提案
            </Button>
          </div>
        )}

        {pendingProposals.length > 0 && (
          <div className="flex flex-col gap-2.5 border-t border-border/50 pt-3">
            <div className="text-xs font-semibold text-foreground">
              待审项目地图提案（{pendingProposals.length}）
            </div>
            {pendingProposals.map((proposal) => {
              const expanded = expandedProposalIds.has(proposal.id)
              const diffLines = expanded ? computeLineDiff(proposal.beforeContent, proposal.afterContent) : []
              const isBusy = busyProposalId === proposal.id
              return (
                <div key={proposal.id} className="overflow-hidden rounded-lg border border-border/70 bg-background/80">
                  <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
                    <button
                      type="button"
                      onClick={() => toggleExpand(proposal.id)}
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                    >
                      {expanded
                        ? <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                        : <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />}
                      <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                        {PROPOSAL_KIND_LABELS[proposal.kind]}
                      </span>
                      <span className="truncate text-xs font-medium text-foreground">{proposal.summary}</span>
                    </button>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        size="sm"
                        className="h-7 px-2.5 text-xs"
                        disabled={busyProposalId !== null}
                        onClick={() => void handleApply(proposal.id)}
                      >
                        {isBusy ? <Loader2 className="mr-1 size-3 animate-spin" /> : <Check className="mr-1 size-3" />}
                        批准应用
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 px-2 text-xs"
                        disabled={busyProposalId !== null}
                        onClick={() => void handleDismiss(proposal.id)}
                      >
                        <X className="mr-1 size-3" />
                        忽略
                      </Button>
                    </div>
                  </div>

                  {expanded && (
                    <div className="flex flex-col gap-2 border-t border-border/50 p-3">
                      <div className="overflow-x-auto rounded-md border border-border/60 bg-muted/20 font-mono text-[11px] leading-relaxed">
                        {diffLines.length === 0 ? (
                          <div className="px-3 py-2 text-muted-foreground">正文无行级差异</div>
                        ) : (
                          diffLines.map((line, idx) => (
                            <div
                              key={idx}
                              className={cn(
                                'whitespace-pre-wrap break-all px-2.5 py-0.5',
                                line.kind === 'add' && 'bg-emerald-500/12 text-emerald-800 dark:text-emerald-200',
                                line.kind === 'remove' && 'bg-destructive/12 text-destructive',
                                line.kind === 'ellipsis' && 'bg-muted/50 py-1 text-center text-[10px] text-muted-foreground',
                              )}
                            >
                              {line.kind === 'ellipsis'
                                ? line.text
                                : `${line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' '} ${line.text}`}
                            </div>
                          ))
                        )}
                      </div>

                      {proposal.memoryItems && proposal.memoryItems.length > 0 && (
                        <div className="rounded-md border border-border/60 bg-muted/20 p-2.5">
                          <div className="mb-1.5 text-[11px] font-medium text-foreground">
                            配套下沉到项目记忆的变更（{proposal.memoryItems.length} 项）
                          </div>
                          <div className="space-y-1.5">
                            {proposal.memoryItems.map((item) => (
                              <div key={item.itemId} className="rounded bg-background/80 px-2.5 py-1.5 text-[11px]">
                                <div className="font-mono font-medium text-foreground">{item.target}</div>
                                <div className="mt-0.5 text-muted-foreground">{item.rationale}</div>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </SettingsCard>
  )
}
