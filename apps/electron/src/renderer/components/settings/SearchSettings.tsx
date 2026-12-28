/**
 * SearchSettings — 联网搜索设置页
 *
 * 覆盖：主引擎选择、降级顺序调整、各引擎 API Key 与 SearXNG 端点配置、
 * 逐引擎代理策略（inherit / direct / custom）以及一键「测试搜索」连通性诊断。
 *
 * 安全约定：页面只展示 hasApiKey 与脱敏后缀；密钥输入框始终为空，只有用户主动输入新值
 * 并点击保存时才会把新密钥发送给主进程（主进程加密落盘，不再回显明文）。
 */

import * as React from 'react'
import { ArrowDown, ArrowUp, CheckCircle2, ExternalLink, Info, Loader2, RefreshCw, Search, TestTube2, XCircle } from 'lucide-react'
import { toast } from 'sonner'
import {
  WEB_SEARCH_API_KEY_PROVIDER_IDS,
  WEB_SEARCH_PROVIDER_IDS,
  type WebSearchPrimaryProvider,
  type WebSearchProviderId,
  type WebSearchProviderPatch,
  type WebSearchProviderView,
  type WebSearchProxyMode,
  type WebSearchSettingsUpdate,
  type WebSearchSettingsView,
  type WebSearchTestResult,
} from '@proma/shared'
import { Button } from '@/components/ui/button'
import {
  SettingsCard,
  SettingsInput,
  SettingsSecretInput,
  SettingsSection,
  SettingsSelect,
} from './primitives'
import {
  PRIMARY_PROVIDER_OPTIONS,
  PROVIDER_DESCRIPTIONS,
  PROXY_MODE_OPTIONS,
  describeProviderStatus,
  formatTriedProvider,
  moveFallbackProvider,
  providerLabel,
  summarizeTestResult,
} from './search-settings-ui'

type PatchHandler = (patch: WebSearchProviderPatch) => Promise<void>

interface ProviderRowProps {
  provider: WebSearchProviderView
  saving: boolean
  onPatch: PatchHandler
}

/** API Key 引擎行：只显示脱敏状态，输入新值后显式保存。 */
function ApiKeyProviderRow({ provider, saving, onPatch }: ProviderRowProps): React.ReactElement {
  const [draft, setDraft] = React.useState('')
  const status = describeProviderStatus(provider)

  const save = async (): Promise<void> => {
    const value = draft.trim()
    if (!value) return
    await onPatch({ apiKey: value })
    setDraft('')
  }

  return (
    <div>
      <SettingsSecretInput
        label={`${providerLabel(provider.id)} API Key`}
        description={`${PROVIDER_DESCRIPTIONS[provider.id]} 当前状态：${status}。密钥加密保存，留空不会修改已保存密钥。`}
        value={draft}
        onChange={setDraft}
        placeholder={provider.hasApiKey ? '输入新的 API Key 以替换' : '粘贴 API Key'}
        disabled={saving}
      />
      <div className="flex items-center gap-2 px-4 pb-3">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={saving || draft.trim().length === 0}
          onClick={() => void save()}
        >
          保存密钥
        </Button>
        {provider.hasApiKey && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={saving}
            onClick={() => void onPatch({ apiKey: '' })}
          >
            清除密钥
          </Button>
        )}
      </div>
    </div>
  )
}

/** SearXNG 行：baseUrl + 可选鉴权 Header。 */
function SearxngProviderRow({ provider, saving, onPatch }: ProviderRowProps): React.ReactElement {
  const [baseUrl, setBaseUrl] = React.useState(provider.baseUrl ?? '')
  const [headerName, setHeaderName] = React.useState(provider.headerName ?? '')
  const [headerValue, setHeaderValue] = React.useState('')

  React.useEffect(() => {
    setBaseUrl(provider.baseUrl ?? '')
    setHeaderName(provider.headerName ?? '')
  }, [provider.baseUrl, provider.headerName])

  const dirty =
    baseUrl.trim() !== (provider.baseUrl ?? '') ||
    headerName.trim() !== (provider.headerName ?? '') ||
    headerValue.trim().length > 0

  const save = async (): Promise<void> => {
    await onPatch({
      baseUrl,
      headerName,
      ...(headerValue.trim() ? { headerValue: headerValue.trim() } : {}),
    })
    setHeaderValue('')
  }

  return (
    <div>
      <SettingsInput
        label="SearXNG 服务地址"
        description={`${PROVIDER_DESCRIPTIONS.searxng} 当前状态：${describeProviderStatus(provider)}。`}
        value={baseUrl}
        onChange={setBaseUrl}
        placeholder="http://127.0.0.1:8080"
        disabled={saving}
      />
      <SettingsInput
        label="鉴权 Header 名（可选）"
        description="自建服务需要额外鉴权时填写，例如 Authorization；不需要鉴权时留空。"
        value={headerName}
        onChange={setHeaderName}
        placeholder="Authorization"
        disabled={saving}
      />
      <SettingsSecretInput
        label="鉴权 Header 值（可选）"
        description={provider.hasHeaderValue
          ? `已保存${provider.headerValueSuffix ? `（尾号 ${provider.headerValueSuffix}）` : ''}；输入新值以替换，留空不修改。`
          : '未配置；例如 Bearer xxxxx。'}
        value={headerValue}
        onChange={setHeaderValue}
        placeholder={provider.hasHeaderValue ? '输入新值以替换' : '粘贴 Header 值'}
        disabled={saving}
      />
      <div className="flex items-center gap-2 px-4 pb-3">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={saving || !dirty}
          onClick={() => void save()}
        >
          保存 SearXNG 配置
        </Button>
        {provider.hasHeaderValue && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={saving}
            onClick={() => void onPatch({ headerValue: '' })}
          >
            清除 Header 值
          </Button>
        )}
      </div>
    </div>
  )
}

/** 单引擎代理策略行：inherit（默认）/ direct / custom。 */
function ProviderProxyRow({ provider, saving, onPatch }: ProviderRowProps): React.ReactElement {
  const [customUrl, setCustomUrl] = React.useState(provider.proxyUrl ?? '')

  React.useEffect(() => {
    setCustomUrl(provider.proxyUrl ?? '')
  }, [provider.proxyUrl])

  const urlDirty = customUrl.trim() !== (provider.proxyUrl ?? '')

  return (
    <div>
      <SettingsSelect
        label={`${providerLabel(provider.id)} 代理策略`}
        description={provider.id === 'bocha' || provider.id === 'searxng'
          ? '国内直连或本地自建服务建议选择「直连」。'
          : '默认继承全局代理设置；也可为单个引擎指定直连或独立代理。'}
        value={provider.proxyMode}
        onValueChange={(mode) => void onPatch({ proxyMode: mode as WebSearchProxyMode })}
        options={PROXY_MODE_OPTIONS}
        disabled={saving}
      />
      {provider.proxyMode === 'custom' && (
        <div className="flex flex-wrap items-center gap-2 px-4 pb-3">
          <div className="min-w-[220px] flex-1">
            <SettingsInput
              label=""
              value={customUrl}
              onChange={setCustomUrl}
              placeholder="http://127.0.0.1:7890"
              disabled={saving}
            />
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={saving || !urlDirty}
            onClick={() => void onPatch({ proxyUrl: customUrl.trim() })}
          >
            保存代理地址
          </Button>
        </div>
      )}
    </div>
  )
}

export function SearchSettings(): React.ReactElement {
  const [settings, setSettings] = React.useState<WebSearchSettingsView | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [saving, setSaving] = React.useState(false)
  const [testQuery, setTestQuery] = React.useState('')
  const [testing, setTesting] = React.useState(false)
  const [testResult, setTestResult] = React.useState<WebSearchTestResult | null>(null)

  const refresh = React.useCallback(async (): Promise<void> => {
    setLoading(true)
    try {
      const view = await window.electronAPI.getWebSearchSettings()
      setSettings(view)
      setLoadError(null)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setLoadError(`加载联网搜索设置失败：${message}`)
      toast.error('加载联网搜索设置失败')
    } finally {
      setLoading(false)
    }
  }, [])

  React.useEffect(() => {
    void refresh()
  }, [refresh])

  const applyUpdate = React.useCallback(async (update: WebSearchSettingsUpdate): Promise<boolean> => {
    setSaving(true)
    try {
      const view = await window.electronAPI.updateWebSearchSettings(update)
      setSettings(view)
      toast.success('联网搜索设置已保存')
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      toast.error(`保存联网搜索设置失败：${message}`)
      return false
    } finally {
      setSaving(false)
    }
  }, [])

  const patchProvider = React.useCallback(
    async (providerId: WebSearchProviderId, patch: WebSearchProviderPatch): Promise<void> => {
      await applyUpdate({ providers: { [providerId]: patch } })
    },
    [applyUpdate],
  )

  const handleTest = React.useCallback(async (): Promise<void> => {
    setTesting(true)
    try {
      const result = await window.electronAPI.testWebSearchConnection(testQuery.trim() || undefined)
      setTestResult(result)
      if (result.ok) toast.success(summarizeTestResult(result))
      else toast.error(summarizeTestResult(result))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setTestResult({
        ok: false,
        query: testQuery.trim() || 'Proma 桌面 Agent',
        durationMs: 0,
        resultCount: 0,
        fallbackUsed: false,
        triedProviders: [],
        error: message,
        sampleResults: [],
      })
      toast.error(`测试搜索失败：${message}`)
    } finally {
      setTesting(false)
    }
  }, [testQuery])

  const handleMoveFallback = React.useCallback(
    async (provider: WebSearchProviderId, direction: 'up' | 'down'): Promise<void> => {
      if (!settings) return
      const nextOrder = moveFallbackProvider(settings.fallbackOrder, provider, direction)
      await applyUpdate({ fallbackOrder: nextOrder })
    },
    [applyUpdate, settings],
  )

  // 加载态
  if (loading && !settings) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        正在加载联网搜索设置...
      </div>
    )
  }

  // 错误 / 空状态：提供重试入口，不留空白页面
  if (!settings) {
    return (
      <div className="space-y-4">
        <SettingsSection title="联网搜索" description="配置搜索引擎、密钥与代理策略。">
          <SettingsCard>
            <div className="flex flex-col gap-3 px-4 py-6 text-sm text-muted-foreground">
              <div className="flex items-center gap-2">
                <Info className="size-4 shrink-0" />
                <span>{loadError ?? '尚未获取到联网搜索设置，请点击重试。'}</span>
              </div>
              <div>
                <Button type="button" variant="outline" size="sm" onClick={() => void refresh()} disabled={loading}>
                  {loading ? <Loader2 className="mr-1.5 size-3.5 animate-spin" /> : <RefreshCw className="mr-1.5 size-3.5" />}
                  重新加载
                </Button>
              </div>
            </div>
          </SettingsCard>
        </SettingsSection>
      </div>
    )
  }

  const primaryProvider = settings.primaryProvider

  return (
    <div className="space-y-6">
      {/* 引擎路由 */}
      <SettingsSection
        title="联网搜索"
        description="配置搜索主引擎与降级顺序；未配置任何密钥时自动使用免密钥内置引擎（DuckDuckGo → Bing）。"
        action={
          <Button type="button" variant="outline" size="sm" onClick={() => void refresh()} disabled={loading || saving}>
            {loading ? <Loader2 className="mr-1.5 size-3.5 animate-spin" /> : <RefreshCw className="mr-1.5 size-3.5" />}
            刷新
          </Button>
        }
      >
        <SettingsCard>
          <SettingsSelect
            label="主引擎"
            description="「自动」表示完全按降级顺序执行；选择具体引擎会优先尝试它，失败后仍按降级顺序继续。"
            value={primaryProvider}
            onValueChange={(value) => void applyUpdate({ primaryProvider: value as WebSearchPrimaryProvider })}
            options={PRIMARY_PROVIDER_OPTIONS}
            disabled={saving}
          />
        </SettingsCard>

        <SettingsCard divided={false}>
          <div className="px-4 pt-3 text-xs text-muted-foreground">
            降级顺序：靠前的引擎优先尝试，失败（限流 / 验证码 / 超时 / 网络错误）自动切换到下一个。
          </div>
          {settings.fallbackOrder.map((id, index) => {
            const provider = settings.providers[id]
            return (
              <div
                key={id}
                className="flex items-center gap-3 border-b border-border/40 px-4 py-2.5 last:border-b-0"
              >
                <span className="w-5 shrink-0 text-right text-xs tabular-nums text-muted-foreground/70">
                  {index + 1}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium text-foreground">{providerLabel(id)}</div>
                  <div className="truncate text-xs text-muted-foreground">
                    {provider ? describeProviderStatus(provider) : '未配置'}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`上移 ${providerLabel(id)}`}
                    disabled={saving || index === 0}
                    onClick={() => void handleMoveFallback(id, 'up')}
                  >
                    <ArrowUp className="size-3.5" />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`下移 ${providerLabel(id)}`}
                    disabled={saving || index === settings.fallbackOrder.length - 1}
                    onClick={() => void handleMoveFallback(id, 'down')}
                  >
                    <ArrowDown className="size-3.5" />
                  </Button>
                </div>
              </div>
            )
          })}
        </SettingsCard>
      </SettingsSection>

      {/* 引擎密钥与端点 */}
      <SettingsSection
        title="引擎密钥与端点"
        description="API Key 与鉴权 Header 通过系统密钥存储加密保存；页面只显示脱敏后缀，不会回显明文。"
      >
        <SettingsCard>
          {WEB_SEARCH_API_KEY_PROVIDER_IDS.map((id) => {
            const provider = settings.providers[id]
            return provider ? (
              <ApiKeyProviderRow
                key={id}
                provider={provider}
                saving={saving}
                onPatch={(patch) => patchProvider(id, patch)}
              />
            ) : null
          })}
          {settings.providers.searxng && (
            <SearxngProviderRow
              provider={settings.providers.searxng}
              saving={saving}
              onPatch={(patch) => patchProvider('searxng', patch)}
            />
          )}
        </SettingsCard>
        <div className="rounded-lg bg-muted/55 px-4 py-3 text-sm text-muted-foreground shadow-sm">
          免密钥内置引擎（DuckDuckGo / Bing）无需配置即可使用，可被前面的引擎降级兜底。
        </div>
      </SettingsSection>

      {/* 代理策略 */}
      <SettingsSection
        title="代理策略"
        description="联网搜索与网页抓取都会继承全局代理；也可为单个引擎单独选择直连或自定义代理。"
      >
        <SettingsCard divided={false}>
          {WEB_SEARCH_PROVIDER_IDS.map((id) => {
            const provider = settings.providers[id]
            return provider ? (
              <ProviderProxyRow
                key={id}
                provider={provider}
                saving={saving}
                onPatch={(patch) => patchProvider(id, patch)}
              />
            ) : null
          })}
        </SettingsCard>
      </SettingsSection>

      {/* 连通性诊断 */}
      <SettingsSection
        title="连通性诊断"
        description="使用当前保存的配置实际发起一次搜索，显示耗时、命中条数与是否触发降级。"
        action={
          <Button type="button" variant="outline" size="sm" onClick={() => void handleTest()} disabled={testing || saving}>
            {testing
              ? <Loader2 className="mr-1.5 size-3.5 animate-spin" />
              : <TestTube2 className="mr-1.5 size-3.5" />}
            测试搜索
          </Button>
        }
      >
        <SettingsCard>
          <SettingsInput
            label="测试查询（可选）"
            description="留空时使用默认查询「Proma 桌面 Agent」。"
            value={testQuery}
            onChange={setTestQuery}
            placeholder="Proma 桌面 Agent"
            disabled={testing}
          />
          <div className="space-y-3 px-4 py-3">
            {testing && (
              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <Search className="size-4 animate-spin" />
                正在测试搜索连通性...
              </div>
            )}

            {!testing && !testResult && (
              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <Info className="size-4 shrink-0" />
                点击「测试搜索」验证当前配置的引擎是否可用，以及降级链是否按预期工作。
              </div>
            )}

            {!testing && testResult && (
              <div className="space-y-2">
                <div className="flex items-center gap-2 text-sm">
                  {testResult.ok
                    ? <CheckCircle2 className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                    : <XCircle className="size-4 shrink-0 text-destructive" />}
                  <span className={testResult.ok ? 'text-foreground' : 'text-destructive'}>
                    {summarizeTestResult(testResult)}
                  </span>
                </div>

                {testResult.triedProviders.length > 0 && (
                  <ul className="space-y-1 rounded-md bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                    {testResult.triedProviders.map((entry, index) => (
                      <li key={`${entry.provider}-${index}`} className="break-words">
                        {formatTriedProvider(entry)}
                      </li>
                    ))}
                  </ul>
                )}

                {testResult.sampleResults.length > 0 && (
                  <ul className="space-y-1.5">
                    {testResult.sampleResults.map((item, index) => (
                      <li key={`${item.url}-${index}`} className="rounded-md bg-muted/20 px-3 py-2">
                        <button
                          type="button"
                          onClick={() => void window.electronAPI.openExternal(item.url)}
                          className="group flex items-start gap-1.5 text-left text-xs font-medium text-foreground/85 hover:text-primary"
                        >
                          <span className="line-clamp-1">{item.title}</span>
                          <ExternalLink className="mt-0.5 size-3 shrink-0 opacity-60 group-hover:opacity-100" />
                        </button>
                        <div className="truncate font-mono text-[11px] text-primary/60">{item.url}</div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        </SettingsCard>
      </SettingsSection>

      {saving && (
        <p className="text-xs text-muted-foreground">正在保存联网搜索设置...</p>
      )}
    </div>
  )
}
