import { describe, expect, test } from 'bun:test'
import {
  SshWorkspaceBackend,
  resolveRemotePosixPath,
  type SshBackendManager,
} from './ssh-workspace-backend'
import type { SshProjectTarget } from '@proma/shared'

const target: SshProjectTarget = {
  host: 'example.com',
  username: 'dev',
  remotePath: '/home/dev/app',
}

function createFakeManager(overrides: Partial<Record<keyof SshBackendManager, (...args: unknown[]) => unknown>> = {}) {
  const calls: Array<{ method: string; args: unknown[] }> = []
  const record = (method: string, args: unknown[]) => { calls.push({ method, args }) }
  const manager = {
    async stat(_target: unknown, remotePath: string) {
      record('stat', [remotePath])
      if (overrides.stat) return await overrides.stat(remotePath)
      return { exists: true, is_dir: false, is_file: true, is_symlink: false, size: 5, mtime_ms: 123, mode: 0o644 }
    },
    async readFileBuffer(_target: unknown, remotePath: string, maxBytes?: number) {
      record('readFileBuffer', [remotePath, maxBytes])
      if (overrides.readFileBuffer) return await overrides.readFileBuffer(remotePath)
      return Buffer.from('hello', 'utf-8')
    },
    async writeFileText(_target: unknown, remotePath: string, content: string) {
      record('writeFileText', [remotePath, content])
      if (overrides.writeFileText) return await overrides.writeFileText(remotePath, content)
      return undefined
    },
    async mkdir(_target: unknown, remotePath: string) {
      record('mkdir', [remotePath])
      if (overrides.mkdir) return await overrides.mkdir(remotePath)
      return remotePath
    },
    async listDirectory(_target: unknown, remotePath: string) {
      record('listDirectory', [remotePath])
      if (overrides.listDirectory) return await overrides.listDirectory(remotePath)
      return {
        currentPath: remotePath,
        parentPath: '/home/dev',
        entries: [
          { name: 'b.ts', path: `${remotePath}/b.ts`, isDirectory: false },
          { name: 'a', path: `${remotePath}/a`, isDirectory: true },
        ],
      }
    },
    async grep(_target: unknown, options: unknown, signal?: AbortSignal) {
      record('grep', [options, signal])
      if (overrides.grep) return await overrides.grep(options, signal)
      return {
        matches: [{ path: '/home/dev/app/a.ts', line: 2, column: 1, text: 'const a = 1' }],
        files_searched: 1,
        truncated: false,
      }
    },
    async find(_target: unknown, options: unknown, signal?: AbortSignal) {
      record('find', [options, signal])
      if (overrides.find) return await overrides.find(options, signal)
      return {
        entries: [{ path: '/home/dev/app/a.ts', rel_path: 'a.ts', is_dir: false, size: 10, mtime_ms: null }],
        truncated: false,
      }
    },
    async execStream(_target: unknown, command: string, options: {
      cwd?: string
      timeoutMs?: number
      signal?: AbortSignal
      onData?: (chunk: Buffer) => void
    }) {
      record('execStream', [command, options])
      if (overrides.execStream) return await overrides.execStream(command, options)
      options.onData?.(Buffer.from('hello-from-ssh'))
      return { exitCode: 0, timedOut: false, cancelled: false, stdout: 'hello-from-ssh\n', stderr: '' }
    },
  }
  return { manager: manager as unknown as SshBackendManager, calls }
}

describe('SshWorkspaceBackend 路径解析', () => {
  test('Given target.remotePath When resolvePath Then 直接用 POSIX 根解析相对/绝对/~ 路径', () => {
    const backend = new SshWorkspaceBackend({ target, manager: createFakeManager().manager })
    expect(backend.cwd).toBe('/home/dev/app')
    expect(backend.resolvePath('src/index.ts')).toBe('/home/dev/app/src/index.ts')
    expect(backend.resolvePath('./src/../README.md')).toBe('/home/dev/app/README.md')
    expect(backend.resolvePath('/etc/hosts')).toBe('/etc/hosts')
    expect(backend.resolvePath('~')).toBe('~')
    expect(backend.resolvePath('~/project/a.ts')).toBe('~/project/a.ts')
    expect(backend.resolvePath('b.ts', 'packages/a')).toBe('/home/dev/app/packages/a/b.ts')
    expect(backend.resolvePath('b.ts', '/tmp')).toBe('/tmp/b.ts')
    expect(backend.resolvePath('.', 'src')).toBe('/home/dev/app/src')
    expect(resolveRemotePosixPath('~/work', 'x.ts')).toBe('~/work/x.ts')
  })
})

describe('SshWorkspaceBackend 文件与搜索', () => {
  test('Given 远端文件 When 读写/stat/mkdir/readdir Then 走 SshSessionManager 且映射结果', async () => {
    const fake = createFakeManager()
    const backend = new SshWorkspaceBackend({ target, manager: fake.manager })

    const stat = await backend.stat('src/index.ts')
    expect(stat).toEqual({ isFile: true, isDirectory: false, size: 5, mtimeMs: 123 })
    expect(await backend.readFile('src/index.ts')).toEqual(Buffer.from('hello'))
    await backend.writeFile('src/new.ts', 'const x = 1')
    await backend.writeFile('src/bin.ts', Uint8Array.from([104, 105]))
    await backend.mkdir('src/deep')
    const entries = await backend.readdir('src')
    expect(entries).toEqual([
      { name: 'a', isDirectory: true, isFile: false },
      { name: 'b.ts', isDirectory: false, isFile: true },
    ])
    expect(fake.calls.map((call) => [call.method, call.args[0]])).toEqual([
      ['stat', '/home/dev/app/src/index.ts'],
      ['stat', '/home/dev/app/src/index.ts'],
      ['readFileBuffer', '/home/dev/app/src/index.ts'],
      ['writeFileText', '/home/dev/app/src/new.ts'],
      ['writeFileText', '/home/dev/app/src/bin.ts'],
      ['mkdir', '/home/dev/app/src/deep'],
      ['listDirectory', '/home/dev/app/src'],
    ])
    expect(fake.calls[3]?.args[1]).toBe('const x = 1')
    expect(fake.calls[4]?.args[1]).toBe('hi')
  })

  test('Given 远端不存在路径 When stat/readFile Then 抛出带 ENOENT 的中文错误', async () => {
    const fake = createFakeManager({
      stat: () => ({ exists: false, is_dir: false, is_file: false, is_symlink: false, size: 0, mtime_ms: null, mode: 0 }),
    })
    const backend = new SshWorkspaceBackend({ target, manager: fake.manager })
    await expect(backend.stat('missing.txt')).rejects.toThrow('远端路径不存在')
    await expect(backend.readFile('missing.txt')).rejects.toThrow('远端路径不存在')
  })

  test('Given grep/find 请求 When 调用 Then 透传 POSIX root/选项并映射结果', async () => {
    const fake = createFakeManager()
    const backend = new SshWorkspaceBackend({ target, manager: fake.manager })
    const grep = await backend.grep({
      pattern: 'const',
      path: 'src',
      literal: true,
      ignoreCase: true,
      glob: '*.ts',
      limit: 50,
    })
    expect(grep).toEqual({
      matches: [{ path: '/home/dev/app/a.ts', line: 2, text: 'const a = 1' }],
      truncated: false,
      engine: 'fallback',
    })
    expect(fake.calls[0]?.args[0]).toMatchObject({
      root: '/home/dev/app/src',
      pattern: 'const',
      regex: false,
      ignoreCase: true,
      glob: '*.ts',
      maxMatches: 50,
    })

    const find = await backend.find({ pattern: '*.ts', path: '~/projects', limit: 10 })
    expect(find.paths).toEqual(['/home/dev/app/a.ts'])
    expect(fake.calls[1]?.args[0]).toMatchObject({ root: '~/projects', pattern: '*.ts', maxResults: 10 })
  })
})

describe('SshWorkspaceBackend execShell 超时与取消', () => {
  test('Given 远端命令流式输出 When execShell Then 透传 cwd/300s 默认超时并聚合 stdout', async () => {
    const fake = createFakeManager()
    const backend = new SshWorkspaceBackend({ target, manager: fake.manager })
    const chunks: string[] = []
    const result = await backend.execShell({
      command: 'ls -la',
      cwd: 'src',
      flavor: 'bash',
      onData: (chunk) => chunks.push(chunk),
    })
    expect(chunks).toEqual(['hello-from-ssh'])
    expect(result).toMatchObject({
      exitCode: 0,
      stdout: 'hello-from-ssh\n',
      timedOut: false,
      aborted: false,
      truncated: false,
    })
    expect(fake.calls[0]?.args[0]).toBe('ls -la')
    expect(fake.calls[0]?.args[1]).toMatchObject({ cwd: '/home/dev/app/src', timeoutMs: 300_000 })
  })

  test('Given 远端超时或取消 When execShell Then 映射 timedOut/aborted 与退出码', async () => {
    const timedOutFake = createFakeManager({
      execStream: () => ({ exitCode: null, timedOut: true, cancelled: false, stdout: '', stderr: 'timeout' }),
    })
    const timedOut = await new SshWorkspaceBackend({ target, manager: timedOutFake.manager })
      .execShell({ command: 'sleep 999', timeoutMs: 5 })
    expect(timedOut).toMatchObject({ exitCode: 124, timedOut: true, aborted: false, stderr: 'timeout' })

    const cancelledFake = createFakeManager({
      execStream: () => ({ exitCode: null, timedOut: false, cancelled: true, stdout: '', stderr: '' }),
    })
    const aborted = await new SshWorkspaceBackend({ target, manager: cancelledFake.manager })
      .execShell({ command: 'sleep 999' })
    expect(aborted).toMatchObject({ exitCode: 130, timedOut: false, aborted: true })

    const preAborted = new AbortController()
    preAborted.abort()
    const noCallFake = createFakeManager()
    const immediate = await new SshWorkspaceBackend({ target, manager: noCallFake.manager })
      .execShell({ command: 'echo x', signal: preAborted.signal })
    expect(immediate).toMatchObject({ exitCode: 130, aborted: true })
    expect(noCallFake.calls).toHaveLength(0)

    await expect(new SshWorkspaceBackend({ target, manager: noCallFake.manager })
      .execShell({ command: 'Get-ChildItem', flavor: 'powershell' })).rejects.toThrow('不支持 PowerShell')
  })
})
