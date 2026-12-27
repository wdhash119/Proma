import { describe, expect, test } from 'bun:test'
import { resolveExternalWeChatTarget } from './wechat-external-target'
import type { WeChatBindingLike } from './wechat-external-target'

function resolver(bindings: WeChatBindingLike[], fallbackUserId?: string) {
  return {
    getBindingBySessionId: (sessionId: string) => bindings.find((b) => b.sessionId === sessionId),
    listBindings: () => bindings,
    getFallbackUserId: () => fallbackUserId,
  }
}

describe('外部 API 微信目标解析', () => {
  test('只指定已绑定会话时解析到对应 chatId；只指定 chatId 时直接使用', () => {
    const ctx = resolver([{ chatId: 'wx-a', sessionId: 'sess-a' }])
    expect(resolveExternalWeChatTarget({ ...ctx, sessionId: 'sess-a' })).toEqual({ chatId: 'wx-a', sessionId: 'sess-a' })
    expect(resolveExternalWeChatTarget({ ...ctx, chatId: 'wx-other' })).toEqual({ chatId: 'wx-other' })
  })

  test('显式 sessionId 未绑定必须报错，不得回退到其它绑定或账号本人', () => {
    const ctx = resolver([{ chatId: 'wx-a', sessionId: 'sess-a' }], 'owner-wx-id')
    expect(() => resolveExternalWeChatTarget({ ...ctx, sessionId: 'sess-unbound' })).toThrow('会话未绑定微信聊天')
  })

  test('同时指定 chatId 与 sessionId 时校验一对一绑定一致', () => {
    const ctx = resolver([{ chatId: 'wx-a', sessionId: 'sess-a' }])
    expect(resolveExternalWeChatTarget({ ...ctx, chatId: 'wx-a', sessionId: 'sess-a' }))
      .toEqual({ chatId: 'wx-a', sessionId: 'sess-a' })
    expect(() => resolveExternalWeChatTarget({ ...ctx, chatId: 'wx-b', sessionId: 'sess-a' }))
      .toThrow('不一致')
  })

  test('两者都未指定时：唯一绑定走该绑定，多绑定回落登录用户，均无则报错', () => {
    const single = resolver([{ chatId: 'wx-a', sessionId: 'sess-a' }], 'owner-wx-id')
    expect(resolveExternalWeChatTarget(single)).toEqual({ chatId: 'wx-a', sessionId: 'sess-a' })

    const multi = resolver([
      { chatId: 'wx-a', sessionId: 'sess-a' },
      { chatId: 'wx-b', sessionId: 'sess-b' },
    ], 'owner-wx-id')
    expect(resolveExternalWeChatTarget(multi)).toEqual({ chatId: 'owner-wx-id' })

    const none = resolver([], undefined)
    expect(() => resolveExternalWeChatTarget(none)).toThrow('无法确定目标微信 chatId')
  })
})
