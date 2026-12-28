import { describe, expect, test } from 'bun:test'
import type { SDKMessage } from '@proma/shared'
import {
  AGENT_MSG_CACHE_MAX_BYTES,
  estimateAgentMessagesBytes,
  setSessionMessagesCache,
} from './agent-atoms'

function textMessage(uuid: string, text: string): SDKMessage {
  return {
    type: 'user',
    uuid,
    message: { content: [{ type: 'text', text }] },
  } as unknown as SDKMessage
}

/** 构造一条估算字节数接近 targetBytes 的消息（base64 data 块，模拟图片附件）。 */
function imageMessage(uuid: string, targetBytes: number): SDKMessage {
  return {
    type: 'user',
    uuid,
    message: {
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(targetBytes) } },
      ],
    },
  } as unknown as SDKMessage
}

function keysOf(map: Map<string, SDKMessage[]>): string[] {
  return Array.from(map.keys())
}

describe('setSessionMessagesCache 条数上限', () => {
  test('Given 小消息会话超过 20 条 When 写入新会话 Then 仍按 LRU 淘汰最旧会话', () => {
    let cache = new Map<string, SDKMessage[]>()
    for (let index = 0; index < 20; index++) {
      cache = setSessionMessagesCache(cache, `session-${index}`, [textMessage(`u-${index}`, '小消息')])
    }
    expect(cache.size).toBe(20)

    // 重新写入 session-0 使其成为最近访问项，随后写入第 21 个会话。
    cache = setSessionMessagesCache(cache, 'session-0', cache.get('session-0')!)
    cache = setSessionMessagesCache(cache, 'session-overflow', [textMessage('u-overflow', '小消息')])

    expect(cache.size).toBe(20)
    expect(cache.has('session-1')).toBe(false)
    expect(cache.has('session-0')).toBe(true)
    expect(cache.has('session-overflow')).toBe(true)
    expect(keysOf(cache)[cache.size - 1]).toBe('session-overflow')
  })
})

describe('setSessionMessagesCache 字节预算', () => {
  test('Given 多条大消息会话 When 超出总字节预算 Then 按 LRU 从最旧会话开始淘汰', () => {
    const chunk = Math.floor(AGENT_MSG_CACHE_MAX_BYTES * 0.4)
    let cache = new Map<string, SDKMessage[]>()
    cache = setSessionMessagesCache(cache, 'a', [imageMessage('ua', chunk)])
    cache = setSessionMessagesCache(cache, 'b', [imageMessage('ub', chunk)])
    expect(keysOf(cache)).toEqual(['a', 'b'])

    cache = setSessionMessagesCache(cache, 'c', [imageMessage('uc', chunk)])
    // 三条合计约 120% 预算：淘汰最旧的 a，保留 b、c。
    expect(keysOf(cache)).toEqual(['b', 'c'])
    expect(estimateAgentMessagesBytes(cache.get('b')!)).toBeGreaterThan(0)

    // 重新写入 b 使其成为最近项，再写入 d 时淘汰 c 而不是 b。
    cache = setSessionMessagesCache(cache, 'b', cache.get('b')!)
    cache = setSessionMessagesCache(cache, 'd', [imageMessage('ud', chunk)])
    expect(keysOf(cache)).toEqual(['b', 'd'])
    expect(cache.has('c')).toBe(false)
  })

  test('Given 单条会话自身超出预算 When 写入后不再写入其他会话 Then 仍保留该最新会话', () => {
    let cache = new Map<string, SDKMessage[]>()
    cache = setSessionMessagesCache(cache, 'small', [textMessage('u-small', '小消息')])
    const oversized = [imageMessage('u-huge', AGENT_MSG_CACHE_MAX_BYTES + 1024)]
    cache = setSessionMessagesCache(cache, 'huge', oversized)

    expect(keysOf(cache)).toEqual(['huge'])
    expect(cache.get('huge')).toBe(oversized)
    expect(estimateAgentMessagesBytes(oversized)).toBeGreaterThan(AGENT_MSG_CACHE_MAX_BYTES)
  })

  test('Given 存在超预算旧会话 When 再写入新会话 Then 超预算条目被优先淘汰且新会话保留', () => {
    let cache = new Map<string, SDKMessage[]>()
    const oversized = [imageMessage('u-huge', AGENT_MSG_CACHE_MAX_BYTES + 1024)]
    cache = setSessionMessagesCache(cache, 'huge', oversized)
    const fresh = [textMessage('u-fresh', '小消息')]
    cache = setSessionMessagesCache(cache, 'fresh', fresh)

    expect(keysOf(cache)).toEqual(['fresh'])
    expect(cache.get('fresh')).toBe(fresh)
    // 被淘汰的会话在新 Map 中不存在，调用方（AgentView）命中判断为未缓存，回退正常 IPC 加载。
    expect(cache.has('huge')).toBe(false)
  })
})

describe('estimateAgentMessagesBytes', () => {
  test('Given 含文本与 base64 图片的消息 When 估算字节 Then 覆盖 text/data 字符串且不序列化整份消息', () => {
    const plain = estimateAgentMessagesBytes([textMessage('u1', 'x'.repeat(1000))])
    const withImage = estimateAgentMessagesBytes([imageMessage('u2', 5000)])
    expect(plain).toBeGreaterThanOrEqual(1000)
    expect(plain).toBeLessThan(2000)
    expect(withImage).toBeGreaterThanOrEqual(5000)
    expect(withImage).toBeLessThan(6000)
  })

  test('Given 同一消息数组 When 重复估算 Then 复用估算结果且不修改输入', () => {
    const messages = [textMessage('u1', 'hello'), textMessage('u2', 'world')]
    const snapshot = messages.map((message) => message)
    expect(estimateAgentMessagesBytes(messages)).toBe(estimateAgentMessagesBytes(messages))
    expect(messages).toEqual(snapshot)
  })

  test('Given 字符串形态的 user content When 估算字节 Then 计入该字符串长度', () => {
    const message = {
      type: 'user',
      uuid: 'u-string',
      message: { content: 'y'.repeat(2048) },
    } as unknown as SDKMessage
    const bytes = estimateAgentMessagesBytes([message])
    expect(bytes).toBeGreaterThanOrEqual(2048)
    expect(bytes).toBeLessThan(3000)
  })
})
