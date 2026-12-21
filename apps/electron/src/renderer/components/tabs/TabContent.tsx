/**
 * TabContent — 标签内容渲染器
 *
 * 根据标签类型渲染 AgentView 或预览内容。
 */

import * as React from 'react'
import { useAtomValue } from 'jotai'
import { tabsAtom } from '@/atoms/tab-atoms'
import { lazyNamed } from '@/components/lazy/LazyPanel'
import { TabErrorBoundary } from './TabErrorBoundary'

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

  if (tab.type === 'preview') {
    return (
      <TabErrorBoundary key={tab.id} sessionId={tab.sessionId}>
        <React.Suspense fallback={<TabLoadingSkeleton />}>
          <PreviewTabContent sessionId={tab.sessionId} />
        </React.Suspense>
      </TabErrorBoundary>
    )
  }

  return (
    <TabErrorBoundary key={tab.sessionId} sessionId={tab.sessionId}>
      <React.Suspense fallback={<TabLoadingSkeleton />}>
        <AgentView sessionId={tab.sessionId} />
      </React.Suspense>
    </TabErrorBoundary>
  )
}
