/**
 * CollaborationBoardBar - 协作模式共享实时看板组件
 *
 * 当会话处于协作模式且协调器/工作 Agent/verifier 创建了看板任务时，
 * 在输入区上方渲染可折叠的实时看板：
 * - 收起态：紧凑单行摘要，展示各列任务数与参与角色；
 * - 展开态：按状态分列展示任务卡、具名负责人（worker / verifier）与最新核验备注。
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
  Kanban,
  ShieldCheck,
  UserCog,
} from 'lucide-react'
import { agentCollaborationBoardsAtom } from '@/atoms/agent-atoms'
import { cn } from '@/lib/utils'
import type { CollaborationBoardTask, CollaborationBoardTaskStatus } from '@proma/shared'

interface ColumnMeta {
  status: CollaborationBoardTaskStatus
  label: string
  dotClass: string
  badgeClass: string
  icon: React.ComponentType<{ className?: string }>
}

const BOARD_COLUMNS: readonly ColumnMeta[] = [
  {
    status: 'todo',
    label: '待办',
    dotClass: 'bg-muted-foreground/60',
    badgeClass: 'bg-muted text-muted-foreground',
    icon: Circle,
  },
  {
    status: 'in_progress',
    label: '进行中',
    dotClass: 'bg-sky-500',
    badgeClass: 'bg-sky-500/12 text-sky-600 dark:text-sky-400',
    icon: Clock,
  },
  {
    status: 'in_review',
    label: '待验证',
    dotClass: 'bg-amber-500',
    badgeClass: 'bg-amber-500/12 text-amber-600 dark:text-amber-400',
    icon: Eye,
  },
  {
    status: 'done',
    label: '已完成',
    dotClass: 'bg-emerald-500',
    badgeClass: 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400',
    icon: CheckCircle2,
  },
  {
    status: 'blocked',
    label: '阻塞',
    dotClass: 'bg-rose-500',
    badgeClass: 'bg-rose-500/12 text-rose-600 dark:text-rose-400',
    icon: AlertCircle,
  },
]

function isVerifierAssignee(assignee: string): boolean {
  return assignee.trim().toLowerCase().includes('verifier')
}

function TaskCard({ task }: { task: CollaborationBoardTask }): React.ReactElement {
  const isVerifier = isVerifierAssignee(task.assignee)
  return (
    <div className="rounded-lg border border-border/60 bg-background/80 px-2.5 py-2 shadow-2xs transition-colors hover:border-border">
      <div className="flex items-start justify-between gap-1.5">
        <span className="text-[11px] font-medium leading-snug text-foreground/90">
          <span className="mr-1 font-mono text-[10px] text-muted-foreground/70">{task.id}</span>
          {task.title}
        </span>
      </div>
      <div className="mt-1.5 flex items-center justify-between gap-1.5">
        <span
          className={cn(
            'inline-flex max-w-full items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium',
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
          <span className="truncate">{task.assignee}</span>
        </span>
      </div>
      {task.notes ? (
        <p className="mt-1.5 line-clamp-2 text-[10px] leading-relaxed text-muted-foreground/80">
          {task.notes}
        </p>
      ) : null}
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

  return (
    <div className="mx-3 mt-2.5 overflow-hidden rounded-xl border border-border/60 bg-muted/25">
      {/* 顶部摘要栏：点击展开/折叠 */}
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left transition-colors hover:bg-muted/40"
      >
        <div className="flex min-w-0 items-center gap-2">
          <Kanban className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
          <span className="text-xs font-medium text-foreground/90">实时协作看板</span>
          <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-muted-foreground">
            {doneCount}/{totalCount}
          </span>
          <div className="hidden items-center gap-1.5 sm:flex">
            {BOARD_COLUMNS.map((col) => {
              const count = countsByStatus.get(col.status)?.length ?? 0
              if (count === 0) return null
              return (
                <span
                  key={col.status}
                  className={cn(
                    'inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium tabular-nums',
                    col.badgeClass,
                  )}
                >
                  <span className={cn('size-1.5 rounded-full', col.dotClass)} aria-hidden="true" />
                  {col.label} {count}
                </span>
              )
            })}
          </div>
        </div>
        {expanded ? (
          <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        ) : (
          <ChevronUp className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        )}
      </button>

      {/* 展开态：多列实时看板 */}
      {expanded ? (
        <div className="border-t border-border/50 px-2.5 py-2.5">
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
                  className="flex min-w-0 flex-col gap-1.5 rounded-lg bg-muted/35 p-2"
                >
                  <div className="flex items-center justify-between gap-1 px-0.5">
                    <span className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
                      <Icon className="size-3 shrink-0" aria-hidden="true" />
                      {col.label}
                    </span>
                    <span className="text-[10px] tabular-nums text-muted-foreground/70">
                      {tasks.length}
                    </span>
                  </div>
                  <div className="flex max-h-44 flex-col gap-1.5 overflow-y-auto scrollbar-thin">
                    {tasks.length === 0 ? (
                      <div className="rounded-md border border-dashed border-border/40 px-2 py-2 text-center text-[10px] text-muted-foreground/50">
                        暂无任务
                      </div>
                    ) : (
                      tasks.map((task) => <TaskCard key={task.id} task={task} />)
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      ) : null}
    </div>
  )
}
