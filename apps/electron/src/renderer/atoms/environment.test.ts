import { describe, expect, test } from 'bun:test'
import { createStore } from 'jotai'
import type {
  FlashShStatus,
  GitBashStatus,
  RuntimeStatus,
  ShellEnvironmentStatus,
  WslStatus,
} from '@proma/shared'
import { isShellEnvironmentOkAtom, runtimeStatusAtom } from './environment'

const flashSh: FlashShStatus = {
  available: true,
  path: 'C:\\Proma\\resources\\flash-sh\\flash-sh.exe',
  version: '1.2.3',
  error: null,
}

const unavailableFlashSh: FlashShStatus = {
  available: false,
  path: null,
  version: null,
  error: '内置 flash-sh 不存在',
}

const unavailableGitBash: GitBashStatus = {
  available: false,
  path: null,
  version: null,
  error: '未找到 Git Bash',
}

const unavailableWsl: WslStatus = {
  available: false,
  version: null,
  defaultDistro: null,
  distros: [],
  error: '未安装 WSL',
}

function runtimeWithShell(shell: ShellEnvironmentStatus): RuntimeStatus {
  return {
    node: { available: false, version: null, path: null, error: null },
    bun: { available: false, path: null, version: null, source: null, error: null },
    git: { available: false, version: null, path: null, error: null },
    shell,
    envLoaded: false,
    initializedAt: 0,
  }
}

describe('Windows Shell 环境可用性 Atom', () => {
  test('Given 仅内置 flash-sh 可用 When 读取可用性 Then Shell 环境判为可用', () => {
    const store = createStore()
    store.set(
      runtimeStatusAtom,
      runtimeWithShell({
        flashSh,
        gitBash: unavailableGitBash,
        wsl: unavailableWsl,
        recommended: 'flash-sh',
      }),
    )

    expect(store.get(isShellEnvironmentOkAtom)).toBe(true)
  })

  test('Given 三种 Shell 均不可用 When 读取可用性 Then Shell 环境判为不可用', () => {
    const store = createStore()
    store.set(
      runtimeStatusAtom,
      runtimeWithShell({
        flashSh: unavailableFlashSh,
        gitBash: unavailableGitBash,
        wsl: unavailableWsl,
        recommended: null,
      }),
    )

    expect(store.get(isShellEnvironmentOkAtom)).toBe(false)
  })

  test('Given 非 Windows 平台没有 shell 状态 When 读取可用性 Then 不设门槛', () => {
    const store = createStore()
    const runtime: RuntimeStatus = {
      node: { available: false, version: null, path: null, error: null },
      bun: { available: false, path: null, version: null, source: null, error: null },
      git: { available: false, version: null, path: null, error: null },
      envLoaded: false,
      initializedAt: 0,
    }
    store.set(runtimeStatusAtom, runtime)

    expect(store.get(isShellEnvironmentOkAtom)).toBe(true)
  })
})