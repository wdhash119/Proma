/**
 * GitHub Copilot 订阅 OAuth 登录服务。
 *
 * 使用 @proma/agent-kernel 的 PiAiGateway 直连 pi-ai 的内置 github-copilot
 * device-code OAuth，并从 Copilot token 取得当前套餐/组织实际可用的模型。
 * 凭据由调用方以 Channel.apiKey + Electron safeStorage 加密持久化；本服务只使用
 * 内存 CredentialStore，绝不写入 ~/.pi。
 */
import { openHostExternalUrl } from './host-external'
import type { GithubCopilotOAuthCredentials, GithubCopilotOAuthDeviceCode } from '@proma/shared'
import { createMemoryCredentialStore, createPiAiGateway } from '@proma/agent-kernel'
import { runWithOAuthProxyScope } from './oauth-proxy-scope'
import { onAbort } from './abort-utils'

type OAuthCredential = GithubCopilotOAuthCredentials & { type: 'oauth'; [key: string]: unknown }
let activeLoginAbort: AbortController | undefined

export function normalizeGithubCopilotOAuthCredentials(value: unknown): GithubCopilotOAuthCredentials {
  if (!value || typeof value !== 'object') throw new Error('Pi OAuth 未返回有效 GitHub Copilot 凭据')
  const credential = value as Partial<OAuthCredential>
  if (typeof credential.access !== 'string' || !credential.access
    || typeof credential.refresh !== 'string' || !credential.refresh
    || typeof credential.expires !== 'number'
    || !Array.isArray(credential.availableModelIds)
    || !credential.availableModelIds.every((modelId) => typeof modelId === 'string')) {
    throw new Error('Pi OAuth 返回的 GitHub Copilot 凭据不完整')
  }
  return {
    access: credential.access,
    refresh: credential.refresh,
    expires: credential.expires,
    availableModelIds: [...new Set(credential.availableModelIds)],
    ...(typeof credential.enterpriseUrl === 'string' && credential.enterpriseUrl ? { enterpriseUrl: credential.enterpriseUrl } : {}),
  }
}

interface GithubCopilotLoginOptions {
  /** GitHub Enterprise Server 域名；空值代表 github.com。 */
  enterpriseUrl?: string
  onDeviceCode?: (deviceCode: GithubCopilotOAuthDeviceCode) => void
}

/**
 * 通过 GitHub device-code 授权 Copilot 订阅。
 * pi-ai 会在登录期间查询服务器端模型策略，并把当前账号实际启用的模型写入凭据。
 */
export async function loginGithubCopilotOAuth(options?: GithubCopilotLoginOptions): Promise<GithubCopilotOAuthCredentials> {
  activeLoginAbort?.abort()
  const abort = new AbortController()
  activeLoginAbort = abort

  try {
    return await runWithOAuthProxyScope(async () => {
      const gateway = await createPiAiGateway({ credentials: createMemoryCredentialStore() })
      const credentials = await gateway.login('github-copilot', 'oauth', {
        signal: abort.signal,
        prompt: async (prompt) => {
          if (prompt.type === 'text') return options?.enterpriseUrl?.trim() ?? ''
          return new Promise<string>((_resolve, reject) => {
            const cancel = () => reject(new Error('登录已取消'))
            if (prompt.signal) onAbort(prompt.signal, cancel)
            onAbort(abort.signal, cancel)
          })
        },
        notify: (event) => {
          if (event.type === 'device_code') {
            console.log(`[GitHub Copilot OAuth] 请在浏览器中授权（设备码：${event.userCode}）`)
            options?.onDeviceCode?.({ userCode: event.userCode, verificationUri: event.verificationUri })
            openHostExternalUrl(event.verificationUri).catch((error) => {
              console.error('[GitHub Copilot OAuth] 打开授权页面失败:', error)
            })
          } else if (event.type === 'progress' || event.type === 'info') {
            console.log(`[GitHub Copilot OAuth] ${event.message}`)
          }
        },
      })
      return normalizeGithubCopilotOAuthCredentials(credentials)
    })
  } finally {
    if (activeLoginAbort === abort) activeLoginAbort = undefined
  }
}

export function cancelGithubCopilotOAuthLogin(): void {
  activeLoginAbort?.abort()
  activeLoginAbort = undefined
}

/** 使用内置 GitHub Copilot provider 续签 access token，并刷新模型策略。 */
export async function refreshGithubCopilotOAuth(
  credentials: GithubCopilotOAuthCredentials,
): Promise<GithubCopilotOAuthCredentials> {
  return runWithOAuthProxyScope(async () => {
    const store = createMemoryCredentialStore()
    await store.modify('github-copilot', async () => ({ type: 'oauth', ...credentials }))
    const gateway = await createPiAiGateway({ credentials: store })
    await gateway.getAuth('github-copilot')
    return normalizeGithubCopilotOAuthCredentials(await store.read('github-copilot'))
  })
}
