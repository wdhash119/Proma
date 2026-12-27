/**
 * Proma 胶层的本地 token 估算校准（PORTING #46）。
 *
 * 这不是上游 `packages/live-compact/src/plan.ts` 的同步改动，而是胶层自己的估算函数：
 * 上游 `estimateTokens` 只把 `[一-鿿]`（U+4E00..U+9FFF）按 CJK 加权，假名、谚文、
 * 扩展 A 与兼容汉字都落到「其他字符」的 1/4 token 档；日文长读因此被明显低估，
 * `read` 结果够不到 `CHUNK_MIN`，进不了选段器的长读轮路径。
 *
 * 权重按十二分之一 token 记账，保证整数运算：
 * - CJK（汉字各脚本、平假名/片假名、谚文）每码点 8/12 token，与上游旧公式的
 *   1/1.5（约 1.5 字符 / token）同值；
 * - 其他码点每 UTF-16 码元 3/12 token（即 4 码元 / token）。代理对按完整码点计
 *   `character.length`，组合字符逐码点累计，不拆半个代理对。
 *
 * 这只是启发式估算，不是真实 tokenizer：它用于选段/卡片收益的相对比较与
 * `CHUNK_MIN` 门槛，不参与 `usage.tokens`、压力线或模型窗口判定。
 */

/** 按脚本属性判定 CJK 码点：汉字、谚文、平假名、片假名。 */
const CJK_CODE_POINT = /\p{Script=Han}|\p{Script=Hangul}|\p{Script_Extensions=Hiragana}|\p{Script_Extensions=Katakana}/u

/** Latin-1 快路（PORTING #66，借鉴 pi-live-compact 0.1.7）：不含 CJK 脚本。 */
const NON_LATIN1 = /[^\u0000-\u00ff]/

/** 十二分之一 token 的整数权重。 */
const CJK_COST = 8
const OTHER_COST_PER_CODE_UNIT = 3
const COST_PER_TOKEN = 12

/**
 * 估算一段文本的 token 数（Proma 胶层启发式，非真实 tokenizer）。
 *
 * 与上游旧公式在「Han(U+4E00..U+9FFF) + ASCII + emoji + 组合字符」上逐值相等：
 * `cjk/1.5 + other/4` 与 `(8cjk + 3other)/12` 同值，只是把假名、谚文、扩展 A、
 * 兼容汉字从「其他」移进了 CJK 档。
 */
export function estimateLiveCompactTokens(text: string): number {
  if (!text) return 0
  const value = String(text)
  // Latin-1 内不可能命中 CJK 脚本，逐码点遍历等价于 ceil(length / 4)。
  if (!NON_LATIN1.test(value)) return Math.ceil(value.length / 4)
  let cost = 0
  for (const character of value) {
    cost += isCjkCodePoint(character) ? CJK_COST : character.length * OTHER_COST_PER_CODE_UNIT
  }
  return Math.ceil(cost / COST_PER_TOKEN)
}

/** 单个码点是否属于 CJK 脚本（供测试与调试复用）。 */
export function isCjkCodePoint(character: string): boolean {
  return CJK_CODE_POINT.test(character)
}