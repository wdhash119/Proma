/**
 * useSmoothStream - 流式文本平滑渲染 Hook
 *
 * 将后端推送的流式文本（可能每秒几十次更新）转化为
 * 平滑的逐字渲染效果，类似打字机。
 *
 * 核心机制：
 * 1. 新增 delta 通过 Intl.Segmenter 拆分为字符粒度后入队
 * 2. requestAnimationFrame 驱动渲染循环
 * 3. 每帧动态计算渲染字符数（队列长时加速追赶，短时放慢）
 * 4. 流结束后加速但渐进排空队列（不一次性 dump，避免跳动）
 *
 * 参考 Cherry Studio 的 useSmoothStream 实现。
 */

import { useCallback, useEffect, useRef, useState } from 'react'

interface UseSmoothStreamOptions {
  /** 原始流式内容（每次 chunk 累积后的完整文本） */
  content: string
  /** 是否正在流式输出中 */
  isStreaming: boolean
  /** 每帧最小间隔（ms），默认 10 */
  minDelay?: number
}

interface UseSmoothStreamReturn {
  /** 平滑后的显示内容 */
  displayedContent: string
}

/** 多语言字符分割器（正确处理中文、日文等多字节字符） */
const segmenter = new Intl.Segmenter(
  ['en-US', 'zh-CN', 'zh-TW', 'ja-JP', 'ko-KR', 'de-DE', 'fr-FR', 'es-ES', 'pt-PT', 'ru-RU'],
)

/** 用 Intl.Segmenter 将文本拆分为字符数组 */
function segmentText(text: string): string[] {
  return Array.from(segmenter.segment(text)).map((s) => s.segment)
}

/**
 * 流式文本平滑渲染 Hook
 *
 * @example
 * ```tsx
 * // 从 per-conversation 流式状态 Map 读取当前会话的内容与标志
 * const streamState = useAtomValue(streamingStatesAtom).get(conversationId)
 * const streamingContent = streamState?.content ?? ''
 * const isStreaming = streamState?.streaming ?? false
 *
 * const { displayedContent } = useSmoothStream({
 *   content: streamingContent,
 *   isStreaming,
 * })
 *
 * return <MessageResponse>{displayedContent}</MessageResponse>
 * ```
 */
export function useSmoothStream({
  content,
  isStreaming,
  minDelay = 16,
}: UseSmoothStreamOptions): UseSmoothStreamReturn {
  const [displayedContent, setDisplayedContent] = useState(content)

  // 字符队列与 O(1) 队头指针（避免每帧 splice 搬移数组）
  const chunkQueueRef = useRef<string[]>([])
  const queueHeadRef = useRef(0)
  // rAF ID
  const rafRef = useRef<number | null>(null)
  // 已渲染到 UI 的文本
  const displayedRef = useRef(content)
  // 上一次收到的完整内容（用于计算 delta）
  const prevContentRef = useRef(content)
  // 上次渲染时间
  const lastRenderTimeRef = useRef(0)
  // 流是否结束
  const streamDoneRef = useRef(!isStreaming)

  // 同步 streamDone 状态
  streamDoneRef.current = !isStreaming

  // 渲染循环
  const renderLoop = useCallback((currentTime: number) => {
    const queue = chunkQueueRef.current
    const remaining = queue.length - queueHeadRef.current

    // 队列为空
    if (remaining <= 0) {
      chunkQueueRef.current = []
      queueHeadRef.current = 0
      if (streamDoneRef.current) {
        // 流结束 + 队列空 → 同步最终内容并停止
        if (displayedRef.current !== prevContentRef.current) {
          displayedRef.current = prevContentRef.current
          setDisplayedContent(displayedRef.current)
        }
      }
      rafRef.current = null
      return
    }

    // 最小延迟控制
    if (currentTime - lastRenderTimeRef.current < minDelay) {
      rafRef.current = requestAnimationFrame(renderLoop)
      return
    }
    lastRenderTimeRef.current = currentTime

    // 动态计算本帧渲染字符数：除数越大缓冲越深、输出越匀
    // 流式中 /8 保持较深缓冲（牺牲少许延迟换取丝滑），结束后 /4 加速排空
    const divisor = streamDoneRef.current ? 4 : 8
    const count = Math.max(1, Math.floor(remaining / divisor))

    const head = queueHeadRef.current
    const nextHead = head + count
    let chunk = ''
    for (let i = head; i < nextHead; i += 1) {
      chunk += queue[i] ?? ''
    }
    queueHeadRef.current = nextHead

    if (queueHeadRef.current >= queue.length) {
      chunkQueueRef.current = []
      queueHeadRef.current = 0
    }

    displayedRef.current += chunk
    setDisplayedContent(displayedRef.current)

    // 队列未空 → 继续；流未结束但队列排空时休眠，等待下一段 delta 唤醒。
    if (chunkQueueRef.current.length > queueHeadRef.current) {
      rafRef.current = requestAnimationFrame(renderLoop)
    } else if (streamDoneRef.current) {
      if (displayedRef.current !== prevContentRef.current) {
        displayedRef.current = prevContentRef.current
        setDisplayedContent(displayedRef.current)
      }
      rafRef.current = null
    } else {
      rafRef.current = null
    }
  }, [minDelay])

  // 检测内容变化或流式状态变化，按需入队或直接快路径同步历史内容
  useEffect(() => {
    const prevContent = prevContentRef.current
    const newContent = content
    const remaining = chunkQueueRef.current.length - queueHeadRef.current

    if (!isStreaming && remaining <= 0 && !rafRef.current) {
      prevContentRef.current = newContent
      if (displayedRef.current !== newContent) {
        displayedRef.current = newContent
        setDisplayedContent(newContent)
      }
      return
    }

    if (newContent !== prevContent) {
      const isAppend = newContent.startsWith(prevContent)
      if (isAppend) {
        const delta = newContent.slice(prevContent.length)
        if (delta) {
          const chars = segmentText(delta)
          if (chars.length > 0) {
            chunkQueueRef.current.push(...chars)
          }
        }
      } else {
        // 内容重置（用户重新发送等场景）
        chunkQueueRef.current = []
        queueHeadRef.current = 0
        displayedRef.current = newContent
        setDisplayedContent(newContent)
      }
      prevContentRef.current = newContent
    }

    const nextRemaining = chunkQueueRef.current.length - queueHeadRef.current
    if (nextRemaining > 0) {
      if (!isStreaming && !rafRef.current) {
        const tail = chunkQueueRef.current.slice(queueHeadRef.current).join('')
        chunkQueueRef.current = []
        queueHeadRef.current = 0
        displayedRef.current += tail
        if (displayedRef.current !== newContent) {
          displayedRef.current = newContent
        }
        setDisplayedContent(displayedRef.current)
      } else if (!rafRef.current) {
        rafRef.current = requestAnimationFrame(renderLoop)
      }
    }
  }, [content, isStreaming, renderLoop])

  useEffect(() => () => {
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
  }, [])

  return { displayedContent }
}
