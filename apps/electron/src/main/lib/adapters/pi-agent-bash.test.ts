/**
 * 内核本地 Shell 适配回归（迁移自旧 Pi Bash/WSL 测试）。
 *
 * 旧 Pi SDK 的 WSL 参数拼装与默认超时 helper 已移除；对应行为现由
 * @proma/agent-kernel 的 LocalWorkspaceBackend 统一提供，这里验证等价契约。
 */
import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { DEFAULT_SHELL_TIMEOUT_MS, LocalWorkspaceBackend } from '@proma/agent-kernel'
import type { LocalWorkspaceBackendOptions } from '@proma/agent-kernel'

class FakeChild extends EventEmitter {
  stdout = new EventEmitter()
  stderr = new EventEmitter()
  killed = false
  kill(): boolean {
    this.killed = true
    return true
  }
}

function createBackend(options: LocalWorkspaceBackendOptions): {
  backend: LocalWorkspaceBackend
  calls: Array<{ command: string; args: string[] }>
  finish: (stdout?: string, code?: number) => void
} {
  const calls: Array<{ command: string; args: string[] }> = []
  let current: FakeChild | undefined
  const backend = new LocalWorkspaceBackend({
    cwd: process.platform === 'win32' ? 'C:\\workspace' : '/workspace',
    ...options,
    spawn: (command, args) => {
      calls.push({ command, args: [...args] })
      current = new FakeChild()
      return current
    },
    spawnSync: () => ({ status: 1 }),
  })
  return {
    backend,
    calls,
    finish(stdout = 'ok\n', code = 0) {
      current?.stdout.emit('data', Buffer.from(stdout))
      current?.emit('close', code)
    },
  }
}

describe('内核 WSL Bash 参数', () => {
  test('Given WSL shell 配置 When execShell Then 注入发行版与 Linux 工作目录', async () => {
    const handle = createBackend({
      shell: {
        kind: 'wsl',
        executable: 'wsl.exe',
        args: ['--distribution', 'Ubuntu-24.04', '--cd', '/mnt/c/Users/alice/Workspace/project', '--exec', 'bash', '-lc'],
      },
    })
    const pending = handle.backend.execShell({ command: 'pwd', flavor: 'bash' })
    handle.finish('/mnt/c/Users/alice/Workspace/project\n')
    const result = await pending
    expect(result.exitCode).toBe(0)
    expect(handle.calls[0]?.command).toBe('wsl.exe')
    expect(handle.calls[0]?.args).toEqual([
      '--distribution', 'Ubuntu-24.04',
      '--cd', '/mnt/c/Users/alice/Workspace/project',
      '--exec', 'bash', '-lc', 'pwd',
    ])
  })

  test('Given 非 WSL shell When execShell Then 保持各自可执行文件与参数', async () => {
    const handle = createBackend({ shell: { kind: 'posix', executable: '/bin/sh', args: ['-c'] } })
    const pending = handle.backend.execShell({ command: 'echo hi' })
    handle.finish('hi\n')
    await pending
    expect(handle.calls[0]?.command).toBe('/bin/sh')
    expect(handle.calls[0]?.args).toEqual(['-c', 'echo hi'])
  })
})

describe('内核 Bash 默认超时', () => {
  test('Given 未显式传 timeoutMs When 读取常量 Then 默认上限为 300 秒', () => {
    expect(DEFAULT_SHELL_TIMEOUT_MS).toBe(300_000)
  })

  test('Given 显式 timeoutMs When execShell Then 超时映射为 timedOut 且退出码 124', async () => {
    const handle = createBackend({ shell: { kind: 'posix', executable: '/bin/sh', args: ['-c'] } })
    const pending = handle.backend.execShell({ command: 'sleep 10', timeoutMs: 10 })
    const result = await pending
    expect(result.timedOut).toBe(true)
    expect(result.exitCode).toBe(124)
    expect(result.aborted).toBe(false)
  })
})
