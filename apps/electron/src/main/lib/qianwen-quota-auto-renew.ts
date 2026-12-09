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
 * - 手动登录进行中不触发，避免打断用户正在完成的授权。
 */

import type { Channel, ChannelPlanQuotaResult } from '@proma/shared'
import { serializeQianwenPlanQuotaCredentials } from '@proma/shared'
import { loginQianwenOAuth, isQianwenOAuthLoginInProgress } from './qianwen-oauth-service'
import { openQianwenAuthWindow, closeQianwenAuthWindow } from './qianwen-auth-window'
import { invalidateQianwenDerivedToken } from './qianwen-plan-quota'

/** 失败后的冷却时长：额度徽标 60s 轮询，冷却防止反复弹出授权窗口。 */
export const QIANWEN_AUTO_RENEW_COOLDOWN_MS = 15 * 60_000

export interface QianwenAutoRenewGateInput {
  enabled: boolean
  requiresLogin: boolean
  inflight: boolean
  loginActive: boolean
  lastFailedAt: number | undefined
}

/** 纯门控：全部条件满足才允许发起自动续期。 */
export function shouldAutoRenew(input: QianwenAutoRenewGateInput, now: number): boolean {
  if (!input.enabled || !input.requiresLogin) return false
  if (input.inflight || input.loginActive) return false
  if (input.lastFailedAt !== undefined && now - input.lastFailedAt < QIANWEN_AUTO_RENEW_COOLDOWN_MS) return false
  return true
}

export interface QianwenAutoRenewDeps {
  login?: typeof loginQianwenOAuth
  openWindow?: (url: string) => Promise<void>
  closeWindow?: () => void
  saveCredential?: (channelId: string, credentialsJson: string) => Promise<unknown>
  invalidateDerived?: (channelId: string) => void
  isLoginActive?: () => boolean
  now?: () => number
}

const inflight = new Set<string>()
const lastFailedAt = new Map<string, number>()

/** 仅供测试重置模块级去重/冷却状态。 */
export function resetQianwenAutoRenewState(): void {
  inflight.clear()
  lastFailedAt.clear()
}

async function defaultSaveCredential(channelId: string, credentialsJson: string): Promise<unknown> {
  // 动态导入避免与 channel-manager 的静态循环依赖（它调用本模块的触发入口）。
  const { updateChannel } = await import('./channel-manager')
  return updateChannel(channelId, { planQuotaCredential: credentialsJson })
}

/**
 * 额度查询返回后触发自动续期（fire-and-forget）。
 * 本次查询结果不变；续期成功后渠道 updatedAt 变化，徽标下一轮轮询自然取到新凭据。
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
  }
  if (!shouldAutoRenew(gate, now())) return

  inflight.add(channel.id)
  void (async () => {
    try {
      const login = deps.login ?? loginQianwenOAuth
      const openWindow = deps.openWindow ?? ((url: string) => openQianwenAuthWindow(url))
      const credentials = await login({}, { openExternal: openWindow })
      const save = deps.saveCredential ?? defaultSaveCredential
      await save(channel.id, serializeQianwenPlanQuotaCredentials(credentials))
      ;(deps.invalidateDerived ?? invalidateQianwenDerivedToken)(channel.id)
      lastFailedAt.delete(channel.id)
    } catch {
      // 失败只记冷却时间；错误文案已由登录服务脱敏，这里不回显、不落日志凭据。
      lastFailedAt.set(channel.id, now())
    } finally {
      inflight.delete(channel.id)
      ;(deps.closeWindow ?? closeQianwenAuthWindow)()
    }
  })()
}