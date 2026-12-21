/**
 * 运行时就绪控制器测试（P0-5）
 *
 * 覆盖后置探测契约：
 * 1. start() 同步返回、不阻塞调用方（建窗路径不再 await 探测）；
 * 2. getReady() 与 start() 共享同一个幂等 Promise，已就绪后零开销复用；
 * 3. 探测失败降级为 null（不抛出），并允许后续重试；
 * 4. loadShellEnv 先于其余探测执行；其余探测并行；非 Windows 跳过 Shell 探测；
 * 5. skip* 选项与 Shell 探测异常时的降级行为与原实现一致；
 * 6. reinitialize 清空缓存、重新探测，失败时向调用方抛错。
 */

import { describe, expect, test } from 'bun:test'
import type {
  BunRuntimeStatus,
  FlashShStatus,
  GitBashStatus,
  GitRuntimeStatus,
  NodeRuntimeStatus,
  RuntimeInitOptions,
  ShellEnvResult,
  WslStatus,
} from '@proma/shared'
import { reclaimEnvMocks } from './test-support/env-mocks'
import { readAppFile } from '../../test-support/read-app-file'
import type { RuntimeProbeDeps } from './runtime-init'

reclaimEnvMocks()

const { createRuntimeReadyController } = await import('./runtime-init')

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const shellEnvOk: ShellEnvResult = { success: true, loadedCount: 3, error: null }
const nodeOk: NodeRuntimeStatus = { available: true, version: '22.0.0', path: '/usr/bin/node', error: null }
const bunOk: BunRuntimeStatus = { available: true, version: '1.4.5', path: '/usr/bin/bun', source: 'system', error: null }
const gitOk: GitRuntimeStatus = { available: true, version: '2.45.0', path: '/usr/bin/git', error: null }
const flashShOk: FlashShStatus = { available: true, path: 'C:\\Proma\\flash-sh\\flash-sh.exe', version: '1.2.3', error: null }
const gitBashUnavailable: GitBashStatus = { available: false, path: null, version: null, error: null }
const wslUnavailable: WslStatus = {
  available: false,
  version: null,
  defaultDistro: null,
  distros: [],
  error: 'WSL 未就绪',
}

interface FakeDepsResult {
  deps: RuntimeProbeDeps
  calls: string[]
  counts: Record<string, number>
}

function makeDeps(overrides: Partial<RuntimeProbeDeps> = {}): FakeDepsResult {
  const calls: string[] = []
  const counts: Record<string, number> = {}

  const record = (name: string): void => {
    calls.push(name)
    counts[name] = (counts[name] ?? 0) + 1
  }

  const deps: RuntimeProbeDeps = {
    loadShellEnv: async () => {
      record('loadShellEnv')
      return shellEnvOk
    },
    detectNodeRuntime: async () => {
      record('node')
      return nodeOk
    },
    detectBunRuntime: async () => {
      record('bun')
      return bunOk
    },
    detectGitRuntime: async () => {
      record('git')
      return gitOk
    },
    detectFlashSh: async () => {
      record('flashSh')
      return flashShOk
    },
    detectGitBash: async () => {
      record('gitBash')
      return gitBashUnavailable
    },
    detectWsl: async () => {
      record('wsl')
      return wslUnavailable
    },
    platform: 'win32',
    ...overrides,
  }

  return { deps, calls, counts }
}

describe('运行时就绪控制器（runtimeReady）', () => {
  test('Given 探测阻塞在未完成的外部命令 When 调用 start Then 同步返回且不阻塞调用方', async () => {
    const gitGate = deferred<GitRuntimeStatus>()
    const { deps } = makeDeps({
      detectGitRuntime: () => gitGate.promise,
    })
    const controller = createRuntimeReadyController(deps)

    const started = controller.start({ skipNodeDetection: true })
    // start 同步返回 Promise：调用方（bootstrap）可以立刻继续建窗，不会被探测阻塞。
    expect(started).toBeInstanceOf(Promise)
    // 探测尚未完成：缓存为空，消费者等待的 Promise 仍未落定。
    expect(controller.getStatus()).toBeNull()
    let readySettled = false
    const ready = controller.getReady().then((status) => {
      readySettled = true
      return status
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(readySettled).toBe(false)

    gitGate.resolve(gitOk)
    const [startedStatus, consumerStatus] = await Promise.all([started, ready])
    expect(startedStatus?.git).toEqual(gitOk)
    expect(consumerStatus?.git).toEqual(gitOk)
    expect(controller.getStatus()?.git).toEqual(gitOk)
  })

  test('Given 探测进行中 When 再次 start 或 getReady Then 复用同一个 Promise 且只探测一次', async () => {
    const bunGate = deferred<BunRuntimeStatus>()
    let bunCalls = 0
    const { deps, counts } = makeDeps({
      detectBunRuntime: () => {
        bunCalls += 1
        return bunGate.promise
      },
    })
    const controller = createRuntimeReadyController(deps)

    const first = controller.start({ skipNodeDetection: true })
    const second = controller.start({ skipNodeDetection: true })
    const ready = controller.getReady()
    expect(second).toBe(first)
    expect(ready).toBe(first)

    bunGate.resolve(bunOk)
    await first
    await ready
    expect(bunCalls).toBe(1)
    expect(counts.loadShellEnv).toBe(1)
    expect(counts.git).toBe(1)
  })

  test('Given 已就绪 When 消费者再次 getReady Then 零开销返回缓存且不重新探测', async () => {
    const { deps, counts } = makeDeps()
    const controller = createRuntimeReadyController(deps)

    const status = await controller.start({ skipNodeDetection: true })
    expect(status?.bun).toEqual(bunOk)
    const callsAfterStart = counts.bun ?? 0
    expect(callsAfterStart).toBe(1)
    const readyAgain = await controller.getReady()
    expect(readyAgain).toBe(status)
    expect(counts.bun).toBe(callsAfterStart)
  })

  test('Given 从未启动过 When 消费者 getReady Then 按后台默认选项启动（跳过 Node 检测）', async () => {
    const { deps, counts } = makeDeps()
    const controller = createRuntimeReadyController(deps)

    const status = await controller.getReady()
    expect(status?.node.available).toBe(false)
    expect(status?.node.error).toBe('已跳过 Node.js 检测')
    expect(counts.node ?? 0).toBe(0)
    expect(status?.bun).toEqual(bunOk)
  })

  test('Given 探测抛出异常 When start Then 降级为 null 不抛出且后续 getReady 可重试', async () => {
    let shouldFail = true
    const { deps, counts } = makeDeps({
      detectBunRuntime: async () => {
        if (shouldFail) throw new Error('bun 探测崩了')
        return bunOk
      },
    })
    const controller = createRuntimeReadyController(deps)

    const failed = await controller.start({ skipNodeDetection: true })
    expect(failed).toBeNull()
    expect(controller.getStatus()).toBeNull()

    // 失败不锁死：下一次 getReady 会重新探测并成功写入缓存。
    shouldFail = false
    const retried = await controller.getReady()
    expect(retried?.bun).toEqual(bunOk)
    expect(controller.getStatus()?.bun).toEqual(bunOk)
    expect(counts.loadShellEnv).toBe(2)
  })

  test('Given Windows 平台 When 探测 Then loadShellEnv 先执行，其余探测并行且在 Shell 环境加载之后', async () => {
    const envGate = deferred<ShellEnvResult>()
    const { deps, calls } = makeDeps({
      loadShellEnv: async () => {
        calls.push('loadShellEnv')
        return envGate.promise
      },
      detectBunRuntime: async () => {
        calls.push('bun')
        return bunOk
      },
      detectGitRuntime: async () => {
        calls.push('git')
        return gitOk
      },
    })
    const controller = createRuntimeReadyController(deps)

    const started = controller.start({ skipNodeDetection: true })
    await Promise.resolve()
    // Shell 环境（PATH）尚未加载完成时，其余探测绝不先行读取 process.env。
    expect(calls).toEqual(['loadShellEnv'])

    envGate.resolve(shellEnvOk)
    const status = await started
    expect(calls[0]).toBe('loadShellEnv')
    expect(calls.slice(1).sort()).toEqual(['bun', 'flashSh', 'git', 'gitBash', 'wsl'])
    expect(status?.shell?.recommended).toBe('flash-sh')
    expect(status?.envLoaded).toBe(true)
  })

  test('Given 非 Windows 平台 When 探测 Then 跳过 Windows Shell 探测且 shell 为 undefined', async () => {
    const { deps, counts } = makeDeps({ platform: 'darwin' })
    const controller = createRuntimeReadyController(deps)

    const status = await controller.start()
    expect(status?.shell).toBeUndefined()
    expect(counts.flashSh ?? 0).toBe(0)
    expect(counts.gitBash ?? 0).toBe(0)
    expect(counts.wsl ?? 0).toBe(0)
    expect(counts.node).toBe(1)
    expect(status?.node).toEqual(nodeOk)
  })

  test('Given skip* 选项开启 When 探测 Then 对应检测不执行并返回既有跳过说明', async () => {
    const { deps, counts } = makeDeps()
    const controller = createRuntimeReadyController(deps)
    const options: RuntimeInitOptions = {
      skipEnvLoad: true,
      skipNodeDetection: true,
      skipBunDetection: true,
      skipGitDetection: true,
      skipShellDetection: true,
    }

    const status = await controller.start(options)
    expect(status?.envLoaded).toBe(false)
    expect(status?.node.error).toBe('已跳过 Node.js 检测')
    expect(status?.bun.error).toBe('已跳过 Bun 检测')
    expect(status?.bun.source).toBeNull()
    expect(status?.git.error).toBe('已跳过 Git 检测')
    expect(status?.shell).toBeUndefined()
    expect(counts).toEqual({})
  })

  test('Given Windows Shell 探测抛异常 When 探测 Then 仅 shell 退化，其余状态仍正常写入缓存', async () => {
    const { deps } = makeDeps({
      detectWsl: async () => {
        throw new Error('wsl.exe 卡死')
      },
    })
    const controller = createRuntimeReadyController(deps)

    const status = await controller.start({ skipNodeDetection: true })
    expect(status?.shell).toBeUndefined()
    expect(status?.bun).toEqual(bunOk)
    expect(status?.git).toEqual(gitOk)
    expect(controller.getStatus()).toEqual(status)
  })

  test('Given index.ts bootstrap When 检查建窗前的启动顺序 Then 只后台触发运行时探测，不 await 且不含默认 Skills 同步', () => {
    const index = readAppFile('src/main/index.ts')
    const bootstrapStart = index.indexOf('async function bootstrap()')
    expect(bootstrapStart).toBeGreaterThan(-1)
    const createWindowCall = index.indexOf('  createWindow()', bootstrapStart)
    expect(createWindowCall).toBeGreaterThan(bootstrapStart)

    const preWindowChain = index.slice(bootstrapStart, createWindowCall)
    // 建窗前只有后台触发（void），没有任何 await 运行时探测或同步默认 Skills 扫描。
    expect(preWindowChain).toContain('void startRuntimeInitialization({ skipNodeDetection: true })')
    expect(preWindowChain).not.toMatch(/await\s+startRuntimeInitialization/)
    expect(preWindowChain).not.toMatch(/await\s+safeAwait\(\s*['"]initializeRuntime['"]/)
    expect(preWindowChain).not.toContain('startDefaultSkillsMigration')
    expect(preWindowChain).not.toContain('migrateLegacyDefaultSkills')
    // 同步阻塞的旧 init 名称不再出现在调用链中（单例导出已移除）。
    expect(preWindowChain).not.toMatch(/\binitializeRuntime\s*\(/)
  })

  test('Given 已就绪 When reinitialize Then 清空缓存并重新探测；探测失败时向调用方抛出', async () => {
    let bunCurrent: BunRuntimeStatus = bunOk
    let failBun = false
    let bunCalls = 0
    const { deps } = makeDeps({
      detectBunRuntime: async () => {
        bunCalls += 1
        if (failBun) throw new Error('bun 重新探测失败')
        return bunCurrent
      },
    })
    const controller = createRuntimeReadyController(deps)

    await controller.start({ skipNodeDetection: true })
    expect(bunCalls).toBe(1)

    const upgraded: BunRuntimeStatus = { ...bunOk, version: '1.5.0' }
    bunCurrent = upgraded
    const reinitialized = await controller.reinitialize({ skipNodeDetection: true })
    expect(reinitialized.bun).toEqual(upgraded)
    expect(controller.getStatus()?.bun).toEqual(upgraded)
    expect(bunCalls).toBe(2)

    failBun = true
    await expect(controller.reinitialize({ skipNodeDetection: true })).rejects.toThrow('运行时初始化失败')
    expect(controller.getStatus()).toBeNull()
  })
})
