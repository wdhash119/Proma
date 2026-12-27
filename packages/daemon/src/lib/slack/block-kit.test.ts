import { expect, test } from 'bun:test'
import { buildPermissionBlocks } from './block-kit'
import type { PermissionRequest } from '@proma/shared'

function permissionRequest(overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    requestId: 'req-1',
    sessionId: 'session-1',
    toolName: 'mcp__github__search_repositories',
    toolInput: { query: 'proma' },
    description: '搜索 GitHub 仓库',
    dangerLevel: 'normal',
    ...overrides,
  }
}

function contextTexts(blocks: Record<string, unknown>[]): string[] {
  return blocks
    .filter((block) => block.type === 'context')
    .flatMap((block) => (block.elements as { text?: string }[] | undefined) ?? [])
    .map((element) => element.text ?? '')
}

test('Given 只读工具注解的请求 When 构建 Slack 权限卡片 Then 展示只读提示且按钮不变', () => {
  const rendered = buildPermissionBlocks(permissionRequest({
    toolAnnotations: { readOnlyHint: true },
    accessSummary: '工具声明为只读操作（不应修改环境）',
  }))

  expect(contextTexts(rendered.blocks).some((text) => text.includes('工具声明为只读操作'))).toBe(true)
  expect(contextTexts(rendered.blocks).some((text) => text.includes('工具作者自述，Proma 未校验'))).toBe(true)
  expect(rendered.text).toContain('工具声明为只读操作')

  const actions = rendered.blocks.find((block) => block.type === 'actions')
  const elements = actions?.elements as { action_id: string; text: { text: string } }[]
  expect(elements.map((element) => element.action_id)).toEqual([
    'proma_permission_allow',
    'proma_permission_deny',
  ])
  // 仍然没有“始终允许”入口。
  expect(elements.map((element) => element.text.text)).toEqual(['允许一次', '拒绝'])
})

test('Given 破坏性工具注解的请求 When 构建 Slack 权限卡片 Then 展示破坏性提示', () => {
  const rendered = buildPermissionBlocks(permissionRequest({
    toolName: 'mcp__github__delete_repository',
    description: '删除仓库',
    dangerLevel: 'dangerous',
    toolAnnotations: { destructiveHint: true },
    accessSummary: '工具声明可能删除或覆盖数据',
  }))

  expect(contextTexts(rendered.blocks).some((text) => text.includes('工具声明可能删除或覆盖数据'))).toBe(true)
})

test('Given 无注解的旧请求 When 构建 Slack 权限卡片 Then 不新增提示且结构不变', () => {
  const rendered = buildPermissionBlocks(permissionRequest())

  expect(rendered.blocks).toHaveLength(4)
  expect(contextTexts(rendered.blocks)).toEqual([
    '此卡片不会提供“始终允许”。只有明确点击计划卡的“批准并自动执行本轮”才会授予该运行的自动执行权限。',
  ])
  expect(rendered.text).toBe('Proma 请求授权：搜索 GitHub 仓库')
})
