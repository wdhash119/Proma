/**
 * 真实 Pi SDK 探针的共用加载器（T-2 第3批从 4 个 probe 文件抽取）。
 *
 * 为什么必须动态加载真实 dist：
 * 仓库里 `agent-session-manager.test.ts` 通过 `test-support/pi-coding-agent-mock.ts` 对
 * `@earendil-works/pi-coding-agent` 注册了只含 `SessionManager` 的假实现，而 Bun 的模块
 * mock 是跨文件生效的；全量 `bun test` 时若按包名加载，拿到的可能是 fake（`SettingsManager`
 * 为 undefined），单跑通过、全量失败。所以这里继续按绝对文件 URL 加载 `dist/` 里的实现模块，
 * 且本文件顶层只用 `import type`（编译期擦除），不引入任何运行时的包导入。
 *
 * 注意：不在本文件写具体 `mock.module` 注册调用字面量，`scripts/check-mock-module-conflicts.ts`
 * 只做字面扫描，会把注释里的写法误报成 mock 站点。
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type * as PiSdk from '@earendil-works/pi-coding-agent'
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent'
import type { Model } from '@earendil-works/pi-ai'

/** 真实 Pi SDK 的运行时实体（类型仍取自 type-only 导入，不受运行时 mock 影响）。 */
export interface RealPiSdk {
  createAgentSession: typeof PiSdk.createAgentSession
  DefaultResourceLoader: typeof PiSdk.DefaultResourceLoader
  SessionManager: typeof PiSdk.SessionManager
  SettingsManager: typeof PiSdk.SettingsManager
}

/** tool_search 探针额外需要 dist 里的扩展工厂。 */
export interface RealPiSdkWithToolSearch extends RealPiSdk {
  createToolSearchExtension: () => ExtensionFactory
}

/**
 * 从本 helper 所在位置向上找到 `node_modules/@earendil-works/pi-coding-agent/dist`。
 *
 * 不用 `import.meta.resolve` / `createRequire().resolve` 解析 specifier：那条路径会回到
 * “按包名解析”的世界，而探针要的是“磁盘上的真实实现目录”。向上查找只依赖文件系统，
 * 与模块解析器、mock 注册表都无关，Bun 与 Node 下行为一致。
 */
export function findRealDistDir(): string {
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

/** 按绝对文件 URL 加载 dist 里的单个模块（绕过包 exports 与跨文件 mock）。 */
export async function loadRealDistModule<T>(file: string): Promise<T> {
  const url = pathToFileURL(join(findRealDistDir(), file)).href
  return (await import(url)) as unknown as T
}

let realSdkPromise: Promise<RealPiSdk> | undefined

/** 加载一次并缓存：同一进程内四个 dist 模块只解析一遍。 */
export function loadRealPiSdk(): Promise<RealPiSdk> {
  if (realSdkPromise) return realSdkPromise
  realSdkPromise = (async (): Promise<RealPiSdk> => {
    const [sdkModule, settingsModule, sessionModule, resourceModule] = await Promise.all([
      loadRealDistModule<{ createAgentSession: typeof PiSdk.createAgentSession }>('core/sdk.js'),
      loadRealDistModule<{ SettingsManager: typeof PiSdk.SettingsManager }>('core/settings-manager.js'),
      loadRealDistModule<{ SessionManager: typeof PiSdk.SessionManager }>('core/session-manager.js'),
      loadRealDistModule<{ DefaultResourceLoader: typeof PiSdk.DefaultResourceLoader }>('core/resource-loader.js'),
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

let realSdkWithToolSearchPromise: Promise<RealPiSdkWithToolSearch> | undefined

/** tool_search 探针用：在基础 SDK 上追加 dist 的 `createToolSearchExtension`。 */
export function loadRealPiSdkWithToolSearch(): Promise<RealPiSdkWithToolSearch> {
  if (realSdkWithToolSearchPromise) return realSdkWithToolSearchPromise
  realSdkWithToolSearchPromise = (async (): Promise<RealPiSdkWithToolSearch> => {
    const [sdk, toolSearchModule] = await Promise.all([
      loadRealPiSdk(),
      loadRealDistModule<{ createToolSearchExtension: () => ExtensionFactory }>('extensions/tool-search/index.js'),
    ])
    return { ...sdk, createToolSearchExtension: toolSearchModule.createToolSearchExtension }
  })()
  return realSdkWithToolSearchPromise
}

/** 临时根目录登记器：用例结束由各文件 `afterAll` 调 `cleanup()` 统一删除。 */
export interface ProbeRootTracker {
  createRoot(): string
  /** 登记文件内自行 mkdtemp 的根目录，供 cleanup 一并删除。 */
  adopt(root: string): void
  cleanup(): void
}

export function createProbeRootTracker(prefix: string): ProbeRootTracker {
  const roots: string[] = []
  return {
    createRoot(): string {
      const root = mkdtempSync(join(tmpdir(), prefix))
      roots.push(root)
      return root
    },
    adopt(root: string): void {
      roots.push(root)
    },
    cleanup(): void {
      for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
    },
  }
}

/** 探针用的模型桩：只为让 Pi 解析请求字段，默认值与既有 4 个探针一致。 */
export function probeModel(options: {
  baseUrl?: string
  contextWindow?: number
  maxTokens?: number
} = {}): Model<'anthropic-messages'> {
  return {
    id: 'probe-model',
    name: 'Probe Model',
    provider: 'probe',
    api: 'anthropic-messages',
    baseUrl: options.baseUrl ?? 'http://127.0.0.1:1',
    maxTokens: options.maxTokens ?? 8_000,
    contextWindow: options.contextWindow ?? 100_000,
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  } as unknown as Model<'anthropic-messages'>
}
