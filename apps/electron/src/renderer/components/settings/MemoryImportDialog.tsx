/**
 * 记忆备份导入对话框：预览备份内容，选择来源项目与导入目的地。
 *
 * 文件选择与解析在主进程完成；这里只负责确认范围并调用 importMemory。
 */

import * as React from 'react'
import { toast } from 'sonner'
import { FileJson, FolderDown, Globe2, Loader2 } from 'lucide-react'
import type {
  MemoryExportBundle,
  MemoryImportDestination,
  MemoryImportPreview,
  MemoryWorkspaceSummary,
} from '@proma/shared'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog'
import type { MemoryImportApplied } from '@/lib/memory-settings-logic'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select'
import { Button } from '../ui/button'
import { Badge } from '../ui/badge'
import { cn } from '@/lib/utils'

interface MemoryImportDialogProps {
  open: boolean
  bundle: MemoryExportBundle | null
  preview: MemoryImportPreview | null
  filePath: string
  /** 弹窗打开时的默认目的地；由调用方在选文件时确定，保持引用稳定。 */
  defaultDestination: MemoryImportDestination
  /** 可选的导入目的地项目列表。 */
  projects: MemoryWorkspaceSummary[]
  onOpenChange: (open: boolean) => void
  /** 导入调用返回后触发，带目标与结果摘要；部分失败时弹窗会保持打开。 */
  onImported: (applied: MemoryImportApplied) => void
}

export function MemoryImportDialog({
  open,
  bundle,
  preview,
  filePath,
  defaultDestination,
  projects,
  onOpenChange,
  onImported,
}: MemoryImportDialogProps): React.ReactElement {
  const [destinationKind, setDestinationKind] = React.useState<'global' | 'workspace'>('global')
  const [destinationSlug, setDestinationSlug] = React.useState('')
  const [sourceSlug, setSourceSlug] = React.useState('')
  const [applying, setApplying] = React.useState(false)

  const selectedSource = preview?.projects.find((project) => project.slug === sourceSlug)
  const canImportGlobal = preview?.globalProfileChars !== undefined
  const canImportProject = (preview?.projects ?? []).some((project) => project.targetCount > 0)

  React.useEffect(() => {
    if (!open || !preview) return
    const firstProject = preview.projects.find((project) => project.targetCount > 0) ?? preview.projects[0]
    setSourceSlug(firstProject?.slug ?? '')
    if (
      canImportProject
      && defaultDestination.kind === 'workspace'
      && projects.some((project) => project.slug === defaultDestination.workspaceSlug)
    ) {
      setDestinationKind('workspace')
      setDestinationSlug(defaultDestination.workspaceSlug)
      return
    }
    if (preview.globalProfileChars !== undefined) {
      setDestinationKind('global')
      setDestinationSlug('')
      return
    }
    const matched = firstProject && projects.find((project) => project.slug === firstProject.slug)
    const fallback = matched ?? projects[0]
    if (fallback) {
      setDestinationKind('workspace')
      setDestinationSlug(fallback.slug)
    } else {
      setDestinationKind('global')
      setDestinationSlug('')
    }
  }, [open, preview, defaultDestination, projects, canImportProject])

  const destinationReady = destinationKind === 'global'
    ? Boolean(canImportGlobal)
    : Boolean(destinationSlug) && canImportProject && Boolean(selectedSource) && (selectedSource?.targetCount ?? 0) > 0

  const handleApply = React.useCallback(async () => {
    if (!bundle) return
    if (destinationKind === 'global' && !canImportGlobal) {
      toast.error('该备份不包含全局画像')
      return
    }
    if (destinationKind === 'workspace' && !destinationSlug) {
      toast.error('请选择导入目标项目')
      return
    }
    if (destinationKind === 'workspace' && (!selectedSource || selectedSource.targetCount === 0)) {
      toast.error('该备份不包含可导入的项目记忆')
      return
    }
    setApplying(true)
    const destination: MemoryImportDestination = destinationKind === 'global'
      ? { kind: 'global' }
      : { kind: 'workspace', workspaceSlug: destinationSlug }
    try {
      const result = await window.electronAPI.importMemory({
        bundle,
        destination,
        ...(destinationKind === 'workspace' && selectedSource ? { sourceProjectSlug: selectedSource.slug } : {}),
      })
      const importedCount = result.imported.length
      const unchangedCount = result.unchanged.length
      const applied: MemoryImportApplied = {
        destination,
        ...(destinationKind === 'workspace' && selectedSource ? { sourceProjectSlug: selectedSource.slug } : {}),
        importedCount,
        unchangedCount,
        failedCount: result.errors.length,
      }
      if (result.errors.length > 0) {
        // 部分失败时保持弹窗，用户可以直接重试；已成功写入的部分不会重复写快照。
        toast.error(`导入完成，但有 ${result.errors.length} 个文件失败：${result.errors[0]?.message ?? ''}`)
        onImported(applied)
        return
      }
      toast.success(`导入完成：写入 ${importedCount} 个文件，${unchangedCount} 个未变化`)
      onImported(applied)
      onOpenChange(false)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '导入记忆失败')
    } finally {
      setApplying(false)
    }
  }, [
    bundle,
    canImportGlobal,
    destinationKind,
    destinationSlug,
    onImported,
    onOpenChange,
    selectedSource,
  ])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[560px]">
        <DialogHeader>
          <DialogTitle>导入记忆备份</DialogTitle>
          <DialogDescription className="break-all text-xs">{filePath}</DialogDescription>
        </DialogHeader>

        <div className="space-y-5 py-1">
          <div className="space-y-2">
            <div className="text-sm font-medium">备份内容</div>
            <div className="rounded-lg border border-border/60 bg-muted/20 p-3 text-sm">
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-2">
                  <Globe2 size={14} />
                  全局画像
                </span>
                <Badge variant="secondary">
                  {preview?.globalProfileChars !== undefined ? `${preview.globalProfileChars} 字` : '未包含'}
                </Badge>
              </div>
              <div className="mt-2 flex items-center justify-between border-t border-border/40 pt-2">
                <span className="flex items-center gap-2">
                  <FileJson size={14} />
                  项目记忆
                </span>
                <span className="text-muted-foreground">
                  {preview?.projects.length ?? 0} 个项目，{preview?.projects.reduce((sum, project) => sum + project.targetCount, 0) ?? 0} 个文件
                </span>
              </div>
              {(preview?.projects.length ?? 0) > 1 && (
                <div className="mt-2 border-t border-border/40 pt-2">
                  <div className="mb-1.5 text-xs text-muted-foreground">要导入的备份项目</div>
                  <Select value={sourceSlug} onValueChange={setSourceSlug}>
                    <SelectTrigger className="h-8 w-full">
                      <SelectValue placeholder="选择备份中的项目" />
                    </SelectTrigger>
                    <SelectContent>
                      {preview?.projects.map((project) => (
                        <SelectItem key={project.slug} value={project.slug}>
                          {project.name}（{project.targetCount} 个文件）
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}
              {selectedSource && (
                <div className="mt-2 flex flex-wrap gap-1 border-t border-border/40 pt-2">
                  {selectedSource.targets.slice(0, 12).map((target) => (
                    <Badge key={target} variant="outline" className="font-normal">
                      {target}
                    </Badge>
                  ))}
                  {selectedSource.targets.length > 12 && (
                    <span className="text-xs text-muted-foreground">等 {selectedSource.targets.length} 个文件</span>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="space-y-2">
            <div className="text-sm font-medium">导入到</div>
            <div className="space-y-2">
              <button
                type="button"
                role="radio"
                aria-checked={destinationKind === 'global'}
                disabled={!canImportGlobal}
                onClick={() => setDestinationKind('global')}
                className={cn(
                  'flex w-full items-center gap-3 rounded-lg border px-3 py-2.5 text-left text-sm transition-colors',
                  destinationKind === 'global' ? 'border-primary/60 bg-primary/5' : 'border-border/60 hover:bg-muted/40',
                  !canImportGlobal && 'cursor-not-allowed opacity-50',
                )}
              >
                <Globe2 size={16} />
                <div className="min-w-0 flex-1">
                  <div className="font-medium">全局画像</div>
                  <div className="text-xs text-muted-foreground">跨项目共享的用户画像</div>
                </div>
                <span
                  aria-hidden="true"
                  className={cn(
                    'h-3.5 w-3.5 rounded-full border',
                    destinationKind === 'global' ? 'border-primary bg-primary' : 'border-muted-foreground/50',
                  )}
                />
              </button>

              <div
                role="radio"
                aria-checked={destinationKind === 'workspace'}
                aria-disabled={!canImportProject || projects.length === 0}
                tabIndex={0}
                onClick={() => {
                  if (!canImportProject || projects.length === 0) return
                  setDestinationKind('workspace')
                }}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' && event.key !== ' ') return
                  event.preventDefault()
                  if (!canImportProject || projects.length === 0) return
                  setDestinationKind('workspace')
                }}
                className={cn(
                  'w-full cursor-pointer rounded-lg border px-3 py-2.5 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                  destinationKind === 'workspace' ? 'border-primary/60 bg-primary/5' : 'border-border/60 hover:bg-muted/40',
                  (!canImportProject || projects.length === 0) && 'cursor-not-allowed opacity-50',
                )}
              >
                <div className="flex items-center gap-3">
                  <FolderDown size={16} />
                  <div className="min-w-0 flex-1">
                    <div className="font-medium">项目记忆</div>
                    <div className="text-xs text-muted-foreground">
                      {selectedSource
                        ? `按文件名覆盖目标项目的同名记忆文件 · 来自「${selectedSource.name}」`
                        : '该备份不包含项目记忆'}
                    </div>
                  </div>
                  <span
                    aria-hidden="true"
                    className={cn(
                      'h-3.5 w-3.5 rounded-full border',
                      destinationKind === 'workspace' ? 'border-primary bg-primary' : 'border-muted-foreground/50',
                    )}
                  />
                </div>
                {destinationKind === 'workspace' && (
                  <div className="mt-2" onClick={(event) => event.stopPropagation()}>
                    <Select value={destinationSlug} onValueChange={setDestinationSlug}>
                      <SelectTrigger className="h-8 w-full">
                        <SelectValue placeholder="选择目标项目" />
                      </SelectTrigger>
                      <SelectContent>
                        {projects.map((project) => (
                          <SelectItem key={project.slug} value={project.slug}>
                            {project.name}
                            {project.projectRootPath ? ` · ${project.projectRootPath}` : ''}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}
              </div>
            </div>
          </div>

          <p className="text-xs leading-relaxed text-muted-foreground">
            导入只覆盖备份里存在的同名文件，不会删除目标项目中备份没有的旧文件；每次覆盖前都会保留历史快照。
          </p>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={applying}>
            取消
          </Button>
          <Button onClick={handleApply} disabled={applying || !destinationReady || !bundle}>
            {applying && <Loader2 className="animate-spin" />}
            确认导入
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}