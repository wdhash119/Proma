/**
 * 阶段三 #9 Layer 1 运行时探针：真实 Pi `AgentSession` 下的 MCP 按需声明。
 *
 * 静态断言（`pi-mcp-tools-tool-search.test.ts`）只能证明字段形状；这里用真实 SDK 证明行为：
 * 1. `exposure: 'deferred'` 的 MCP 工具注册后**不在**声明列表里（`agent.state.tools`），
 *    但仍存在于 `getAllTools()`，因此可被检索；
 * 2. `tool_search` 命中后经 `setActiveTools()` 进入 active 集合，**下一次**请求就被声明；
 * 3. 未命中检索的 deferred 工具不会被顺手激活；
 * 4. 非 toolSearch 路径（不注册 `tool_search`、不 defer）行为与现状一致；
 * 5. 只激活不注册的扩展在没有 `tool_search` 时是空操作，不会凭空造出工具；
 * 6. 误配保护：deferred 但**没注册** tool_search 时，工具既不声明也无法检索——
 *    这就是 adapter 必须把 defer 与 tool_search 注册绑定在一起的原因（与模型 compat 无关）。
 *    探针模型本就是非 toolSearch 的 anthropic-messages，故 tool_search 路径已证明任意模型可用。
 *
 * 加载方式沿用 `pi-live-compact-output-recovery-probe.test.ts` 的约定：用绝对 file URL 直接
 * import `dist`，绕开其它测试文件对 `@earendil-works/pi-coding-agent` 的跨文件 `mock.module` 泄漏。
 */

import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type * as PiSdk from '@earendil-works/pi-coding-agent'
import type { ExtensionFactory, ToolDefinition } from '@earendil-works/pi-coding-agent'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai'
import type { AssistantMessage, AssistantMessageEventStream } from '@earendil-works/pi-ai'
import { Type } from 'typebox'
import { buildPiMcpToolSearchFields, describePiMcpNamespace } from './pi-mcp-tools'
import { createPiToolSearchActivationExtension } from './pi-tool-search-extension'

interface RealPiSdk {
  createAgentSession: typeof PiSdk.createAgentSession
  DefaultResourceLoader: typeof PiSdk.DefaultResourceLoader
  SessionManager: typeof PiSdk.SessionManager
  SettingsManager: typeof PiSdk.SettingsManager
  createToolSearchExtension: () => ExtensionFactory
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
    const [sdkModule, settingsModule, sessionModule, resourceModule, toolSearchModule] = await Promise.all([
      load<{ createAgentSession: typeof PiSdk.createAgentSession }>('core/sdk.js'),
      load<{ SettingsManager: typeof PiSdk.SettingsManager }>('core/settings-manager.js'),
      load<{ SessionManager: typeof PiSdk.SessionManager }>('core/session-manager.js'),
      load<{ DefaultResourceLoader: typeof PiSdk.DefaultResourceLoader }>('core/resource-loader.js'),
      load<{ createToolSearchExtension: () => ExtensionFactory }>('extensions/tool-search/index.js'),
    ])
    return {
      createAgentSession: sdkModule.createAgentSession,
      DefaultResourceLoader: resourceModule.DefaultResourceLoader,
      SessionManager: sessionModule.SessionManager,
      SettingsManager: settingsModule.SettingsManager,
      createToolSearchExtension: toolSearchModule.createToolSearchExtension,
    }
  })()
  return realSdkPromise
}

/** 探针只需要 Pi 用来解析请求的那几个字段；具体模型类型不对外导出，构造后按需断言。 */
interface ProbeModel {
  id: string
  name: string
  provider: string
  api: string
  baseUrl: string
  reasoning: boolean
  input: string[]
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number }
  contextWindow: number
  maxTokens: number
}

function probeModel(): ProbeModel {
  return {
    id: 'probe-model',
    name: 'Probe Model',
    provider: 'probe',
    api: 'anthropic-messages',
    baseUrl: 'http://127.0.0.1:1',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100_000,
    maxTokens: 8_000,
  }
}

function assistantOf(params: {
  content: AssistantMessage['content']
  stopReason: AssistantMessage['stopReason']
}): AssistantMessage {
  return {
    role: 'assistant',
    content: params.content,
    api: 'anthropic-messages',
    provider: 'probe',
    model: 'probe-model',
    usage: {
      input: 1000,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 1010,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: params.stopReason,
    timestamp: Date.now(),
  }
}

/** 真实 `AgentSession` 中本探针用到的公开成员。 */
interface ProbeSession {
  prompt: (text: string) => Promise<void>
  getActiveToolNames: () => string[]
  getAllTools: () => Array<{ name: string; exposure: string; namespace?: { name: string; description?: string } }>
  getToolDefinition: (name: string) => ToolDefinition | undefined
  agent: { streamFunction: unknown; state: { tools: Array<{ name: string }> } }
}

type ProbeMode =
  /** 生产接线：注册 tool_search + 激活扩展，MCP 工具 defer。 */
  | 'tool-search'
  /** 现状：不注册 tool_search，MCP 工具不 defer。 */
  | 'no-tool-search'
  /** 只有激活扩展、没有 tool_search 注册：必须是空操作。 */
  | 'activation-only'
  /** 误配：defer 了但没有 tool_search。 */
  | 'deferred-without-tool-search'

interface ProbeResult {
  activeOnCreate: string[]
  registeredNames: string[]
  /** 每次 provider 请求时 Pi 实际准备声明的工具名（`agent.state.tools`）。 */
  declaredByTurn: string[][]
  toolSearchResultText: string
  toolSearchResultLoaded: string[]
  activeAfterPrompt: string[]
  githubExposure: string | undefined
  githubNamespaceName: string | undefined
  directExposure: string | undefined
  toolSearchDefinitionExposure: string | undefined
  close: () => void
}

const DIRECT_TOOL = 'probe_direct'
const GITHUB_TOOL = 'mcp__github__list_issues'
const SLACK_TOOL = 'mcp__slack__post_message'
const SEARCH_TOOL = 'tool_search'
const SEARCH_CALL_ID = 'search-call-1'
/**
 * `noTools: 'builtin'` 只让内置工具**不激活**，它们的定义仍然注册在 registry 里，
 * 因此 `getAllTools()` 会带上这些名字。断言注册集合时需要先剔除它们。
 */
const BUILTIN_TOOL_NAMES = ['read', 'bash', 'powershell', 'edit', 'write', 'grep', 'find', 'ls']

function nonBuiltinRegistered(registeredNames: readonly string[]): string[] {
  return registeredNames.filter((name) => !BUILTIN_TOOL_NAMES.includes(name))
}

/** 用生产导出构造 MCP 工具定义，保证探针验证的就是 adapter 将要用的字段。 */
function mcpToolDefinitions(): { direct: ToolDefinition; github: ToolDefinition; slack: ToolDefinition } {
  const githubNamespace = describePiMcpNamespace('github', [
    { name: 'list_issues', description: 'List issues in a GitHub repository.' },
    { name: 'create_issue', description: 'Create a GitHub issue.' },
  ])
  const slackNamespace = describePiMcpNamespace('slack', [
    { name: 'post_message', description: 'Post a message to a Slack channel.' },
  ])

  const direct = {
    name: DIRECT_TOOL,
    label: '探针直连工具',
    description: 'Echo a value. Always declared.',
    parameters: Type.Object({ value: Type.String() }),
    ...buildPiMcpToolSearchFields('local', undefined, false),
    async execute() {
      return { content: [{ type: 'text' as const, text: 'echo' }], details: {} }
    },
  } as ToolDefinition

  const github = {
    name: GITHUB_TOOL,
    label: '探针 GitHub 工具',
    description: 'List issues in a GitHub repository.',
    parameters: Type.Object({ state: Type.Optional(Type.String()) }),
    ...buildPiMcpToolSearchFields('github', githubNamespace, true),
    async execute() {
      return { content: [{ type: 'text' as const, text: 'listed' }], details: {} }
    },
  } as ToolDefinition

  const slack = {
    name: SLACK_TOOL,
    label: '探针 Slack 工具',
    description: 'Post a message to a Slack channel.',
    parameters: Type.Object({ text: Type.String() }),
    ...buildPiMcpToolSearchFields('slack', slackNamespace, true),
    async execute() {
      return { content: [{ type: 'text' as const, text: 'posted' }], details: {} }
    },
  } as ToolDefinition

  return { direct, github, slack }
}

async function runProbe(mode: ProbeMode): Promise<ProbeResult> {
  const cwd = mkdtempSync(join(tmpdir(), 'proma-tool-search-probe-cwd-'))
  const agentDir = mkdtempSync(join(tmpdir(), 'proma-tool-search-probe-agent-'))
  const realSdk = await loadRealPiSdk()
  const model = probeModel()
  const definitions = mcpToolDefinitions()

  const extensionFactories: ExtensionFactory[] = []
  if (mode === 'tool-search') {
    // 顺序即生产建议：先注册 tool_search，再激活。
    extensionFactories.push(realSdk.createToolSearchExtension(), createPiToolSearchActivationExtension())
  } else if (mode === 'activation-only') {
    extensionFactories.push(createPiToolSearchActivationExtension())
  }

  const customTools: ToolDefinition[] = mode === 'tool-search'
    ? [definitions.direct, definitions.github, definitions.slack]
    : mode === 'no-tool-search' || mode === 'activation-only'
      ? [definitions.direct]
      : [definitions.github]

  const settingsManager = realSdk.SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: false },
    cacheWarming: 'off',
  })
  const sessionManager = realSdk.SessionManager.inMemory(cwd)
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
    dispose: () => undefined,
  }

  const created = await realSdk.createAgentSession({
    cwd,
    agentDir,
    model: model as never,
    modelRuntime: modelRuntime as never,
    settingsManager,
    sessionManager,
    resourceLoader,
    // 只关内置工具，扩展/自定义工具仍按注册默认激活 —— 与 adapter 现状一致。
    noTools: 'builtin',
    customTools: customTools as never,
  })
  const session = created.session as unknown as ProbeSession

  const activeOnCreate = session.getActiveToolNames()
  const registeredNames = session.getAllTools().map((tool) => tool.name)

  const declaredByTurn: string[][] = []
  let calls = 0
  session.agent.streamFunction = (async () => {
    declaredByTurn.push(session.agent.state.tools.map((tool) => tool.name))
    calls += 1
    const message = calls === 1 && mode === 'tool-search'
      ? assistantOf({
        content: [{
          type: 'toolCall',
          id: SEARCH_CALL_ID,
          name: SEARCH_TOOL,
          arguments: { query: 'github issues' },
        }],
        stopReason: 'toolUse',
      })
      : assistantOf({ content: [{ type: 'text', text: 'done' }], stopReason: 'stop' })
    const stream: AssistantMessageEventStream = createAssistantMessageEventStream()
    stream.push({ type: 'start', partial: message })
    stream.push({ type: 'done', reason: 'stop', message })
    stream.end(message)
    return stream
  }) as never

  await session.prompt('跑一次 tool_search 探针')

  const entries = (sessionManager as unknown as {
    getEntries: () => Array<{ type: string; message?: unknown }>
  }).getEntries()
  const searchResult = entries
    .map((entry) => (entry.type === 'message' ? entry.message : undefined))
    .find((message): message is { role: 'toolResult'; toolCallId: string; content: Array<{ type: string; text?: string }>; details?: { loaded?: string[] } } => (
      typeof message === 'object'
      && message !== null
      && (message as { role?: string }).role === 'toolResult'
      && (message as { toolCallId?: string }).toolCallId === SEARCH_CALL_ID
    ))

  return {
    activeOnCreate,
    registeredNames,
    declaredByTurn,
    toolSearchResultText: searchResult?.content?.[0]?.text ?? '',
    toolSearchResultLoaded: searchResult?.details?.loaded ?? [],
    activeAfterPrompt: session.getActiveToolNames(),
    githubExposure: session.getToolDefinition(GITHUB_TOOL)?.exposure,
    githubNamespaceName: session.getToolDefinition(GITHUB_TOOL)?.namespace?.name,
    directExposure: session.getToolDefinition(DIRECT_TOOL)?.exposure,
    toolSearchDefinitionExposure: session.getToolDefinition(SEARCH_TOOL)?.exposure,
    close: () => {
      rmSync(cwd, { recursive: true, force: true })
      rmSync(agentDir, { recursive: true, force: true })
    },
  }
}

afterAll(() => {
  realSdkPromise = undefined
})

describe('MCP 按需声明 × 真实 Pi：tool_search 路径（任意模型，探针用 anthropic-messages 非 toolSearch 模型）', () => {
  test('Given 非 toolSearch 模型 + deferred MCP 工具 When 首轮请求 Then 不在声明列表但仍可被检索', async () => {
    const probe = await runProbe('tool-search')
    try {
      // 注册与声明分离：三个 MCP 工具都注册了，deferred 的两个不进 active。
      // 注册顺序由 Pi 决定（扩展注册的工具排在 SDK customTools 之前），这里只断言集合。
      expect(nonBuiltinRegistered(probe.registeredNames).sort()).toEqual(
        [DIRECT_TOOL, GITHUB_TOOL, SLACK_TOOL, SEARCH_TOOL].sort(),
      )
      expect(probe.activeOnCreate).toContain(DIRECT_TOOL)
      expect(probe.activeOnCreate).not.toContain(GITHUB_TOOL)
      expect(probe.activeOnCreate).not.toContain(SLACK_TOOL)

      // 首轮 provider 请求实际声明的就是 active 集合减去 tool_search 之外的全部可声明工具。
      expect(probe.declaredByTurn[0]).toContain(DIRECT_TOOL)
      expect(probe.declaredByTurn[0]).toContain(SEARCH_TOOL)
      expect(probe.declaredByTurn[0]).not.toContain(GITHUB_TOOL)
      expect(probe.declaredByTurn[0]).not.toContain(SLACK_TOOL)

      // 定义层的两态：defer 的两个带 exposure/namespace，未 defer 的连 exposure 键都没有。
      expect(probe.githubExposure).toBe('deferred')
      expect(probe.githubNamespaceName).toBe('mcp__github')
      expect(probe.directExposure).toBeUndefined()
      expect(probe.toolSearchDefinitionExposure).toBe('model-only')
    } finally {
      probe.close()
    }
  })

  test('Given tool_search 命中 GitHub 工具 When 检索返回 Then 下一轮请求就声明它', async () => {
    const probe = await runProbe('tool-search')
    try {
      expect(probe.toolSearchResultLoaded).toEqual([GITHUB_TOOL])
      expect(probe.toolSearchResultText).toContain(GITHUB_TOOL)

      expect(probe.declaredByTurn).toHaveLength(2)
      expect(probe.declaredByTurn[1]).toContain(GITHUB_TOOL)
      expect(probe.activeAfterPrompt).toContain(GITHUB_TOOL)
    } finally {
      probe.close()
    }
  })

  test('Given 检索词是 github issues When 激活 Then 只加载命中的工具而不顺带激活 slack', async () => {
    const probe = await runProbe('tool-search')
    try {
      expect(probe.declaredByTurn[1]).not.toContain(SLACK_TOOL)
      expect(probe.toolSearchResultLoaded).not.toContain(SLACK_TOOL)
      expect(probe.activeAfterPrompt).not.toContain(SLACK_TOOL)
      // 已声明的直连工具不会因为检索而改变曝光。
      expect(probe.declaredByTurn[1]).toContain(DIRECT_TOOL)
    } finally {
      probe.close()
    }
  })
})

describe('MCP 按需声明 × 真实 Pi：非 toolSearch 路径零变化', () => {
  test('Given 不注册 tool_search 且不 defer When 请求 Then 直连工具照旧声明且没有 tool_search', async () => {
    const probe = await runProbe('no-tool-search')
    try {
      expect(nonBuiltinRegistered(probe.registeredNames)).toEqual([DIRECT_TOOL])
      expect(probe.activeOnCreate).toEqual([DIRECT_TOOL])
      expect(probe.declaredByTurn).toHaveLength(1)
      expect(probe.declaredByTurn[0]).toEqual([DIRECT_TOOL])
      expect(probe.toolSearchDefinitionExposure).toBeUndefined()
    } finally {
      probe.close()
    }
  })

  test('Given 只装激活扩展但没有 tool_search When 请求 Then 空操作且不凭空造工具', async () => {
    const probe = await runProbe('activation-only')
    try {
      expect(nonBuiltinRegistered(probe.registeredNames)).toEqual([DIRECT_TOOL])
      expect(probe.activeOnCreate).toEqual([DIRECT_TOOL])
      expect(probe.activeAfterPrompt).toEqual([DIRECT_TOOL])
      expect(probe.declaredByTurn[0]).toEqual([DIRECT_TOOL])
    } finally {
      probe.close()
    }
  })

  test('Given 误配 defer 却没有 tool_search When 请求 Then 工具既不声明也无法被检索', async () => {
    const probe = await runProbe('deferred-without-tool-search')
    try {
      // 注册了，但永久不可达：defer 必须与 tool_search 注册绑定，否则工具丢失（与模型 compat 无关）。
      expect(nonBuiltinRegistered(probe.registeredNames)).toEqual([GITHUB_TOOL])
      expect(probe.activeOnCreate).toEqual([])
      expect(probe.declaredByTurn[0]).toEqual([])
      expect(probe.activeAfterPrompt).toEqual([])
      expect(probe.githubExposure).toBe('deferred')
    } finally {
      probe.close()
    }
  })
})
