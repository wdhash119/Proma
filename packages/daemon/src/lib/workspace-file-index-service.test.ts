import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  createWorkspaceFileIndexRuntime,
  DEFAULT_IGNORE_DIRS,
  detectRipgrepPath,
  getWorkspaceFileIndexCacheStatus,
  isIgnoredByGitignore,
  parseGitignore,
  parseRgContentJson,
  WORKSPACE_FILE_INDEX_TTL_MS,
  type ProcessRunner,
} from './workspace-file-index-service'

let fixtureRoot = ''

/** 写入测试文件（自动创建父目录） */
async function writeFixture(relativePath: string, content = '// fixture\n'): Promise<void> {
  const fullPath = join(fixtureRoot, relativePath)
  await mkdir(dirname(fullPath), { recursive: true })
  await writeFile(fullPath, content, 'utf-8')
}

beforeAll(async () => {
  fixtureRoot = await mkdtemp(join(tmpdir(), 'proma-workspace-file-index-'))
  await writeFixture('.gitignore', '# 忽略日志与生成物\n*.log\n!keep.log\ngenerated/\nsecret-dir/\n/dist\n')
  await writeFixture('README.md', '# fixture\n')
  await writeFixture('app.log', 'ignored log\n')
  await writeFixture('keep.log', 'kept log\n')
  await writeFixture('src/web-search-service.ts', 'export const webSearch = 1\n')
  await writeFixture('src/config.ts', 'line one\nconst target = "needle-value"\nthird line\n')
  await writeFixture('src/beta.ts', 'beta\n')
  await writeFixture('generated/schema.ts', 'generated\n')
  await writeFixture('secret-dir/key.txt', 'secret\n')
  await writeFixture('node_modules/pkg/index.js', 'module.exports = 1\n')
  await writeFixture('.worktrees/wt/file.ts', 'worktree\n')
  await writeFixture('target/debug.txt', 'target\n')
  await writeFixture('coverage/report.html', '<html></html>\n')
  await writeFixture('out/bundle.js', 'bundle\n')
  await writeFixture('vendor/lib.js', 'vendor\n')
  await writeFixture('build/app.js', 'build\n')
  await writeFixture('packages/daemon/src/lib/web-search-service.ts', 'export const svc = 1\n')
  await writeFixture('packages/daemon/src/lib/web-search-settings-service.ts', 'export const settings = 1\n')
  await writeFixture('packages/daemon/src/lib/workspace-state-store.ts', 'export const store = 1\n')
  await writeFixture('apps/electron/src/renderer/FileSearchBar.tsx', 'export const bar = 1\n')
})

afterAll(async () => {
  if (fixtureRoot) await rm(fixtureRoot, { recursive: true, force: true })
})

describe('降级扫描：默认忽略集与根 .gitignore', () => {
  test('.gitignore 规则解析支持注释、取反、目录规则、锚定与通配', () => {
    const rules = parseGitignore('# comment\n\n*.log\n!keep.log\ngenerated/\n/dist\n**/temp/**\n')
    expect(isIgnoredByGitignore('a/b.log', false, rules)).toBe(true)
    expect(isIgnoredByGitignore('keep.log', false, rules)).toBe(false)
    expect(isIgnoredByGitignore('generated', true, rules)).toBe(true)
    expect(isIgnoredByGitignore('generated', false, rules)).toBe(false)
    expect(isIgnoredByGitignore('dist', true, rules)).toBe(true)
    expect(isIgnoredByGitignore('a/temp/x.ts', false, rules)).toBe(true)
    expect(isIgnoredByGitignore('src/config.ts', false, rules)).toBe(false)
  })

  test('默认忽略目录集包含常见产物目录', () => {
    for (const dir of ['node_modules', '.git', 'dist', 'build', '.worktrees', 'target', 'coverage', 'out', 'vendor']) {
      expect(DEFAULT_IGNORE_DIRS.has(dir)).toBe(true)
    }
  })

  test('rg 不可用时异步降级扫描遵守忽略集与根 .gitignore', async () => {
    const runtime = createWorkspaceFileIndexRuntime({ rgPath: null })
    const result = await runtime.searchFiles({ rootPath: fixtureRoot, query: '', limit: 500 })
    const paths = result.entries.map((entry) => entry.path)

    expect(paths).toContain('src/config.ts')
    expect(paths).toContain('src/web-search-service.ts')
    expect(paths).toContain('keep.log')
    expect(paths).not.toContain('app.log')
    expect(paths.some((path) => path === 'generated' || path.startsWith('generated/'))).toBe(false)
    expect(paths.some((path) => path === 'secret-dir' || path.startsWith('secret-dir/'))).toBe(false)
    for (const ignoredDir of ['node_modules', '.worktrees', 'target', 'coverage', 'out', 'vendor', 'build']) {
      expect(paths.some((path) => path === ignoredDir || path.startsWith(`${ignoredDir}/`))).toBe(false)
    }
    // 目录条目由文件路径派生
    expect(result.entries.some((entry) => entry.type === 'dir' && entry.path === 'src')).toBe(true)
    expect(result.entries.some((entry) => entry.type === 'file' && entry.path === 'src/config.ts')).toBe(true)
  })
})

describe('路径模糊评分（服务级排名与高亮下标）', () => {
  test('wss 与 lib/web 排名前 3 且高亮下标正确', async () => {
    const runtime = createWorkspaceFileIndexRuntime({ rgPath: null })
    const wss = await runtime.searchFiles({ rootPath: fixtureRoot, query: 'wss', limit: 10 })
    expect(wss.entries.slice(0, 3).map((entry) => entry.name)).toContain('web-search-service.ts')
    const wssHit = wss.entries.find((entry) => entry.path === 'src/web-search-service.ts')
    expect(wssHit?.matchIndices).toEqual([0, 4, 11])

    const libWeb = await runtime.searchFiles({ rootPath: fixtureRoot, query: 'lib/web', limit: 10 })
    expect(libWeb.entries.slice(0, 3).map((entry) => entry.path)).toContain('packages/daemon/src/lib/web-search-service.ts')
    const pathHit = libWeb.entries.find((entry) => entry.path === 'packages/daemon/src/lib/web-search-service.ts')
    expect(pathHit?.pathMatchIndices?.length).toBeGreaterThan(0)
    expect(pathHit?.pathMatchIndices?.map((index) => pathHit.path[index]).join('')).toBe('libweb')
  })
})

describe('SWR 缓存（60s TTL + 陈旧返回 + 后台刷新 + 失效）', () => {
  test('命中旧缓存立即返回并在后台静默刷新；invalidate 后立即重建', async () => {
    const swrRoot = await mkdtemp(join(tmpdir(), 'proma-workspace-file-index-swr-'))
    try {
      let clock = 1_000_000
      const runtime = createWorkspaceFileIndexRuntime({ rgPath: null, now: () => clock })
      await mkdir(join(swrRoot, 'src'), { recursive: true })
      await writeFile(join(swrRoot, 'src', 'alpha.ts'), 'alpha\n')

      const first = await runtime.searchFiles({ rootPath: swrRoot, query: 'alpha' })
      expect(first.entries.map((entry) => entry.name)).toContain('alpha.ts')

      await writeFile(join(swrRoot, 'src', 'beta.ts'), 'beta\n')
      // TTL 内：命中缓存，看不到新文件
      clock += 10_000
      const cached = await runtime.searchFiles({ rootPath: swrRoot, query: 'beta' })
      expect(cached.entries).toHaveLength(0)

      // 超过 TTL 但仍在陈旧窗口：立即返回旧缓存（不含 beta），并触发后台刷新
      clock += 51_000
      const stale = await runtime.searchFiles({ rootPath: swrRoot, query: 'beta' })
      expect(stale.entries).toHaveLength(0)

      let refreshedNames: string[] = []
      for (let attempt = 0; attempt < 100; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 20))
        const after = await runtime.searchFiles({ rootPath: swrRoot, query: 'beta' })
        if (after.entries.length > 0) {
          refreshedNames = after.entries.map((entry) => entry.name)
          break
        }
      }
      expect(refreshedNames).toContain('beta.ts')

      // 精确失效：新增文件后 invalidate，下一次查询立即看到新文件
      await writeFile(join(swrRoot, 'src', 'gamma.ts'), 'gamma\n')
      runtime.invalidate(swrRoot)
      const afterInvalidate = await runtime.searchFiles({ rootPath: swrRoot, query: 'gamma' })
      expect(afterInvalidate.entries.map((entry) => entry.name)).toContain('gamma.ts')
    } finally {
      await rm(swrRoot, { recursive: true, force: true })
    }
  })
})

describe('内容搜索：file:line:snippet 与行号', () => {
  test('rg --json 解析出路径、行号与摘要', () => {
    const stdout = [
      JSON.stringify({ type: 'begin', data: {} }),
      JSON.stringify({ type: 'match', data: { path: { text: 'src\\config.ts' }, line_number: 2, lines: { text: 'const target = "needle-value"\n' } } }),
      'not json line',
      JSON.stringify({ type: 'summary', data: {} }),
    ].join('\n')
    const parsed = parseRgContentJson(stdout, 10)
    expect(parsed.truncated).toBe(false)
    expect(parsed.hits).toEqual([{ path: 'src/config.ts', line: 2, snippet: 'const target = "needle-value"' }])
    const limited = parseRgContentJson(stdout, 0)
    expect(limited.hits).toHaveLength(0)
    expect(limited.truncated).toBe(true)
  })

  test('降级内容搜索（rg 不可用）返回正确的行号与片段', async () => {
    const runtime = createWorkspaceFileIndexRuntime({ rgPath: null })
    const result = await runtime.searchContents({ rootPath: fixtureRoot, query: 'needle-value', limit: 10 })
    expect(result.hits.length).toBe(1)
    expect(result.hits[0]).toMatchObject({
      name: 'config.ts',
      path: 'src/config.ts',
      line: 2,
      snippet: 'const target = "needle-value"',
      source: 'session',
    })
    // 被 .gitignore 与默认忽略集排除的文件不应命中
    const ignored = await runtime.searchContents({ rootPath: fixtureRoot, query: 'ignored log', limit: 10 })
    expect(ignored.hits).toHaveLength(0)
  })

  test('降级内容搜索支持大小写敏感开关', async () => {
    const runtime = createWorkspaceFileIndexRuntime({ rgPath: null })
    const insensitive = await runtime.searchContents({ rootPath: fixtureRoot, query: 'NEEDLE-VALUE', limit: 10 })
    expect(insensitive.hits).toHaveLength(1)
    const sensitive = await runtime.searchContents({ rootPath: fixtureRoot, query: 'NEEDLE-VALUE', limit: 10, caseSensitive: true })
    expect(sensitive.hits).toHaveLength(0)
  })
})

describe('rg 可用与不可用两种路径走同一接口', () => {
  const fakeRgCalls: Array<{ executable: string; args: string[] }> = []
  const fakeRg: ProcessRunner = async (executable, args) => {
    fakeRgCalls.push({ executable, args })
    if (args.includes('--files')) {
      return {
        stdout: ['src\\config.ts', 'src\\web-search-service.ts', '.worktrees\\wt\\file.ts', 'keep.log'].join('\0') + '\0',
        stderr: '',
        code: 0,
        timedOut: false,
        outputTruncated: false,
      }
    }
    if (args.includes('--json')) {
      return {
        stdout: JSON.stringify({
          type: 'match',
          data: { path: { text: 'src\\config.ts' }, line_number: 2, lines: { text: 'const target = "needle-value"\n' } },
        }) + '\n',
        stderr: '',
        code: 0,
        timedOut: false,
        outputTruncated: false,
      }
    }
    return { stdout: '', stderr: 'unexpected args', code: 2, timedOut: false, outputTruncated: false }
  }

  test('注入的 rg 路径返回与降级相同的结构，并传参 --files/--hidden/--null/--json', async () => {
    fakeRgCalls.length = 0
    const rgRuntime = createWorkspaceFileIndexRuntime({ rgPath: 'fake-rg', runProcess: fakeRg })
    const fallbackRuntime = createWorkspaceFileIndexRuntime({ rgPath: null })

    const rgResult = await rgRuntime.searchFiles({ rootPath: fixtureRoot, query: 'config', limit: 10 })
    const fallbackResult = await fallbackRuntime.searchFiles({ rootPath: fixtureRoot, query: 'config', limit: 10 })

    for (const result of [rgResult, fallbackResult]) {
      expect(Array.isArray(result.entries)).toBe(true)
      expect(result.entries.map((entry) => entry.path)).toContain('src/config.ts')
      expect(typeof result.total).toBe('number')
      expect(Array.isArray(result.sessionEntries)).toBe(true)
      expect(Array.isArray(result.workspaceEntries)).toBe(true)
    }
    expect(rgResult.entries.map((entry) => entry.path)).toContain('src\\config.ts'.replace(/\\/g, '/'))
    const filesCall = fakeRgCalls.find((call) => call.args.includes('--files'))
    expect(filesCall?.executable).toBe('fake-rg')
    expect(filesCall?.args).toContain('--hidden')
    expect(filesCall?.args).toContain('--null')
    expect(filesCall?.args).toContain('!.git')

    const rgContent = await rgRuntime.searchContents({ rootPath: fixtureRoot, query: 'needle-value', limit: 10 })
    expect(rgContent.hits[0]).toMatchObject({ path: 'src/config.ts', line: 2, snippet: 'const target = "needle-value"' })
    const jsonCall = fakeRgCalls.find((call) => call.args.includes('--json'))
    expect(jsonCall?.args).toContain('--fixed-strings')
    expect(jsonCall?.args).toContain('--ignore-case')
  })

  test('rg 执行失败（退出码 2）时回退到降级扫描，结果一致', async () => {
    const failingRg: ProcessRunner = async () => ({
      stdout: '',
      stderr: 'rg failed',
      code: 2,
      timedOut: false,
      outputTruncated: false,
      error: new Error('rg failed'),
    })
    const failingRuntime = createWorkspaceFileIndexRuntime({ rgPath: 'fake-rg', runProcess: failingRg })
    const fallbackRuntime = createWorkspaceFileIndexRuntime({ rgPath: null })
    const failed = await failingRuntime.searchFiles({ rootPath: fixtureRoot, query: 'wss', limit: 10 })
    const fallback = await fallbackRuntime.searchFiles({ rootPath: fixtureRoot, query: 'wss', limit: 10 })
    expect(failed.entries.map((entry) => entry.path)).toEqual(fallback.entries.map((entry) => entry.path))
  })

  test('真实环境 rg（若已安装）与降级扫描均可通过同一接口检索', async () => {
    const fallbackRuntime = createWorkspaceFileIndexRuntime({ rgPath: null })
    const fallbackResult = await fallbackRuntime.searchFiles({ rootPath: fixtureRoot, query: 'web', limit: 10 })
    expect(fallbackResult.entries.length).toBeGreaterThan(0)

    const detected = detectRipgrepPath()
    if (!detected) {
      // 本机未安装 rg：仅验证降级路径可用
      expect(fallbackResult.entries.map((entry) => entry.name)).toContain('web-search-service.ts')
      return
    }
    const rgRuntime = createWorkspaceFileIndexRuntime({ rgPath: detected })
    const rgResult = await rgRuntime.searchFiles({ rootPath: fixtureRoot, query: 'web', limit: 10 })
    expect(rgResult.entries.length).toBeGreaterThan(0)
    expect(rgResult.entries.some((entry) => entry.name === 'web-search-service.ts')).toBe(true)
    // rg 路径同样遵守 .gitignore（--no-require-git）
    const ignored = await rgRuntime.searchFiles({ rootPath: fixtureRoot, query: 'app.log', limit: 10 })
    expect(ignored.entries.some((entry) => entry.path === 'app.log')).toBe(false)
  })

  test('getCacheStatus 反映缓存条目、进行中扫描、最近扫描耗时与失效时间', async () => {
    let tick = 1000
    const runtime = createWorkspaceFileIndexRuntime({
      rgPath: null,
      now: () => {
        tick += 10
        return tick
      },
    })

    // 尚未搜索时为零态：不触发扫描，也不伪造耗时
    const initial = runtime.getCacheStatus()
    expect(initial.rgAvailable).toBe(false)
    expect(initial.cacheEntries).toBe(0)
    expect(initial.activeScans).toBe(0)
    expect(initial.ttlMs).toBe(WORKSPACE_FILE_INDEX_TTL_MS)
    expect(initial.lastScanDurationMs).toBeUndefined()
    expect(initial.lastScanCompletedAt).toBeUndefined()

    await runtime.searchFiles({ rootPath: fixtureRoot, query: 'web', limit: 5 })
    const afterScan = runtime.getCacheStatus()
    expect(afterScan.cacheEntries).toBe(1)
    expect(afterScan.activeScans).toBe(0)
    expect(afterScan.lastScanDurationMs).toBeGreaterThanOrEqual(0)
    expect(afterScan.lastScanCompletedAt).toBeGreaterThan(0)

    // watcher 失效后缓存条目归零并记录失效时间
    runtime.invalidate()
    const afterInvalidate = runtime.getCacheStatus()
    expect(afterInvalidate.cacheEntries).toBe(0)
    expect(afterInvalidate.lastInvalidatedAt).toBeGreaterThan(0)
  })

  test('显式注入的 rgPath 直接体现在缓存状态中且不改变扫描行为', () => {
    const runtime = createWorkspaceFileIndexRuntime({ rgPath: 'fake-rg' })
    const status = runtime.getCacheStatus()
    expect(status.rgAvailable).toBe(true)
    expect(status.rgPath).toBe('fake-rg')

    const disabled = createWorkspaceFileIndexRuntime({ rgPath: null }).getCacheStatus()
    expect(disabled.rgAvailable).toBe(false)
    expect(disabled.rgPath).toBeUndefined()
  })

  test('默认运行时缓存状态在未扫描时返回零态且不抛错', () => {
    const status = getWorkspaceFileIndexCacheStatus()
    expect(typeof status.rgAvailable).toBe('boolean')
    expect(status.cacheEntries).toBeGreaterThanOrEqual(0)
    expect(status.activeScans).toBeGreaterThanOrEqual(0)
    expect(status.ttlMs).toBe(WORKSPACE_FILE_INDEX_TTL_MS)
  })

  test('rg 因输出上限被 SIGTERM 截断（code=null, outputTruncated=true）时直接消费已有命中而不降级', async () => {
    const matchLine = JSON.stringify({
      type: 'match',
      data: {
        path: { text: 'src/web.ts' },
        line_number: 3,
        lines: { text: 'export const truncatedHit = true\n' },
      },
    })
    const runtime = createWorkspaceFileIndexRuntime({
      rgPath: 'fake-rg',
      runProcess: async () => ({
        stdout: `${matchLine}\n`,
        stderr: '',
        code: null,
        timedOut: false,
        outputTruncated: true,
      }),
    })

    const result = await runtime.searchContents({
      rootPath: fixtureRoot,
      query: 'truncatedHit',
      limit: 10,
    })
    expect(result.truncated).toBe(true)
    expect(result.hits).toHaveLength(1)
    expect(result.hits[0]?.path).toBe('src/web.ts')
    expect(result.hits[0]?.line).toBe(3)
  })
})
