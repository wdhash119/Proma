/**
 * 队列消息乐观展示的纯判定（renderer / 契约测试共用）。
 */
export function shouldAppendOptimisticQueuedUserMessage(status: { internal?: boolean }): boolean {
  return status.internal !== true
}
