import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { reclaimEnvMocks, resetEnvMocks } from './test-support/env-mocks'

reclaimEnvMocks()

const {
  buildInjectedMemorySnapshot,
  getGlobalMemoryFilePath,
  setMemoryRootsForTesting,
} = await import('./memory-service')
const { buildSystemPrompt } = await import('./agent-prompt-builder')

let rootDir: string
let globalMemoryDir: string
let workspaceMemoryDir: string
const workspaceSlug = 'ws-inject-test'

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'proma-mem-inject-'))
  globalMemoryDir = join(rootDir, 'global-memory')
  workspaceMemoryDir = join(rootDir, 'workspaces', workspaceSlug, 'memory')
  setMemoryRootsForTesting({
    globalMemoryDir,
    projectMemoryDir: (slug: string) => join(rootDir, 'workspaces', slug, 'memory'),
  })
})

afterEach(() => {
  setMemoryRootsForTesting(undefined)
  rmSync(rootDir, { recursive: true, force: true })
  resetEnvMocks()
})

describe('Layer 4 预注入记忆快照（P0）', () => {
  test('Given 目录不存在 When 构建预注入快照 Then 返回空块且不创建任何目录', () => {
    const snapshot = buildInjectedMemorySnapshot(workspaceSlug, 'main')

    expect(snapshot.profileBlock).toBeUndefined()
    expect(snapshot.indexBlock).toBeUndefined()
    expect(snapshot.themeCount).toBe(0)
    expect(existsSync(globalMemoryDir)).toBe(false)
    expect(existsSync(workspaceMemoryDir)).toBe(false)
  })

  test('Given 仅有默认空白脚手架 When 构建预注入快照 Then 跳过无效脚手架不注入噪声', () => {
    mkdirSync(globalMemoryDir, { recursive: true })
    mkdirSync(workspaceMemoryDir, { recursive: true })
    writeFileSync(
      getGlobalMemoryFilePath(),
      '# 全局用户画像\n\n此文件记录换个新项目也成立的个人背景与跨项目稳定偏好；每条例出来源与核验时间，不编造事实。\n\n## 事实\n\n',
      'utf8',
    )
    writeFileSync(
      join(workspaceMemoryDir, 'MEMORY.md'),
      '# 项目记忆索引\n\n此文件维护主题入口和适用条件；详细内容按需读取。全局画像由运行时独立加载。\n\n## 主题\n\n暂无已确认的项目记忆。\n',
      'utf8',
    )

    const snapshot = buildInjectedMemorySnapshot(workspaceSlug, 'main')

    expect(snapshot.profileBlock).toBeUndefined()
    expect(snapshot.indexBlock).toBeUndefined()
  })

  test('Given 存在全局画像与项目索引 When 按会话档位构建快照 Then 遵守分档预算', () => {
    mkdirSync(globalMemoryDir, { recursive: true })
    mkdirSync(workspaceMemoryDir, { recursive: true })
    writeFileSync(
      getGlobalMemoryFilePath(),
      '# 全局用户画像\n\n- 用户偏好中文简洁回复\n- 使用 Bun 与 TypeScript\n',
      'utf8',
    )
    writeFileSync(
      join(workspaceMemoryDir, 'MEMORY.md'),
      '# 项目记忆索引\n\n- [协作](collaboration.md) — 协作偏好\n- [排障](pitfalls.md) — 常见陷阱\n',
      'utf8',
    )
    writeFileSync(join(workspaceMemoryDir, 'collaboration.md'), '# 协作\n\n- 规则：保持简洁\n', 'utf8')
    writeFileSync(join(workspaceMemoryDir, 'pitfalls.md'), '# 排障\n\n- 陷阱：勿用原生 addon\n', 'utf8')

    const mainSnap = buildInjectedMemorySnapshot(workspaceSlug, 'main')
    expect(mainSnap.profileBlock).toContain('用户偏好中文简洁回复')
    expect(mainSnap.indexBlock).toContain('collaboration.md')
    expect(mainSnap.themeCount).toBe(2)

    const subagentSnap = buildInjectedMemorySnapshot(workspaceSlug, 'subagent')
    expect(subagentSnap.profileBlock).toBeUndefined()
    expect(subagentSnap.indexBlock).toContain('collaboration.md')

    const noneSnap = buildInjectedMemorySnapshot(workspaceSlug, 'none')
    expect(noneSnap.profileBlock).toBeUndefined()
    expect(noneSnap.indexBlock).toBeUndefined()
  })

  test('Given 正文超过预算 When 构建快照并拼入系统提示词 Then 按行截断并附带静态过期提示', () => {
    mkdirSync(globalMemoryDir, { recursive: true })
    mkdirSync(workspaceMemoryDir, { recursive: true })
    const longLines = Array.from({ length: 40 }, (_, i) => `- 事实条目 ${i + 1}：这是一段用于测试预算截断的长记忆描述内容`).join('\n')
    writeFileSync(getGlobalMemoryFilePath(), `# 全局用户画像\n\n${longLines}\n`, 'utf8')
    writeFileSync(join(workspaceMemoryDir, 'MEMORY.md'), `# 项目记忆索引\n\n${longLines}\n`, 'utf8')

    const snap = buildInjectedMemorySnapshot(workspaceSlug, 'main', {
      profileBudgetChars: 160,
      indexBudgetChars: 180,
    })

    expect(snap.profileTruncated).toBe(true)
    expect(snap.indexTruncated).toBe(true)
    expect((snap.profileBlock ?? '').length).toBeLessThanOrEqual(160)
    expect((snap.indexBlock ?? '').length).toBeLessThanOrEqual(180)

    const prompt = buildSystemPrompt({
      sessionId: 'sess-inject-1',
      permissionMode: 'bypassPermissions',
      productivityTools: { todosEnabled: false, calendarEnabled: false, obsidianEnabled: false },
      injectedMemory: snap,
    })

    expect(prompt).toContain('## 当前记忆快照')
    expect(prompt).toContain('已按预算截断')
    expect(prompt).toContain('以上快照为本会话启动时的静态视图')
    expect(prompt).toContain('MemoryInspect')
  })
})
