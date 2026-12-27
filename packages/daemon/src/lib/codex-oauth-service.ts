/**
 * ChatGPT (OpenAI Codex) OAuth 登录服务。
 *
 * 使用 @proma/agent-kernel 的 PiAiGateway 直连 pi-ai 的 Codex OAuth 流程：
 * - 登录必须在主进程（Node 侧）执行——使用 Node crypto 生成 PKCE，并在
 *   本地 127.0.0.1:1455 起回调服务接收授权码；
 * - 浏览器由本服务通过 shell.openExternal 打开；
 * - token 的加密存储与过期刷新由上层（channel-manager）负责，本服务只封装
 *   “跑一次登录流程”“刷新一次 token”两个纯操作，使用内存 CredentialStore。
 */
import { openHostExternalUrl } from './host-external'
import type { CodexOAuthCredentials, CodexOAuthDeviceCode, CodexOAuthLoginMethod } from '@proma/shared'
import { createMemoryCredentialStore, createPiAiGateway } from '@proma/agent-kernel'
import { runWithOAuthProxyScope } from './oauth-proxy-scope'
import { onAbort } from './abort-utils'

type OAuthCredential = { type: 'oauth'; access: string; refresh: string; expires: number; [key: string]: unknown }

export function normalizeCodexOAuthCredentials(value: unknown): CodexOAuthCredentials {
  if (!value || typeof value !== 'object') throw new Error('Pi OAuth 未返回有效凭据')
  const credential = value as Partial<OAuthCredential>
  if (typeof credential.access !== 'string' || typeof credential.refresh !== 'string' || typeof credential.expires !== 'number') {
    throw new Error('Pi OAuth 返回的凭据缺少 access、refresh 或 expires')
  }
  return {
    access: credential.access,
    refresh: credential.refresh,
    expires: credential.expires,
    ...(typeof credential.accountId === 'string' && credential.accountId ? { accountId: credential.accountId } : {}),
  }
}

/** 进行中的登录流程的取消控制器（同一时刻只允许一个登录流程）。 */
let activeLoginAbort: AbortController | undefined

interface CodexLoginCallbacks {
  /** SDK 生成授权 URL 后回调，用于（除自动开浏览器外）通知渲染层展示 URL。 */
  onAuthUrl?: (url: string) => void
  /** 生成 device code 后回调，供 UI 展示、复制或交给另一台设备扫码。 */
  onDeviceCode?: (deviceCode: CodexOAuthDeviceCode) => void
  /** 进度消息回调。 */
  onProgress?: (message: string) => void
}

interface CodexLoginOptions extends CodexLoginCallbacks {
  /** 默认系统浏览器；网络受限时可选择 RFC 8628 device-code 流程。 */
  method?: CodexOAuthLoginMethod
}

/**
 * 发起一次 ChatGPT (Codex) 浏览器 OAuth 登录。
 *
 * 成功返回规范化的 OAuth 凭据；用户取消或失败则抛错。
 */
export async function loginCodexOAuth(options?: CodexLoginOptions): Promise<CodexOAuthCredentials> {
  const method = options?.method ?? 'browser'

  // 取消上一个仍在进行的登录流程，避免 :1455 端口占用与并发回调。
  activeLoginAbort?.abort()
  const abort = new AbortController()
  activeLoginAbort = abort

  try {
    return await runWithOAuthProxyScope(async () => {
      const gateway = await createPiAiGateway({ credentials: createMemoryCredentialStore() })
      const credentials = await gateway.login('openai-codex', 'oauth', {
        signal: abort.signal,
        prompt: async (prompt) => {
          if (prompt.type === 'select') return method
          return new Promise<string>((_resolve, reject) => {
            if (prompt.signal) onAbort(prompt.signal, () => reject(new Error('登录已取消')))
            onAbort(abort.signal, () => reject(new Error('登录已取消')))
          })
        },
        notify: (event) => {
          if (event.type === 'auth_url') {
            options?.onAuthUrl?.(event.url)
            openHostExternalUrl(event.url).catch((err) => console.error('[Codex OAuth] 打开浏览器失败:', err))
          } else if (event.type === 'device_code') {
            console.log(`[Codex OAuth] 请在浏览器中授权（设备码：${event.userCode}）`)
            options?.onDeviceCode?.({ userCode: event.userCode, verificationUri: event.verificationUri })
            openHostExternalUrl(event.verificationUri).catch((err) => console.error('[Codex OAuth] 打开设备授权页面失败:', err))
          } else if (event.type === 'progress' || event.type === 'info') {
            console.log(`[Codex OAuth] ${event.message}`)
            options?.onProgress?.(event.message)
          }
        },
      })
      return normalizeCodexOAuthCredentials(credentials)
    })
  } finally {
    if (activeLoginAbort === abort) {
      activeLoginAbort = undefined
    }
  }
}

/** 取消进行中的 Codex OAuth 登录流程（若有）。 */
export function cancelCodexOAuthLogin(): void {
  activeLoginAbort?.abort()
  activeLoginAbort = undefined
}

/**
 * 用 refresh token 刷新 Codex OAuth 凭据。
 *
 * 返回新的规范化凭据（含新的 expires）。刷新走 gateway.getAuth() 的标准刷新路径，
 * 并通过内存 store 原子更新凭据，不写入 ~/.pi。
 */
export async function refreshCodexOAuth(refreshToken: string): Promise<CodexOAuthCredentials> {
  return runWithOAuthProxyScope(async () => {
    const store = createMemoryCredentialStore()
    await store.modify('openai-codex', async () => ({
      type: 'oauth',
      access: '',
      refresh: refreshToken,
      expires: 0,
    }))
    const gateway = await createPiAiGateway({ credentials: store })
    // getAuth() 走 provider 的标准 refresh 流程，并通过 store 原子更新凭据。
    await gateway.getAuth('openai-codex')
    return normalizeCodexOAuthCredentials(await store.read('openai-codex'))
  })
}
