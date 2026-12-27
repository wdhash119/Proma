import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  detectLegacyManagedBlocks,
  ensureMemoryFiles,
  getActiveMemoryWriteLockCountForTesting,
  getProjectMemoryPaths,
  resetMemoryWriteLocksForTesting,
  stripLegacyManagedBlocks,
  stripMemoryAssociation,
  withMemoryWriteLock,
} from './project-memory-scaffold'
import { MAX_MEMORY_FILE_BYTES, setMemoryRootsForTesting } from './memory-service'

let root: string
let projectRoot: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'proma-scaffold-'))
  projectRoot = join(root, 'project')
  mkdirSync(projectRoot, { recursive: true })
  setMemoryRootsForTesting({
    globalMemoryDir: join(root, 'global-memory'),
    projectMemoryDir: () => join(root, 'workspace-memory'),
  })
  resetMemoryWriteLocksForTesting()
})

afterEach(() => {
  setMemoryRootsForTesting(undefined)
  resetMemoryWriteLocksForTesting()
  rmSync(root, { recursive: true, force: true })
})

const ctx = (): { projectRoot: string; workspaceSlug: string } => ({ projectRoot, workspaceSlug: 'default' })

describe('记忆脚手架初始化', () => {
  test('Given 记忆文件缺失 When 初始化 Then 建立真实脚手架且不编造用户事实', () => {
    const result = ensureMemoryFiles(ctx())

    expect(result.created).toHaveLength(2)
    const profile = readFileSync(result.profile, 'utf8')
    const index = readFileSync(result.index, 'utf8')
    // 脚手架必须说明用途，但不能写入任何具体用户事实。
    expect(profile).toContain('全局用户画像')
    expect(profile).not.toContain('用户是')
    expect(index).toContain('项目记忆索引')
    expect(index).toContain('暂无已确认的项目记忆')
  })

  test('Given 已存在内容 When 再次初始化 Then 保留原内容不覆盖', () => {
    const paths = ensureMemoryFiles(ctx())
    writeFileSync(paths.profile, '# 全局用户画像\n\n- 用户是教师\n', 'utf8')

    const again = ensureMemoryFiles(ctx())

    expect(again.created).toEqual([])
    expect(readFileSync(paths.profile, 'utf8')).toContain('用户是教师')
  })
})

describe('记忆初始化数据保护', () => {
  test('Given profile 与 index 是 256–512 KiB 非空文件 When 初始化 Then 保留原内容', () => {
    const paths = ensureMemoryFiles(ctx())
    const profileContent = `# 全局用户画像\n\n${'画像事实\n'.repeat(24 * 1024)}`
    const indexContent = `# 项目记忆索引\n\n${'主题入口\n'.repeat(24 * 1024)}`
    expect(Buffer.byteLength(profileContent, 'utf8')).toBeGreaterThan(256 * 1024)
    expect(Buffer.byteLength(profileContent, 'utf8')).toBeLessThanOrEqual(MAX_MEMORY_FILE_BYTES)
    writeFileSync(paths.profile, profileContent, 'utf8')
    writeFileSync(paths.index, indexContent, 'utf8')

    const again = ensureMemoryFiles(ctx())

    expect(again.created).toEqual([])
    expect(readFileSync(paths.profile, 'utf8')).toBe(profileContent)
    expect(readFileSync(paths.index, 'utf8')).toBe(indexContent)
  })

  test('Given profile 超过 512 KiB When 初始化 Then 拒绝覆盖并保留原文件', () => {
    const paths = ensureMemoryFiles(ctx())
    const content = 'a'.repeat(MAX_MEMORY_FILE_BYTES + 1024)
    writeFileSync(paths.profile, content, 'utf8')

    expect(() => ensureMemoryFiles(ctx())).toThrow('不能自动覆盖')
    expect(readFileSync(paths.profile, 'utf8')).toBe(content)
  })

  test('Given index 是符号链接 When 初始化 Then 拒绝读写链接', () => {
    const paths = getProjectMemoryPaths(ctx())
    mkdirSync(join(root, 'global-memory'), { recursive: true })
    mkdirSync(join(root, 'workspace-memory'), { recursive: true })
    const real = join(root, 'real-index.md')
    writeFileSync(real, '# 真实索引\n', 'utf8')
    symlinkSync(real, paths.index)

    expect(() => ensureMemoryFiles(ctx())).toThrow('符号链接')
    expect(readFileSync(real, 'utf8')).toBe('# 真实索引\n')
  })

  test('Given profile 路径是目录 When 初始化 Then 拒绝静默重建', () => {
    const paths = getProjectMemoryPaths(ctx())
    mkdirSync(paths.profile, { recursive: true })

    expect(() => ensureMemoryFiles(ctx())).toThrow('不是普通文件')
  })

  test('Given 记忆文件是明确空文件 When 初始化 Then 仍然生成脚手架', () => {
    const paths = getProjectMemoryPaths(ctx())
    mkdirSync(join(root, 'global-memory'), { recursive: true })
    mkdirSync(join(root, 'workspace-memory'), { recursive: true })
    writeFileSync(paths.profile, '', 'utf8')
    writeFileSync(paths.index, '', 'utf8')

    const result = ensureMemoryFiles(ctx())

    expect(result.created).toHaveLength(2)
    expect(readFileSync(paths.profile, 'utf8')).toContain('全局用户画像')
    expect(readFileSync(paths.index, 'utf8')).toContain('项目记忆索引')
  })
})

describe('遗留受管块检测与剥离', () => {
  const memoryBlock = '<!-- proma:memory:start -->\n## 记忆维护\n\n- [user_profile.md](<C:\\Users\\a\\.proma\\memory\\user_profile.md>)\n<!-- proma:memory:end -->'
  const knowledgeBlock = '<!-- proma:knowledge-maintenance:start -->\n## 协作知识演进\n\n- 维护约定\n<!-- proma:knowledge-maintenance:end -->'

  test('Given 无受管块的正文 When 检测 Then 两项均为 false', () => {
    expect(detectLegacyManagedBlocks('# 项目约定\n\n- 使用 Bun\n')).toEqual({
      hasMemoryBlock: false,
      hasKnowledgeBlock: false,
    })
  })

  test('Given 仅含 proma:memory 块 When 检测 Then 只标记 hasMemoryBlock', () => {
    expect(detectLegacyManagedBlocks(`# 项目约定\n\n${memoryBlock}\n`)).toEqual({
      hasMemoryBlock: true,
      hasKnowledgeBlock: false,
    })
  })

  test('Given 仅含 proma:knowledge-maintenance 块 When 检测 Then 只标记 hasKnowledgeBlock', () => {
    expect(detectLegacyManagedBlocks(`# 项目约定\n\n${knowledgeBlock}\n`)).toEqual({
      hasMemoryBlock: false,
      hasKnowledgeBlock: true,
    })
  })

  test('Given 同时含两种受管块 When 检测与剥离 Then 全部移除并规整空行且保留正文', () => {
    const input = `# 项目约定\n\n${knowledgeBlock}\n\n- 使用 Bun\n\n${memoryBlock}\n`

    expect(detectLegacyManagedBlocks(input)).toEqual({
      hasMemoryBlock: true,
      hasKnowledgeBlock: true,
    })
    expect(stripLegacyManagedBlocks(input)).toBe('# 项目约定\n\n- 使用 Bun\n')
    expect(stripMemoryAssociation(input)).toBe('# 项目约定\n\n- 使用 Bun\n')
  })

  test('Given 块位于开头或连续出现 When 剥离 Then 无前导空行且仅以单个换行结尾', () => {
    const input = `${memoryBlock}\n\n${knowledgeBlock}\n   \n# 正文\n\n\n`

    expect(stripLegacyManagedBlocks(input)).toBe('# 正文\n')
  })

  test('Given 正文仅含受管块与空白 When 剥离 Then 返回空串', () => {
    expect(stripLegacyManagedBlocks(`  \n${memoryBlock}\n${knowledgeBlock}\n  `)).toBe('')
  })

  test('Given CRLF 换行 When 剥离 Then 输出规整且不残留多余空行', () => {
    const input = `# 项目\r\n\r\n${memoryBlock.replace(/\n/g, '\r\n')}\r\n\r\n- 规则\r\n`

    expect(stripLegacyManagedBlocks(input)).toBe('# 项目\n\n- 规则\n')
  })
})

describe('记忆写入串行锁', () => {
  test('Given 并发写入同一 key When 执行 Then 按顺序完成不互相穿插', async () => {
    const order: string[] = []
    const slow = withMemoryWriteLock('k', async () => {
      await new Promise((resolve) => setTimeout(resolve, 10))
      order.push('first')
    })
    const fast = withMemoryWriteLock('k', () => {
      order.push('second')
    })

    await Promise.all([slow, fast])

    expect(order).toEqual(['first', 'second'])
  })

  test('Given 前一个任务抛错 When 后续任务执行 Then 仍能继续', async () => {
    await expect(withMemoryWriteLock('k', () => {
      throw new Error('boom')
    })).rejects.toThrow('boom')

    await expect(withMemoryWriteLock('k', () => 'ok')).resolves.toBe('ok')
  })

  test('Given 不同 key 锁全部完成 When 检查锁表 Then 自动回收不泄漏', async () => {
    await Promise.all([
      withMemoryWriteLock('leak-a', () => 'a'),
      withMemoryWriteLock('leak-b', async () => {
        await new Promise((resolve) => setTimeout(resolve, 5))
        return 'b'
      }),
      withMemoryWriteLock('leak-c', () => {
        throw new Error('fail-c')
      }).catch(() => undefined),
    ])

    expect(getActiveMemoryWriteLockCountForTesting()).toBe(0)
  })
})
