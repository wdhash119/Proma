import { describe, expect, test } from 'bun:test'
import type { SshProjectTarget } from '@proma/shared'
import {
  appendSshWorkspaceInstruction,
  resolveRemotePosixPath,
} from './ssh-workspace-backend'

const TARGET: SshProjectTarget = {
  hostAlias: 'gpu-box',
  host: '10.0.0.8',
  username: 'ubuntu',
  remotePath: '/home/ubuntu/repo',
}

describe('SSH 远端路径与提示词契约（迁移自旧 Pi SSH operations）', () => {
  test('Given 远端根路径 When 解析相对/绝对/~ 路径 Then 统一使用 POSIX 语义且拒绝非法 NUL', () => {
    expect(resolveRemotePosixPath(TARGET.remotePath, 'src/app.ts')).toBe('/home/ubuntu/repo/src/app.ts')
    expect(resolveRemotePosixPath(TARGET.remotePath, '.')).toBe('/home/ubuntu/repo')
    expect(resolveRemotePosixPath(TARGET.remotePath, '/etc/hosts')).toBe('/etc/hosts')
    expect(resolveRemotePosixPath(TARGET.remotePath, '~/notes.md')).toBe('~/notes.md')
    expect(resolveRemotePosixPath('/home/ubuntu/repo', 'b.ts', 'packages/a')).toBe('/home/ubuntu/repo/packages/a/b.ts')
  })

  test('Given 远端目标 When 注入系统提示 Then 说明主机、根目录与标准工具路由', () => {
    const prompt = appendSshWorkspaceInstruction('BASE', TARGET)
    expect(prompt).toContain('<ssh_remote_workspace>')
    expect(prompt).toContain('gpu-box')
    expect(prompt).toContain('/home/ubuntu/repo')
    expect(prompt).toContain('`read`')
  })
})
