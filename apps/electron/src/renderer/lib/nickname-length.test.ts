import { describe, expect, test } from 'bun:test'
import { countNicknameCharacters, isNicknameValid } from './nickname-length'

describe('countNicknameCharacters', () => {
  test('ASCII 按字符计数', () => {
    expect(countNicknameCharacters('abc')).toBe(3)
  })

  test('CJK 按字符计数', () => {
    expect(countNicknameCharacters('张三')).toBe(2)
  })

  test('emoji（增补平面）按 1 个字符计数，而非 2 个 UTF-16 码元', () => {
    expect(countNicknameCharacters('🎉')).toBe(1)
    expect(countNicknameCharacters('a🎉b')).toBe(3)
  })
})

describe('isNicknameValid', () => {
  test('空或纯空白 → 非法', () => {
    expect(isNicknameValid('', 30)).toBe(false)
    expect(isNicknameValid('   ', 30)).toBe(false)
  })

  test('字符数未超限 → 合法', () => {
    expect(isNicknameValid('张三', 30)).toBe(true)
  })

  test('30 个 emoji 的昵称按码点合法，但 UTF-16 长度是 60（故输入框不用 maxLength 截断）', () => {
    const nickname = '🎉'.repeat(30)
    expect(nickname.length).toBe(60)
    expect(countNicknameCharacters(nickname)).toBe(30)
    expect(isNicknameValid(nickname, 30)).toBe(true)
  })

  test('字符数超限 → 非法（按码点而非 UTF-16 码元）', () => {
    expect(isNicknameValid('a'.repeat(31), 30)).toBe(false)
    expect(isNicknameValid('🎉'.repeat(31), 30)).toBe(false)
    expect(isNicknameValid('🎉'.repeat(30), 30)).toBe(true)
  })
})
