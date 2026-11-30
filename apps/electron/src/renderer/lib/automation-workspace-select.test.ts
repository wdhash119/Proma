/**
 * 定时任务默认工作区选择回归测试。
 *
 * 当前项目是管家时必须回退首个普通项目，绝不能把已过滤的 steward ID 写进表单。
 */

import { describe, expect, test } from 'bun:test'
import { resolveDefaultAutomationWorkspaceId } from './automation-workspace-select'

const normalA = { id: 'ws-a' }
const normalB = { id: 'ws-b' }

describe('resolveDefaultAutomationWorkspaceId', () => {
  test('Given 当前项目在可选列表 When 解析默认项目 Then 沿用当前项目', () => {
    expect(resolveDefaultAutomationWorkspaceId([normalA, normalB], 'ws-b')).toBe('ws-b')
  })

  test('Given 当前项目是管家（已被过滤） When 解析默认项目 Then 回退首个普通项目', () => {
    expect(resolveDefaultAutomationWorkspaceId([normalA, normalB], 'ws-steward')).toBe('ws-a')
  })

  test('Given 没有当前项目 When 解析默认项目 Then 取首个普通项目', () => {
    expect(resolveDefaultAutomationWorkspaceId([normalA, normalB], null)).toBe('ws-a')
  })

  test('Given 当前项目为空字符串 When 解析默认项目 Then 视为未选择', () => {
    expect(resolveDefaultAutomationWorkspaceId([normalB], '')).toBe('ws-b')
  })

  test('Given 没有普通项目 When 解析默认项目 Then 返回 undefined', () => {
    expect(resolveDefaultAutomationWorkspaceId([], 'ws-steward')).toBeUndefined()
  })
})
