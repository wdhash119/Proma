/**
 * flash-sh Bash 执行适配器。
 *
 * flash-sh 是 Proma 在 Windows 上默认使用的 Bash 兼容 Shell：它不依赖 MSYS，
 * 自己实现常用 coreutils/grep/sed 子集，并在命令结束时用 Job Object 结束整棵进程树。
 * 这里只负责把 Pi 的 `BashOperations` 契约翻译成 `flash-sh -c/-s` 调用，
 * 输出去重、截断与落盘仍由 Pi 的 OutputAccumulator 负责。
 */

import { spawn } from 'node:child_process'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { onAbort as attachAbort } from '../abort-utils'
import { mergeRuntimeEnv } from '../agent-runtime-env'

interface FlashShBashExecOptions {
  timeout?: number
  env?: Record<string, string | undefined>
  signal?: AbortSignal
  onData: (data: Buffer) => void
}

interface BashOperations {
  exec(command: string, cwd: string, options: FlashShBashExecOptions): Promise<{ exitCode: number | null }>
}

/**
 * 内联命令的最大字节数。
 *
 * Windows CreateProcess 的命令行上限约 32767 个字符，但真正传递时还要为每个参数
 * 加上引号并转义内部引号与反斜杠（一个 `"` 会变成 `\\\"`，密度高的脚本接近翻倍）。
 * 实测 22–30KB 的高引号密度脚本已经会触发 ENAMETOOLONG，因此这里取一个保守的 8KB：
 * 最坏转义后仍远低于上限；超过后改用 `-s` 从 stdin 读取脚本。
 */
export const FLASH_SH_INLINE_SCRIPT_MAX_BYTES = 8_000

/** flash-sh 超时退出码：`--timeout` 触发时它自己会以 124 退出。 */
const FLASH_SH_TIMEOUT_EXIT_CODE = 124

/** 外层兜底宽限：等 flash-sh 自己杀完进程树，超过后由 Proma 补刀。 */
const FLASH_SH_WATCHDOG_GRACE_MS = 5_000

/** 适配器可选注入点：只用于测试覆盖「taskkill 失败且进程不 close」的收尾路径。 */
interface FlashShBashOperationDeps {
  /** 进程启动函数；默认 `node:child_process.spawn`。 */
  spawnProcess?: (shellPath: string, args: string[], options: SpawnOptions) => ChildProcess
  /** 按进程树终止；默认 `taskkill /PID <pid> /T /F`。 */
  killProcessTree?: (pid: number) => void
  /** 终止请求后等待进程自己退出的宽限，超时强制 settle；同时作为看门狗宽限。 */
  killGraceMs?: number
}

/** 一次 flash-sh 调用的参数与可选 stdin 脚本。 */
interface FlashShInvocation {
  /** 传给 flash-sh 的参数（不含可执行文件路径）。 */
  args: string[]
  /** 需要写入 stdin 的脚本；undefined 表示用 `-c` 内联。 */
  stdin?: string
}

/**
 * 命令换行统一为 LF。
 *
 * Windows 侧拼出的命令可能带 CRLF，flash-sh 会把 `\r` 当成脚本字符，
 * 导致 `echo foo\r` 之类的输出尾随回车或语法错误。
 */
export function normalizeFlashShScript(command: string): string {
  return command.replace(/\r\n/g, '\n')
}

/**
 * 构造 flash-sh 参数。
 *
 * - `timeout` 为正数时传 `--timeout <秒>`，由 flash-sh 结束整棵进程树并以 124 退出；
 * - 脚本超过内联上限时改用 `-s`，脚本内容经 stdin 传入，绕过命令行长度限制。
 */
export function buildFlashShInvocation(command: string, timeoutSeconds?: number): FlashShInvocation {
  const script = normalizeFlashShScript(command)
  const args: string[] = []
  if (timeoutSeconds !== undefined && timeoutSeconds > 0) {
    // flash-sh 的 --timeout 只接受整秒；向上取整避免 0.5 秒退化成「不超时」。
    args.push('--timeout', String(Math.max(1, Math.ceil(timeoutSeconds))))
  }
  if (Buffer.byteLength(script, 'utf8') > FLASH_SH_INLINE_SCRIPT_MAX_BYTES) {
    return { args: [...args, '-s'], stdin: script }
  }
  return { args: [...args, '-c', script] }
}

/**
 * 默认的进程树终止实现。
 *
 * Windows 上 child.kill() 只能结束 flash-sh 本身，孙进程会变成孤儿；
 * 必须用 taskkill /T /F 才能和 flash-sh 自身的清理语义保持一致。
 */
function defaultKillProcessTree(pid: number): void {
  try {
    spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    }).on('error', () => {})
  } catch {
    // taskkill 启动失败时由调用方的宽限兜底负责 settle。
  }
}

/**
 * 用指定 flash-sh 可执行文件创建 BashOperations。
 *
 * stdout 与 stderr 都直接转给 `options.onData`（Pi 自己按到达顺序拼接），
 * 超时既依赖 flash-sh 的 `--timeout`（退出码 124），也保留外层看门狗兜底。
 */
export function createFlashShBashOperations(
  shellPath: string,
  deps: FlashShBashOperationDeps = {},
): BashOperations {
  const spawnProcess = deps.spawnProcess ?? spawn
  const killTree = deps.killProcessTree ?? defaultKillProcessTree
  const killGraceMs = deps.killGraceMs ?? FLASH_SH_WATCHDOG_GRACE_MS

  return {
    exec(command, cwd, options) {
      return new Promise((resolve, reject) => {
        // 已取消的调用不启动进程，避免刚 spawn 就立刻被 taskkill 的竞态。
        if (options.signal?.aborted) {
          reject(new Error('aborted'))
          return
        }

        const invocation = buildFlashShInvocation(command, options.timeout)
        const mergedEnv = mergeRuntimeEnv(process.env, options.env)
        // 启动耗时用于区分「flash-sh 真超时」与「脚本自己以 124 退出」。
        const startedAt = Date.now()
        // flash-sh 的 --timeout 只接受整秒且向上取整；判定按取整后的实际时长。
        const effectiveTimeoutMs = options.timeout !== undefined && options.timeout > 0
          ? Math.max(1, Math.ceil(options.timeout)) * 1000
          : undefined
        const child = spawnProcess(shellPath, invocation.args, {
          cwd,
          env: mergedEnv,
          stdio: [invocation.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
          windowsHide: true,
        })
        let settled = false
        let timedOut = false
        let watchdog: NodeJS.Timeout | undefined
        let killFallback: NodeJS.Timeout | undefined

        const cleanup = (): void => {
          if (watchdog) {
            clearTimeout(watchdog)
            watchdog = undefined
          }
          if (killFallback) {
            clearTimeout(killFallback)
            killFallback = undefined
          }
          options.signal?.removeEventListener('abort', onAbort)
          if (child.stdin && !child.stdin.destroyed) child.stdin.destroy()
        }
        const settle = (fn: () => void): void => {
          if (settled) return
          settled = true
          cleanup()
          fn()
        }
        /**
         * 请求结束整棵进程树。
         *
         * taskkill 本身可能失败（权限、进程已消失）或进程迟迟不 close；
         * 这里挂一个有限宽限，保证 Promise 一定会在有限时间内按触发原因收尾。
         */
        const killProcessTree = (): void => {
          const pid = child.pid
          if (pid === undefined) return
          killTree(pid)
          killFallback ??= setTimeout(() => {
            const reason = options.signal?.aborted
              ? 'aborted'
              : timedOut
                ? `timeout:${options.timeout}`
                : 'aborted'
            settle(() => reject(new Error(reason)))
          }, killGraceMs)
        }
        const onAbort = (): void => {
          killProcessTree()
        }

        child.stdout?.on('data', options.onData)
        child.stderr?.on('data', options.onData)
        // 命令提前退出时写 stdin 会 EPIPE；这是正常收尾，不应变成未捕获异常。
        child.stdin?.on('error', () => {})

        child.on('error', (error) => {
          settle(() => reject(error))
        })
        child.on('close', (code) => {
          if (options.signal?.aborted) {
            settle(() => reject(new Error('aborted')))
            return
          }
          // 124 不能单凭退出码认作超时：`withDefaultBashTimeout` 恒给 300 秒，
          // 而脚本自己 `exit 124` 也会返回同一码。只有看门狗已触发，
          // 或退出码 124 且耗时达到 flash-sh 取整后的超时（留 100ms 时钟余量）才算超时。
          const reachedEffectiveTimeout = effectiveTimeoutMs !== undefined
            && Date.now() - startedAt >= effectiveTimeoutMs - 100
          if (timedOut || (code === FLASH_SH_TIMEOUT_EXIT_CODE && reachedEffectiveTimeout)) {
            settle(() => reject(new Error(`timeout:${options.timeout}`)))
            return
          }
          settle(() => resolve({ exitCode: code }))
        })

        if (options.timeout !== undefined && options.timeout > 0) {
          // Node 的 setTimeout 上限约 24.8 天；更大的超时按上限计，避免溢出成「立即触发」误杀命令。
          const watchdogDelayMs = Math.min(
            options.timeout * 1000 + killGraceMs,
            2_147_483_647,
          )
          watchdog = setTimeout(() => {
            timedOut = true
            killProcessTree()
          }, watchdogDelayMs)
        }
        if (options.signal) attachAbort(options.signal, onAbort)

        if (invocation.stdin !== undefined) {
          child.stdin?.end(invocation.stdin)
        } else {
          child.stdin?.end()
        }
      })
    },
  }
}