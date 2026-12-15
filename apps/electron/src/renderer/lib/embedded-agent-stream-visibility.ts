/**
 * 嵌入视图可见性上报 — 右侧工作区内嵌 AgentView 的会话可见性登记。
 *
 * 右侧工作区可以同时挂载多个嵌入的 AgentView（探索分支、选区 Agent、协作子 Agent），
 * 甚至同一会话在分屏中出现多次。这里按 sessionId 引用计数登记：
 * - 同一会话多次挂载只会上报一次；
 * - 同一轮同步里的多次登记/卸载合并到一个 microtask，只发送一次 IPC；
 * - 卸载或切换会话时自动递减计数，最后一个引用释放后上报空列表。
 *
 * 主 Tab 的前台 AgentView 仍由 useGlobalAgentListeners 的 foreground 通道单独上报，
 * 本模块只负责 embedded=true 的可见会话集合。
 */

type EmbeddedSessionReporter = (sessionIds: string[]) => void | Promise<void>

/** 默认上报器：通过 preload 暴露的 IPC 同步嵌入可见会话；接口缺失时安全跳过。 */
export function reportEmbeddedAgentSessionsToMain(sessionIds: string[]): void {
  if (typeof window === 'undefined') return
  const api = window.electronAPI as Partial<typeof window.electronAPI> | undefined
  const report = api?.setVisibleAgentStreamEmbeddedSessions
  if (typeof report !== 'function') return
  try {
    const result = report.call(api, sessionIds)
    if (result && typeof result.catch === 'function') {
      void result.catch((error: unknown) => {
        console.error('[EmbeddedAgentStreamVisibility] 上报嵌入会话可见性失败:', error)
      })
    }
  } catch (error) {
    console.error('[EmbeddedAgentStreamVisibility] 上报嵌入会话可见性失败:', error)
  }
}

export interface EmbeddedAgentStreamVisibilityTracker {
  /** 登记一个嵌入会话引用；返回幂等的释放函数。 */
  register: (sessionId: string) => () => void
  /** 当前仍有引用的会话 ID（去重、已排序）。 */
  getVisibleSessionIds: () => string[]
  /** 清空登记与去重记录（仅测试/热重载使用）。 */
  reset: () => void
}

/**
 * 创建引用计数 + microtask 合并的嵌入会话可见性追踪器。
 * 依赖注入 reporter，便于单测不接触 window/electronAPI。
 */
export function createEmbeddedAgentStreamVisibilityTracker(
  reporter: EmbeddedSessionReporter = reportEmbeddedAgentSessionsToMain,
): EmbeddedAgentStreamVisibilityTracker {
  const refCounts = new Map<string, number>()
  let lastReportedKey: string | null = null
  let scheduled = false

  const getVisibleSessionIds = (): string[] => Array.from(refCounts.keys()).sort()

  const flush = (): void => {
    scheduled = false
    const sessionIds = getVisibleSessionIds()
    const key = sessionIds.join('\u0000')
    if (key === lastReportedKey) return
    lastReportedKey = key
    try {
      const result = reporter(sessionIds)
      if (result && typeof result.catch === 'function') {
        void result.catch((error: unknown) => {
          // 发送失败时清掉去重记录，下一次变化可重试。
          if (lastReportedKey === key) lastReportedKey = null
          console.error('[EmbeddedAgentStreamVisibility] 上报嵌入会话可见性失败:', error)
        })
      }
    } catch (error) {
      if (lastReportedKey === key) lastReportedKey = null
      console.error('[EmbeddedAgentStreamVisibility] 上报嵌入会话可见性失败:', error)
    }
  }

  const schedule = (): void => {
    if (scheduled) return
    scheduled = true
    queueMicrotask(flush)
  }

  const register = (sessionId: string): (() => void) => {
    if (!sessionId) return () => {}
    refCounts.set(sessionId, (refCounts.get(sessionId) ?? 0) + 1)
    schedule()

    let released = false
    return () => {
      if (released) return
      released = true
      const count = refCounts.get(sessionId) ?? 0
      if (count <= 1) refCounts.delete(sessionId)
      else refCounts.set(sessionId, count - 1)
      schedule()
    }
  }

  const reset = (): void => {
    refCounts.clear()
    // 置为空列表键，使 reset 前已排队但尚未执行的 flush 因无变化而跳过。
    lastReportedKey = ''
    scheduled = false
  }

  return { register, getVisibleSessionIds, reset }
}

/** 应用内共享的嵌入会话可见性追踪器。 */
export const embeddedAgentStreamVisibility = createEmbeddedAgentStreamVisibilityTracker()

/** 供嵌入 AgentView 挂载时调用；返回卸载清理函数。 */
export function registerEmbeddedAgentStreamVisibility(sessionId: string): () => void {
  return embeddedAgentStreamVisibility.register(sessionId)
}
