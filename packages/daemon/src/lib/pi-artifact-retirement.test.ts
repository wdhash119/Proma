import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { resolveAppFile } from './test-support/read-app-file'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import {
  PI_ARTIFACT_RETIREMENT_TTL_MS,
  retirePiSessionArtifact,
  sweepRetiredPiSessionArtifacts,
} from './pi-artifact-retirement'

let tempRoot: string
let sdkSessionsDir: string
let manifestPath: string
let sessionsIndexPath: string

beforeEach(() => {
  tempRoot = mkdtempSync(join(os.tmpdir(), 'proma-pi-retire-'))
  const configDir = join(tempRoot, 'config')
  sdkSessionsDir = join(configDir, 'sdk-config', 'sessions')
  mkdirSync(sdkSessionsDir, { recursive: true })
  manifestPath = join(configDir, 'pi-session-retired.json')
  sessionsIndexPath = join(configDir, 'agent-sessions.json')
})

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true })
})

function paths() {
  return { manifestPath, sdkSessionsDir, sessionsIndexPath }
}

function createArtifact(name: string): { artifactPath: string; sidecarPath: string } {
  const artifactPath = join(sdkSessionsDir, name)
  const sidecarPath = `${artifactPath}.spine.jsonl`
  writeFileSync(artifactPath, '{"type":"session"}\n', 'utf-8')
  writeFileSync(sidecarPath, '{"sidecar":true}\n', 'utf-8')
  return { artifactPath, sidecarPath }
}

function readManifestEntries(): Array<{ path: string; retiredAt: number; attempts: number }> {
  if (!existsSync(manifestPath)) return []
  const raw = JSON.parse(readFileSync(manifestPath, 'utf-8')) as { entries?: Array<{ path: string; retiredAt: number; attempts: number }> }
  return raw.entries ?? []
}

describe('Pi artifact 退役清单与 TTL 回收', () => {
  test('退役登记仅接受 sessions 数据根内且存在的文件，并去重', () => {
    const { artifactPath } = createArtifact('in-root.jsonl')
    const outside = join(tempRoot, 'outside.jsonl')
    writeFileSync(outside, 'x')

    expect(retirePiSessionArtifact(outside, paths())).toBe(false)
    expect(retirePiSessionArtifact(join(sdkSessionsDir, 'missing.jsonl'), paths())).toBe(false)
    expect(retirePiSessionArtifact(artifactPath, paths())).toBe(true)
    expect(retirePiSessionArtifact(artifactPath, paths())).toBe(false)
    expect(readManifestEntries().map((entry) => entry.path)).toEqual([artifactPath])
  })

  test('未过宽限期不删除；到期且未被引用时删除 artifact 与 sidecar 并清空清单', () => {
    const { artifactPath, sidecarPath } = createArtifact('old.jsonl')
    retirePiSessionArtifact(artifactPath, paths())
    const entry = readManifestEntries()[0]!
    const ttl = PI_ARTIFACT_RETIREMENT_TTL_MS

    const before = sweepRetiredPiSessionArtifacts({
      ...paths(),
      now: entry.retiredAt + ttl - 1,
      ttlMs: ttl,
    })
    expect(before.deletedArtifacts).toBe(0)
    expect(existsSync(artifactPath)).toBe(true)
    expect(readManifestEntries()).toHaveLength(1)

    const after = sweepRetiredPiSessionArtifacts({
      ...paths(),
      now: entry.retiredAt + ttl,
      ttlMs: ttl,
    })
    expect(after.deletedArtifacts).toBe(1)
    expect(after.deletedSidecars).toBe(1)
    expect(existsSync(artifactPath)).toBe(false)
    expect(existsSync(sidecarPath)).toBe(false)
    expect(readManifestEntries()).toEqual([])
  })

  test('宽限期后仍被会话索引引用时跳过删除并移除清单项', () => {
    const { artifactPath, sidecarPath } = createArtifact('referenced.jsonl')
    retirePiSessionArtifact(artifactPath, paths())
    const entry = readManifestEntries()[0]!
    writeFileSync(sessionsIndexPath, JSON.stringify({
      sessions: [{ id: 'session-1', piSessionFile: artifactPath }],
    }), 'utf-8')

    const result = sweepRetiredPiSessionArtifacts({
      ...paths(),
      now: entry.retiredAt + PI_ARTIFACT_RETIREMENT_TTL_MS + 1,
    })
    expect(result.skippedReferenced).toBe(1)
    expect(result.deletedArtifacts).toBe(0)
    expect(existsSync(artifactPath)).toBe(true)
    expect(existsSync(sidecarPath)).toBe(true)
    expect(readManifestEntries()).toEqual([])
  })

  test('会话索引损坏时保守中止，不删除 artifact 也不改清单', () => {
    const { artifactPath } = createArtifact('corrupt-index.jsonl')
    retirePiSessionArtifact(artifactPath, paths())
    writeFileSync(sessionsIndexPath, '{not-valid-json', 'utf-8')

    const result = sweepRetiredPiSessionArtifacts({
      ...paths(),
      now: Date.now() + PI_ARTIFACT_RETIREMENT_TTL_MS + 1,
    })
    expect(result.aborted).toBe(true)
    expect(result.deletedArtifacts).toBe(0)
    expect(existsSync(artifactPath)).toBe(true)
    expect(readManifestEntries()).toHaveLength(1)
  })

  test('清单中的越界路径不删除对应文件，仅移除清单项', () => {
    const outside = join(tempRoot, 'outside-keep.jsonl')
    writeFileSync(outside, 'keep')
    writeFileSync(manifestPath, JSON.stringify({
      version: 1,
      entries: [{ path: outside, retiredAt: 1, attempts: 0 }],
    }), 'utf-8')

    const result = sweepRetiredPiSessionArtifacts({
      ...paths(),
      now: Date.now() + PI_ARTIFACT_RETIREMENT_TTL_MS + 1,
    })
    expect(result.skippedInvalid).toBe(1)
    expect(existsSync(outside)).toBe(true)
    expect(readManifestEntries()).toEqual([])
  })
})

describe('回退接入退役回收的接线契约', () => {
  const read = (relativePath: string): string => readFileSync(resolveAppFile(relativePath), 'utf-8')

  test('Given 回退函数 When 检查两个分支 Then metadata 成功后清理旧 sidecar 并登记退役', () => {
    const source = read('src/main/lib/agent-session-manager.ts')
    expect(source).toContain('removeLiveCompactSidecar(previousPiSessionFile)')
    expect(source).toContain('retirePiSessionArtifact(previousPiSessionFile)')
    // 两处：空状态回退与带锚点分支回退。
    expect(source.match(/retirePiSessionArtifact\(previousPiSessionFile\)/g)?.length).toBe(2)
    expect(source.match(/removeLiveCompactSidecar\(previousPiSessionFile\)/g)?.length).toBe(2)
  })

  test('Given 应用启动与退出 When 检查 Then 启动定时回收并在退出时停止', () => {
    const source = read('src/main/index.ts')
    expect(source).toContain('startRetiredPiSessionArtifactSweep()')
    expect(source).toContain('stopRetiredPiSessionArtifactSweep?.()')
  })
})
