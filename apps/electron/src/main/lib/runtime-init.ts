/**
 * 运行时初始化协调器
 *
 * 负责协调所有运行时初始化逻辑，包括：
 * 1. Shell 环境加载（Windows 注册表 PATH / macOS 登录 Shell）
 * 2. Node.js 运行时检测
 * 3. Bun 运行时检测
 * 4. Git 运行时检测
 * 5. Shell 环境检测（Windows - flash-sh / Git Bash / WSL）
 *
 * 启动顺序（P0-5）：探测包含多次外部命令调用，不再在 createWindow 之前 await。
 * index.ts 通过 startRuntimeInitialization() 在后台启动；需要结果的消费者
 * （首次 Agent 请求、GET_RUNTIME_STATUS）通过 getRuntimeReady() 等待同一个 Promise。
 * - 幂等：多次调用共享同一次探测；
 * - 已就绪：直接返回已完成的 Promise，零开销；
 * - 失败降级：探测抛出异常时 Promise 解析为 null（不向外抛出），由调用方按无结果降级。
 */

import type {
  BunRuntimeStatus,
  FlashShStatus,
  GitBashStatus,
  GitRuntimeStatus,
  NodeRuntimeStatus,
  RuntimeStatus,
  RuntimeInitOptions,
  ShellEnvironmentStatus,
  ShellEnvResult,
  WslStatus,
} from '@proma/shared'
import { loadShellEnv } from './shell-env'
import { detectNodeRuntime } from './node-detector'
import { detectBunRuntime } from './bun-finder'
import { detectGitRuntime } from './git-detector'
import { detectGitBash } from './git-bash-detector'
import { detectWsl } from './wsl-detector'
import { detectFlashSh } from './flash-sh-detector'
import { selectWindowsShell } from './windows-shell-selection'

/** 运行时探测依赖集合（测试可注入 fake，生产使用真实探测函数） */
export interface RuntimeProbeDeps {
  loadShellEnv: () => Promise<ShellEnvResult>
  detectNodeRuntime: () => Promise<NodeRuntimeStatus>
  detectBunRuntime: () => Promise<BunRuntimeStatus>
  detectGitRuntime: () => Promise<GitRuntimeStatus>
  detectFlashSh: () => Promise<FlashShStatus>
  detectGitBash: () => Promise<GitBashStatus>
  detectWsl: () => Promise<WslStatus>
  platform: NodeJS.Platform
}

/** 运行时就绪控制器：持有状态缓存与幂等的就绪 Promise */
export interface RuntimeReadyController {
  /** 后台启动初始化（幂等）；返回的 Promise 解析为状态，探测失败时为 null（不抛出） */
  start: (options?: RuntimeInitOptions) => Promise<RuntimeStatus | null>
  /** 等待就绪：已就绪直接返回缓存；正在探测则复用进行中的 Promise；未开始则按后台默认选项启动 */
  getReady: () => Promise<RuntimeStatus | null>
  /** 同步读取当前缓存状态（未完成时为 null） */
  getStatus: () => RuntimeStatus | null
  /** 重新探测：清空缓存并启动新一轮；探测失败时抛出（旧实现同样把异常抛给调用方） */
  reinitialize: (options?: RuntimeInitOptions) => Promise<RuntimeStatus>
}

/** 后台启动与按需等待使用的默认选项：Node.js 仅由 npx/npm 型 MCP 或设置页手动检测使用 */
const BACKGROUND_INIT_OPTIONS: RuntimeInitOptions = { skipNodeDetection: true }

/**
 * Windows Shell 环境探测（flash-sh / Git Bash / WSL 并行）。
 * 失败时只记录日志并返回 undefined，不影响其余探测结果（与原行为一致）。
 */
async function detectShellEnvironment(
  deps: RuntimeProbeDeps,
): Promise<ShellEnvironmentStatus | undefined> {
  try {
    const [flashShStatus, gitBashStatus, wslStatus] = await Promise.all([
      deps.detectFlashSh(),
      deps.detectGitBash(),
      deps.detectWsl(),
    ])

    const recommended = selectWindowsShell({
      flashSh: flashShStatus,
      gitBash: gitBashStatus,
      wsl: wslStatus,
    })

    const shellEnvironmentStatus: ShellEnvironmentStatus = {
      flashSh: flashShStatus,
      gitBash: gitBashStatus,
      wsl: wslStatus,
      recommended,
    }

    console.log('[运行时初始化] Shell 环境检测完成:', {
      flashSh: flashShStatus.available
        ? `✅ ${flashShStatus.version}`
        : `❌ ${flashShStatus.error}`,
      gitBash: gitBashStatus.available ? `✅ ${gitBashStatus.version}` : `❌ ${gitBashStatus.error}`,
      wsl: wslStatus.available
        ? `✅ WSL ${wslStatus.version} (${wslStatus.defaultDistro})`
        : `❌ ${wslStatus.error}`,
      recommended: recommended || '⚠️ 无可用环境',
    })

    return shellEnvironmentStatus
  } catch (error) {
    console.error('[运行时初始化] Shell 环境检测失败:', error)
    return undefined
  }
}

/** 执行一次完整探测并记录日志（不读写控制器状态） */
async function probeRuntime(
  deps: RuntimeProbeDeps,
  options: RuntimeInitOptions,
): Promise<RuntimeStatus> {
  const startTime = Date.now()
  console.log('[运行时初始化] 开始初始化运行时环境...')

  // 1. 先加载 Shell 环境：后续探测的 PATH 查找依赖它补全的环境变量（Windows 注册表 PATH / macOS 登录 Shell）。
  let envLoaded = false

  if (!options.skipEnvLoad) {
    try {
      const shellEnvResult = await deps.loadShellEnv()
      envLoaded = shellEnvResult.success
    } catch (error) {
      console.error('[运行时初始化] Shell 环境加载失败:', error)
      envLoaded = false
    }
  }

  // 2. Node / Bun / Git / Windows Shell 探测互不依赖，并行执行以缩短后台探测总耗时。
  const nodePromise: Promise<NodeRuntimeStatus> = options.skipNodeDetection
    ? Promise.resolve({
        available: false,
        path: null,
        version: null,
        error: '已跳过 Node.js 检测',
      })
    : deps.detectNodeRuntime()

  const bunPromise: Promise<BunRuntimeStatus> = options.skipBunDetection
    ? Promise.resolve({
        available: false,
        path: null,
        version: null,
        source: null,
        error: '已跳过 Bun 检测',
      })
    : deps.detectBunRuntime()

  const gitPromise: Promise<GitRuntimeStatus> = options.skipGitDetection
    ? Promise.resolve({
        available: false,
        version: null,
        path: null,
        error: '已跳过 Git 检测',
      })
    : deps.detectGitRuntime()

  // 3. Shell 环境探测仅 Windows 平台执行。
  const shellPromise: Promise<ShellEnvironmentStatus | undefined> =
    deps.platform === 'win32' && !options.skipShellDetection
      ? detectShellEnvironment(deps)
      : Promise.resolve(undefined)

  const [nodeStatus, bunStatus, gitStatus, shellEnvironmentStatus] = await Promise.all([
    nodePromise,
    bunPromise,
    gitPromise,
    shellPromise,
  ])

  // 构建运行时状态
  const runtimeStatus: RuntimeStatus = {
    node: nodeStatus,
    bun: bunStatus,
    git: gitStatus,
    shell: shellEnvironmentStatus,
    envLoaded,
    initializedAt: Date.now(),
  }

  const duration = Date.now() - startTime
  console.log(`[运行时初始化] 初始化完成 (耗时 ${duration}ms)`)
  console.log('[运行时初始化] 状态:', {
    node: nodeStatus.available ? `✅ ${nodeStatus.version}` : `❌ ${nodeStatus.error}`,
    bun: bunStatus.available ? `✅ ${bunStatus.version} (${bunStatus.source})` : `❌ ${bunStatus.error}`,
    git: gitStatus.available ? `✅ ${gitStatus.version}` : `❌ ${gitStatus.error}`,
    shell: shellEnvironmentStatus
      ? `${shellEnvironmentStatus.recommended ? '✅' : '⚠️'} ${shellEnvironmentStatus.recommended || '无可用环境'}`
      : '⏭️ 跳过（非 Windows）',
    envLoaded: envLoaded ? '✅' : '⚠️ 未加载或不需要',
  })

  return runtimeStatus
}

/**
 * 创建运行时就绪控制器。
 * 模块级单例之外单独导出工厂，便于测试注入 fake 探测函数并验证幂等/等待/降级语义。
 */
export function createRuntimeReadyController(deps: RuntimeProbeDeps): RuntimeReadyController {
  let runtimeStatusCache: RuntimeStatus | null = null
  let inFlight: Promise<RuntimeStatus | null> | null = null

  const start = (options: RuntimeInitOptions = {}): Promise<RuntimeStatus | null> => {
    if (inFlight) return inFlight

    let run: Promise<RuntimeStatus | null>
    run = probeRuntime(deps, options)
      .then((status) => {
        runtimeStatusCache = status
        return status
      })
      .catch((error) => {
        // 探测意外失败：清空进行中的 Promise，让后续 getReady 可以重试；本次调用方拿到 null 按降级处理。
        console.error('[运行时初始化] 探测失败（已隔离，消费者按无结果降级）:', error)
        if (inFlight === run) inFlight = null
        return null
      })

    inFlight = run
    return run
  }

  const getReady = (): Promise<RuntimeStatus | null> => {
    if (inFlight) return inFlight
    if (runtimeStatusCache) return Promise.resolve(runtimeStatusCache)
    return start(BACKGROUND_INIT_OPTIONS)
  }

  const getStatus = (): RuntimeStatus | null => runtimeStatusCache

  const reinitialize = async (options: RuntimeInitOptions = {}): Promise<RuntimeStatus> => {
    runtimeStatusCache = null
    inFlight = null
    const status = await start(options)
    if (!status) {
      throw new Error('运行时初始化失败')
    }
    return status
  }

  return { start, getReady, getStatus, reinitialize }
}

/** 生产依赖：真实探测函数与当前平台 */
const defaultRuntimeProbeDeps: RuntimeProbeDeps = {
  loadShellEnv,
  detectNodeRuntime,
  detectBunRuntime,
  detectGitRuntime,
  detectFlashSh,
  detectGitBash,
  detectWsl,
  platform: process.platform,
}

/** 模块级单例控制器（启动、按需等待、状态查询共享同一份状态） */
const runtimeController = createRuntimeReadyController(defaultRuntimeProbeDeps)

/**
 * 后台启动运行时初始化（幂等）。
 * 不阻塞调用方；返回的 Promise 解析为运行时状态，探测失败时解析为 null（已记录日志）。
 */
export function startRuntimeInitialization(
  options: RuntimeInitOptions = BACKGROUND_INIT_OPTIONS,
): Promise<RuntimeStatus | null> {
  return runtimeController.start(options)
}

/**
 * 获取运行时就绪 Promise（供需要运行时结果的消费者 await）。
 * - 已就绪：直接返回缓存结果，零开销；
 * - 正在探测：复用进行中的 Promise；
 * - 尚未启动（例如降级窗口路径）：按后台默认选项启动并等待。
 */
export function getRuntimeReady(): Promise<RuntimeStatus | null> {
  return runtimeController.getReady()
}

/**
 * 获取当前运行时状态缓存
 *
 * @returns 运行时状态，如果探测尚未完成返回 null
 */
export function getRuntimeStatus(): RuntimeStatus | null {
  return runtimeController.getStatus()
}

/**
 * 重新初始化运行时（用户安装完 Git/Node 后触发，Windows 场景常用）
 *
 * @param options - 初始化选项
 * @returns 新的运行时状态；探测失败时抛出
 */
export async function reinitializeRuntime(options: RuntimeInitOptions = {}): Promise<RuntimeStatus> {
  return runtimeController.reinitialize(options)
}

// 重新导出子模块的函数，方便外部使用
export { getGitRepoStatus } from './git-detector'
