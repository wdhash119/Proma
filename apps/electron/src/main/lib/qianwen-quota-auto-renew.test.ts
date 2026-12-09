import { beforeEach, describe, expect, mock, test } from 'bun:test'
import type { QianwenPlanQuotaCredentials } from '@proma/shared'
import { serializeQianwenPlanQuotaCredentials } from '@proma/shared'

/**
 * 自动续期的行为契约：门控真值表、去重、失败冷却、成功保存与缓存失效。
 * 全部依赖注入，不触发真实登录、窗口或渠道写入。
 */

mock.module('./qianwen-oauth-service', () => ({
  loginQianwenOAuth: async () => { throw new Error('不应使用真实登录') },
  isQianwenOAuthLoginInProgress: () => false,
}))
mock.module('./qianwen-auth-window', () => ({
  openQianwenAuthWindow: async () => undefined,
  closeQianwenAuthWindow: () => undefined,
}))
mock.module('./qianwen-plan-quota', () => ({
  invalidateQianwenDerivedToken: () => undefined,
}))

const {
  QIANWEN_AUTO_RENEW_COOLDOWN_MS,
  shouldAutoRenew,
  triggerQianwenAutoRenewIfNeeded,
  resetQianwenAutoRenewState,
} = await import('./qianwen-quota-auto-renew')

const NOW = Date.UTC(2026, 11, 9, 0, 0, 0)
const CREDENTIALS: QianwenPlanQuotaCredentials = {
  access: 'token-for-test',
  expires: NOW + 3600_000,
}

function baseGate(overrides: Partial<Parameters<typeof shouldAutoRenew>[0]> = {}): Parameters<typeof shouldAutoRenew>[0] {
  return { enabled: true, requiresLogin: true, inflight: false, loginActive: false, lastFailedAt: undefined, ...overrides }
}

interface Harness {
  loginCalls: () => number
  saved: Array<{ channelId: string, json: string }>
  invalidated: string[]
  closed: () => number
  deps: NonNullable<Parameters<typeof triggerQianwenAutoRenewIfNeeded>[2]>
  resolveLogin: (credentials: QianwenPlanQuotaCredentials) => void
  rejectLogin: (error: Error) => void
}

function createHarness(options: { autoResolve?: boolean } = {}): Harness {
  let loginCalls = 0
  let closed = 0
  const saved: Array<{ channelId: string, json: string }> = []
  const invalidated: string[] = []
  let resolveLogin: (credentials: QianwenPlanQuotaCredentials) => void = () => undefined
  let rejectLogin: (error: Error) => void = () => undefined
  let pending: Promise<QianwenPlanQuotaCredentials> | undefined
  if (!options.autoResolve) {
    pending = new Promise<QianwenPlanQuotaCredentials>((resolve, reject) => {
      resolveLogin = resolve
      rejectLogin = reject
    })
  }
  return {
    loginCalls: () => loginCalls,
    saved,
    invalidated,
    closed: () => closed,
    resolveLogin: (c) => resolveLogin(c),
    rejectLogin: (e) => rejectLogin(e),
    deps: {
      login: (async () => {
        loginCalls += 1
        if (pending) return pending
        return CREDENTIALS
      }) as unknown as typeof import('./qianwen-oauth-service').loginQianwenOAuth,
      openWindow: async () => undefined,
      closeWindow: () => { closed += 1 },
      saveCredential: async (channelId, json) => { saved.push({ channelId, json }) },
      invalidateDerived: (channelId) => { invalidated.push(channelId) },
      isLoginActive: () => false,
      now: () => NOW,
    },
  }
}

const CHANNEL = { id: 'ch-1', planQuotaAutoRenew: true }
const EXPIRED_RESULT = { requiresLogin: true }

/** 等待 fire-and-forget 异步链路落定。 */
async function flush(): Promise<void> {
  await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
}

beforeEach(() => {
  resetQianwenAutoRenewState()
})

describe('shouldAutoRenew 门控真值表', () => {
  test('Given 全部条件满足 When 判断 Then 允许', () => {
    expect(shouldAutoRenew(baseGate(), NOW)).toBe(true)
  })
  test('Given 开关关闭 When 判断 Then 拒绝', () => {
    expect(shouldAutoRenew(baseGate({ enabled: false }), NOW)).toBe(false)
  })
  test('Given 失败原因不是登录 When 判断 Then 拒绝', () => {
    expect(shouldAutoRenew(baseGate({ requiresLogin: false }), NOW)).toBe(false)
  })
  test('Given 同渠道续期进行中 When 判断 Then 拒绝', () => {
    expect(shouldAutoRenew(baseGate({ inflight: true }), NOW)).toBe(false)
  })
  test('Given 手动登录进行中 When 判断 Then 拒绝不打断用户', () => {
    expect(shouldAutoRenew(baseGate({ loginActive: true }), NOW)).toBe(false)
  })
  test('Given 失败仍在冷却期 When 判断 Then 拒绝', () => {
    expect(shouldAutoRenew(baseGate({ lastFailedAt: NOW - QIANWEN_AUTO_RENEW_COOLDOWN_MS + 1 }), NOW)).toBe(false)
  })
  test('Given 冷却期已满 When 判断 Then 允许', () => {
    expect(shouldAutoRenew(baseGate({ lastFailedAt: NOW - QIANWEN_AUTO_RENEW_COOLDOWN_MS }), NOW)).toBe(true)
  })
})

describe('triggerQianwenAutoRenewIfNeeded：成功路径', () => {
  test('Given 开关开启且凭据过期 When 触发 Then 登录并保存凭据、失效派生缓存、关闭窗口', async () => {
    const h = createHarness({ autoResolve: true })
    triggerQianwenAutoRenewIfNeeded(CHANNEL, EXPIRED_RESULT, h.deps)
    await flush()
    expect(h.loginCalls()).toBe(1)
    expect(h.saved).toEqual([{ channelId: 'ch-1', json: serializeQianwenPlanQuotaCredentials(CREDENTIALS) }])
    expect(h.invalidated).toEqual(['ch-1'])
    expect(h.closed()).toBe(1)
  })

  test('Given 开关关闭 When 触发 Then 不发起登录', async () => {
    const h = createHarness({ autoResolve: true })
    triggerQianwenAutoRenewIfNeeded({ id: 'ch-1', planQuotaAutoRenew: false }, EXPIRED_RESULT, h.deps)
    await flush()
    expect(h.loginCalls()).toBe(0)
  })
})

describe('triggerQianwenAutoRenewIfNeeded：去重与冷却', () => {
  test('Given 续期进行中 When 再次触发 Then 不重复登录', async () => {
    const h = createHarness()
    triggerQianwenAutoRenewIfNeeded(CHANNEL, EXPIRED_RESULT, h.deps)
    triggerQianwenAutoRenewIfNeeded(CHANNEL, EXPIRED_RESULT, h.deps)
    expect(h.loginCalls()).toBe(1)
    h.resolveLogin(CREDENTIALS)
    await flush()
    expect(h.saved.length).toBe(1)
  })

  test('Given 续期失败 When 冷却期内再次触发 Then 不登录；冷却期满后再触发则登录', async () => {
    let currentNow = NOW
    const h = createHarness()
    h.deps.now = () => currentNow
    triggerQianwenAutoRenewIfNeeded(CHANNEL, EXPIRED_RESULT, h.deps)
    h.rejectLogin(new Error('千问账号登录已取消'))
    await flush()
    expect(h.saved.length).toBe(0)
    expect(h.closed()).toBe(1)

    currentNow = NOW + QIANWEN_AUTO_RENEW_COOLDOWN_MS - 1
    triggerQianwenAutoRenewIfNeeded(CHANNEL, EXPIRED_RESULT, h.deps)
    await flush()
    expect(h.loginCalls()).toBe(1)

    currentNow = NOW + QIANWEN_AUTO_RENEW_COOLDOWN_MS
    triggerQianwenAutoRenewIfNeeded(CHANNEL, EXPIRED_RESULT, h.deps)
    h.rejectLogin(new Error('千问账号登录已取消'))
    await flush()
    expect(h.loginCalls()).toBe(2)
  })

  test('Given 上次续期成功 When 再次过期触发 Then 无冷却可立即登录', async () => {
    const h = createHarness({ autoResolve: true })
    triggerQianwenAutoRenewIfNeeded(CHANNEL, EXPIRED_RESULT, h.deps)
    await flush()
    expect(h.loginCalls()).toBe(1)
    triggerQianwenAutoRenewIfNeeded(CHANNEL, EXPIRED_RESULT, h.deps)
    await flush()
    expect(h.loginCalls()).toBe(2)
    expect(h.saved.length).toBe(2)
  })
})