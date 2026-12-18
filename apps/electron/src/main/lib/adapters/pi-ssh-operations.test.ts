import { describe, expect, test } from 'bun:test'
import type { SshProjectTarget } from '@proma/shared'
import type { SshSessionManager } from '../ssh-session-manager'
import {
  appendSshWorkspaceInstruction,
  createSshBashOperations,
  createSshEditOperations,
  createSshFindOperations,
  createSshLsOperations,
  createSshReadOperations,
  createSshWriteOperations,
  mapToolPathToRemotePath,
} from './pi-ssh-operations'

const TARGET: SshProjectTarget = {
  hostAlias: 'gpu-box',
  host: '10.0.0.8',
  username: 'ubuntu',
  remotePath: '/home/ubuntu/repo',
}

describe('mapToolPathToRemotePath', () => {
  test('Windows 上正确还原本地工作区相对路径、~ 路径与盘符污染的 POSIX 绝对路径', () => {
    const localHome = 'C:\\Users\\devix'
    const localCwd = 'C:\\Users\\devix\\.proma\\agent-workspaces\\gpu-ws'
    const opts = { platform: 'win32' as const, localHomeDir: localHome }

    // 相对路径经 Pi path.resolve 后落在 localCwd 内
    expect(mapToolPathToRemotePath(`${localCwd}\\src\\main.ts`, localCwd, '/home/ubuntu/repo', opts))
      .toBe('/home/ubuntu/repo/src/main.ts')
    // 工作区根目录本身
    expect(mapToolPathToRemotePath(localCwd, localCwd, '/home/ubuntu/repo', opts))
      .toBe('/home/ubuntu/repo')
    // Windows 下 path.resolve(localCwd, '/etc/hosts') 产生 C:\etc\hosts
    expect(mapToolPathToRemotePath('C:\\etc\\hosts', localCwd, '/home/ubuntu/repo', opts))
      .toBe('/etc/hosts')
    // ~ 展开为 C:\Users\devix\notes.md（不在 localCwd 内）
    expect(mapToolPathToRemotePath('C:\\Users\\devix\\notes.md', localCwd, '/home/ubuntu/repo', opts))
      .toBe('~/notes.md')
    // 原始 POSIX 绝对路径
    expect(mapToolPathToRemotePath('/var/log/syslog', localCwd, '/home/ubuntu/repo', opts))
      .toBe('/var/log/syslog')
  })

  test('POSIX 主机上正确映射本地工作区前缀与远端路径', () => {
    const localHome = '/Users/alice'
    const localCwd = '/Users/alice/.proma/agent-workspaces/gpu-ws'
    const opts = { platform: 'darwin' as const, localHomeDir: localHome }

    expect(mapToolPathToRemotePath(`${localCwd}/pkg/index.ts`, localCwd, '/srv/app', opts))
      .toBe('/srv/app/pkg/index.ts')
    expect(mapToolPathToRemotePath('/etc/nginx/nginx.conf', localCwd, '/srv/app', opts))
      .toBe('/etc/nginx/nginx.conf')
    expect(mapToolPathToRemotePath('/Users/alice/.bashrc', localCwd, '/srv/app', opts))
      .toBe('~/.bashrc')
  })

  test('路径包含 NUL 字符时拒绝', () => {
    expect(() => mapToolPathToRemotePath('/etc/hosts\0.txt', '/tmp/ws', '/srv/app')).toThrow('NUL')
  })
})

describe('SSH Pi Operations 适配器', () => {
  const localCwd = '/tmp/proma-ssh-ws'

  test('Read / Write / Edit / Ls / Find / Bash 均将路径映射后委托给 SshSessionManager', async () => {
    const calls: Array<{ op: string; args: unknown[] }> = []
    const fakeManager = {
      async stat(_t: unknown, p: string) {
        calls.push({ op: 'stat', args: [p] })
        return { exists: true, is_dir: p.endsWith('dir'), is_file: !p.endsWith('dir'), is_symlink: false, size: 12, mtime_ms: null, mode: 0o644 }
      },
      async readFileBuffer(_t: unknown, p: string) {
        calls.push({ op: 'readFileBuffer', args: [p] })
        return Buffer.from('hello remote')
      },
      async writeFileText(_t: unknown, p: string, content: string) {
        calls.push({ op: 'writeFileText', args: [p, content] })
      },
      async mkdir(_t: unknown, p: string) {
        calls.push({ op: 'mkdir', args: [p] })
        return p
      },
      async listDirectory(_t: unknown, p: string) {
        calls.push({ op: 'listDirectory', args: [p] })
        return {
          currentPath: p,
          parentPath: '/home/ubuntu',
          entries: [{ name: 'README.md', path: `${p}/README.md`, isDirectory: false }],
        }
      },
      async find(_t: unknown, opts: unknown) {
        calls.push({ op: 'find', args: [opts] })
        return {
          entries: [{ path: '/home/ubuntu/repo/a.ts', rel_path: 'a.ts', is_dir: false, size: 10, mtime_ms: null }],
          truncated: false,
        }
      },
      async execStream(_t: unknown, cmd: string, opts: { cwd?: string; onData?: (b: Buffer) => void }) {
        calls.push({ op: 'execStream', args: [cmd, opts.cwd] })
        opts.onData?.(Buffer.from('ok\n'))
        return { exitCode: 0, timedOut: false, cancelled: false }
      },
    } as unknown as SshSessionManager

    const readOps = createSshReadOperations(TARGET, localCwd, fakeManager)
    await readOps.access(`${localCwd}/src/app.ts`)
    const buf = await readOps.readFile(`${localCwd}/src/app.ts`)
    expect(buf.toString('utf-8')).toBe('hello remote')

    const writeOps = createSshWriteOperations(TARGET, localCwd, fakeManager)
    await writeOps.mkdir(`${localCwd}/out`)
    await writeOps.writeFile(`${localCwd}/out/a.txt`, 'data')

    const editOps = createSshEditOperations(TARGET, localCwd, fakeManager)
    await editOps.writeFile(`${localCwd}/src/app.ts`, 'patched')

    const lsOps = createSshLsOperations(TARGET, localCwd, fakeManager)
    expect(await lsOps.readdir(localCwd)).toEqual(['README.md'])

    const findOps = createSshFindOperations(TARGET, localCwd, fakeManager)
    expect(await findOps.glob('*.ts', localCwd, { ignore: [], limit: 50 })).toEqual(['a.ts'])

    const bashOps = createSshBashOperations(TARGET, localCwd, fakeManager)
    const chunks: string[] = []
    const res = await bashOps.exec('ls -la', localCwd, { onData: (b) => chunks.push(b.toString('utf-8')) })
    expect(res.exitCode).toBe(0)
    expect(chunks.join('')).toBe('ok\n')

    expect(calls.find((c) => c.op === 'readFileBuffer')?.args).toEqual(['/home/ubuntu/repo/src/app.ts'])
    expect(calls.find((c) => c.op === 'execStream')?.args).toEqual(['ls -la', '/home/ubuntu/repo'])
  })

  test('appendSshWorkspaceInstruction 正确注入远端主机与根目录说明', () => {
    const prompt = appendSshWorkspaceInstruction('BASE', TARGET)
    expect(prompt).toContain('<ssh_remote_workspace>')
    expect(prompt).toContain('gpu-box')
    expect(prompt).toContain('/home/ubuntu/repo')
  })
})
