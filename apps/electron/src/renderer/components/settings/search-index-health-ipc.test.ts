/**
 * 搜索索引健康态四层 IPC 契约测试。
 *
 * 锁住：shared 通道常量与类型、main handler 接线、preload typed API、
 * 数据管理页调用链路，以及「重建会话索引」支持全局（省略工作区）重建。
 */

import { describe, expect, test } from 'bun:test'
import { AGENT_IPC_CHANNELS, MEMORY_IPC_CHANNELS } from '@proma/shared'
import { readAppFile } from '../../../test-support/read-app-file'

const ipcSource = readAppFile('src/main/ipc.ts')
const preloadSource = readAppFile('src/preload/index.ts')
const settingsPageSource = readAppFile('src/renderer/components/settings/DataManagementSettings.tsx')

describe('搜索索引健康态 IPC 四层契约', () => {
  test('Given shared 通道常量 When 检查 Then 记忆与文件索引状态通道已声明', () => {
    expect(MEMORY_IPC_CHANNELS.MEMORY_INDEX_STATUS).toBe('memory:memory-index-status')
    expect(AGENT_IPC_CHANNELS.WORKSPACE_FILE_INDEX_STATUS).toBe('agent:workspace-file-index-status')
  })

  test('Given 主进程注册 When 检查 Then 新状态通道与全局重建均已接线', () => {
    expect(ipcSource).toContain('import { getMemoryIndexStatus } from')
    expect(ipcSource).toContain('getWorkspaceFileIndexCacheStatus')
    expect(ipcSource).toContain('ipcMain.handle(MEMORY_IPC_CHANNELS.MEMORY_INDEX_STATUS')
    expect(ipcSource).toContain('getMemoryIndexStatus())')
    expect(ipcSource).toContain('AGENT_IPC_CHANNELS.WORKSPACE_FILE_INDEX_STATUS')
    expect(ipcSource).toContain('getWorkspaceFileIndexCacheStatus()')
    // 重建入口在省略工作区时走全量重建，指定工作区保留原行为
    expect(ipcSource).toContain('rebuildAllTranscriptIndex')
    expect(ipcSource).toContain('if (!slug) return rebuildAllTranscriptIndex()')
    expect(ipcSource).toContain('return rebuildWorkspaceTranscriptIndex(slug)')
  })

  test('Given preload 桥接 When 检查 Then 暴露状态查询与可选工作区的重建方法', () => {
    expect(preloadSource).toContain('getMemoryIndexStatus: () => Promise<MemoryIndexStatus>')
    expect(preloadSource).toContain('getWorkspaceFileIndexCacheStatus: () => Promise<WorkspaceFileIndexCacheStatus>')
    expect(preloadSource).toContain('rebuildTranscriptIndex: (workspaceSlug?: string) => Promise<TranscriptIndexRebuildResult>')
    expect(preloadSource).toContain('ipcRenderer.invoke(MEMORY_IPC_CHANNELS.MEMORY_INDEX_STATUS)')
    expect(preloadSource).toContain('ipcRenderer.invoke(AGENT_IPC_CHANNELS.WORKSPACE_FILE_INDEX_STATUS)')
  })

  test('Given 数据管理页 When 检查 Then 通过 preload 读取三类状态并调用重建与清空', () => {
    expect(settingsPageSource).toContain('window.electronAPI.getTranscriptIndexStatus()')
    expect(settingsPageSource).toContain('window.electronAPI.getMemoryIndexStatus()')
    expect(settingsPageSource).toContain('window.electronAPI.getWorkspaceFileIndexCacheStatus()')
    expect(settingsPageSource).toContain('window.electronAPI.rebuildTranscriptIndex()')
    expect(settingsPageSource).toContain('window.electronAPI.clearTranscriptIndex()')
  })
})
