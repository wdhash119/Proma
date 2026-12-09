#!/usr/bin/env bun
/**
 * 检查 mock.module 跨文件冲突：同一模块被多个测试文件 mock 时，
 * Bun 的 mock.module 在同一测试进程内跨文件持续生效，后注册的 mock 会覆盖先注册的，
 * 导致先跑的用例拿到错误的依赖（全量跑失败、单跑通过）。
 *
 * 用法：bun run scripts/check-mock-module-conflicts.ts
 * 退出码：0 = 无冲突，1 = 存在冲突。
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const ROOT = join(import.meta.dir, '..')
const TEST_GLOB = /\.test\.tsx?$/

function findTestFiles(dir: string): string[] {
  const results: string[] = []
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '.git' || entry === 'dist' || entry === '.worktrees') continue
    const full = join(dir, entry)
    const stat = statSync(full)
    if (stat.isDirectory()) {
      results.push(...findTestFiles(full))
    } else if (TEST_GLOB.test(entry)) {
      results.push(full)
    }
  }
  return results
}

const MOCK_PATTERN = /mock\.module\(\s*['"]([^'"]+)['"]/g

const moduleToFiles = new Map<string, string[]>()

for (const file of findTestFiles(ROOT)) {
  const content = readFileSync(file, 'utf-8')
  let match: RegExpExecArray | null
  MOCK_PATTERN.lastIndex = 0
  while ((match = MOCK_PATTERN.exec(content)) !== null) {
    const specifier = match[1]
    const rel = relative(ROOT, file)
    if (!moduleToFiles.has(specifier)) moduleToFiles.set(specifier, [])
    moduleToFiles.get(specifier)!.push(rel)
  }
}

const conflicts = [...moduleToFiles.entries()].filter(([, files]) => files.length > 1)

if (conflicts.length === 0) {
  console.log('✓ 无 mock.module 跨文件冲突')
  process.exit(0)
}

console.error(`✗ 发现 ${conflicts.length} 个 mock.module 跨文件冲突：\n`)
for (const [specifier, files] of conflicts) {
  console.error(`  ${specifier}:`)
  for (const f of files) console.error(`    - ${f}`)
}
console.error('\n提示：同一模块被多个测试文件 mock.module 时，后注册的 mock 会覆盖先注册的，')
console.error('导致全量跑失败、单跑通过。修复方式：参数注入、合并到同一文件、或在 preload 中做进程级隔离。')
process.exit(1)