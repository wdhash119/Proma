/**
 * 主进程 ↔ utility 进程运行时客户端（`../agent-runtime-client`）的单点 mock。
 *
 * ## 为什么需要这个模块
 *
 * `PiUtilityAdapter` 直接 `new AgentRuntimeClient(...)`，而真实客户端要 fork Electron
 * utility 进程、走 MessagePort 握手，单测里跑不起来。迁移前有三个测试文件各自
 * `mock.module('../agent-runtime-client', ...)` 注册自己那份 `FakeAgentRuntimeClient`：
 *
 * - `adapters/live-compact-toggle.test.ts`：记录全部 RPC，QUERY_START 记住 queryId，
 *   QUERY_ABORT 才推 `query.end`（用于断言「运行中的查询收到 setLiveCompact RPC」）；
 * - `adapters/live-compact-wiring.test.ts`：记录构造参数（断言 fork env）与 QUERY_START
 *   的 input，QUERY_START 后立刻用 `queueMicrotask` 推 `query.end` 收尾；
 * - `adapters/pi-utility-adapter.test.ts`：记录 QUERY_START 的 input，QUERY_START 后推
 *   `project_instruction_state` callback 再推 `query.end`。
 *
 * Bun 的 `mock.module` 是进程级注册表（语义见 `env-mocks.ts` 头部）：三份假实现形状相同
 * 但行为不同，谁后注册谁生效，于是「单跑绿、全量跑失败」。这里合并成**一个**假客户端，
 * 差异收敛到 `agentRuntimeClientMockState.onQueryStart` 这个可替换的行为句柄。
 *
 * ## 默认行为（与真实运行时对齐）
 *
 * - 所有 RPC 都记录进 `calls`，payload 先 `structuredClone`，模拟 MessagePort 序列化边界；
 * - 构造函数记录 `lastOptions`（fork env 断言入口）；
 * - QUERY_START 记录 `queryInput`，然后执行 `onQueryStart`；**默认不推任何事件**，
 *   也就是查询保持 active，直到显式 abort —— 与真实 utility 进程一致；
 * - QUERY_ABORT 回 `{ accepted: true, completed: true }` 并推一条 `query.end`，
 *   与真实运行时「abort 后收尾」的时序一致；
 * - 其它 RPC 一律回 `{ accepted: true }`。
 *
 * ## 调用方式
 *
 * ```ts
 * import {
 *   agentRuntimeClientMockState,
 *   reclaimAgentRuntimeClientMock,
 *   resetAgentRuntimeClientMock,
 * } from '../test-support/agent-runtime-client-mock'
 *
 * // ① 抢注册槽：必须写在动态加载业务模块之前（静态 import 会被提升）。
 * reclaimAgentRuntimeClientMock()
 * const { PiUtilityAdapter } = await import('./pi-utility-adapter')
 *
 * // ② 每例复位，并按需声明本文件的 QUERY_START 剧本。
 * beforeEach(() => {
 *   resetAgentRuntimeClientMock()
 *   agentRuntimeClientMockState.onQueryStart = ({ emit }) => {
 *     queueMicrotask(() => emit(AGENT_RUNTIME_METHODS.EVENT_QUERY_END, {}))
 *   }
 * })
 * ```
 */

import { mock } from 'bun:test'
import {
  AGENT_RUNTIME_METHODS,
  AGENT_RUNTIME_PROTOCOL_VERSION,
  type AgentRuntimeEvent,
  type AgentRuntimeRequest,
} from '@proma/shared'

type RuntimeEventListener = (event: AgentRuntimeEvent) => void
type RuntimeRequestHandler = (request: AgentRuntimeRequest) => Promise<unknown>

/** 构造参数：只对齐测试会断言的部分（env 用于 fork 注入断言）。 */
export interface MockAgentRuntimeClientOptions {
  sessionId: string
  env?: NodeJS.ProcessEnv
}

export interface RecordedRuntimeCall {
  method: string
  payload?: unknown
}

/** `onQueryStart` 拿到的剧本上下文。 */
export interface QueryStartScript {
  queryId: string
  /** QUERY_START 跨序列化边界后的 input；极端情况下（payload 形状非法）为 undefined。 */
  input: Record<string, unknown> | undefined
  /** 推一条 runtime 事件给客户端监听者，等价 utility 进程侧的 postMessage。 */
  emit: (method: string, payload: unknown) => void
}

export interface AgentRuntimeClientMockState {
  /** 全部 RPC 调用，按发生顺序。 */
  calls: RecordedRuntimeCall[]
  /** 最近一次构造的 options。 */
  lastOptions: MockAgentRuntimeClientOptions | undefined
  /** 最近一次 QUERY_START 的 input（已跨序列化边界克隆）。 */
  queryInput: Record<string, unknown> | undefined
  /**
   * QUERY_START 之后的剧本。
   *
   * 默认 undefined：不推事件，查询保持 active 直到 abort —— 需要「运行中」语义的用例
   * 依赖这一点。需要自动收尾的文件在这里显式推 `query.end`。
   */
  onQueryStart?: (script: QueryStartScript) => void
}

function createDefaultState(): AgentRuntimeClientMockState {
  return { calls: [], lastOptions: undefined, queryInput: undefined, onQueryStart: undefined }
}

/** mock 的当前行为；`resetAgentRuntimeClientMock()` 会整体复位。 */
export const agentRuntimeClientMockState: AgentRuntimeClientMockState = createDefaultState()

class MockAgentRuntimeClient {
  private readonly sessionId: string
  private listener: RuntimeEventListener | undefined
  private queryId: string | undefined

  constructor(options: MockAgentRuntimeClientOptions) {
    this.sessionId = options.sessionId
    agentRuntimeClientMockState.lastOptions = options
  }

  setRequestHandler(_handler: RuntimeRequestHandler): void {}

  onEvent(listener: RuntimeEventListener): () => void {
    this.listener = listener
    return () => {
      if (this.listener === listener) this.listener = undefined
    }
  }

  async call(method: string, payload?: unknown): Promise<unknown> {
    agentRuntimeClientMockState.calls.push({
      method,
      payload: payload === undefined ? undefined : structuredClone(payload),
    })

    if (method === AGENT_RUNTIME_METHODS.QUERY_START) {
      const start = structuredClone(payload) as { queryId: string; input?: Record<string, unknown> }
      this.queryId = start.queryId
      agentRuntimeClientMockState.queryInput = start.input
      agentRuntimeClientMockState.onQueryStart?.({
        queryId: start.queryId,
        input: start.input,
        emit: (eventMethod, eventPayload) => this.emit(eventMethod, eventPayload),
      })
      return { accepted: true, queryId: start.queryId }
    }

    if (method === AGENT_RUNTIME_METHODS.QUERY_ABORT) {
      // 真实运行时在 abort 后会推一条 query.end；这里照同样时序收尾。
      this.emit(AGENT_RUNTIME_METHODS.EVENT_QUERY_END, {})
      return { accepted: true, completed: true }
    }

    return { accepted: true }
  }

  async stop(): Promise<void> {}

  private emit(method: string, payload: unknown): void {
    this.listener?.({
      protocolVersion: AGENT_RUNTIME_PROTOCOL_VERSION,
      bootId: 'test-boot',
      kind: 'event',
      method,
      sessionId: this.sessionId,
      queryId: this.queryId,
      payload,
    })
  }
}

const agentRuntimeClientModuleMock = { AgentRuntimeClient: MockAgentRuntimeClient }

let installed = false

function register(): void {
  mock.module('../agent-runtime-client', () => agentRuntimeClientModuleMock)
}

/** 幂等注册：模块首次 import 时调用一次即可。 */
export function installAgentRuntimeClientMock(): void {
  if (installed) return
  installed = true
  register()
}

/**
 * 无条件重新注册，抢回注册槽。
 *
 * 用途：更早的测试文件（外部贡献或回滚进来的旧风格文件）注册过自己的
 * `../agent-runtime-client` mock 时，已迁移文件在动态加载业务模块前调用本函数换回统一假实现。
 */
export function reclaimAgentRuntimeClientMock(): void {
  installed = true
  register()
}

/** 复位行为句柄并重新注册（防止同进程更早的 `mock.restore()` 留下空槽）。 */
export function resetAgentRuntimeClientMock(): void {
  Object.assign(agentRuntimeClientMockState, createDefaultState())
  reclaimAgentRuntimeClientMock()
}

/**
 * 已知边界：
 *
 * 1. 只提供 `AgentRuntimeClient`。新增对 `../agent-runtime-client` 其它具名导出的运行时
 *    依赖时，后续加载的文件会拿到不完整形状，需要同步扩展本 mock。
 * 2. 假客户端不 fork 进程、不做握手，`start()` / `currentState` / `isReady` 等不在
 *    形状里。需要这些语义的测试不适用本 mock。
 * 3. `onQueryStart` 是共享可变字段，必须每例复位；漏掉会让下一个用例沿用上一个用例的
 *    收尾剧本。
 */

installAgentRuntimeClientMock()
