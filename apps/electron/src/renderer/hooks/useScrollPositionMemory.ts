/**
 * 滚动位置记忆 — 切换对话/会话时保存并恢复滚动位置
 *
 * 解决切换对话时 StickToBottom 的 spring 动画导致的卡顿和眩晕问题。
 *
 * 原理：
 * - scroll 事件持续保存 distanceFromBottom 到模块级 Map
 * - 切换对话时 ready=false → Conversation 的 resize 切为 "instant"（消除动画）
 * - ready=true 时：有保存位置 → stopScroll() + 设置 scrollTop；无保存 → scrollToBottom("instant")
 * - stopScroll() 让 StickToBottom 内部 isAtBottom=false，ResizeObserver 不再争抢滚动
 *
 * 配合 Conversation 的 resize prop 动态切换：
 *   <Conversation resize={ready ? "smooth" : "instant"}>
 */

import { useEffect, useLayoutEffect, useRef } from 'react'
import { useStickToBottomContext } from 'use-stick-to-bottom'
import { useConversationFollow } from '@/components/ai-elements/conversation-follow'

/** 模块级缓存：对话/会话 ID → 距底部像素距离 */
const scrollPositionCache = new Map<string, number>()

/**
 * ScrollPositionManager — 放在 Conversation（StickToBottom）内部
 */
export function ScrollPositionManager({ id, ready }: { id: string; ready: boolean }): null {
  const { scrollRef, stopScroll, scrollToBottom } = useStickToBottomContext()
  const follow = useConversationFollow()
  const restoredRef = useRef(false)
  const prevIdRef = useRef(id)

  // 持续保存滚动位置（距底部距离）
  // 关键：仅在恢复完成后才注册监听，防止初始化/恢复前的自动滚动污染缓存
  useEffect(() => {
    const el = scrollRef.current
    if (!el || !restoredRef.current) return

    const savePosition = (): void => {
      const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
      scrollPositionCache.set(id, distanceFromBottom)
    }

    el.addEventListener('scroll', savePosition, { passive: true })
    return () => el.removeEventListener('scroll', savePosition)
  }, [scrollRef, id, ready])  // ready 作为依赖：确保 ready->true 后重新运行

  // ready 后恢复位置 — useLayoutEffect 在浏览器绘制前执行，配合 opacity=0 无闪烁
  useLayoutEffect(() => {
    if (id !== prevIdRef.current) {
      prevIdRef.current = id
      restoredRef.current = false
    }
    if (!ready || restoredRef.current) return
    restoredRef.current = true

    const el = scrollRef.current
    if (!el) return

    const savedDistance = scrollPositionCache.get(id)
    if (savedDistance != null && savedDistance > 5) {
      // 有保存的非底部位置：同步通知应用层与库脱离跟随，防止 ResizeObserver 拽回底部
      follow?.detach()
      stopScroll()
      const targetScrollTop = el.scrollHeight - el.clientHeight - savedDistance
      el.scrollTop = Math.max(0, targetScrollTop)

      // 巩固：下一帧再设一次，对抗 ResizeObserver 可能的竞争
      requestAnimationFrame(() => {
        const t = el.scrollHeight - el.clientHeight - savedDistance
        el.scrollTop = Math.max(0, t)
      })
    } else {
      // 无保存位置或在底部：直接跳到底部（无动画）
      scrollToBottom('instant')
    }
  }, [ready, id, follow, scrollRef, stopScroll, scrollToBottom])

  return null
}
