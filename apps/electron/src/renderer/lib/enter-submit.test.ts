import { describe, expect, test } from 'bun:test'
import { shouldSubmitOnEnter } from './enter-submit'

describe('shouldSubmitOnEnter', () => {
  test('Enter 且非组合态 → 提交', () => {
    expect(shouldSubmitOnEnter({ key: 'Enter', isComposing: false })).toBe(true)
  })

  test('Enter 但处于输入法组合态 → 不提交', () => {
    expect(shouldSubmitOnEnter({ key: 'Enter', isComposing: true })).toBe(false)
  })

  test('非 Enter 键 → 不提交', () => {
    expect(shouldSubmitOnEnter({ key: 'Escape', isComposing: false })).toBe(false)
    expect(shouldSubmitOnEnter({ key: 'a', isComposing: false })).toBe(false)
  })
})
