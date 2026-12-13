import { describe, expect, it } from 'bun:test'
import {
  assertSafeGitRelativePath,
  buildSshUnstagedChangesResult,
  parseGitNumstat,
  parseGitPorcelainStatus,
} from './ssh-git-diff-service'

describe('assertSafeGitRelativePath', () => {
  it('应接受正常的相对文件路径并统一斜杠', () => {
    expect(assertSafeGitRelativePath('src\\app\\main.ts')).toBe('src/app/main.ts')
    expect(assertSafeGitRelativePath('README.md')).toBe('README.md')
  })

  it('应拒绝绝对路径、上级目录穿越与选项注入', () => {
    expect(() => assertSafeGitRelativePath('/etc/passwd')).toThrow()
    expect(() => assertSafeGitRelativePath('../secret.txt')).toThrow()
    expect(() => assertSafeGitRelativePath('a/../../b')).toThrow()
    expect(() => assertSafeGitRelativePath('--option')).toThrow()
    expect(() => assertSafeGitRelativePath('')).toThrow()
  })
})

describe('parseGitPorcelainStatus 与 buildSshUnstagedChangesResult', () => {
  it('应正确解析修改、删除、重命名与未追踪文件并合并 staged/unstaged numstat', () => {
    const statusOutput = [
      ' M src/index.ts',
      'D  src/old.ts',
      'R  src/before.ts -> src/after.ts',
      '?? notes/todo.md',
    ].join('\n')

    const unstagedNumstat = [
      '12\t3\tsrc/index.ts',
      '-\t-\tassets/logo.png',
    ].join('\n')

    const stagedNumstat = [
      '5\t1\tsrc/index.ts',
      '0\t20\tsrc/old.ts',
    ].join('\n')

    const parsed = parseGitPorcelainStatus(statusOutput)
    expect(parsed.tracked).toEqual([
      { filePath: 'src/index.ts', status: 'modified' },
      { filePath: 'src/old.ts', status: 'deleted' },
      { filePath: 'src/after.ts', status: 'modified' },
    ])
    expect(parsed.untracked).toEqual(['notes/todo.md'])

    const numstat = parseGitNumstat(unstagedNumstat)
    expect(numstat.get('src/index.ts')).toEqual({ additions: 12, deletions: 3 })
    expect(numstat.get('assets/logo.png')).toEqual({ additions: 0, deletions: 0 })

    const result = buildSshUnstagedChangesResult(
      '/srv/my-repo',
      statusOutput,
      unstagedNumstat,
      stagedNumstat,
    )

    expect(result.isGitRepo).toBe(true)
    expect(result.gitRootNames).toEqual(['my-repo'])
    expect(result.files).toEqual([
      {
        filePath: 'src/index.ts',
        status: 'modified',
        additions: 17,
        deletions: 4,
        source: 'workspace',
        gitRoot: '/srv/my-repo',
      },
      {
        filePath: 'src/old.ts',
        status: 'deleted',
        additions: 0,
        deletions: 20,
        source: 'workspace',
        gitRoot: '/srv/my-repo',
      },
      {
        filePath: 'src/after.ts',
        status: 'modified',
        additions: 0,
        deletions: 0,
        source: 'workspace',
        gitRoot: '/srv/my-repo',
      },
    ])
    expect(result.untrackedFiles).toEqual([
      {
        filePath: 'notes/todo.md',
        additions: 0,
        deletions: 0,
        gitRoot: '/srv/my-repo',
      },
    ])
  })
})
