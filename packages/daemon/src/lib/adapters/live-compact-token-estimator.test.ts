import { describe, expect, test } from 'bun:test'
import { isCjkCodePoint, estimateLiveCompactTokens } from './live-compact-token-estimator'

/**
 * 旧公式（上游 `packages/live-compact/src/plan.ts` 的 estimateTokens）的本地副本。
 *
 * 只用于等价性对照：Han 基础区 + ASCII + emoji + 组合字符必须逐值相等，
 * 假名/谚文/扩展 A/兼容汉字必须按新权重。不要在这里改权重，否则对照就失去意义。
 */
function legacyEstimate(text: string): number {
  const cjk = (text.match(/[一-鿿]/g) || []).length
  return Math.ceil(cjk / 1.5 + (text.length - cjk) / 4)
}

describe('胶层 token 估算：与旧公式的等价区', () => {
  test('Given 纯 ASCII When 估算 Then 每 4 字符 1 token，与旧公式逐值相等', () => {
    for (const text of ['', 'a', 'hello', 'const alphaWidget = buildWidget();\n'.repeat(9), 'x'.repeat(1023)]) {
      expect(estimateLiveCompactTokens(text)).toBe(legacyEstimate(text))
    }
    expect(estimateLiveCompactTokens('abcd')).toBe(1)
    expect(estimateLiveCompactTokens('abcde')).toBe(2)
  })

  test('Given Han 基础区 U+4E00..U+9FFF When 估算 Then 与旧公式完全相等（含边界码点）', () => {
    const samples = [
      '一'.repeat(1),
      '一'.repeat(1500),
      '\u4e00\u9fff', // 区段两端
      '中文读取结果包含标点与换行\n'.repeat(41),
      '汉字与 ascii 混排 0123456789',
    ]
    for (const text of samples) {
      expect(estimateLiveCompactTokens(text)).toBe(legacyEstimate(text))
    }
  })

  test('Given Han/ASCII/emoji/组合字符混合 When 估算 Then 与旧公式仍然完全相等', () => {
    const samples = [
      '😀😀😀😀',
      '汉字😀😀abc',
      'e\u0301a\u0308组合',
      '👨‍👩‍👧‍👦 家庭 emoji 与 中文说明',
      `${'汉字ABC😀'.repeat(233)}${'x'.repeat(7)}`,
    ]
    for (const text of samples) {
      expect(estimateLiveCompactTokens(text)).toBe(legacyEstimate(text))
    }
  })

  test('Given emoji 与组合字符 When 逐码点累计 Then 不拆 UTF-16 边界、按完整码点计长', () => {
    // 代理对：一个码点占 2 个 UTF-16 码元 → 6/12 = 0.5 token；两个 emoji = 1 token。
    expect(estimateLiveCompactTokens('😀😀')).toBe(1)
    // 组合字符逐码点累计（e + U+0301），与旧公式按码元计数的结果一致。
    expect(estimateLiveCompactTokens('e\u0301')).toBe(legacyEstimate('e\u0301'))
    expect(estimateLiveCompactTokens('e\u0301')).toBe(1)
    // 孤立代理项（半个码点）不应抛错，仍按码元计长。
    expect(estimateLiveCompactTokens('\ud83d')).toBe(legacyEstimate('\ud83d'))
  })

  test('Given 空串 When 估算 Then 0', () => {
    expect(estimateLiveCompactTokens('')).toBe(0)
  })
})

describe('胶层 token 估算：新增 CJK 脚本', () => {
  test('Given 平假名与片假名 When 估算 Then 按 8/12 权重（旧公式只给 1/4）', () => {
    const hiragana = 'あ'.repeat(12)
    const katakana = 'ア'.repeat(12)
    expect(isCjkCodePoint('あ')).toBe(true)
    expect(isCjkCodePoint('ア')).toBe(true)
    expect(estimateLiveCompactTokens(hiragana)).toBe(8)
    expect(estimateLiveCompactTokens(katakana)).toBe(8)
    expect(legacyEstimate(hiragana)).toBe(3)
    // 半角片假名（U+FF66..U+FF9D）也在 Katakana 的 Script_Extensions 里。
    expect(isCjkCodePoint('ｱ')).toBe(true)
    expect(estimateLiveCompactTokens('ｱ'.repeat(12))).toBe(8)
  })

  test('Given 谚文 When 估算 Then 按 8/12 权重', () => {
    for (const text of ['한'.repeat(12), 'ᄒ'.repeat(12), 'ㄱ'.repeat(12)]) {
      expect(estimateLiveCompactTokens(text)).toBe(8)
      expect(legacyEstimate(text)).toBe(3)
    }
  })

  test('Given 扩展 A 与兼容汉字 When 估算 Then 按 CJK 权重（旧公式当成普通字符）', () => {
    // U+3400（扩展 A 首字）与 U+F900（兼容汉字首字）都在基础区之外：旧公式各给 3。
    for (const text of ['\u3400'.repeat(12), '\uf900'.repeat(12)]) {
      expect(isCjkCodePoint(text[0] as string)).toBe(true)
      expect(estimateLiveCompactTokens(text)).toBe(8)
      expect(legacyEstimate(text)).toBe(3)
    }
  })

  test('Given CJK 标点 When 估算 Then 随 Hiragana/Katakana 的 Script_Extensions 计入 CJK 档', () => {
    // U+3001/U+3002/U+300C 的 Script_Extensions 含 Hira/Kana，因此新公式按 8/12 计；
    // 旧公式只认 U+4E00..U+9FFF，把它们当普通字符。这是正则口径带来的已知加宽。
    for (const punctuation of ['\u3001', '\u3002', '\u300c']) {
      expect(isCjkCodePoint(punctuation)).toBe(true)
      expect(estimateLiveCompactTokens(punctuation.repeat(12))).toBe(8)
      expect(legacyEstimate(punctuation.repeat(12))).toBe(3)
    }
  })

  test('Given 日文长读文本 When 估算 Then 超过旧公式并达到 CHUNK_MIN 量级', () => {
    const text = 'カタカナのヨミトリケッカデス\n'.repeat(171)
    // 每行 14 个片假名 + 换行 = 15 个 UTF-16 码元，171 行共 2565 码元：
    // 旧公式只按 1/4 计 → 642；新公式 2394 个 CJK 码点 × 8 + 171 × 3 = 19665/12 → 1639。
    expect(legacyEstimate(text)).toBe(642)
    expect(estimateLiveCompactTokens(text)).toBe(1639)
    expect(estimateLiveCompactTokens(text)).toBeGreaterThan(1000)
  })

  test('Given 拉丁扩展与其他脚本 When 估算 Then 仍走普通字符权重', () => {
    expect(isCjkCodePoint('é')).toBe(false)
    expect(isCjkCodePoint('я')).toBe(false)
    expect(estimateLiveCompactTokens('é'.repeat(12))).toBe(3)
  })
})
describe('胶层 token 估算：Latin-1 快路（PORTING #66）', () => {
  test('Given 纯 Latin-1 文本 When 估算 Then 快路与旧公式逐值相等', () => {
    for (const text of [
      '', 'a', 'abcd', '\u0000\u007f\u0080\u00ff',
      'éüÿabc\n' + 'z'.repeat(120000),
    ]) {
      expect(estimateLiveCompactTokens(text)).toBe(legacyEstimate(text))
    }
    expect(estimateLiveCompactTokens('éüÿabc')).toBe(Math.ceil(7 / 4))
  })

  test('Given 非 Latin-1 文本 When 估算 Then 仍走逐码点路径，结果不因快路改变', () => {
    for (const text of ['😀', '😀abc', 'こんにちはabc', '汉字😀é']) {
      if (text === '😀') expect(estimateLiveCompactTokens(text)).toBe(1)
      if (text === '😀abc') expect(estimateLiveCompactTokens(text)).toBe(legacyEstimate(text))
    }
  })
})
