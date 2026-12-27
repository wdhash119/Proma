/**
 * 配置目录名与缓存语义测试
 *
 * 覆盖 `getConfigDirName()` 的三层检测（PROMA_DEV → app.isPackaged → 兜底）以及两层
 * 进程级缓存的边界：目录名只派生一次直到显式复位，数据根解析按默认根键控、换 home 会重算。
 *
 * 为什么单独成文件：`config-paths-data-root.test.ts` 只测纯函数且承诺不依赖 electron；
 * 这里的用例要动 `PROMA_DEV`、home 与打包状态，属于进程级状态，隔离在同一文件里更安全。
 *
 * 两种声明打包状态的方式各有用处：`electronMockState.app.isPackaged` 走统一 mock 的
 * 布尔取值器（与真实 Electron 同形状），适合验证「mock 状态 → 目录名」的整链路；
 * `setConfigPackagedForTests` 在派生早于 mock 状态就位、或测试不想依赖 electron 形状时用。
 * 本文件两种都覆盖，且每例复位，避免进程级缓存把 `.proma-dev` 钉给后续文件。
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, existsSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { electronMockState, reclaimEnvMocks, resetEnvMocks } from './test-support/env-mocks'

// 先抢注册槽，保证下面动态加载的 config-paths 绑定「跟随 HOME 的 homedir」而不是旧的 mock。
reclaimEnvMocks()

// electron 也在抢槽之后加载，拿到的才是统一形状；`app.isPackaged` 是取值器，读取即当前状态。
const { app: electronApp } = await import('electron')

const {
  DATA_ROOT_POINTER_FILENAME,
  getConfigDir,
  getConfigDirName,
  getDefaultConfigDir,
  getPersonasPath,
  getSystemPromptsPath,
  resetConfigDirCacheForTests,
  resolveConfigDir,
  resolveExplicitConfigDirOverride,
  setConfigPackagedForTests,
} = await import('./config-paths')

const originalHome = process.env.HOME
const originalUserProfile = process.env.USERPROFILE
const originalPromaDev = process.env.PROMA_DEV
const originalPromaConfigDir = process.env.PROMA_CONFIG_DIR

let homes: string[] = []
let tempDirs: string[] = []

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'proma-dirname-'))
  homes.push(dir)
  process.env.HOME = dir
  process.env.USERPROFILE = dir
  return dir
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

beforeEach(() => {
  delete process.env.PROMA_DEV
  delete process.env.PROMA_CONFIG_DIR
  // 每例从「未派生、未覆盖」开始，避免沿用上一例或更早文件的结果。
  resetConfigDirCacheForTests()
})

afterEach(() => {
  for (const dir of homes) {
    rmSync(dir, { recursive: true, force: true })
  }
  homes = []
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true })
  }
  tempDirs = []
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = originalUserProfile
  if (originalPromaDev === undefined) delete process.env.PROMA_DEV
  else process.env.PROMA_DEV = originalPromaDev
  if (originalPromaConfigDir === undefined) delete process.env.PROMA_CONFIG_DIR
  else process.env.PROMA_CONFIG_DIR = originalPromaConfigDir
  // 复位目录名、打包覆盖与解析缓存，避免把测试状态泄漏给同进程后续文件。
  resetConfigDirCacheForTests()
  resetEnvMocks()
})

describe('配置目录名派生', () => {
  test('Given PROMA_DEV=1 When 派生 Then 开发目录优先于打包判定', () => {
    process.env.PROMA_DEV = '1'
    setConfigPackagedForTests(true)

    expect(getConfigDirName()).toBe('.proma-dev')
  })

  test('Given 打包模式 When 派生 Then 使用 .proma', () => {
    setConfigPackagedForTests(true)

    expect(getConfigDirName()).toBe('.proma')
  })

  test('Given 开发模式（未打包） When 派生 Then 使用 .proma-dev', () => {
    setConfigPackagedForTests(false)

    expect(getConfigDirName()).toBe('.proma-dev')
  })
})

describe('目录名进程级缓存', () => {
  test('Given 首次已派生 When 环境变化 Then 结果保持不变，直到显式复位', () => {
    process.env.PROMA_DEV = '1'
    expect(getConfigDirName()).toBe('.proma-dev')

    // 去掉 PROMA_DEV 后若重新派生会得到 .proma；缓存命中则仍是 .proma-dev。
    delete process.env.PROMA_DEV
    expect(getConfigDirName()).toBe('.proma-dev')

    resetConfigDirCacheForTests()
    // 无 PROMA_DEV、无覆盖时走 require('electron') 分支，真值即打包模式。
    expect(getConfigDirName()).toBe('.proma')
  })

  test('Given 覆盖打包状态 When 复位 Then 覆盖一并清除', () => {
    setConfigPackagedForTests(false)
    expect(getConfigDirName()).toBe('.proma-dev')

    resetConfigDirCacheForTests()

    expect(getConfigDirName()).toBe('.proma')
  })

  test('Given 切换 PROMA_DEV When 复位 Then 按当前环境重新派生', () => {
    process.env.PROMA_DEV = '1'
    expect(getConfigDirName()).toBe('.proma-dev')

    delete process.env.PROMA_DEV
    resetConfigDirCacheForTests()

    expect(getConfigDirName()).toBe('.proma')
  })
})

describe('electron mock 的打包状态形状', () => {
  test('Given 统一 mock 的默认状态 When 读取 app.isPackaged Then 是布尔真值而不是取值函数', () => {
    expect(typeof electronApp.isPackaged).toBe('boolean')
    expect(electronApp.isPackaged).toBe(true)
  })

  test('Given 把 mock 状态切到未打包 When 派生目录名 Then 走 .proma-dev，复位后回到 .proma', () => {
    electronMockState.app.isPackaged = false
    // 取值器读取的是可变状态，所以无需 setConfigPackagedForTests 也能驱动开发分支。
    expect(electronApp.isPackaged).toBe(false)
    expect(getConfigDirName()).toBe('.proma-dev')

    resetEnvMocks()
    resetConfigDirCacheForTests()
    expect(getConfigDirName()).toBe('.proma')
  })
})

describe('默认数据根由 home 派生', () => {
  test('Given 临时 home 与开发模式 When 拼接路径 Then 人设与系统提示词都在该根下', () => {
    const home = makeTempHome()
    process.env.PROMA_DEV = '1'
    resetConfigDirCacheForTests()

    const root = getDefaultConfigDir()
    expect(root).toBe(join(home, '.proma-dev'))
    expect(root).toBe(join(homedir(), '.proma-dev'))
    expect(getPersonasPath()).toBe(join(root, 'personas.json'))
    expect(getSystemPromptsPath()).toBe(join(root, 'system-prompts.json'))
  })

  test('Given 切换 home 但目录名已缓存 When 解析数据根 Then 解析缓存按默认根重算、目录名保持', () => {
    const firstHome = makeTempHome()
    process.env.PROMA_DEV = '1'
    resetConfigDirCacheForTests()
    expect(resolveConfigDir()).toBe(join(firstHome, '.proma-dev'))

    // 同一默认根下写入指针：解析结果已缓存，本次进程内不再跟随指针（重启才生效）。
    mkdirSync(join(firstHome, '.proma-dev'), { recursive: true })
    writeFileSync(
      join(firstHome, '.proma-dev', DATA_ROOT_POINTER_FILENAME),
      JSON.stringify({ version: 1, target: join(firstHome, 'moved'), migratedAt: '2026-12-10T00:00:00.000Z' }),
      'utf-8',
    )
    expect(resolveConfigDir()).toBe(join(firstHome, '.proma-dev'))

    const secondHome = makeTempHome()
    expect(resolveConfigDir()).toBe(join(secondHome, '.proma-dev'))
    // 目录名只派生一次，换 home 不重新判定打包状态 / PROMA_DEV。
    expect(getConfigDirName()).toBe('.proma-dev')
  })
})

describe('PROMA_CONFIG_DIR 显式覆盖', () => {
  test('Given 目录名已缓存为 .proma When 设置显式覆盖 Then 解析数据根与默认根都指向覆盖目录', () => {
    makeTempHome()
    setConfigPackagedForTests(true)
    // 先触发并固定目录名缓存，验证缓存不会绕过显式覆盖。
    expect(getConfigDirName()).toBe('.proma')

    const override = makeTempDir('proma-env-override-')
    process.env.PROMA_CONFIG_DIR = override

    expect(resolveExplicitConfigDirOverride()).toBe(override)
    expect(getDefaultConfigDir()).toBe(override)
    expect(resolveConfigDir()).toBe(override)
    expect(getPersonasPath()).toBe(join(override, 'personas.json'))
  })

  test('Given 默认根存在合法 data-root 指针 When 设置显式覆盖 Then 覆盖优先于指针', () => {
    const home = makeTempHome()
    const defaultRoot = join(home, '.proma')
    const pointerTarget = makeTempDir('proma-env-pointer-target-')
    mkdirSync(defaultRoot, { recursive: true })
    writeFileSync(
      join(defaultRoot, DATA_ROOT_POINTER_FILENAME),
      JSON.stringify({ version: 1, target: pointerTarget, migratedAt: '2026-12-20T00:00:00.000Z' }),
      'utf-8',
    )
    resetConfigDirCacheForTests()
    // 无覆盖时先确认指针生效，作为对照组。
    expect(resolveConfigDir()).toBe(pointerTarget)

    const override = makeTempDir('proma-env-override-')
    process.env.PROMA_CONFIG_DIR = override

    expect(resolveConfigDir()).toBe(override)
  })

  test('Given 显式覆盖为带尾分隔符或相对路径 When 解析 Then 归一化为绝对路径', () => {
    const override = makeTempDir('proma-env-normalize-')
    process.env.PROMA_CONFIG_DIR = `${override}${sep}`
    expect(resolveExplicitConfigDirOverride()).toBe(override)
    expect(resolveConfigDir()).toBe(override)

    process.env.PROMA_CONFIG_DIR = 'relative/proma-env-dir'
    expect(resolveExplicitConfigDirOverride()).toBe(resolve('relative/proma-env-dir'))
    expect(resolveConfigDir()).toBe(resolve('relative/proma-env-dir'))
  })

  test('Given 覆盖在两次解析间切换 When 解析 Then 缓存按覆盖键重算、清除后回退默认根', () => {
    const home = makeTempHome()
    setConfigPackagedForTests(true)
    const first = makeTempDir('proma-env-first-')
    const second = makeTempDir('proma-env-second-')

    process.env.PROMA_CONFIG_DIR = first
    expect(resolveConfigDir()).toBe(first)

    process.env.PROMA_CONFIG_DIR = second
    expect(resolveConfigDir()).toBe(second)

    delete process.env.PROMA_CONFIG_DIR
    expect(resolveConfigDir()).toBe(join(home, '.proma'))
  })

  test('Given 显式覆盖且目录不存在 When getConfigDir Then 在覆盖目录创建而不是默认根', () => {
    const home = makeTempHome()
    setConfigPackagedForTests(true)
    const override = join(makeTempDir('proma-env-create-'), 'nested')
    process.env.PROMA_CONFIG_DIR = override

    expect(getConfigDir()).toBe(override)
    expect(existsSync(override)).toBe(true)
    expect(existsSync(join(home, '.proma'))).toBe(false)
  })
})
