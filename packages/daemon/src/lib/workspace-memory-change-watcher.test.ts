import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WorkspaceMemoryFileChange } from '@proma/shared'
import { createWorkspaceMemoryWatcherForTesting } from './workspace-memory-change-watcher'

let root: string
let memoryRoot: string
let stopWatcher: (() => void) | undefined

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'proma-memory-watcher-'))
  memoryRoot = join(root, 'memory')
  mkdirSync(memoryRoot, { recursive: true })
})

afterEach(() => {
  stopWatcher?.()
  stopWatcher = undefined
  rmSync(root, { recursive: true, force: true })
})

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

describe('工作区记忆文件监听器', () => {
  test('Given .revisions/.archive/.tmp 内部改动 When 监听目录 Then 不应产生用户记忆变更事件', async () => {
    const events: WorkspaceMemoryFileChange[] = []
    stopWatcher = createWorkspaceMemoryWatcherForTesting(memoryRoot, (change) => events.push(change))

    mkdirSync(join(memoryRoot, '.revisions'), { recursive: true })
    mkdirSync(join(memoryRoot, '.archive', '2026-01-01'), { recursive: true })
    writeFileSync(join(memoryRoot, '.revisions', 'snap.json'), '{"id":"x"}', 'utf8')
    writeFileSync(join(memoryRoot, '.archive', '2026-01-01', 'old.md'), '# 归档\n', 'utf8')
    writeFileSync(join(memoryRoot, 'deploy.md.tmp-1234'), '临时内容', 'utf8')

    await wait(320)
    expect(events).toEqual([])
  })

  test('Given 目录内存在符号链接与常规文件 When 初始快照与新增普通文件 Then 不被符号链接提前中断', async () => {
    const outside = join(root, 'outside.md')
    writeFileSync(outside, '# 外部\n', 'utf8')
    try {
      symlinkSync(outside, join(memoryRoot, '00-link.md'))
    } catch {
      // 无符号链接权限的环境降级只验证普通文件。
    }
    writeFileSync(join(memoryRoot, 'zz-real.md'), '# 原始\n', 'utf8')

    const events: WorkspaceMemoryFileChange[] = []
    stopWatcher = createWorkspaceMemoryWatcherForTesting(memoryRoot, (change) => events.push(change))

    writeFileSync(join(memoryRoot, 'zz-real.md'), '# 原始\n- 新增事实\n', 'utf8')
    await wait(360)

    expect(events.some((event) => event.relativePath === 'zz-real.md' && event.kind === 'modified')).toBe(true)
    expect(events.some((event) => event.relativePath === '00-link.md')).toBe(false)
  })
})
