/**
 * MemoryEntryEditor — 记忆按条目编辑器
 *
 * 将 Markdown 记忆正文按分组与条目渲染：
 * - 每次仅编辑单条，避免直接改整篇 Markdown 时误删标题、列表缩进或相邻条目；
 * - 支持行内新增条目、编辑单条、同组上移/下移与删除单条；
 * - 任何修改实时序列化回标准 Markdown 并同步到上层 draft（继续享受原有 dirty 拦截与 revision 乐观锁保护）。
 */

import * as React from 'react'
import { ArrowDown, ArrowUp, Check, Pencil, Plus, Trash2, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { Badge } from '@/components/ui/badge'
import {
  appendSectionEntry,
  deleteSectionEntry,
  moveSectionEntry,
  parseMemoryDocument,
  serializeMemoryDocument,
  updateSectionEntry,
  type MemoryDocumentSection,
  type MemoryEntryItem,
} from '@/lib/memory-document-entries'
import { cn } from '@/lib/utils'

interface MemoryEntryEditorProps {
  value: string
  disabled?: boolean
  onChange: (nextMarkdown: string) => void
}

export function MemoryEntryEditor({
  value,
  disabled = false,
  onChange,
}: MemoryEntryEditorProps): React.ReactElement {
  const sections = React.useMemo(() => parseMemoryDocument(value), [value])
  const [editingKey, setEditingKey] = React.useState<string | null>(null)
  const [editingText, setEditingText] = React.useState('')
  const [addingSectionId, setAddingSectionId] = React.useState<string | null>(null)
  const [addingText, setAddingText] = React.useState('')

  // 切换文档或外部重置时退出失效的行内编辑态
  React.useEffect(() => {
    if (!editingKey) return
    const exists = sections.some((sec) =>
      sec.entries.some((entry) => `${sec.id}:${entry.id}` === editingKey),
    )
    if (!exists) {
      setEditingKey(null)
      setEditingText('')
    }
  }, [sections, editingKey])

  const commitSections = React.useCallback(
    (next: MemoryDocumentSection[]) => {
      onChange(serializeMemoryDocument(next))
    },
    [onChange],
  )

  const startEdit = (sectionId: string, entry: MemoryEntryItem): void => {
    if (disabled) return
    setAddingSectionId(null)
    setAddingText('')
    setEditingKey(`${sectionId}:${entry.id}`)
    setEditingText(entry.text)
  }

  const cancelEdit = (): void => {
    setEditingKey(null)
    setEditingText('')
  }

  const confirmEdit = (sectionId: string, entryId: string): void => {
    const trimmed = editingText.trim()
    if (!trimmed) {
      commitSections(deleteSectionEntry(sections, sectionId, entryId))
    } else {
      commitSections(updateSectionEntry(sections, sectionId, entryId, editingText))
    }
    setEditingKey(null)
    setEditingText('')
  }

  const handleDeleteEntry = (sectionId: string, entryId: string): void => {
    if (disabled) return
    if (editingKey === `${sectionId}:${entryId}`) {
      setEditingKey(null)
      setEditingText('')
    }
    commitSections(deleteSectionEntry(sections, sectionId, entryId))
  }

  const handleMoveEntry = (sectionId: string, entryId: string, direction: 'up' | 'down'): void => {
    if (disabled) return
    commitSections(moveSectionEntry(sections, sectionId, entryId, direction))
  }

  const startAdd = (sectionId: string): void => {
    if (disabled) return
    setEditingKey(null)
    setEditingText('')
    setAddingSectionId(sectionId)
    setAddingText('')
  }

  const cancelAdd = (): void => {
    setAddingSectionId(null)
    setAddingText('')
  }

  const confirmAdd = (sectionId: string | null): void => {
    const trimmed = addingText.trim()
    if (!trimmed) return
    commitSections(appendSectionEntry(sections, sectionId, trimmed))
    setAddingSectionId(null)
    setAddingText('')
  }

  // 空文档状态
  if (sections.length === 0) {
    return (
      <div className="flex min-h-[260px] flex-1 flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border/60 bg-muted/20 p-6 text-center">
        <p className="text-xs text-muted-foreground">
          这个记忆文件还没有条目，可直接新增一条记忆。
        </p>
        {addingSectionId === '__empty__' ? (
          <div className="w-full max-w-lg space-y-2 text-left">
            <Textarea
              autoFocus
              rows={3}
              value={addingText}
              disabled={disabled}
              onChange={(event) => setAddingText(event.target.value)}
              onKeyDown={(event) => {
                if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                  event.preventDefault()
                  confirmAdd(null)
                } else if (event.key === 'Escape') {
                  event.preventDefault()
                  cancelAdd()
                }
              }}
              placeholder="输入一条记忆内容（支持多行，Ctrl+Enter 确认）…"
              className="text-[13px] leading-relaxed"
            />
            <div className="flex justify-end gap-1.5">
              <Button type="button" size="sm" variant="ghost" onClick={cancelAdd}>
                取消
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={disabled || addingText.trim().length === 0}
                onClick={() => confirmAdd(null)}
              >
                <Check className="mr-1 size-3.5" />
                添加条目
              </Button>
            </div>
          </div>
        ) : (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={disabled}
            onClick={() => startAdd('__empty__')}
          >
            <Plus className="mr-1 size-3.5" />
            新增第一条记忆
          </Button>
        )}
      </div>
    )
  }

  return (
    <div className="min-h-[260px] flex-1 space-y-3 overflow-y-auto pr-1 scrollbar-thin">
      {sections.map((section) => {
        const listEntries = section.entries.filter((entry) => entry.isListItem)
        const isPreamble = section.headingLine === ''
        const isAddingHere = addingSectionId === section.id

        return (
          <div
            key={section.id}
            className={cn(
              'rounded-lg border border-border/50',
              isPreamble ? 'bg-muted/20' : 'bg-background/60',
            )}
          >
            {!isPreamble && (
              <div className="flex items-center justify-between gap-2 border-b border-border/40 px-3 py-2">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="truncate text-xs font-semibold text-foreground">
                    {section.title}
                  </span>
                  <Badge variant="secondary" className="px-1.5 py-0 text-[10px] font-normal">
                    {listEntries.length} 条
                  </Badge>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                  disabled={disabled}
                  onClick={() => startAdd(section.id)}
                >
                  <Plus className="mr-1 size-3" />
                  新增条目
                </Button>
              </div>
            )}

            <div className="divide-y divide-border/35">
              {section.entries.map((entry) => {
                const key = `${section.id}:${entry.id}`
                const isEditing = editingKey === key
                const listIndex = entry.isListItem
                  ? listEntries.findIndex((item) => item.id === entry.id)
                  : -1

                if (isEditing) {
                  return (
                    <div key={entry.id} className="space-y-2 bg-muted/25 p-2.5">
                      <Textarea
                        autoFocus
                        rows={Math.min(8, Math.max(2, editingText.split('\n').length + 1))}
                        value={editingText}
                        disabled={disabled}
                        onChange={(event) => setEditingText(event.target.value)}
                        onKeyDown={(event) => {
                          if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                            event.preventDefault()
                            confirmEdit(section.id, entry.id)
                          } else if (event.key === 'Escape') {
                            event.preventDefault()
                            cancelEdit()
                          }
                        }}
                        className="resize-y bg-background font-mono text-[12.5px] leading-relaxed"
                      />
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] text-muted-foreground">
                          Ctrl+Enter 完成 · Esc 取消
                        </span>
                        <div className="flex items-center gap-1.5">
                          <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={cancelEdit}>
                            <X className="mr-1 size-3.5" />
                            取消
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            className="h-7 px-2.5 text-xs"
                            disabled={disabled}
                            onClick={() => confirmEdit(section.id, entry.id)}
                          >
                            <Check className="mr-1 size-3.5" />
                            完成
                          </Button>
                        </div>
                      </div>
                    </div>
                  )
                }

                return (
                  <div
                    key={entry.id}
                    className="group flex items-start gap-2.5 px-3 py-2 transition-colors hover:bg-muted/30"
                  >
                    {entry.isListItem ? (
                      <span
                        aria-hidden="true"
                        className="mt-2 size-1.5 shrink-0 rounded-full bg-primary/60"
                      />
                    ) : (
                      <span
                        aria-hidden="true"
                        className="mt-1 shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] text-muted-foreground"
                      >
                        说明
                      </span>
                    )}

                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => startEdit(section.id, entry)}
                      className={cn(
                        'min-w-0 flex-1 whitespace-pre-wrap break-words text-left text-[13px] leading-relaxed',
                        entry.isListItem ? 'text-foreground' : 'text-xs text-muted-foreground',
                      )}
                      title="点击编辑此条目"
                    >
                      {entry.text}
                    </button>

                    <div className="flex shrink-0 items-center gap-0.5 opacity-60 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        className="size-6"
                        aria-label="编辑此条目"
                        title="编辑此条目"
                        disabled={disabled}
                        onClick={() => startEdit(section.id, entry)}
                      >
                        <Pencil className="size-3" />
                      </Button>
                      {entry.isListItem && listEntries.length > 1 && (
                        <>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            className="size-6"
                            aria-label="上移此条目"
                            title="上移"
                            disabled={disabled || listIndex <= 0}
                            onClick={() => handleMoveEntry(section.id, entry.id, 'up')}
                          >
                            <ArrowUp className="size-3" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            className="size-6"
                            aria-label="下移此条目"
                            title="下移"
                            disabled={disabled || listIndex >= listEntries.length - 1}
                            onClick={() => handleMoveEntry(section.id, entry.id, 'down')}
                          >
                            <ArrowDown className="size-3" />
                          </Button>
                        </>
                      )}
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        className="size-6 text-muted-foreground hover:text-destructive"
                        aria-label="删除此条目"
                        title="删除此条目"
                        disabled={disabled}
                        onClick={() => handleDeleteEntry(section.id, entry.id)}
                      >
                        <Trash2 className="size-3" />
                      </Button>
                    </div>
                  </div>
                )
              })}

              {section.entries.length === 0 && !isAddingHere && (
                <div className="px-3 py-3 text-xs text-muted-foreground">
                  此分组暂无条目，点击右上角「新增条目」添加。
                </div>
              )}

              {isAddingHere && (
                <div className="space-y-2 bg-muted/25 p-2.5">
                  <Textarea
                    autoFocus
                    rows={2}
                    value={addingText}
                    disabled={disabled}
                    onChange={(event) => setAddingText(event.target.value)}
                    onKeyDown={(event) => {
                      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                        event.preventDefault()
                        confirmAdd(section.id)
                      } else if (event.key === 'Escape') {
                        event.preventDefault()
                        cancelAdd()
                      }
                    }}
                    placeholder="输入新记忆条目（Ctrl+Enter 添加，Esc 取消）…"
                    className="resize-y bg-background text-[13px] leading-relaxed"
                  />
                  <div className="flex justify-end gap-1.5">
                    <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={cancelAdd}>
                      取消
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      className="h-7 px-2.5 text-xs"
                      disabled={disabled || addingText.trim().length === 0}
                      onClick={() => confirmAdd(section.id)}
                    >
                      <Check className="mr-1 size-3.5" />
                      添加
                    </Button>
                  </div>
                </div>
              )}
            </div>

            {isPreamble && sections.length === 1 && !isAddingHere && (
              <div className="border-t border-border/35 px-3 py-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                  disabled={disabled}
                  onClick={() => startAdd(section.id)}
                >
                  <Plus className="mr-1 size-3" />
                  新增条目
                </Button>
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
