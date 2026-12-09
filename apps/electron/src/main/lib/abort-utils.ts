/**
 * AbortSignal 监听器辅助函数。
 *
 * 触发后自动摘监听器，避免 SDK MaxListeners 警告。
 */

/**
 * 注册 abort 监听器，触发后自动摘除。
 *
 * 已 abort 的 signal 不会再派发 abort 事件（`addEventListener` 不会补发历史事件），
 * 因此这里显式补一个前置分支：signal 已中止时**同步立即执行** handler 并返回空操作 detach。
 * 调用方因此无需在注册前自己判断 `signal.aborted`，也不会漏掉「取消先于注册」的竞态。
 *
 * 同步语义提醒：handler 可能在你拿到返回值之前就已经执行完，所以 handler 内引用的
 * 局部变量、定时器和 Promise settle 必须已初始化，不能依赖「注册之后才会被调用」。
 *
 * @param signal - 要监听的 AbortSignal
 * @param handler - abort 触发时的回调；signal 已中止时同步执行
 * @returns 清理函数，可在操作完成时手动摘除监听器；signal 已中止时是空操作
 */
export function onAbort(signal: AbortSignal, handler: () => void): () => void {
  if (signal.aborted) {
    handler()
    return () => {}
  }
  signal.addEventListener('abort', handler, { once: true })
  return () => signal.removeEventListener('abort', handler)
}
