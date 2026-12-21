import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import type {
  FlashShStatus,
  GitBashStatus,
  RuntimeStatus,
  ShellEnvironmentStatus,
  WslStatus,
} from '@proma/shared'
import { buildAgentRuntimeEnv, mergeRuntimeEnv } from './agent-runtime-env'
import { getFlashShShimDir } from './config-paths'

const SHIM_DIR = 'C:\\Users\\test\\AppData\\Roaming\\Proma\\bin\\flash-sh-shims'

function runtimeStatus(shell: ShellEnvironmentStatus): RuntimeStatus {
  return { shell } as RuntimeStatus
}

const flashSh: FlashShStatus = {
  available: true,
  path: 'C:\\Proma\\resources\\flash-sh\\flash-sh.exe',
  version: '1.2.3',
  error: null,
}

const gitBash: GitBashStatus = {
  available: true,
  path: 'C:\\Program Files\\Git\\bin\\bash.exe',
  version: '5.2.37',
  error: null,
}

const wsl: WslStatus = {
  available: true,
  version: 2,
  defaultDistro: 'Ubuntu-24.04',
  distros: ['Ubuntu-24.04'],
  error: null,
}

const unavailableFlashSh: FlashShStatus = {
  available: false,
  path: null,
  version: null,
  error: '内置 flash-sh 不存在',
}

/** 三种 Shell 均可用时的运行时状态。 */
const allShells = runtimeStatus({ flashSh, gitBash, wsl, recommended: 'flash-sh' })

const baseProcessEnv = { PATH: 'C:\\Windows\\System32' }

describe('Agent Windows Shell 运行环境', () => {
  test('Given 三种 Shell 均可用 When 使用默认策略 Then 使用 flash-sh 并把 shim 目录前置到 PATH', () => {
    const result = buildAgentRuntimeEnv({
      bundledCliPath: '',
      platform: 'win32',
      pathDelimiter: ';',
      flashShShimDir: SHIM_DIR,
      processEnv: baseProcessEnv,
      runtimeStatus: allShells,
    })

    expect(result).toMatchObject({
      shellKind: 'flash-sh',
      shellPath: flashSh.path,
      env: {
        PROMA_WINDOWS_SHELL: 'flash-sh',
        PATH: `${SHIM_DIR};C:\\Windows\\System32`,
      },
    })
    // flash-sh 只靠 shellPath 与 PROMA_WINDOWS_SHELL 传递，不写 SHELL。
    expect(result.env.SHELL).toBeUndefined()
  })

  test('Given 内置 CLI 与 flash-sh 同时存在 When 构建环境 Then flash-sh shim 目录排在 PATH 最前', () => {
    const result = buildAgentRuntimeEnv({
      bundledCliPath: 'C:\\Proma\\bin\\proma.exe',
      platform: 'win32',
      pathDelimiter: ';',
      flashShShimDir: SHIM_DIR,
      processEnv: baseProcessEnv,
      runtimeStatus: allShells,
    })

    expect(result.env.PROMA_CLI).toBe('C:\\Proma\\bin\\proma.exe')
    expect(result.env.PATH).toBe(`${SHIM_DIR};C:\\Proma\\bin;C:\\Windows\\System32`)
  })

  test('Given 未显式传入 shim 目录 When flash-sh 模式 Then 使用 config-paths 统一入口作为 PATH 前置', () => {
    const result = buildAgentRuntimeEnv({
      bundledCliPath: '',
      platform: 'win32',
      pathDelimiter: ';',
      processEnv: baseProcessEnv,
      runtimeStatus: allShells,
    })

    const shimDir = getFlashShShimDir()
    expect(shimDir.endsWith(join('bin', 'flash-sh-shims'))).toBe(true)
    expect(result.env.PATH).toBe(`${shimDir};C:\\Windows\\System32`)
  })

  test('Given 用户显式选择 Git Bash When 三种 Shell 均可用 Then 使用 Git Bash 且不注入 flash-sh shim', () => {
    const result = buildAgentRuntimeEnv({
      bundledCliPath: '',
      platform: 'win32',
      pathDelimiter: ';',
      processEnv: baseProcessEnv,
      runtimeStatus: allShells,
      windowsShellPreference: 'git-bash',
    })

    expect(result).toMatchObject({
      shellKind: 'git-bash',
      shellPath: gitBash.path,
      env: {
        PROMA_WINDOWS_SHELL: 'git-bash',
        SHELL: gitBash.path,
        PATH: 'C:\\Windows\\System32',
      },
    })
  })

  test('Given 用户显式选择 WSL When 三种 Shell 均可用 Then 使用 WSL', () => {
    const result = buildAgentRuntimeEnv({
      bundledCliPath: '',
      platform: 'win32',
      pathDelimiter: ';',
      processEnv: baseProcessEnv,
      runtimeStatus: allShells,
      windowsShellPreference: 'wsl',
    })

    expect(result).toMatchObject({
      shellKind: 'wsl',
      wslCommand: 'wsl.exe',
      wslDistro: 'Ubuntu-24.04',
      env: {
        PROMA_WINDOWS_SHELL: 'wsl',
        PROMA_WSL_DISTRO: 'Ubuntu-24.04',
      },
    })
    // SHELL=wsl.exe 语义不正确，不应写入。
    expect(result.env.SHELL).toBeUndefined()
  })

  test('Given 内置 flash-sh 不可用 When 使用默认策略 Then 回退到 Git Bash', () => {
    const result = buildAgentRuntimeEnv({
      bundledCliPath: '',
      platform: 'win32',
      pathDelimiter: ';',
      processEnv: baseProcessEnv,
      runtimeStatus: runtimeStatus({
        flashSh: unavailableFlashSh,
        gitBash,
        wsl,
        recommended: 'git-bash',
      }),
    })

    expect(result.shellKind).toBe('git-bash')
    expect(result.shellPath).toBe(gitBash.path ?? '')
    expect(result.env.PATH).toBe('C:\\Windows\\System32')
  })

  test('Given WSL 首选项不可用 When 仍按原回退顺序 Then 回退到 Git Bash', () => {
    const result = buildAgentRuntimeEnv({
      bundledCliPath: '',
      platform: 'win32',
      pathDelimiter: ';',
      processEnv: baseProcessEnv,
      windowsShellPreference: 'wsl',
      runtimeStatus: runtimeStatus({
        flashSh,
        gitBash,
        wsl: { ...wsl, available: false, version: null, defaultDistro: null, distros: [], error: '未安装' },
        recommended: 'flash-sh',
      }),
    })

    expect(result.shellKind).toBe('git-bash')
    expect(result.shellPath).toBe(gitBash.path ?? '')
  })

  test('Given 非 Windows 平台 When 构建环境 Then 不注入 Windows Shell 字段', () => {
    const result = buildAgentRuntimeEnv({
      bundledCliPath: '',
      platform: 'darwin',
      processEnv: { PATH: '/usr/bin' },
      runtimeStatus: allShells,
    })

    expect(result.shellKind).toBeUndefined()
    expect(result.env.PROMA_WINDOWS_SHELL).toBeUndefined()
  })

  test('Given Windows Path 大小写不同 When 合并运行环境 Then 仅保留覆盖后的 PATH', () => {
    const result = mergeRuntimeEnv(
      { Path: 'C:\\Windows\\System32' },
      { PATH: 'C:\\Proma;C:\\Windows\\System32' },
    )

    expect(result).toEqual({ PATH: 'C:\\Proma;C:\\Windows\\System32' })
  })
})