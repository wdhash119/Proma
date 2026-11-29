import { expect, test } from 'bun:test'
import { AgentPermissionService, type CanUseToolOptions } from './agent-permission-service'
import type { PermissionRequest, ToolAnnotationHints } from '@proma/shared'

function permissionOptions(signal: AbortSignal, toolUseID: string): CanUseToolOptions {
  return { signal, toolUseID, displayName: '删除分组', description: '删除 Todo 分组' }
}

function annotatedOptions(
  signal: AbortSignal,
  toolUseID: string,
  annotations: ToolAnnotationHints,
  description: string,
): CanUseToolOptions {
  return { signal, toolUseID, displayName: 'MCP 工具', description, annotations }
}


test('Given a destructive planning request When it is approved Then approval is single-use and cannot create a session whitelist', async () => {
  const service = new AgentPermissionService()
  const controller = new AbortController()
  let firstRequest: { requestId: string; allowAlways?: boolean } | undefined

  const firstResult = service.requestSingleApproval(
    'session-1',
    'mcp__planning__delete_group',
    { id: 'group-1', scope: 'todo' },
    permissionOptions(controller.signal, 'tool-1'),
    (request) => { firstRequest = request },
  )

  expect(firstRequest?.allowAlways).toBe(false)
  expect(service.respondToPermission(firstRequest!.requestId, 'allow', true)).toBe('session-1')
  expect((await firstResult).behavior).toBe('allow')

  let secondRequest: { requestId: string } | undefined
  const secondResult = service.createCanUseTool('session-1', (request) => { secondRequest = request })(
    'mcp__planning__delete_group',
    { id: 'group-2', scope: 'todo' },
    permissionOptions(controller.signal, 'tool-2'),
  )

  expect(secondRequest).toBeDefined()
  expect(service.respondToPermission(secondRequest!.requestId, 'deny', false)).toBe('session-1')
  expect((await secondResult).behavior).toBe('deny')
})

test('Given github 风格只读 MCP 工具（readOnlyHint 为 true）When 构建权限请求 Then 带只读展示且仍然需要用户确认', async () => {
  const service = new AgentPermissionService()
  const controller = new AbortController()
  let request: PermissionRequest | undefined

  const result = service.createCanUseTool('session-1', (req) => { request = req })(
    'mcp__github__search_repositories',
    { query: 'proma' },
    annotatedOptions(controller.signal, 'tool-1', { readOnlyHint: true, openWorldHint: true }, '搜索 GitHub 仓库'),
  )

  // readOnlyHint 不允许自动放行：仍必须走到提问分支。
  expect(request).toBeDefined()
  expect(request!.toolAnnotations).toEqual({ readOnlyHint: true, openWorldHint: true })
  expect(request!.accessSummary).toBe('工具声明为只读操作（不应修改环境）')
  // 注解不参与危险等级判定：MCP 工具仍按原有规则得到 normal。
  expect(request!.dangerLevel).toBe('normal')

  expect(service.respondToPermission(request!.requestId, 'deny', false)).toBe('session-1')
  expect((await result).behavior).toBe('deny')
})

test('Given 写工具（readOnlyHint 为 false）When 构建权限请求 Then 标记为可能修改环境数据', async () => {
  const service = new AgentPermissionService()
  const controller = new AbortController()
  let request: PermissionRequest | undefined

  const result = service.createCanUseTool('session-1', (req) => { request = req })(
    'mcp__github__create_issue',
    { title: 'bug' },
    annotatedOptions(controller.signal, 'tool-1', { readOnlyHint: false, destructiveHint: false }, '创建 GitHub Issue'),
  )

  expect(request).toBeDefined()
  expect(request!.toolAnnotations).toEqual({ readOnlyHint: false, destructiveHint: false })
  expect(request!.accessSummary).toBe('工具声明可能修改环境数据')

  expect(service.respondToPermission(request!.requestId, 'deny', false)).toBe('session-1')
  expect((await result).behavior).toBe('deny')
})

test('Given 无注解的 MCP 工具 When 构建权限请求 Then 不添加注解字段且行为与之前一致', async () => {
  const service = new AgentPermissionService()
  const controller = new AbortController()
  let request: PermissionRequest | undefined

  const result = service.createCanUseTool('session-1', (req) => { request = req })(
    'mcp__github__get_me',
    {},
    permissionOptions(controller.signal, 'tool-1'),
  )

  expect(request).toBeDefined()
  expect(request!.toolAnnotations).toBeUndefined()
  expect(request!.accessSummary).toBeUndefined()
  expect('toolAnnotations' in request!).toBe(false)
  expect('accessSummary' in request!).toBe(false)

  expect(service.respondToPermission(request!.requestId, 'deny', false)).toBe('session-1')
  expect((await result).behavior).toBe('deny')
})

test('Given 空注解对象 When 构建权限请求 Then 视为无注解且不添加字段', async () => {
  const service = new AgentPermissionService()
  const controller = new AbortController()
  let request: PermissionRequest | undefined

  const result = service.createCanUseTool('session-1', (req) => { request = req })(
    'mcp__github__get_me',
    {},
    annotatedOptions(controller.signal, 'tool-1', {}, '读取当前用户'),
  )

  expect(request).toBeDefined()
  expect('toolAnnotations' in request!).toBe(false)
  expect('accessSummary' in request!).toBe(false)
  expect(service.respondToPermission(request!.requestId, 'deny', false)).toBe('session-1')
  expect((await result).behavior).toBe('deny')
})

test('Given destructiveHint 与 readOnlyHint 同时为 true When 构建权限请求 Then 展示取更保守的破坏性提示', async () => {
  const service = new AgentPermissionService()
  const controller = new AbortController()
  let request: PermissionRequest | undefined

  const result = service.createCanUseTool('session-1', (req) => { request = req })(
    'mcp__github__delete_repository',
    { repo: 'proma' },
    annotatedOptions(controller.signal, 'tool-1', { readOnlyHint: true, destructiveHint: true }, '删除仓库'),
  )

  expect(request).toBeDefined()
  expect(request!.accessSummary).toBe('工具声明可能删除或覆盖数据')

  expect(service.respondToPermission(request!.requestId, 'deny', false)).toBe('session-1')
  expect((await result).behavior).toBe('deny')
})

test('Given 破坏性注解 When 走单次确认入口 Then 仍禁止白名单且注解不改变审批结果', async () => {
  const service = new AgentPermissionService()
  const controller = new AbortController()
  let request: PermissionRequest | undefined

  const result = service.requestSingleApproval(
    'session-1',
    'mcp__github__delete_repository',
    { repo: 'proma' },
    annotatedOptions(controller.signal, 'tool-1', { destructiveHint: true }, '删除仓库'),
    (req) => { request = req },
  )

  expect(request!.allowAlways).toBe(false)
  expect(request!.dangerLevel).toBe('dangerous')
  expect(request!.toolAnnotations).toEqual({ destructiveHint: true })
  expect(request!.accessSummary).toBe('工具声明可能删除或覆盖数据')

  expect(service.respondToPermission(request!.requestId, 'allow', true)).toBe('session-1')
  expect((await result).behavior).toBe('allow')
})
