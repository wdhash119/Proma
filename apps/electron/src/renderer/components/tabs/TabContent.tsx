/**
 * TabContent — 标签内容渲染器
 *
 * 根据标签类型渲染 AgentView 或预览内容。
 * 会话标签通过 keep-alive 宿主保留最近 K 个 AgentView 实例，切回最近会话时只切换显隐、不卸载重建。
 */

import * as React from 'react'
import { useAtomValue } from 'jotai'
import { tabsAtom } from '@/atoms/tab-atoms'
import { agentSessionIdsAtom } from '@/atoms/agent-atoms'
import { lazyNamed } from '@/components/lazy/LazyPanel'
import {
  AGENT_VIEW_KEEP_ALIVE_LIMIT,
  activateAgentKeepAliveSession,
  createAgentKeepAliveState,
  deriveAgentKeepAliveState,
  type AgentKeepAliveState,
} from '@/lib/agent-keep-alive'
import { TabErrorBoundary } from './TabErrorBoundary'

export { AGENT_VIEW_KEEP_ALIVE_LIMIT }

// 首屏只保留标签壳；AgentView / 预览内容在对应标签激活时按需加载。
const AgentView = lazyNamed(() => import('@/components/agent/AgentView'), 'AgentView')
const PreviewTabContent = lazyNamed(() => import('@/components/diff/PreviewTabContent'), 'PreviewTabContent')

/** 标签内容加载骨架：只占位，不聚焦。 */
function TabLoadingSkeleton(): React.ReactElement {
  return <div className="h-full w-full flex-1" aria-busy="true" />
}

interface TabContentProps {
  tabId: string
}

interface AgentKeepAliveSlotProps {
  sessionId: string
  /** 是否为当前可见会话；false 时实例保留挂载但隐藏且完全不可交互 */
  active: boolean
}

/**
 * 单个保活槽位。
 *
 * 隐藏方式刻意不使用 display:none：槽位始终保持铺满宿主的真实尺寸（absolute inset-0），
 * 隐藏只靠 visibility:hidden + pointer-events:none + inert + aria-hidden，
 * 这样隐藏实例上的 ResizeObserver / StickToBottom / ScrollMinimap 观察到的仍是有效几何，
 * 切回时不会因尺寸从 0 恢复而抖动，滚动位置与输入内容也随 DOM 原样保留。
 */
export function AgentKeepAliveSlot({ sessionId, active }: AgentKeepAliveSlotProps): React.ReactElement {
  const slotRef = React.useRef<HTMLDivElement>(null)

  React.useLayoutEffect(() => {
    const node = slotRef.current
    if (!node) return
    // React 18 的 JSX 类型不认识 inert，直接写原生属性：隐藏实例不可聚焦、不可点击、不进入可访问性树。
    node.toggleAttribute('inert', !active)
    if (!active) {
      // 隐藏前把槽位内仍持有的焦点移出，避免在包含焦点节点时设置 aria-hidden。
      const focused = document.activeElement as HTMLElement | null
      if (focused && node.contains(focused)) focused.blur()
    }
  }, [active])

  return (
    <div
      ref={slotRef}
      className={active ? 'absolute inset-0 z-10 flex min-h-0 flex-col' : 'absolute inset-0 z-0 flex min-h-0 flex-col'}
      data-agent-keep-alive-slot={sessionId}
      data-agent-keep-alive-active={active ? 'true' : 'false'}
      aria-hidden={active ? undefined : true}
      style={active ? undefined : { visibility: 'hidden', pointerEvents: 'none', contain: 'layout style paint' }}
    >
      <TabErrorBoundary key={sessionId} sessionId={sessionId}>
        <React.Suspense fallback={<TabLoadingSkeleton />}>
          <AgentView sessionId={sessionId} active={active} />
        </React.Suspense>
      </TabErrorBoundary>
    </div>
  )
}

interface AgentKeepAliveHostProps {
  activeSessionId: string | null
}

/**
 * 会话主视图保活宿主：保留最近激活的至多 K 个会话 AgentView 实例。
 *
 * 新激活/淘汰在当前渲染帧同步派生（不必等 effect 再刷新一帧）；
 * 渲染顺序沿用状态里的稳定槽位顺序，key=sessionId，激活切换不会让已有槽位移动或重建。
 * 切到文件预览 Tab 时传入 activeSessionId=null，保留后台保活池而不销毁重建。
 * 宿主随 conversations 视图卸载，离开该视图时不保留任何后台实例。
 */
function AgentKeepAliveHost({ activeSessionId }: AgentKeepAliveHostProps): React.ReactElement {
  const knownSessionIds = useAtomValue(agentSessionIdsAtom)
  const [retained, setRetained] = React.useState<AgentKeepAliveState>(() => (
    activeSessionId
      ? activateAgentKeepAliveSession(createAgentKeepAliveState(), activeSessionId, AGENT_VIEW_KEEP_ALIVE_LIMIT)
      : createAgentKeepAliveState()
  ))

  const nextRetained = React.useMemo(
    () => deriveAgentKeepAliveState(retained, activeSessionId, knownSessionIds, AGENT_VIEW_KEEP_ALIVE_LIMIT),
    [retained, activeSessionId, knownSessionIds],
  )

  // 派生结果在本次渲染已生效，这里只把它提交回状态，供下一次会话切换在此基础上推导。
  React.useEffect(() => {
    if (nextRetained !== retained) setRetained(nextRetained)
  }, [nextRetained, retained])

  return (
    <div
      className="relative flex h-full min-h-0 w-full flex-col"
      data-agent-keep-alive-host=""
      data-agent-keep-alive-limit={AGENT_VIEW_KEEP_ALIVE_LIMIT}
    >
      {nextRetained.mounted.map((sessionId) => (
        <AgentKeepAliveSlot
          key={sessionId}
          sessionId={sessionId}
          active={sessionId === nextRetained.activeSessionId}
        />
      ))}
    </div>
  )
}

export function TabContent({ tabId }: TabContentProps): React.ReactElement {
  const tabs = useAtomValue(tabsAtom)
  const tab = tabs.find((t) => t.id === tabId)

  // [FLASH-DEBUG] 监控 tab 查找失败（说明 tabId 指向了不存在的标签）
  React.useEffect(() => {
    if (!tab) {
      console.warn(`[FLASH-DEBUG] TabContent: tab not found for tabId="${tabId}"`, { tabIds: tabs.map(t => t.id) })
    }
  }, [tab, tabId, tabs])

  if (!tab) {
    return (
      <div className="flex items-center justify-center h-full text-muted-foreground text-sm">
        标签页不存在
      </div>
    )
  }

  const isPreview = tab.type === 'preview'
  return (
    <div className="relative flex h-full min-h-0 w-full flex-col">
      <AgentKeepAliveHost activeSessionId={isPreview ? null : tab.sessionId} />
      {isPreview && (
        <div className="absolute inset-0 z-20 flex min-h-0 flex-col bg-background">
          <TabErrorBoundary key={tab.id} sessionId={tab.sessionId}>
            <React.Suspense fallback={<TabLoadingSkeleton />}>
              <PreviewTabContent sessionId={tab.sessionId} />
            </React.Suspense>
          </TabErrorBoundary>
        </div>
      )}
    </div>
  )
}
