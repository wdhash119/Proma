import { describe, expect, test } from 'bun:test'
import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { DEFAULT_SHELL_TIMEOUT_MS, LocalWorkspaceBackend, findUsableBashExecutable, isWindowsSystem32Bash, truncateTailBytes, globToRegExp } from './local-backend.ts'
import { createFakeShellBackend, createTempWorkspace, FakeShellChild } from './test-helpers.ts'

async function setupFiles(dir: string): Promise<void> {
  await fs.mkdir(path.join(dir, 'src'), { recursive: true })
  await fs.mkdir(path.join(dir, 'docs'), { recursive: true })
  await fs.mkdir(path.join(dir, 'node_modules', 'pkg'), { recursive: true })
  await fs.writeFile(path.join(dir, 'src', 'a.ts'), 'const alpha = 1\nconst beta = 2\nAlpha Two\n')
  await fs.writeFile(path.join(dir, 'src', 'b.ts'), 'export const gamma = 3\n')
  await fs.writeFile(path.join(dir, 'docs', 'readme.md'), '# Alpha docs\n')
  await fs.writeFile(path.join(dir, 'node_modules', 'pkg', 'index.ts'), 'alpha should be ignored\n')
}

describe('LocalWorkspaceBackend 文件操作', () => {
  test('Given 临时工作区 When 读写/stat/mkdir/readdir Then 返回一致且排序稳定', async () => {
    const workspace = await createTempWorkspace()
    try {
      const backend = new LocalWorkspaceBackend({ cwd: workspace.dir })
      expect(backend.resolvePath('nested/a.txt')).toBe(path.join(workspace.dir, 'nested', 'a.txt'))
      expect(backend.resolvePath('nested/a.txt', 'sub')).toBe(path.join(workspace.dir, 'sub', 'nested', 'a.txt'))

      await backend.mkdir('nested/deep', { recursive: true })
      await backend.writeFile('nested/deep/hello.txt', '你好')
      const buffer = await backend.readFile('nested/deep/hello.txt')
      expect(buffer.toString('utf-8')).toBe('你好')
      const stat = await backend.stat('nested/deep/hello.txt')
      expect(stat).toMatchObject({ isFile: true, isDirectory: false, size: 6 })

      const binary = Uint8Array.from([0, 1, 2, 255])
      await backend.writeFile('nested/data.bin', binary)
      expect(Array.from(await backend.readFile('nested/data.bin'))).toEqual([0, 1, 2, 255])

      const entries = await backend.readdir('nested')
      expect(entries.map((entry) => `${entry.name}:${entry.isDirectory ? 'dir' : 'file'}`))
        .toEqual(['data.bin:file', 'deep:dir'])
      const deepEntries = await backend.readdir('nested/deep')
      expect(deepEntries).toEqual([{ name: 'hello.txt', isFile: true, isDirectory: false, size: 6 }])
    } finally {
      await workspace.cleanup()
    }
  })

  test('Given 中止 signal When 调用读文件 Then 抛出中止错误', async () => {
    const workspace = await createTempWorkspace()
    try {
      const backend = new LocalWorkspaceBackend({ cwd: workspace.dir })
      await backend.writeFile('a.txt', 'hello')
      const controller = new AbortController()
      controller.abort(new Error('已取消'))
      await expect(backend.readFile('a.txt', { signal: controller.signal })).rejects.toThrow('已取消')
    } finally {
      await workspace.cleanup()
    }
  })
})

describe('LocalWorkspaceBackend grep / find 与 glob', () => {
  test('Given 文件树 When 回退扫描 grep Then 支持正则/忽略大小写/字面量/glob/limit 且跳过依赖目录', async () => {
    const workspace = await createTempWorkspace()
    try {
      await setupFiles(workspace.dir)
      const backend = new LocalWorkspaceBackend({ cwd: workspace.dir, preferRipgrep: false })
      const regex = await backend.grep({ pattern: 'alpha', ignoreCase: true, path: 'src' })
      expect(regex.engine).toBe('fallback')
      expect(regex.matches.map((match) => `${path.basename(match.path)}:${match.line}`))
        .toEqual(['a.ts:1', 'a.ts:3'])
      expect(regex.matches[0]?.text).toBe('const alpha = 1')

      const literal = await backend.grep({ pattern: 'const beta = 2', literal: true, path: 'src' })
      expect(literal.matches).toHaveLength(1)
      expect(literal.matches[0]?.line).toBe(2)

      const glob = await backend.grep({ pattern: 'Alpha', glob: '*.md' })
      expect(glob.matches).toHaveLength(1)
      expect(glob.matches[0]?.path.endsWith('readme.md')).toBe(true)

      const limited = await backend.grep({ pattern: 'const', path: 'src', limit: 1 })
      expect(limited.matches).toHaveLength(1)
      expect(limited.truncated).toBe(true)

      const singleFile = await backend.grep({ pattern: 'gamma', path: 'src/b.ts' })
      expect(singleFile.matches).toHaveLength(1)
      expect(singleFile.matches[0]?.line).toBe(1)

      // 不存在的 rg 路径应自动回退
      const fallbackBackend = new LocalWorkspaceBackend({
        cwd: workspace.dir,
        ripgrepPath: '__definitely_missing_rg_binary__',
      })
      const fallback = await fallbackBackend.grep({ pattern: 'Alpha' })
      expect(fallback.engine).toBe('fallback')
      expect(fallback.matches.length).toBeGreaterThanOrEqual(2)
    } finally {
      await workspace.cleanup()
    }
  })

  test('Given ripgrep 可用 When grep Then 通过 rg JSON 输出解析匹配并正确传参', async () => {
    const workspace = await createTempWorkspace()
    try {
      const handle = createFakeShellBackend({
        cwd: workspace.dir,
        preferRipgrep: true,
        ripgrepPath: 'rg',
        spawnSync: () => ({ status: 0 }),
      })
      const pending = handle.backend.grep({
        pattern: 'alpha',
        ignoreCase: true,
        glob: '*.ts',
        path: 'src',
        limit: 2,
      })
      const child = handle.children[0]
      expect(child).toBeDefined()
      const stdout = [
        { type: 'match', data: { path: { text: '/x/src/a.ts' }, lines: { text: 'alpha one\n' }, line_number: 1 } },
        { type: 'match', data: { path: { text: '/x/src/a.ts' }, lines: { text: 'Alpha two\n' }, line_number: 3 } },
        { type: 'context', data: {} },
        { type: 'match', data: { path: { text: '/x/src/b.ts' }, lines: { text: 'alpha three\n' }, line_number: 2 } },
      ].map((line) => JSON.stringify(line)).join('\n') + '\n'
      child?.writeStdout(stdout)
      child?.close(0)
      const result = await pending
      expect(result.engine).toBe('rg')
      expect(result.matches).toEqual([
        { path: '/x/src/a.ts', line: 1, text: 'alpha one' },
        { path: '/x/src/a.ts', line: 3, text: 'Alpha two' },
      ])
      expect(result.truncated).toBe(true)
      expect(handle.calls[0]?.command).toBe('rg')
      expect(handle.calls[0]?.args).toEqual(expect.arrayContaining([
        '--json',
        '--ignore-case',
        '--glob',
        '*.ts',
        '--',
        'alpha',
        path.join(workspace.dir, 'src'),
      ]))
    } finally {
      await workspace.cleanup()
    }
  })

  test('Given 文件树 When find 按 glob 查找 Then 返回确定性排序并支持路径与 limit', async () => {
    const workspace = await createTempWorkspace()
    try {
      await setupFiles(workspace.dir)
      const backend = new LocalWorkspaceBackend({ cwd: workspace.dir, preferRipgrep: false })
      const tsFiles = await backend.find({ pattern: '*.ts' })
      expect(tsFiles.paths.map((item) => path.relative(workspace.dir, item).split(path.sep).join('/')))
        .toEqual(['src/a.ts', 'src/b.ts'])
      const mdFiles = await backend.find({ pattern: '*.md', path: 'docs' })
      expect(mdFiles.paths).toHaveLength(1)
      const limited = await backend.find({ pattern: '*.ts', limit: 1 })
      expect(limited.paths).toHaveLength(1)
      expect(limited.truncated).toBe(true)
      const nested = await backend.find({ pattern: 'src/*.ts' })
      expect(nested.paths).toHaveLength(2)
    } finally {
      await workspace.cleanup()
    }
  })

  test('Given glob 模式 When 转换正则 Then 支持无斜杠按文件名匹配与 ** 递归', () => {
    expect(globToRegExp('*.ts').test('src/a.ts')).toBe(true)
    expect(globToRegExp('*.ts').test('src/a.js')).toBe(false)
    expect(globToRegExp('src/**/*.ts').test('src/a.ts')).toBe(true)
    expect(globToRegExp('src/**/*.ts').test('src/deep/b.ts')).toBe(true)
    expect(globToRegExp('src/*.ts').test('src/deep/b.ts')).toBe(false)
  })
})

describe('LocalWorkspaceBackend shell 执行', () => {
  test('Given 默认配置 When 读取常量 Then shell 默认超时为 300s', () => {
    expect(DEFAULT_SHELL_TIMEOUT_MS).toBe(300_000)
  })

  test('Given 五种 shell 配置 When execShell Then 正确注入 executable 与参数', async () => {
    const workspace = await createTempWorkspace()
    try {
      const cases: Array<{
        name: string
        options: ConstructorParameters<typeof LocalWorkspaceBackend>[0]
        flavor: 'bash' | 'powershell' | undefined
        expectedCommand: string
        expectedArgs: string[]
      }> = [
        {
          name: 'posix',
          options: { shell: { kind: 'posix', executable: '/bin/sh', args: ['-c'] } },
          flavor: 'bash',
          expectedCommand: '/bin/sh',
          expectedArgs: ['-c', 'echo hi'],
        },
        {
          name: 'git-bash',
          options: { shell: { kind: 'git-bash', executable: 'C:/Git/bin/bash.exe', args: ['-c'] } },
          flavor: 'bash',
          expectedCommand: 'C:/Git/bin/bash.exe',
          expectedArgs: ['-c', 'echo hi'],
        },
        {
          name: 'wsl',
          options: { shell: { kind: 'wsl', executable: 'wsl.exe', args: ['-e', 'bash', '-lc'] } },
          flavor: 'bash',
          expectedCommand: 'wsl.exe',
          expectedArgs: ['-e', 'bash', '-lc', 'echo hi'],
        },
        {
          name: 'flash-sh',
          options: { shell: { kind: 'flash-sh', executable: 'flash-sh.exe', args: ['-c'] } },
          flavor: 'bash',
          expectedCommand: 'flash-sh.exe',
          expectedArgs: ['-c', 'echo hi'],
        },
        {
          name: 'powershell',
          options: {
            shell: { kind: 'git-bash', executable: 'bash', args: ['-c'] },
            powershellPath: 'custom-pwsh.exe',
          },
          flavor: 'powershell',
          expectedCommand: 'custom-pwsh.exe',
          expectedArgs: ['-NoProfile', '-Command', 'echo hi'],
        },
      ]
      for (const item of cases) {
        const handle = createFakeShellBackend({ cwd: workspace.dir, ...item.options })
        const pending = handle.backend.execShell({ command: 'echo hi', ...(item.flavor ? { flavor: item.flavor } : {}) })
        const child = handle.children[0]
        expect(child).toBeDefined()
        child?.writeStdout('hi\n')
        child?.close(0)
        const result = await pending
        expect(result.exitCode).toBe(0)
        expect(handle.calls[0]?.command).toBe(item.expectedCommand)
        expect(handle.calls[0]?.args).toEqual(item.expectedArgs)
      }
    } finally {
      await workspace.cleanup()
    }
  })

  test('Given 子进程流式输出 When execShell Then onData 实时回调且 stdout/stderr 分开汇总', async () => {
    const workspace = await createTempWorkspace()
    try {
      const handle = createFakeShellBackend({ cwd: workspace.dir })
      const chunks: string[] = []
      const pending = handle.backend.execShell({
        command: 'test',
        onData: (chunk) => chunks.push(chunk),
      })
      const child = handle.children[0]
      child?.writeStdout('out-1')
      child?.writeStderr('err-1')
      child?.writeStdout('out-2')
      child?.close(2)
      const result = await pending
      expect(chunks).toEqual(['out-1', 'err-1', 'out-2'])
      expect(result.stdout).toBe('out-1out-2')
      expect(result.stderr).toBe('err-1')
      expect(result.exitCode).toBe(2)
      expect(result.timedOut).toBe(false)
      expect(result.aborted).toBe(false)
      expect(result.truncated).toBe(false)
    } finally {
      await workspace.cleanup()
    }
  })

  test('Given 输出超过阈值 When execShell Then 尾部安全截断并落盘完整输出', async () => {
    const workspace = await createTempWorkspace()
    try {
      const dumpDir = path.join(workspace.dir, 'dumps')
      const handle = createFakeShellBackend({
        cwd: workspace.dir,
        maxOutputBytes: 16,
        fullOutputDir: dumpDir,
      })
      const pending = handle.backend.execShell({ command: 'big' })
      const child = handle.children[0]
      const fullText = '0123456789abcdefXYZ'
      child?.writeStdout(fullText)
      child?.writeStderr('ERR')
      child?.close(0)
      const result = await pending
      expect(result.truncated).toBe(true)
      expect(result.stdout).toBe(fullText.slice(-16))
      expect(result.stderr).toBe('ERR')
      expect(result.fullOutputPath).toBeDefined()
      if (result.fullOutputPath) {
        const saved = await fs.readFile(result.fullOutputPath, 'utf-8')
        expect(saved).toBe(`${fullText}ERR`)
      }
      // 尾部截断不切断 UTF-8 多字节
      expect(truncateTailBytes('你好世界', 5)).toBe('界')
      expect(truncateTailBytes('你好世界', 5).includes('\uFFFD')).toBe(false)
    } finally {
      await workspace.cleanup()
    }
  })

  test('Given 子进程不退出 When 超过 timeoutMs Then 标记超时并终止子进程', async () => {
    const workspace = await createTempWorkspace()
    try {
      const handle = createFakeShellBackend({
        cwd: workspace.dir,
        defaultTimeoutMs: 25,
      })
      const pending = handle.backend.execShell({ command: 'sleep forever' })
      const child = handle.children[0]
      child?.writeStdout('partial')
      const result = await pending
      expect(result.timedOut).toBe(true)
      expect(result.exitCode).toBe(124)
      expect(result.stdout).toBe('partial')
      expect(child?.killedSignals).toContain('SIGTERM')
    } finally {
      await workspace.cleanup()
    }
  })

  test('Given 执行中 AbortSignal 中止 When execShell Then 标记 aborted 并终止子进程', async () => {
    const workspace = await createTempWorkspace()
    try {
      const handle = createFakeShellBackend({ cwd: workspace.dir })
      const controller = new AbortController()
      const pending = handle.backend.execShell({
        command: 'sleep forever',
        signal: controller.signal,
      })
      const child = handle.children[0]
      expect(child).toBeInstanceOf(FakeShellChild)
      controller.abort()
      const result = await pending
      expect(result.aborted).toBe(true)
      expect(result.timedOut).toBe(false)
      expect(result.exitCode).toBe(130)
      expect(child?.killedSignals).toContain('SIGTERM')
    } finally {
      await workspace.cleanup()
    }
  })

  test('Given 执行前 signal 已中止 When execShell Then 直接返回 aborted 且不 spawn', async () => {
    const workspace = await createTempWorkspace()
    try {
      const handle = createFakeShellBackend({ cwd: workspace.dir })
      const controller = new AbortController()
      controller.abort()
      const result = await handle.backend.execShell({
        command: 'echo should-not-run',
        signal: controller.signal,
      })
      expect(result.aborted).toBe(true)
      expect(handle.calls).toHaveLength(0)
    } finally {
      await workspace.cleanup()
    }
  })

  test('Given Windows 上配置 System32 的 WSL bash 存根 When execShell Then 明确拒绝而不 spawn', async () => {
    if (process.platform !== 'win32') {
      expect(isWindowsSystem32Bash('C:/Program Files/Git/bin/bash.exe')).toBe(false)
      return
    }
    expect(isWindowsSystem32Bash('C:/Windows/System32/bash.exe')).toBe(true)
    expect(isWindowsSystem32Bash('C:\\WINDOWS\\system32\\bash.exe')).toBe(true)
    expect(isWindowsSystem32Bash('C:/Program Files/Git/bin/bash.exe')).toBe(false)
    const workspace = await createTempWorkspace()
    try {
      const handle = createFakeShellBackend({
        cwd: workspace.dir,
        shell: { kind: 'git-bash', executable: 'C:\\Windows\\System32\\bash.exe', args: ['-c'] },
      })
      await expect(handle.backend.execShell({ command: 'echo hi', flavor: 'bash' }))
        .rejects.toThrow('System32')
      expect(handle.calls).toHaveLength(0)
      const detected = findUsableBashExecutable()
      if (detected) {
        expect(isWindowsSystem32Bash(detected)).toBe(false)
      }
    } finally {
      await workspace.cleanup()
    }
  })

  test('Given 真实 bash 可用 When execShell Then 能执行 echo 命令', async () => {
    const bashPath = findUsableBashExecutable()
    if (!bashPath) {
      return
    }
    const workspace = await createTempWorkspace()
    try {
      const backend = new LocalWorkspaceBackend({
        cwd: workspace.dir,
        shell: { kind: 'git-bash', executable: bashPath, args: ['-c'] },
      })
      const result = await backend.execShell({ command: 'echo real-shell-ok', flavor: 'bash' })
      expect(result.exitCode).toBe(0)
      expect(result.timedOut).toBe(false)
      expect(result.aborted).toBe(false)
      expect(result.stdout).toContain('real-shell-ok')
    } finally {
      await workspace.cleanup()
    }
  })
})
