/**
 * Live Compact × Pi 原生自动压缩的分界探针（阶段二 #8）。
 *
 * 单测只能证明 `calculatePiAutoCompactionReserveTokensWithLiveCompact` 的算术；这里用真实
 * `AgentSession` 证明“这条算术真的改变了 Pi 的原生压缩决策”，与
 * `pi-live-compact-output-recovery-probe.test.ts` 同一套规避 `mock.module` 的加载方式：
 * 按绝对文件 URL 加载真实 dist，绕开被其他测试文件 mock 的包桶。
 *
 * 覆盖五条契约：
 * 1. 关闭 Live Compact：沿用 `calculatePiAutoCompactionReserveTokens`（0.8W），80000 不压、
 *    80001 压；
 * 2. 开启：`calculatePiAutoCompactionReserveTokensWithLiveCompact` 直取本会话停手线
 *    `bigGateTokens = 90000`，85000 不压；
 * 3. 负对照：Live Compact 照样开启，但把 reserveTokens 强制回旧 80% 线，同一个 85000
 *    fixture 就应该触发 threshold——证明 85K 不压来自“抬线”，不是“扩展在场”；
 * 4. 开启：95000 越过 90000，原生 threshold 压缩仍会接手（不是被永久禁用）；
 * 5. 开启：overflow（真实错误文本 + 超窗用量）仍走 overflow 压缩恢复，不受接管线影响。
 *
 * 另有一条第 6 条：同窗口下 spine 对真实 read 结果做了一次真实切割（只声明切割事实，
 * 不靠它反推“是 spine 让官方压缩没触发”）。
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type * as PiSdk from '@earendil-works/pi-coding-agent'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai'
import type { AssistantMessage, AssistantMessageEventStream, Message, Model, Usage } from '@earendil-works/pi-ai'
import {
  calculatePiAutoCompactionReserveTokens,
  calculatePiAutoCompactionReserveTokensWithLiveCompact,
} from '@proma/shared'
import { computeLiveCompactThresholds } from './live-compact-thresholds'
import { createLiveCompactExtension, type LiveCompactCutRecord } from './pi-live-compact-extension'

interface RealPiSdk {
  createAgentSession: typeof PiSdk.createAgentSession
  DefaultResourceLoader: typeof PiSdk.DefaultResourceLoader
  SessionManager: typeof PiSdk.SessionManager
  SettingsManager: typeof PiSdk.SettingsManager
}

let realSdkPromise: Promise<RealPiSdk> | undefined

function findRealDistDir(): string {
  let dir = import.meta.dir
  for (let depth = 0; depth < 16; depth += 1) {
    const candidate = join(dir, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist')
    if (existsSync(candidate)) return candidate
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new Error('找不到 @earendil-works/pi-coding-agent/dist：探针需要真实 Pi SDK')
}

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

const roots: string[] = []
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function createRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'proma-live-compact-native-probe-'))
  roots.push(root)
  return root
}

/** 探针用的窗口与输出上限：固定值让 0.8W=80000 / 0.9W=90000 可直接断言。 */
const WINDOW = 100_000
const MAX_OUTPUT = 16_384

function probeModel(baseUrl: string, maxTokens = MAX_OUTPUT): Model<'anthropic-messages'> {
  return {
    id: 'probe-model',
    name: 'Probe Model',
    provider: 'probe',
    api: 'anthropic-messages',
    baseUrl,
    maxTokens,
    contextWindow: WINDOW,
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  } as unknown as Model<'anthropic-messages'>
}

function usageOf(contextTokens: number, output = 5): Usage {
  return {
    input: Math.max(0, contextTokens - output),
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: contextTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

function assistantOf(params: {
  content: AssistantMessage['content']
  usage: Usage
  stopReason: AssistantMessage['stopReason']
  errorMessage?: string
}): AssistantMessage {
  return {
    role: 'assistant',
    content: params.content,
    api: 'anthropic-messages',
    provider: 'probe',
    model: 'probe-model',
    usage: params.usage,
    stopReason: params.stopReason,
    ...(params.errorMessage ? { errorMessage: params.errorMessage } : {}),
    timestamp: Date.now(),
  }
}

const LONG_READ_TEXT = 'x'.repeat(120_000)

/**
 * 种子会话：三轮真实 read 结果（各约 30K token），给 Pi 的 `prepareCompaction` 留下可压的旧段。
 *
 * 不带种子时 `prepareCompaction` 会因“会话太小”返回 null，`_runAutoCompaction` 直接 false，
 * 探针就分不清“阈值没到”和“阈值到了但没什么可压”。
 */
function seedReadRounds(sessionManager: PiSdk.SessionManager): void {
  for (let round = 0; round < 3; round += 1) {
    const callId = `call-${round}`
    sessionManager.appendMessage({
      role: 'user',
      content: [{ type: 'text', text: `round ${round} request` }],
      timestamp: Date.now(),
    } as Message)
    sessionManager.appendMessage(assistantOf({
      content: [{ type: 'toolCall', id: callId, name: 'read', arguments: { path: `src/round-${round}.ts` } }],
      usage: usageOf(1000),
      stopReason: 'toolUse',
    }))
    sessionManager.appendMessage({
      role: 'toolResult',
      toolCallId: callId,
      toolName: 'read',
      content: [{ type: 'text', text: LONG_READ_TEXT }],
      isError: false,
      timestamp: Date.now(),
    } as Message)
  }
}

interface ProbeScript {
  /** 主回合 assistant；`overflow` 时走 error + 超窗用法。 */
  kind: 'context' | 'overflow'
  contextTokens: number
}

interface ProbeOptions {
  script: ProbeScript
  liveCompact: boolean
  baseUrl: string
  /**
   * 只给负对照用：强制 settingsManager 使用指定的 reserveTokens（单位 token），
   * 不再走 `calculatePiAutoCompactionReserveTokensWithLiveCompact`。
   */
  forcedReserveTokens?: number
}

interface ProbeResult {
  compactionReasons: string[]
  compactionEntries: number
  cuts: LiveCompactCutRecord[]
  calls: number
  /** 本次实际交给 Pi 的 reserveTokens，用来钉住“接管线换成停手线”这件事。 */
  reserveTokens: number
  close: () => void
}

async function runProbe(options: ProbeOptions): Promise<ProbeResult> {
  const cwd = createRoot()
  const agentDir = createRoot()
  const realSdk = await loadRealPiSdk()
  const model = probeModel(options.baseUrl)
  const liveCompactThresholds = computeLiveCompactThresholds(WINDOW)
  const reserveTokens = options.forcedReserveTokens
    ?? (options.liveCompact
      ? calculatePiAutoCompactionReserveTokensWithLiveCompact(WINDOW, liveCompactThresholds.bigGateTokens)
      : calculatePiAutoCompactionReserveTokens(WINDOW))
  const settingsManager = realSdk.SettingsManager.inMemory({
    compaction: { enabled: true, reserveTokens },
    retry: { enabled: false },
    cacheWarming: 'off',
  })
  const sessionManager = realSdk.SessionManager.inMemory(cwd)
  seedReadRounds(sessionManager)

  const cuts: LiveCompactCutRecord[] = []
  const extensionFactories = options.liveCompact
    ? [
      createLiveCompactExtension({
        isEnabled: () => true,
        sessionId: 'native-probe',
        algorithm: await import('@proma/live-compact'),
        thresholds: liveCompactThresholds,
        onCut: (record) => cuts.push(record),
      }),
    ]
    : []

  const resourceLoader = new realSdk.DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    disabledBuiltinExtensions: ['mcp'],
    extensionFactories,
  })
  await resourceLoader.reload()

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
    resolveModel: async () => ({ model, thinkingLevel: 'off' }),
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

  const compactionReasons: string[] = []
  session.subscribe((event) => {
    if (event.type === 'compaction_start') {
      compactionReasons.push((event as { reason: string }).reason)
    }
  })

  let calls = 0
  session.agent.streamFunction = (async () => {
    calls += 1
    const message = calls === 1
      ? options.script.kind === 'overflow'
        ? assistantOf({
          content: [{ type: 'text', text: 'failed' }],
          usage: usageOf(options.script.contextTokens),
          stopReason: 'error',
          errorMessage: `prompt is too long: ${options.script.contextTokens} tokens > ${WINDOW} maximum`,
        })
        : assistantOf({
          content: [{ type: 'text', text: 'done' }],
          usage: usageOf(options.script.contextTokens),
          stopReason: 'stop',
        })
      : assistantOf({
        // 压缩摘要请求的响应：真实 Pi 会把这段文本写进 compaction summary。
        content: [{ type: 'text', text: 'summary of earlier rounds' }],
        usage: usageOf(1000),
        stopReason: 'stop',
      })
    const stream: AssistantMessageEventStream = createAssistantMessageEventStream()
    stream.push({ type: 'start', partial: message })
    // done 事件的 reason 联合里没有 'error'：错误语义由 message.stopReason 承载，
    // `_checkCompaction` 读的也是 message 本身。
    stream.push({ type: 'done', reason: 'stop', message })
    stream.end(message)
    return stream
  }) as never

  await session.prompt('continue the task')

  return {
    compactionReasons,
    compactionEntries: session.sessionManager.getEntries().filter((entry) => entry.type === 'compaction').length,
    cuts,
    calls,
    reserveTokens,
    close: () => undefined,
  }
}

describe('Live Compact × Pi 原生自动压缩：阈值分界（真实 AgentSession）', () => {
  test('Given Live Compact 关闭 When 80000 占用（恰在 0.8W）Then 不触发原生压缩', async () => {
    const probe = await runProbe({ script: { kind: 'context', contextTokens: 80_000 }, liveCompact: false, baseUrl: 'http://127.0.0.1:1' })
    // shouldCompact 是严格大于：80000 正好等于 100000 - 20000。
    expect(probe.reserveTokens).toBe(20_000)
    expect(probe.compactionReasons).toEqual([])
    expect(probe.compactionEntries).toBe(0)
    probe.close()
  })

  test('Given Live Compact 关闭 When 80001 占用 Then 越过 0.8W 触发 threshold 压缩', async () => {
    const probe = await runProbe({ script: { kind: 'context', contextTokens: 80_001 }, liveCompact: false, baseUrl: 'http://127.0.0.1:1' })
    expect(probe.compactionReasons).toEqual(['threshold'])
    expect(probe.compactionEntries).toBe(1)
    probe.close()
  })

  test('Given Live Compact 开启 When 85000 占用 Then 原生 threshold 压缩不动手', async () => {
    const probe = await runProbe({ script: { kind: 'context', contextTokens: 85_000 }, liveCompact: true, baseUrl: 'http://127.0.0.1:1' })
    // 停手线 90000 直接成为接管线：reserve 从 20000 变成 10000，85000 不再越线。
    expect(probe.reserveTokens).toBe(10_000)
    expect(probe.compactionReasons).toEqual([])
    expect(probe.compactionEntries).toBe(0)
    probe.close()
  })

  test('Given Live Compact 照样开启但强制旧 80% reserve When 85000 占用 Then 仍会触发 threshold（负对照）', async () => {
    // 唯一的差别是 reserveTokens：20000 → 阈值 80000。同一个 fixture、同一个 85000、
    // 同样开启的扩展和阈值，却会压——所以上一条“85000 不压”决定自抬线，而不是扩展在场。
    const probe = await runProbe({
      script: { kind: 'context', contextTokens: 85_000 },
      liveCompact: true,
      baseUrl: 'http://127.0.0.1:1',
      forcedReserveTokens: calculatePiAutoCompactionReserveTokens(WINDOW),
    })
    expect(probe.reserveTokens).toBe(20_000)
    expect(probe.compactionReasons).toEqual(['threshold'])
    expect(probe.compactionEntries).toBe(1)
    // 本地引擎在本 fixture 上没有候选（spine 零切段），所以“压”不是 spine 的 context_edit 导致的。
    expect(probe.cuts).toEqual([])
    probe.close()
  })

  test('Given Live Compact 开启 When 95000 占用 Then 原生 threshold 压缩仍然接手', async () => {
    const probe = await runProbe({ script: { kind: 'context', contextTokens: 95_000 }, liveCompact: true, baseUrl: 'http://127.0.0.1:1' })
    expect(probe.reserveTokens).toBe(10_000)
    expect(probe.compactionReasons).toEqual(['threshold'])
    expect(probe.compactionEntries).toBe(1)
    probe.close()
  })

  test('Given Live Compact 开启 When 真实 overflow 错误 Then 仍走 overflow 压缩恢复', async () => {
    const probe = await runProbe({ script: { kind: 'overflow', contextTokens: 120_000 }, liveCompact: true, baseUrl: 'http://127.0.0.1:1' })
    expect(probe.compactionReasons).toEqual(['overflow'])
    expect(probe.compactionEntries).toBe(1)
    // overflow 会压缩后重试：主回合 + 摘要 + 重试回合。
    expect(probe.calls).toBeGreaterThanOrEqual(3)
    probe.close()
  })
})

describe('Live Compact × Pi 原生自动压缩：真实 read 结果上的一次切割', () => {
  test('Given 云端窗口 85000 占用与真实 read 结果 When turn_end Then 记录到一次真实切割且该轮无 compaction 条目', async () => {
    const probe = await runProbe({ script: { kind: 'context', contextTokens: 85_000 }, liveCompact: true, baseUrl: 'https://api.probe.invalid' })
    // 只钉“真实 read 结果真的被切了一次”：云端 drain 把 30K token 的长读轮换成指针卡。
    expect(probe.cuts.length).toBeGreaterThan(0)
    const saved = probe.cuts.reduce((total, record) => total + record.savedTokens, 0)
    expect(saved).toBeGreaterThan(0)
    // 事实层面补一句：这轮没有 compaction 条目。不把它归因为“抬线”：此处 Pi 因为存在
    // context_edit 会改用估算口径，真正证明抬线的，是上面本地引擎的 85000 不压 / 负对照 /
    // 95000 压三条用例。
    expect(probe.compactionEntries).toBe(0)
    probe.close()
  })
})

describe('Pi SDK 1.10 会话目录契约（适配器的 piSessionDir 路径）', () => {
  test('Given 显式自定义会话目录 When create 并落一条消息 Then 目录与文件都落在这个目录里', async () => {
    // 适配器用 `SessionManager.create(cwd, input.piSessionDir)` 建会话，并把 sidecar
    // （`<会话文件>.spine.jsonl`）绑在同一目录：目录必须真的是自定义的那个，不能被默认
    // `~/.pi/agent/sessions/<encoded-cwd>/` 顶掉。
    const realSdk = await loadRealPiSdk()
    const root = mkdtempSync(join(tmpdir(), 'proma-session-dir-'))
    roots.push(root)
    const customDir = join(root, 'custom-sessions')
    const cwd = join(root, 'project')
    const manager = realSdk.SessionManager.create(cwd, customDir)
    expect(manager.getSessionDir()).toBe(customDir)
    expect(manager.getCustomSessionDir()).toBe(customDir)
    expect(manager.usesDefaultSessionDir()).toBe(false)
    manager.appendMessage({
      role: 'user',
      content: [{ type: 'text', text: 'hello' }],
      timestamp: 0,
    } as Message)
    const sessionFile = manager.getSessionFile()
    expect(sessionFile?.startsWith(customDir)).toBe(true)
    expect(existsSync(sessionFile ?? '')).toBe(true)
  })

  test('Given 内存态会话 When 取会话文件 Then 没有落盘文件（存档退化为内存态）', async () => {
    const realSdk = await loadRealPiSdk()
    const root = mkdtempSync(join(tmpdir(), 'proma-session-mem-'))
    roots.push(root)
    const manager = realSdk.SessionManager.inMemory(root)
    expect(manager.getSessionFile()).toBeUndefined()
    expect(manager.usesDefaultSessionDir()).toBe(true)
  })
})
