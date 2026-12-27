/**
 * 平台主密钥提供者（proma-enc:v2 主密钥）。
 *
 * 解析顺序：
 * 1. 既有 `<configDir>/.secrets/master.key`（0600 文件，合法 32 字节 base64）必须优先使用，
 *    保证升级前写入的密文不会失效；
 * 2. 按平台尝试原生存储：
 *    - macOS：`security find-generic-password` / `add-generic-password`；
 *    - Linux：`secret-tool lookup` / `secret-tool store`；
 *    - Windows：DPAPI（PowerShell `System.Security.Cryptography.ProtectedData`），
 *      密文保存于 `<configDir>/.secrets/master.key.dpapi`；
 * 3. 原生存储不可用或读写失败时，回退到 `createFileMasterKeyProvider` 生成 0600 文件。
 *
 * 已解析出的密钥在实例内缓存，保证 `getKey` / `getOrCreateKey` 返回同一份密钥。
 * 命令执行器与平台均可注入，单元测试不会调用真实系统命令。
 */

import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createFileMasterKeyProvider, type MasterKeyProvider } from './secret-codec'

const MASTER_KEY_LENGTH = 32
const KEYCHAIN_SERVICE = 'com.proma.master-key'
const DEFAULT_ACCOUNT = 'proma'
const DPAPI_SCRIPT_PREFIX = 'Add-Type -AssemblyName System.Security; '
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/

export interface MasterKeyCommandResult {
  /** 进程退出码；命令无法启动时为 null */
  status: number | null
  stdout: string
  stderr: string
  /** 命令启动失败（如命令不存在）时的错误信息 */
  error?: Error
}

export interface MasterKeyCommandOptions {
  /** 写入标准输入的文本（Linux secret-tool store 使用） */
  input?: string
  /** 覆盖子进程环境变量 */
  env?: NodeJS.ProcessEnv
}

export type MasterKeyCommandRunner = (
  command: string,
  args: string[],
  options?: MasterKeyCommandOptions,
) => MasterKeyCommandResult

export interface PlatformMasterKeyProviderOptions {
  /** Proma 配置根目录（主密钥文件位于 `<configDir>/.secrets/`） */
  configDir: string
  /** 平台覆盖（默认 `process.platform`，测试可注入 'darwin' | 'linux' | 'win32'） */
  platform?: NodeJS.Platform
  /** 命令执行器覆盖（默认 spawnSync；测试注入假实现，不调用真实系统命令） */
  runner?: MasterKeyCommandRunner
  /** Keychain / secret-tool 账户名（默认 'proma'） */
  account?: string
  /** 子进程环境变量覆盖（默认 process.env） */
  env?: NodeJS.ProcessEnv
}

/** 既有 0600 文件主密钥路径（必须优先读取）。 */
export function getMasterKeyFilePath(configDir: string): string {
  return join(configDir, '.secrets', 'master.key')
}

/** Windows DPAPI 密文主密钥路径。 */
export function getDpapiKeyFilePath(configDir: string): string {
  return join(configDir, '.secrets', 'master.key.dpapi')
}

function decodeBase64Key(raw: string): Buffer | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length % 4 !== 0 || !BASE64_PATTERN.test(trimmed)) return null
  const buf = Buffer.from(trimmed, 'base64')
  return buf.length === MASTER_KEY_LENGTH ? buf : null
}

function defaultCommandRunner(
  command: string,
  args: string[],
  options?: MasterKeyCommandOptions,
): MasterKeyCommandResult {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    input: options?.input,
    env: options?.env ?? process.env,
    timeout: 10_000,
    windowsHide: true,
  })
  const error = result.error instanceof Error ? result.error : undefined
  return {
    status: result.status,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
    ...(error ? { error } : {}),
  }
}

function buildDpapiScript(operation: 'Protect' | 'Unprotect', payloadBase64: string): string {
  return (
    `${DPAPI_SCRIPT_PREFIX}` +
    `[Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::${operation}(` +
    `[Convert]::FromBase64String('${payloadBase64}'), ` +
    `$null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser))`
  )
}

export function createPlatformMasterKeyProvider(
  options: PlatformMasterKeyProviderOptions,
): MasterKeyProvider {
  const platform = options.platform ?? process.platform
  const runner = options.runner ?? defaultCommandRunner
  const env = options.env
  const account = options.account ?? DEFAULT_ACCOUNT
  const fileProvider = createFileMasterKeyProvider(getMasterKeyFilePath(options.configDir))
  const dpapiFilePath = getDpapiKeyFilePath(options.configDir)

  let cached: Buffer | null = null

  function remember(key: Buffer | null): Buffer | null {
    if (key) cached = key
    return key
  }

  function readDpapiKey(): Buffer | null {
    try {
      if (!existsSync(dpapiFilePath)) return null
      const blob = readFileSync(dpapiFilePath, 'utf8').trim()
      if (!blob || !BASE64_PATTERN.test(blob)) return null
      const result = runner(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', buildDpapiScript('Unprotect', blob)],
        { env },
      )
      if (result.status !== 0) return null
      return decodeBase64Key(result.stdout)
    } catch {
      return null
    }
  }

  function storeDpapiKey(key: Buffer): boolean {
    try {
      const result = runner(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', buildDpapiScript('Protect', key.toString('base64'))],
        { env },
      )
      if (result.status !== 0) return false
      const blob = result.stdout.trim()
      if (!blob || !BASE64_PATTERN.test(blob)) return false
      mkdirSync(dirname(dpapiFilePath), { recursive: true, mode: 0o700 })
      writeFileSync(dpapiFilePath, blob, { encoding: 'utf8', mode: 0o600 })
      try {
        chmodSync(dpapiFilePath, 0o600)
      } catch {
        // Windows 上 chmod 可能无效果
      }
      return true
    } catch {
      return false
    }
  }

  function readNativeKey(): Buffer | null {
    try {
      if (platform === 'darwin') {
        const result = runner(
          'security',
          ['find-generic-password', '-a', account, '-s', KEYCHAIN_SERVICE, '-w'],
          { env },
        )
        if (result.status !== 0) return null
        return decodeBase64Key(result.stdout)
      }
      if (platform === 'linux') {
        const result = runner(
          'secret-tool',
          ['lookup', 'service', KEYCHAIN_SERVICE, 'account', account],
          { env },
        )
        if (result.status !== 0) return null
        return decodeBase64Key(result.stdout)
      }
      if (platform === 'win32') {
        return readDpapiKey()
      }
      return null
    } catch {
      return null
    }
  }

  function storeNativeKey(key: Buffer): boolean {
    try {
      if (platform === 'darwin') {
        const result = runner(
          'security',
          [
            'add-generic-password',
            '-U',
            '-a',
            account,
            '-s',
            KEYCHAIN_SERVICE,
            '-w',
            key.toString('base64'),
          ],
          { env },
        )
        return result.status === 0
      }
      if (platform === 'linux') {
        const result = runner(
          'secret-tool',
          ['store', '--label=Proma Master Key', 'service', KEYCHAIN_SERVICE, 'account', account],
          { input: key.toString('base64'), env },
        )
        return result.status === 0
      }
      if (platform === 'win32') {
        return storeDpapiKey(key)
      }
      return false
    } catch {
      return false
    }
  }

  function resolveExistingKey(): Buffer | null {
    if (cached) return cached
    // 1. 既有 0600 文件密钥优先，保证升级后既有密文仍可解密
    const fileKey = fileProvider.getKey()
    if (fileKey) return remember(fileKey)
    // 2. 原生存储
    const nativeKey = readNativeKey()
    if (nativeKey) return remember(nativeKey)
    return null
  }

  return {
    getKey(): Buffer | null {
      return resolveExistingKey()
    },
    getOrCreateKey(): Buffer | null {
      const existing = resolveExistingKey()
      if (existing) return existing

      // 先写入原生存储；失败则回退 0600 文件
      const fresh = randomBytes(MASTER_KEY_LENGTH)
      if (storeNativeKey(fresh)) return remember(fresh)

      const fileKey = fileProvider.getOrCreateKey()
      return remember(fileKey)
    },
  }
}
