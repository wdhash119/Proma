/**
 * 聚焦已有 Agent Tab，并把输入焦点交给该会话。
 *
 * 仅切换 activeTabId，不重建、关闭或改变预览 Tab / 分屏状态。
 */

import * as React from 'react'
import { useAtomValue, useSetAtom, useStore } from 'jotai'
import {
  agentSessionsAtom,
  agentWorkspacesAtom,
  currentAgentSessionIdAtom,
  currentAgentWorkspaceIdAtom,
  unviewedCompletedSessionIdsAtom,
} from '@/atoms/agent-atoms'
import { activeTabIdAtom, tabsAtom } from '@/atoms/tab-atoms'
import { persistAgentWorkspaceSetting } from '@/lib/agent-workspace-setting'

type FocusAgentSessionInput = (sessionId: string) => boolean

export function useFocusAgentSessionInput(): FocusAgentSessionInput {
  const store = useStore()
  const tabs = useAtomValue(tabsAtom)
  const agentSessions = useAtomValue(agentSessionsAtom)
  const agentWorkspaces = useAtomValue(agentWorkspacesAtom)
  const setActiveTabId = useSetAtom(activeTabIdAtom)
  const setCurrentAgentSessionId = useSetAtom(currentAgentSessionIdAtom)
  const setCurrentAgentWorkspaceId = useSetAtom(currentAgentWorkspaceIdAtom)
  const setUnviewedCompleted = useSetAtom(unviewedCompletedSessionIdsAtom)

  return React.useCallback((sessionId: string): boolean => {
    const agentTab = tabs.find((tab) => tab.type === 'agent' && tab.sessionId === sessionId)
    const focusInput = (): void => {
      window.dispatchEvent(new CustomEvent('proma:focus-input', { detail: { sessionId } }))
    }
    // 右侧选区 / 探索 Agent 没有主 Tab，只聚焦其嵌入输入框，不切换主会话。
    if (!agentTab) {
      requestAnimationFrame(() => requestAnimationFrame(focusInput))
      return true
    }

    setActiveTabId(agentTab.id)
    setCurrentAgentSessionId(sessionId)
    setUnviewedCompleted((prev) => {
      if (!prev.has(sessionId)) return prev
      const next = new Set(prev)
      next.delete(sessionId)
      return next
    })

    const session = agentSessions.find((item) => item.id === sessionId)
    if (session?.workspaceId) {
      setCurrentAgentWorkspaceId(session.workspaceId)
      // 管家工作区不写默认工作区设置，普通项目保持原行为。
      persistAgentWorkspaceSetting(
        session.workspaceId,
        agentWorkspaces,
        (patch) => window.electronAPI.updateSettings(patch),
      )
    }

    // 等待 AgentView 成为当前内容，再复用其既有输入框聚焦事件。
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (store.get(activeTabIdAtom) !== agentTab.id) return
        focusInput()
      })
    })

    return true
  }, [
    agentSessions,
    agentWorkspaces,
    setActiveTabId,
    setCurrentAgentSessionId,
    setCurrentAgentWorkspaceId,
    setUnviewedCompleted,
    store,
    tabs,
  ])
}
