import { describe, expect, test } from 'bun:test'
import { readAppFile } from '../../test-support/read-app-file'

const HOOK_PATH = 'src/renderer/hooks/useOpenSession.ts'

describe('useOpenSession 设置 Guard 依赖', () => {
  test('Given 记忆页有未保存草稿 When 打开会话 Then 走待导航确认而不是直接关设置页', () => {
    const hook = readAppFile(HOOK_PATH)

    expect(hook).toContain('memoryPageDirty')
    // P2 搜索跳转：待导航回调保留原 onOpened，并在实际打开后补发滚动目标
    expect(hook).toContain('setPendingSessionNavigation({')
    expect(hook).toContain('type,')
    expect(hook).toContain('sessionId,')
    expect(hook).toContain('title,')
    expect(hook).toContain('if (pendingTarget) setPendingScrollToMessage(pendingTarget)')
    expect(hook).toContain('options?.onOpened?.()')
  })

  test('Given memoryPageDirty 参与判断 When 检查 useCallback 依赖 Then 已被声明', () => {
    const hook = readAppFile(HOOK_PATH)
    const deps = hook.match(/\[tabs, setTabs,[^\]]*\]/)

    expect(deps).not.toBeNull()
    // 缺失该依赖会让回调闭包读到旧的 dirty 值，草稿保护偶发失效。
    expect(deps?.[0]).toContain('memoryPageDirty')
    expect(deps?.[0]).toContain('channelFormDirty')
    expect(deps?.[0]).toContain('settingsOpen')
  })
})

describe('useOpenSession 工作区同步', () => {
  test('Given 打开会话 When 同步默认工作区 Then 统一走管家守卫', () => {
    const hook = readAppFile(HOOK_PATH)

    expect(hook).toContain('persistAgentWorkspaceSetting(')
    expect(hook).toContain('agentWorkspaces')
    expect(hook).not.toContain('agentWorkspaceId: session.workspaceId')
  })
})
