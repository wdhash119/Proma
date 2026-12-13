import { describe, expect, test } from 'bun:test'
import {
  buildSshBaseArgs,
  buildSshDestination,
  formatSshDisplayLabel,
  inferProjectNameFromRemotePath,
  normalizeRemotePath,
  normalizeSshProjectTarget,
  parseSshConfigContent,
  quotePosixShellArg,
  quoteRemotePathForShell,
} from './ssh-config-parser'

describe('parseSshConfigContent', () => {
  test('应提取具体的 Host 别名并忽略通配符与 Match 块', () => {
    const content = `
# 全局默认配置
Host *
  ServerAliveInterval 60
  User default-user

Host dev-gpu
  HostName 10.0.1.20
  User ubuntu
  Port 2222
  IdentityFile ~/.ssh/id_ed25519_gpu
  ProxyJump bastion

Host staging prod
  HostName 10.0.2.30
  User=deploy

Match host *.internal
  User ignored
`
    const entries = parseSshConfigContent(content)
    expect(entries).toEqual([
      {
        alias: 'dev-gpu',
        hostName: '10.0.1.20',
        user: 'ubuntu',
        port: 2222,
        identityFile: '~/.ssh/id_ed25519_gpu',
        proxyJump: 'bastion',
      },
      {
        alias: 'staging',
        hostName: '10.0.2.30',
        user: 'deploy',
      },
      {
        alias: 'prod',
        hostName: '10.0.2.30',
        user: 'deploy',
      },
    ])
  })
})

describe('normalizeSshProjectTarget 与安全校验', () => {
  test('应规范化合法的 SSH 目标并移除路径末尾斜杠', () => {
    const normalized = normalizeSshProjectTarget({
      hostAlias: ' dev-box ',
      host: '192.168.1.50',
      port: 2200,
      username: 'dev',
      identityFile: ' ~/.ssh/id_ed25519 ',
      proxyJump: 'jump.internal',
      remotePath: '/home/dev/proma///',
    })

    expect(normalized).toEqual({
      hostAlias: 'dev-box',
      host: '192.168.1.50',
      port: 2200,
      username: 'dev',
      identityFile: '~/.ssh/id_ed25519',
      proxyJump: 'jump.internal',
      remotePath: '/home/dev/proma',
    })
  })

  test('应拒绝以 "-" 开头的参数注入与非法端口/路径', () => {
    expect(() =>
      normalizeSshProjectTarget({
        host: '-oProxyCommand=id',
        remotePath: '/tmp/app',
      }),
    ).toThrow('不能以 "-" 开头')

    expect(() =>
      normalizeSshProjectTarget({
        host: '10.0.0.1',
        port: 70000,
        remotePath: '/tmp/app',
      }),
    ).toThrow('SSH 端口必须为 1 到 65535 之间的整数')

    expect(() =>
      normalizeSshProjectTarget({
        host: '10.0.0.1',
        remotePath: 'relative/path',
      }),
    ).toThrow('远端项目路径必须以 "/" 或 "~/" 开头')
  })

  test('normalizeRemotePath 应保留根目录 "/" 与家目录 "~"', () => {
    expect(normalizeRemotePath('/')).toBe('/')
    expect(normalizeRemotePath('~')).toBe('~')
    expect(normalizeRemotePath('~/work/demo/')).toBe('~/work/demo')
  })
})

describe('OpenSSH 参数与 Shell 转义构造', () => {
  test('应正确构造非交互 BatchMode 与交互 TTY 参数', () => {
    const batchArgs = buildSshBaseArgs(
      {
        host: '10.0.0.5',
        port: 2222,
        username: 'ubuntu',
        identityFile: '~/.ssh/id_ed25519',
        proxyJump: 'bastion',
      },
      { useControlMaster: false, batchMode: true },
    )

    expect(batchArgs).toContain('BatchMode=yes')
    expect(batchArgs).toContain('-p')
    expect(batchArgs).toContain('2222')
    expect(batchArgs).toContain('-i')
    expect(batchArgs).toContain('~/.ssh/id_ed25519')
    expect(batchArgs).toContain('-J')
    expect(batchArgs).toContain('bastion')
    expect(batchArgs.slice(-2)).toEqual(['--', 'ubuntu@10.0.0.5'])

    const ttyArgs = buildSshBaseArgs(
      { hostAlias: 'dev-gpu', host: '10.0.0.5' },
      { useControlMaster: false, batchMode: false, allocateTty: true },
    )
    expect(ttyArgs[0]).toBe('-t')
    expect(ttyArgs).not.toContain('BatchMode=yes')
    expect(ttyArgs.slice(-2)).toEqual(['--', 'dev-gpu'])
  })

  test('应安全转义包含单引号与空格的远端路径', () => {
    expect(quotePosixShellArg("a'b c")).toBe("'a'\\''b c'")
    expect(quoteRemotePathForShell('~')).toBe('"$HOME"')
    expect(quoteRemotePathForShell("~/my 'app")).toBe(`"$HOME"/'my '\\''app'`)
    expect(quoteRemotePathForShell('/srv/my app')).toBe("'/srv/my app'")
  })

  test('应正确格式化展示标签与推断默认项目名', () => {
    expect(
      buildSshDestination({ hostAlias: 'dev-gpu', host: '10.0.0.1', username: 'ubuntu' }),
    ).toBe('ubuntu@dev-gpu')

    expect(
      formatSshDisplayLabel({
        host: '10.0.0.8',
        port: 2222,
        username: 'dev',
        remotePath: '/srv/proma',
      }),
    ).toBe('dev@10.0.0.8:2222:/srv/proma')

    expect(inferProjectNameFromRemotePath('/home/dev/my-service/', '10.0.0.8')).toBe('my-service')
    expect(inferProjectNameFromRemotePath('~', 'gpu-box')).toBe('gpu-box')
  })
})
