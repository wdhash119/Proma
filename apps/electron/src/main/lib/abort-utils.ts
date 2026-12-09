/**
 * AbortSignal 监听器辅助函数。
 *
 * 触发后自动摘监听器，避免 SDK MaxListeners 警告。
 */

/**
 * 注册 abort 监听器，触发后自动摘除。
 *
 * @param signal - 要监听的 AbortSignal
 * @param handler - abort 触发时的回调
 * @returns 清理函数，可在操作完成时手动摘除监听器
 */
export function onAbort(signal: AbortSignal, handler: () => void): () => void {
  signal.addEventListener('abort', handler, { once: true })
  return () => signal.removeEventListener('abort', handler)
}
