/**
 * 「记忆管理」页的纯判断逻辑：导入后的刷新策略与来源内检索过滤。
 *
 * 抽出来单独测试，因为这两处都容易在重构时退回错误行为：
 * - 导入后无条件重读正文会静默清空未保存草稿；
 * - 来源内检索若只保留项目命中，会把全局画像的命中一起过滤掉。
 */

import type { MemoryImportDestination, MemorySearchResultItem } from '@proma/shared'

/** 导入完成后回传给页面的结果摘要，用于决定刷新范围。 */
export interface MemoryImportApplied {
  destination: MemoryImportDestination
  /** 项目导入时的来源项目 slug；全局画像导入或未选择来源时不设置。 */
  sourceProjectSlug?: string
  importedCount: number
  unchangedCount: number
  failedCount: number
}

export interface MemoryImportRefreshContext {
  /** 当前正文是否有未保存修改。 */
  dirty: boolean
  /** 当前查看的来源项目 slug；查看全局画像时为空。 */
  currentWorkspaceSlug?: string
  /** 本次导入写入的目标项目 slug；导入全局画像时为空。 */
  importedWorkspaceSlug?: string
}

/**
 * 导入后是否重读当前正文。
 *
 * 草稿未保存时一律保留正文：无论导入成功、部分失败，还是导入了其他项目，
 * 重读都会无条件清掉输入框内容。保留草稿后由 revision 乐观锁兜底——
 * 若导入真的改写了同一个文件，保存会被拒绝，不会静默覆盖。
 * 草稿干净时才按目标来源决定是否刷新：只有写入当前来源才需要重读正文，
 * 概览（字数 / 主题数）始终由调用方单独刷新。
 */
export function shouldReloadMemoryDocumentAfterImport(context: MemoryImportRefreshContext): boolean {
  if (context.dirty) return false
  return (context.currentWorkspaceSlug ?? undefined) === (context.importedWorkspaceSlug ?? undefined)
}

/**
 * 「全局 + 当前来源」检索的过滤：始终保留全局画像命中，
 * 项目命中只保留当前来源项目的。查看全局画像时（slug 为空）只保留全局命中。
 */
export function filterSourceMemoryHits(
  items: readonly MemorySearchResultItem[],
  workspaceSlug: string | undefined,
  limit = 30,
): MemorySearchResultItem[] {
  const kept = items.filter((hit) => (
    workspaceSlug ? !hit.workspaceSlug || hit.workspaceSlug === workspaceSlug : !hit.workspaceSlug
  ))
  return kept.slice(0, limit)
}
