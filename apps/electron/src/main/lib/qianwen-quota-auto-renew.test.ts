import { beforeEach, describe, expect, mock, test } from 'bun:test'
import type { QianwenPlanQuotaCredentials } from '@proma/shared'
import { serializeQianwenPlanQuotaCredentials } from '@proma/shared'

/**
 * 自动续期的行为契约：门控真值表、去重、失败冷却、最小间隔、成功保存与广播。
 * 全部依赖注入，不触发真实登录、窗口或渠道写入。
 */

/** 登录服务定义的取消文案（取消不是失败，不写冷却）。 */
const CANCEL_MESSAGE = '千问登录已取消'
/** 真实失败文案（网络/超时一类）。 */
const FAILURE_MESSAGE = '千问请求超时，请检查网络或代理后重试'
const TRUSTED_URL = 'https://account.qianwenai.com/cli/device/verify?code=abc'

mock.module('./qianwen-oauth-service', () => ({
  loginQianwenOAuth: async () => { throw new Error('不应使用真实登录') },
  isQianwenOAuthLoginInProgress: () => false,
  cancelQianwenOAuthLogin: () => undefined,
  isQianwenLoginCancelledError: (error: unknown) => error instanceof Error && error.message === CANCEL_MESSAGE,
}))
mock.module('./qianwen-auth-window', () => ({
  openQianwenAuthWindow: async () => ({ close: () => undefined }),
}))
mock.module('./qianwen-plan-quota', () => ({
  invalidateQianwenDerivedToken: () => undefined,
}))

const {
  QIANWEN_AUTO_RENEW_COOLDOWN_MS,
  QIANWEN_AUTO_RENEW_MIN_INTERVAL_MS,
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

/** 登录服务依赖里本契约关心的最小子集（打开授权窗口）。 */
interface LoginDepsStub {
  openExternal?: (url: string) => Promise<void>
}

interface Harness {
  loginCalls: () => number
  saved: Array<{ channelId: string, json: string }>
  invalidated: string[]
  notified: string[]
  closed: () => number
  cancels: () => number
  /** 自动续期传给授权窗口的关窗回调；调用它模拟用户手动关窗。 */
  openedOnClosed: Array<() => void>
  deps: NonNullable<Parameters<typeof triggerQianwenAutoRenewIfNeeded>[2]>
  resolveLogin: (credentials: QianwenPlanQuotaCredentials) => void
  rejectLogin: (error: Error) => void
}

function createHarness(options: { autoResolve?: boolean } = {}): Harness {
  let loginCalls = 0
  let closed = 0
  let cancels = 0
  const saved: Array<{ channelId: string, json: string }> = []
  const invalidated: string[] = []
  const notified: string[] = []
  const openedOnClosed: Array<() => void> = []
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
    notified,
    closed: () => closed,
    cancels: () => cancels,
    openedOnClosed,
    resolveLogin: (c) => resolveLogin(c),
    rejectLogin: (e) => rejectLogin(e),
    deps: {
      // 与真实登录服务同序：先通过 openExternal 打开授权窗口，再等待授权结果。
      login: (async (_options: unknown, loginDeps?: LoginDepsStub) => {
        loginCalls += 1
        await loginDeps?.openExternal?.(TRUSTED_URL)
        if (pending) return pending
        return CREDENTIALS
      }) as unknown as typeof import('./qianwen-oauth-service').loginQianwenOAuth,
      openWindow: async (_url, onClosed) => {
        openedOnClosed.push(onClosed)
        // 句柄只代表本次续期打开的窗口。
        return { close: () => { closed += 1 } }
      },
      cancelLogin: () => { cancels += 1 },
      saveCredential: async (channelId, json) => { saved.push({ channelId, json }) },
      invalidateDerived: (channelId) => { invalidated.push(channelId) },
      notifyChanged: (channelId) => { notified.push(channelId) },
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
  test('Given 上次尝试仍在最小间隔内 When 判断 Then 拒绝（防陈旧查询结果重复弹窗）', () => {
    expect(shouldAutoRenew(baseGate({ lastAttemptAt: NOW - QIANWEN_AUTO_RENEW_MIN_INTERVAL_MS + 1 }), NOW)).toBe(false)
  })
  test('Given 最小间隔已满且无失败冷却 When 判断 Then 允许', () => {
    expect(shouldAutoRenew(baseGate({ lastAttemptAt: NOW - QIANWEN_AUTO_RENEW_MIN_INTERVAL_MS }), NOW)).toBe(true)
  })
  test('Given 最小间隔小于失败冷却 When 检查常量 Then 二者同向且失败冷却更严格', () => {
    // 取消/成功只受最小间隔约束；失败必须等更长的冷却。
    expect(QIANWEN_AUTO_RENEW_MIN_INTERVAL_MS).toBeLessThan(QIANWEN_AUTO_RENEW_COOLDOWN_MS)
  })
})

describe('triggerQianwenAutoRenewIfNeeded：成功路径', () => {
  test('Given 开关开启且凭据过期 When 触发 Then 登录并保存凭据、失效派生缓存、广播变更、关闭窗口', async () => {
    const h = createHarness({ autoResolve: true })
    triggerQianwenAutoRenewIfNeeded(CHANNEL, EXPIRED_RESULT, h.deps)
    await flush()
    expect(h.loginCalls()).toBe(1)
    expect(h.saved).toEqual([{ channelId: 'ch-1', json: serializeQianwenPlanQuotaCredentials(CREDENTIALS) }])
    expect(h.invalidated).toEqual(['ch-1'])
    // 后台写入新凭据后必须广播，否则渲染层徽标会一直显示「额度不可用」。
    expect(h.notified).toEqual(['ch-1'])
    expect(h.closed()).toBe(1)
  })

  test('Given 开关关闭 When 触发 Then 不发起登录', async () => {
    const h = createHarness({ autoResolve: true })
    triggerQianwenAutoRenewIfNeeded({ id: 'ch-1', planQuotaAutoRenew: false }, EXPIRED_RESULT, h.deps)
    await flush()
    expect(h.loginCalls()).toBe(0)
  })

  test('Given 授权窗口已打开 When 用户手动关窗 Then 取消本次登录不留下后台轮询', async () => {
    const h = createHarness()
    triggerQianwenAutoRenewIfNeeded(CHANNEL, EXPIRED_RESULT, h.deps)
    await flush()
    expect(h.openedOnClosed.length).toBe(1)
    h.openedOnClosed[0]!()
    expect(h.cancels()).toBe(1)
    h.resolveLogin(CREDENTIALS)
    await flush()
    expect(h.saved.length).toBe(1)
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
    h.rejectLogin(new Error(FAILURE_MESSAGE))
    await flush()
    expect(h.saved.length).toBe(0)
    expect(h.notified.length).toBe(0)
    expect(h.closed()).toBe(1)

    currentNow = NOW + QIANWEN_AUTO_RENEW_COOLDOWN_MS - 1
    triggerQianwenAutoRenewIfNeeded(CHANNEL, EXPIRED_RESULT, h.deps)
    await flush()
    expect(h.loginCalls()).toBe(1)

    currentNow = NOW + QIANWEN_AUTO_RENEW_COOLDOWN_MS
    triggerQianwenAutoRenewIfNeeded(CHANNEL, EXPIRED_RESULT, h.deps)
    h.rejectLogin(new Error(FAILURE_MESSAGE))
    await flush()
    expect(h.loginCalls()).toBe(2)
  })

  test('Given 用户取消登录 When 跨过最小间隔 Then 可再次续期（取消不写 15 分钟冷却）', async () => {
    let currentNow = NOW
    const h = createHarness()
    h.deps.now = () => currentNow
    triggerQianwenAutoRenewIfNeeded(CHANNEL, EXPIRED_RESULT, h.deps)
    h.rejectLogin(new Error(CANCEL_MESSAGE))
    await flush()
    expect(h.saved.length).toBe(0)

    // 取消只受最小间隔约束：远早于 15 分钟就应恢复自动续期。
    currentNow = NOW + QIANWEN_AUTO_RENEW_MIN_INTERVAL_MS
    triggerQianwenAutoRenewIfNeeded(CHANNEL, EXPIRED_RESULT, h.deps)
    await flush()
    expect(h.loginCalls()).toBe(2)
  })

  test('Given 用户取消登录 When 最小间隔内再次触发 Then 不重复弹窗', async () => {
    let currentNow = NOW
    const h = createHarness()
    h.deps.now = () => currentNow
    triggerQianwenAutoRenewIfNeeded(CHANNEL, EXPIRED_RESULT, h.deps)
    h.rejectLogin(new Error(CANCEL_MESSAGE))
    await flush()

    currentNow = NOW + 60_000
    triggerQianwenAutoRenewIfNeeded(CHANNEL, EXPIRED_RESULT, h.deps)
    await flush()
    expect(h.loginCalls()).toBe(1)
  })

  test('Given 上次续期成功 When 最小间隔内再次过期触发 Then 不重复登录（陈旧查询结果）', async () => {
    let currentNow = NOW
    const h = createHarness({ autoResolve: true })
    h.deps.now = () => currentNow
    triggerQianwenAutoRenewIfNeeded(CHANNEL, EXPIRED_RESULT, h.deps)
    await flush()
    expect(h.loginCalls()).toBe(1)

    currentNow = NOW + QIANWEN_AUTO_RENEW_MIN_INTERVAL_MS - 1
    triggerQianwenAutoRenewIfNeeded(CHANNEL, EXPIRED_RESULT, h.deps)
    await flush()
    expect(h.loginCalls()).toBe(1)
  })

  test('Given 上次续期成功 When 已过最小间隔再次过期触发 Then 可再次续期（成功不写失败冷却）', async () => {
    let currentNow = NOW
    const h = createHarness({ autoResolve: true })
    h.deps.now = () => currentNow
    triggerQianwenAutoRenewIfNeeded(CHANNEL, EXPIRED_RESULT, h.deps)
    await flush()
    expect(h.loginCalls()).toBe(1)

    currentNow = NOW + QIANWEN_AUTO_RENEW_MIN_INTERVAL_MS
    triggerQianwenAutoRenewIfNeeded(CHANNEL, EXPIRED_RESULT, h.deps)
    await flush()
    expect(h.loginCalls()).toBe(2)
    expect(h.saved.length).toBe(2)
  })
})
