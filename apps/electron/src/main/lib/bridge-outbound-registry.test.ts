/**
 * Bridge 出站注册表多 bot 精确路由测试。
 *
 * 同一平台多个 bot 时，按 origin 的 connectionId 选择 sender；
 * 未携带 connectionId 的旧调用才允许平台级 fallback。
 */

import { beforeEach, describe, expect, test } from 'bun:test'
import {
  registerBridgeOutbound,
  resetBridgeOutboundForTests,
  sendBridgeText,
  unregisterBridgeOutbound,
} from './bridge-outbound-registry'

const calls: Array<{ sender: string; chatId: string; text: string }> = []

function sender(name: string) {
  return async (chatId: string, text: string): Promise<void> => {
    calls.push({ sender: name, chatId, text })
  }
}

beforeEach(() => {
  resetBridgeOutboundForTests()
  calls.length = 0
})

describe('Bridge 出站精确路由', () => {
  test('Given 同平台两个 bot When 携带 connectionId Then 只落到对应 bot', async () => {
    registerBridgeOutbound('dingtalk', sender('bot-a'), { connectionId: 'bot-a' })
    registerBridgeOutbound('dingtalk', sender('bot-b'), { connectionId: 'bot-b' })

    await sendBridgeText('dingtalk', 'chat-1', '给 A', { connectionId: 'bot-a' })
    await sendBridgeText('dingtalk', 'chat-2', '给 B', { connectionId: 'bot-b' })

    expect(calls).toEqual([
      { sender: 'bot-a', chatId: 'chat-1', text: '给 A' },
      { sender: 'bot-b', chatId: 'chat-2', text: '给 B' },
    ])
  })

  test('Given 携带未知 connectionId Then 不落到最后注册的 bot', async () => {
    registerBridgeOutbound('dingtalk', sender('bot-a'), { connectionId: 'bot-a' })
    registerBridgeOutbound('dingtalk', sender('bot-b'), { connectionId: 'bot-b' })

    const delivered = await sendBridgeText('dingtalk', 'chat-1', '未知 bot', { connectionId: 'bot-missing' })
    expect(delivered).toBe(false)
    expect(calls).toHaveLength(0)
  })

  test('Given 旧调用未携带 connectionId Then 使用平台级 fallback', async () => {
    registerBridgeOutbound('wechat', sender('wechat-main'))
    const delivered = await sendBridgeText('wechat', 'wx-1', '旧调用')
    expect(delivered).toBe(true)
    expect(calls[0]?.sender).toBe('wechat-main')
  })

  test('Given 精确注册 When 未携带 connectionId Then 不覆盖显式 fallback', async () => {
    registerBridgeOutbound('wechat', sender('explicit-fallback'))
    registerBridgeOutbound('wechat', sender('exact-bot'), { connectionId: 'bot-a' })

    expect(await sendBridgeText('wechat', 'wx-1', '旧调用')).toBe(true)
    expect(calls[0]?.sender).toBe('explicit-fallback')
  })

  test('Given 同平台多 bot 且无 connectionId Then fail-closed 不投递', async () => {
    registerBridgeOutbound('dingtalk', sender('bot-a'), { connectionId: 'bot-a' })
    registerBridgeOutbound('dingtalk', sender('bot-b'), { connectionId: 'bot-b' })

    const delivered = await sendBridgeText('dingtalk', 'chat-1', '旧记录无 bot')
    expect(delivered).toBe(false)
    expect(calls).toHaveLength(0)
  })

  test('Given 同平台只剩一个精确 bot When 无 connectionId Then 兼容旧记录', async () => {
    registerBridgeOutbound('dingtalk', sender('bot-a'), { connectionId: 'bot-a' })
    registerBridgeOutbound('dingtalk', sender('bot-b'), { connectionId: 'bot-b' })
    unregisterBridgeOutbound('dingtalk', 'bot-b')

    expect(await sendBridgeText('dingtalk', 'chat-1', '只剩一个 bot')).toBe(true)
    expect(calls[0]?.sender).toBe('bot-a')
  })

  test('Given bot 停止 When 注销 Then 精确路由不再命中', async () => {
    registerBridgeOutbound('dingtalk', sender('bot-a'), { connectionId: 'bot-a' })
    unregisterBridgeOutbound('dingtalk', 'bot-a')

    const delivered = await sendBridgeText('dingtalk', 'chat-1', '已停止', { connectionId: 'bot-a' })
    expect(delivered).toBe(false)
  })
})
