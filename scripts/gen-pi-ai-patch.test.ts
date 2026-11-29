import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  PI_RETRY_PATCH_ENTRIES,
  PI_RETRY_PATCH_SOURCES,
  type RetryPatternGroup,
} from '../apps/electron/src/main/lib/retry-patterns'
import {
  UPSTREAM_RELATIVE_PATH,
  analyzeAbsorption,
  assessPatchState,
  derivePristineFromPatch,
  extractRetryArray,
  generatePatch,
  parseArrayLiterals,
  parseCliArgs,
  parsePatchAddedLiterals,
  planInsertions,
  readPatchConfig,
  renderHunks,
  renderPatch,
  resolvePristineInput,
  validateSingleSource,
  type PatchInsertion,
} from './gen-pi-ai-patch'

const repoRoot = resolve(import.meta.dir, '..')
const scriptPath = join(repoRoot, 'scripts', 'gen-pi-ai-patch.ts')
const installedRetryJs = join(
  repoRoot,
  'node_modules',
  '@earendil-works',
  'pi-ai',
  'dist',
  'utils',
  'retry.js',
)

/** 上游数组体：故意让 NON_RETRYABLE 数组里也出现 stream_read_error 的子串，验证解析只看 RETRYABLE。 */
const DEFAULT_BODY = [
  '    "overloaded",',
  '    "fetch failed",',
  '    "ended without",',
  '    "stream ended before message_stop",',
  '    "stream ended before a terminal response event",',
  '    "http2 request did not get a response",',
  '    "provider finish_reason: error",',
  '    "timeout",',
]

function upstreamFixture(body: readonly string[] = DEFAULT_BODY): string {
  return [
    'function buildProviderErrorPattern(patterns) {',
    '    return new RegExp(patterns.join("|"), "i");',
    '}',
    'const NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN = buildProviderErrorPattern([',
    '    "GoUsageLimitError",',
    '    "upstream_stream_read_error",',
    ']);',
    'const RETRYABLE_PROVIDER_ERROR_PATTERN = buildProviderErrorPattern([',
    ...body,
    ']);',
    'export { RETRYABLE_PROVIDER_ERROR_PATTERN };',
    '',
  ].join('\n')
}

/** 上游已补 failed to fetch 的形状。 */
const BODY_WITH_FAILED_TO_FETCH = [
  '    "fetch failed",',
  '    "failed to fetch",',
  ...DEFAULT_BODY.slice(2),
]

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'proma-gen-pi-ai-patch-'))
}

/** 构造一个只有 package.json 与（可选）patch 的临时仓库，用于验证写入策略。 */
function tempRepo(patchText?: string): { dir: string; patchPath: string; packageJsonPath: string } {
  const dir = tempDir()
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify(
      { patchedDependencies: { '@earendil-works/pi-ai@1.7.0': 'patches/p.patch' } },
      null,
      2,
    ),
    'utf8',
  )
  const patchPath = join(dir, 'patches', 'p.patch')
  if (patchText !== undefined) {
    mkdirSync(dirname(patchPath), { recursive: true })
    writeFileSync(patchPath, patchText, 'utf8')
  }
  return { dir, patchPath, packageJsonPath: join(dir, 'package.json') }
}

function applyInsertions(pristineText: string, insertions: readonly PatchInsertion[]): string {
  const lines = pristineText.split('\n')
  const ordered = [...insertions].sort((left, right) => left.at - right.at)
  const out: string[] = []
  let cursor = 0
  for (const insertion of ordered) {
    out.push(...lines.slice(cursor, insertion.at))
    out.push(...insertion.lines)
    cursor = insertion.at
  }
  out.push(...lines.slice(cursor))
  return out.join('\n')
}

function runCli(
  args: readonly string[],
  env?: Record<string, string>,
): { exitCode: number; stdout: string; stderr: string } {
  const result = Bun.spawnSync({
    cmd: [process.execPath, scriptPath, ...args],
    cwd: repoRoot,
    ...(env ? { env: { ...process.env, ...env } } : {}),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return {
    exitCode: result.exitCode ?? -1,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }
}

/** 让 Bun 缓存查询落空，强制走「从现有 patch 反推 pristine」这条兜底路径。 */
function isolatedEnv(): Record<string, string> {
  const home = tempDir()
  return { USERPROFILE: home, HOME: home, BUN_INSTALL: join(home, '.bun') }
}

function writePristine(text: string): string {
  const path = join(tempDir(), 'retry.js')
  writeFileSync(path, text, 'utf8')
  return path
}

describe('extractRetryArray', () => {
  test('Given 上游文件有两个数组 Then 只取 RETRYABLE 数组体', () => {
    const array = extractRetryArray(upstreamFixture())
    const literals = parseArrayLiterals(array).map((item) => item.literal)
    expect(literals).toContain('ended without')
    expect(literals).not.toContain('GoUsageLimitError')
  })

  test('Given 字面量含正则转义 Then 解转义后可直接当正则使用', () => {
    const text = upstreamFixture(['    "request to \\\\S+ failed, reason:",'])
    const literals = parseArrayLiterals(extractRetryArray(text)).map((item) => item.literal)
    expect(literals).toEqual(['request to \\S+ failed, reason:'])
    expect(new RegExp(literals[0] ?? '').test('request to api.example.com failed, reason: boom')).toBe(
      true,
    )
  })

  test('Given CRLF 文件 Then 直接报错，不生成会与 bun 应用结果不一致的 patch', () => {
    expect(() => extractRetryArray(upstreamFixture().replaceAll('\n', '\r\n'))).toThrow('CRLF')
  })

  test('Given 不是 pi-ai retry.js Then 报错', () => {
    expect(() => extractRetryArray('const a = 1\n')).toThrow('RETRYABLE_PROVIDER_ERROR_PATTERN')
  })
})

describe('validateSingleSource', () => {
  test('Given 当前单源 Then 没有自检问题', () => {
    expect(validateSingleSource()).toEqual([])
  })
})

describe('上游覆盖判定', () => {
  test('Given 1.7.0 形状的上游 Then 6 条全部保留，不误报已覆盖', () => {
    const report = analyzeAbsorption(extractRetryArray(upstreamFixture()))
    expect(report.absorbed).toEqual([])
    expect(report.kept.map((entry) => entry.id)).toEqual(
      PI_RETRY_PATCH_ENTRIES.map((entry) => entry.id),
    )
  })

  test('Given 上游只有带前缀的 upstream_stream_read_error Then stream_read_error 仍判定为缺失', () => {
    const report = analyzeAbsorption(extractRetryArray(upstreamFixture()))
    expect(report.kept.some((entry) => entry.id === 'stream-read-error')).toBe(true)
  })

  test('Given 上游只补了一个变体 Then 多示例条目整条保留并报告部分覆盖', () => {
    // DEFAULT_BODY 里已有上游字面量 "stream ended before a terminal response event"，
    // 它只命中该条目 3 个示例中的第 3 个；只覆盖一个变体不得判为已吸收。
    const report = analyzeAbsorption(extractRetryArray(upstreamFixture()))
    expect(report.absorbed.map((entry) => entry.id)).not.toContain(
      'stream-ended-before-terminal-event',
    )
    expect(report.partial).toContainEqual({
      id: 'stream-ended-before-terminal-event',
      hit: 1,
      total: 3,
    })
  })

  test('Given 上游补齐全部变体 Then 该条才判为已覆盖', () => {
    const text = upstreamFixture([
      ...DEFAULT_BODY,
      '    "stream ended before (?:a )?terminal(?: response)? event",',
    ])
    const report = analyzeAbsorption(extractRetryArray(text))
    expect(report.absorbed.map((entry) => entry.id)).toEqual(['stream-ended-before-terminal-event'])
    expect(report.partial).toEqual([])
  })

  test('Given 上游新增 failed to fetch Then 报告 failed-to-fetch 可从 patch 移除', () => {
    const report = analyzeAbsorption(extractRetryArray(upstreamFixture(BODY_WITH_FAILED_TO_FETCH)))
    expect(report.absorbed.map((entry) => entry.id)).toEqual(['failed-to-fetch'])
  })

  test('Given 上游新增 incomplete chunked read Then 只覆盖同一条，不连带 peer closed connection', () => {
    const text = upstreamFixture([...DEFAULT_BODY, '    "incomplete chunked read",'])
    const report = analyzeAbsorption(extractRetryArray(text))
    expect(report.absorbed.map((entry) => entry.id)).toEqual(['incomplete-chunked-read'])
  })
})

describe('patch 生成', () => {
  test('Given 上游缺全部条目 Then 生成两个插入点、单个 hunk、9 行上下文', () => {
    const pristine = upstreamFixture()
    const generated = generatePatch({ pristineText: pristine })
    expect(generated.insertions).toHaveLength(3)
    const hunks = renderHunks(pristine.split('\n'), generated.insertions)
    expect(hunks).toHaveLength(1)
    expect(hunks[0]?.split('\n')[0]).toBe('@@ -9,9 +9,18 @@')
    expect(generated.patchText.startsWith('diff --git a/dist/utils/retry.js')).toBe(true)
    expect(generated.patchText).toContain(
      '+    // Proma patch: HTTP chunked/SSE 代理在响应体完整到达前断开。',
    )
  })

  test('Given 某条已被上游覆盖 Then patch 里不再新增该条', () => {
    const generated = generatePatch({ pristineText: upstreamFixture(BODY_WITH_FAILED_TO_FETCH) })
    expect(parsePatchAddedLiterals(generated.patchText)).not.toContain('failed to fetch')
    expect(generated.absorption.absorbed.map((entry) => entry.id)).toEqual(['failed-to-fetch'])
  })

  test('Given 整个分组都被覆盖 Then 该分组的注释也不写入', () => {
    const generated = generatePatch({
      pristineText: upstreamFixture([...DEFAULT_BODY, '    "failed to fetch",']),
    })
    expect(generated.patchText).not.toContain('浏览器/undici 措辞')
    expect(generated.patchText).toContain('HTTP chunked/SSE 代理在响应体完整到达前断开。')
    expect(generated.insertions).toHaveLength(2)
  })

  test('Given 只缺一个变体 Then 该条仍然完整写入 patch', () => {
    const generated = generatePatch({ pristineText: upstreamFixture() })
    expect(parsePatchAddedLiterals(generated.patchText)).toContain(
      'stream ended before (?:a )?terminal(?: response)? event',
    )
  })

  test('Given 上游删掉了锚点行 Then 报错而不是猜位置', () => {
    const pristine = upstreamFixture(DEFAULT_BODY.filter((line) => !line.includes('ended without')))
    const fullLines = pristine.split('\n')
    expect(() => planInsertions(fullLines, new Set())).toThrow('锚点在上游数组里不存在：ended without')
  })

  test('Given source 含引号与反斜杠 Then 插入前经 JSON.stringify 转义，读回后逐字符一致', () => {
    const source = 'say "hi" \\S+ done'
    const customGroup: RetryPatternGroup = {
      anchor: 'ended without',
      comment: 'round-trip 测试',
      entries: [
        {
          id: 'quoted-source',
          origin: '验证 JSON.stringify 转义，避免手拼字符串产生非法 JS 字面量',
          source,
          samples: ['say "hi" abc done'],
          terminal: 'network',
        },
      ],
    }
    const fullLines = upstreamFixture().split('\n')
    const insertions = planInsertions(fullLines, new Set(), [customGroup])
    const patchText = renderPatch(UPSTREAM_RELATIVE_PATH, fullLines, insertions)
    const addedLiterals = parsePatchAddedLiterals(patchText)
    expect(addedLiterals).toEqual([source])
    // 生成结果必须仍是合法 JS：反推 pristine 后能正常解析出新字面量。
    const patched = applyInsertions(upstreamFixture(), insertions)
    expect(parseArrayLiterals(extractRetryArray(patched)).map((item) => item.literal)).toContain(
      source,
    )
  })

  test('Given 生成 patch Then 反推 pristine 与插入后还原都能逐字节复原', () => {
    const pristine = upstreamFixture()
    const generated = generatePatch({ pristineText: pristine })
    const patched = applyInsertions(pristine, generated.insertions)
    expect(derivePristineFromPatch(patched, generated.patchText)).toBe(pristine)
    expect(generatePatch({ pristineText: pristine }).patchText).toBe(generated.patchText)
  })
})

describe('磁盘 patch 现状判定', () => {
  test('Given patch 不存在 Then 判为过期且无额外条目', () => {
    const repo = tempRepo()
    const assessment = assessPatchState({ patchPath: repo.patchPath, generatedPatchText: 'x' })
    expect(assessment.diskPatchText).toBeUndefined()
    expect(assessment.identical).toBe(false)
    expect(assessment.extra).toEqual([])
  })

  test('Given patch 含单源之外的新增条目 Then 报为 extra', () => {
    const repo = tempRepo(
      [
        'diff --git a/dist/utils/retry.js b/dist/utils/retry.js',
        '--- a/dist/utils/retry.js',
        '+++ b/dist/utils/retry.js',
        '@@ -1,1 +1,2 @@',
        '     "ended without",',
        '+    "hand edited literal",',
        '',
      ].join('\n'),
    )
    const assessment = assessPatchState({
      patchPath: repo.patchPath,
      generatedPatchText: 'whatever',
    })
    expect(assessment.extra).toEqual(['hand edited literal'])
    expect(assessment.identical).toBe(false)
  })
})

describe('命令行接口', () => {
  test('Given 未知参数 Then 按用法错误抛出', () => {
    expect(() => parseCliArgs(['--nope'])).toThrow('未知参数')
    expect(() => parseCliArgs(['--output'])).toThrow('需要一个路径参数')
  })

  test('Given --help Then 打印用法并退出 0', () => {
    const result = runCli(['--help'])
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('--check')
    expect(result.stdout).toContain('--output')
    expect(result.stdout).toContain('--repo')
  })

  test.skipIf(!existsSync(installedRetryJs))(
    'Given 已打补丁的 node_modules 与磁盘 patch Then 反推 pristine 后 --check 通过',
    () => {
      const config = readPatchConfig(repoRoot)
      const derived = derivePristineFromPatch(
        readFileSync(installedRetryJs, 'utf8'),
        readFileSync(config.patchPath, 'utf8'),
      )
      const result = runCli(['--input', writePristine(derived), '--check'])
      expect(result.exitCode).toBe(0)
      expect(result.stdout).toContain('磁盘 patch 与生成结果逐字节相同')
      expect(result.stdout).toContain('校验通过')
    },
  )

  test.skipIf(!existsSync(installedRetryJs))(
    'Given --output 指向临时文件 Then 写入内容与磁盘 patch 相同且不改仓库文件',
    () => {
      const config = readPatchConfig(repoRoot)
      const diskBefore = readFileSync(config.patchPath, 'utf8')
      const derived = derivePristineFromPatch(readFileSync(installedRetryJs, 'utf8'), diskBefore)
      const outputPath = join(tempDir(), 'generated.patch')
      const result = runCli(['--input', writePristine(derived), '--output', outputPath])
      expect(result.exitCode).toBe(0)
      expect(readFileSync(outputPath, 'utf8')).toBe(diskBefore)
      expect(readFileSync(config.patchPath, 'utf8')).toBe(diskBefore)
    },
  )

  test('Given 模拟上游新增 failed to fetch Then --check 报告可从 patch 移除并退出 1', () => {
    const result = runCli(['--input', writePristine(upstreamFixture(BODY_WITH_FAILED_TO_FETCH)), '--check'])
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain('上游已完整覆盖、可从 patch 移除（单源保留供终态分类）：failed-to-fetch')
    expect(result.stdout).not.toContain('可从单源删除')
    expect(result.stderr).toContain('请运行 --output')
  })

  test('Given 只缺一个变体 Then 报告部分覆盖但仍要求重生成', () => {
    const result = runCli(['--input', writePristine(upstreamFixture()), '--check'])
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain('上游只覆盖了部分变体（不吸收，整条保留）：stream-ended-before-terminal-event 1/3')
  })

  test('Given 磁盘 patch Then 其新增字面量与单源完全一致（条目与位置语义等价）', () => {
    const config = readPatchConfig(repoRoot)
    const added = parsePatchAddedLiterals(readFileSync(config.patchPath, 'utf8'))
    expect(added).toEqual([...PI_RETRY_PATCH_SOURCES])
  })

  test.skipIf(!existsSync(installedRetryJs))(
    'Given 未显式指定 --input Then 只读报告仍可用并列出全部条目',
    () => {
      const result = runCli([])
      expect(result.exitCode).toBe(0)
      expect(result.stdout).toContain(`单源条目：${PI_RETRY_PATCH_ENTRIES.length} 条`)
      for (const entry of PI_RETRY_PATCH_ENTRIES) {
        expect(result.stdout).toContain(`/${entry.source}/`)
      }
    },
  )

  test.skipIf(!existsSync(installedRetryJs))(
    'Given pristine 只能从现有 patch 反推 Then --check 必须非 0 并要求显式输入',
    () => {
      const result = runCli(['--check'], isolatedEnv())
      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain('--check 需要显式 pristine 输入')
      expect(result.stdout).toContain('由现有 patch 反推')
    },
  )

  test.skipIf(!existsSync(installedRetryJs))(
    'Given pristine 只能从现有 patch 反推 Then 只读报告仍退出 0',
    () => {
      const result = runCli([], isolatedEnv())
      expect(result.exitCode).toBe(0)
      expect(result.stdout).toContain('无法判定上游是否已覆盖条目')
    },
  )

  test.skipIf(!existsSync(installedRetryJs))(
    'Given pristine 只能反推 Then --output 拒绝写入，避免写出复述磁盘现状的 patch',
    () => {
      const outputPath = join(tempDir(), 'out.patch')
      const result = runCli(['--output', outputPath], isolatedEnv())
      expect(result.exitCode).toBe(1)
      expect(existsSync(outputPath)).toBe(false)
      expect(result.stderr).toContain('--output 需要显式 pristine 输入')
    },
  )

  test('Given 磁盘 patch 含单源外新增条目 Then --output 拒绝写入且不改任何文件', () => {
    const repo = tempRepo(
      [
        'diff --git a/dist/utils/retry.js b/dist/utils/retry.js',
        '--- a/dist/utils/retry.js',
        '+++ b/dist/utils/retry.js',
        '@@ -1,1 +1,2 @@',
        '     "ended without",',
        '+    "hand edited literal",',
        '',
      ].join('\n'),
    )
    const outputPath = join(repo.dir, 'out.patch')
    const result = runCli([
      '--repo',
      repo.dir,
      '--input',
      writePristine(upstreamFixture()),
      '--output',
      outputPath,
    ])
    expect(result.exitCode).toBe(1)
    expect(existsSync(outputPath)).toBe(false)
    expect(result.stderr).toContain('存在安全错误，未写入任何文件')
    expect(result.stderr).toContain('hand edited literal')
  })

  test('Given 磁盘 patch 只是缺失或过期 Then --output 允许重写并返回 0', () => {
    const repo = tempRepo()
    const outputPath = join(repo.dir, 'out.patch')
    const pristine = upstreamFixture()
    const result = runCli([
      '--repo',
      repo.dir,
      '--input',
      writePristine(pristine),
      '--output',
      outputPath,
    ])
    expect(result.exitCode).toBe(0)
    expect(readFileSync(outputPath, 'utf8')).toBe(
      generatePatch({ pristineText: pristine }).patchText,
    )
  })

  test('Given --input 指向已打补丁的文件 Then 拒绝并提示', () => {
    const patchedPath = writePristine(
      upstreamFixture([...DEFAULT_BODY, '    // Proma patch: 手写', '    "failed to fetch",']),
    )
    const result = runCli(['--input', patchedPath, '--check'])
    expect(result.exitCode).toBe(2)
    expect(result.stderr).toContain('不能当作 pristine 输入')
  })
})

describe('resolvePristineInput', () => {
  test('Given 显式 pristine 文件 Then 判定覆盖分析可用', () => {
    const input = resolvePristineInput({
      repoRoot,
      version: '1.7.0',
      explicitPath: writePristine(upstreamFixture()),
    })
    expect(input.kind).toBe('explicit')
    expect(input.absorption).toBe('available')
  })

  test('Given 请求不存在的版本 Then 明确报错而不是静默用已打补丁文件', () => {
    expect(() => resolvePristineInput({ repoRoot, version: '0.0.1-not-real' })).toThrow()
  })
})
