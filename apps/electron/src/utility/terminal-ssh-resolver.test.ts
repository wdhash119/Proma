import { describe, expect, it } from 'bun:test'
import type { SshProjectTarget } from '@proma/shared'
import { resolveSshTerminalCommand } from './terminal-ssh-resolver'

describe('resolveSshTerminalCommand', () => {
  const baseTarget: SshProjectTarget = {
    host: '10.0.0.42',
    port: 2222,
    username: 'dev',
    remotePath: '/srv/my app',
    identityFile: '~/.ssh/id_ed25519',
  }

  it('在 POSIX 平台下应解析为 ssh 且携带交互式 TTY 参数与安全转义目录', () => {
    const launch = resolveSshTerminalCommand(baseTarget, undefined, 'darwin')

    expect(launch.file).toBe('ssh')
    expect(launch.title).toBe('SSH · 10.0.0.42')
    expect(launch.remoteCwd).toBe('/srv/my app')
    expect(launch.args).toContain('-t')
    expect(launch.args).toContain('-p')
    expect(launch.args).toContain('2222')
    expect(launch.args).toContain('dev@10.0.0.42')
    expect(launch.args).not.toContain('BatchMode=yes')
    expect(launch.args.at(-1)).toBe("cd '/srv/my app' 2>/dev/null; exec \"${SHELL:-/bin/sh}\" -l")
  })

  it('在 Windows 平台下应解析为 ssh.exe 并优先展示 hostAlias', () => {
    const aliasTarget: SshProjectTarget = {
      host: 'prod-box',
      hostAlias: 'prod-box',
      remotePath: '~/workspace/api',
    }
    const launch = resolveSshTerminalCommand(aliasTarget, '~/workspace/api/src', 'win32')

    expect(launch.file).toBe('ssh.exe')
    expect(launch.title).toBe('SSH · prod-box')
    expect(launch.remoteCwd).toBe('~/workspace/api/src')
    expect(launch.args).toContain('prod-box')
    expect(launch.args.at(-1)).toBe('cd "$HOME"/\'workspace/api/src\' 2>/dev/null; exec "${SHELL:-/bin/sh}" -l')
  })

  it('未传 remoteCwd 且 remotePath 为空时应安全回退到 ~', () => {
    const minimalTarget: SshProjectTarget = {
      host: 'example.internal',
      remotePath: '   ',
    }
    const launch = resolveSshTerminalCommand(minimalTarget, undefined, 'linux')

    expect(launch.remoteCwd).toBe('~')
    expect(launch.args.at(-1)).toBe('cd "$HOME" 2>/dev/null; exec "${SHELL:-/bin/sh}" -l')
  })
})
