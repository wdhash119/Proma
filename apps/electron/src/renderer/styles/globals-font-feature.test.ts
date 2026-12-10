/**
 * 全局字体特性的回归约束。
 *
 * 背景：:root 的 font-feature-settings 会持续作用到兜底字体。Windows 上
 * U+2714（✔）由 Segoe UI Symbol 渲染，而该字体自带的 ss03 特性会把
 * uni2714 替换成 u1F4E2（📢）、uni2718 替换成 u1F4E3（📣），导致思考
 * 内容里的对勾显示成小喇叭。请求 ss03 的收益为零（Inter 子集没有该特性），
 * 因此这里锁死：不得在全局特性里重新引入 ss03。
 */

import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const css = readFileSync(join(import.meta.dir, 'globals.css'), 'utf8')

/** 抽出 stylesheet 里所有 font-feature-settings 的声明值。 */
function collectFeatureValues(source: string): string[] {
  return [...source.matchAll(/font-feature-settings:\s*([^;]+);/g)].map((match) => match[1]!.trim())
}

describe('globals.css 字体特性', () => {
  it('不请求 ss03，避免兜底字体把 ✔ 替换成 📢', () => {
    const values = collectFeatureValues(css)
    expect(values.length).toBeGreaterThan(0)
    for (const value of values) {
      expect(value).not.toContain('ss03')
    }
  })

  it('保留 calt 与 tnum 两个实际存在的特性', () => {
    const values = collectFeatureValues(css)
    expect(values.some((value) => value.includes("'calt'") && value.includes("'tnum'"))).toBe(true)
  })
})