import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  AGENT_IPC_CHANNELS,
  CHANNEL_IPC_CHANNELS,
  IPC_CHANNELS,
  SSH_IPC_CHANNELS,
  STEWARD_IPC_CHANNELS,
  STEWARD_PROJECT_IPC_CHANNELS,
  STEWARD_RELAY_IPC_CHANNELS,
} from '@proma/shared'

const mainLib = import.meta.dir
const preloadPath = join(mainLib, '../../../../apps/electron/src/preload/index.ts')
const ipcPath = join(mainLib, '../../../../apps/electron/src/main/ipc.ts')

describe('无生产调用的 IPC 链路退役（T-1 B4）', () => {
  test('Given shared 通道常量 When 检查 Then 五条死链路通道已移除', () => {
    expect('RESOLVE_MODEL_CAPABILITIES' in CHANNEL_IPC_CHANNELS).toBe(false)
    expect(CHANNEL_IPC_CHANNELS.RESOLVE_MODEL_CAPABILITIES_BATCH)
      .toBe('channel:resolve-model-capabilities-batch')

    expect('CREATE_SESSION_LIKE_SOURCE' in AGENT_IPC_CHANNELS).toBe(false)
    expect(AGENT_IPC_CHANNELS.CREATE_SESSION).toBe('agent:create-session')

    expect('EXEC_REMOTE' in SSH_IPC_CHANNELS).toBe(false)
    expect(SSH_IPC_CHANNELS.WRITE_REMOTE_FILE).toBe('ssh:write-remote-file')

    expect('CHANGED' in STEWARD_IPC_CHANNELS).toBe(false)
    expect(STEWARD_IPC_CHANNELS.GET_CONFIG).toBe('steward:get-config')
    expect(STEWARD_PROJECT_IPC_CHANNELS.CHANGED).toBe('steward:projects-changed')

    expect('GET' in STEWARD_RELAY_IPC_CHANNELS).toBe(false)
    expect(STEWARD_RELAY_IPC_CHANNELS.LIST).toBe('steward:list-relays')
    expect(STEWARD_RELAY_IPC_CHANNELS.CANCEL).toBe('steward:cancel-relay')
  })

  test('Given preload 桥接层 When 检查 Then 五个死 bridge 方法已移除', () => {
    const preload = readFileSync(preloadPath, 'utf8')

    expect(preload).not.toContain('resolveModelCapabilities:')
    expect(preload).not.toContain('createAgentSessionLikeSource:')
    expect(preload).not.toContain('execSshRemote:')
    expect(preload).not.toContain('onStewardChanged:')
    expect(preload).not.toContain('getStewardRelay:')
  })

  test('Given preload 桥接层 When 检查 Then 替代批量接口与仍活跃的管家订阅保留', () => {
    const preload = readFileSync(preloadPath, 'utf8')

    expect(preload).toContain('resolveModelCapabilitiesBatch:')
    expect(preload).toContain('onStewardProjectsChanged:')
    expect(preload).toContain('onStewardRelaysChanged:')
    expect(preload).toContain('onStewardRelaySettled:')
    expect(preload).toContain('listStewardRelays:')
    expect(preload).toContain('cancelStewardRelay:')
  })

  test('Given 主进程 IPC When 检查 Then 五条死链路 handler 与广播已移除', () => {
    const ipc = readFileSync(ipcPath, 'utf8')

    expect(ipc).not.toMatch(/CHANNEL_IPC_CHANNELS\.RESOLVE_MODEL_CAPABILITIES(?!_)/)
    expect(ipc).not.toContain('AGENT_IPC_CHANNELS.CREATE_SESSION_LIKE_SOURCE')
    expect(ipc).not.toContain('SSH_IPC_CHANNELS.EXEC_REMOTE')
    expect(ipc).not.toContain('STEWARD_IPC_CHANNELS.CHANGED')
    expect(ipc).not.toMatch(/STEWARD_RELAY_IPC_CHANNELS\.GET\b/)
    expect(ipc).not.toContain('broadcastStewardChanged')
  })

  test('Given 主进程 IPC When 检查 Then 批量解析与其余管家广播保留', () => {
    const ipc = readFileSync(ipcPath, 'utf8')

    expect(ipc).toContain('CHANNEL_IPC_CHANNELS.RESOLVE_MODEL_CAPABILITIES_BATCH')
    expect(ipc).toContain('STEWARD_IPC_CHANNELS.GET_CONFIG')
    expect(ipc).toContain('STEWARD_RELAY_IPC_CHANNELS.LIST')
    expect(ipc).toContain('STEWARD_RELAY_IPC_CHANNELS.CANCEL')
    expect(ipc).toContain('broadcastProjectsChanged')
    expect(ipc).toContain('broadcastRelaysChanged')
    expect(ipc).toContain('broadcastRelaySettled')
  })

  test('Given 工作区记忆独立窗口整链 When 检查 Then 不可达的四层链路已退役（X-01）', () => {
    for (const key of ['WORKSPACE_MEMORY_WINDOW_OPEN_FILE', 'WORKSPACE_MEMORY_WINDOW_CLOSE_REQUESTED', 'CONFIRM_WORKSPACE_MEMORY_WINDOW_CLOSE', 'WORKSPACE_MEMORY_WINDOW_READY']) {
      expect(key in AGENT_IPC_CHANNELS).toBe(false)
    }
    const preload = readFileSync(preloadPath, 'utf8')
    expect(preload).not.toContain('onWorkspaceMemoryWindowOpenFile')
    expect(preload).not.toContain('onWorkspaceMemoryWindowCloseRequested')
    expect(preload).not.toContain('confirmWorkspaceMemoryWindowClose')
    expect(preload).not.toContain('markWorkspaceMemoryWindowReady')
    const ipc = readFileSync(ipcPath, 'utf8')
    expect(ipc).not.toContain('WORKSPACE_MEMORY_WINDOW')
    expect(ipc).not.toContain('workspace-memory-window')
    expect(existsSync(join(mainLib, 'workspace-memory-window.ts'))).toBe(false)
    expect(existsSync(join(mainLib, '../../../../apps/electron/src/renderer/components/agent-skills/WorkspaceMemoryWindowApp.tsx'))).toBe(false)
  })

  test('Given 独立文件预览窗口整链 When 检查 Then 不可达的四层链路已退役（X-02）', () => {
    expect('GET_DETACHED_PREVIEW_DATA' in IPC_CHANNELS).toBe(false)
    const preload = readFileSync(preloadPath, 'utf8')
    expect(preload).not.toContain('getDetachedPreviewData')
    const ipc = readFileSync(ipcPath, 'utf8')
    expect(ipc).not.toContain('GET_DETACHED_PREVIEW_DATA')
    expect(ipc).not.toContain('detached-preview-window')
    expect(existsSync(join(mainLib, 'detached-preview-window.ts'))).toBe(false)
    expect(existsSync(join(mainLib, '../../../../apps/electron/src/renderer/components/diff/DetachedPreviewApp.tsx'))).toBe(false)
  })

  test('Given SSH 远端目标编辑链路 When 检查 Then 四层未接线结构已退役（X-05）', () => {
    expect('UPDATE_WORKSPACE_SSH_TARGET' in AGENT_IPC_CHANNELS).toBe(false)
    const preload = readFileSync(preloadPath, 'utf8')
    expect(preload).not.toContain('updateAgentWorkspaceSshTarget')
    const ipc = readFileSync(ipcPath, 'utf8')
    expect(ipc).not.toContain('UPDATE_WORKSPACE_SSH_TARGET')
    const manager = readFileSync(join(mainLib, 'agent-workspace-manager.ts'), 'utf8')
    expect(manager).not.toContain('updateAgentWorkspaceSshTarget')
  })

  test('Given 被退役入口对应的实现函数 When 检查 Then 有测试覆盖的能力仍保留', () => {
    const registry = readFileSync(join(mainLib, 'adapters/pi-model-registry.ts'), 'utf8')
    const sessionManager = readFileSync(join(mainLib, 'agent-session-manager.ts'), 'utf8')
    const relayService = readFileSync(join(mainLib, 'steward-relay-service.ts'), 'utf8')

    expect(registry).toContain('export function resolveModelCapabilitySummary')
    expect(sessionManager).toContain('createAgentSessionLikeSource(')
    expect(relayService).toContain('export function getStewardRelay')
    expect(relayService).toContain('export function getStewardRelayDto')
  })
})
