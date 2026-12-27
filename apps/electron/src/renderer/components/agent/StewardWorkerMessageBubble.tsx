/**
 * StewardWorkerMessageBubble — 智能会话群聊中的独立 Worker 发言者气泡。
 *
 * 渲染 subtype === 'steward_worker_message' 的系统消息：
 * 头部展示项目、会话、执行模式、消息状态、耗时与时间；
 * 正文用 MessageResponse 渲染完整 Markdown（超长默认收起）；
 * 操作栏支持打开原会话、回复对应派出会话与复制正文。
 */

import * as React from 'react'
import { useStore } from 'jotai'
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  ExternalLink,
  FolderKanban,
  Lightbulb,
  MessageCircle,
  MessageSquareText,
} from 'lucide-react'
import type {
  AgentExecutionMode,
  SDKSystemMessage,
  StewardWorkerMessageKind,
  StewardWorkerMessagePayload,
} from '@proma/shared'
import {
  Message,
  MessageHeader,
  MessageContent,
  MessageActions,
  MessageAction,
  MessageResponse,
} from '@/components/ai-elements/message'
import { CopyButton } from '@/components/ui/copy-button'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'
import { formatMessageTime } from '@/lib/format-message-time'
import { getModelLogo } from '@/lib/model-logo'
import { tabsAtom, activeTabIdAtom, openTab } from '@/atoms/tab-atoms'
import { currentAgentSessionIdAtom, currentAgentWorkspaceIdAtom } from '@/atoms/agent-atoms'

/** 正文超过该字符数时默认收起，点击展开全文。 */
const LONG_BODY_PREVIEW_CHARS = 1_200

interface KindMeta {
  label: string
  badgeClass: string
  icon: React.ComponentType<{ className?: string }>
}

const KIND_META: Record<StewardWorkerMessageKind, KindMeta> = {
  result: {
    label: '已完成',
    badgeClass: 'border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
    icon: CheckCircle2,
  },
  error: {
    label: '执行失败',
    badgeClass: 'border-destructive/25 bg-destructive/10 text-destructive',
    icon: AlertTriangle,
  },
  progress: {
    label: '阶段进展',
    badgeClass: 'border-sky-500/25 bg-sky-500/10 text-sky-700 dark:text-sky-300',
    icon: Activity,
  },
  finding: {
    label: '发现',
    badgeClass: 'border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300',
    icon: Lightbulb,
  },
  question: {
    label: '提问',
    badgeClass: 'border-violet-500/25 bg-violet-500/10 text-violet-700 dark:text-violet-300',
    icon: MessageCircle,
  },
  blocked_question: {
    label: '等待回答',
    badgeClass: 'border-orange-500/25 bg-orange-500/10 text-orange-700 dark:text-orange-300',
    icon: MessageCircle,
  },
}

const EXECUTION_MODE_META: Partial<Record<AgentExecutionMode, { label: string; className: string }>> = {
  delegation: { label: '委派', className: 'border-indigo-500/25 text-indigo-600 dark:text-indigo-400' },
  collaboration: { label: '协同', className: 'border-emerald-500/25 text-emerald-600 dark:text-emerald-400' },
  deep_research: { label: '深研', className: 'border-rose-500/25 text-rose-600 dark:text-rose-400' },
}

function formatElapsed(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return undefined
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const rem = seconds % 60
  return rem > 0 ? `${minutes}m${rem}s` : `${minutes}m`
}

interface StewardWorkerMessageBubbleProps {
  message: SDKSystemMessage
  onReply?: (worker: StewardWorkerMessagePayload) => void
}

export function StewardWorkerMessageBubble({
  message,
  onReply,
}: StewardWorkerMessageBubbleProps): React.ReactElement | null {
  const store = useStore()
  const [expanded, setExpanded] = React.useState(false)
  const payload = message.stewardWorker
  if (!payload) return null

  const kindMeta = KIND_META[payload.messageKind] ?? KIND_META.progress
  const KindIcon = kindMeta.icon
  const modeMeta = payload.executionMode && payload.executionMode !== 'standard'
    ? EXECUTION_MODE_META[payload.executionMode]
    : undefined
  const elapsedText = formatElapsed(payload.elapsedMs)
  const rawCreatedAt = (message as unknown as Record<string, unknown>)._createdAt
  const createdAt = typeof rawCreatedAt === 'number' && Number.isFinite(rawCreatedAt) ? rawCreatedAt : Date.now()
  const bodySource = typeof message.message === 'string' && message.message.length > 0
    ? message.message
    : (payload.summary ?? '')
  const isLongBody = bodySource.length > LONG_BODY_PREVIEW_CHARS
  const displayedBody = isLongBody && !expanded
    ? `${bodySource.slice(0, LONG_BODY_PREVIEW_CHARS)}…`
    : bodySource

  const openWorkerSession = (): void => {
    const tabs = store.get(tabsAtom)
    const result = openTab(tabs, {
      type: 'agent',
      sessionId: payload.sessionId,
      title: payload.sessionTitle,
    })
    store.set(tabsAtom, result.tabs)
    store.set(activeTabIdAtom, result.activeTabId)
    store.set(currentAgentSessionIdAtom, payload.sessionId)
    store.set(currentAgentWorkspaceIdAtom, payload.workspaceId)
  }

  // 项目标识为主头像；有执行模型时在右下角叠加小徽标，保留「谁在说话」的项目归属感。
  const logoNode = (
    <div className="relative size-full">
      <div className="flex size-full items-center justify-center rounded-[25%] bg-primary/10">
        <FolderKanban className="size-[18px] text-primary" aria-hidden="true" />
      </div>
      {payload.modelId ? (
        <span className="absolute -bottom-0.5 -right-0.5 flex size-4 items-center justify-center overflow-hidden rounded-full border border-background bg-background shadow-2xs">
          <img
            src={getModelLogo(payload.modelId)}
            alt=""
            className="size-3 rounded-full object-contain"
          />
        </span>
      ) : null}
    </div>
  )

  return (
    <div className="pl-2 pr-1">
      <Message from="assistant" className="!px-0">
        <MessageHeader logo={logoNode} className="!mb-1.5 !pl-2">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="inline-flex min-w-0 items-center gap-1.5 text-sm font-semibold text-foreground/85">
                <span className="truncate">{payload.workspaceName}</span>
                <span className="text-muted-foreground/40" aria-hidden="true">·</span>
                <span className="truncate font-medium text-foreground/70">{payload.sessionTitle}</span>
              </span>
              {modeMeta ? (
                <Badge
                  variant="outline"
                  className={cn('h-5 px-1.5 py-0 text-[10px] font-medium', modeMeta.className)}
                >
                  {modeMeta.label}
                </Badge>
              ) : null}
              <Badge
                variant="outline"
                className={cn('h-5 gap-1 px-1.5 py-0 text-[10px] font-medium', kindMeta.badgeClass)}
              >
                <KindIcon className="size-2.5" aria-hidden="true" />
                {kindMeta.label}
              </Badge>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-2 text-[10px] text-muted-foreground/60">
              {payload.modelId ? <span className="truncate">模型 {payload.modelId}</span> : null}
              {elapsedText ? (
                <span className="inline-flex items-center gap-1">
                  <Clock className="size-2.5" aria-hidden="true" />
                  耗时 {elapsedText}
                </span>
              ) : null}
              <span>{formatMessageTime(createdAt)}</span>
            </div>
          </div>
        </MessageHeader>

        <MessageContent className="!mt-0">
          <div className="rounded-xl border border-border/60 bg-muted/25 px-3.5 py-2.5 shadow-2xs">
            <MessageResponse className="text-sm leading-relaxed">{displayedBody}</MessageResponse>
            {isLongBody ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="mt-1 h-6 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
                onClick={() => setExpanded((value) => !value)}
              >
                {expanded
                  ? <><ChevronUp className="mr-1 size-3" aria-hidden="true" />收起</>
                  : <><ChevronDown className="mr-1 size-3" aria-hidden="true" />展开全文</>}
              </Button>
            ) : null}
            {payload.truncated === true ? (
              <p className="mt-1.5 text-[11px] text-muted-foreground/70">
                原消息过长已截断{typeof payload.originalChars === 'number' ? `（原始 ${payload.originalChars} 字符）` : ''}，可点击「打开会话」查看完整记录。
              </p>
            ) : null}
          </div>
        </MessageContent>

        <MessageActions className="mt-0.5 pl-[46px]">
          <MessageAction tooltip="打开会话" label="打开会话" onClick={openWorkerSession}>
            <ExternalLink className="size-3.5" />
          </MessageAction>
          {onReply ? (
            <MessageAction tooltip="回复此会话" label="回复此会话" onClick={() => onReply(payload)}>
              <MessageSquareText className="size-3.5" />
            </MessageAction>
          ) : null}
          <CopyButton content={bodySource} />
        </MessageActions>
      </Message>
    </div>
  )
}
