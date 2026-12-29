import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getDpapiKeyFilePath, getMasterKeyFilePath, resetHostPlatformForTests } from '@proma/host-platform'
import {
  DaemonLockConflictError,
  acquireDaemonLock,
  getDaemonLockPath,
  readDaemonDiscovery,
  readDaemonLock,
  startDaemonBootstrap,
} from './index'

const tempDirs: string[] = []

function makeTempConfigDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'proma-daemon-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  resetHostPlatformForTests()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('@proma/daemon daemon.lock 单实例互斥锁', () => {
  test('正常获取与释放锁文件', () => {
    const dir = makeTempConfigDir()
    const lock = acquireDaemonLock({ configDir: dir, mode: 'headless', pid: 4242, isAlive: () => true })
    expect(readDaemonLock(dir)?.pid).toBe(4242)
    expect(readDaemonLock(dir)?.mode).toBe('headless')
    lock.release()
    expect(readDaemonLock(dir)).toBeNull()
  })

  test('存活进程持有锁时拒绝第二个实例并抛出 DaemonLockConflictError', () => {
    const dir = makeTempConfigDir()
    const lock = acquireDaemonLock({ configDir: dir, mode: 'electron', pid: 1001, isAlive: () => true })
    expect(() =>
      acquireDaemonLock({ configDir: dir, mode: 'headless', pid: 1002, isAlive: () => true }),
    ).toThrow(DaemonLockConflictError)
    lock.release()
  })

  test('已退出进程的陈旧锁会被自动回收重建', () => {
    const dir = makeTempConfigDir()
    writeFileSync(
      getDaemonLockPath(dir),
      JSON.stringify({ version: 1, pid: 99999, startedAt: 100, mode: 'headless', hostname: 'old' }),
      'utf8',
    )
    const lock = acquireDaemonLock({ configDir: dir, mode: 'headless', pid: 2002, isAlive: (pid) => pid === 2002 })
    expect(readDaemonLock(dir)?.pid).toBe(2002)
    lock.release()
  })

  test('刚创建的 0 字节锁文件在宽限期内不被误判为损坏锁直接删除', () => {
    const dir = makeTempConfigDir()
    const lockPath = getDaemonLockPath(dir)
    // 模拟竞争方刚建好 0 字节锁文件尚未写完（mtime 为当前时间）
    writeFileSync(lockPath, '', 'utf8')
    expect(() =>
      acquireDaemonLock({ configDir: dir, mode: 'headless', pid: 3003, isAlive: () => true }),
    ).toThrow('无法获取 Daemon 单实例锁')
    // 0 字节活锁仍应保留，不能被误删
    expect(existsSync(lockPath)).toBe(true)
  })

  test('超过宽限期的陈旧 0 字节损坏锁仍会被回收重建', () => {
    const dir = makeTempConfigDir()
    const lockPath = getDaemonLockPath(dir)
    writeFileSync(lockPath, '', 'utf8')
    const oldTime = new Date(Date.now() - 10_000)
    utimesSync(lockPath, oldTime, oldTime)

    const lock = acquireDaemonLock({ configDir: dir, mode: 'headless', pid: 3004, isAlive: () => true })
    expect(readDaemonLock(dir)?.pid).toBe(3004)
    lock.release()
  })
})

describe('@proma/daemon startDaemonBootstrap 生命周期', () => {
  test('启动后写入发现文件与配置 HostPlatform，优雅停机时清理文件与锁', async () => {
    const dir = makeTempConfigDir()
    let started = false
    let stopped = false

    const ctx = await startDaemonBootstrap({
      configDir: dir,
      mode: 'headless',
      registerSignals: false,
      onStart: () => {
        started = true
      },
      onStop: () => {
        stopped = true
      },
    })

    expect(started).toBe(true)
    // secrets.isAvailable() 为只读探测，不应触发主密钥落盘
    expect(ctx.platform.secrets.isAvailable()).toBe(true)
    expect(existsSync(getMasterKeyFilePath(dir))).toBe(false)
    expect(existsSync(getDpapiKeyFilePath(dir))).toBe(false)
    const discovered = readDaemonDiscovery(dir)
    expect(discovered).not.toBeNull()
    expect(discovered?.token.length).toBe(64)
    expect(discovered?.mode).toBe('headless')

    // 密钥可用 proma-enc:v2 往返加解密
    const cipher = ctx.platform.secrets.encryptString('daemon-secret-value')
    expect(cipher.toString('utf8').startsWith('proma-enc:v2:')).toBe(true)
    expect(ctx.platform.secrets.decryptString(cipher)).toBe('daemon-secret-value')

    await ctx.shutdown('test_done')
    expect(stopped).toBe(true)
    expect(readDaemonDiscovery(dir)).toBeNull()
    expect(readDaemonLock(dir)).toBeNull()
  })

  test('启动钩子执行期间不写发现文件，成功后写入最终（含 updateDiscovery 修正）discovery', async () => {
    const dir = makeTempConfigDir()
    let discoveryDuringStart: unknown = 'not-called'
    let initialToken = ''
    let updatedToken = ''

    const ctx = await startDaemonBootstrap({
      configDir: dir,
      mode: 'headless',
      registerSignals: false,
      onStart: (startedCtx) => {
        // 先启动后写发现文件：onStart 阶段不得存在半成品发现文件，锁已持有
        discoveryDuringStart = readDaemonDiscovery(dir)
        expect(readDaemonLock(dir)).not.toBeNull()
        initialToken = startedCtx.discovery.token
        // 模拟 Named Pipe 回退 tcp-loopback，更新最终 transport/endpoint
        const updated = startedCtx.updateDiscovery({
          transport: 'tcp-loopback',
          endpoint: 'http://127.0.0.1:43999',
        })
        updatedToken = updated.token
        expect(updated.pid).toBe(startedCtx.lock.record.pid)
      },
    })

    expect(discoveryDuringStart).toBeNull()
    expect(updatedToken).toBe(initialToken)

    const discovered = readDaemonDiscovery(dir)
    expect(discovered).not.toBeNull()
    expect(discovered?.transport).toBe('tcp-loopback')
    expect(discovered?.endpoint).toBe('http://127.0.0.1:43999')
    expect(discovered?.token).toBe(initialToken)
    expect(discovered?.pid).toBe(ctx.lock.record.pid)

    await ctx.shutdown('test_done')
    expect(readDaemonDiscovery(dir)).toBeNull()
    expect(readDaemonLock(dir)).toBeNull()
  })

  test('启动后调用 updateDiscovery 会立即原子重写发现文件，停机按最终 discovery 清理', async () => {
    const dir = makeTempConfigDir()
    const ctx = await startDaemonBootstrap({
      configDir: dir,
      mode: 'headless',
      registerSignals: false,
    })
    const before = readDaemonDiscovery(dir)
    expect(before).not.toBeNull()

    ctx.updateDiscovery({ transport: 'tcp-loopback', endpoint: 'http://127.0.0.1:44001' })
    const after = readDaemonDiscovery(dir)
    expect(after?.transport).toBe('tcp-loopback')
    expect(after?.endpoint).toBe('http://127.0.0.1:44001')
    expect(after?.token).toBe(before?.token ?? '')
    expect(after?.pid).toBe(before?.pid ?? -1)
    expect(ctx.discovery.endpoint).toBe('http://127.0.0.1:44001')

    await ctx.shutdown('test_done')
    expect(readDaemonDiscovery(dir)).toBeNull()
    expect(readDaemonLock(dir)).toBeNull()
  })

  test('onStart 抛错时不写发现文件且锁被释放', async () => {
    const dir = makeTempConfigDir()
    await expect(
      startDaemonBootstrap({
        configDir: dir,
        mode: 'headless',
        registerSignals: false,
        onStart: () => {
          throw new Error('simulated_start_failure')
        },
      }),
    ).rejects.toThrow('simulated_start_failure')
    expect(readDaemonDiscovery(dir)).toBeNull()
    expect(readDaemonLock(dir)).toBeNull()
  })
})
