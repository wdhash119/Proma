/**
 * useOpenSession — 统一的"打开/聚焦会话 Tab"操作
 *
 * 封装 openTab + setTabs + setActiveTabId + setCurrentAgentSessionId，
 * 确保所有打开会话的入口都能正确同步当前会话。
 */

import * as React from 'react'
import { useAtom, useAtomValue, useSetAtom, useStore } from 'jotai'
import {
  tabsAtom,
  activeTabIdAtom,
  openTab,
  buildOpenTabRestore,
  sessionViewStateMapAtom,
  type TabType,
} from '@/atoms/tab-atoms'
import { previewFileMapAtom } from '@/atoms/preview-atoms'
import { activeViewAtom } from '@/atoms/active-view'
import { automationFormAtom } from '@/atoms/automation-atoms'
import {
  currentAgentSessionIdAtom,
  agentSessionsAtom,
  agentWorkspacesAtom,
  currentAgentWorkspaceIdAtom,
  unviewedCompletedSessionIdsAtom,
} from '@/atoms/agent-atoms'
import {
  channelFormDirtyAtom,
  memoryPageDirtyAtom,
  settingsOpenAtom,
  settingsPendingSessionNavigationAtom,
} from '@/atoms/settings-tab'
import { persistAgentWorkspaceSetting } from '@/lib/agent-workspace-setting'
import { pendingScrollToMessageAtom } from '@/atoms/search-atoms'
import { createPendingScrollToMessage } from '@/lib/search-jump-target'

interface OpenSessionOptions {
  bypassSettingsGuard?: boolean
  /** 仅在导航实际执行后调用；设置 Guard 取消时不会调用。 */
  onOpened?: () => void
  /** 打开会话后需要滚动并高亮的目标消息 ID（仅 Agent 会话生效） */
  targetMessageId?: string
  /** 原搜索词（随跳转目标记录） */
  targetQuery?: string
}

type OpenSessionFn = (type: TabType, sessionId: string, title: string, options?: OpenSessionOptions) => void

export function useOpenSession(): OpenSessionFn {
  const store = useStore()
  const [tabs, setTabs] = useAtom(tabsAtom)
  const setActiveTabId = useSetAtom(activeTabIdAtom)
  const setActiveView = useSetAtom(activeViewAtom)
  const setAutomationForm = useSetAtom(automationFormAtom)
  const setCurrentAgentSessionId = useSetAtom(currentAgentSessionIdAtom)
  const agentSessions = useAtomValue(agentSessionsAtom)
  const agentWorkspaces = useAtomValue(agentWorkspacesAtom)
  const setCurrentAgentWorkspaceId = useSetAtom(currentAgentWorkspaceIdAtom)
  const setUnviewedCompleted = useSetAtom(unviewedCompletedSessionIdsAtom)
  const settingsOpen = useAtomValue(settingsOpenAtom)
  const channelFormDirty = useAtomValue(channelFormDirtyAtom)
  const memoryPageDirty = useAtomValue(memoryPageDirtyAtom)
  const setSettingsOpen = useSetAtom(settingsOpenAtom)
  const setPendingSessionNavigation = useSetAtom(settingsPendingSessionNavigationAtom)
  const setPendingScrollToMessage = useSetAtom(pendingScrollToMessageAtom)

  return React.useCallback(
    (type: TabType, sessionId: string, title: string, options?: OpenSessionOptions): void => {
      const targetMessageId = type === 'agent' ? options?.targetMessageId : undefined
      const pendingTarget = targetMessageId
        ? createPendingScrollToMessage(sessionId, targetMessageId, options?.targetQuery)
        : null
      if (!options?.bypassSettingsGuard && settingsOpen && (channelFormDirty || memoryPageDirty)) {
        setPendingSessionNavigation({
          type,
          sessionId,
          title,
          onOpened: () => {
            if (pendingTarget) setPendingScrollToMessage(pendingTarget)
            options?.onOpened?.()
          },
        })
        return
      }
      setSettingsOpen(false)

      // 切回 agent 会话时，若该会话上次开着预览 Tab 则一并重建并回到上次视图
      const restore = type === 'agent'
        ? buildOpenTabRestore(
            sessionId,
            store.get(sessionViewStateMapAtom),
            store.get(previewFileMapAtom),
          )
        : undefined
      const result = openTab(tabs, { type, sessionId, title }, restore)
      setTabs(result.tabs)
      setActiveTabId(result.activeTabId)
      setAutomationForm({ open: false, draft: null })
      setActiveView('conversations')

      if (type === 'agent' || type === 'preview') {
        setCurrentAgentSessionId(sessionId)

        // 用户打开查看后只清除未读角标；是否完成由用户通过对勾确认。
        setUnviewedCompleted((prev) => {
          if (!prev.has(sessionId)) return prev
          const next = new Set(prev)
          next.delete(sessionId)
          return next
        })

        // 同步 workspaceId，确保与 TabBar 切换行为一致；管家工作区不写默认设置。
        const session = agentSessions.find((s) => s.id === sessionId)
        if (session?.workspaceId) {
          // 目标工作区未变化时不重复触发 updateSettings 写盘（每次切换会话都落盘无意义）。
          const workspaceChanged = store.get(currentAgentWorkspaceIdAtom) !== session.workspaceId
          setCurrentAgentWorkspaceId(session.workspaceId)
          if (workspaceChanged) {
            persistAgentWorkspaceSetting(
              session.workspaceId,
              agentWorkspaces,
              (patch) => window.electronAPI.updateSettings(patch),
            )
          }
        }
      }

      if (pendingTarget) setPendingScrollToMessage(pendingTarget)
      options?.onOpened?.()
    },
    [tabs, setTabs, setActiveTabId, setAutomationForm, setActiveView, setCurrentAgentSessionId, agentSessions, agentWorkspaces, setCurrentAgentWorkspaceId, setUnviewedCompleted, settingsOpen, channelFormDirty, memoryPageDirty, setSettingsOpen, setPendingSessionNavigation, setPendingScrollToMessage],
  )
}
