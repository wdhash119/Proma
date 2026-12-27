import { describe, expect, test } from 'bun:test'
import { AGENT_IPC_CHANNELS } from '../types/agent'
import { AUTOMATION_IPC_CHANNELS } from '../types/automation'
import { CHANNEL_IPC_CHANNELS } from '../types/channel'
import { DINGTALK_IPC_CHANNELS } from '../types/dingtalk'
import { SLACK_IPC_CHANNELS } from '../types/slack'
import { WECHAT_IPC_CHANNELS } from '../types/wechat'
import { CONTROL_EVENT_TOPICS, CONTROL_RPC_METHODS } from './types'
import { HOST_IPC_CHANNEL_TO_CONTROL_TOPIC, resolveControlEventTopic } from './event-mapping'

describe('@proma/shared control-protocol 宿主 IPC channel 映射', () => {
  test('真实宿主 IPC channel 映射到控制面协议 topic', () => {
    expect(resolveControlEventTopic(CHANNEL_IPC_CHANNELS.CHANGED)).toBe('channel.changed')
    expect(resolveControlEventTopic(AUTOMATION_IPC_CHANNELS.CHANGED)).toBe('automation.changed')
    expect(resolveControlEventTopic(AGENT_IPC_CHANNELS.WORKSPACE_FILES_CHANGED)).toBe('workspace.files_changed')
    expect(resolveControlEventTopic(AGENT_IPC_CHANNELS.CAPABILITIES_CHANGED)).toBe('workspace.capabilities_changed')
    expect(resolveControlEventTopic(SLACK_IPC_CHANNELS.STATUS_CHANGED)).toBe('bridge.status_changed')
    expect(resolveControlEventTopic(DINGTALK_IPC_CHANNELS.STATUS_CHANGED)).toBe('bridge.status_changed')
    expect(resolveControlEventTopic(WECHAT_IPC_CHANNELS.STATUS_CHANGED)).toBe('bridge.status_changed')
  })

  test('映射表的所有目标 topic 均属于 CONTROL_EVENT_TOPICS', () => {
    const topics = new Set<string>(CONTROL_EVENT_TOPICS)
    const mappedTopics = Object.values(HOST_IPC_CHANNEL_TO_CONTROL_TOPIC)
    expect(mappedTopics.length).toBe(7)
    for (const topic of mappedTopics) {
      expect(topics.has(topic)).toBe(true)
    }
  })

  test('协议 topic 直接输入时原样直通', () => {
    for (const topic of CONTROL_EVENT_TOPICS) {
      expect(resolveControlEventTopic(topic)).toBe(topic)
    }
  })

  test('协议方法数与事件 topic 数和文档注释一致（59 / 16）', () => {
    expect(CONTROL_RPC_METHODS.length).toBe(59)
    expect(new Set(CONTROL_RPC_METHODS).size).toBe(59)
    expect(CONTROL_EVENT_TOPICS.length).toBe(16)
  })

  test('未映射的宿主 channel 返回 null', () => {
    expect(resolveControlEventTopic('planning:changed')).toBeNull()
    expect(resolveControlEventTopic('channel:list')).toBeNull()
    expect(resolveControlEventTopic('agent:change-requests-changed')).toBeNull()
  })
})
