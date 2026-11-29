import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const appRoot = join(import.meta.dir, '../../../..')

function readAppFile(relativePath: string): string {
  return readFileSync(join(appRoot, relativePath), 'utf8')
}

const PAGE_PATH = 'src/renderer/components/settings/MemorySettings.tsx'
const DIALOG_PATH = 'src/renderer/components/settings/MemoryImportDialog.tsx'

describe('记忆管理页导入后的刷新范围', () => {
  test('Given 页面刷新 Then 概览与正文使用各自令牌，导入可以只刷新概览', () => {
    const page = readAppFile(PAGE_PATH)

    expect(page).toContain('const [overviewToken, setOverviewToken] = React.useState(0)')
    expect(page).toContain('const [reloadToken, setReloadToken] = React.useState(0)')
    // 概览只跟随 overviewToken；正文只跟随 reloadToken。
    expect(page).toContain('}, [overviewToken, currentWorkspaceId])')
    expect(page).toContain('}, [effectiveTarget, workspaceSlug, reloadToken])')
  })

  test('Given 导入完成 Then 先检查 dirty 再决定是否重读正文', () => {
    const page = readAppFile(PAGE_PATH)

    expect(page).toContain('shouldReloadMemoryDocumentAfterImport(')
    expect(page).toContain('dirty: dirtyRef.current')
    expect(page).toContain('onImported={handleImported}')
    // 旧实现把 refresh 直接交给弹窗：任何导入都会重读正文并清空草稿。
    expect(page).not.toContain('onImported={refresh}')
  })

  test('Given 导入完成 When 刷新 Then 概览总是刷新，正文只在允许时刷新', () => {
    const page = readAppFile(PAGE_PATH)
    const handler = page.match(/const handleImported = React\.useCallback\(\(applied: MemoryImportApplied\) => \{[\s\S]*?\n  \}, \[/)

    expect(handler).not.toBeNull()
    const body = handler?.[0] ?? ''
    expect(body).toContain('refreshOverview()')
    expect(body).toContain('if (reloadNeeded) refreshDocument()')
  })

  test('Given 来源内检索 When 过滤命中 Then 使用保留全局命中的共享实现', () => {
    const page = readAppFile(PAGE_PATH)

    expect(page).toContain('filterSourceMemoryHits(items, workspaceSlug)')
    expect(page).not.toContain("items.filter((hit) => (workspaceSlug ? hit.workspaceSlug === workspaceSlug : !hit.workspaceSlug)).slice(0, 30)")
  })
})

describe('导入弹窗回调契约', () => {
  test('Given 导入结束 When 回调 Then 带上目标与结果摘要', () => {
    const dialog = readAppFile(DIALOG_PATH)

    expect(dialog).toContain('onImported: (applied: MemoryImportApplied) => void')
    expect(dialog).toContain('failedCount: result.errors.length')
  })

  test('Given 部分失败 When 回调 Then 仍然回传摘要，便于页面按目标决定刷新范围', () => {
    const dialog = readAppFile(DIALOG_PATH)

    expect(dialog.match(/onImported\(applied\)/g)).toHaveLength(2)
  })
})
