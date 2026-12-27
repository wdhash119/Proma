import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import {
  createPlatformMasterKeyProvider,
  getDpapiKeyFilePath,
  getMasterKeyFilePath,
  type MasterKeyCommandResult,
  type MasterKeyCommandRunner,
} from './index'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'proma-platform-key-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function ok(stdout = ''): MasterKeyCommandResult {
  return { status: 0, stdout, stderr: '' }
}

function fail(): MasterKeyCommandResult {
  return { status: 1, stdout: '', stderr: 'unavailable' }
}

describe('createPlatformMasterKeyProvider 文件优先', () => {
  test('既有 0600 master.key 存在时优先使用，绝不调用原生命令', () => {
    const dir = makeTempDir()
    const keyFile = getMasterKeyFilePath(dir)
    mkdirSync(join(dir, '.secrets'), { recursive: true, mode: 0o700 })
    const existingKey = randomBytes(32)
    writeFileSync(keyFile, existingKey.toString('base64'), { encoding: 'utf8', mode: 0o600 })

    const calls: string[] = []
    const runner: MasterKeyCommandRunner = (command) => {
      calls.push(command)
      return fail()
    }
    const provider = createPlatformMasterKeyProvider({ configDir: dir, platform: 'darwin', runner })
    const key = provider.getKey()
    expect(key?.equals(existingKey)).toBe(true)
    expect(provider.getOrCreateKey()?.equals(existingKey)).toBe(true)
    expect(calls).toEqual([])
  })
})

describe('createPlatformMasterKeyProvider 平台原生存储', () => {
  test('macOS 使用 security 读取并缓存密钥；缺失时生成并写入 Keychain', () => {
    const dir = makeTempDir()
    const storedKey = randomBytes(32)
    const calls: Array<{ command: string; args: string[] }> = []
    const runner: MasterKeyCommandRunner = (command, args) => {
      calls.push({ command, args })
      if (args[0] === 'find-generic-password') return ok(`${storedKey.toString('base64')}\n`)
      if (args[0] === 'add-generic-password') return ok()
      return fail()
    }
    const provider = createPlatformMasterKeyProvider({ configDir: dir, platform: 'darwin', runner })
    expect(provider.getKey()?.equals(storedKey)).toBe(true)
    expect(provider.getOrCreateKey()?.equals(storedKey)).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.command).toBe('security')
    expect(calls[0]?.args).toContain('find-generic-password')

    // 未找到时生成并写入 security add-generic-password
    const freshCalls: Array<{ command: string; args: string[] }> = []
    const writeRunner: MasterKeyCommandRunner = (command, args) => {
      freshCalls.push({ command, args })
      if (args[0] === 'find-generic-password') return fail()
      if (args[0] === 'add-generic-password') return ok()
      return fail()
    }
    const freshProvider = createPlatformMasterKeyProvider({
      configDir: makeTempDir(),
      platform: 'darwin',
      runner: writeRunner,
    })
    const created = freshProvider.getOrCreateKey()
    expect(created?.length).toBe(32)
    expect(freshCalls.map((call) => call.args[0])).toEqual(['find-generic-password', 'add-generic-password'])
    // 同实例缓存一致
    expect(freshProvider.getKey()?.equals(created!)).toBe(true)
    expect(getMasterKeyFilePath(dir)).not.toBe('')
  })

  test('Linux 使用 secret-tool lookup/store，store 通过标准输入传递密钥', () => {
    const dir = makeTempDir()
    let storedValue: string | undefined
    const calls: Array<{ command: string; args: string[]; input?: string }> = []
    const runner: MasterKeyCommandRunner = (command, args, options) => {
      calls.push({ command, args, input: options?.input })
      if (args[0] === 'lookup') return storedValue ? ok(storedValue) : fail()
      if (args[0] === 'store') {
        storedValue = options?.input
        return ok()
      }
      return fail()
    }
    const provider = createPlatformMasterKeyProvider({ configDir: dir, platform: 'linux', runner })
    expect(provider.getKey()).toBeNull()
    const created = provider.getOrCreateKey()
    expect(created?.length).toBe(32)
    expect(storedValue).toBe(created!.toString('base64'))
    expect(calls.map((call) => call.args[0])).toEqual(['lookup', 'lookup', 'store'])
    expect(provider.getKey()?.equals(created!)).toBe(true)
  })

  test('Windows DPAPI：首次生成写入 .secrets/master.key.dpapi，重启后可解密同一密钥', () => {
    const dir = makeTempDir()
    const protectedBlobs = new Map<string, string>()
    let protectCount = 0
    const runner: MasterKeyCommandRunner = (command, args) => {
      expect(command).toBe('powershell')
      const script = args[args.length - 1] ?? ''
      if (script.includes('::Protect(')) {
        const match = /FromBase64String\('([^']+)'\)/.exec(script)
        if (!match?.[1]) return fail()
        protectCount += 1
        const blob = Buffer.from(`dpapi:${match[1]}`).toString('base64')
        protectedBlobs.set(blob, match[1])
        return ok(blob)
      }
      if (script.includes('::Unprotect(')) {
        const match = /FromBase64String\('([^']+)'\)/.exec(script)
        const plain = match?.[1] ? protectedBlobs.get(match[1]) : undefined
        if (!plain) return fail()
        return ok(plain)
      }
      return fail()
    }
    const first = createPlatformMasterKeyProvider({ configDir: dir, platform: 'win32', runner })
    const created = first.getOrCreateKey()
    expect(created?.length).toBe(32)
    expect(protectCount).toBe(1)
    const dpapiPath = getDpapiKeyFilePath(dir)
    const blobOnDisk = readFileSync(dpapiPath, 'utf8').trim()
    expect(blobOnDisk.length).toBeGreaterThan(0)
    expect(readFileSync(dpapiPath, 'utf8')).not.toContain(created!.toString('base64'))

    const second = createPlatformMasterKeyProvider({ configDir: dir, platform: 'win32', runner })
    expect(second.getKey()?.equals(created!)).toBe(true)
  })
})

describe('createPlatformMasterKeyProvider 失败回退', () => {
  test('原生命令失败时回退生成 0600 文件密钥，并保证 getKey 与 getOrCreateKey 一致', () => {
    const dir = makeTempDir()
    const runner: MasterKeyCommandRunner = () => fail()
    const provider = createPlatformMasterKeyProvider({ configDir: dir, platform: 'linux', runner })
    expect(provider.getKey()).toBeNull()
    const created = provider.getOrCreateKey()
    expect(created).not.toBeNull()
    expect(created!.length).toBe(32)
    expect(provider.getKey()?.equals(created!)).toBe(true)
    const keyFile = getMasterKeyFilePath(dir)
    expect(readFileSync(keyFile, 'utf8').trim()).toBe(created!.toString('base64'))
    // 重新创建 provider 仍从文件读回同一密钥
    const reopened = createPlatformMasterKeyProvider({ configDir: dir, platform: 'linux', runner })
    expect(reopened.getKey()?.equals(created!)).toBe(true)
  })
})
