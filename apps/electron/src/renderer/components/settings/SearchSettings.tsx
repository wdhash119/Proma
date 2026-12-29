/**
 * SearchSettings — 网络与搜索设置页
 *
 * 合并原「代理设置」与「联网搜索」设置页：
 * 1. 联网搜索：主引擎选择、降级顺序与引擎行内快捷操作（启用开关、API Key / SearXNG 端点弹窗、单引擎代理策略弹窗）
 * 2. 全局代理：系统代理 / 手动代理（供 AI API 与继承全局代理的搜索引擎共用）
 * 3. 连通性诊断：一键「测试搜索」验证引擎链路与耗时
 *
 * 安全约定：页面只展示 hasApiKey 与脱敏后缀；密钥输入框始终为空，只有用户主动输入新值
 * 并点击保存时才会把新密钥发送给主进程（主进程加密落盘，不再回显明文）。
 */

import * as React from 'react'
import {
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  ExternalLink,
  Globe,
  Info,
  KeyRound,
  Loader2,
  RefreshCw,
  Search,
  Server,
  TestTube2,
  XCircle,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  type WebSearchPrimaryProvider,
  type WebSearchProviderId,
  type WebSearchProviderPatch,
  type WebSearchProviderView,
  type WebSearchProxyMode,
  type WebSearchSettingsUpdate,
  type WebSearchSettingsView,
  type WebSearchTestResult,
} from '@proma/shared'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Switch } from '@/components/ui/switch'
import {
  SettingsCard,
  SettingsInput,
  SettingsSecretInput,
  SettingsSection,
  SettingsSelect,
} from './primitives'
import { ProxySettings } from './ProxySettings'
import {
  PRIMARY_PROVIDER_OPTIONS,
  PROVIDER_DESCRIPTIONS,
  PROXY_MODE_OPTIONS,
  describeProviderStatus,
  formatProxyModeBadge,
  formatTriedProvider,
  isApiKeyProvider,
  moveFallbackProvider,
  providerLabel,
  summarizeTestResult,
} from './search-settings-ui'

type PatchHandler = (patch: WebSearchProviderPatch) => Promise<boolean>

type ActiveDialog =
  | { type: 'apiKey'; providerId: WebSearchProviderId }
  | { type: 'searxng' }
  | { type: 'proxy'; providerId: WebSearchProviderId }
  | null

interface ApiKeyDialogProps {
  open: boolean
  provider: WebSearchProviderView | null
  saving: boolean
  onOpenChange: (open: boolean) => void
  onPatch: PatchHandler
}

/** API Key 配置弹窗：只显示脱敏状态，输入新值后显式保存。 */
function ApiKeyDialog({
  open,
  provider,
  saving,
  onOpenChange,
  onPatch,
}: ApiKeyDialogProps): React.ReactElement {
  const [draft, setDraft] = React.useState('')

  React.useEffect(() => {
    if (open) setDraft('')
  }, [open, provider?.id])

  if (!provider) {
    return <Dialog open={false} onOpenChange={onOpenChange} />
  }

  const label = providerLabel(provider.id)
  const status = describeProviderStatus(provider)

  const handleSave = async (): Promise<void> => {
    const value = draft.trim()
    if (!value) return
    const ok = await onPatch({ apiKey: value })
    if (ok) {
      setDraft('')
      onOpenChange(false)
    }
  }

  const handleClear = async (): Promise<void> => {
    const ok = await onPatch({ apiKey: '' })
    if (ok) {
      setDraft('')
      onOpenChange(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[460px]">
        <DialogHeader>
          <DialogTitle>配置 {label} API Key</DialogTitle>
          <DialogDescription>
            {PROVIDER_DESCRIPTIONS[provider.id]} 密钥通过系统密钥存储加密保存，留空不会修改已保存密钥。
          </DialogDescription>
        </DialogHeader>

        <SettingsCard>
          <SettingsSecretInput
            label={`${label} API Key`}
            description={`当前状态：${status}。`}
            value={draft}
            onChange={setDraft}
            placeholder={provider.hasApiKey ? '输入新的 API Key 以替换' : '粘贴 API Key'}
            disabled={saving}
          />
        </SettingsCard>

        <DialogFooter className="gap-2 sm:justify-between">
          <div>
            {provider.hasApiKey && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="text-destructive hover:text-destructive"
                disabled={saving}
                onClick={() => void handleClear()}
              >
                清除密钥
              </Button>
            )}
          </div>
          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={saving}
              onClick={() => onOpenChange(false)}
            >
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={saving || draft.trim().length === 0}
              onClick={() => void handleSave()}
            >
              {saving && <Loader2 className="mr-1.5 size-3.5 animate-spin" />}
              保存密钥
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

interface SearxngDialogProps {
  open: boolean
  provider: WebSearchProviderView | null
  saving: boolean
  onOpenChange: (open: boolean) => void
  onPatch: PatchHandler
}

/** SearXNG 服务端点配置弹窗：服务地址 + 可选鉴权 Header 名与值。 */
function SearxngDialog({
  open,
  provider,
  saving,
  onOpenChange,
  onPatch,
}: SearxngDialogProps): React.ReactElement {
  const [baseUrl, setBaseUrl] = React.useState('')
  const [headerName, setHeaderName] = React.useState('')
  const [headerValue, setHeaderValue] = React.useState('')

  React.useEffect(() => {
    if (open && provider) {
      setBaseUrl(provider.baseUrl ?? '')
      setHeaderName(provider.headerName ?? '')
      setHeaderValue('')
    }
  }, [open, provider])

  if (!provider) {
    return <Dialog open={false} onOpenChange={onOpenChange} />
  }

  const dirty =
    baseUrl.trim() !== (provider.baseUrl ?? '') ||
    headerName.trim() !== (provider.headerName ?? '') ||
    headerValue.trim().length > 0

  const handleSave = async (): Promise<void> => {
    const ok = await onPatch({
      baseUrl: baseUrl.trim(),
      headerName: headerName.trim(),
      ...(headerValue.trim() ? { headerValue: headerValue.trim() } : {}),
    })
    if (ok) {
      setHeaderValue('')
      onOpenChange(false)
    }
  }

  const handleClearHeaderValue = async (): Promise<void> => {
    const ok = await onPatch({ headerValue: '' })
    if (ok) {
      setHeaderValue('')
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[500px]">
        <DialogHeader>
          <DialogTitle>配置 SearXNG 服务端点</DialogTitle>
          <DialogDescription>
            {PROVIDER_DESCRIPTIONS.searxng} 鉴权 Header 值加密保存，页面仅显示脱敏尾号。
          </DialogDescription>
        </DialogHeader>

        <SettingsCard>
          <SettingsInput
            label="SearXNG 服务地址"
            description={`当前状态：${describeProviderStatus(provider)}。`}
            value={baseUrl}
            onChange={setBaseUrl}
            placeholder="http://127.0.0.1:8080"
            disabled={saving}
          />
          <SettingsInput
            label="鉴权 Header 名（可选）"
            description="自建服务需要额外鉴权时填写，例如 Authorization；不需要时留空。"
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
        </SettingsCard>

        <DialogFooter className="gap-2 sm:justify-between">
          <div>
            {provider.hasHeaderValue && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="text-destructive hover:text-destructive"
                disabled={saving}
                onClick={() => void handleClearHeaderValue()}
              >
                清除 Header 值
              </Button>
            )}
          </div>
          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={saving}
              onClick={() => onOpenChange(false)}
            >
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={saving || !dirty}
              onClick={() => void handleSave()}
            >
              {saving && <Loader2 className="mr-1.5 size-3.5 animate-spin" />}
              保存配置
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

interface ProviderProxyDialogProps {
  open: boolean
  provider: WebSearchProviderView | null
  saving: boolean
  onOpenChange: (open: boolean) => void
  onPatch: PatchHandler
}

/** 单引擎代理策略配置弹窗：继承全局 / 直连 / 自定义代理地址。 */
function ProviderProxyDialog({
  open,
  provider,
  saving,
  onOpenChange,
  onPatch,
}: ProviderProxyDialogProps): React.ReactElement {
  const [mode, setMode] = React.useState<WebSearchProxyMode>('inherit')
  const [customUrl, setCustomUrl] = React.useState('')

  React.useEffect(() => {
    if (open && provider) {
      setMode(provider.proxyMode)
      setCustomUrl(provider.proxyUrl ?? '')
    }
  }, [open, provider])

  if (!provider) {
    return <Dialog open={false} onOpenChange={onOpenChange} />
  }

  const label = providerLabel(provider.id)
  const dirty =
    mode !== provider.proxyMode ||
    (mode === 'custom' && customUrl.trim() !== (provider.proxyUrl ?? ''))
  const customMissing = mode === 'custom' && customUrl.trim().length === 0

  const handleSave = async (): Promise<void> => {
    if (customMissing) return
    const patch: WebSearchProviderPatch =
      mode === 'custom'
        ? { proxyMode: mode, proxyUrl: customUrl.trim() }
        : { proxyMode: mode }
    const ok = await onPatch(patch)
    if (ok) {
      onOpenChange(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[460px]">
        <DialogHeader>
          <DialogTitle>{label} 代理策略</DialogTitle>
          <DialogDescription>
            {provider.id === 'bocha' || provider.id === 'searxng'
              ? '国内直连或本地自建服务建议选择「直连」。'
              : '默认继承下方全局代理设置；也可为此引擎单独指定直连或独立代理。'}
          </DialogDescription>
        </DialogHeader>

        <SettingsCard>
          <SettingsSelect
            label="代理策略"
            value={mode}
            onValueChange={(value) => setMode(value as WebSearchProxyMode)}
            options={PROXY_MODE_OPTIONS}
            disabled={saving}
          />
          {mode === 'custom' && (
            <SettingsInput
              label="自定义代理地址"
              description="格式：http://host:port 或 https://host:port"
              value={customUrl}
              onChange={setCustomUrl}
              placeholder="http://127.0.0.1:7890"
              disabled={saving}
              error={customMissing ? '请填写自定义代理地址' : undefined}
            />
          )}
        </SettingsCard>

        <DialogFooter className="gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={saving}
            onClick={() => onOpenChange(false)}
          >
            取消
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={saving || !dirty || customMissing}
            onClick={() => void handleSave()}
          >
            {saving && <Loader2 className="mr-1.5 size-3.5 animate-spin" />}
            保存策略
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function SearchSettings(): React.ReactElement {
  const [settings, setSettings] = React.useState<WebSearchSettingsView | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [saving, setSaving] = React.useState(false)
  const [activeDialog, setActiveDialog] = React.useState<ActiveDialog>(null)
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
    async (providerId: WebSearchProviderId, patch: WebSearchProviderPatch): Promise<boolean> => {
      return applyUpdate({ providers: { [providerId]: patch } })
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
      <div className="space-y-6">
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          正在加载联网搜索设置...
        </div>
        <ProxySettings />
      </div>
    )
  }

  // 错误 / 空状态：提供重试入口，不留空白页面，并保留全局代理配置可用
  if (!settings) {
    return (
      <div className="space-y-6">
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
        <ProxySettings />
      </div>
    )
  }

  const primaryProvider = settings.primaryProvider
  const apiKeyDialogProvider =
    activeDialog?.type === 'apiKey' ? (settings.providers[activeDialog.providerId] ?? null) : null
  const proxyDialogProvider =
    activeDialog?.type === 'proxy' ? (settings.providers[activeDialog.providerId] ?? null) : null
  const searxngProvider = settings.providers.searxng ?? null

  return (
    <div className="space-y-6">
      {/* 1. 联网搜索：主引擎 + 降级顺序与行内快捷配置 */}
      <SettingsSection
        title="联网搜索"
        description="配置搜索主引擎、降级顺序与各引擎密钥/端点及代理策略；未配置密钥时自动使用免密钥内置引擎（DuckDuckGo → Bing）。"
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
          <div className="border-b border-border/40 px-4 py-3 text-xs text-muted-foreground">
            降级顺序：靠前的引擎优先尝试，失败（限流 / 验证码 / 超时 / 网络错误）自动切换到下一个。点击右侧按钮可配置密钥、端点与单引擎代理策略。
          </div>
          {settings.fallbackOrder.map((id, index) => {
            const provider = settings.providers[id]
            const enabled = provider?.enabled ?? true
            const needsApiKey = isApiKeyProvider(id)
            const isSearxng = id === 'searxng'
            const hasKey = Boolean(provider?.hasApiKey)
            const hasEndpoint = Boolean(provider?.baseUrl)
            const hasCustomProxy = provider ? provider.proxyMode !== 'inherit' : false

            return (
              <div
                key={id}
                className={cn(
                  'flex flex-wrap items-center gap-3 border-b border-border/40 px-4 py-2.5 last:border-b-0 transition-opacity',
                  !enabled && 'opacity-60',
                )}
              >
                <span className="w-5 shrink-0 text-right text-xs tabular-nums text-muted-foreground/70">
                  {index + 1}
                </span>

                <div className="min-w-[160px] flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-sm font-medium text-foreground">{providerLabel(id)}</span>
                    {primaryProvider === id && (
                      <Badge variant="secondary" className="px-1.5 py-0 text-[10px] font-medium">
                        主引擎
                      </Badge>
                    )}
                    {!enabled && (
                      <Badge variant="outline" className="px-1.5 py-0 text-[10px] font-normal text-muted-foreground">
                        已停用
                      </Badge>
                    )}
                  </div>
                  <div className="truncate text-xs text-muted-foreground">
                    {provider ? describeProviderStatus(provider) : '未配置'}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  {needsApiKey && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-7 gap-1.5 px-2.5 text-xs"
                      disabled={saving}
                      onClick={() => setActiveDialog({ type: 'apiKey', providerId: id })}
                    >
                      <KeyRound className="size-3.5" />
                      <span>密钥</span>
                      {hasKey && (
                        <span
                          aria-label="已配置密钥"
                          className="size-1.5 rounded-full bg-emerald-500 dark:bg-emerald-400"
                        />
                      )}
                    </Button>
                  )}

                  {isSearxng && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-7 gap-1.5 px-2.5 text-xs"
                      disabled={saving}
                      onClick={() => setActiveDialog({ type: 'searxng' })}
                    >
                      <Server className="size-3.5" />
                      <span>端点</span>
                      {hasEndpoint && (
                        <span
                          aria-label="已配置端点"
                          className="size-1.5 rounded-full bg-emerald-500 dark:bg-emerald-400"
                        />
                      )}
                    </Button>
                  )}

                  {provider && (
                    <Button
                      type="button"
                      variant={hasCustomProxy ? 'secondary' : 'outline'}
                      size="sm"
                      className="h-7 gap-1.5 px-2.5 text-xs"
                      disabled={saving}
                      onClick={() => setActiveDialog({ type: 'proxy', providerId: id })}
                    >
                      <Globe className="size-3.5" />
                      <span>{formatProxyModeBadge(provider)}</span>
                    </Button>
                  )}

                  <div className="mx-1 flex items-center" title={enabled ? '参与降级链' : '已停用（不参与降级链）'}>
                    <Switch
                      checked={enabled}
                      disabled={saving}
                      aria-label={`启用 ${providerLabel(id)}`}
                      onCheckedChange={(nextEnabled) => void patchProvider(id, { enabled: nextEnabled })}
                    />
                  </div>

                  <div className="flex items-center gap-0.5">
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
              </div>
            )
          })}
        </SettingsCard>

        <div className="rounded-lg bg-muted/55 px-4 py-2.5 text-xs text-muted-foreground shadow-sm">
          免密钥内置引擎（DuckDuckGo / Bing）无需配置即可使用；API Key 与鉴权 Header 均经系统密钥存储加密保存。
        </div>
      </SettingsSection>

      {/* 2. 全局代理设置（位于连通性诊断上方） */}
      <ProxySettings />

      {/* 3. 连通性诊断 */}
      <SettingsSection
        title="连通性诊断"
        description="使用当前保存的搜索与代理配置实际发起一次搜索，显示耗时、命中条数与是否触发降级。"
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

      {/* 弹窗：API Key 配置 */}
      <ApiKeyDialog
        open={activeDialog?.type === 'apiKey'}
        provider={apiKeyDialogProvider}
        saving={saving}
        onOpenChange={(open) => {
          if (!open) setActiveDialog(null)
        }}
        onPatch={(patch) =>
          activeDialog?.type === 'apiKey'
            ? patchProvider(activeDialog.providerId, patch)
            : Promise.resolve(false)
        }
      />

      {/* 弹窗：SearXNG 端点配置 */}
      <SearxngDialog
        open={activeDialog?.type === 'searxng'}
        provider={searxngProvider}
        saving={saving}
        onOpenChange={(open) => {
          if (!open) setActiveDialog(null)
        }}
        onPatch={(patch) => patchProvider('searxng', patch)}
      />

      {/* 弹窗：单引擎代理策略配置 */}
      <ProviderProxyDialog
        open={activeDialog?.type === 'proxy'}
        provider={proxyDialogProvider}
        saving={saving}
        onOpenChange={(open) => {
          if (!open) setActiveDialog(null)
        }}
        onPatch={(patch) =>
          activeDialog?.type === 'proxy'
            ? patchProvider(activeDialog.providerId, patch)
            : Promise.resolve(false)
        }
      />
    </div>
  )
}
