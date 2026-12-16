/**
 * CollaborationBoardBar - 协同模式共享实时看板组件
 *
 * 当会话处于协同模式且协调器/工作 Agent/verifier 创建了看板任务时，
 * 在输入区上方渲染与输入框严格等宽、可折叠的实时看板：
 * - 收起态：紧凑单行摘要，展示进度条、各列任务数与参与角色；
 * - 展开态：支持「看板 / 动态」双视图切换，呈现任务卡、文件归属边界（ownedScope）、具名负责人与 Swarm 公共动态流。
 */

import * as React from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  Clock,
  Eye,
  FileCode2,
  Kanban,
  MessageSquareText,
  ShieldCheck,
  UserCog,
} from 'lucide-react'
import { agentCollaborationBoardsAtom } from '@/atoms/agent-atoms'
import { cn } from '@/lib/utils'
import type {
  CollaborationBoardMessage,
  CollaborationBoardTask,
  CollaborationBoardTaskStatus,
} from '@proma/shared'

interface ColumnMeta {
  status: CollaborationBoardTaskStatus
  label: string
  dotClass: string
  badgeClass: string
  cardAccentClass: string
  icon: React.ComponentType<{ className?: string }>
}

const BOARD_COLUMNS: readonly ColumnMeta[] = [
  {
    status: 'todo',
    label: '待办',
    dotClass: 'bg-muted-foreground/55',
    badgeClass: 'bg-muted/80 text-muted-foreground',
    cardAccentClass: 'border-l-muted-foreground/35',
    icon: Circle,
  },
  {
    status: 'in_progress',
    label: '进行中',
    dotClass: 'bg-sky-500',
    badgeClass: 'bg-sky-500/12 text-sky-600 dark:text-sky-400',
    cardAccentClass: 'border-l-sky-500/70',
    icon: Clock,
  },
  {
    status: 'in_review',
    label: '待验证',
    dotClass: 'bg-amber-500',
    badgeClass: 'bg-amber-500/12 text-amber-600 dark:text-amber-400',
    cardAccentClass: 'border-l-amber-500/75',
    icon: Eye,
  },
  {
    status: 'done',
    label: '已完成',
    dotClass: 'bg-emerald-500',
    badgeClass: 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400',
    cardAccentClass: 'border-l-emerald-500/75',
    icon: CheckCircle2,
  },
  {
    status: 'blocked',
    label: '阻塞',
    dotClass: 'bg-rose-500',
    badgeClass: 'bg-rose-500/12 text-rose-600 dark:text-rose-400',
    cardAccentClass: 'border-l-rose-500/80',
    icon: AlertCircle,
  },
]

function isVerifierAssignee(assignee: string): boolean {
  return assignee.trim().replace(/^@+/, '').toLowerCase().includes('verifier')
}

function isCoordinatorActor(actor: string): boolean {
  return actor.trim().replace(/^@+/, '').toLowerCase() === 'coordinator'
}

function formatMessageTime(ts: number): string {
  const date = new Date(ts)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  const ss = String(date.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

function TaskCard({
  task,
  accentClass,
}: {
  task: CollaborationBoardTask
  accentClass: string
}): React.ReactElement {
  const isVerifier = isVerifierAssignee(task.assignee)
  const displayAssignee = task.assignee.replace(/^@+/, '')
  return (
    <div
      className={cn(
        'rounded-lg border border-border/55 border-l-2 bg-background/90 px-2.5 py-2 shadow-2xs transition-colors hover:border-border/90',
        accentClass,
      )}
    >
      <div className="flex items-start justify-between gap-1.5">
        <span className="text-[11px] font-medium leading-snug text-foreground/90">
          <span className="mr-1 font-mono text-[10px] font-normal text-muted-foreground/65">{task.id}</span>
          {task.title}
        </span>
      </div>
      <div className="mt-1.5 flex flex-wrap items-center gap-1">
        <span
          className={cn(
            'inline-flex max-w-full items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium',
            isVerifier
              ? 'bg-violet-500/12 text-violet-600 dark:text-violet-400'
              : 'bg-muted/80 text-muted-foreground',
          )}
        >
          {isVerifier ? (
            <ShieldCheck className="size-2.5 shrink-0" aria-hidden="true" />
          ) : (
            <UserCog className="size-2.5 shrink-0" aria-hidden="true" />
          )}
          <span className="truncate">@{displayAssignee}</span>
        </span>
        {task.ownedScope ? (
          <span
            title={task.ownedScope}
            className="inline-flex max-w-full items-center gap-0.5 rounded-md bg-muted/50 px-1.5 py-0.5 font-mono text-[9.5px] text-muted-foreground/85"
          >
            <FileCode2 className="size-2.5 shrink-0 opacity-70" aria-hidden="true" />
            <span className="truncate">{task.ownedScope}</span>
          </span>
        ) : null}
      </div>
      {task.notes ? (
        <p className="mt-1.5 line-clamp-2 text-[10px] leading-relaxed text-muted-foreground/80">
          {task.notes}
        </p>
      ) : null}
    </div>
  )
}

const MESSAGE_KIND_META: Record<
  NonNullable<CollaborationBoardMessage['kind']>,
  { label: string; className: string }
> = {
  finding: {
    label: '重要发现',
    className: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
  },
  decision_needed: {
    label: '需决策',
    className: 'bg-rose-500/15 text-rose-700 dark:text-rose-300',
  },
  directive: {
    label: '实时指令',
    className: 'bg-violet-500/15 text-violet-700 dark:text-violet-300',
  },
  status: {
    label: '状态',
    className: 'bg-muted/80 text-muted-foreground',
  },
  info: {
    label: '同步',
    className: 'bg-muted/70 text-muted-foreground',
  },
}

function BoardMessageItem({ message }: { message: CollaborationBoardMessage }): React.ReactElement {
  const isVerifier = isVerifierAssignee(message.author)
  const isCoord = isCoordinatorActor(message.author)
  const authorLabel = message.author.replace(/^@+/, '')
  const kindMeta = message.kind && message.kind !== 'info' && message.kind !== 'status'
    ? MESSAGE_KIND_META[message.kind]
    : null
  return (
    <div className="flex items-start gap-2 rounded-lg border border-border/45 bg-background/80 px-2.5 py-1.5 text-[11px]">
      <span
        className={cn(
          'mt-0.5 inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium',
          isVerifier
            ? 'bg-violet-500/12 text-violet-600 dark:text-violet-400'
            : isCoord
              ? 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
              : 'bg-muted/85 text-muted-foreground',
        )}
      >
        @{authorLabel}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1 text-[10px] text-muted-foreground/75">
          {kindMeta ? (
            <span className={cn('rounded px-1 py-px text-[9.5px] font-medium', kindMeta.className)}>
              {kindMeta.label}
            </span>
          ) : null}
          {message.taskId ? (
            <span className="rounded bg-muted px-1 py-px font-mono text-[9.5px] text-foreground/75">
              {message.taskId}
            </span>
          ) : null}
          {message.mentions && message.mentions.length > 0 ? (
            <span className="truncate text-primary/75">
              → {message.mentions.map((m) => `@${m}`).join(' ')}
            </span>
          ) : null}
          <span className="ml-auto shrink-0 font-mono text-[9.5px] tabular-nums text-muted-foreground/60">
            {formatMessageTime(message.createdAt)}
          </span>
        </div>
        <p className="mt-0.5 whitespace-pre-wrap break-words leading-relaxed text-foreground/85">
          {message.content}
        </p>
      </div>
    </div>
  )
}

interface CollaborationBoardBarProps {
  sessionId: string
}

export function CollaborationBoardBar({ sessionId }: CollaborationBoardBarProps): React.ReactElement | null {
  const boards = useAtomValue(agentCollaborationBoardsAtom)
  const setBoards = useSetAtom(agentCollaborationBoardsAtom)
  const [expanded, setExpanded] = React.useState(true)
  const [activeTab, setActiveTab] = React.useState<'board' | 'feed'>('board')

  // 切会话时拉取一次共享看板快照，确保刷新或切回后立即可见。
  React.useEffect(() => {
    let cancelled = false
    window.electronAPI.getCollaborationBoard(sessionId)
      .then((snapshot) => {
        if (cancelled || !snapshot || snapshot.tasks.length === 0) return
        setBoards((prev) => {
          const existing = prev.get(sessionId)
          if (existing && existing.updatedAt >= snapshot.updatedAt) return prev
          const next = new Map(prev)
          next.set(sessionId, snapshot)
          return next
        })
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [sessionId, setBoards])

  const board = boards.get(sessionId)
  if (!board || board.tasks.length === 0) return null

  const countsByStatus = new Map<CollaborationBoardTaskStatus, CollaborationBoardTask[]>()
  for (const col of BOARD_COLUMNS) countsByStatus.set(col.status, [])
  for (const task of board.tasks) {
    countsByStatus.get(task.status)?.push(task)
  }

  const visibleColumns = BOARD_COLUMNS.filter((col) => {
    if (col.status === 'blocked') {
      return (countsByStatus.get('blocked')?.length ?? 0) > 0
    }
    return true
  })

  const totalCount = board.tasks.length
  const doneCount = countsByStatus.get('done')?.length ?? 0
  const progressPct = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0
  const messages = board.messages ?? []

  return (
    <div className="mx-2.5 mb-2 mt-2 overflow-hidden rounded-[14px] border-[0.5px] border-border/80 bg-background/75 shadow-2xs backdrop-blur-sm md:mx-[18px]">
      {/* 顶部摘要栏：左侧点击展开/折叠，右侧切换看板与动态 */}
      <div className="flex items-center justify-between gap-2 px-3 py-2 transition-colors hover:bg-muted/25">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          <Kanban className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
          <span className="shrink-0 text-xs font-medium text-foreground/90">实时协同看板</span>
          <span className="shrink-0 rounded-full bg-muted/80 px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-muted-foreground">
            {doneCount}/{totalCount}
          </span>
          <span
            className="hidden h-1.5 w-14 shrink-0 overflow-hidden rounded-full bg-muted sm:inline-block"
            aria-hidden="true"
          >
            <span
              className="block h-full rounded-full bg-emerald-500 transition-[width] duration-300"
              style={{ width: `${progressPct}%` }}
            />
          </span>
          <div className="hidden min-w-0 items-center gap-1.5 overflow-hidden md:flex">
            {BOARD_COLUMNS.map((col) => {
              const count = countsByStatus.get(col.status)?.length ?? 0
              if (count === 0) return null
              return (
                <span
                  key={col.status}
                  className={cn(
                    'inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium tabular-nums',
                    col.badgeClass,
                  )}
                >
                  <span className={cn('size-1.5 rounded-full', col.dotClass)} aria-hidden="true" />
                  {col.label} {count}
                </span>
              )
            })}
          </div>
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          {expanded ? (
            <div
              role="tablist"
              aria-label="协同看板视图"
              className="inline-flex items-center rounded-md bg-muted/70 p-0.5"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'board'}
                onClick={() => setActiveTab('board')}
                className={cn(
                  'inline-flex items-center gap-1 rounded-[5px] px-2 py-0.5 text-[10.5px] transition-colors',
                  activeTab === 'board'
                    ? 'bg-background font-medium text-foreground shadow-2xs'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                看板
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'feed'}
                onClick={() => setActiveTab('feed')}
                className={cn(
                  'inline-flex items-center gap-1 rounded-[5px] px-2 py-0.5 text-[10.5px] transition-colors',
                  activeTab === 'feed'
                    ? 'bg-background font-medium text-foreground shadow-2xs'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                <MessageSquareText className="size-2.5 shrink-0" aria-hidden="true" />
                <span>动态</span>
                {messages.length > 0 ? (
                  <span className="tabular-nums opacity-75">{messages.length}</span>
                ) : null}
              </button>
            </div>
          ) : null}
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            aria-label={expanded ? '折叠协同看板' : '展开协同看板'}
            className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"
          >
            {expanded ? (
              <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
            ) : (
              <ChevronUp className="size-3.5 shrink-0" aria-hidden="true" />
            )}
          </button>
        </div>
      </div>

      {/* 展开态：看板 / 动态 双视图 */}
      {expanded ? (
        <div className="border-t border-border/50 bg-muted/15 px-2.5 py-2.5">
          {activeTab === 'board' ? (
            <div
              className={cn(
                'grid gap-2 overflow-x-auto',
                visibleColumns.length === 5
                  ? 'grid-cols-2 md:grid-cols-5'
                  : 'grid-cols-2 md:grid-cols-4',
              )}
            >
              {visibleColumns.map((col) => {
                const tasks = countsByStatus.get(col.status) ?? []
                const Icon = col.icon
                return (
                  <div
                    key={col.status}
                    className="flex min-w-0 flex-col gap-1.5 rounded-[10px] border border-border/40 bg-muted/25 p-2"
                  >
                    <div className="flex items-center justify-between gap-1 px-0.5">
                      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
                        <Icon className="size-3 shrink-0" aria-hidden="true" />
                        {col.label}
                      </span>
                      <span className="rounded-full bg-background/70 px-1.5 py-px text-[10px] tabular-nums text-muted-foreground/75">
                        {tasks.length}
                      </span>
                    </div>
                    <div className="flex max-h-44 flex-col gap-1.5 overflow-y-auto scrollbar-thin">
                      {tasks.length === 0 ? (
                        <div className="rounded-md border border-dashed border-border/45 px-2 py-2.5 text-center text-[10px] text-muted-foreground/45">
                          暂无任务
                        </div>
                      ) : (
                        tasks.map((task) => (
                          <TaskCard key={task.id} task={task} accentClass={col.cardAccentClass} />
                        ))
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          ) : (
            <div className="flex max-h-48 flex-col gap-1.5 overflow-y-auto scrollbar-thin">
              {messages.length === 0 ? (
                <div className="rounded-lg border border-dashed border-border/45 px-3 py-4 text-center text-[11px] text-muted-foreground/55">
                  暂无看板动态，成员发布简报、进展或审查意见后会在此按时间顺序呈现
                </div>
              ) : (
                [...messages].reverse().map((msg) => <BoardMessageItem key={msg.id} message={msg} />)
              )}
            </div>
          )}
        </div>
      ) : null}
    </div>
  )
}
