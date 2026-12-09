/**
 * 为 Promise 添加超时：超过 timeoutMs 后以调用方提供的文案 reject。
 *
 * 错误文案由调用方传入，便于保留各业务原有的提示语；timer 在 settle 后清理，
 * 避免长驻进程里悬挂定时器。
 *
 * 注意：`channel-manager.ts` 的 withTimeout 语义不同（为 RequestInit 附加
 * AbortSignal，控制 fetch 超时），刻意不合并。
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}