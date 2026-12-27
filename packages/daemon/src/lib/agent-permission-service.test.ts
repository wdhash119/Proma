/**
 * AgentPermissionService 单元测试（权限交互 IPC 退役后）。
 *
 * createCanUseTool / requestSingleApproval 已随权限交互链退役删除；
 * 本文件只覆盖存活的公共入口：respondToPermission、getPendingRequests、
 * clearSessionPending、clearSessionWhitelist。
 */

import { describe, expect, test } from 'bun:test'
import { AgentPermissionService } from './agent-permission-service'

describe('respondToPermission', () => {
  test('Given 不存在的 requestId When 应答 Then 返回 null', () => {
    const service = new AgentPermissionService()

    expect(service.respondToPermission('nonexistent', 'allow', false)).toBeNull()
    expect(service.respondToPermission('nonexistent', 'deny', true)).toBeNull()
  })
})

describe('getPendingRequests', () => {
  test('Given 无待处理请求 When 获取 Then 返回空数组', () => {
    const service = new AgentPermissionService()

    expect(service.getPendingRequests()).toEqual([])
  })
})

describe('clearSessionPending / clearSessionWhitelist', () => {
  test('Given 未知会话 When 清理 Then 不抛错', () => {
    const service = new AgentPermissionService()

    expect(() => service.clearSessionPending('unknown-session')).not.toThrow()
    expect(() => service.clearSessionWhitelist('unknown-session')).not.toThrow()
  })

  test('Given 清理后 When 再获取待处理请求 Then 仍为空', () => {
    const service = new AgentPermissionService()

    service.clearSessionPending('session-1')
    expect(service.getPendingRequests()).toEqual([])
  })
})
