import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SKIPPED_OPTIONAL_PACKAGES, syncRuntimeDeps } from './sync-runtime-deps'

/** 在临时目录里写一个最小 npm 包（只有 package.json），用于构造同步闭包。 */
async function writeFixturePackage(
  nodeModulesDir: string,
  packageName: string,
  manifest: { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> } = {},
): Promise<void> {
  const packageDir = packageName.startsWith('@')
    ? join(nodeModulesDir, ...packageName.split('/'))
    : join(nodeModulesDir, packageName)
  await mkdir(packageDir, { recursive: true })
  await writeFile(
    join(packageDir, 'package.json'),
    JSON.stringify({ name: packageName, version: '1.0.0', ...manifest }),
  )
  await writeFile(join(packageDir, 'index.js'), `module.exports = ${JSON.stringify(packageName)}\n`)
}

describe('syncRuntimeDeps 的 optional 依赖跳过名单', () => {
  test('跳过名单至少包含 @napi-rs/canvas', () => {
    expect(SKIPPED_OPTIONAL_PACKAGES.has('@napi-rs/canvas')).toBe(true)
  })
})

describe('syncRuntimeDeps', () => {
  let workDir: string
  let sourceNodeModules: string
  let targetNodeModules: string

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'sync-runtime-deps-'))
    sourceNodeModules = join(workDir, 'source', 'node_modules')
    targetNodeModules = join(workDir, 'target', 'node_modules')
    await mkdir(sourceNodeModules, { recursive: true })
  })

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true })
  })

  test('Given 依赖声明了跳过名单内的 optional 包 When 同步 Then 不复制它且计入 skippedOptionalPackages', async () => {
    await writeFixturePackage(sourceNodeModules, 'fixture-root', {
      dependencies: { 'fixture-child': '1.0.0' },
      optionalDependencies: { '@napi-rs/canvas': '^1.0.13', 'fixture-missing-optional': '1.0.0' },
    })
    await writeFixturePackage(sourceNodeModules, 'fixture-child')
    // 真实环境中 @napi-rs/canvas 已安装，必须依赖名单而不是「解析不到」来跳过
    await writeFixturePackage(sourceNodeModules, '@napi-rs/canvas')

    const result = syncRuntimeDeps({
      sourceNodeModules,
      targetNodeModules,
      externalRuntimePackages: ['fixture-root'],
    })

    expect(result.copiedPackageCount).toBe(2)
    expect(result.skippedOptionalPackages).toContain('@napi-rs/canvas')
    // 未命中名单且确实缺失的 optional 依赖仍按原逻辑计入 skipped
    expect(result.skippedOptionalPackages).toContain('fixture-missing-optional')
    expect(existsSync(join(targetNodeModules, 'fixture-root', 'package.json'))).toBe(true)
    expect(existsSync(join(targetNodeModules, 'fixture-child', 'package.json'))).toBe(true)
    expect(existsSync(join(targetNodeModules, '@napi-rs'))).toBe(false)
  })

  test('Given 存在非名单内的 optional 依赖 When 同步 Then 正常复制到目标目录', async () => {
    await writeFixturePackage(sourceNodeModules, 'fixture-root', {
      optionalDependencies: { 'fixture-optional-present': '1.0.0' },
    })
    await writeFixturePackage(sourceNodeModules, 'fixture-optional-present')

    const result = syncRuntimeDeps({
      sourceNodeModules,
      targetNodeModules,
      externalRuntimePackages: ['fixture-root'],
    })

    expect(result.skippedOptionalPackages).toEqual([])
    expect(existsSync(join(targetNodeModules, 'fixture-optional-present', 'package.json'))).toBe(true)
  })

  test('Given 缺少必需依赖 When 同步 Then 抛出明确错误', async () => {
    await writeFixturePackage(sourceNodeModules, 'fixture-root', {
      dependencies: { 'fixture-required-missing': '1.0.0' },
    })

    expect(() =>
      syncRuntimeDeps({
        sourceNodeModules,
        targetNodeModules,
        externalRuntimePackages: ['fixture-root'],
      }),
    ).toThrow('缺少运行时依赖: fixture-required-missing')
  })

  test('Given cleanTarget 为 false When 同步 Then 保留目标目录已有文件', async () => {
    await writeFixturePackage(sourceNodeModules, 'fixture-root')
    await mkdir(targetNodeModules, { recursive: true })
    await writeFile(join(targetNodeModules, 'keep.txt'), 'keep')

    syncRuntimeDeps({
      sourceNodeModules,
      targetNodeModules,
      externalRuntimePackages: ['fixture-root'],
      cleanTarget: false,
    })

    expect(existsSync(join(targetNodeModules, 'keep.txt'))).toBe(true)
    expect(existsSync(join(targetNodeModules, 'fixture-root', 'package.json'))).toBe(true)
  })
})
