/**
 * 宿主 IPC channel → 控制面实时事件 topic 映射。
 *
 * 宿主服务（Electron 主进程 / Headless Daemon）通过 `HostEventSink.broadcast` 派发的是
 * 桌面端 IPC channel（如 `channel:changed`），而控制面 WS 客户端订阅的是协议 topic
 * （如 `channel.changed`）。控制面订阅 HostEventSink 时使用这里的映射翻译，
 * 未登记的 channel 不进入控制面事件流，避免把桌面私有通道泄露为公开 topic。
 */

import { AGENT_IPC_CHANNELS } from '../types/agent'
import { AUTOMATION_IPC_CHANNELS } from '../types/automation'
import { CHANNEL_IPC_CHANNELS } from '../types/channel'
import { DINGTALK_IPC_CHANNELS } from '../types/dingtalk'
import { SLACK_IPC_CHANNELS } from '../types/slack'
import { WECHAT_IPC_CHANNELS } from '../types/wechat'
import { CONTROL_EVENT_TOPICS, type ControlEventTopic } from './types'

/** 实际经由 `HostEventSink` 广播、且控制面协议已有对应 topic 的宿主 IPC channel。 */
export const HOST_IPC_CHANNEL_TO_CONTROL_TOPIC = {
  [CHANNEL_IPC_CHANNELS.CHANGED]: 'channel.changed',
  [AUTOMATION_IPC_CHANNELS.CHANGED]: 'automation.changed',
  [AGENT_IPC_CHANNELS.WORKSPACE_FILES_CHANGED]: 'workspace.files_changed',
  [AGENT_IPC_CHANNELS.CAPABILITIES_CHANGED]: 'workspace.capabilities_changed',
  [SLACK_IPC_CHANNELS.STATUS_CHANGED]: 'bridge.status_changed',
  [DINGTALK_IPC_CHANNELS.STATUS_CHANGED]: 'bridge.status_changed',
  [WECHAT_IPC_CHANNELS.STATUS_CHANGED]: 'bridge.status_changed',
} as const satisfies Record<string, ControlEventTopic>

export type HostIpcChannelWithControlTopic = keyof typeof HOST_IPC_CHANNEL_TO_CONTROL_TOPIC

const CONTROL_EVENT_TOPIC_SET: ReadonlySet<string> = new Set<string>(CONTROL_EVENT_TOPICS)

/**
 * 把宿主广播 channel 解析为控制面事件 topic。
 *
 * - 已登记的宿主 IPC channel：返回映射后的协议 topic；
 * - 入参本身就是 `CONTROL_EVENT_TOPICS` 之一：原样直通（兼容内部 publish 与测试直接广播协议 topic）；
 * - 其他 channel：返回 `null`，调用方应丢弃该事件。
 */
export function resolveControlEventTopic(channel: string): ControlEventTopic | null {
  if (Object.prototype.hasOwnProperty.call(HOST_IPC_CHANNEL_TO_CONTROL_TOPIC, channel)) {
    return HOST_IPC_CHANNEL_TO_CONTROL_TOPIC[channel as HostIpcChannelWithControlTopic]
  }
  if (CONTROL_EVENT_TOPIC_SET.has(channel)) {
    return channel as ControlEventTopic
  }
  return null
}
