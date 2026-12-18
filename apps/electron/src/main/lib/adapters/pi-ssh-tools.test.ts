import { describe, expect, it } from 'bun:test'
import type { SshProjectTarget } from '@proma/shared'
import { buildSshWorkspaceTools, resolveRemoteToolPath } from './pi-ssh-tools'

describe('resolveRemoteToolPath', () => {
  it('省略或传点号时应返回规范化后的远端项目根路径', () => {
    expect(resolveRemoteToolPath('/srv/app/', undefined)).toBe('/srv/app')
    expect(resolveRemoteToolPath('/srv/app/', '.')).toBe('/srv/app')
    expect(resolveRemoteToolPath('~/workspace/', '')).toBe('~/workspace')
  })

  it('相对路径应拼接到远端项目根下，绝对与家目录路径应原样保留', () => {
    expect(resolveRemoteToolPath('/srv/app', 'src/index.ts')).toBe('/srv/app/src/index.ts')
    expect(resolveRemoteToolPath('/srv/app', './docs/README.md')).toBe('/srv/app/docs/README.md')
    expect(resolveRemoteToolPath('/srv/app', '/etc/nginx/nginx.conf')).toBe('/etc/nginx/nginx.conf')
    expect(resolveRemoteToolPath('/srv/app', '~/.bashrc')).toBe('~/.bashrc')
  })

  it('包含非法控制字符时应抛出错误', () => {
    expect(() => resolveRemoteToolPath('/srv/app', 'a\nb')).toThrow('非法控制字符')
  })
})

describe('buildSshWorkspaceTools', () => {
  const fakeSdk = {
    defineTool: <T>(def: T) => def,
  } as unknown as typeof import('@earendil-works/pi-coding-agent')

  it('非 SSH 工作区不应注入任何远端工具', () => {
    const tools = buildSshWorkspaceTools(fakeSdk, {})
    expect(tools).toEqual([])
  })

  it('SSH 工作区应注入标准远端工具、后台任务工具与端口转发工具', () => {
    const target: SshProjectTarget = {
      host: '10.0.0.88',
      username: 'ubuntu',
      remotePath: '/srv/demo',
    }
    const tools = buildSshWorkspaceTools(fakeSdk, { targetOverride: target })
    expect(tools.map((t) => t.name)).toEqual([
      'ssh_exec',
      'ssh_list_dir',
      'ssh_read_file',
      'ssh_write_file',
      'RemoteBgStart',
      'RemoteBgList',
      'RemoteBgStatus',
      'RemoteBgLogs',
      'RemoteBgStop',
      'RemotePortForwardStart',
      'RemotePortForwardList',
      'RemotePortForwardStop',
    ])
  })
})
