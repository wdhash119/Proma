/**
 * 控制面核心域 RPC Handler 注册器（M7 / Step 1B）。
 *
 * 将已解耦的后端业务服务统一挂载到 LocalControlServer，补齐核心 7 域全部 59 个协议方法
 * （本模块注册 56 个 + LocalControlServer 内置 daemon.health / daemon.info / daemon.shutdown 共 59 个）：
 * - 系统与健康：runtime.status / runtime.reinit
 * - 工作区与文件：workspace.* / fs.* / git.*
 * - 会话管理：session.*
 * - Agent 运行与交互：agent.*
 * - 终端 PTY：terminal.*
 * - Steward & Memory：steward.* / memory.*
 * - 渠道 / IM Bridge / Automation：channel.* / bridge.* / automation.*
 *
 * 本模块不直接依赖 `electron`，可在 Electron 内嵌控制面与未来的 Headless Daemon 中复用。
 */

import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import type { LocalControlServer } from '@proma/daemon'
import {
  archiveAgentWorkspace,
  createAgentWorkspace,
  deleteAgentWorkspace,
  getAgentWorkspace,
  listAgentWorkspaces,
  updateAgentWorkspace,
} from '@proma/daemon/lib/agent-workspace-manager'
import {
  createAgentSession,
  deleteAgentSession,
  forkAgentSession,
  getAgentSessionMessages,
  getAgentSessionMeta,
  listActiveAgentSessions,
  listAgentSessions,
  searchAgentSessionMessages,
  updateAgentSessionMeta,
} from '@proma/daemon/lib/agent-session-manager'
import {
  cancelAgentQueuedMessage,
  enqueueAgentMessage,
  isAgentSessionBusy,
  listActiveAgentSessionSnapshots,
  listQueuedAgentMessages,
  runAgentHeadless,
  stopAgent,
} from '@proma/daemon/lib/agent-service'
import { permissionService } from '@proma/daemon/lib/agent-permission-service'
import { askUserService } from '@proma/daemon/lib/agent-ask-user-service'
import {
  acknowledgeTerminalOutput,
  createTerminal,
  getTerminalSnapshot,
  killTerminal,
  resizeTerminal,
  writeTerminal,
} from '@proma/daemon/lib/terminal-service'
import {
  listBridgeStatuses,
  startBridgeByName,
  stopBridgeByName,
} from '@proma/daemon/lib/bridge-registry'
import { fetchModels, listChannels, testChannelDirect } from '@proma/daemon/lib/channel-manager'
import { listAutomations } from '@proma/daemon/lib/automation-manager'
import { runAutomationNow } from '@proma/daemon/lib/automation-scheduler'
import { getDiffContents, getUnstagedChanges, listWorktrees } from '@proma/daemon/lib/git-diff-service'
import { getStewardConfig, updateStewardConfig } from '@proma/daemon/lib/steward-service'
import { cancelStewardRelay, listStewardRelayDtos, toStewardRelayDto } from '@proma/daemon/lib/steward-relay-service'
import {
  listMemoryOverview,
  readMemoryDocument,
  searchAllMemory,
  updateMemory,
} from '@proma/daemon/lib/memory-service'
import { searchMemoryHybridAsync } from '@proma/daemon/lib/memory-local-embedding'
import { searchWorkspaceFiles } from '@proma/daemon/lib/workspace-file-index-service'
import { proposeMemoryCandidate } from '@proma/daemon/lib/memory-candidate-service'
import { runMemoryDream } from '@proma/daemon/lib/memory-dream-service'
import { getRuntimeStatus, reinitializeRuntime } from '@proma/daemon/lib/runtime-init'
import { buildSessionCompactInput, type SessionCompactAccepted } from './session-compact'
import {
  type AgentCwdMode,
  type AgentDeferredQueueMessageInput,
  type AgentSendInput,
  type CreateAgentWorkspaceInput,
  type ForkSessionInput,
  type SessionWorkbenchLayout,
} from '@proma/shared'

type MemoryUpdateInput = Parameters<typeof updateMemory>[0]
type MemoryProposeInput = Parameters<typeof proposeMemoryCandidate>[0]
type MemoryDreamInput = Parameters<typeof runMemoryDream>[0]
type StewardUpdateInput = Parameters<typeof updateStewardConfig>[0]
type RuntimeInitInput = Parameters<typeof reinitializeRuntime>[0]
type TerminalCreateParams = Parameters<typeof createTerminal>[0]
type TerminalInputParams = Parameters<typeof writeTerminal>[0]
type TerminalResizeParams = Parameters<typeof resizeTerminal>[0]
type TerminalAckParams = Parameters<typeof acknowledgeTerminalOutput>[0]

function requireRecord(params: unknown, method: string): Record<string, unknown> {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw new Error(`${method} 缺少对象参数`)
  }
  return params as Record<string, unknown>
}

function requireString(obj: Record<string, unknown>, key: string, method: string): string {
  const value = obj[key]
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${method} 参数 "${key}" 必须为非空字符串`)
  }
  return value
}

/** `fs.read` 单次读取体积上限（10 MiB），防止读取超大文件撑爆 Daemon 内存。 */
export const MAX_CONTROL_FS_READ_BYTES = 10 * 1024 * 1024

/**
 * 剥离仅限主进程内部入口设置的隐藏回合与受控模式标记，
 * 供公共控制面 RPC（`agent.send` / `agent.queue.enqueue`）统一调用。
 */
export function sanitizePublicAgentInput(obj: Record<string, unknown>): Record<string, unknown> {
  const {
    internalTurn: _ignoredInternalTurn,
    memoryDreamMode: _ignoredMemoryDreamMode,
    projectMapProposalMode: _ignoredProjectMapProposalMode,
    ...publicInput
  } = obj
  return publicInput
}

function optionalString(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** 文件搜索：复用 daemon 工作区文件索引服务（异步 rg/降级扫描 + 路径模糊评分） */
async function searchFilesByName(rootDir: string, query: string, limit: number): Promise<Array<{ name: string; path: string; isDirectory: boolean }>> {
  const result = await searchWorkspaceFiles({ rootPath: rootDir, query, limit })
  return result.entries.map((entry) => ({
    name: entry.name,
    path: isAbsolute(entry.path) ? entry.path : resolve(rootDir, entry.path),
    isDirectory: entry.type === 'dir',
  }))
}

/**
 * 将核心域 RPC handler 批量注册到 LocalControlServer。
 * 返回本次实际注册的方法名列表。
 */
export function registerCoreControlRpcHandlers(server: LocalControlServer): string[] {
  const registered: string[] = []
  const register = <P = unknown, R = unknown>(
    method: string,
    handler: (params: P) => Promise<R> | R,
  ): void => {
    server.registerHandler<P, R>(method, handler)
    registered.push(method)
  }

  // ===== 系统与运行时域（配合 LocalControlServer 内置 3 个 daemon.*）=====
  register('runtime.status', () => getRuntimeStatus())
  register('runtime.reinit', async (params) => {
    const obj = params && typeof params === 'object' && !Array.isArray(params)
      ? (params as RuntimeInitInput)
      : {}
    return reinitializeRuntime(obj)
  })

  // ===== Workspace 域 =====
  register('workspace.list', () => listAgentWorkspaces())
  register('workspace.get', (params) => {
    const obj = requireRecord(params, 'workspace.get')
    return getAgentWorkspace(requireString(obj, 'id', 'workspace.get')) ?? null
  })
  register('workspace.create', async (params) => {
    const obj = requireRecord(params, 'workspace.create')
    if (typeof obj.name === 'string' && Object.keys(obj).length === 1) {
      return createAgentWorkspace(obj.name)
    }
    return createAgentWorkspace(obj as unknown as CreateAgentWorkspaceInput)
  })
  register('workspace.update', async (params) => {
    const obj = requireRecord(params, 'workspace.update')
    const id = requireString(obj, 'id', 'workspace.update')
    // 兼容 `{ id, name }` 与 `{ id, updates: { name } }` 两种写法；updateAgentWorkspace 当前只支持改名。
    const updates = obj.updates && typeof obj.updates === 'object' && !Array.isArray(obj.updates)
      ? obj.updates as Record<string, unknown>
      : obj
    return updateAgentWorkspace(id, { name: requireString(updates, 'name', 'workspace.update') })
  })
  register('workspace.delete', (params) => {
    const obj = requireRecord(params, 'workspace.delete')
    const id = requireString(obj, 'id', 'workspace.delete')
    if (obj.archive === true) {
      return archiveAgentWorkspace(id)
    }
    deleteAgentWorkspace(id)
    return { deleted: true, id }
  })

  // ===== Fs 域 =====
  register('fs.list', (params) => {
    const obj = requireRecord(params, 'fs.list')
    const dirPath = requireString(obj, 'path', 'fs.list')
    const entries = readdirSync(dirPath, { withFileTypes: true })
    return entries.map((entry) => {
      const fullPath = join(dirPath, entry.name)
      let size = 0
      let mtimeMs = 0
      try {
        const st = statSync(fullPath)
        size = st.size
        mtimeMs = st.mtimeMs
      } catch {
        // 忽略悬空符号链接或无权限条目
      }
      return {
        name: entry.name,
        path: fullPath,
        isDirectory: entry.isDirectory(),
        isFile: entry.isFile(),
        size,
        mtimeMs,
      }
    })
  })
  register('fs.read', (params) => {
    const obj = requireRecord(params, 'fs.read')
    const filePath = requireString(obj, 'path', 'fs.read')
    const st = statSync(filePath)
    if (!st.isFile()) {
      throw new Error(`fs.read 目标不是普通文件: ${filePath}`)
    }
    if (st.size > MAX_CONTROL_FS_READ_BYTES) {
      throw new Error(
        `fs.read 文件体积超过上限（${st.size} 字节 > ${MAX_CONTROL_FS_READ_BYTES} 字节）: ${filePath}`,
      )
    }
    const content = readFileSync(filePath, 'utf8')
    return { path: filePath, content }
  })
  register('fs.write', (params) => {
    const obj = requireRecord(params, 'fs.write')
    const filePath = requireString(obj, 'path', 'fs.write')
    if (typeof obj.content !== 'string') {
      throw new Error('fs.write 参数 "content" 必须为字符串')
    }
    writeFileSync(filePath, obj.content, 'utf8')
    return { path: filePath, writtenBytes: Buffer.byteLength(obj.content, 'utf8') }
  })
  register('fs.stat', (params) => {
    const obj = requireRecord(params, 'fs.stat')
    const targetPath = requireString(obj, 'path', 'fs.stat')
    const st = statSync(targetPath)
    return {
      path: targetPath,
      isDirectory: st.isDirectory(),
      isFile: st.isFile(),
      size: st.size,
      mtimeMs: st.mtimeMs,
      birthtimeMs: st.birthtimeMs,
    }
  })
  register('fs.search', async (params) => {
    const obj = requireRecord(params, 'fs.search')
    const rootDir = requireString(obj, 'path', 'fs.search')
    const query = requireString(obj, 'query', 'fs.search')
    const rawLimit = typeof obj.limit === 'number' && Number.isFinite(obj.limit) ? Math.floor(obj.limit) : 50
    const limit = Math.max(1, Math.min(rawLimit, 200))
    return searchFilesByName(rootDir, query, limit)
  })

  // ===== Git 域 =====
  register('git.status', async (params) => {
    const obj = requireRecord(params, 'git.status')
    const dirPath = requireString(obj, 'dirPath', 'git.status')
    const baseRef = optionalString(obj, 'baseRef')
    return getUnstagedChanges(dirPath, baseRef)
  })
  register('git.diff', async (params) => {
    const obj = requireRecord(params, 'git.diff')
    const dirPath = requireString(obj, 'dirPath', 'git.diff')
    const filePath = requireString(obj, 'filePath', 'git.diff')
    return getDiffContents(dirPath, filePath, optionalString(obj, 'gitRoot'), optionalString(obj, 'baseRef'))
  })
  register('git.worktrees', async (params) => {
    const obj = requireRecord(params, 'git.worktrees')
    return listWorktrees(requireString(obj, 'repoPath', 'git.worktrees'))
  })

  const launchHeadlessAgentRun = (input: AgentSendInput): { accepted: true; sessionId: string } => {
    void runAgentHeadless(input, {
      onError: (error) => {
        console.error(`[控制面] agent 运行失败（sessionId=${input.sessionId}）:`, error)
      },
      onComplete: () => {},
      onTitleUpdated: () => {},
    }).catch((error) => {
      console.error(`[控制面] agent 启动异常（sessionId=${input.sessionId}）:`, error)
    })
    return { accepted: true, sessionId: input.sessionId }
  }

  // ===== Session 域 =====
  register('session.list', (params) => {
    const includeArchived =
      params && typeof params === 'object' && !Array.isArray(params)
        ? (params as Record<string, unknown>).includeArchived === true
        : false
    return includeArchived ? listAgentSessions() : listActiveAgentSessions()
  })
  register('session.get', (params) => {
    const obj = requireRecord(params, 'session.get')
    return getAgentSessionMeta(requireString(obj, 'id', 'session.get')) ?? null
  })
  register('session.create', (params) => {
    const obj = params && typeof params === 'object' && !Array.isArray(params)
      ? (params as Record<string, unknown>)
      : {}
    return createAgentSession(
      optionalString(obj, 'title'),
      optionalString(obj, 'channelId'),
      optionalString(obj, 'workspaceId'),
      optionalString(obj, 'modelId'),
      optionalString(obj, 'agentCwdMode') as AgentCwdMode | undefined,
      optionalString(obj, 'sessionWorkbenchLayout') as SessionWorkbenchLayout | undefined,
      obj.isDraft === true ? true : undefined,
    )
  })
  register('session.update', (params) => {
    const obj = requireRecord(params, 'session.update')
    const id = requireString(obj, 'id', 'session.update')
    const updates = requireRecord(obj.updates, 'session.update.updates')
    return updateAgentSessionMeta(id, updates)
  })
  register('session.delete', (params) => {
    const obj = requireRecord(params, 'session.delete')
    const id = requireString(obj, 'id', 'session.delete')
    deleteAgentSession(id)
    return { deleted: true, id }
  })
  register('session.messages.get', (params) => {
    const obj = requireRecord(params, 'session.messages.get')
    return getAgentSessionMessages(requireString(obj, 'id', 'session.messages.get'))
  })
  register('session.search', async (params) => {
    const obj = requireRecord(params, 'session.search')
    return searchAgentSessionMessages(requireString(obj, 'query', 'session.search'))
  })
  register('session.compact', (params): SessionCompactAccepted => {
    // 仓库没有独立的会话压缩 API：手动压缩通过 headless 运行发送 '/compact' 触发，
    // 这里只做参数/状态校验并异步接受，不伪造同步压缩完成。
    // 也不要用 setAgentSessionLiveCompactEnabled 冒充压缩（它只是切换 Live Compact 开关）。
    const input = buildSessionCompactInput(params, {
      getSessionMeta: getAgentSessionMeta,
      isSessionBusy: isAgentSessionBusy,
    })
    launchHeadlessAgentRun(input)
    return { accepted: true, sessionId: input.sessionId, compacting: true }
  })
  register('session.fork', async (params) => {
    const obj = requireRecord(params, 'session.fork')
    requireString(obj, 'sessionId', 'session.fork')
    return forkAgentSession(obj as unknown as ForkSessionInput)
  })
  register('session.activeSnapshots', () => listActiveAgentSessionSnapshots())

  // ===== Agent 域 =====
  register('agent.send', (params) => {
    const obj = requireRecord(params, 'agent.send')
    requireString(obj, 'sessionId', 'agent.send')
    requireString(obj, 'userMessage', 'agent.send')
    requireString(obj, 'channelId', 'agent.send')
    // 控制面是公共调用方：统一剥离仅限主进程内部入口设置的隐藏回合标记。
    const publicInput = sanitizePublicAgentInput(obj)
    return launchHeadlessAgentRun(publicInput as unknown as AgentSendInput)
  })
  register('agent.stop', (params) => {
    const obj = requireRecord(params, 'agent.stop')
    const sessionId = requireString(obj, 'sessionId', 'agent.stop')
    stopAgent(sessionId)
    return { stopped: true, sessionId }
  })
  register('agent.queue.enqueue', (params) => {
    const obj = requireRecord(params, 'agent.queue.enqueue')
    const sessionId = requireString(obj, 'sessionId', 'agent.queue.enqueue')
    requireString(obj, 'userMessage', 'agent.queue.enqueue')
    requireString(obj, 'channelId', 'agent.queue.enqueue')
    const queueMessageId = optionalString(obj, 'queueMessageId') ?? randomUUID()
    // 控制面是公共调用方：统一剥离仅限主进程内部入口设置的隐藏回合标记。
    const publicInput = sanitizePublicAgentInput(obj)
    const input = {
      ...publicInput,
      sessionId,
      queueMessageId,
    } as unknown as AgentDeferredQueueMessageInput
    const disposition = enqueueAgentMessage(input)
    return { accepted: true, sessionId, queueMessageId, disposition }
  })
  register('agent.queue.list', (params) => {
    const obj = requireRecord(params, 'agent.queue.list')
    return listQueuedAgentMessages(requireString(obj, 'sessionId', 'agent.queue.list'))
  })
  register('agent.queue.cancel', (params) => {
    const obj = requireRecord(params, 'agent.queue.cancel')
    const sessionId = requireString(obj, 'sessionId', 'agent.queue.cancel')
    const messageId = requireString(obj, 'messageId', 'agent.queue.cancel')
    return { cancelled: cancelAgentQueuedMessage({ sessionId, messageId }) }
  })
  register('agent.permission.respond', (params) => {
    const obj = requireRecord(params, 'agent.permission.respond')
    const requestId = requireString(obj, 'requestId', 'agent.permission.respond')
    const behavior = obj.behavior === 'allow' ? 'allow' : 'deny'
    const alwaysAllow = obj.alwaysAllow === true
    const sessionId = permissionService.respondToPermission(requestId, behavior, alwaysAllow)
    return { resolved: sessionId !== null, sessionId }
  })
  register('agent.askUser.respond', (params) => {
    const obj = requireRecord(params, 'agent.askUser.respond')
    const requestId = requireString(obj, 'requestId', 'agent.askUser.respond')
    const answers = requireRecord(obj.answers, 'agent.askUser.respond.answers') as Record<string, string>
    const sessionId = askUserService.respondToAskUser(requestId, answers)
    return { resolved: sessionId !== null, sessionId }
  })

  // ===== Terminal 域 =====
  register('terminal.create', async (params) => {
    const obj = requireRecord(params, 'terminal.create')
    return createTerminal(obj as unknown as TerminalCreateParams)
  })
  register('terminal.input', async (params) => {
    const obj = requireRecord(params, 'terminal.input')
    await writeTerminal(obj as unknown as TerminalInputParams)
    return { ok: true }
  })
  register('terminal.resize', async (params) => {
    const obj = requireRecord(params, 'terminal.resize')
    await resizeTerminal(obj as unknown as TerminalResizeParams)
    return { ok: true }
  })
  register('terminal.kill', (params) => {
    const obj = requireRecord(params, 'terminal.kill')
    const terminalId = requireString(obj, 'terminalId', 'terminal.kill')
    killTerminal(terminalId)
    return { killed: true, terminalId }
  })
  register('terminal.snapshot', (params) => {
    const obj = requireRecord(params, 'terminal.snapshot')
    return getTerminalSnapshot(requireString(obj, 'terminalId', 'terminal.snapshot'))
  })
  register('terminal.ack', (params) => {
    const obj = requireRecord(params, 'terminal.ack')
    acknowledgeTerminalOutput(obj as unknown as TerminalAckParams)
    return { ok: true }
  })

  // ===== Steward 域 =====
  register('steward.config.get', () => getStewardConfig())
  register('steward.relays.list', (params) => {
    const obj = params && typeof params === 'object' && !Array.isArray(params)
      ? (params as Record<string, unknown>)
      : {}
    return listStewardRelayDtos({
      originSessionId: optionalString(obj, 'originSessionId'),
      workspaceId: optionalString(obj, 'workspaceId'),
    })
  })
  register('steward.relays.cancel', (params) => {
    const obj = requireRecord(params, 'steward.relays.cancel')
    const relayId = requireString(obj, 'relayId', 'steward.relays.cancel')
    const originSessionId = requireString(obj, 'originSessionId', 'steward.relays.cancel')
    const result = cancelStewardRelay(relayId, originSessionId, optionalString(obj, 'reason'))
    return { relay: toStewardRelayDto(result.relay), alreadySettled: result.alreadySettled }
  })
  register('steward.executionMode.set', (params) => {
    const obj = requireRecord(params, 'steward.executionMode.set')
    return updateStewardConfig(obj as unknown as StewardUpdateInput)
  })

  // ===== Memory 域 =====
  register('memory.overview', () => listMemoryOverview())
  register('memory.search', async (params) => {
    const obj = requireRecord(params, 'memory.search')
    const query = requireString(obj, 'query', 'memory.search')
    const workspaceSlug = optionalString(obj, 'workspaceSlug')
    const limit = typeof obj.limit === 'number' && Number.isFinite(obj.limit) ? obj.limit : 20
    return workspaceSlug ? searchMemoryHybridAsync(query, workspaceSlug, limit) : searchAllMemory(query, limit)
  })
  register('memory.read', (params) => {
    const obj = requireRecord(params, 'memory.read')
    const target = requireString(obj, 'target', 'memory.read')
    return readMemoryDocument(target, optionalString(obj, 'workspaceSlug'))
  })
  register('memory.update', (params) => {
    const obj = requireRecord(params, 'memory.update')
    const input = requireRecord(obj.input ?? obj, 'memory.update.input')
    return updateMemory(input as unknown as MemoryUpdateInput, optionalString(obj, 'workspaceSlug'))
  })
  register('memory.propose', (params) => {
    const obj = requireRecord(params, 'memory.propose')
    return proposeMemoryCandidate(obj as unknown as MemoryProposeInput)
  })
  register('memory.dream', async (params) => {
    const obj = requireRecord(params, 'memory.dream')
    return runMemoryDream(obj as unknown as MemoryDreamInput)
  })

  // ===== Channel / Bridge / Automation 域 =====
  register('channel.list', () => listChannels())
  register('channel.models', async (params) => {
    const obj = requireRecord(params, 'channel.models')
    return fetchModels(obj as unknown as Parameters<typeof fetchModels>[0])
  })
  register('channel.test', async (params) => {
    const obj = requireRecord(params, 'channel.test')
    return testChannelDirect(obj as unknown as Parameters<typeof testChannelDirect>[0])
  })
  register('bridge.status.all', () => listBridgeStatuses())
  register('bridge.start', async (params) => {
    const obj = requireRecord(params, 'bridge.start')
    return startBridgeByName(requireString(obj, 'name', 'bridge.start'))
  })
  register('bridge.stop', (params) => {
    const obj = requireRecord(params, 'bridge.stop')
    return stopBridgeByName(requireString(obj, 'name', 'bridge.stop'))
  })
  register('automation.list', () => listAutomations())
  register('automation.runNow', async (params) => {
    const obj = requireRecord(params, 'automation.runNow')
    const id = requireString(obj, 'id', 'automation.runNow')
    await runAutomationNow(id)
    return { triggered: true, id }
  })

  return registered
}
