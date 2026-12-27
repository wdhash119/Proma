import type { KernelUserMessage } from './message.ts'

/** 队列注入模式：steer 优先在工具批次后注入，followUp 在无工具调用准备收尾前注入。 */
export type KernelQueueMode = 'steer' | 'followUp'

/** 排队中的用户消息。 */
export interface KernelQueuedMessage {
  /** 队列项稳定标识，用于 cancel(messageUuid) / listQueued()。 */
  uuid: string
  mode: KernelQueueMode
  message: KernelUserMessage
  enqueuedAt: number
}
