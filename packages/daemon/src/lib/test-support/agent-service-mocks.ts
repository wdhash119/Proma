/**
 * 业务模块 mock 单点注册（`./agent-service`）
 *
 * ## 为什么需要这个模块
 *
 * `./agent-service` 是 mock.module 冲突清单里最大的一类：10 个测试文件各自注册一份
 * 4 键形状（agentEventBus / runAgentHeadless / stopAgent / isAgentSessionActive）。
 * Bun 的 mock.module 是**进程级全局注册表**（语义见 `test-support/env-mocks.ts` 头部说明）：
 * 同一模块名可重复注册、后注册覆盖先注册、且只对之后加载的模块生效。
 *
 * 于是两份同样"够用"的 mock 会互相覆盖：谁先跑谁决定后续文件看到的形状。虽然这 10 份形状
 * 恰好相同、暂时没炸，但任何一处补字段（例如某个文件要断言 `agentEventBus.emit`）都会
 * 立刻变成顺序依赖；而真实 agent-service 会在加载时拉起 Pi 适配器与 Electron 运行时，
 * 所以这些文件也不能退回真实实现。
 *
 * ## 本模块的做法
 *
 * - `./agent-service` 只在这里注册一次，形状取该模块**全部值导出**：即使某个文件后续开始
 *   import `runAgent`、`saveFilesToAgentSession` 之类的导出，也不会因为 mock 少键而
 *   `ExportNotFound` 整文件挂掉。
 * - 注册出去的是**稳定对象**，行为由可变的 `agentServiceMockState` 驱动：测试在
 *   `beforeEach` 改状态、`afterEach` 调 `resetAgentServiceMocks()` 复位。不要在测试文件里
 *   再 `mock.module('../agent-service', ...)`，也不要断言注册时的默认值。
 * - 与本阶段其它 helper 一致：注册在模块被 `import` 时自动完成（模块级标志防重复），
 *   仓库根 `bun test` 与包目录/单文件直跑都不需要 preload。
 *
 * ## 调用方式
 *
 * ```ts
 * import { agentServiceMockState, reclaimAgentServiceMocks, resetAgentServiceMocks }
 *   from './test-support/agent-service-mocks'
 *
 * // ① 文件起始处抢占注册槽：更早的文件可能注册过自己的 agent-service mock，
 * //    这里显式把注册换回完整形状。必须写在动态 import 业务模块之前
 * //    （静态 import 会被提升，业务模块一律用 await import）。
 * reclaimAgentServiceMocks()
 *
 * // ② 每例设置行为、结束后复位：
 * beforeEach(() => {
 *   // 需要断言"传给 Agent 的输入"时替换 runAgentHeadless，自己记录入参。
 *   agentServiceMockState.runAgentHeadless = (input) => { runs.push(input) }
 *   // 需要"会话正在运行"分支时改判定。
 *   agentServiceMockState.isAgentSessionActive = () => true
 * })
 * afterEach(() => {
 *   resetAgentServiceMocks()
 * })
 * ```
 *
 * ## 已知边界
 *
 * 1. 本模块注册的是**假实现**，不是真实 agent-service。任何需要真实 Agent 运行、
 *    真实文件落盘（saveFiles*）、真实队列调度的测试都不应加载本 mock；那类测试应显式说明
 *    自己的隔离方式（源码契约断言或独立进程）。
 * 2. `runAgent` / `rewindAgentSession` / `saveFilesToAgentSession` / `saveFilesToWorkspaceFiles` /
 *    `submitOrEnqueueAgentMessage` 是**调用即抛错**的 stub：它们需要真实的 orchestrator 状态，
 *    静默返回假值会让测试误以为跑通。测试要触达这些入口时，请显式覆盖对应字段。
 * 3. `agentEventBus` 只实现 `on` / `emit` / `use` 三个方法的简化语义（同步分发、单个 handler
 *    抛错不影响其它 handler），不实现真实 EventBus 的中间件链顺序保证；需要中间件语义的
 *    测试请直接测 `agent-event-bus.ts`。
 * 4. 已迁移文件共享同一份 `agentServiceMockState`，必须成对使用「beforeEach 设置 →
 *    afterEach `resetAgentServiceMocks()`」；漏掉复位会让下一个用例看到上一个用例的
 *    runAgentHeadless 覆写与 stopAgent 记录。
 */

import { mock } from 'bun:test'
import type {
  AgentExternalRunSource,
  AgentMessage,
  AgentSendInput,
  AgentStreamPayload,
} from '@proma/shared'
import type { AgentHeadlessCompleteOptions } from '../agent-service'

/** `runAgentHeadless` 的 callbacks 参数（与 agent-service 的同名内联类型保持一致）。 */
export interface AgentServiceHeadlessCallbacks {
  onError: (error: string) => void
  onComplete: (messages?: AgentMessage[], opts?: AgentHeadlessCompleteOptions) => void
  onTitleUpdated: (title: string) => void
  source?: AgentExternalRunSource
  originSessionId?: string
}

/** `runAgentHeadless` 的假实现签名；`extensions` 透传但不解读。 */
export type AgentServiceRunHeadlessMock = (
  input: AgentSendInput,
  callbacks: AgentServiceHeadlessCallbacks,
  extensions?: unknown,
) => Promise<void> | void

type AgentEventBusHandler = (sessionId: string, payload: AgentStreamPayload) => void

export interface AgentServiceMockState {
  /**
   * `runAgentHeadless` 的假实现。
   *
   * 默认立即 resolve 且**不回调任何 callback**（保持迁移前「空操作」语义）；需要断言入参、
   * 模拟 onComplete / onError 的用例在 `beforeEach` 覆盖它。
   */
  runAgentHeadless: AgentServiceRunHeadlessMock
  /** `isAgentSessionActive` 的判定；默认任何会话都不活跃。 */
  isAgentSessionActive: (sessionId: string) => boolean
  /** `isAgentSessionBusy` 的判定；默认任何会话都不忙。 */
  isAgentSessionBusy: (sessionId: string) => boolean
  /** `stopAgent` 被调用的会话 ID，按调用顺序记录；`resetAgentServiceMocks()` 清空。 */
  stoppedSessionIds: string[]
  /** 事件总线监听器；由 mock 的 `on` / `emit` 维护，测试不要直接增删。 */
  eventHandlers: Set<AgentEventBusHandler>
}

function createDefaultState(): AgentServiceMockState {
  return {
    runAgentHeadless: async () => {},
    isAgentSessionActive: () => false,
    isAgentSessionBusy: () => false,
    stoppedSessionIds: [],
    eventHandlers: new Set(),
  }
}

/**
 * agent-service mock 的当前行为。
 *
 * 与 `electronMockState` 一样是一层可变字段，`resetAgentServiceMocks()` 会整体替换，
 * 因此不要在测试里长期持有 `agentServiceMockState.eventHandlers` 这类子对象引用。
 */
export const agentServiceMockState: AgentServiceMockState = createDefaultState()

/**
 * 事件总线 mock：语义与 `AgentEventBus` 对齐到「够用」为止。
 *
 * - `on(handler)` 订阅并返回取消函数（Bridge / 命令处理器在 stop 时调用取消函数）；
 * - `emit(sessionId, payload)` 同步分发给当前全部 handler，单个 handler 抛错只打日志；
 * - `use()` 接受并忽略中间件，仅为形状完整（真实中间件链请测 agent-event-bus.ts）。
 */
const agentEventBusMock = {
  on(handler: AgentEventBusHandler): () => void {
    agentServiceMockState.eventHandlers.add(handler)
    return () => {
      agentServiceMockState.eventHandlers.delete(handler)
    }
  },
  emit(sessionId: string, payload: AgentStreamPayload): void {
    for (const handler of agentServiceMockState.eventHandlers) {
      try {
        handler(sessionId, payload)
      } catch (error) {
        console.error('[AgentEventBus mock] 事件处理器错误:', error)
      }
    }
  },
  use(): void {},
}

/** 调用即抛错：这些入口需要真实 orchestrator 状态，假值会掩盖失败。 */
function notImplemented(name: string): never {
  throw new Error(`agent-service mock 未实现 ${name}：请在该用例里显式覆盖对应行为`)
}

/**
 * 全部值导出的假形状。
 *
 * 只读查询返回中性值（false / 空数组 / 空操作），写入口与需要真实状态的入口抛错，
 * 避免测试在错误的前提下静默通过。
 */
function buildAgentServiceModuleMock(): Record<string, unknown> {
  return {
    agentEventBus: agentEventBusMock,

    reserveAgentSessionStart: () => () => {},
    isAgentSessionBusy: (sessionId: string) => agentServiceMockState.isAgentSessionBusy(sessionId),
    setVisibleAgentSession: () => {},
    runAgent: async () => notImplemented('runAgent'),

    // 统一包成 async：调用方（Bridge / 命令处理器）会直接 `.catch()` 返回值，
    // 同步 handler 也必须拿到 Promise，否则报「undefined is not an object」。
    runAgentHeadless: async (
      input: AgentSendInput,
      callbacks: AgentServiceHeadlessCallbacks,
      extensions?: unknown,
    ) => {
      await agentServiceMockState.runAgentHeadless(input, callbacks, extensions)
    },

    stopAgent: (sessionId: string) => {
      agentServiceMockState.stoppedSessionIds.push(sessionId)
    },
    stopAgentAndDrain: async (sessionId: string) => {
      agentServiceMockState.stoppedSessionIds.push(sessionId)
    },
    rewindAgentSession: async () => notImplemented('rewindAgentSession'),

    isAgentSessionActive: (sessionId: string) => agentServiceMockState.isAgentSessionActive(sessionId),
    hasActiveAgentSessions: () => false,
    listActiveAgentSessionSnapshots: () => [],
    listQueuedAgentMessages: () => [],
    stopAllAgents: () => {},

    setAgentSessionLiveCompactEnabled: async () => {},
    resyncLiveCompactForActiveSessions: async () => {},

    submitOrEnqueueAgentMessage: async () => notImplemented('submitOrEnqueueAgentMessage'),
    cancelAgentQueuedMessage: () => false,
    moveAgentQueuedMessage: () => false,
    clearAgentQueuedMessages: () => {},

    saveFilesToAgentSession: () => notImplemented('saveFilesToAgentSession'),
    saveFilesToWorkspaceFiles: async () => notImplemented('saveFilesToWorkspaceFiles'),
  }
}

const agentServiceModuleMock = buildAgentServiceModuleMock()

// ===== 注册与复位 =====

let installed = false

function registerAgentServiceMock(): void {
  mock.module('../agent-service', () => agentServiceModuleMock)
}

/** 幂等注册：模块首次 import 时调用一次即可，重复调用不重复注册。 */
export function installAgentServiceMocks(): void {
  if (installed) return
  installed = true
  registerAgentServiceMock()
}

/**
 * 无条件重新注册，抢回注册槽。
 *
 * 用途：更早的测试文件注册过自己的 agent-service mock（4 键旧形状，或回滚进来的旧文件）时，
 * 注册表里是那份形状；已迁移文件在文件起始处调用本函数，让接下来动态加载的业务模块拿到
 * 完整形状。必须写在动态 import 业务模块之前——静态 import 会被提升到文件顶部。
 */
export function reclaimAgentServiceMocks(): void {
  installed = true
  registerAgentServiceMock()
}

/** 恢复默认行为，并重新注册（防止同进程更早的 `mock.restore()` 在注册表留下空槽）。 */
export function resetAgentServiceMocks(): void {
  Object.assign(agentServiceMockState, createDefaultState())
  reclaimAgentServiceMocks()
}

// 模块被 import 时立即注册：单文件直跑（不继承 preload）也能拿到完整形状。
installAgentServiceMocks()
