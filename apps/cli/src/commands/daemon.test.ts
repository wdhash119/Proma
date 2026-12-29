import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  buildWindowsPowerShellStartCommand,
  quotePowerShellSingleQuoted,
  quoteWindowsCommandLineArgument,
  resolveBunRuntime,
  resolveDaemonEntry,
  resolveDaemonSpawn,
  resolveDaemonSpawnOptions,
  resolveWindowsPowerShellPath,
  shouldAbortDaemonStartWait,
  waitForDaemonStop,
} from './daemon'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'proma-daemon-test-'))
  tempDirs.push(dir)
  return dir
}

function createFile(filePath: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, '')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('resolveDaemonEntry', () => {
  test('monorepo 内优先解析完整业务版源码入口', () => {
    const root = makeTempDir()
    const moduleDir = join(root, 'apps/cli/src/commands')
    mkdirSync(moduleDir, { recursive: true })
    const headlessEntry = join(root, 'apps/electron/src/headless/proma-daemon.ts')
    createFile(headlessEntry)
    createFile(join(root, 'packages/daemon/src/bin/proma-daemon.ts'))

    const entry = resolveDaemonEntry({
      moduleDir,
      cwd: join(root, 'unrelated'),
      resourcesPath: '',
    })

    expect(entry).toEqual({ path: resolve(headlessEntry), format: 'typescript' })
  })

  test('monorepo 内完整入口缺失时回退最小 daemon 源码入口', () => {
    const root = makeTempDir()
    const moduleDir = join(root, 'apps/cli/src/commands')
    mkdirSync(moduleDir, { recursive: true })
    const minimalEntry = join(root, 'packages/daemon/src/bin/proma-daemon.ts')
    createFile(minimalEntry)

    const entry = resolveDaemonEntry({
      moduleDir,
      cwd: join(root, 'unrelated'),
      resourcesPath: '',
    })

    expect(entry).toEqual({ path: resolve(minimalEntry), format: 'typescript' })
  })

  test('模块相对路径不可用时按 cwd 解析 monorepo 源码入口', () => {
    const root = makeTempDir()
    const moduleDir = join(root, 'packed/cli')
    const cwd = join(root, 'repo')
    const headlessEntry = join(cwd, 'apps/electron/src/headless/proma-daemon.ts')
    createFile(headlessEntry)

    const entry = resolveDaemonEntry({ moduleDir, cwd, resourcesPath: '' })

    expect(entry).toEqual({ path: resolve(headlessEntry), format: 'typescript' })
  })

  test('安装包内通过 process.resourcesPath 定位 app.asar 的打包入口', () => {
    const installRoot = makeTempDir()
    const resourcesPath = join(installRoot, 'resources')
    const moduleDir = join(resourcesPath, 'bin')
    mkdirSync(moduleDir, { recursive: true })
    const bundledEntry = join(resourcesPath, 'app.asar/dist/proma-daemon.cjs')
    createFile(bundledEntry)

    const entry = resolveDaemonEntry({ moduleDir, cwd: installRoot, resourcesPath })

    expect(entry).toEqual({ path: resolve(bundledEntry), format: 'bundled-cjs' })
  })

  test('没有 resourcesPath 时从 resources/bin 模块目录回推 ../app.asar', () => {
    const installRoot = makeTempDir()
    const resourcesPath = join(installRoot, 'resources')
    const moduleDir = join(resourcesPath, 'bin')
    mkdirSync(moduleDir, { recursive: true })
    const bundledEntry = join(resourcesPath, 'app.asar/dist/proma-daemon.cjs')
    createFile(bundledEntry)

    const entry = resolveDaemonEntry({ moduleDir, cwd: installRoot, resourcesPath: '' })

    expect(entry).toEqual({ path: resolve(bundledEntry), format: 'bundled-cjs' })
  })

  test('安装版 CLI 在源码仓库目录下运行时优先选自带 app.asar 入口，不被 cwd 的 .ts 劫持', () => {
    const root = makeTempDir()
    const installRoot = join(root, 'installed')
    const resourcesPath = join(installRoot, 'resources')
    const moduleDir = join(resourcesPath, 'bin')
    mkdirSync(moduleDir, { recursive: true })
    const bundledEntry = join(resourcesPath, 'app.asar/dist/proma-daemon.cjs')
    createFile(bundledEntry)

    // cwd 恰好是 Proma 源码仓库根目录
    const repoCwd = join(root, 'repo')
    createFile(join(repoCwd, 'apps/electron/src/headless/proma-daemon.ts'))

    const entry = resolveDaemonEntry({ moduleDir, cwd: repoCwd, resourcesPath: '' })

    expect(entry).toEqual({ path: resolve(bundledEntry), format: 'bundled-cjs' })
  })

  test('PROMA_DAEMON_ENTRY 环境变量可显式覆盖入口选择', () => {
    const root = makeTempDir()
    const customEntry = join(root, 'custom/proma-daemon.cjs')
    createFile(customEntry)

    const entry = resolveDaemonEntry({
      moduleDir: join(root, 'empty/bin'),
      cwd: join(root, 'empty/cwd'),
      resourcesPath: '',
      env: { PROMA_DAEMON_ENTRY: customEntry },
    })

    expect(entry).toEqual({ path: resolve(customEntry), format: 'bundled-cjs' })
  })

  test('所有候选都缺失时抛出包含候选路径的可读错误', () => {
    const root = makeTempDir()
    const moduleDir = join(root, 'empty/bin')
    const cwd = join(root, 'empty/cwd')
    const expectedCandidate = resolve(moduleDir, '../../../../apps/electron/src/headless/proma-daemon.ts')

    let caught: unknown
    try {
      resolveDaemonEntry({ moduleDir, cwd, resourcesPath: '' })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(Error)
    const message = (caught as Error).message
    expect(message).toContain('未找到 proma-daemon 入口文件')
    expect(message).toContain(expectedCandidate)
    expect(message).toContain(resolve(cwd, 'apps/electron/src/headless/proma-daemon.ts'))
    expect(message).toContain(resolve(moduleDir, '..', 'app.asar', 'dist', 'proma-daemon.cjs'))
  })
})

describe('resolveBunRuntime', () => {
  test('PROMA_BUN_PATH 优先，其次当前 bun 可执行文件，最后回退 PATH 上的 bun', () => {
    const bunPath = join('tools', 'bun.exe')
    const promaPath = join('Program Files', 'Proma', 'Proma.exe')

    expect(resolveBunRuntime({ execPath: promaPath, env: { PROMA_BUN_PATH: ' /opt/bun ' } })).toBe('/opt/bun')
    expect(resolveBunRuntime({ execPath: bunPath, env: { PROMA_BUN_PATH: '/custom/bun' } })).toBe('/custom/bun')
    expect(resolveBunRuntime({ execPath: bunPath, env: {} })).toBe(bunPath)
    expect(resolveBunRuntime({ execPath: join('tools', 'bun'), env: {} })).toBe(join('tools', 'bun'))
    expect(resolveBunRuntime({ execPath: promaPath, env: {} })).toBe('bun')
  })
})

describe('resolveDaemonSpawn', () => {
  test('.ts 入口使用 Bun 运行时并透传 --config-dir', () => {
    const entryPath = join('repo', 'apps/electron/src/headless/proma-daemon.ts')
    const configDir = join('home', 'user', '.proma')
    const env = { PATH: '/usr/bin' }

    for (const platform of ['linux', 'darwin', 'win32'] as const) {
      const spec = resolveDaemonSpawn({
        entryPath,
        configDir,
        execPath: join('tools', 'bun'),
        env,
        platform,
      })

      expect(spec.command).toBe(join('tools', 'bun'))
      expect(spec.args).toEqual([entryPath, '--config-dir', configDir])
      expect(spec.env).toEqual({ PATH: '/usr/bin' })
      expect(spec.env.ELECTRON_RUN_AS_NODE).toBeUndefined()
      expect(spec.windowsStartWrapper).toBe(false)
      expect(spec.runtimeLabel).toContain('Bun 运行时')
    }
  })

  test('.ts 入口在 Electron execPath 下回退 PATH 上的 bun', () => {
    const spec = resolveDaemonSpawn({
      entryPath: join('repo', 'packages/daemon/src/bin/proma-daemon.ts'),
      configDir: join('cfg'),
      execPath: join('Program Files', 'Proma', 'Proma.exe'),
      env: {},
    })

    expect(spec.command).toBe('bun')
    expect(spec.runtimeLabel).toContain('bun')
  })

  test('.cjs 入口使用 process.execPath 并注入 ELECTRON_RUN_AS_NODE=1', () => {
    const execPath = join('Program Files', 'Proma', 'Proma.exe')
    const entryPath = join('Program Files', 'Proma', 'resources', 'app.asar', 'dist', 'proma-daemon.cjs')
    const configDir = join('home', 'user', '.proma')
    const env = { PATH: '/usr/bin', PROMA_CONFIG_DIR: '/tmp/config' }

    for (const platform of ['linux', 'darwin'] as const) {
      const spec = resolveDaemonSpawn({ entryPath, configDir, execPath, env, platform })

      expect(spec.command).toBe(execPath)
      expect(spec.args).toEqual([entryPath, '--config-dir', configDir])
      expect(spec.env).toEqual({
        PATH: '/usr/bin',
        PROMA_CONFIG_DIR: '/tmp/config',
        ELECTRON_RUN_AS_NODE: '1',
      })
      expect(env).toEqual({ PATH: '/usr/bin', PROMA_CONFIG_DIR: '/tmp/config' })
      expect(spec.windowsStartWrapper).toBe(false)
      expect(spec.runtimeLabel).toContain('Electron-as-node')
      expect(spec.runtimeLabel).toContain(execPath)
    }
  })

  test('Windows 下 .cjs 入口生成 PowerShell Start-Process 包装命令并保留含空格路径的引号', () => {
    const execPath = 'C:\\Program Files\\Proma\\Proma.exe'
    const entryPath = 'C:\\Program Files\\Proma\\resources\\app.asar\\dist\\proma-daemon.cjs'
    const configDir = 'C:\\Users\\Dev User\\.proma'
    const env = { SystemRoot: 'C:\\Windows', PATH: 'C:\\Windows\\System32', PROMA_CONFIG_DIR: 'C:\\cfg' }
    const spec = resolveDaemonSpawn({
      entryPath,
      configDir,
      execPath,
      env,
      platform: 'win32',
    })

    expect(spec.command).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    expect(spec.windowsStartWrapper).toBe(true)
    expect(spec.args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand'])
    expect(spec.args).toHaveLength(4)
    expect(decodeEncodedCommand(spec.args)).toBe(
      [
        "$ErrorActionPreference = 'Stop'",
        '$startArguments = '
          + '\'"C:\\Program Files\\Proma\\resources\\app.asar\\dist\\proma-daemon.cjs" '
          + '"--config-dir" "C:\\Users\\Dev User\\.proma"\'',
        "Start-Process -FilePath 'C:\\Program Files\\Proma\\Proma.exe' "
          + '-ArgumentList $startArguments -WindowStyle Hidden',
      ].join('\n'),
    )
    // daemon 继承 PowerShell 环境块，ELECTRON_RUN_AS_NODE 必须随 env 传给 powershell.exe
    expect(spec.env.ELECTRON_RUN_AS_NODE).toBe('1')
    expect(spec.env.PATH).toBe('C:\\Windows\\System32')
    expect(spec.env.SystemRoot).toBe('C:\\Windows')
    // 不得污染调用方传入的 env
    expect(env).toEqual({ SystemRoot: 'C:\\Windows', PATH: 'C:\\Windows\\System32', PROMA_CONFIG_DIR: 'C:\\cfg' })
    expect(spec.runtimeLabel).toContain('Electron-as-node')
    expect(spec.runtimeLabel).toContain('PowerShell Start-Process')
  })

  test('Windows .cjs 入口的 configDir/路径含空格与特殊字符时安全引用且不做变量展开', () => {
    const execPath = "C:\\Program Files\\Proma's\\Proma.exe"
    const entryPath = "C:\\Program Files\\Proma's\\resources\\app.asar\\dist\\proma-daemon.cjs"
    const configDir = "C:\\Users\\O'Brien & $Dev %TEMP% (x)^;cfg"
    const spec = resolveDaemonSpawn({
      entryPath,
      configDir,
      execPath,
      env: { SystemRoot: 'C:\\Windows' },
      platform: 'win32',
    })
    const script = decodeEncodedCommand(spec.args)

    // 参数行按 Windows 命令行引用规则包裹，特殊字符无需转义
    const argumentLine = `"${entryPath}" "--config-dir" "${configDir}"`
    expect(script).toContain(`$startArguments = ${quotePowerShellSingleQuoted(argumentLine)}`)
    // PowerShell 单引号字面量内 `'` 必须双写，其余 `$`、`%`、`&`、`^`、`;` 按字面量传递
    expect(script).toContain("Proma''s")
    expect(script).toContain("O''Brien")
    expect(script).toContain('%TEMP%')
    // 可执行文件路径同样用单引号字面量包裹并双写 `'`
    expect(script).toContain("-FilePath 'C:\\Program Files\\Proma''s\\Proma.exe'")
  })

  test('解析出的安装包入口可直接映射到 Electron-as-node 启动参数', () => {
    const installRoot = makeTempDir()
    const resourcesPath = join(installRoot, 'resources')
    const moduleDir = join(resourcesPath, 'bin')
    mkdirSync(moduleDir, { recursive: true })
    const bundledEntry = join(resourcesPath, 'app.asar/dist/proma-daemon.cjs')
    createFile(bundledEntry)
    const execPath = join(installRoot, 'Proma.exe')

    const entry = resolveDaemonEntry({ moduleDir, cwd: installRoot, resourcesPath })
    const spec = resolveDaemonSpawn({
      entryPath: entry.path,
      configDir: join(installRoot, 'config'),
      execPath,
      env: { PATH: '/usr/bin' },
      platform: 'linux',
    })

    expect(entry.format).toBe('bundled-cjs')
    expect(spec.command).toBe(execPath)
    expect(spec.env.ELECTRON_RUN_AS_NODE).toBe('1')
    expect(spec.windowsStartWrapper).toBe(false)
  })

  test('Windows 下安装包入口通过 PowerShell Start-Process 包装启动 Electron-as-node', () => {
    const installRoot = makeTempDir()
    const resourcesPath = join(installRoot, 'resources')
    const moduleDir = join(resourcesPath, 'bin')
    mkdirSync(moduleDir, { recursive: true })
    const bundledEntry = join(resourcesPath, 'app.asar/dist/proma-daemon.cjs')
    createFile(bundledEntry)
    const execPath = join(installRoot, 'Proma.exe')

    const entry = resolveDaemonEntry({ moduleDir, cwd: installRoot, resourcesPath })
    const spec = resolveDaemonSpawn({
      entryPath: entry.path,
      configDir: join(installRoot, 'config'),
      execPath,
      env: { PATH: '/usr/bin' },
      platform: 'win32',
    })

    expect(entry.format).toBe('bundled-cjs')
    expect(spec.command).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    expect(spec.windowsStartWrapper).toBe(true)
    expect(spec.env.ELECTRON_RUN_AS_NODE).toBe('1')
    const script = decodeEncodedCommand(spec.args)
    expect(script).toContain(`-FilePath '${execPath}'`)
    expect(script).toContain(`"${entry.path}" "--config-dir" "${join(installRoot, 'config')}"`)
    expect(script).toContain('Start-Process')
    expect(script).toContain('-WindowStyle Hidden')
  })

  test('Windows .cjs 入口的路径含换行或 NUL 时拒绝生成命令', () => {
    const entryPath = 'C:\\Program Files\\Proma\\resources\\app.asar\\dist\\proma-daemon.cjs'
    const execPath = 'C:\\Program Files\\Proma\\Proma.exe'
    const unsafeConfigDirs = [
      'C:\\Users\\line\nbreak\\cfg',
      'C:\\Users\\cr\rbreak\\cfg',
      'C:\\Users\\nul\u0000break\\cfg',
    ]

    for (const configDir of unsafeConfigDirs) {
      expect(() =>
        resolveDaemonSpawn({ entryPath, configDir, execPath, env: {}, platform: 'win32' }),
      ).toThrow(/包含不支持的字符/)
    }
  })

  test('不支持的入口扩展名抛出明确错误', () => {
    expect(() =>
      resolveDaemonSpawn({
        entryPath: join('repo', 'daemon-entry.mjs'),
        configDir: join('cfg'),
        execPath: join('tools', 'bun'),
        env: {},
      }),
    ).toThrow(/不支持的 proma-daemon 入口类型/)
  })
})

function decodeEncodedCommand(args: string[]): string {
  expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand'])
  const encoded = args[3] ?? ''
  expect(encoded.length).toBeGreaterThan(0)
  return Buffer.from(encoded, 'base64').toString('utf16le')
}

describe('resolveWindowsPowerShellPath', () => {
  test('优先使用 SystemRoot，不区分大小写并兼容 windir 与默认回退', () => {
    expect(resolveWindowsPowerShellPath({ SystemRoot: 'C:\\Windows' }))
      .toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    expect(resolveWindowsPowerShellPath({ systemroot: 'D:\\WinNT\\' }))
      .toBe('D:\\WinNT\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    expect(resolveWindowsPowerShellPath({ windir: 'E:\\Windows' }))
      .toBe('E:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    expect(resolveWindowsPowerShellPath({}))
      .toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  })
})

describe('buildWindowsPowerShellStartCommand', () => {
  const command = 'C:\\Program Files\\Proma\\Proma.exe'
  const args = [
    'C:\\Program Files\\Proma\\resources\\app.asar\\dist\\proma-daemon.cjs',
    '--config-dir',
    'C:\\Users\\Dev User\\.proma',
  ]

  test('生成 UTF-16LE Base64 编码的 Start-Process 脚本，参数行经 Windows 引用规则包裹', () => {
    const wrapper = buildWindowsPowerShellStartCommand(
      { command, args },
      { SystemRoot: 'C:\\Windows' },
    )

    expect(wrapper.command).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    expect(wrapper.argumentLine).toBe(
      '"C:\\Program Files\\Proma\\resources\\app.asar\\dist\\proma-daemon.cjs" '
      + '"--config-dir" "C:\\Users\\Dev User\\.proma"',
    )
    expect(wrapper.script).toBe(
      [
        "$ErrorActionPreference = 'Stop'",
        '$startArguments = ' + quotePowerShellSingleQuoted(wrapper.argumentLine, 'argument line'),
        "Start-Process -FilePath 'C:\\Program Files\\Proma\\Proma.exe' "
          + '-ArgumentList $startArguments -WindowStyle Hidden',
      ].join('\n'),
    )
    expect(wrapper.args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand'])
    expect(wrapper.args).toHaveLength(4)
    // `-EncodedCommand` 的载荷必须是脚本源码的 UTF-16LE Base64
    expect(wrapper.args[3]).toBe(Buffer.from(wrapper.script, 'utf16le').toString('base64'))
    expect(decodeEncodedCommand(wrapper.args)).toBe(wrapper.script)
  })

  test('路径含单引号时在 PowerShell 字面量内双写，不产生额外语句', () => {
    const wrapper = buildWindowsPowerShellStartCommand(
      {
        command: "C:\\It's\\Proma.exe",
        args: ["C:\\It's\\proma-daemon.cjs", '--config-dir', "C:\\Users\\O'Brien\\.proma"],
      },
      { SystemRoot: 'C:\\Windows' },
    )

    expect(wrapper.script).toContain("-FilePath 'C:\\It''s\\Proma.exe'")
    expect(wrapper.script).toContain("C:\\It''s\\proma-daemon.cjs")
    expect(wrapper.script).toContain("C:\\Users\\O''Brien\\.proma")
    // 字面量之外不得因为单引号提前闭合而插入额外命令
    expect(wrapper.script.split('\n')).toHaveLength(3)
  })
})

describe('quoteWindowsCommandLineArgument / quotePowerShellSingleQuoted', () => {
  test('双引号包裹参数，转义末尾及引号前的反斜杠', () => {
    expect(quoteWindowsCommandLineArgument('C:\\Program Files\\Proma')).toBe('"C:\\Program Files\\Proma"')
    expect(quoteWindowsCommandLineArgument('C:\\Program Files\\Proma\\')).toBe('"C:\\Program Files\\Proma\\\\"')
    expect(quoteWindowsCommandLineArgument('C:\\a & b (x) ^ %PATH% $y ;')).toBe('"C:\\a & b (x) ^ %PATH% $y ;"')
    expect(quoteWindowsCommandLineArgument('a"b')).toBe('"a\\"b"')
    expect(quoteWindowsCommandLineArgument('a\\"b')).toBe('"a\\\\\\"b"')
  })

  test('拒绝换行与 NUL，避免截断命令行或破坏字面量', () => {
    expect(() => quoteWindowsCommandLineArgument('C:\\a\nb', 'args[0]')).toThrow(/args\[0\]/)
    expect(() => quoteWindowsCommandLineArgument('C:\\a\rb')).toThrow(/包含不支持的字符/)
    expect(() => quoteWindowsCommandLineArgument('C:\\a\0b')).toThrow(/包含不支持的字符/)
  })

  test('PowerShell 单引号字面量仅双写单引号，保留 $ 与 %', () => {
    expect(quotePowerShellSingleQuoted('C:\\Users\\O\'Brien')).toBe("'C:\\Users\\O''Brien'")
    expect(quotePowerShellSingleQuoted('$env:PATH %TEMP% `x')).toBe("'$env:PATH %TEMP% `x'")
    expect(() => quotePowerShellSingleQuoted('C:\\a\nb', 'argument line')).toThrow(/argument line/)
    expect(() => quotePowerShellSingleQuoted('C:\\a\0b')).toThrow(/包含不支持的字符/)
  })
})

describe('resolveDaemonSpawnOptions', () => {
  test('Windows 下不使用 detached，避免子进程继承父进程 stdout 管道导致命令替换挂起', () => {
    const env = { PATH: 'C:\\Windows\\System32' }

    const options = resolveDaemonSpawnOptions('win32', env)

    expect(options.detached).toBe(false)
    expect(options.stdio).toBe('ignore')
    expect(options.windowsHide).toBe(true)
    expect(options.env).toBe(env)
    expect(Object.keys(options).sort()).toEqual(['detached', 'env', 'stdio', 'windowsHide'])
  })

  test('非 Windows（POSIX）保持 detached:true 与 stdio ignore', () => {
    const env = { PATH: '/usr/bin' }

    for (const platform of ['darwin', 'linux'] as const) {
      const options = resolveDaemonSpawnOptions(platform, env)
      expect(options.detached).toBe(true)
      expect(options.stdio).toBe('ignore')
      expect(options.windowsHide).toBe(true)
      expect(options.env).toBe(env)
    }
  })
})

describe('shouldAbortDaemonStartWait', () => {
  test('普通模式：子进程退出或 spawn 失败都提前终止等待', () => {
    expect(shouldAbortDaemonStartWait({ spawnError: null, exit: null }, false)).toBe(false)
    expect(shouldAbortDaemonStartWait({ spawnError: null, exit: { code: 1, signal: null } }, false)).toBe(true)
    expect(shouldAbortDaemonStartWait({ spawnError: new Error('ENOENT'), exit: null }, false)).toBe(true)
  })

  test('Windows PowerShell 包装模式：忽略包装进程提前退出，继续等待 discovery 到超时', () => {
    // powershell.exe 执行 Start-Process 后立即退出，不能当作 daemon 启动失败
    expect(shouldAbortDaemonStartWait({ spawnError: null, exit: { code: 0, signal: null } }, true)).toBe(false)
    expect(shouldAbortDaemonStartWait({ spawnError: null, exit: { code: 1, signal: null } }, true)).toBe(false)
    // powershell.exe 本身无法启动时仍需立即失败
    expect(shouldAbortDaemonStartWait({ spawnError: new Error('ENOENT'), exit: null }, true)).toBe(true)
  })
})

describe('waitForDaemonStop', () => {
  test('等待目标进程退出且锁与发现文件清理完成后才返回 stopped: true', async () => {
    let poll = 0
    const result = await waitForDaemonStop({
      configDir: '/tmp/proma-stop-test',
      pid: 4321,
      token: 'tok-1',
      timeoutMs: 1000,
      pollIntervalMs: 10,
      isAlive: () => {
        poll += 1
        return poll < 3
      },
      readLockPid: () => (poll < 4 ? 4321 : null),
      readDiscovery: () =>
        poll < 4
          ? {
              version: 1,
              pid: 4321,
              transport: 'tcp-loopback',
              endpoint: 'http://127.0.0.1:9999',
              token: 'tok-1',
              startedAt: 1,
              mode: 'headless',
            }
          : null,
    })

    expect(result).toEqual({ stopped: true, timedOut: false })
    expect(poll).toBe(4)
  })

  test('超过等待时间进程仍存活时返回 timedOut: true', async () => {
    const result = await waitForDaemonStop({
      configDir: '/tmp/proma-stop-timeout',
      pid: 9876,
      timeoutMs: 40,
      pollIntervalMs: 10,
      isAlive: () => true,
      readLockPid: () => 9876,
      readDiscovery: () => null,
    })

    expect(result).toEqual({ stopped: false, timedOut: true })
  })
})
