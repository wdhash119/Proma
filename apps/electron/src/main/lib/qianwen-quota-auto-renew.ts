/**
 * 千问额度凭据自动续期（显式开关，默认关闭）。
 *
 * 上游无 refresh 契约，续期 = 重跑 device-code 授权。额度查询发现凭据
 * 过期/失效（requiresLogin）且渠道开启了 planQuotaAutoRenew 时，在后台
 * 发起一次登录：授权页走应用内持久 profile 窗口，网页登录态存活时无感完成；
 * 登录态也失效时窗口留给用户手动登录。
 *
 * 防打扰与安全门控：
 * - 同一渠道同一时刻只跑一次（in-flight 去重）；
 * - 失败后 15 分钟冷却，避免额度徽标轮询反复弹窗；
 * - 任意两次尝试之间至少间隔 5 分钟，即使上一次成功：额度查询结果可能仍是
 *   续期前发出的那一次（陈旧 requiresLogin），没有最小间隔就会连着重开授权窗口；
 * - 用户取消（关窗、被新一次登录 abort）不算失败，不写冷却；
 * - 手动登录进行中不触发，避免打断用户正在完成的授权。
 */

import type { Channel, ChannelPlanQuotaResult } from '@proma/shared'
import { serializeQianwenPlanQuotaCredentials } from '@proma/shared'
import {
  loginQianwenOAuth,
  isQianwenOAuthLoginInProgress,
  cancelQianwenOAuthLogin,
  isQianwenLoginCancelledError,
} from './qianwen-oauth-service'
import { openQianwenAuthWindow } from './qianwen-auth-window'
import type { QianwenAuthWindowHandle, QianwenAuthWindowOptions } from './qianwen-auth-window'
import { invalidateQianwenDerivedToken } from './qianwen-plan-quota'

/** 失败后的冷却时长：额度徽标 60s 轮询，冷却防止后台反复尝试。 */
export const QIANWEN_AUTO_RENEW_COOLDOWN_MS = 15 * 60_000

/** 静默续期的最大等待时长：超时说明网页登录态失效或页面卡住，静默放弃并进入冷却。 */
export const QIANWEN_SILENT_RENEW_TIMEOUT_MS = 20_000

/**
 * 任意两次自动续期尝试的最小间隔。
 *
 * 额度查询是异步的，续期成功前发出的查询会在续期后返回「requiresLogin」，
 * 若只看失败冷却，这个陈旧结果会立刻再触发一次授权窗口。间隔同时兜住
 * 「用户刚取消，下一次轮询又弹窗」的场景。
 */
export const QIANWEN_AUTO_RENEW_MIN_INTERVAL_MS = 5 * 60_000

export interface QianwenAutoRenewGateInput {
  enabled: boolean
  requiresLogin: boolean
  inflight: boolean
  loginActive: boolean
  lastFailedAt: number | undefined
  /** 上一次尝试（无论成功、失败还是取消）的发起时刻。 */
  lastAttemptAt?: number
}

/** 纯门控：全部条件满足才允许发起自动续期。 */
export function shouldAutoRenew(input: QianwenAutoRenewGateInput, now: number): boolean {
  if (!input.enabled || !input.requiresLogin) return false
  if (input.inflight || input.loginActive) return false
  if (input.lastFailedAt !== undefined && now - input.lastFailedAt < QIANWEN_AUTO_RENEW_COOLDOWN_MS) return false
  if (input.lastAttemptAt !== undefined && now - input.lastAttemptAt < QIANWEN_AUTO_RENEW_MIN_INTERVAL_MS) return false
  return true
}

export interface QianwenAutoRenewDeps {
  login?: typeof loginQianwenOAuth
  /**
   * 打开授权窗口。必须接收 onClosed 并转发给窗口服务，否则用户关窗后
   * 登录服务会继续轮询 device token 直到 300s 超时。
   */
  openWindow?: (
    url: string,
    onClosed: () => void,
    options?: QianwenAuthWindowOptions,
  ) => Promise<QianwenAuthWindowHandle | void>
  /** 静默续期超时时间（毫秒），默认 20s；供单测覆盖。 */
  silentTimeoutMs?: number
  /** 取消进行中的续期登录（用户手动关窗时由 onClosed 触发）。 */
  cancelLogin?: () => void
  saveCredential?: (channelId: string, credentialsJson: string) => Promise<unknown>
  invalidateDerived?: (channelId: string) => void
  /** 凭据写入磁盘后的变更通知；默认广播给所有窗口刷新渠道列表与额度徽标。 */
  notifyChanged?: (channelId: string) => void | Promise<void>
  isLoginActive?: () => boolean
  /** 判定错误是否属于「用户取消」，取消不写失败冷却。 */
  isCancelled?: (error: unknown) => boolean
  now?: () => number
}

const inflight = new Set<string>()
const lastFailedAt = new Map<string, number>()
const lastAttemptAt = new Map<string, number>()

/** 仅供测试重置模块级去重/冷却状态。 */
export function resetQianwenAutoRenewState(): void {
  inflight.clear()
  lastFailedAt.clear()
  lastAttemptAt.clear()
}

async function defaultSaveCredential(channelId: string, credentialsJson: string): Promise<unknown> {
  // 动态导入避免与 channel-manager 的静态循环依赖（它调用本模块的触发入口）。
  const { updateChannel } = await import('./channel-manager')
  return updateChannel(channelId, { planQuotaCredential: credentialsJson })
}

/**
 * 默认变更通知：广播 channel:changed。
 * 同样用动态导入，避免本模块的纯逻辑单测被 electron 依赖拖带进来。
 */
async function defaultNotifyChanged(channelId: string): Promise<void> {
  try {
    const { broadcastChannelChanged } = await import('./channel-events')
    broadcastChannelChanged(channelId)
  } catch {
    // 广播失败只是界面刷新被推迟到下一轮轮询，不能算作一次续期失败。
  }
}

/**
 * 额度查询返回后触发自动续期（fire-and-forget）。
 *
 * 本次查询结果不变；续期成功后主进程广播 channel:changed，
 * 渲染层重拉渠道列表（updatedAt 变化）后徽标按新凭据重新查询。
 */
export function triggerQianwenAutoRenewIfNeeded(
  channel: Pick<Channel, 'id' | 'planQuotaAutoRenew'>,
  result: Pick<ChannelPlanQuotaResult, 'requiresLogin'>,
  deps: QianwenAutoRenewDeps = {},
): void {
  const now = deps.now ?? Date.now
  const gate: QianwenAutoRenewGateInput = {
    enabled: channel.planQuotaAutoRenew === true,
    requiresLogin: result.requiresLogin === true,
    inflight: inflight.has(channel.id),
    loginActive: (deps.isLoginActive ?? isQianwenOAuthLoginInProgress)(),
    lastFailedAt: lastFailedAt.get(channel.id),
    lastAttemptAt: lastAttemptAt.get(channel.id),
  }
  if (!shouldAutoRenew(gate, now())) return

  inflight.add(channel.id)
  lastAttemptAt.set(channel.id, now())
  void (async () => {
    const login = deps.login ?? loginQianwenOAuth
    const cancelLogin = deps.cancelLogin ?? cancelQianwenOAuthLogin
    const isCancelled = deps.isCancelled ?? isQianwenLoginCancelledError
    const openWindow = deps.openWindow ?? openQianwenAuthWindow
    const timeoutMs = deps.silentTimeoutMs ?? QIANWEN_SILENT_RENEW_TIMEOUT_MS
    let windowHandle: QianwenAuthWindowHandle | undefined
    let silentFailed = false
    let silentTimer: ReturnType<typeof setTimeout> | undefined
    let silentAbort: AbortController | undefined
    const failSilently = () => {
      if (silentFailed) return
      silentFailed = true
      silentAbort?.abort()
      cancelLogin()
    }
    try {
      const credentials = await login({}, {
        openExternal: async (url: string) => {
          const abort = new AbortController()
          silentAbort = abort
          if (timeoutMs > 0) {
            silentTimer = setTimeout(() => failSilently(), timeoutMs)
          }
          // 后台自动续期全程使用隐藏窗口（silent: true）；若网页登录态失效或
          // 未找到授权按钮，通过 onSilentFailed 静默取消并进入 15 分钟冷却，不弹窗打扰。
          const handle = await openWindow(url, () => cancelLogin(), {
            silent: true,
            onSilentFailed: failSilently,
            signal: abort.signal,
          })
          windowHandle = handle ?? undefined
          if (silentFailed) windowHandle?.close()
        },
      })
      const save = deps.saveCredential ?? defaultSaveCredential
      await save(channel.id, serializeQianwenPlanQuotaCredentials(credentials))
      ;(deps.invalidateDerived ?? invalidateQianwenDerivedToken)(channel.id)
      lastFailedAt.delete(channel.id)
      // 后台改了磁盘上的渠道：没有 invoke 能把新值回传给渲染层，必须主动广播。
      try {
        await (deps.notifyChanged ?? defaultNotifyChanged)(channel.id)
      } catch {
        // 广播失败只是界面刷新延迟，不影响续期结果，也不能算作一次续期失败。
      }
    } catch (error) {
      // 静默续期自身失败（网页登录态过期/超时）按失败写入 15 分钟冷却；
      // 外部用户主动取消/被手动登录 abort 不写冷却。
      if (silentFailed || !isCancelled(error)) lastFailedAt.set(channel.id, now())
    } finally {
      if (silentTimer !== undefined) clearTimeout(silentTimer)
      inflight.delete(channel.id)
      // 只关自己打开的窗口：并发的手动登录/其它渠道续期可能正在复用同一窗口。
      windowHandle?.close()
    }
  })()
}
