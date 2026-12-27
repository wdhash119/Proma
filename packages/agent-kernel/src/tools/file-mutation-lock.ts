/**
 * FileMutationLock：按规范路径串行化文件写操作。
 *
 * 同一路径的多个任务排队执行，前序失败不阻塞后续任务；不同路径互不阻塞。
 */
export class FileMutationLock {
  private readonly chains = new Map<string, Promise<void>>()

  /** 在指定规范路径的互斥锁内执行任务。 */
  async withLock<T>(canonicalPath: string, task: () => Promise<T> | T): Promise<T> {
    const key = canonicalPath
    const previous = this.chains.get(key) ?? Promise.resolve()
    const run = (async () => {
      await previous.catch(() => undefined)
      return await task()
    })()
    const tail = run.then(
      () => undefined,
      () => undefined,
    )
    this.chains.set(key, tail)
    void tail.then(() => {
      if (this.chains.get(key) === tail) {
        this.chains.delete(key)
      }
    })
    return run
  }

  /** 当前正在排队/执行中的路径数量（诊断用）。 */
  get size(): number {
    return this.chains.size
  }
}
