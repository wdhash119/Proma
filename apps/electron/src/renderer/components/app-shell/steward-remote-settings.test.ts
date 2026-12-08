/**
 * 管家远程指挥设置的源码契约测试。
 *
 * 行为本体（白名单解析）在 lib/steward-remote-form.test.ts 里用 BDD 覆盖；
 * 这里锁住「入口存在且只属于管家分组」以及「弹窗真的接到 preload 的
 * getStewardConfig / updateStewardConfig」，避免功能被静默摘掉或接到错误通道。
 */

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const appRoot = join(import.meta.dir, '../../../..')

function readAppFile(relativePath: string): string {
  return readFileSync(join(appRoot, relativePath), 'utf8')
}

const sidebarSource = readAppFile('src/renderer/components/app-shell/LeftSidebar.tsx')
const dialogSource = readAppFile('src/renderer/components/app-shell/StewardRemoteSettingsDialog.tsx')

describe('侧栏智能会话分组菜单', () => {
  test('Given 智能会话分组 When 打开项目菜单 Then 出现「智能会话远程设置」项', () => {
    expect(sidebarSource).toContain('智能会话远程设置')
    // 入口必须包在 isSteward 条件里；允许 Fragment 包裹多个菜单项。
    expect(sidebarSource).toMatch(/isSteward && \(\s*(?:<>\s*)?<DropdownMenuItem[\s\S]{0,240}智能会话远程设置/)
  })

  test('Given 非智能会话分组 When 渲染菜单 Then 不展示智能会话远程设置', () => {
    const gateIndex = sidebarSource.indexOf('{isSteward && (')
    // 用下一个独立 gate 作为边界，避免依赖 Fragment 内部第一个 `)}`。
    const gateEnd = sidebarSource.indexOf('{!isSteward && (', gateIndex)
    const menuLabelIndex = sidebarSource.indexOf('智能会话远程设置')

    expect(gateIndex).toBeGreaterThan(-1)
    expect(gateEnd).toBeGreaterThan(gateIndex)
    expect(menuLabelIndex).toBeGreaterThan(gateIndex)
    expect(menuLabelIndex).toBeLessThan(gateEnd)
    // 普通项目分支存在且不包含该入口。
    expect(sidebarSource.slice(gateEnd)).not.toContain('智能会话远程设置')
  })

  test('Given 点击菜单项 When 触发回调 Then 打开侧栏受控弹窗', () => {
    expect(sidebarSource).toContain('onOpenStewardRemoteSettings={handleOpenStewardRemoteSettings}')
    expect(sidebarSource).toContain('setStewardRemoteSettingsOpen(true)')
    expect(sidebarSource).toContain('open={stewardRemoteSettingsOpen}')
    expect(sidebarSource).toContain('onOpenChange={setStewardRemoteSettingsOpen}')
    expect(sidebarSource).toContain("from './StewardRemoteSettingsDialog'")
  })
})

describe('管家远程设置弹窗', () => {
  test('Given 弹窗打开 When 加载配置 Then 走 preload 的 getStewardConfig', () => {
    expect(dialogSource).toContain('window.electronAPI')
    expect(dialogSource).toContain('.getStewardConfig()')
    expect(dialogSource).not.toContain("ipcRenderer.invoke")
    expect(dialogSource).not.toContain("@proma/shared/src/main")
  })

  test('Given 用户保存 When 提交 Then 只更新 remote 两字段', () => {
    const updateIndex = dialogSource.indexOf('window.electronAPI.updateStewardConfig({')
    expect(updateIndex).toBeGreaterThan(-1)
    const callBody = dialogSource.slice(updateIndex, updateIndex + 260)

    expect(callBody).toContain('remote: toStewardRemotePatch({')
    expect(dialogSource).toContain('directMessageOnly')
    expect(dialogSource).toContain('allowedSenderIdsText')
    expect(dialogSource).toContain('toast.success(')
  })

  test('Given 弹窗渲染 Then 复用 Dialog/Switch/Button/Textarea 原语', () => {
    for (const primitive of ['Dialog', 'DialogContent', 'DialogTitle', 'Switch', 'Button', 'Textarea']) {
      expect(dialogSource).toContain(primitive)
    }
    expect(dialogSource).toContain("from 'sonner'")
  })

  test('Given 用户需要找到自己的 ID When 阅读说明 Then 文案指向 /ls 与空白名单后果', () => {
    expect(dialogSource).toContain('/ls')
    expect(dialogSource).toContain('白名单为空时，智能会话会拒绝所有远程指挥')
    expect(dialogSource).toContain('仅接受私聊')
  })

  test('Given 组件代码 When 类型检查 Then 不出现 any 逃逸', () => {
    expect(dialogSource).not.toMatch(/:\s*any\b/)
    expect(dialogSource).not.toMatch(/\bas\s+any\b/)
    expect(dialogSource).not.toMatch(/<any>/)
  })
})
