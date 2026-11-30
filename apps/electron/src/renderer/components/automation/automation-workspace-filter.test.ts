/**
 * 定时任务工作区选项的源码契约测试：管家不能出现在下拉里。
 */

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const appRoot = join(import.meta.dir, '../../../..')
const formSource = readFileSync(
  join(appRoot, 'src/renderer/components/automation/AutomationFormView.tsx'),
  'utf8',
)

describe('AutomationFormView 工作区过滤', () => {
  test('Given 工作区列表 When 渲染下拉 Then 过滤 kind=steward', () => {
    expect(formSource).toContain("workspace.kind !== 'steward'")
    expect(formSource).toContain('selectableWorkspaces')
    expect(formSource).not.toMatch(/workspaces\.map\(\(ws\) => \(\s*<SelectItem/)
  })

  test('Given 当前项目是管家 When 计算默认项目 Then 走 selectable 感知的纯函数', () => {
    expect(formSource).toContain('resolveDefaultAutomationWorkspaceId(selectableWorkspaces, currentAgentWorkspaceId)')
    expect(formSource).not.toContain('currentAgentWorkspaceId ?? selectableWorkspaces[0]?.id')
  })
})
