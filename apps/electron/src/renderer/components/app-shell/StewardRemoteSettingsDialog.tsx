/**
 * 管家「远程指挥设置」弹窗。
 *
 * 远程指挥默认是 fail-closed：白名单为空时任何外部消息都不放行。渲染层此前没有
 * 授权入口，用户无法把自己加进白名单。这里只改 remote 两字段，其他管家配置
 * （管辖范围、验收策略）原样保留。
 */

import * as React from 'react'
import type { StewardRemoteConfig } from '@proma/shared'
import { Loader2, ShieldCheck } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '../ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog'
import { Label } from '../ui/label'
import { Switch } from '../ui/switch'
import { Textarea } from '../ui/textarea'
import {
  createStewardRemoteDraft,
  parseAllowedSenderIds,
  toStewardRemotePatch,
} from '@/lib/steward-remote-form'

interface StewardRemoteSettingsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message
  return '未知错误'
}

export function StewardRemoteSettingsDialog({
  open,
  onOpenChange,
}: StewardRemoteSettingsDialogProps): React.ReactElement {
  const switchId = React.useId()
  const textareaId = React.useId()
  const [loading, setLoading] = React.useState(false)
  const [saving, setSaving] = React.useState(false)
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const [directMessageOnly, setDirectMessageOnly] = React.useState(true)
  const [senderIdsText, setSenderIdsText] = React.useState('')

  const applyRemote = React.useCallback((remote: StewardRemoteConfig): void => {
    const draft = createStewardRemoteDraft(remote)
    setDirectMessageOnly(draft.directMessageOnly)
    setSenderIdsText(draft.allowedSenderIdsText)
  }, [])

  React.useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    void window.electronAPI
      .getStewardConfig()
      .then((config) => {
        if (cancelled) return
        applyRemote(config.remote)
      })
      .catch((error: unknown) => {
        if (cancelled) return
        setLoadError(getErrorMessage(error))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, applyRemote])

  const parsedSenderIds = React.useMemo(
    () => parseAllowedSenderIds(senderIdsText),
    [senderIdsText],
  )

  const handleSave = React.useCallback(async (): Promise<void> => {
    setSaving(true)
    try {
      await window.electronAPI.updateStewardConfig({
        remote: toStewardRemotePatch({ directMessageOnly, allowedSenderIdsText: senderIdsText }),
      })
      toast.success('智能会话远程设置已保存')
      onOpenChange(false)
    } catch (error) {
      toast.error(`保存失败：${getErrorMessage(error)}`)
    } finally {
      setSaving(false)
    }
  }, [directMessageOnly, senderIdsText, onOpenChange])

  return (
    <Dialog open={open} onOpenChange={(next) => {
      if (saving && !next) return
      onOpenChange(next)
    }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ShieldCheck size={18} className="text-primary/80" />
            智能会话远程设置
          </DialogTitle>
          <DialogDescription>
            智能会话只接受白名单内发送者的远程指挥。除这里授权的发送者外，其他来源一律拒绝。
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-5 py-1">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0 space-y-1">
              <Label htmlFor={switchId} className="text-sm font-medium">
                仅接受私聊
              </Label>
              <p className="text-xs leading-5 text-muted-foreground">
                开启后群聊消息一律拒绝，只有私聊能驱动智能会话。
              </p>
            </div>
            <Switch
              id={switchId}
              checked={directMessageOnly}
              onCheckedChange={setDirectMessageOnly}
              disabled={loading || saving}
              aria-label="仅接受私聊"
            />
          </div>

          <div className="space-y-2">
            <div className="flex items-baseline justify-between gap-3">
              <Label htmlFor={textareaId} className="text-sm font-medium">
                允许的发送者 ID
              </Label>
              <span className="text-xs text-muted-foreground">
                {loading ? '读取中…' : `已授权 ${parsedSenderIds.length} 个`}
              </span>
            </div>
            <Textarea
              id={textareaId}
              value={senderIdsText}
              onChange={(event) => setSenderIdsText(event.target.value)}
              placeholder={'每行一个发送者 ID\n例如：wxid_abc123'}
              rows={5}
              disabled={loading || saving}
              spellCheck={false}
              className="font-mono text-[13px]"
            />
            <p className="text-xs leading-5 text-muted-foreground">
              发送者 ID 可从微信 <code className="rounded bg-foreground/[0.06] px-1 py-0.5">/ls</code>{' '}
              列表尾部或拒答回复中查看；白名单为空时，智能会话会拒绝所有远程指挥。
            </p>
            {loadError ? (
              <p className="text-xs leading-5 text-destructive">读取配置失败：{loadError}</p>
            ) : null}
          </div>
        </div>

        <DialogFooter>
          <Button
            variant="outline"
            type="button"
            onClick={() => onOpenChange(false)}
            disabled={saving}
          >
            取消
          </Button>
          <Button type="button" onClick={() => void handleSave()} disabled={loading || saving}>
            {saving ? <Loader2 className="animate-spin" size={14} /> : null}
            保存
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
