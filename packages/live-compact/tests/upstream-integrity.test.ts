import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  checkUpstreamDrift,
  collectPortingRowIds,
  restoreUpstreamImports,
  runDriftCheckCli,
  sha256Hex,
  type DriftCheckInput,
  type UpstreamIntegrityFile,
  type UpstreamManifest,
} from '../scripts/check-upstream-drift'

const packageRoot = join(import.meta.dir, '..')
const upstreamModuleNames = ['plan', 'select', 'cooldown', 'recall'] as const

function readManifestText(): string {
  return readFileSync(join(packageRoot, 'UPSTREAM.json'), 'utf8')
}

function readManifest(): UpstreamManifest {
  return JSON.parse(readManifestText()) as UpstreamManifest
}

function cloneManifest(): UpstreamManifest {
  return JSON.parse(readManifestText()) as UpstreamManifest
}

function readPortingLedger(): string {
  return readFileSync(join(packageRoot, 'PORTING.md'), 'utf8')
}

function readManagedBytes(relativePath: string): Uint8Array {
  return new Uint8Array(readFileSync(join(packageRoot, relativePath)))
}

function readManagedText(relativePath: string): string {
  return new TextDecoder().decode(readManagedBytes(relativePath))
}

function baseInput(overrides: Partial<DriftCheckInput> = {}): DriftCheckInput {
  return {
    manifest: readManifest(),
    portingLedger: readPortingLedger(),
    readCurrent: readManagedBytes,
    ...overrides,
  }
}

function issueText(report: ReturnType<typeof checkUpstreamDrift>): string {
  return report.issues.map((issue) => `${issue.file}｜${issue.message}｜${issue.hint ?? ''}`).join('\n')
}

function entryOf(manifest: UpstreamManifest, file: string): UpstreamIntegrityFile {
  const entry = manifest.integrity.files[file]
  if (!entry) throw new Error(`测试前置失败：${file} 没有登记`)
  return entry
}

describe('Live Compact 上游完整性：当前工作树', () => {
  test('Given 当前工作树 When 按 UPSTREAM.json 登记校验 Then 全部通过且覆盖 8 个受管文件', () => {
    const report = checkUpstreamDrift(baseInput())

    expect(report.issues).toEqual([])
    expect(report.ok).toBe(true)
    expect(report.checked).toEqual(readManifest().files)
    expect(report.checked.length).toBe(8)
  })

  test('Given UPSTREAM.json When 检查登记集合 Then files 与 integrity.files 一一对应', () => {
    const manifest = readManifest()
    expect(Object.keys(manifest.integrity.files).sort()).toEqual([...manifest.files].sort())
    expect(manifest.integrity.algorithm).toBe('sha256')
  })

  test('Given 四件算法与四份测试 When 读 status Then 只有 #43 的两个算法件与 select 测试是补丁', () => {
    const manifest = readManifest()
    const patched = manifest.files.filter((file) => entryOf(manifest, file).status === 'proma-patch')

    expect(patched.sort()).toEqual(['src/plan.ts', 'src/select.ts', 'tests/select.test.ts'])
    for (const file of patched) {
      expect(entryOf(manifest, file).portingRefs).toEqual(['#43'])
    }
    for (const name of upstreamModuleNames) {
      const status = entryOf(manifest, `src/${name}.ts`).status
      expect(['identical', 'proma-patch']).toContain(status)
    }
  })

  test('Given PORTING.md When 收集台账编号 Then #43 存在且被 plan/select 补丁引用', () => {
    const ids = collectPortingRowIds(readPortingLedger())
    expect(ids.has('#43')).toBe(true)

    const manifest = readManifest()
    for (const file of ['src/plan.ts', 'src/select.ts', 'tests/select.test.ts']) {
      for (const ref of entryOf(manifest, file).portingRefs) {
        expect(ids.has(ref)).toBe(true)
      }
    }
  })

  test('Given 只改了导入路径的测试 When 逆转本地化 Then 与 pinned 上游逐字节一致', () => {
    const manifest = readManifest()
    // select.test.ts 另有 #43 断言，不是纯导入本地化；其余三份必须逐字节等价。
    const importOnly = upstreamModuleNames.filter((name) => name !== 'select')
    expect(importOnly.length).toBe(3)
    expect(entryOf(manifest, 'tests/select.test.ts').status).toBe('proma-patch')

    for (const name of importOnly) {
      const file = `tests/${name}.test.ts`
      const entry = entryOf(manifest, file)
      expect(entry.status).toBe('import-paths')

      const restored = restoreUpstreamImports(readManagedText(file), name)
      expect(sha256Hex(new TextEncoder().encode(restored))).toBe(entry.upstreamSha256)
      expect(restored).not.toContain(`"../src/${name}.ts"`)
    }
  })

  test('Given tests/select.test.ts When 逆转本地化 Then 与上游不同（因为多了 Proma 断言）', () => {
    const entry = entryOf(readManifest(), 'tests/select.test.ts')
    const restored = restoreUpstreamImports(readManagedText('tests/select.test.ts'), 'select')
    expect(sha256Hex(new TextEncoder().encode(restored))).not.toBe(entry.upstreamSha256)
  })
})

describe('Live Compact 上游完整性：未登记改动', () => {
  test('Given 受管文件被改一个字符 When 校验 Then 报 current sha256 不一致并给出登记指引', () => {
    const original = readManagedText('src/cooldown.ts')
    const report = checkUpstreamDrift(
      baseInput({
        readCurrent: (relativePath) =>
          relativePath === 'src/cooldown.ts'
            ? new TextEncoder().encode(original.replace('export function', 'export  function'))
            : readManagedBytes(relativePath),
      }),
    )

    expect(report.ok).toBe(false)
    expect(issueText(report)).toContain('src/cooldown.ts｜current sha256 与登记不一致')
    expect(issueText(report)).toContain('UPSTREAM.json')
    expect(issueText(report)).toContain('PORTING.md')
  })

  test('Given 受管文件缺少登记 When 校验 Then 直接失败', () => {
    const manifest = cloneManifest()
    delete manifest.integrity.files['src/recall.ts']
    const report = checkUpstreamDrift(baseInput({ manifest }))

    expect(report.ok).toBe(false)
    expect(issueText(report)).toContain('src/recall.ts｜UPSTREAM.json 的 integrity.files 缺少该受管文件的登记')
  })

  test('Given integrity 多出 files 之外的路径 When 校验 Then 报多余登记', () => {
    const manifest = cloneManifest()
    manifest.integrity.files['src/thunder.ts'] = {
      upstreamPath: 'extensions/thunder.ts',
      upstreamSha256: 'a'.repeat(64),
      currentSha256: 'a'.repeat(64),
      status: 'identical',
      portingRefs: [],
    }
    const report = checkUpstreamDrift(baseInput({ manifest }))

    expect(report.ok).toBe(false)
    expect(issueText(report)).toContain('src/thunder.ts｜integrity.files 登记了 files 列表之外的路径')
  })
})

describe('Live Compact 上游完整性：status 与上游关系', () => {
  test('Given proma-patch 但 portingRefs 为空 When 校验 Then 失败', () => {
    const manifest = cloneManifest()
    entryOf(manifest, 'src/plan.ts').portingRefs = []
    const report = checkUpstreamDrift(baseInput({ manifest }))

    expect(report.ok).toBe(false)
    expect(issueText(report)).toContain('status 为 proma-patch 但 portingRefs 为空')
  })

  test('Given portingRefs 指向不存在的台账行 When 校验 Then 失败', () => {
    const manifest = cloneManifest()
    entryOf(manifest, 'src/select.ts').portingRefs = ['#999']
    const report = checkUpstreamDrift(baseInput({ manifest }))

    expect(report.ok).toBe(false)
    expect(issueText(report)).toContain('引用了 PORTING.md 不存在的台账行 #999')
  })

  test('Given status=identical 但内容被改 When 校验 Then 报不是逐字节一致', () => {
    const original = readManagedText('src/recall.ts')
    const report = checkUpstreamDrift(
      baseInput({
        readCurrent: (relativePath) =>
          relativePath === 'src/recall.ts'
            ? new TextEncoder().encode(`${original}\n`)
            : readManagedBytes(relativePath),
      }),
    )

    expect(report.ok).toBe(false)
    expect(issueText(report)).toContain('status=identical 但当前文件 sha256 与 pinned 上游不相同')
  })

  test('Given status=import-paths 但算法真的改了 When 校验 Then 报逆转后与上游不一致', () => {
    const original = readManagedText('tests/plan.test.ts')
    const report = checkUpstreamDrift(
      baseInput({
        readCurrent: (relativePath) =>
          relativePath === 'tests/plan.test.ts'
            ? new TextEncoder().encode(`${original}\ntest("extra", () => {});\n`)
            : readManagedBytes(relativePath),
      }),
    )

    expect(report.ok).toBe(false)
    expect(issueText(report)).toContain('逆转导入本地化后与 pinned 上游不一致')
  })
})

describe('Live Compact 上游完整性：--upstream 上游侧校验', () => {
  const upstreamLedger = readPortingLedger()

  function singleFileManifest(file: string): UpstreamManifest {
    const entry = entryOf(readManifest(), file)
    return {
      name: 'pi-live-compact',
      repo: 'https://github.com/carrotciallo/pi-live-compact',
      commit: '6da2d086f111171446e0eda610527732b1800f4a',
      version: '0.12.0',
      files: [file],
      integrity: { algorithm: 'sha256', evidence: [], files: { [file]: entry } },
    }
  }

  test('Given 上游字节与 pinned 一致 When 校验 Then 通过（逐字节文件）', () => {
    const report = checkUpstreamDrift({
      manifest: singleFileManifest('src/cooldown.ts'),
      portingLedger: upstreamLedger,
      readCurrent: readManagedBytes,
      readUpstream: () => readManagedBytes('src/cooldown.ts'),
    })

    expect(report.issues).toEqual([])
  })

  test('Given 上游字节与 pinned 一致 When 校验 Then 通过（只改导入路径的测试）', () => {
    const restored = new TextEncoder().encode(
      restoreUpstreamImports(readManagedText('tests/plan.test.ts'), 'plan'),
    )
    const report = checkUpstreamDrift({
      manifest: singleFileManifest('tests/plan.test.ts'),
      portingLedger: upstreamLedger,
      readCurrent: readManagedBytes,
      readUpstream: () => restored,
    })

    expect(report.issues).toEqual([])
  })

  test('Given 上游来源不是 pinned commit When 校验 Then 报上游 hash 不一致且提示不要反填', () => {
    const report = checkUpstreamDrift({
      manifest: singleFileManifest('src/cooldown.ts'),
      portingLedger: upstreamLedger,
      readCurrent: readManagedBytes,
      readUpstream: () => new TextEncoder().encode('// 别的 commit\n'),
    })

    expect(report.ok).toBe(false)
    expect(issueText(report)).toContain('的 sha256 与 pinned 登记不一致')
    expect(issueText(report)).toContain('不要用当前文件反填上游 hash')
  })
})

describe('Live Compact 上游完整性：CLI 退出码', () => {
  const tempDirs: string[] = []

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'live-compact-drift-'))
    tempDirs.push(dir)
    return dir
  }

  test('Given 干净工作树 When 跑检查 Then 退出码 0 并报告通过', () => {
    const lines: string[] = []
    return runDriftCheckCli([], { packageRoot, stdout: (line) => lines.push(line), stderr: () => undefined }).then(
      (code) => {
        expect(code).toBe(0)
        expect(lines.join('\n')).toContain('通过：当前内容与 UPSTREAM.json 登记一致')
      },
    )
  })

  test('Given 工作树出现未登记改动 When 跑检查 Then 退出码 1 并给出可操作提示', async () => {
    const stderr: string[] = []
    const code = await runDriftCheckCli([], {
      packageRoot,
      stdout: () => undefined,
      stderr: (line) => stderr.push(line),
      readFile: (absolutePath) => {
        const bytes = new Uint8Array(readFileSync(absolutePath))
        if (!absolutePath.endsWith(join('src', 'cooldown.ts'))) return bytes
        return new TextEncoder().encode(`${new TextDecoder().decode(bytes)}\n// 未登记改动\n`)
      },
    })

    expect(code).toBe(1)
    expect(stderr.join('\n')).toContain('current sha256 与登记不一致')
    expect(stderr.join('\n')).toContain('处理：')
  })

  test('Given --upstream 缺值 When 跑检查 Then 退出码 2', async () => {
    const stderr: string[] = []
    const code = await runDriftCheckCli(['--upstream'], {
      packageRoot,
      stdout: () => undefined,
      stderr: (line) => stderr.push(line),
    })

    expect(code).toBe(2)
    expect(stderr.join('\n')).toContain('缺少 --upstream 的值')
  })

  test('Given --upstream 指向空目录 When 跑检查 Then 退出码 1 并提示上游文件缺失', async () => {
    const stderr: string[] = []
    const code = await runDriftCheckCli(['--upstream', makeTempDir()], {
      packageRoot,
      stdout: () => undefined,
      stderr: (line) => stderr.push(line),
    })

    expect(code).toBe(1)
    expect(stderr.join('\n')).toContain('读取上游文件 extensions/plan.ts 失败')
    expect(stderr.join('\n')).toContain('确认 --upstream 指向 pi-live-compact')
  })

  test('Given --upstream 指向不存在的路径 When 跑检查 Then 退出码 2', async () => {
    const stderr: string[] = []
    const code = await runDriftCheckCli(['--upstream', join(makeTempDir(), 'missing')], {
      packageRoot,
      stdout: () => undefined,
      stderr: (line) => stderr.push(line),
    })

    expect(code).toBe(2)
    expect(stderr.join('\n')).toContain('--upstream 不是目录')
  })

  test('Given 未知参数 When 跑检查 Then 退出码 2 并打印用法', async () => {
    const stderr: string[] = []
    const code = await runDriftCheckCli(['--force'], {
      packageRoot,
      stdout: () => undefined,
      stderr: (line) => stderr.push(line),
    })

    expect(code).toBe(2)
    expect(stderr.join('\n')).toContain('未知参数：--force')
  })

  test('Given 测试结束 When 清理 Then 临时目录被删除', () => {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true })
    }
    tempDirs.length = 0
    expect(tempDirs).toEqual([])
  })
})
