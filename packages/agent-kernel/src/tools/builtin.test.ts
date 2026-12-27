import { describe, expect, test } from 'bun:test'
import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import type { ShellExecRequest, ShellExecResult, WorkspaceBackend } from './backend.ts'
import {
  createBashTool,
  createBuiltinTools,
  createFindTool,
  createGrepTool,
  createLsTool,
  createPowershellTool,
  createReadTool,
  createWriteTool,
  READ_MAX_BYTES,
} from './builtin/index.ts'
import { LocalWorkspaceBackend, findUsableBashExecutable } from './local-backend.ts'
import { createFakeShellBackend, createTempWorkspace } from './test-helpers.ts'

const context = { toolCallId: 'test-call' }

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n')
}

function createStubShellBackend(resultFactory: (request: ShellExecRequest) => ShellExecResult): {
  backend: WorkspaceBackend
  requests: ShellExecRequest[]
} {
  const requests: ShellExecRequest[] = []
  const backend: WorkspaceBackend = {
    kind: 'stub',
    cwd: '/stub',
    resolvePath: (input) => (input.startsWith('/') ? input : `/stub/${input}`),
    readFile: async () => Buffer.alloc(0),
    writeFile: async () => undefined,
    stat: async () => ({ isFile: true, isDirectory: false, size: 0 }),
    mkdir: async () => undefined,
    readdir: async () => [],
    grep: async () => ({ matches: [], truncated: false, engine: 'fallback' }),
    find: async () => ({ paths: [], truncated: false }),
    execShell: async (request) => {
      requests.push(request)
      return resultFactory(request)
    },
  }
  return { backend, requests }
}

describe('内置工具集合与 shell 工具', () => {
  test('Given createBuiltinTools When 创建 Then 注册 read/write/edit/bash/powershell/grep/find/ls', () => {
    const workspaceBackend = {} as WorkspaceBackend
    const tools = createBuiltinTools(workspaceBackend)
    expect(tools.map((tool) => tool.name)).toEqual([
      'read',
      'write',
      'edit',
      'bash',
      'powershell',
      'grep',
      'find',
      'ls',
    ])
  })

  test('Given bash 工具 When 执行并流式回调 Then 透传 flavor/timeout 并输出命令结果与通知', async () => {
    const { backend, requests } = createStubShellBackend((request) => {
      request.onData?.('progress...')
      return {
        exitCode: 0,
        stdout: 'hello\n',
        stderr: '',
        timedOut: false,
        aborted: false,
        truncated: false,
        durationMs: 12,
      }
    })
    const updates: string[] = []
    const bash = createBashTool(backend)
    const result = await bash.execute({ command: 'echo hello', timeout: 5 }, {
      toolCallId: 'c1',
      onUpdate: (partial) => updates.push(textOf(partial)),
    })
    expect(requests[0]?.flavor).toBe('bash')
    expect(requests[0]?.timeoutMs).toBe(5000)
    expect(requests[0]?.command).toBe('echo hello')
    expect(result.isError).toBe(false)
    expect(textOf(result)).toContain('hello')
    expect(updates).toEqual(['progress...'])
  })

  test('Given powershell 工具 When 执行 Then 透传 powershell flavor 并格式化超时/截断/退出码', async () => {
    const { backend, requests } = createStubShellBackend(() => ({
      exitCode: 124,
      stdout: 'partial-out',
      stderr: 'partial-err',
      timedOut: true,
      aborted: false,
      truncated: true,
      fullOutputPath: '/tmp/full.log',
      durationMs: 300_000,
    }))
    const powershell = createPowershellTool(backend)
    const result = await powershell.execute({ command: 'Start-Sleep 999', timeout: 300 }, context)
    expect(requests[0]?.flavor).toBe('powershell')
    expect(requests[0]?.timeoutMs).toBe(300_000)
    expect(result.isError).toBe(true)
    const text = textOf(result)
    expect(text).toContain('partial-out')
    expect(text).toContain('partial-err')
    expect(text).toContain('命令超时（300000ms）')
    expect(text).toContain('退出码：124')
    expect(text).toContain('完整输出保存在：/tmp/full.log')
  })

  test('Given 命令被取消 When bash 执行 Then 结果标记 isError 并提示已取消', async () => {
    const { backend } = createStubShellBackend(() => ({
      exitCode: 130,
      stdout: '',
      stderr: '',
      timedOut: false,
      aborted: true,
      truncated: false,
      durationMs: 5,
    }))
    const bash = createBashTool(backend)
    const result = await bash.execute({ command: 'sleep 100' }, context)
    expect(result.isError).toBe(true)
    const text = textOf(result)
    expect(text).toContain('命令已取消')
    expect(text).toContain('退出码：130')
  })
})

describe('read 工具', () => {
  test('Given 文本文件 When 分页读取 Then 输出行号、offset/limit 与截断提示', async () => {
    const workspace = await createTempWorkspace()
    try {
      const backend = new LocalWorkspaceBackend({ cwd: workspace.dir })
      await backend.writeFile('notes.txt', 'line1\nline2\nline3\nline4')
      const read = createReadTool(backend)

      const all = await read.execute({ path: 'notes.txt' }, context)
      expect(textOf(all)).toBe('1: line1\n2: line2\n3: line3\n4: line4')
      expect(all.details).toMatchObject({ totalLines: 4, truncated: false })

      const page = await read.execute({ path: 'notes.txt', offset: 2, limit: 2 }, context)
      const pageText = textOf(page)
      expect(pageText).toContain('2: line2')
      expect(pageText).toContain('3: line3')
      expect(pageText).not.toContain('1: line1')
      expect(pageText).not.toContain('4: line4')
      expect(pageText).toContain('内容已截断')
      expect(page.details).toMatchObject({ startLine: 2, endLine: 3, truncated: true })

      const beyond = await read.execute({ path: 'notes.txt', offset: 10 }, context)
      expect(textOf(beyond)).toContain('offset=10 超出范围')

      await expect(read.execute({ path: 'notes.txt', offset: 0 }, context)).rejects.toThrow('offset')
      await expect(read.execute({ path: '.', offset: 1 }, context)).rejects.toThrow('路径是目录')
    } finally {
      await workspace.cleanup()
    }
  })

  test('Given 大文件 When 读取超过字节上限 Then 截断并提示继续读取', async () => {
    const workspace = await createTempWorkspace()
    try {
      const backend = new LocalWorkspaceBackend({ cwd: workspace.dir })
      const hugeLine = 'a'.repeat(40_000)
      await backend.writeFile('big.txt', Array.from({ length: 5 }, (_, index) => `${index}${hugeLine}`).join('\n'))
      const read = createReadTool(backend)
      const result = await read.execute({ path: 'big.txt' }, context)
      const text = textOf(result)
      expect(Buffer.byteLength(text, 'utf-8')).toBeLessThan(READ_MAX_BYTES + 500)
      expect(text).toContain('内容已截断')
      expect(result.details).toMatchObject({ truncated: true })
      const details = result.details as { endLine?: number } | undefined
      expect(details?.endLine ?? 99).toBeLessThan(5)
    } finally {
      await workspace.cleanup()
    }
  })

  test('Given PNG 图片与扩展名图片 When 读取 Then 返回 image 块与 MIME', async () => {
    const workspace = await createTempWorkspace()
    try {
      const backend = new LocalWorkspaceBackend({ cwd: workspace.dir })
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
      await backend.writeFile('pic.dat', pngBytes)
      await backend.writeFile('photo.jpg', 'not-really-jpeg-bytes')
      const read = createReadTool(backend)

      const png = await read.execute({ path: 'pic.dat' }, context)
      expect(png.content[0]).toMatchObject({ type: 'image', mimeType: 'image/png' })
      const imageBlock = png.content[0]
      expect(imageBlock?.type === 'image' ? imageBlock.data : '').toBe(pngBytes.toString('base64'))
      expect(png.content.some((block) => block.type === 'text' && (block.text ?? '').includes('图片'))).toBe(true)

      const jpg = await read.execute({ path: 'photo.jpg' }, context)
      expect(jpg.content[0]).toMatchObject({ type: 'image', mimeType: 'image/jpeg' })

      await backend.writeFile('binary.dat', Buffer.from([1, 0, 2, 3]))
      await expect(read.execute({ path: 'binary.dat' }, context)).rejects.toThrow('二进制文件')
    } finally {
      await workspace.cleanup()
    }
  })
})

describe('write / grep / find / ls 工具', () => {
  test('Given write 工具 When 写入嵌套路径 Then 自动创建父目录并可覆盖', async () => {
    const workspace = await createTempWorkspace()
    try {
      const backend = new LocalWorkspaceBackend({ cwd: workspace.dir })
      const write = createWriteTool(backend)
      const result = await write.execute({ path: 'nested/deep/file.txt', content: '第一版' }, context)
      expect(textOf(result)).toContain('已写入')
      expect(await fs.readFile(path.join(workspace.dir, 'nested', 'deep', 'file.txt'), 'utf-8')).toBe('第一版')
      await write.execute({ path: 'nested/deep/file.txt', content: '第二版内容' }, context)
      expect(await fs.readFile(path.join(workspace.dir, 'nested', 'deep', 'file.txt'), 'utf-8')).toBe('第二版内容')
    } finally {
      await workspace.cleanup()
    }
  })

  test('Given grep/find/ls 工具 When 查询临时工作区 Then 返回匹配、文件列表与目录条目', async () => {
    const workspace = await createTempWorkspace()
    try {
      const backend = new LocalWorkspaceBackend({ cwd: workspace.dir, preferRipgrep: false })
      await backend.mkdir('src', { recursive: true })
      await backend.writeFile('src/app.ts', 'export const app = true\n')
      await backend.writeFile('src/util.ts', 'export const util = 1\n')
      await backend.writeFile('notes.md', '# app notes\n')

      const grep = createGrepTool(backend)
      const grepResult = await grep.execute({ pattern: 'app', path: 'src' }, context)
      expect(textOf(grepResult)).toContain('app.ts:1:export const app = true')
      expect(grepResult.details).toMatchObject({ count: 1, truncated: false, engine: 'fallback' })
      const noMatch = await grep.execute({ pattern: '不存在的内容' }, context)
      expect(textOf(noMatch)).toBe('未找到匹配内容')

      const find = createFindTool(backend)
      const findResult = await find.execute({ pattern: '*.ts' }, context)
      expect(textOf(findResult).split('\n').some((line) => line.endsWith('app.ts'))).toBe(true)
      expect(textOf(findResult).split('\n').some((line) => line.endsWith('util.ts'))).toBe(true)
      expect(findResult.details).toMatchObject({ count: 2, truncated: false })

      const ls = createLsTool(backend)
      const lsResult = await ls.execute({}, context)
      expect(textOf(lsResult)).toBe('notes.md\nsrc/')
      const limited = await ls.execute({ limit: 1 }, context)
      expect(textOf(limited)).toContain('条目已截断')
      expect(limited.details).toMatchObject({ count: 1, truncated: true })
      await expect(ls.execute({ path: 'notes.md' }, context)).rejects.toThrow('不是目录')
    } finally {
      await workspace.cleanup()
    }
  })

  test('Given LocalWorkspaceBackend 真实 shell When bash 工具超时 Then 返回超时错误结果', async () => {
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
      const bash = createBashTool(backend)
      const updates: string[] = []
      const result = await bash.execute({ command: 'echo start; sleep 2', timeout: 0.08 }, {
        toolCallId: 'timeout-call',
        onUpdate: (partial) => updates.push(textOf(partial)),
      })
      expect(result.isError).toBe(true)
      const text = textOf(result)
      expect(text).toContain('命令超时')
      expect(text).toContain('start')
      expect(updates.length).toBeGreaterThan(0)
    } finally {
      await workspace.cleanup()
    }
  })

  test('Given fake shell backend When bash 工具被 abort Then 返回已取消错误结果', async () => {
    const workspace = await createTempWorkspace()
    try {
      const handle = createFakeShellBackend({ cwd: workspace.dir })
      const bash = createBashTool(handle.backend)
      const controller = new AbortController()
      const pending = bash.execute({ command: 'sleep 100' }, {
        toolCallId: 'abort-call',
        signal: controller.signal,
      })
      const child = handle.children[0]
      expect(child).toBeDefined()
      controller.abort()
      const result = await pending
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('命令已取消')
      expect(child?.killedSignals).toContain('SIGTERM')
    } finally {
      await workspace.cleanup()
    }
  })
})
