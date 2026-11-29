import { describe, expect, test } from 'bun:test'
import { buildRetryInBranchCarriedNote } from './retry-in-branch-note'

describe('「从此处重新问」带入提示', () => {
  test('Given 有附件且无引用 When 构建提示 Then 只说明附件已带入', () => {
    expect(buildRetryInBranchCarriedNote(2, false)).toBe('原消息的附件已带入输入框')
  })

  test('Given 有附件且有引用 When 构建提示 Then 同时说明引用不带入', () => {
    expect(buildRetryInBranchCarriedNote(1, true)).toBe('附件已带入，引用片段不会带入分支')
  })

  test('Given 无附件但有引用 When 构建提示 Then 明确提示引用不会带入', () => {
    const note = buildRetryInBranchCarriedNote(0, true)

    expect(note).toBeDefined()
    expect(note).toContain('引用')
    expect(note).toContain('不会带入')
  })

  test('Given 无附件且无引用 When 构建提示 Then 不显示额外说明', () => {
    expect(buildRetryInBranchCarriedNote(0, false)).toBeUndefined()
  })
})
