import { beforeEach, describe, expect, test } from 'bun:test'
import type { SshProjectTarget } from '@proma/shared'
import type { SshSessionManager } from './ssh-session-manager'
import {
  formatSshRemoteContextBlock,
  invalidateSshRemoteContextCache,
  probeSshRemoteContext,
} from './ssh-remote-context'

const TARGET: SshProjectTarget = {
  hostAlias: 'ascend-box',
  host: '192.168.1.50',
  username: 'root',
  remotePath: '/workspace/llm',
}

describe('ssh-remote-context', () => {
  beforeEach(() => {
    invalidateSshRemoteContextCache()
  })

  test('探测远端环境与 AGENTS.md，并命中缓存避免重复探测', async () => {
    let execCalls = 0
    const fakeManager = {
      async exec() {
        execCalls++
        return {
          exitCode: 0,
          stdout: [
            'OS=Linux 6.6.0 aarch64',
            'USER=root',
            'BRANCH=main',
            'TOOLS= git python3 cargo npu-smi',
          ].join('\n'),
          stderr: '',
        }
      },
      async stat(_t: unknown, p: string) {
        return {
          exists: p === '/workspace/llm/AGENTS.md',
          is_dir: false,
          is_file: p === '/workspace/llm/AGENTS.md',
          is_symlink: false,
          size: 40,
          mtime_ms: null,
          mode: 0o644,
        }
      },
      async readFileText() {
        return '# Project Rules\nAlways run pytest before commit.'
      },
    } as unknown as SshSessionManager

    const snap1 = await probeSshRemoteContext(TARGET, fakeManager)
    expect(snap1.osInfo).toBe('Linux 6.6.0 aarch64')
    expect(snap1.user).toBe('root')
    expect(snap1.gitBranch).toBe('main')
    expect(snap1.tools).toEqual(['git', 'python3', 'cargo', 'npu-smi'])
    expect(snap1.instructionFile?.path).toBe('/workspace/llm/AGENTS.md')
    expect(snap1.instructionFile?.content).toContain('Always run pytest')

    // 第二次调用命中缓存，不再执行远端 exec
    const snap2 = await probeSshRemoteContext(TARGET, fakeManager)
    expect(snap2.osInfo).toBe('Linux 6.6.0 aarch64')
    expect(execCalls).toBe(1)

    const block = formatSshRemoteContextBlock(snap1)
    expect(block).toContain('<ssh_remote_environment>')
    expect(block).toContain('`npu-smi`')
    expect(block).toContain('<ssh_remote_project_instructions source="/workspace/llm/AGENTS.md">')
  })

  test('AGENTS.md 不存在时回退读取 CLAUDE.md', async () => {
    const fakeManager = {
      async exec() {
        return { exitCode: 0, stdout: 'OS=Linux\nUSER=dev\nBRANCH=\nTOOLS=git\n', stderr: '' }
      },
      async stat(_t: unknown, p: string) {
        return {
          exists: p === '/workspace/llm/CLAUDE.md',
          is_dir: false,
          is_file: p === '/workspace/llm/CLAUDE.md',
          is_symlink: false,
          size: 20,
          mtime_ms: null,
          mode: 0o644,
        }
      },
      async readFileText() {
        return '# Claude Rules'
      },
    } as unknown as SshSessionManager

    const snap = await probeSshRemoteContext(TARGET, fakeManager, { forceRefresh: true })
    expect(snap.instructionFile?.path).toBe('/workspace/llm/CLAUDE.md')
    expect(snap.instructionFile?.content).toBe('# Claude Rules')
  })
})
