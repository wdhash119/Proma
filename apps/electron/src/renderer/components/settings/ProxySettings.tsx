/**
 * ProxySettings — 全局代理配置区块
 *
 * 嵌入在「网络与搜索」设置页中（位于连通性诊断上方），
 * 支持系统代理自动检测和手动配置；所有 AI API 请求与默认策略的联网搜索都会复用此处配置。
 */

import * as React from 'react'
import { useAtom, useSetAtom } from 'jotai'
import { Globe, Loader2, CheckCircle2, XCircle, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  SettingsSection,
  SettingsCard,
  SettingsToggle,
  SettingsInput,
} from './primitives'
import { proxyConfigAtom, loadProxyConfigAtom, updateProxyConfigAtom } from '@/atoms/proxy-atoms'
import { cn } from '@/lib/utils'

export function ProxySettings(): React.ReactElement {
  const [config, setConfig] = useAtom(proxyConfigAtom)
  const loadProxyConfig = useSetAtom(loadProxyConfigAtom)
  const updateProxyConfig = useSetAtom(updateProxyConfigAtom)

  const [detecting, setDetecting] = React.useState(false)
  const [detectResult, setDetectResult] = React.useState<{ success: boolean; message: string } | null>(null)

  React.useEffect(() => {
    void loadProxyConfig()
  }, [loadProxyConfig])

  /** 更新代理配置（本地状态 + 持久化） */
  const handleUpdate = async (updates: Partial<NonNullable<typeof config>>): Promise<void> => {
    if (!config) return
    const updated = { ...config, ...updates }
    setConfig(updated)
    try {
      await updateProxyConfig(updated)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error('[代理设置] 更新失败:', error)
      toast.error(`保存全局代理设置失败：${message}`)
    }
  }

  /** 检测系统代理 */
  const handleDetectSystemProxy = async (): Promise<void> => {
    setDetecting(true)
    setDetectResult(null)

    try {
      const result = await window.electronAPI.detectSystemProxy()
      setDetectResult({
        success: result.success,
        message: result.success
          ? `检测到系统代理：${result.proxyUrl}`
          : result.message,
      })
    } catch {
      setDetectResult({
        success: false,
        message: '检测失败',
      })
    } finally {
      setDetecting(false)
    }
  }

  return (
    <SettingsSection
      title="全局代理"
      description="配置后所有 AI API 请求，以及代理策略为「继承全局」的搜索引擎都会通过此处代理发送。"
    >
      {!config ? (
        <SettingsCard>
          <div className="flex items-center gap-2 px-4 py-4 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            <span>正在加载全局代理配置...</span>
          </div>
        </SettingsCard>
      ) : (
        <SettingsCard divided={false}>
          <SettingsToggle
            label="启用全局代理"
            description="开启后可选择自动检测系统代理，或手动指定 HTTP/HTTPS 代理地址。"
            checked={config.enabled}
            onCheckedChange={(enabled) => void handleUpdate({ enabled })}
          />

          {config.enabled && (
            <>
              <div className="border-t border-border/50" />

              {/* 系统代理选项 */}
              <div
                className={cn(
                  'flex items-start gap-3 px-4 py-3 cursor-pointer transition-colors hover:bg-muted/50',
                  config.mode === 'system' && 'bg-muted/35',
                )}
                onClick={() => void handleUpdate({ mode: 'system' })}
              >
                <input
                  type="radio"
                  name="global-proxy-mode"
                  checked={config.mode === 'system'}
                  onChange={() => void handleUpdate({ mode: 'system' })}
                  className="mt-0.5 size-4 accent-foreground cursor-pointer"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 text-sm font-medium text-foreground">
                    <Globe className="size-4 shrink-0" />
                    <span>系统代理（推荐）</span>
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">
                    自动读取操作系统的代理设置（Windows Internet 选项、macOS 网络偏好设置等）
                  </p>
                  {config.mode === 'system' && (
                    <div className="mt-3 flex flex-wrap items-center gap-3">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={(e) => {
                          e.stopPropagation()
                          void handleDetectSystemProxy()
                        }}
                        disabled={detecting}
                      >
                        {detecting ? (
                          <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                        ) : (
                          <RefreshCw className="mr-1.5 size-3.5" />
                        )}
                        检测系统代理
                      </Button>
                      {detectResult && (
                        <div
                          className={cn(
                            'flex items-center gap-1.5 text-xs',
                            detectResult.success
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : 'text-muted-foreground',
                          )}
                        >
                          {detectResult.success ? (
                            <CheckCircle2 className="size-3.5 shrink-0" />
                          ) : (
                            <XCircle className="size-3.5 shrink-0" />
                          )}
                          <span className="break-all">{detectResult.message}</span>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>

              <div className="border-t border-border/50" />

              {/* 手动配置选项 */}
              <div
                className={cn(
                  'px-4 py-3 cursor-pointer transition-colors hover:bg-muted/50',
                  config.mode === 'manual' && 'bg-muted/35',
                )}
                onClick={() => void handleUpdate({ mode: 'manual' })}
              >
                <div className="flex items-start gap-3">
                  <input
                    type="radio"
                    name="global-proxy-mode"
                    checked={config.mode === 'manual'}
                    onChange={() => void handleUpdate({ mode: 'manual' })}
                    className="mt-0.5 size-4 accent-foreground cursor-pointer"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium text-foreground">手动配置</div>
                    <p className="mt-1 text-xs text-muted-foreground">
                      手动输入全局代理地址和端口
                    </p>
                  </div>
                </div>
                {config.mode === 'manual' && (
                  <div
                    className="mt-2 ml-4"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <SettingsInput
                      label=""
                      value={config.manualUrl}
                      onChange={(value) => void handleUpdate({ manualUrl: value })}
                      placeholder="http://127.0.0.1:7890"
                      description="格式：http://host:port 或 https://host:port"
                    />
                  </div>
                )}
              </div>
            </>
          )}
        </SettingsCard>
      )}
    </SettingsSection>
  )
}
