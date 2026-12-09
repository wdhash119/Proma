/**
 * 可被 AbortSignal 立即打断的 sleep；abort 时 reject AbortError。
 *
 * 注意：`fs-retry.ts#sleepSync` 语义不同（同步阻塞等待，配合 rmSync 重试使用），
 * 刻意不合并。
 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}