/**
 * 删除会话弹窗「删除会话数据」选项契约测试。
 *
 * 锁住四层接线：shared 选项类型、main IPC 透传、preload typed API、
 * renderer 默认不勾选且只在勾选时清理 Proma 工作区下的会话目录与文件。
 */

import { describe, expect, test } from 'bun:test'
import { readAppFile } from '../../../test-support/read-app-file'

const sidebarSource = readAppFile('src/renderer/components/app-shell/LeftSidebar.tsx')
const preloadSource = readAppFile('src/preload/index.ts')
const ipcSource = readAppFile('src/main/ipc.ts')
const managerSource = readAppFile('src/main/lib/agent-session-manager.ts')
const sharedAgentTypes = readAppFile('../../packages/shared/src/types/agent.ts')

describe('删除会话弹窗会话数据选项', () => {
  test('Given 删除会话弹窗 When 渲染 Then 默认未勾选「删除会话数据」复选框', () => {
    expect(sidebarSource).toContain(
      'const [deleteSessionData, setDeleteSessionData] = React.useState(false)',
    )
    expect(sidebarSource).toContain('>删除会话数据</span>')
    expect(sidebarSource).toContain('type="checkbox"')
    expect(sidebarSource).toContain('checked={deleteSessionData}')
    // 每次打开弹窗重新回到默认不勾选。
    expect(sidebarSource).toContain('setDeleteSessionData(false)\n    setPendingDeleteId(id)')
    // 焦点在复选框等控件上时 Enter 不应误触发删除。
    expect(sidebarSource).toContain(
      "if (target.closest('button, input, textarea, select, [role=\"checkbox\"]')) return",
    )
  })

  test('Given 用户勾选或未勾选 When 删除会话 Then 主会话与子会话都传递同一个选项', () => {
    expect(sidebarSource).toContain('const deleteOptions = { deleteSessionData, deleteDescendants: cascade }')
    expect(sidebarSource).toContain(
      'await window.electronAPI.deleteAgentSession(childId, deleteOptions)',
    )
    expect(sidebarSource).toContain(
      'await window.electronAPI.deleteAgentSession(sessionId, deleteOptions)',
    )
  })

  test('Given preload 与 main IPC When 检查 Then 选项完整透传到完整删除流程', () => {
    expect(preloadSource).toContain(
      'deleteAgentSession: (id: string, options?: DeleteAgentSessionOptions) => Promise<void>',
    )
    expect(preloadSource).toContain(
      'ipcRenderer.invoke(AGENT_IPC_CHANNELS.DELETE_SESSION, id, options)',
    )
    expect(ipcSource).toContain('options?.deleteSessionData !== false')
    expect(ipcSource).toContain('deleteAgentSessionCompletely(id, { deleteSessionData, deleteDescendants })')
  })

  test('Given 删除会话数据选项为 false When 删除会话 Then 保留工作区会话目录并清理索引与消息', () => {
    expect(sharedAgentTypes).toContain('export interface DeleteAgentSessionOptions')
    expect(sharedAgentTypes).toContain('deleteSessionData?: boolean')
    expect(sharedAgentTypes).toContain('deleteDescendants?: boolean')
    expect(managerSource).toContain(
      'if (options?.deleteSessionData !== false && removed.workspaceId)',
    )
    expect(managerSource).toContain('resolveAgentSessionWorkspacePath(ws.slug, id)')
  })
})
