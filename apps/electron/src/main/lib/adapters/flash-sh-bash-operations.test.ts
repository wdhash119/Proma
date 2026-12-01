/**
 * flash-sh Bash 执行适配器回归。
 *
 * 覆盖四层：
 * 1. 纯函数：参数构造、CRLF 归一化、长命令改走 stdin；
 * 2. 真实 flash-sh.exe：正常输出、退出码、stdout+stderr、环境合并、超时、abort；
 * 3. 收尾兜底：taskkill 失败且进程不 close 时仍能有限时间内 settle；
 * 4. 适配器接线：flash-sh 必须走 flash-sh operations，且 runtime_capabilities 文案正确。
 */

import { describe, expect, mock, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter as pathDelimiter, dirname, join, resolve } from 'node:path'
import type { AgentRuntimeEnv } from '../agent-runtime-env'
import {
  FLASH_SH_INLINE_SCRIPT_MAX_BYTES,
  buildFlashShInvocation,
  createFlashShBashOperations,
  normalizeFlashShScript,
} from './flash-sh-bash-operations'

// 适配器模块会间接触达 electron 单例；bun 测试环境里必须给出最小替身，
// 同时截断通往 electron 的视觉中继静态边，避免整目录跑测时被先序测试连坐。
mock.module('../vision-relay-service', () => ({
  inspectImageWithVisionRelay: async () => ({ ok: false, error: 'vision relay disabled in test' }),
  getVisionRelayRouteLabel: () => 'test',
}))
mock.module('electron', () => ({
  shell: { openExternal: async () => undefined, openPath: async () => '' },
  app: { getPath: () => '/tmp', getVersion: () => '0.0.0', isPackaged: false },
  ipcMain: { handle: () => undefined, on: () => undefined, removeHandler: () => undefined },
  BrowserWindow: class {},
  dialog: {},
  Notification: class {},
  nativeTheme: {},
  safeStorage: {},
  powerMonitor: {},
  net: {},
}))

const adapter = await import('./pi-agent-adapter')
// 预加载 Pi SDK：首次 transpile 会吃满单测 5s 预算，放在用例外避免冷启动误报超时。
const sdk = await import('@earendil-works/pi-coding-agent')

const isWindows = process.platform === 'win32'

/**
 * 真实 flash-sh 可执行文件。
 *
 * 默认取当前 worktree 的 `apps/electron/resources/flash-sh/flash-sh.exe`（prepare 阶段生成），
 * 可用 `FLASH_SH_TEST_BINARY` 指向其他副本；文件缺失或非 Windows 平台时跳过真实进程用例。
 */
const FLASH_SH_PATH = process.env.FLASH_SH_TEST_BINARY
  ?? resolve(import.meta.dir, '../../../../resources/flash-sh/flash-sh.exe')
const hasFlashShBinary = isWindows && existsSync(FLASH_SH_PATH)
const FLASH_SH_DIR = dirname(FLASH_SH_PATH)
// 打包后的 resources/flash-sh 目录同时带 bash.exe / sh.exe 副本；外部覆盖路径可能没有。
const hasFlashShShims = hasFlashShBinary
  && existsSync(join(FLASH_SH_DIR, 'bash.exe'))
  && existsSync(join(FLASH_SH_DIR, 'sh.exe'))

/**
 * 高引号密度脚本：每行都带成对引号与反斜杠转义。
 *
 * 这类脚本在 createProcess 传参时转义最重，也是最容易踩 ENAMETOOLONG 的形态。
 */
function buildDenseQuoteScript(minBytes: number): string {
  let script = ''
  while (Buffer.byteLength(script, 'utf8') < minBytes) {
    script += 'printf "%s\\n" "a b" "c\\\\d" "e f"\n'
  }
  return script
}

function createFlashShRuntimeEnv(): AgentRuntimeEnv {
  return { env: {}, shellKind: 'flash-sh', shellPath: FLASH_SH_PATH }
}

describe('flash-sh 参数构造', () => {
  test('Given 未指定超时 When 构造参数 Then 使用 -c 内联脚本', () => {
    expect(buildFlashShInvocation('echo hello')).toEqual({
      args: ['-c', 'echo hello'],
    })
  })

  test('Given 指定超时 When 构造参数 Then 传 --timeout 秒并排在内联脚本前', () => {
    expect(buildFlashShInvocation('sleep 5', 5)).toEqual({
      args: ['--timeout', '5', '-c', 'sleep 5'],
    })
  })

  test('Given 小数超时 When 构造参数 Then 向上取整为整秒', () => {
    expect(buildFlashShInvocation('sleep 1', 0.4).args.slice(0, 2)).toEqual(['--timeout', '1'])
  })

  test('Given 非正数超时 When 构造参数 Then 不传 --timeout', () => {
    expect(buildFlashShInvocation('echo hi', 0).args).toEqual(['-c', 'echo hi'])
  })

  test('Given CRLF 命令 When 构造参数 Then 统一为 LF', () => {
    expect(normalizeFlashShScript('echo one\r\necho two\r\n')).toBe('echo one\necho two\n')
    expect(buildFlashShInvocation('echo one\r\nexit 3').args[1]).toBe('echo one\nexit 3')
  })

  test('Given 脚本恰好等于内联上限 When 构造参数 Then 仍使用 -c', () => {
    const script = 'x'.repeat(FLASH_SH_INLINE_SCRIPT_MAX_BYTES)
    expect(buildFlashShInvocation(script).args).toEqual(['-c', script])
  })

  test('Given 内联上限 When 读取常量 Then 保持 8KB 保守值', () => {
    // Windows 会给参数加引号并转义内部引号/反斜杠，30KB 内联在引号密集时会 ENAMETOOLONG。
    expect(FLASH_SH_INLINE_SCRIPT_MAX_BYTES).toBe(8_000)
  })

  test('Given 脚本超过内联上限 When 构造参数 Then 改用 -s 并从 stdin 传入', () => {
    const script = `# ${'x'.repeat(FLASH_SH_INLINE_SCRIPT_MAX_BYTES)}\necho done`
    const invocation = buildFlashShInvocation(script)
    expect(invocation.args).toEqual(['-s'])
    expect(invocation.stdin).toBe(script)
  })

  test('Given 超长命令且带超时 When 构造参数 Then 保留 --timeout 并改用 -s', () => {
    const invocation = buildFlashShInvocation(`echo ${'x'.repeat(FLASH_SH_INLINE_SCRIPT_MAX_BYTES)}`, 30)
    expect(invocation.args).toEqual(['--timeout', '30', '-s'])
    expect(invocation.stdin).toBeDefined()
  })

  test('Given 高引号密度脚本接近 8KB When 构造参数 Then 仍走 -c', () => {
    const script = buildDenseQuoteScript(7_000)
    expect(Buffer.byteLength(script, 'utf8')).toBeGreaterThan(6_000)
    expect(Buffer.byteLength(script, 'utf8')).toBeLessThanOrEqual(FLASH_SH_INLINE_SCRIPT_MAX_BYTES)
    expect(buildFlashShInvocation(script).args[0]).toBe('-c')
  })

  test('Given 高引号密度脚本超过 8KB When 构造参数 Then 改用 -s', () => {
    const script = buildDenseQuoteScript(9_000)
    const invocation = buildFlashShInvocation(script)
    expect(invocation.args[0]).toBe('-s')
    expect(invocation.stdin).toBe(script)
  })
})

describe.skipIf(!hasFlashShBinary)('flash-sh 真实进程', () => {
  const collect = (): { chunks: string[]; onData: (data: Buffer) => void } => {
    const chunks: string[] = []
    return { chunks, onData: (data) => { chunks.push(data.toString('utf8')) } }
  }

  test('Given 普通命令 When 执行 Then 成功并转出 stdout', async () => {
    const sink = collect()
    const result = await createFlashShBashOperations(FLASH_SH_PATH).exec('printf "one\\ntwo\\n"', process.cwd(), {
      onData: sink.onData,
    })

    expect(result.exitCode).toBe(0)
    expect(sink.chunks.join('')).toContain('one\ntwo\n')
  })

  test('Given 命令以非零码退出 When 执行 Then 原样返回退出码', async () => {
    const result = await createFlashShBashOperations(FLASH_SH_PATH).exec('exit 7', process.cwd(), { onData: () => {} })
    expect(result.exitCode).toBe(7)
  })

  test('Given 同时写 stdout 与 stderr When 执行 Then 两路都转给 onData', async () => {
    const sink = collect()
    await createFlashShBashOperations(FLASH_SH_PATH).exec('echo out; echo err 1>&2', process.cwd(), {
      onData: sink.onData,
    })

    const output = sink.chunks.join('')
    expect(output).toContain('out')
    expect(output).toContain('err')
  })

  test('Given options.env 覆盖变量 When 执行 Then 子进程读到合并后的环境', async () => {
    const sink = collect()
    await createFlashShBashOperations(FLASH_SH_PATH).exec('echo "$PROMA_FLASH_SH_TEST"', process.cwd(), {
      onData: sink.onData,
      env: { PROMA_FLASH_SH_TEST: 'merged-env' },
    })

    expect(sink.chunks.join('').trim()).toBe('merged-env')
  })

  test('Given 超长脚本 When 执行 Then 走 stdin 且正常完成', async () => {
    const sink = collect()
    const script = `# ${'x'.repeat(FLASH_SH_INLINE_SCRIPT_MAX_BYTES)}\necho stdin-path-ok`
    const result = await createFlashShBashOperations(FLASH_SH_PATH).exec(script, process.cwd(), {
      onData: sink.onData,
    })

    expect(result.exitCode).toBe(0)
    expect(sink.chunks.join('')).toContain('stdin-path-ok')
  })

  test('Given 高引号密度脚本接近 8KB When 执行 Then 内联仍可跑通', async () => {
    const sink = collect()
    const script = `${buildDenseQuoteScript(7_000)}echo dense-inline-ok`
    expect(Buffer.byteLength(script, 'utf8')).toBeLessThanOrEqual(FLASH_SH_INLINE_SCRIPT_MAX_BYTES)

    const result = await createFlashShBashOperations(FLASH_SH_PATH).exec(script, process.cwd(), {
      onData: sink.onData,
    })

    expect(result.exitCode).toBe(0)
    expect(sink.chunks.join('')).toContain('dense-inline-ok')
  })

  test('Given 高引号密度脚本超过 8KB When 执行 Then 改走 stdin 且跑通', async () => {
    const sink = collect()
    const script = `${buildDenseQuoteScript(9_000)}echo dense-stdin-ok`
    expect(Buffer.byteLength(script, 'utf8')).toBeGreaterThan(FLASH_SH_INLINE_SCRIPT_MAX_BYTES)
    expect(buildFlashShInvocation(script).args[0]).toBe('-s')

    const result = await createFlashShBashOperations(FLASH_SH_PATH).exec(script, process.cwd(), {
      onData: sink.onData,
    })

    expect(result.exitCode).toBe(0)
    expect(sink.chunks.join('')).toContain('dense-stdin-ok')
  })

  test('Given 脚本自己 exit 124 且 timeout 为 300 When 执行 Then 原样返回 124 而非超时', async () => {
    const startedAt = Date.now()
    const result = await createFlashShBashOperations(FLASH_SH_PATH).exec('exit 124', process.cwd(), {
      onData: () => {},
      timeout: 300,
    })

    expect(result.exitCode).toBe(124)
    expect(Date.now() - startedAt).toBeLessThan(2_000)
  })

  test('Given 脚本立即 exit 124 且 timeout 为 1 When 执行 Then 仍按退出码返回', async () => {
    // 耗时远低于 flash-sh 取整后的 1 秒，不应因 124 被误判为超时。
    const startedAt = Date.now()
    const result = await createFlashShBashOperations(FLASH_SH_PATH).exec('exit 124', process.cwd(), {
      onData: () => {},
      timeout: 1,
    })

    expect(result.exitCode).toBe(124)
    expect(Date.now() - startedAt).toBeLessThan(800)
  })

  test('Given 脚本过了 1 秒才 exit 124 且 timeout 为 1 When 执行 Then 映射为超时', async () => {
    await expect(createFlashShBashOperations(FLASH_SH_PATH).exec('sleep 1; exit 124', process.cwd(), {
      onData: () => {},
      timeout: 1,
    })).rejects.toThrow('timeout:1')
  }, 15_000)

  test('Given 长脚本走 stdin 且超时 When 执行 Then 以 timeout:<秒> 拒绝', async () => {
    const sink = collect()
    const script = `# ${'x'.repeat(FLASH_SH_INLINE_SCRIPT_MAX_BYTES)}\nsleep 10`
    const startedAt = Date.now()

    await expect(createFlashShBashOperations(FLASH_SH_PATH).exec(script, process.cwd(), {
      onData: sink.onData,
      timeout: 1,
    })).rejects.toThrow('timeout:1')
    expect(Date.now() - startedAt).toBeLessThan(5_000)
  }, 15_000)

  test.skipIf(!hasFlashShShims)('Given PATH 前置内置 shim 目录 When 调用 bash/sh Then 由 flash-sh 副本承接', async () => {
    const sink = collect()
    const result = await createFlashShBashOperations(FLASH_SH_PATH).exec(
      `command -v bash; command -v sh; bash -c 'echo via-bash-shim'; sh -c 'echo via-sh-shim'`,
      process.cwd(),
      {
        onData: sink.onData,
        env: { PATH: `${FLASH_SH_DIR}${pathDelimiter}${process.env.PATH ?? ''}` },
      },
    )

    const output = sink.chunks.join('')
    expect(result.exitCode).toBe(0)
    // 两行 command -v 均应命中内置 flash-sh.exe 副本，而不是系统里的其他 bash。
    expect(output.split('\n').filter((line) => line.includes('flash-sh.exe')).length).toBeGreaterThanOrEqual(2)
    expect(output).toContain('via-bash-shim')
    expect(output).toContain('via-sh-shim')
  })

  test('Given 命令超时 When 执行 Then 以 timeout:<秒> 拒绝且不留悬挂', async () => {
    const startedAt = Date.now()
    const operations = createFlashShBashOperations(FLASH_SH_PATH)

    await expect(operations.exec('sleep 10', process.cwd(), { onData: () => {}, timeout: 1 }))
      .rejects.toThrow('timeout:1')
    // flash-sh 自己按 --timeout 收尾，不应等到外层看门狗（1s + 5s）。
    expect(Date.now() - startedAt).toBeLessThan(5_000)
  }, 15_000)

  test('Given 执行中被 abort When 取消 Then 以 aborted 拒绝并结束进程树', async () => {
    const controller = new AbortController()
    const startedAt = Date.now()
    const operations = createFlashShBashOperations(FLASH_SH_PATH)
    const pending = operations.exec('sleep 30', process.cwd(), {
      onData: () => {},
      signal: controller.signal,
    })
    pending.catch(() => {})
    setTimeout(() => controller.abort(), 300)

    await expect(pending).rejects.toThrow('aborted')
    expect(Date.now() - startedAt).toBeLessThan(5_000)
  }, 15_000)

  test('Given 启动前 signal 已 abort When 执行 Then 不启动进程直接拒绝', async () => {
    const controller = new AbortController()
    controller.abort()
    const operations = createFlashShBashOperations('flash-sh-does-not-exist.exe')

    await expect(operations.exec('echo hi', process.cwd(), {
      onData: () => {},
      signal: controller.signal,
    })).rejects.toThrow('aborted')
  })
})

describe('flash-sh 收尾兜底', () => {
  /** 永不 close 的假子进程：模拟 taskkill 失败后 flash-sh 仍挂住的场景。 */
  const createHangingChild = (): ChildProcess => {
    const child = new EventEmitter() as unknown as ChildProcess
    Object.assign(child, { pid: 4242, stdin: undefined, stdout: undefined, stderr: undefined })
    return child
  }

  test('Given taskkill 未生效且进程不 close When 超时 Then 宽限后兜底拒绝且只 settle 一次', async () => {
    const child = createHangingChild()
    let killCalls = 0
    const operations = createFlashShBashOperations('flash-sh-stub.exe', {
      spawnProcess: () => child,
      killProcessTree: () => { killCalls += 1 },
      killGraceMs: 40,
    })
    let resolved = false
    const pending = operations.exec('sleep 10', process.cwd(), { onData: () => {}, timeout: 0.05 })
    pending.then(() => { resolved = true }, () => {})

    const startedAt = Date.now()
    await expect(pending).rejects.toThrow('timeout:0.05')
    expect(killCalls).toBe(1)
    expect(Date.now() - startedAt).toBeLessThan(1_000)

    // 兜底 settle 之后迟到的 close 不得把结果改写成成功。
    child.emit('close', 0)
    await new Promise((done) => setTimeout(done, 20))
    expect(resolved).toBe(false)
  })

  test('Given taskkill 未生效且进程不 close When abort Then 宽限后兜底拒绝 aborted', async () => {
    const child = createHangingChild()
    const controller = new AbortController()
    const operations = createFlashShBashOperations('flash-sh-stub.exe', {
      spawnProcess: () => child,
      killProcessTree: () => {},
      killGraceMs: 30,
    })
    const pending = operations.exec('sleep 10', process.cwd(), {
      onData: () => {},
      signal: controller.signal,
    })
    pending.catch(() => {})
    setTimeout(() => controller.abort(), 10)

    const startedAt = Date.now()
    await expect(pending).rejects.toThrow('aborted')
    expect(Date.now() - startedAt).toBeLessThan(1_000)
  })
})

describe('Pi 适配器 flash-sh 接线', () => {
  test('Given shellKind 为 flash-sh When 选择内置 Shell Then 使用 Bash 工具', () => {
    expect(adapter.selectPiBuiltinShellTool('win32', createFlashShRuntimeEnv())).toBe('bash')
    expect(adapter.isPiBashToolAvailable('win32', createFlashShRuntimeEnv())).toBe(true)
  })

  test('Given Git Bash / WSL When 选择内置 Shell Then 行为保持不变', () => {
    expect(adapter.selectPiBuiltinShellTool('win32', { shellKind: 'git-bash' })).toBe('bash')
    expect(adapter.selectPiBuiltinShellTool('win32', { shellKind: 'wsl' })).toBe('bash')
    expect(adapter.selectPiBuiltinShellTool('win32', undefined)).toBe('powershell')
    expect(adapter.isPiBashToolAvailable('darwin', undefined)).toBe(true)
  })

  // Windows 专属文案：非 Windows 平台 appendWindowsBaseModeInstruction 原样返回，不能在这里断言。
  test.skipIf(!isWindows)('Given flash-sh 会话 When 注入系统提示 Then 说明 TTY、后台进程与 Terminal 边界', () => {
    const prompt = adapter.appendWindowsBaseModeInstruction('BASE', createFlashShRuntimeEnv())

    expect(prompt.startsWith('BASE')).toBe(true)
    expect(prompt).toContain('<runtime_capabilities>')
    expect(prompt).toContain('flash-sh')
    expect(prompt).toContain('coproc')
    expect(prompt).toContain('mkfifo')
    expect(prompt).toContain('Terminal')
    expect(prompt).not.toContain('Bash 工具不可用')
  })

  test.skipIf(!isWindows)('Given 无可用 Bash 的 Windows When 注入系统提示 Then 不再误称只缺 Git Bash / WSL', () => {
    const powershell = adapter.appendWindowsBaseModeInstruction('BASE', undefined)

    expect(powershell).toContain('PowerShell')
    expect(powershell).toContain('flash-sh')
    expect(powershell).toContain('不要调用 InstallWindowsShell')
  })

  test.skipIf(isWindows)('Given 非 Windows 平台 When 注入系统提示 Then 原样返回', () => {
    expect(adapter.appendWindowsBaseModeInstruction('BASE', createFlashShRuntimeEnv())).toBe('BASE')
    expect(adapter.appendWindowsBaseModeInstruction('BASE', undefined)).toBe('BASE')
  })

  test('Given Git Bash 会话 When 注入系统提示 Then 不追加 runtime_capabilities', () => {
    expect(adapter.appendWindowsBaseModeInstruction('BASE', { env: {}, shellKind: 'git-bash' })).toBe('BASE')
  })

  test.skipIf(!hasFlashShBinary)('Given shellKind 为 flash-sh When 执行 Then 由 flash-sh 承接而非 Git Bash', async () => {
    const sink: string[] = []
    const operations = adapter.createPromaBashOperations(sdk, createFlashShRuntimeEnv())

    const result = await operations.exec('echo $0', process.cwd(), {
      onData: (data) => { sink.push(data.toString('utf8')) },
    })

    expect(result.exitCode).toBe(0)
    expect(sink.join('').trim()).toBe('flash-sh')
  }, 15_000)
})