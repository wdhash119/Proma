/**
 * xAI（Grok/X 订阅）OAuth 登录服务。
 *
 * 使用 @proma/agent-kernel 的 PiAiGateway 直连 pi-ai 内置 xAI device-code OAuth：
 * 浏览器打开带预填授权码的 xAI 授权链接，用户确认后轮询换取 access/refresh token。
 * 凭据由调用方用 Channel.apiKey + Electron safeStorage 加密持久化；绝不写入 ~/.pi。
 */
import { openHostExternalUrl } from './host-external'
import type { XaiOAuthCredentials, XaiOAuthDeviceCode } from '@proma/shared'
import { createMemoryCredentialStore, createPiAiGateway } from '@proma/agent-kernel'
import { runWithOAuthProxyScope } from './oauth-proxy-scope'
import { onAbort } from './abort-utils'

type OAuthCredential = XaiOAuthCredentials & { type: 'oauth'; [key: string]: unknown }
let activeLoginAbort: AbortController | undefined

export function normalizeXaiOAuthCredentials(value: unknown): XaiOAuthCredentials {
  if (!value || typeof value !== 'object') throw new Error('Pi OAuth 未返回有效 xAI 凭据')
  const credential = value as Partial<OAuthCredential>
  if (typeof credential.access !== 'string' || typeof credential.refresh !== 'string' || typeof credential.expires !== 'number') {
    throw new Error('Pi OAuth 返回的 xAI 凭据缺少 access、refresh 或 expires')
  }
  return { access: credential.access, refresh: credential.refresh, expires: credential.expires }
}

interface XaiLoginCallbacks {
  /** 将 device code 推送到 UI，供浏览器未预填时手动填写。 */
  onDeviceCode?: (deviceCode: XaiOAuthDeviceCode) => void
}

/**
 * 通过系统浏览器登录 SuperGrok 或 X Premium。
 * 流程可由 cancelXaiOAuthLogin 中止。
 */
export async function loginXaiOAuth(callbacks?: XaiLoginCallbacks): Promise<XaiOAuthCredentials> {
  activeLoginAbort?.abort()
  const abort = new AbortController()
  activeLoginAbort = abort

  try {
    return await runWithOAuthProxyScope(async () => {
      const gateway = await createPiAiGateway({ credentials: createMemoryCredentialStore() })
      const credentials = await gateway.login('xai', 'oauth', {
        signal: abort.signal,
        prompt: async (prompt) => new Promise<string>((_resolve, reject) => {
          const cancel = () => reject(new Error('登录已取消'))
          if (prompt.signal) onAbort(prompt.signal, cancel)
          onAbort(abort.signal, cancel)
        }),
        notify: (event) => {
          if (event.type === 'device_code') {
            console.log(`[xAI OAuth] 请在浏览器中授权（设备码：${event.userCode}）`)
            callbacks?.onDeviceCode?.({ userCode: event.userCode, verificationUri: event.verificationUri })
            openHostExternalUrl(event.verificationUri).catch((error) => {
              console.error('[xAI OAuth] 打开授权页面失败:', error)
            })
          } else if (event.type === 'progress' || event.type === 'info') {
            console.log(`[xAI OAuth] ${event.message}`)
          }
        },
      })
      return normalizeXaiOAuthCredentials(credentials)
    })
  } finally {
    if (activeLoginAbort === abort) activeLoginAbort = undefined
  }
}

export function cancelXaiOAuthLogin(): void {
  activeLoginAbort?.abort()
  activeLoginAbort = undefined
}

/** 通过内置 xAI provider 刷新 token。 */
export async function refreshXaiOAuth(refreshToken: string): Promise<XaiOAuthCredentials> {
  return runWithOAuthProxyScope(async () => {
    const store = createMemoryCredentialStore()
    await store.modify('xai', async () => ({
      type: 'oauth',
      access: '',
      refresh: refreshToken,
      expires: 0,
    }))
    const gateway = await createPiAiGateway({ credentials: store })
    await gateway.getAuth('xai')
    return normalizeXaiOAuthCredentials(await store.read('xai'))
  })
}
