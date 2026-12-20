/**
 * 登录 Shell 环境探测异步化回归（P0-5 B-1）
 *
 * macOS 打包环境下 loadShellEnv() 会在 index.ts 建窗前的同步调用栈中被调用：
 * 只要探测链路里存在同步子进程 API（execSync/spawnSync/execFileSync），即使包在
 * async 函数里，也会在首个 await 之前冻结主进程事件循环最多 10 秒。
 * 这里以源码契约断言启动期运行时探测模块不含同步子进程调用，并锁定 shell-env.ts
 * 的异步执行参数（shell 参数、timeout、最小环境变量）与旧实现保持一致。
 */

import { describe, expect, test } from 'bun:test'
import { readAppFile } from '../../test-support/read-app-file'

/** 启动期运行时探测链路（P0-5）：不得使用同步子进程 API */
const STARTUP_PROBE_MODULES = [
  'src/main/lib/shell-env.ts',
  'src/main/lib/windows-env.ts',
  'src/main/lib/bun-finder.ts',
  'src/main/lib/node-detector.ts',
  'src/main/lib/git-detector.ts',
  'src/main/lib/git-bash-detector.ts',
  'src/main/lib/flash-sh-detector.ts',
  'src/main/lib/wsl-detector.ts',
  'src/main/lib/runtime-init.ts',
] as const

/** 同步子进程调用（`execSync(` / `spawnSync(` / `execFileSync(`） */
const SYNC_SUBPROCESS_CALL = /\b(?:execSync|spawnSync|execFileSync)\s*\(/
/** 直接导入 child_process（同步 API 的来源；异步命令统一走 ./async-command） */
const CHILD_PROCESS_IMPORT = /from\s+['"](?:node:)?child_process['"]/

describe('登录 Shell 环境探测异步化（P0-5 B-1）', () => {
  test('Given 启动期运行时探测模块 When 检查 Then 不存在同步子进程调用与 child_process 导入', () => {
    for (const file of STARTUP_PROBE_MODULES) {
      const source = readAppFile(file)
      expect(source, `${file} 不应调用同步子进程 API`).not.toMatch(SYNC_SUBPROCESS_CALL)
      expect(source, `${file} 不应直接导入 child_process`).not.toMatch(CHILD_PROCESS_IMPORT)
    }
  })

  test('Given macOS 打包分支的登录 Shell 探测 When 检查 Then 通过 execFileAsync 异步执行并保留原参数与环境', () => {
    const source = readAppFile('src/main/lib/shell-env.ts')

    expect(source).toContain("import { execFileAsync } from './async-command'")
    // 原命令 `${shell} -l -i -c 'echo __PROMA_ENV_START__ && env'` 改为参数数组，语义等价
    expect(source).toContain("await execFileAsync(shell, ['-l', '-i', '-c', command], {")
    expect(source).toContain('timeout: 10000')
    expect(source).toContain("APPLE_SUPPRESS_DEVELOPER_TOOL_POPUP: '1'")
    expect(source).toContain("GIT_TERMINAL_PROMPT: '0'")
    expect(source).toContain("TERM: 'xterm-256color'")
    expect(source).toContain('HOME: process.env.HOME')
    expect(source).toContain('USER: process.env.USER')
    expect(source).toContain('SHELL: shell')
  })
})
