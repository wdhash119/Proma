import { describe, expect, test } from 'bun:test'
import type {
  FlashShStatus,
  GitBashStatus,
  ShellEnvironmentStatus,
  WslStatus,
} from '@proma/shared'
import { isWindowsShellAvailable, selectWindowsShell } from './windows-shell-selection'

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

function shellStatus(parts: {
  flashSh?: FlashShStatus
  gitBash?: GitBashStatus
  wsl?: WslStatus
}): Pick<ShellEnvironmentStatus, 'flashSh' | 'gitBash' | 'wsl'> {
  return {
    flashSh: parts.flashSh ?? flashSh,
    gitBash: parts.gitBash ?? gitBash,
    wsl: parts.wsl ?? wsl,
  }
}

describe('Windows Agent Shell 选择策略', () => {
  test('Given 三种 Shell 均可用 When 使用默认偏好 Then 优先使用内置 flash-sh', () => {
    expect(selectWindowsShell(shellStatus({}))).toBe('flash-sh')
    expect(selectWindowsShell(shellStatus({}), 'auto')).toBe('flash-sh')
  })

  test('Given 用户显式选择 flash-sh When flash-sh 可用 Then 使用 flash-sh', () => {
    expect(selectWindowsShell(shellStatus({}), 'flash-sh')).toBe('flash-sh')
  })

  test('Given 内置 flash-sh 不可用 When 使用默认偏好 Then 回退到 Git Bash', () => {
    expect(selectWindowsShell(shellStatus({ flashSh: unavailableFlashSh }), 'auto')).toBe('git-bash')
  })

  test('Given flash-sh 与 Git Bash 均不可用 When 使用默认偏好 Then 回退到 WSL', () => {
    expect(
      selectWindowsShell(
        shellStatus({ flashSh: unavailableFlashSh, gitBash: unavailableGitBash }),
        'auto',
      ),
    ).toBe('wsl')
  })

  test('Given 三种 Shell 均不可用 When 使用默认偏好 Then 返回 null', () => {
    expect(
      selectWindowsShell(
        shellStatus({
          flashSh: unavailableFlashSh,
          gitBash: unavailableGitBash,
          wsl: unavailableWsl,
        }),
        'auto',
      ),
    ).toBeNull()
  })

  test('Given 用户显式选择 Git Bash When Git Bash 不可用但 WSL 可用 Then 按原顺序回退到 WSL', () => {
    expect(
      selectWindowsShell(
        shellStatus({ flashSh: unavailableFlashSh, gitBash: unavailableGitBash }),
        'git-bash',
      ),
    ).toBe('wsl')
  })

  test('Given 用户显式选择 Git Bash When Git Bash 与 WSL 均不可用但 flash-sh 可用 Then 回退到 flash-sh', () => {
    expect(
      selectWindowsShell(
        shellStatus({ gitBash: unavailableGitBash, wsl: unavailableWsl }),
        'git-bash',
      ),
    ).toBe('flash-sh')
  })

  test('Given 用户显式选择 WSL When WSL 不可用但 Git Bash 可用 Then 回退到 Git Bash', () => {
    expect(
      selectWindowsShell(shellStatus({ flashSh: unavailableFlashSh, wsl: unavailableWsl }), 'wsl'),
    ).toBe('git-bash')
  })

  test('Given flash-sh 标记可用但缺少路径 When 判断可用性 Then 视为不可用', () => {
    const broken: FlashShStatus = { available: true, path: null, version: null, error: null }
    expect(isWindowsShellAvailable({ flashSh: broken }, 'flash-sh')).toBe(false)
    expect(selectWindowsShell({ flashSh: broken }, 'flash-sh')).toBeNull()
  })
})