import { describe, expect, test } from 'bun:test'
import { shouldSubmitOnEnter } from './enter-submit'
import type { EnterKeyLike } from './enter-submit'

/** 构造 Enter 键事件；默认是完全干净的英文 Enter。 */
function enterEvent(overrides: Partial<EnterKeyLike['nativeEvent']> = {}): EnterKeyLike {
  return {
    key: 'Enter',
    nativeEvent: { isComposing: false, keyCode: 13, ...overrides },
  }
}

describe('shouldSubmitOnEnter', () => {
  test('Enter 且非组合态 → 提交', () => {
    expect(shouldSubmitOnEnter(enterEvent())).toBe(true)
  })

  test('Enter 但处于输入法组合态 → 不提交', () => {
    expect(shouldSubmitOnEnter(enterEvent({ isComposing: true }))).toBe(false)
  })

  test('Enter 但 keyCode 为 229（compositionend 后的确认键）→ 不提交', () => {
    expect(shouldSubmitOnEnter(enterEvent({ isComposing: false, keyCode: 229 }))).toBe(false)
  })

  test('组合态与 229 同时出现 → 不提交', () => {
    expect(shouldSubmitOnEnter(enterEvent({ isComposing: true, keyCode: 229 }))).toBe(false)
  })

  test('非 Enter 键 → 不提交', () => {
    expect(shouldSubmitOnEnter({ key: 'Escape', nativeEvent: { isComposing: false, keyCode: 27 } })).toBe(false)
    expect(shouldSubmitOnEnter({ key: 'a', nativeEvent: { isComposing: false, keyCode: 65 } })).toBe(false)
  })

  test('小写 enter 不算提交（大小写敏感）', () => {
    expect(shouldSubmitOnEnter({ key: 'enter', nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(false)
  })
})
