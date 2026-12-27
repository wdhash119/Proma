import { describe, expect, test } from 'bun:test'
import { buildWorkspaceSessionEvidencePrompt } from './workspaceMemoryInitPrompt'

describe('历史会话补证据提示词', () => {
  test('Given 用户授权近 1 个月会话补证据 When 构建提示词 Then 限定范围并保留确认边界', () => {
    const prompt = buildWorkspaceSessionEvidencePrompt('1m')

    expect(prompt).toContain('最近 1 个月内')
    expect(prompt).toContain('至多 3 个近期、已完成')
    expect(prompt).not.toContain('proma:knowledge-maintenance')
    expect(prompt).not.toContain('<!-- proma:')
  })
})
