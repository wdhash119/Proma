/**
 * 可编辑队列：管理 steer / followUp 消息的入队、撤销、清空与按模式取出。
 */
import { randomUUID } from 'node:crypto'
import type { KernelUserMessage } from '../types/message.ts'
import type { KernelQueueMode, KernelQueuedMessage } from '../types/queue.ts'

export interface QueueControllerOptions {
  createUuid?: () => string
  now?: () => number
}

export class QueueController {
  private items: KernelQueuedMessage[] = []
  private readonly createUuid: () => string
  private readonly now: () => number

  constructor(options: QueueControllerOptions = {}) {
    this.createUuid = options.createUuid ?? (() => randomUUID())
    this.now = options.now ?? (() => Date.now())
  }

  get size(): number {
    return this.items.length
  }

  /** 入队一条消息；返回带稳定 uuid 的队列项。 */
  enqueue(
    input: string | KernelUserMessage,
    mode: KernelQueueMode,
    options?: { uuid?: string; timestamp?: number },
  ): KernelQueuedMessage {
    const uuid = options?.uuid
      ?? (typeof input === 'string' ? undefined : input.uuid)
      ?? this.createUuid()
    const timestamp = options?.timestamp ?? this.now()
    const message: KernelUserMessage = typeof input === 'string'
      ? { role: 'user', content: input, timestamp, uuid }
      : { ...input, timestamp: input.timestamp ?? timestamp, uuid }
    const item: KernelQueuedMessage = {
      uuid,
      mode,
      message,
      enqueuedAt: timestamp,
    }
    this.items.push(item)
    return item
  }

  /** 按消息 uuid 撤销排队项；成功返回 true。 */
  cancel(uuid: string): boolean {
    const index = this.items.findIndex((item) => item.uuid === uuid)
    if (index < 0) {
      return false
    }
    this.items.splice(index, 1)
    return true
  }

  /** 列出当前队列（浅拷贝数组与项，防止外部改动内部状态）。 */
  list(): readonly KernelQueuedMessage[] {
    return this.items.map((item) => ({ ...item }))
  }

  /** list() 的别名。 */
  listQueued(): readonly KernelQueuedMessage[] {
    return this.list()
  }

  clear(): void {
    this.items = []
  }

  /** 按 FIFO 取出指定模式的所有队列项并从队列移除。 */
  drain(mode: KernelQueueMode): KernelQueuedMessage[] {
    const drained: KernelQueuedMessage[] = []
    const remaining: KernelQueuedMessage[] = []
    for (const item of this.items) {
      if (item.mode === mode) {
        drained.push(item)
      } else {
        remaining.push(item)
      }
    }
    this.items = remaining
    return drained
  }

  /** 取出全部队列项（FIFO）。 */
  drainAll(): KernelQueuedMessage[] {
    const drained = this.items
    this.items = []
    return drained
  }
}
