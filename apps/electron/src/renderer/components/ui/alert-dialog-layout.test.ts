import { describe, expect, test } from 'bun:test'
import { readAppFile } from '../../../test-support/read-app-file'

const ALERT_DIALOG_PATH = 'src/renderer/components/ui/alert-dialog.tsx'
const MEMORY_SETTINGS_PATH = 'src/renderer/components/settings/MemorySettings.tsx'

describe('AlertDialog 长文本布局', () => {
  test('Given 描述含单行截断的长文本 When 使用 AlertDialog Then 列宽与最小宽度受限，不会撑出弹窗', () => {
    const dialog = readAppFile(ALERT_DIALOG_PATH)
    const memorySettings = readAppFile(MEMORY_SETTINGS_PATH)

    // grid 未指定列时 auto 轨道会被 white-space: nowrap 的 min-content 撑宽，
    // 必须显式使用 minmax(0, 1fr) 的单列轨道。
    expect(dialog).toContain('grid grid-cols-1 w-full max-w-lg')
    // grid item 默认 min-width: auto 仍会按内容最小宽度撑开，需要面板自身解除约束。
    expect(dialog).toContain('flex min-w-0 flex-col')
    // 历史版本摘要保持单行截断，宽度约束生效后省略号可见。
    expect(memorySettings).toContain('mt-2 block truncate text-foreground/80')
  })
})
