import { describe, expect, test } from 'bun:test'
import { truncate } from './truncate-utils'

describe('truncate', () => {
  test('keeps text unchanged when within limit', () => {
    expect(truncate('hello', 10)).toBe('hello')
  })

  test('truncates to maxLength and appends default ellipsis suffix', () => {
    expect(truncate('hello world', 5)).toBe('hello…')
  })

  test('accepts a custom suffix', () => {
    expect(truncate('hello world', 5, '...')).toBe('hello...')
  })

  test('handles empty text', () => {
    expect(truncate('', 5)).toBe('')
  })
})