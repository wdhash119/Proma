import { describe, expect, test } from 'bun:test'
import { buildPortForwardSshArgs, SshPortForwardManager } from './ssh-port-forward-manager'

describe('SshPortForwardManager', () => {
  test('buildPortForwardSshArgs 应将 -N 与 -L 放在 destination 之前', () => {
    const args = buildPortForwardSshArgs({
      target: { hostAlias: 'gpu-dev', host: '10.0.0.8', port: 2222 },
      localHost: '127.0.0.1',
      localPort: 8000,
      remoteHost: '127.0.0.1',
      remotePort: 8000,
    })
    expect(args[args.length - 1]).toBe('gpu-dev')
    expect(args).toContain('-N')
    expect(args).toContain('ExitOnForwardFailure=yes')
    const lIdx = args.indexOf('-L')
    expect(lIdx).toBeGreaterThan(-1)
    expect(args[lIdx + 1]).toBe('127.0.0.1:8000:127.0.0.1:8000')
  })

  test('非法端口或绑定地址应抛出校验错误', async () => {
    const mgr = new SshPortForwardManager()
    await expect(
      mgr.startForward({
        target: { host: '10.0.0.8', remotePath: '/srv' },
        localPort: 0,
        remotePort: 8000,
      }),
    ).rejects.toThrow('本地端口')

    await expect(
      mgr.startForward({
        target: { host: '10.0.0.8', remotePath: '/srv' },
        localPort: 8080,
        remotePort: 99999,
      }),
    ).rejects.toThrow('远端端口')

    await expect(
      mgr.startForward({
        target: { host: '10.0.0.8', remotePath: '/srv' },
        localPort: 8080,
        remotePort: 8080,
        localHost: '-evil',
      }),
    ).rejects.toThrow('本地监听地址')
  })

  test('本地监听地址仅允许回环，拒绝 0.0.0.0 等局域网暴露地址', async () => {
    const mgr = new SshPortForwardManager()
    await expect(
      mgr.startForward({
        target: { host: '10.0.0.8', remotePath: '/srv' },
        localPort: 8080,
        remotePort: 8080,
        localHost: '0.0.0.0',
      }),
    ).rejects.toThrow('仅允许 127.0.0.1 或 localhost')

    await expect(
      mgr.startForward({
        target: { host: '10.0.0.8', remotePath: '/srv' },
        localPort: 8080,
        remotePort: 8080,
        localHost: '192.168.1.10',
      }),
    ).rejects.toThrow('仅允许 127.0.0.1 或 localhost')
  })
})
