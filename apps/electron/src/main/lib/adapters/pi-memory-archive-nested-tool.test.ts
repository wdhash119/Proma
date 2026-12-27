/**
 * 阶段三 #10 试点：`MemoryArchive` 通过 `ctx.executeTool('MemoryInspect')` 走完整管线预读主题。
 *
 * 覆盖三件事：
 * - 嵌套调用成功时接管 revision 冲突判断，且归档行为不变；
 * - 嵌套返回 `isError` / reject 或 `ctx` 缺失时回退到改造前的直接调用路径；
 * - 冲突文案与服务层保持同一套说法（直接对拍 `archiveMemoryTheme` 的报错）。
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { KernelToolResult } from '@proma/agent-kernel'
import {
  buildMemoryExtraTools,
  type MemoryExtraToolsContext,
  type NestedToolCallContext,
  type NestedToolCallOutcome,
} from './pi-memory-extra-tools'
import { resetMemoryWriteLocksForTesting } from '../project-memory-scaffold'
import {
  archiveMemoryTheme,
  PROJECT_INDEX_TARGET,
  readMemoryDocument,
  setMemoryRootsForTesting,
} from '../memory-service'

const workspaceSlug = 'demo'
const themeTarget = 'deploy.md'

interface FakeTool {
  name: string
  label: string
  description: string
  parameters: Record<string, unknown>
  execute: (
    toolCallId: string,
    params: unknown,
    signal?: AbortSignal,
    onUpdate?: unknown,
    toolCtx?: NestedToolCallContext,
  ) => Promise<KernelToolResult>
}

let root: string
let projectRoot: string

function memoryDir(): string {
  return join(root, 'workspaces', workspaceSlug, 'memory')
}

function themePath(): string {
  return join(memoryDir(), themeTarget)
}

function buildArchiveTool(overrides: Partial<MemoryExtraToolsContext> = {}): FakeTool {
  const tool = buildMemoryExtraTools({ workspaceSlug, ...overrides }).find((item) => item.name === 'MemoryArchive')
  if (!tool) throw new Error('没有找到 MemoryArchive 工具')
  return {
    name: tool.name,
    label: tool.label,
    description: tool.description,
    parameters: tool.parameters as unknown as Record<string, unknown>,
    execute: async (toolCallId, params, _signal, _onUpdate, toolCtx) => tool.execute(params as never, {
      toolCallId,
      ...(toolCtx?.executeTool
        ? {
            executeTool: async (name, args, options) => {
              const outcome = await toolCtx.executeTool!(name, args, options)
              return {
                isError: outcome.isError === true,
                result: {
                  content: (outcome.result?.content ?? []) as KernelToolResult['content'],
                },
              }
            },
          }
        : {}),
    }),
  }
}

function payload(result: KernelToolResult): Record<string, unknown> {
  const first = result.content[0]
  if (!first || typeof first !== 'object' || !('text' in first) || typeof first.text !== 'string') {
    throw new Error('工具结果缺少文本内容')
  }
  return JSON.parse(first.text) as Record<string, unknown>
}

/** 构造一次嵌套工具结果：产品工具把 JSON 载荷整体写进 `result.content` 的第一段文本。 */
function nestedOutcome(value: unknown, isError = false): NestedToolCallOutcome {
  return { isError, result: { content: [{ type: 'text', text: JSON.stringify(value) }] } }
}

/** 记录嵌套调用的假 ctx。 */
function recordingContext(handler: NestedToolCallContext['executeTool']): {
  ctx: NestedToolCallContext
  calls: Array<{ name: string; args: unknown }>
} {
  const calls: Array<{ name: string; args: unknown }> = []
  return {
    calls,
    ctx: {
      executeTool: async (name, args, options) => {
        calls.push({ name, args })
        if (!handler) throw new Error('未提供 handler')
        return handler(name, args, options)
      },
    },
  }
}

function archiveArgs(): { target: string; revision: string; indexRevision: string; indexContent: string } {
  const theme = readMemoryDocument(themeTarget, workspaceSlug)
  const index = readMemoryDocument(PROJECT_INDEX_TARGET, workspaceSlug)
  return {
    target: themeTarget,
    revision: theme.revision,
    indexRevision: index.revision,
    // 归档必须先移除该主题的索引入口。
    indexContent: index.content.replace(/^- \[部署\][^\n]*\n?/m, ''),
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'proma-memory-nested-tool-'))
  projectRoot = join(root, 'project')
  mkdirSync(projectRoot, { recursive: true })
  setMemoryRootsForTesting({
    globalMemoryDir: join(root, 'global-memory'),
    projectMemoryDir: (slug) => join(root, 'workspaces', slug, 'memory'),
  })
  resetMemoryWriteLocksForTesting()
  mkdirSync(join(root, 'global-memory'), { recursive: true })
  mkdirSync(memoryDir(), { recursive: true })
  writeFileSync(join(projectRoot, 'AGENTS.md'), '# 项目约定\n\n- 先读本文件\n', 'utf8')
  writeFileSync(
    join(memoryDir(), PROJECT_INDEX_TARGET),
    '# 项目记忆索引\n\n- [部署](deploy.md) — 发布流程\n',
    'utf8',
  )
  writeFileSync(themePath(), '# 部署\n\n- 使用 Bun 构建\n', 'utf8')
})

afterEach(() => {
  setMemoryRootsForTesting(undefined)
  resetMemoryWriteLocksForTesting()
  rmSync(root, { recursive: true, force: true })
})

describe('MemoryArchive 嵌套 MemoryInspect 试点', () => {
  test('Given 嵌套读回同一 revision When 归档 Then 走管线预读且归档结果不变', async () => {
    const { ctx, calls } = recordingContext(async (name, args) => {
      if (name !== 'MemoryInspect') throw new Error(`意外的嵌套工具：${name}`)
      const target = (args as { target?: string }).target ?? ''
      return nestedOutcome(readMemoryDocument(target, workspaceSlug))
    })
    const tool = buildArchiveTool()

    const result = await tool.execute('call-1', archiveArgs(), undefined, undefined, ctx)

    expect(calls).toEqual([{ name: 'MemoryInspect', args: { target: themeTarget } }])
    expect(existsSync(themePath())).toBe(false)
    expect(String(payload(result).archivedTo)).toContain('.archive')
  })

  test('Given 嵌套读回过期 revision When 归档 Then 由管线拦下且不改动记忆', async () => {
    const args = archiveArgs()
    const inspectedRevision = 'b'.repeat(64)
    const { ctx, calls } = recordingContext(async () =>
      nestedOutcome({ ...readMemoryDocument(themeTarget, workspaceSlug), revision: inspectedRevision }),
    )
    const tool = buildArchiveTool()

    let nestedMessage = ''
    try {
      // 模型带的 revision 与真实文件一致；只有嵌套读回的 revision 不同，因此能确认是谁做出的判断。
      await tool.execute('call-2', args, undefined, undefined, ctx)
    } catch (error) {
      nestedMessage = (error as Error).message
    }

    expect(calls).toEqual([{ name: 'MemoryInspect', args: { target: themeTarget } }])
    expect(nestedMessage).toContain(inspectedRevision)
    expect(readFileSync(themePath(), 'utf8')).toContain('使用 Bun 构建')
    expect(readFileSync(join(memoryDir(), PROJECT_INDEX_TARGET), 'utf8')).toContain('部署')
  })

  test('Given revision 已过期 When 归档 Then 嵌套路径与服务层报同一句文案', async () => {
    const args = archiveArgs()
    const staleRevision = 'a'.repeat(64)

    // 先取服务层自己的冲突文案，避免测试硬编码一份可能漂移的说法。
    let serviceMessage = ''
    try {
      archiveMemoryTheme(workspaceSlug, args.target, staleRevision, args.indexRevision, args.indexContent)
    } catch (error) {
      serviceMessage = (error as Error).message
    }
    expect(serviceMessage).toContain('记忆已被修改')

    const { ctx } = recordingContext(async () =>
      nestedOutcome(readMemoryDocument(themeTarget, workspaceSlug)),
    )
    const tool = buildArchiveTool()

    let nestedMessage = ''
    try {
      await tool.execute('call-2b', { ...args, revision: staleRevision }, undefined, undefined, ctx)
    } catch (error) {
      nestedMessage = (error as Error).message
    }

    expect(nestedMessage).toBe(serviceMessage)
    expect(readFileSync(themePath(), 'utf8')).toContain('使用 Bun 构建')
  })

  test('Given 嵌套返回 isError When 归档 Then 回退直接路径按服务层判断执行', async () => {
    const { ctx, calls } = recordingContext(async () =>
      nestedOutcome({ error: '读取失败' }, true),
    )
    const tool = buildArchiveTool()

    const result = await tool.execute('call-3', archiveArgs(), undefined, undefined, ctx)

    expect(calls).toHaveLength(1)
    expect(existsSync(themePath())).toBe(false)
    expect(String(payload(result).archivedTo)).toContain('.archive')
  })

  test('Given 嵌套调用直接 reject When 归档 Then 回退直接路径', async () => {
    const { ctx } = recordingContext(async () => {
      throw new Error('管线不可用')
    })
    const tool = buildArchiveTool()

    const result = await tool.execute('call-4', archiveArgs(), undefined, undefined, ctx)

    expect(existsSync(themePath())).toBe(false)
    expect(String(payload(result).archivedTo)).toContain('.archive')
  })

  test('Given ctx 缺失 When 归档 Then 与改造前一致，不发起嵌套调用', async () => {
    const tool = buildArchiveTool()

    const result = await tool.execute('call-5', archiveArgs())

    expect(existsSync(themePath())).toBe(false)
    expect(String(payload(result).archivedTo)).toContain('.archive')
  })

  test('Given ctx 没有 executeTool When 归档 Then 回退直接路径', async () => {
    const tool = buildArchiveTool()

    const result = await tool.execute('call-6', archiveArgs(), undefined, undefined, {})

    expect(existsSync(themePath())).toBe(false)
    expect(String(payload(result).archivedTo)).toContain('.archive')
  })

  test('Given 目标是索引 When 归档 Then 不预读，交给服务层报错', async () => {
    const { ctx, calls } = recordingContext(async () =>
      nestedOutcome(readMemoryDocument(PROJECT_INDEX_TARGET, workspaceSlug)),
    )
    const tool = buildArchiveTool()
    const args = archiveArgs()

    await expect(
      tool.execute('call-7', { ...args, target: PROJECT_INDEX_TARGET }, undefined, undefined, ctx),
    ).rejects.toThrow()
    expect(calls).toHaveLength(0)
  })

  test('Given 新索引正文为空 When 归档 Then 不预读，交给服务层报错', async () => {
    const { ctx, calls } = recordingContext(async () =>
      nestedOutcome(readMemoryDocument(themeTarget, workspaceSlug)),
    )
    const tool = buildArchiveTool()

    await expect(
      tool.execute('call-8', { ...archiveArgs(), indexContent: '  ' }, undefined, undefined, ctx),
    ).rejects.toThrow()
    expect(calls).toHaveLength(0)
  })

  test('Given 索引仍含主题入口 When 归档 Then 不预读，交给服务层报错', async () => {
    const { ctx, calls } = recordingContext(async () =>
      nestedOutcome(readMemoryDocument(themeTarget, workspaceSlug)),
    )
    const tool = buildArchiveTool()
    const args = archiveArgs()

    await expect(
      tool.execute(
        'call-9',
        { ...args, indexContent: `${args.indexContent}\n- [部署](deploy.md) — 发布流程\n` },
        undefined,
        undefined,
        ctx,
      ),
    ).rejects.toThrow()
    expect(calls).toHaveLength(0)
  })
})

describe('MemoryArchive 嵌套预读的让位规则', () => {
  test('Given 目标是全局画像 When 归档 Then 不预读，交给服务层报错', async () => {
    const { ctx, calls } = recordingContext(async () =>
      nestedOutcome(readMemoryDocument('global-profile', workspaceSlug)),
    )
    const tool = buildArchiveTool()
    const args = archiveArgs()

    await expect(
      tool.execute('call-10', { ...args, target: 'global-profile' }, undefined, undefined, ctx),
    ).rejects.toThrow('全局画像是常驻核心记忆')
    expect(calls).toHaveLength(0)
  })
})
