import { describe, expect, test } from 'bun:test'
import { quoteRemotePathPreservingHome, sshSessionManager } from './ssh-session-manager'

describe('SSH 后台任务路径与参数校验', () => {
  test('日志路径保留 $HOME/~ 展开，其余字符单引号转义防注入', () => {
    expect(quoteRemotePathPreservingHome('$HOME/.proma/logs/a.log')).toBe('"$HOME"/\'.proma/logs/a.log\'')
    expect(quoteRemotePathPreservingHome('~/logs/b.log')).toBe('"$HOME"/\'logs/b.log\'')
    expect(quoteRemotePathPreservingHome('/tmp/$(touch pwn)')).toBe('\'/tmp/$(touch pwn)\'')
    expect(quoteRemotePathPreservingHome('/tmp/a b`id`.log')).toBe('\'/tmp/a b`id`.log\'')
  })

  test('非法 jobId 与含换行日志路径在建立连接前即拒绝', async () => {
    const target = { host: '192.0.2.1', remotePath: '/srv' }
    await expect(
      sshSessionManager.bgStart(target, { cmd: 'echo ok', jobId: 'bad id;rm' }),
    ).rejects.toThrow('jobId')
    await expect(
      sshSessionManager.bgStart(target, { cmd: 'echo ok', jobId: 'ok-1', logPath: '/tmp/a\nb' }),
    ).rejects.toThrow('日志路径')
  })
})
