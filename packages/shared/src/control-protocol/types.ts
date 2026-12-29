/**
 * Proma 本地控制面（Local Control Plane）协议单一真源（M7）。
 *
 * 适用范围：本机可信客户端（`apps/cli`、未来 NSH/GPUI 壳、Electron `--connect-daemon`）。
 * 传输形态：
 * - HTTP JSON-RPC 2.0：`POST /control/v1/rpc`
 * - 持久化 WebSocket 事件流：`/control/v1/events`
 *
 * 涵盖核心 7 域（共 59 个方法）与 16 类实时事件 topic。
 * 安全边界：本协议与外部 `/v1/*` ExternalApiServer 物理隔离，仅接受 `daemon-control.json` 中的随机 256-bit Cookie Token。
 */

export const CONTROL_PROTOCOL_VERSION = 1
export const CONTROL_RPC_PATH = '/control/v1/rpc'
export const CONTROL_EVENTS_PATH = '/control/v1/events'

// ===== JSON-RPC 2.0 基础信封 =====

export type ControlRpcId = string | number | null

export interface ControlRpcRequest<M extends string = string, P = unknown> {
  readonly jsonrpc: '2.0'
  readonly id: ControlRpcId
  readonly method: M
  readonly params?: P
}

export interface ControlRpcErrorObject {
  readonly code: number
  readonly message: string
  readonly data?: unknown
}

export interface ControlRpcSuccess<R = unknown> {
  readonly jsonrpc: '2.0'
  readonly id: ControlRpcId
  readonly result: R
}

export interface ControlRpcErrorResponse {
  readonly jsonrpc: '2.0'
  readonly id: ControlRpcId
  readonly error: ControlRpcErrorObject
}

export type ControlRpcResponse<R = unknown> = ControlRpcSuccess<R> | ControlRpcErrorResponse

export const CONTROL_RPC_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  UNAUTHORIZED: -32001,
  NOT_IMPLEMENTED: -32004,
} as const

// ===== 实时事件流（WS /control/v1/events）=====

export const CONTROL_EVENT_TOPICS = [
  'daemon.state_changed',
  'workspace.files_changed',
  'workspace.capabilities_changed',
  'session.meta_changed',
  'agent.stream',
  'agent.permission_request',
  'agent.ask_user_request',
  'agent.queue_status',
  'terminal.output',
  'terminal.exit',
  'steward.relay_updated',
  'steward.worker_message',
  'memory.changed',
  'channel.changed',
  'bridge.status_changed',
  'automation.changed',
] as const

export type ControlEventTopic = (typeof CONTROL_EVENT_TOPICS)[number]

export interface ControlEventFrame<T = unknown> {
  readonly seq: number
  readonly topic: string
  readonly payload: T
  readonly timestamp: number
}

/** 客户端发送给 WS 控制面的订阅/心跳消息 */
export type ControlWsClientMessage =
  | { readonly type: 'subscribe'; readonly topics?: string[]; readonly lastSeq?: number }
  | { readonly type: 'unsubscribe'; readonly topics: string[] }
  | { readonly type: 'ping' }
  | { readonly type: 'rpc'; readonly request: ControlRpcRequest }

/** 服务端推送给 WS 客户端的消息 */
export type ControlWsServerMessage =
  | { readonly type: 'event'; readonly event: ControlEventFrame }
  | { readonly type: 'subscribed'; readonly topics: string[]; readonly currentSeq: number; readonly replayedCount: number }
  | { readonly type: 'pong'; readonly timestamp: number }
  | { readonly type: 'rpc_response'; readonly response: ControlRpcResponse }
  | { readonly type: 'error'; readonly message: string }

// ===== 核心 7 域方法清单（共 59 个） =====

export const CONTROL_RPC_METHODS = [
  // 1. 系统与健康（5）
  'daemon.health',
  'daemon.info',
  'daemon.shutdown',
  'runtime.status',
  'runtime.reinit',
  // 2. 工作区与文件（13）
  'workspace.list',
  'workspace.get',
  'workspace.create',
  'workspace.update',
  'workspace.delete',
  'fs.list',
  'fs.read',
  'fs.write',
  'fs.stat',
  'fs.search',
  'git.status',
  'git.diff',
  'git.worktrees',
  // 3. 会话管理（10）
  'session.list',
  'session.get',
  'session.create',
  'session.update',
  'session.delete',
  'session.messages.get',
  'session.search',
  'session.compact',
  'session.fork',
  'session.activeSnapshots',
  // 4. Agent 运行与交互（7）
  'agent.send',
  'agent.stop',
  'agent.queue.enqueue',
  'agent.queue.cancel',
  'agent.queue.list',
  'agent.permission.respond',
  'agent.askUser.respond',
  // 5. 终端 PTY（6）
  'terminal.create',
  'terminal.input',
  'terminal.resize',
  'terminal.kill',
  'terminal.snapshot',
  'terminal.ack',
  // 6. Steward & Memory（10）
  'steward.config.get',
  'steward.relays.list',
  'steward.relays.cancel',
  'steward.executionMode.set',
  'memory.overview',
  'memory.search',
  'memory.read',
  'memory.update',
  'memory.propose',
  'memory.dream',
  // 7. 渠道 / 模型 / IM Bridge / Automation（8）
  'channel.list',
  'channel.models',
  'channel.test',
  'bridge.status.all',
  'bridge.start',
  'bridge.stop',
  'automation.list',
  'automation.runNow',
] as const

export type ControlRpcMethod = (typeof CONTROL_RPC_METHODS)[number]

export interface DaemonHealthResult {
  readonly ok: true
  readonly pid: number
  readonly uptimeMs: number
  readonly mode: 'headless' | 'electron'
  readonly protocolVersion: number
  readonly currentSeq: number
  /** 后台服务（工作区监听、Bridge、调度器等）是否已完成初始化 */
  readonly backgroundReady?: boolean
}

export interface DaemonInfoResult {
  readonly pid: number
  readonly mode: 'headless' | 'electron'
  readonly appVersion: string
  readonly platform: string
  readonly nodeVersion: string
  readonly protocolVersion: number
  readonly startedAt: number
  readonly registeredMethods: string[]
  readonly activeWsClients: number
}
