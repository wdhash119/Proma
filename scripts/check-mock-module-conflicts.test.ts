import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  canonicalModuleKey,
  evaluateAgainstBaseline,
  findMockConflicts,
  findTestFiles,
  formatBaseline,
  loadBaseline,
  main,
  type ScanWarning,
} from './check-mock-module-conflicts'

/**
 * 检查脚本自身的自测：用合成夹具复现审查报告里的四类误报/漏报与崩溃场景。
 *
 * 夹具源码里不写连续的 `mock.module(` 字面量（用拼接生成），避免自测文件本身
 * 被真实仓库扫描时误算成 mock 点。
 */
function mockCall(specifier: string): string {
  return ['mock', '.module(', `'${specifier}'`, ', () => ({ ping: () => 42 }))'].join('')
}

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'proma-mock-conflicts-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function writeTestFile(relativePath: string, source: string): string {
  const full = join(root, relativePath)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, `${source}\n`, 'utf8')
  return full
}

function writeBaseline(conflicts: Record<string, string[]>): string {
  const path = join(root, 'baseline.json')
  writeFileSync(path, `${JSON.stringify({ _note: '自测夹具', conflicts }, null, 2)}\n`, 'utf8')
  return path
}

function silentMain(argv: string[], baselinePath: string): number {
  return main(argv, {
    root,
    baselinePath,
    log: () => {},
    logError: () => {},
  })
}

describe('specifier 归一化', () => {
  test('Given 相对 specifier 与带扩展名的同一路径 When 归一化 Then 落到同一个键', () => {
    const fromFile = join(root, 'a', 'b', 'x.test.ts')
    expect(canonicalModuleKey('../../zzmod', fromFile, root)).toBe('zzmod')
    expect(canonicalModuleKey('../../zzmod.ts', fromFile, root)).toBe('zzmod')
  })

  test('Given 不同目录的同名相对路径 When 归一化 Then 键不同（不误报）', () => {
    const left = canonicalModuleKey('./local-config', join(root, 'pkg-a', 'x.test.ts'), root)
    const right = canonicalModuleKey('./local-config', join(root, 'pkg-b', 'x.test.ts'), root)
    expect(left).toBe('pkg-a/local-config')
    expect(right).toBe('pkg-b/local-config')
    expect(left).not.toBe(right)
  })

  test("Given '@/types/x' 与它对应的相对路径 When 归一化 Then 指向同一模块", () => {
    const aliased = canonicalModuleKey('@/types/x', join(root, 'apps/electron/src/main/lib/a.test.ts'), root)
    const relativePath = canonicalModuleKey(
      '../../types/x',
      join(root, 'apps/electron/src/main/lib/a.test.ts'),
      root,
    )
    expect(aliased).toBe('apps/electron/src/types/x')
    expect(relativePath).toBe(aliased)
  })

  test("Given 'os' 与 'node:os' When 归一化 Then 视为同一内置模块", () => {
    const fromFile = join(root, 'x.test.ts')
    expect(canonicalModuleKey('os', fromFile, root)).toBe(canonicalModuleKey('node:os', fromFile, root))
  })

  test('Given 裸包名 When 归一化 Then 原样保留', () => {
    expect(canonicalModuleKey('electron', join(root, 'x.test.ts'), root)).toBe('electron')
  })
})

describe('冲突检测', () => {
  test('Given 同一文件重复 mock 同一模块 When 扫描 Then 不算冲突', () => {
    writeTestFile('a.test.ts', `${mockCall('./local-config')}\n${mockCall('./local-config')}`)

    const warnings: ScanWarning[] = []
    const files = findTestFiles(root, root, warnings)
    expect(findMockConflicts(files, root, warnings)).toEqual([])
  })

  test("Given 两个目录各自 mock 自己的 './local-config' When 扫描 Then 不算冲突", () => {
    writeTestFile('pkg-a/a.test.ts', mockCall('./local-config'))
    writeTestFile('pkg-b/b.test.ts', mockCall('./local-config'))

    const warnings: ScanWarning[] = []
    const files = findTestFiles(root, root, warnings)
    expect(findMockConflicts(files, root, warnings)).toEqual([])
  })

  test("Given '../../zzmod' 与 '../../zzmod.ts' 分别在不同文件 When 扫描 Then 报同一冲突", () => {
    writeTestFile('deep/a/first.test.ts', mockCall('../../zzmod'))
    writeTestFile('deep/b/second.test.ts', mockCall('../../zzmod.ts'))

    const warnings: ScanWarning[] = []
    const files = findTestFiles(root, root, warnings)
    const conflicts = findMockConflicts(files, root, warnings)

    expect(conflicts).toHaveLength(1)
    expect(conflicts[0]?.module).toBe('zzmod')
    expect(conflicts[0]?.files).toEqual(['deep/a/first.test.ts', 'deep/b/second.test.ts'])
  })

  test('Given 真实冲突 When 无 baseline Then 退出码为 1', () => {
    writeTestFile('a.test.ts', mockCall('./shared'))
    writeTestFile('b.test.ts', mockCall('./shared'))

    expect(silentMain([], join(root, 'missing-baseline.json'))).toBe(1)
  })

  test('Given 冲突已被 baseline 收录 When 检查 Then 退出码为 0', () => {
    writeTestFile('a.test.ts', mockCall('./shared'))
    writeTestFile('b.test.ts', mockCall('./shared'))
    const baselinePath = writeBaseline({ shared: ['a.test.ts', 'b.test.ts'] })

    expect(silentMain([], baselinePath)).toBe(0)
  })

  test('Given baseline 已收录但新增第三个 mock 文件 When 检查 Then 仍报新增冲突（退出码 1）', () => {
    writeTestFile('a.test.ts', mockCall('./shared'))
    writeTestFile('b.test.ts', mockCall('./shared'))
    writeTestFile('c.test.ts', mockCall('./shared'))
    const baselinePath = writeBaseline({ shared: ['a.test.ts', 'b.test.ts'] })

    expect(silentMain([], baselinePath)).toBe(1)
  })

  test('Given baseline 多收录了文件且有未收录文件 When 判定 Then 新增冲突与可收缩条目同时报出', () => {
    const baseline = { conflicts: { shared: ['a.test.ts', 'b.test.ts'] } }
    const evaluation = evaluateAgainstBaseline(
      [{ module: 'shared', files: ['a.test.ts', 'c.test.ts'] }],
      baseline,
    )

    expect(evaluation.covered).toEqual([])
    expect(evaluation.newConflicts).toEqual([{ module: 'shared', files: ['a.test.ts', 'c.test.ts'] }])
    expect(evaluation.staleEntries.join()).toContain('b.test.ts')
  })

  test('Given baseline 排序 When 输出 Then 键与文件都稳定排序', () => {
    const text = formatBaseline(
      [
        { module: 'b', files: ['z.test.ts', 'a.test.ts'] },
        { module: 'a', files: ['m.test.ts', 'n.test.ts'] },
      ],
      '说明',
    )
    const parsed = JSON.parse(text) as { conflicts: Record<string, string[]> }
    expect(Object.keys(parsed.conflicts)).toEqual(['a', 'b'])
    expect(parsed.conflicts['b']).toEqual(['a.test.ts', 'z.test.ts'])
    expect(text.endsWith('\n')).toBe(true)
  })

  test('Given baseline 损坏 When 加载 Then 抛错（由入口映射为退出码 2）', () => {
    const path = join(root, 'broken-baseline.json')
    writeFileSync(path, '{ not json', 'utf8')

    expect(() => loadBaseline(path)).toThrow()
  })
})

describe('文件系统容错', () => {
  test('Given 悬空符号链接 When 扫描 Then 不崩溃、记录告警且继续扫描其它文件', () => {
    writeTestFile('a.test.ts', mockCall('./shared'))
    writeTestFile('b.test.ts', mockCall('./shared'))
    const linkPath = join(root, 'dangling-link')
    let linked = true
    try {
      symlinkSync(join(root, 'does-not-exist-target'), linkPath)
    } catch {
      // Windows 未开启开发者模式时无法创建符号链接，跳过该边界用例
      linked = false
    }
    if (!linked) return

    const warnings: ScanWarning[] = []
    const files = findTestFiles(root, root, warnings)

    expect(files.map((file) => file.replace(/\\/g, '/'))).toHaveLength(2)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]?.path).toBe('dangling-link')

    // 崩溃不能被误读成「发现冲突」：这里应正常返回冲突退出码 1，而不是抛错。
    expect(silentMain([], join(root, 'missing-baseline.json'))).toBe(1)
  })
})
