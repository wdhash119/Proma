/**
 * SessionMiniMapHover — 会话悬浮预览的纯 React 状态 hook
 *
 * 与 SessionMiniMapPopover 组件分离：侧栏/搜索只需要悬停状态，不必为此静态引入
 * react-markdown 渲染链。Popover 组件本身改为按需懒加载。
 */

import * as React from 'react'

export type SessionMiniMapType = 'agent'

export interface UseSessionMiniMapHoverReturn {
  anchorRef: React.MutableRefObject<HTMLElement | null>
  setAnchorRef: (node: HTMLElement | null) => void
  isOpen: boolean
  isLeaving: boolean
  handleMouseEnter: () => void
  handleMouseLeave: () => void
  handlePanelMouseEnter: () => void
  handlePanelMouseLeave: () => void
  closeNow: () => void
}

export function useSessionMiniMapHover(delayMs = 600, disabled = false): UseSessionMiniMapHoverReturn {
  const anchorRef = React.useRef<HTMLElement | null>(null)
  const [isOpen, setIsOpen] = React.useState(false)
  const [isLeaving, setIsLeaving] = React.useState(false)
  const enterTimerRef = React.useRef<ReturnType<typeof setTimeout>>()
  const leaveTimerRef = React.useRef<ReturnType<typeof setTimeout>>()
  const fadeTimerRef = React.useRef<ReturnType<typeof setTimeout>>()

  React.useEffect(() => {
    return () => {
      if (enterTimerRef.current) clearTimeout(enterTimerRef.current)
      if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current)
      if (fadeTimerRef.current) clearTimeout(fadeTimerRef.current)
    }
  }, [])

  React.useEffect(() => {
    if (!disabled) return
    if (enterTimerRef.current) clearTimeout(enterTimerRef.current)
    if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current)
    if (fadeTimerRef.current) clearTimeout(fadeTimerRef.current)
    setIsOpen(false)
    setIsLeaving(false)
  }, [disabled])

  const setAnchorRef = React.useCallback((node: HTMLElement | null): void => {
    anchorRef.current = node
  }, [])

  const closeNow = React.useCallback((): void => {
    if (enterTimerRef.current) clearTimeout(enterTimerRef.current)
    if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current)
    if (fadeTimerRef.current) clearTimeout(fadeTimerRef.current)
    setIsOpen(false)
    setIsLeaving(false)
  }, [])

  const handleMouseEnter = React.useCallback((): void => {
    if (disabled) return
    if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current)
    if (fadeTimerRef.current) clearTimeout(fadeTimerRef.current)
    setIsLeaving(false)
    if (isOpen) return
    if (enterTimerRef.current) clearTimeout(enterTimerRef.current)
    enterTimerRef.current = setTimeout(() => setIsOpen(true), delayMs)
  }, [delayMs, disabled, isOpen])

  const closeWithDelay = React.useCallback((): void => {
    if (enterTimerRef.current) clearTimeout(enterTimerRef.current)
    leaveTimerRef.current = setTimeout(() => {
      setIsLeaving(true)
      fadeTimerRef.current = setTimeout(() => {
        setIsOpen(false)
        setIsLeaving(false)
      }, 90)
    }, 160)
  }, [])

  const handlePanelMouseEnter = React.useCallback((): void => {
    if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current)
    if (fadeTimerRef.current) clearTimeout(fadeTimerRef.current)
    setIsLeaving(false)
  }, [])

  return {
    anchorRef,
    setAnchorRef,
    isOpen,
    isLeaving,
    handleMouseEnter,
    handleMouseLeave: closeWithDelay,
    handlePanelMouseEnter,
    handlePanelMouseLeave: closeWithDelay,
    closeNow,
  }
}
