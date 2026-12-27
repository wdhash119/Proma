import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  collectOwnAsarArchives,
  installAsarFsGuard,
  type FsModuleLike,
} from './asar-fs-guard'

type FsCall = (...args: unknown[]) => unknown

interface RecordedCall {
  label: 'patched' | 'raw'
  method: string
  args: unknown[]
}

function createFakeFs(label: 'patched' | 'raw', calls: RecordedCall[]): FsModuleLike {
  const record = (method: string, args: unknown[]): string => {
    calls.push({ label, method, args })
    return `${label}.${method}`
  }
  const syncMethod = (method: string): FsCall => (...args: unknown[]) => record(method, args)
  const asyncMethod = (method: string): FsCall => async (...args: unknown[]) => record(method, args)
  const realpathSync = syncMethod('realpathSync') as FsCall & { native?: FsCall }
  realpathSync.native = syncMethod('realpathSync.native')

  return {
    statSync: syncMethod('statSync'),
    existsSync: syncMethod('existsSync'),
    readFileSync: syncMethod('readFileSync'),
    readdirSync: syncMethod('readdirSync'),
    copyFileSync: syncMethod('copyFileSync'),
    renameSync: syncMethod('renameSync'),
    realpathSync,
    promises: {
      stat: asyncMethod('promises.stat'),
      readFile: asyncMethod('promises.readFile'),
    },
  }
}

function asCall(module: FsModuleLike, name: string): FsCall {
  const value = module[name]
  if (typeof value !== 'function') throw new Error(`fake fs 缺少方法 ${name}`)
  return value as FsCall
}

function promisesOf(module: FsModuleLike): FsModuleLike {
  const value = module.promises
  if (!value || typeof value !== 'object') throw new Error('fake fs 缺少 promises')
  return value as FsModuleLike
}

const ownArchive = resolve('proma-asar-guard-fixtures', 'resources', 'app.asar')
const insideOwnArchive = join(ownArchive, 'dist', 'main.cjs')
const appAsarUnpacked = join(resolve('proma-asar-guard-fixtures', 'resources'), 'app.asar.unpacked', 'a.node')
const userAsar = resolve('proma-asar-guard-fixtures', 'out', 'win-unpacked', 'resources', 'default_app.asar')
const userAsarSibling = resolve('proma-asar-guard-fixtures', 'out', 'win-unpacked', 'resources', 'app.asar')

function setup(): {
  patchedFs: FsModuleLike
  rawFs: FsModuleLike
  calls: RecordedCall[]
  dispose: () => void
  wrappedMethods: string[]
} {
  const calls: RecordedCall[] = []
  const patchedFs = createFakeFs('patched', calls)
  const rawFs = createFakeFs('raw', calls)
  const handle = installAsarFsGuard({
    ownArchivePaths: [ownArchive],
    patchedFs,
    rawFs,
  })
  return { patchedFs, rawFs, calls, dispose: handle.dispose, wrappedMethods: handle.wrappedMethods }
}

describe('用户文件 asar 隔离 fs 路由', () => {
  test('Given 工作区里的 .asar 文件 When statSync/readFileSync/readdirSync Then 全部走 original-fs 原生实现', () => {
    const { patchedFs, calls } = setup()

    expect(asCall(patchedFs, 'statSync')(userAsar)).toBe('raw.statSync')
    expect(asCall(patchedFs, 'readFileSync')(userAsar)).toBe('raw.readFileSync')
    expect(asCall(patchedFs, 'readdirSync')(userAsar)).toBe('raw.readdirSync')
    expect(calls.map((item) => item.label)).toEqual(['raw', 'raw', 'raw'])
  })

  test('Given 自身 app.asar 内的资源路径 When 访问 Then 继续走 Electron asar 补丁 fs', () => {
    const { patchedFs, calls } = setup()

    expect(asCall(patchedFs, 'statSync')(insideOwnArchive)).toBe('patched.statSync')
    expect(asCall(patchedFs, 'existsSync')(insideOwnArchive)).toBe('patched.existsSync')
    expect(calls.every((item) => item.label === 'patched')).toBe(true)
  })

  test('Given app.asar.unpacked 目录或普通路径 When 访问 Then 不误判为自身归档（边界匹配）', () => {
    const { patchedFs } = setup()

    expect(asCall(patchedFs, 'statSync')(appAsarUnpacked)).toBe('raw.statSync')
    expect(asCall(patchedFs, 'statSync')(resolve('proma-asar-guard-fixtures', 'readme.md'))).toBe('raw.statSync')
  })

  test('Given 相对路径、URL、Buffer 等 PathLike 形态 When 指向所在位置不同 Then 路由结果一致', () => {
    const { patchedFs } = setup()

    expect(asCall(patchedFs, 'statSync')(relative(process.cwd(), insideOwnArchive))).toBe('patched.statSync')
    expect(asCall(patchedFs, 'statSync')(pathToFileURL(userAsar))).toBe('raw.statSync')
    expect(asCall(patchedFs, 'statSync')(pathToFileURL(insideOwnArchive))).toBe('patched.statSync')
    expect(asCall(patchedFs, 'statSync')(Buffer.from(userAsar))).toBe('raw.statSync')
  })

  test('Given 双路径 API When 任一参数位于自身归档 Then 整次调用交给补丁 fs，否则原生 fs', () => {
    const { patchedFs } = setup()

    expect(asCall(patchedFs, 'copyFileSync')(userAsar, userAsarSibling)).toBe('raw.copyFileSync')
    expect(asCall(patchedFs, 'copyFileSync')(userAsar, insideOwnArchive)).toBe('patched.copyFileSync')
    expect(asCall(patchedFs, 'renameSync')(userAsar, userAsarSibling)).toBe('raw.renameSync')
  })

  test('Given 非路径参数（fd） When 调用 Then 保持原有补丁实现，不被误判为路径', () => {
    const { patchedFs } = setup()

    expect(asCall(patchedFs, 'readFileSync')(42)).toBe('patched.readFileSync')
  })

  test('Given fs.promises 访问用户 .asar 与自身归档 Then 路由与同步 API 一致', async () => {
    const { patchedFs, calls } = setup()
    const promisesFs = promisesOf(patchedFs)

    expect(await asCall(promisesFs, 'stat')(userAsar)).toBe('raw.promises.stat')
    expect(await asCall(promisesFs, 'readFile')(insideOwnArchive)).toBe('patched.promises.readFile')
    expect(calls.map((item) => item.label)).toEqual(['raw', 'patched'])
  })

  test('Given realpath.native 等函数静态属性 When 调用 Then 同样执行路径路由', () => {
    const { patchedFs } = setup()
    const realpathSync = asCall(patchedFs, 'realpathSync') as FsCall & { native?: FsCall }

    expect(typeof realpathSync.native).toBe('function')
    expect(realpathSync.native?.(userAsar)).toBe('raw.realpathSync.native')
    expect(realpathSync.native?.(insideOwnArchive)).toBe('patched.realpathSync.native')
  })

  test('Given 守卫已安装 When dispose Then fs 与 fs.promises 方法恢复为原始引用', () => {
    const calls: RecordedCall[] = []
    const patchedFs = createFakeFs('patched', calls)
    const rawFs = createFakeFs('raw', calls)
    const originalStatSync = patchedFs.statSync
    const originalPromiseStat = promisesOf(patchedFs).stat

    const handle = installAsarFsGuard({ ownArchivePaths: [ownArchive], patchedFs, rawFs })
    expect(handle.wrappedMethods).toContain('fs.statSync')
    expect(handle.wrappedMethods).toContain('fs.promises.stat')
    expect(patchedFs.statSync).not.toBe(originalStatSync)

    handle.dispose()
    expect(patchedFs.statSync).toBe(originalStatSync)
    expect(promisesOf(patchedFs).stat).toBe(originalPromiseStat)
  })
})

describe('入口接入契约', () => {
  test('Given 主进程入口 When 加载模块 Then 守卫在 electron 与其余业务导入之前执行', () => {
    const source = readFileSync(join(import.meta.dir, '../../../../apps/electron/src/main/index.ts'), 'utf8')
    const guardIndex = source.indexOf("import '@proma/daemon/lib/install-asar-fs-guard'")
    const electronIndex = source.indexOf("from 'electron'")

    expect(guardIndex).toBeGreaterThan(-1)
    expect(electronIndex).toBeGreaterThan(guardIndex)
  })

  test('Given Agent runtime 入口 When 加载模块 Then 守卫先于其余导入执行', () => {
    const source = readFileSync(join(import.meta.dir, '../../../../apps/electron/src/utility/agent-runtime.ts'), 'utf8')
    const guardIndex = source.indexOf("import '@proma/daemon/lib/install-asar-fs-guard'")
    const cryptoIndex = source.indexOf("from 'node:crypto'")

    expect(guardIndex).toBeGreaterThan(-1)
    expect(cryptoIndex).toBeGreaterThan(guardIndex)
  })
})

describe('自身 asar 归档路径探测', () => {
  test('Given 打包后的入口文件路径 When 探测 Then 回溯出 app.asar 根路径并去重', () => {
    const root = resolve('proma-asar-guard-fixtures', 'resources', 'app.asar')
    const entry = join(root, 'dist', 'main.cjs')

    expect(collectOwnAsarArchives([entry, join(root, 'dist')])).toEqual([root])
  })

  test('Given 开发模式目录（无 .asar 路径段） When 探测 Then 返回空数组', () => {
    expect(collectOwnAsarArchives([resolve('proma-asar-guard-fixtures', 'apps', 'electron', 'dist')])).toEqual([])
  })

  test('Given app.asar.unpacked 或 .asar 后缀伪装路径 When 探测 Then 不视为 asar 归档', () => {
    const unpacked = resolve('proma-asar-guard-fixtures', 'resources', 'app.asar.unpacked', 'dist')
    const fake = resolve('proma-asar-guard-fixtures', 'app.asar.backup', 'dist')

    expect(collectOwnAsarArchives([unpacked, fake])).toEqual([])
  })
})
