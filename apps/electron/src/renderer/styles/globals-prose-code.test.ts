/**
 * prose 行内代码样式的回归约束。
 *
 * 合法的斜体/粗体会包裹行内代码（如 `*见 `foo`*`），而 font-style 会继承，
 * 导致代码看起来也变成斜体。globals.css 必须让行内 code 保持正体，且只作用于
 * 非 pre 内的行内代码，不影响代码块。
 */

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const css = readFileSync(join(import.meta.dir, 'globals.css'), 'utf8')

describe('globals.css prose 行内代码', () => {
  test('给定斜体包裹行内代码 When 检查样式 Then 行内 code 不继承斜体', () => {
    expect(css).toMatch(/\.prose :not\(pre\) > code\s*\{\s*font-style:\s*normal;\s*\}/)
  })
})
