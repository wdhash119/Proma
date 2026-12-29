/**
 * GlobalMemoryEmbeddingCard — 全局本地/局域网 Embedding 语义路配置卡片
 *
 * 独立于具体工作区（所有项目共用），始终在「记忆管理」设置页可见，
 * 避免切换到「全局画像」时找不到全局 Embedding 开关。
 */

import * as React from 'react'
import { Cpu, Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import type { MemoryEmbeddingSettings } from '@proma/shared'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { SettingsCard } from './primitives'

const DEFAULT_LOCAL_EMBED_ENDPOINT_HINT = 'http://127.0.0.1:8000/v1'

export function GlobalMemoryEmbeddingCard(): React.ReactElement {
  const [embeddingSettings, setEmbeddingSettings] = React.useState<MemoryEmbeddingSettings | null>(null)
  const [baseUrlDraft, setBaseUrlDraft] = React.useState('')
  const [modelDraft, setModelDraft] = React.useState('')
  const [saving, setSaving] = React.useState(false)
  const savedDraftRef = React.useRef<{ baseUrl: string; model: string } | null>(null)

  React.useEffect(() => {
    let cancelled = false
    window.electronAPI.getMemoryEmbeddingSettings()
      .then((next) => {
        if (cancelled) return
        setEmbeddingSettings(next)
        const savedBaseUrl = next.baseUrl ?? ''
        const savedModel = next.model ?? ''
        setBaseUrlDraft(savedBaseUrl)
        setModelDraft(savedModel)
        savedDraftRef.current = { baseUrl: savedBaseUrl, model: savedModel }
      })
      .catch((error) => {
        if (!cancelled) {
          console.error('[GlobalMemoryEmbeddingCard] 加载全局 Embedding 设置失败:', error)
        }
      })
    return () => { cancelled = true }
  }, [])

  const enabled = embeddingSettings?.enabled === true
  const configDirty =
    baseUrlDraft.trim() !== (savedDraftRef.current?.baseUrl ?? '') ||
    modelDraft.trim() !== (savedDraftRef.current?.model ?? '')

  const handleToggleEnabled = async (nextEnabled: boolean): Promise<void> => {
    if (!embeddingSettings || saving) return
    setSaving(true)
    try {
      const updated = await window.electronAPI.updateMemoryEmbeddingSettings({ enabled: nextEnabled })
      setEmbeddingSettings(updated)
      toast.success(
        updated.enabled
          ? '已开启全局本地/局域网 Embedding 语义路（所有项目共用，不可用时自动降级）'
          : '已关闭全局本地/局域网 Embedding 语义路',
      )
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '更新全局 Embedding 开关失败')
    } finally {
      setSaving(false)
    }
  }

  const handleSaveConfig = async (): Promise<void> => {
    if (!embeddingSettings || saving) return
    setSaving(true)
    try {
      const updated = await window.electronAPI.updateMemoryEmbeddingSettings({
        baseUrl: baseUrlDraft.trim(),
        model: modelDraft.trim(),
      })
      setEmbeddingSettings(updated)
      const savedBaseUrl = updated.baseUrl ?? ''
      const savedModel = updated.model ?? ''
      setBaseUrlDraft(savedBaseUrl)
      setModelDraft(savedModel)
      savedDraftRef.current = { baseUrl: savedBaseUrl, model: savedModel }
      toast.success('已保存全局 Embedding 服务配置（对所有项目生效）')
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '保存全局 Embedding 配置失败')
    } finally {
      setSaving(false)
    }
  }

  const handleToggleOllamaFallback = async (nextEnabled: boolean): Promise<void> => {
    if (!embeddingSettings || saving) return
    setSaving(true)
    try {
      const updated = await window.electronAPI.updateMemoryEmbeddingSettings({
        ollamaFallbackEnabled: nextEnabled,
      })
      setEmbeddingSettings(updated)
      toast.success(
        updated.ollamaFallbackEnabled
          ? '已开启 OpenAI 兼容端点失败时回退 Ollama /api/embed'
          : '已关闭 Ollama 回退（仅请求 OpenAI 兼容 /v1/embeddings）',
      )
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '更新 Ollama 回退开关失败')
    } finally {
      setSaving(false)
    }
  }

  return (
    <SettingsCard divided={false}>
      <div className="space-y-3 p-4">
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 text-sm font-medium text-foreground">
              <Cpu className="size-4 shrink-0 text-muted-foreground" />
              <span>全局 Embedding 语义检索</span>
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              所有项目共用，优先请求本机或局域网 OpenAI 兼容 `/v1/embeddings`；服务不可用时自动降级为关键词检索。
            </p>
          </div>
          <Switch
            checked={enabled}
            disabled={saving || !embeddingSettings}
            aria-label="启用全局 Embedding 语义检索"
            onCheckedChange={(checked) => void handleToggleEnabled(checked)}
          />
        </div>

        {enabled && (
          <div className="space-y-3 border-t border-border/50 pt-3">
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <div className="space-y-1">
                <label className="text-xs font-medium text-foreground">服务地址（Base URL）</label>
                <Input
                  value={baseUrlDraft}
                  disabled={saving}
                  onChange={(e) => setBaseUrlDraft(e.target.value)}
                  placeholder={`默认 ${DEFAULT_LOCAL_EMBED_ENDPOINT_HINT}`}
                  className="h-8 text-xs"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium text-foreground">模型名</label>
                <Input
                  value={modelDraft}
                  disabled={saving}
                  onChange={(e) => setModelDraft(e.target.value)}
                  placeholder="默认 bge-m3，如 Qwen3-Embedding-0.6B"
                  className="h-8 text-xs"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                <Switch
                  checked={embeddingSettings?.ollamaFallbackEnabled === true}
                  disabled={saving}
                  aria-label="开启 Ollama /api/embed 回退"
                  onCheckedChange={(checked) => void handleToggleOllamaFallback(checked)}
                />
                <span>OpenAI 兼容端点失败时回退 Ollama `/api/embed`</span>
              </label>

              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={saving || !configDirty}
                onClick={() => void handleSaveConfig()}
              >
                {saving && <Loader2 className="mr-1.5 size-3.5 animate-spin" />}
                保存地址与模型
              </Button>
            </div>
          </div>
        )}
      </div>
    </SettingsCard>
  )
}
