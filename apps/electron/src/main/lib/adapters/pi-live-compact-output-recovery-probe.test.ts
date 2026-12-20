/**
 * 输出触顶恢复的集成探针（PORTING #47）。
 *
 * 单测（`pi-live-compact-extension.test.ts`）只证明处理器返回了什么形状；这里用真实
 * `AgentSession` + `SessionManager.inMemory` + 确定性 fake `streamFn` 证明宿主的其余契约：
 *
 * 1. `turn_end` 返回 `{ entries: [custom_message], continue: true }` 真的让 Pi 在**同一个 agent run**
 *    里再发一次 provider 请求（不是靠扩展自己调 sendUserMessage）；
 * 2. 注入的 custom 消息真的进会话条目与下一轮上下文（投影里 role 是 `custom`）；
 * 3. 第二次触顶走收敛注入、第三次到上限后不再 continue（run 正常结束）；
 * 4. 打满输出上限时 Pi 原生 `recoverableLength` 不会同时触发（两者互斥）。
 *
 * 为什么不 mock：mock 掉 `_dispatchTurnEndBoundary` / `_buildBoundaryContext` 会把“能否续轮”
 * 这个真正想验证的判定一起 mock 掉，测试就退化成自证。
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type * as PiSdk from '@earendil-works/pi-coding-agent'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai'
import type { AssistantMessage, AssistantMessageEventStream, Model, Usage } from '@earendil-works/pi-ai'
import { createLiveCompactExtension } from './pi-live-compact-extension'
import { computeLiveCompactThresholds } from './live-compact-thresholds'
import {
  OUTPUT_RECOVERY_CUSTOM_TYPE,
  OUTPUT_RECOVERY_FINAL_CUSTOM_TYPE,
  OUTPUT_RECOVERY_FINAL_INSTRUCTION,
  OUTPUT_RECOVERY_INSTRUCTION,
  SELF_INJECTED_PRODUCER,
} from './live-compact-boundary'

const roots: string[] = []

/**
 * 真实 Pi SDK 的运行时实体。
 *
 * 为什么不用顶层 `import * as sdk from '@earendil-works/pi-coding-agent'`：仓库里
 * `apps/electron/src/main/lib/agent-session-manager.test.ts` 通过
 * `test-support/pi-coding-agent-mock.ts` 对同一个 specifier 注册了只含 `SessionManager` 的
 * 假实现，而 Bun 的模块 mock 是**跨文件**生效的：全量 `bun test` 时先加载那个文件，
 * 本文件拿到的就是 fake（`SettingsManager` 为 `undefined`），单跑通过、全量失败。本文件的意义
 * 正是验证宿主的真实契约，换成 fake 就等于自证，所以必须绕开被 mock 的 specifier，
 * 而不是绕开宿主。（不在本文件写具体注册调用字面量：`scripts/check-mock-module-conflicts.ts`
 * 只做字面扫描，会把注释里的写法当成真的 mock 站点，从而把这俩文件误报成冲突。）
 * 收口到单点 helper 之后，注册处只剩一份，但“先注册者决定后加载者”的跨文件语义不变，
 * 所以这里继续绕开裸 specifier。
 *
 * 做法：按绝对文件 URL 直接加载 `dist/` 里的实现模块。
 * - `exports` 字段只放行 `.` 与 `./rpc-entry`，子路径 specifier 会被拦；绝对路径 import 不走
 *   包的 `exports` 解析，因此不受限制。
 * - 这些 dist 文件之间只互相相对引用（`./agent-session.js` 等），没有任何一个 import 顶层
 *   `dist/index.js` 桶文件，所以整张依赖图都拿不到被 mock 的桶。
 * - Bun 按解析后的绝对路径去重模块实例，因此这里加载到的 `AgentSession` 与
 *   `createAgentSession` 内部使用的是同一份类，没有“两份 host”的问题。
 * - 类型仍然来自顶层 type-only 导入（编译期擦除，不受运行时 mock 影响）。
 */
interface RealPiSdk {
  createAgentSession: typeof PiSdk.createAgentSession
  DefaultResourceLoader: typeof PiSdk.DefaultResourceLoader
  SessionManager: typeof PiSdk.SessionManager
  SettingsManager: typeof PiSdk.SettingsManager
}

let realSdkPromise: Promise<RealPiSdk> | undefined

/**
 * 从当前文件向上找到 `node_modules/@earendil-works/pi-coding-agent/dist`。
 *
 * 不用 `import.meta.resolve` / `createRequire().resolve` 解析 specifier：那条路径会回到
 * “按包名解析”的世界，而本文件要的恰恰是“磁盘上的真实实现目录”。向上查找只依赖文件系统，
 * 与模块解析器、mock 注册表都无关，Bun 与 Node 下行为一致。
 */
function findRealDistDir(): string {
  let dir = import.meta.dir
  for (let depth = 0; depth < 16; depth += 1) {
    const candidate = join(dir, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist')
    if (existsSync(candidate)) return candidate
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new Error('找不到 @earendil-works/pi-coding-agent/dist：探针需要真实 Pi SDK 才能验证宿主契约')
}

/** 加载一次并缓存：同一进程内四个 dist 模块只解析一遍。 */
function loadRealPiSdk(): Promise<RealPiSdk> {
  if (realSdkPromise) return realSdkPromise
  realSdkPromise = (async (): Promise<RealPiSdk> => {
    const distDir = findRealDistDir()
    const load = async <T>(file: string): Promise<T> => {
      const url = pathToFileURL(join(distDir, file)).href
      return (await import(url)) as unknown as T
    }
    const [sdkModule, settingsModule, sessionModule, resourceModule] = await Promise.all([
      load<{ createAgentSession: typeof PiSdk.createAgentSession }>('core/sdk.js'),
      load<{ SettingsManager: typeof PiSdk.SettingsManager }>('core/settings-manager.js'),
      load<{ SessionManager: typeof PiSdk.SessionManager }>('core/session-manager.js'),
      load<{ DefaultResourceLoader: typeof PiSdk.DefaultResourceLoader }>('core/resource-loader.js'),
    ])
    return {
      createAgentSession: sdkModule.createAgentSession,
      DefaultResourceLoader: resourceModule.DefaultResourceLoader,
      SessionManager: sessionModule.SessionManager,
      SettingsManager: settingsModule.SettingsManager,
    }
  })()
  return realSdkPromise
}

afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function createRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'proma-live-compact-probe-'))
  roots.push(root)
  return root
}

const MAX_TOKENS = 100

function probeModel(): Model<'anthropic-messages'> {
  return {
    id: 'probe-model',
    name: 'Probe Model',
    provider: 'probe',
    api: 'anthropic-messages',
    baseUrl: 'http://127.0.0.1:1',
    maxTokens: MAX_TOKENS,
    contextWindow: 200000,
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  } as unknown as Model<'anthropic-messages'>
}

function usageOf(output: number): Usage {
  return {
    input: 10,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 10 + output,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

/**
 * 一次 provider 调用的脚本：
 * - `length-text`：有正文但打满输出上限（`usage.output === maxTokens`）；
 * - `length-below`：`length` 但 `usage.output < maxTokens`，这是 Pi `isRecoverableLength` 的地盘；
 * - `length-thinking`：只输出思考块、打满上限；
 * - `stop`：正常收尾。
 */
type Step = 'length-below' | 'length-text' | 'length-thinking' | 'stop'

function assistantMessage(step: Step, index: number): AssistantMessage {
  const content: AssistantMessage['content'] = step === 'length-thinking'
    ? [{ type: 'thinking', thinking: 'still reasoning ' + index }]
    : step === 'length-below' || step === 'stop'
      ? [{ type: 'text', text: 'short answer ' + index }]
      : [{ type: 'text', text: 'partial answer ' + index }]
  return {
    role: 'assistant',
    content,
    api: 'anthropic-messages',
    provider: 'probe',
    model: 'probe-model',
    usage: usageOf(step === 'length-text' || step === 'length-thinking' ? MAX_TOKENS : 20),
    stopReason: step === 'stop' ? 'stop' : 'length',
    timestamp: Date.now(),
  }
}

interface Probe {
  session: PiSdk.AgentSession
  /** 实际发生的 provider 请求数。 */
  calls: () => number
  /** 每次请求看到的上下文角色序列，用于断言注入消息确实进了请求。 */
  contextRoles: () => string[][]
  close: () => void
}

/**
 * 用真实 AgentSession 跑一次 `prompt()`，streamFn 按脚本逐次返回。
 *
 * 只替换 `agent.streamFunction`：其余（资源加载、扩展运行器、边界提交、LLM 消息转换）全部走
 * Pi 的真实实现，这样测到的就是宿主契约本身。
 */
async function runWithScript(script: Step[]): Promise<Probe> {
  const cwd = createRoot()
  const agentDir = createRoot()
  const realSdk = await loadRealPiSdk()
  const settingsManager = realSdk.SettingsManager.inMemory({})
  const sessionManager = realSdk.SessionManager.inMemory(cwd)
  const model = probeModel()

  const resourceLoader = new realSdk.DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    disabledBuiltinExtensions: ['mcp'],
    extensionFactories: [
      createLiveCompactExtension({
        isEnabled: () => true,
        sessionId: 'probe-session',
        algorithm: await import('@proma/live-compact'),
        thresholds: computeLiveCompactThresholds(200000, {
          minPressureTokens: 1000,
          keepRoundTokens: 500,
          urgentTokens: 2000,
          bigGateTokens: 1000000,
        }),
      }),
    ],
  })
  await resourceLoader.reload()

  // ModelRuntime 只需要满足 AgentSession 的目录/鉴权查询；provider 调用已被 streamFunction 接管。
  const modelRuntime = {
    getAuth: async () => undefined,
    hasAuth: () => true,
    hasConfiguredAuth: () => true,
    getModel: () => model,
    getModels: () => [model],
    getAllModels: () => [model],
    getAvailableModels: () => [model],
    getProviderIds: () => ['probe'],
    refreshAvailability: async () => undefined,
    getProvider: () => undefined,
    dispose: () => undefined,
  }

  const { session } = await realSdk.createAgentSession({
    cwd,
    agentDir,
    model: model as never,
    modelRuntime: modelRuntime as never,
    settingsManager,
    sessionManager,
    resourceLoader,
    noTools: 'all',
  })

  let calls = 0
  const contextRoles: string[][] = []
  session.agent.streamFunction = (async (_model: unknown, context: { messages: Array<{ role: string }> }) => {
    const step = script[calls] ?? 'stop'
    contextRoles.push(context.messages.map((message) => message.role))
    calls += 1
    const message = assistantMessage(step, calls)
    const stream: AssistantMessageEventStream = createAssistantMessageEventStream()
    stream.push({ type: 'start', partial: message })
    stream.push({ type: 'done', reason: step === 'stop' ? 'stop' : 'length', message })
    stream.end(message)
    return stream
  }) as never

  return {
    session,
    calls: () => calls,
    contextRoles: () => contextRoles,
    close: () => undefined,
  }
}

describe('Live Compact × Pi 宿主：输出触顶恢复的续轮契约（PORTING #47）', () => {
  test('Given 首轮打满输出上限 When turn_end 注入并 continue Then Pi 在同一 run 内再发一次请求', async () => {
    const probe = await runWithScript(['length-text', 'stop'])
    await probe.session.prompt('do the task')

    // 关键断言：continue:true 真的换来了第二次 provider 请求（不是扩展自己发的消息）。
    expect(probe.calls()).toBe(2)

    const entries = probe.session.sessionManager.getEntries()
    const custom = entries.find((entry) => entry.type === 'custom_message')
    expect(custom).toBeDefined()
    if (custom?.type !== 'custom_message') throw new Error('缺少 custom_message 条目')
    expect(custom.customType).toBe(OUTPUT_RECOVERY_CUSTOM_TYPE)
    expect(custom.content).toBe(OUTPUT_RECOVERY_INSTRUCTION)
    expect(custom.display).toBe(false)
    expect(custom.details).toEqual({
      producer: SELF_INJECTED_PRODUCER,
      kind: 'output-recovery',
      version: 1,
    })

    // 注入的消息落在两条 assistant 之间，并且真的出现在第二次请求的上下文里（已转成 user）。
    const roles = probe.session.messages.map((message) => message.role)
    expect(roles).toEqual(['system', 'user', 'assistant', 'custom', 'assistant'])
    expect(probe.contextRoles()[1]).toContain('user')
    expect(probe.contextRoles()[1]?.filter((role) => role === 'user').length).toBe(2)

    // 打满输出上限时 Pi 原生 recoverableLength 不成立（output < maxTokens 才成立），
    // 因此没有额外的压缩条目，也就没有双恢复。
    expect(entries.filter((entry) => entry.type === 'compaction')).toHaveLength(0)
    probe.close()
    // 首例首次动态加载真实 Pi SDK 模块 + JIT，并行负载下曾观测到 4.9 s；
    // 显式放宽到 20 s，避免逼近 Bun 默认 5 s 超时。
  }, 20_000)

  test('Given 连续三次打满上限 When turn_end 逐次注入 Then 第二次收敛、第三次到上限后结束 run', async () => {
    const probe = await runWithScript(['length-text', 'length-thinking', 'length-text', 'stop'])
    await probe.session.prompt('do the task')

    // 第三次触顶不再 continue：脚本里的第四个 'stop' 永远用不到。
    expect(probe.calls()).toBe(3)

    const customs = probe.session.sessionManager
      .getEntries()
      .filter((entry) => entry.type === 'custom_message')
    expect(customs).toHaveLength(2)
    if (customs[0]?.type !== 'custom_message' || customs[1]?.type !== 'custom_message') {
      throw new Error('缺少两次恢复注入')
    }
    expect(customs[0].customType).toBe(OUTPUT_RECOVERY_CUSTOM_TYPE)
    expect(customs[1].customType).toBe(OUTPUT_RECOVERY_FINAL_CUSTOM_TYPE)
    expect(customs[1].content).toBe(OUTPUT_RECOVERY_FINAL_INSTRUCTION)
    expect(customs[1].details).toEqual({
      producer: SELF_INJECTED_PRODUCER,
      kind: 'output-recovery-final',
      version: 1,
    })
    probe.close()
  })

  test('Given 输出未打满上限 When turn_end Then 不注入恢复消息（让位 Pi 原生恢复）', async () => {
    const probe = await runWithScript(['stop'])
    await probe.session.prompt('do the task')

    expect(probe.calls()).toBe(1)
    const entries = probe.session.sessionManager.getEntries()
    expect(entries.filter((entry) => entry.type === 'custom_message')).toHaveLength(0)
    probe.close()
  })
})
describe('Live Compact × Pi 宿主：让位原生 recoverable-length（PORTING #47）', () => {
  test('Given length 但 output < maxTokens When turn_end Then 扩展零注入，原生路径接管', async () => {
    // 这条用例钉的是“谁接手”：`isRecoverableLength` 成立时胶层完全不动作，
    // 由 Pi 的 `_omitRecoveryAttempt` + 自动压缩处理。
    // 请求数与条目形态按**实测**写死（不是推测）：当前 Pi 版本在上下文没有可压缩内容时
    // 只丢弃这次触顶尝试，不再发一次 provider 请求；Pi 若改变该行为，这条用例会先报错。
    const probe = await runWithScript(['length-below', 'stop', 'stop'])
    await probe.session.prompt('do the task')

    const entries = probe.session.sessionManager.getEntries()
    // 扩展零注入。
    expect(entries.filter((entry) => entry.type === 'custom_message')).toHaveLength(0)
    // 原生恢复路径留下了“丢弃这次尝试”的 context_edit，指向被截断的 assistant 条目。
    const edits = entries.filter((entry) => entry.type === 'context_edit')
    expect(edits).toHaveLength(1)
    const truncated = entries.filter((entry) => entry.type === 'message' && entry.message.role === 'assistant')
    expect(truncated).toHaveLength(1)
    expect(edits[0]?.targetId).toBe(truncated[0]?.id)
    // 本次上下文规模不足以触发压缩：没有 compaction 条目，也没有追加的 provider 请求。
    expect(entries.filter((entry) => entry.type === 'compaction')).toHaveLength(0)
    expect(probe.calls()).toBe(1)
    // 被丢弃的尝试已不在 LLM 上下文里，只剩 system + user。
    expect(probe.session.messages.map((message) => message.role)).toEqual(['system', 'user'])
    probe.close()
  })
})
