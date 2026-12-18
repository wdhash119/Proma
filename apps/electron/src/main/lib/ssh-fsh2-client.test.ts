import { describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import {
  encodeFsh2Frame,
  FSH2_FLAG_END,
  FSH2_FLAG_ERROR,
  FSH2_MSG,
  Fsh2Client,
  Fsh2Error,
  resolveFsh2ExecOuterTimeoutMs,
} from './ssh-fsh2-client'

describe('Fsh2Client (unit / mock stream)', () => {
  test('跳过 HELLO 前的杂散登录横幅，并正确解析分片帧与多路复用响应', async () => {
    const clientToServer = new PassThrough()
    const serverToClient = new PassThrough()
    const client = new Fsh2Client(clientToServer, serverToClient, { helloTimeoutMs: 3_000 })

    // 模拟远端 shell 登录脚本输出的 MOTD + 分片发送的 HELLO 帧
    const helloFrame = encodeFsh2Frame(
      0,
      FSH2_MSG.HELLO,
      FSH2_FLAG_END,
      Buffer.from(JSON.stringify({
        protocol: 'FSH2',
        version: '1.1.0',
        os: 'linux',
        arch: 'x86_64',
        pid: 42,
        home: '/home/dev',
        capabilities: ['exec', 'bg', 'fs', 'search'],
      })),
    )
    serverToClient.write(Buffer.from('Welcome to Ubuntu!\n'))
    serverToClient.write(helloFrame.subarray(0, 7))
    serverToClient.write(helloFrame.subarray(7))

    const hello = await client.ready()
    expect(hello.protocol).toBe('FSH2')
    expect(hello.pid).toBe(42)

    // 模拟服务端收到 2 个并发请求，乱序回包（req 2 先回，req 1 后回）
    const receivedReqIds: number[] = []
    let acc = Buffer.alloc(0)
    clientToServer.on('data', (chunk: Buffer) => {
      acc = Buffer.concat([acc, chunk])
      while (acc.length >= 14) {
        const reqId = acc.readUInt32LE(4)
        const len = acc.readUInt32LE(10)
        if (acc.length < 14 + len) break
        acc = acc.subarray(14 + len)
        receivedReqIds.push(reqId)
        if (receivedReqIds.length === 2) {
          const r1 = receivedReqIds[0]!
          const r2 = receivedReqIds[1]!
          serverToClient.write(
            encodeFsh2Frame(r2, FSH2_MSG.PONG, FSH2_FLAG_END, Buffer.from(JSON.stringify({ ts: 200 }))),
          )
          serverToClient.write(
            encodeFsh2Frame(r1, FSH2_MSG.PONG, FSH2_FLAG_END, Buffer.from(JSON.stringify({ ts: 100 }))),
          )
        }
      }
    })

    const [p1, p2] = await Promise.all([client.ping(100), client.ping(200)])
    expect(p1.ts).toBe(100)
    expect(p2.ts).toBe(200)
    client.close()
  })

  test('收到 FLAG_ERROR 帧时抛出结构化 Fsh2Error', async () => {
    const clientToServer = new PassThrough()
    const serverToClient = new PassThrough()
    const client = new Fsh2Client(clientToServer, serverToClient, { helloTimeoutMs: 3_000 })

    serverToClient.write(
      encodeFsh2Frame(
        0,
        FSH2_MSG.HELLO,
        FSH2_FLAG_END,
        Buffer.from(JSON.stringify({ protocol: 'FSH2', version: '1.1.0', os: 'linux', arch: 'x86_64', pid: 1, home: '/', capabilities: [] })),
      ),
    )
    await client.ready()

    clientToServer.once('data', (buf: Buffer) => {
      const reqId = buf.readUInt32LE(4)
      serverToClient.write(
        encodeFsh2Frame(
          reqId,
          FSH2_MSG.RESP,
          FSH2_FLAG_END | FSH2_FLAG_ERROR,
          Buffer.from(JSON.stringify({ code: 'SHA_MISMATCH', message: 'concurrent edit' })),
        ),
      )
    })

    await expect(client.fsEdit('/tmp/a.txt', [{ old_text: 'a', new_text: 'b' }], 'deadbeef'))
      .rejects.toThrow(Fsh2Error)
    client.close()
  })

  test('exec 外层看门狗时长：显式 timeout_ms 优先，缺省回落默认请求超时', () => {
    expect(resolveFsh2ExecOuterTimeoutMs(5_000, 30_000)).toBe(20_000)
    expect(resolveFsh2ExecOuterTimeoutMs(undefined, 30_000)).toBe(45_000)
    expect(resolveFsh2ExecOuterTimeoutMs(0, 30_000)).toBe(45_000)
    expect(resolveFsh2ExecOuterTimeoutMs(undefined, 0)).toBe(0)
  })

  test('AbortSignal 触发后 exec 立即以 ABORTED 拒绝并发送 CANCEL 帧', async () => {
    const clientToServer = new PassThrough()
    const serverToClient = new PassThrough()
    const client = new Fsh2Client(clientToServer, serverToClient, { helloTimeoutMs: 3_000 })
    serverToClient.write(encodeFsh2Frame(
      0,
      FSH2_MSG.HELLO,
      FSH2_FLAG_END,
      Buffer.from(JSON.stringify({ protocol: 'FSH2', version: '1.1.0', os: 'linux', arch: 'x86_64', pid: 1, home: '/', capabilities: [] })),
    ))
    await client.ready()

    const sentTypes: number[] = []
    let acc = Buffer.alloc(0)
    clientToServer.on('data', (chunk: Buffer) => {
      acc = Buffer.concat([acc, chunk])
      while (acc.length >= 14) {
        const len = acc.readUInt32LE(10)
        if (acc.length < 14 + len) break
        sentTypes.push(acc.readUInt8(8))
        acc = acc.subarray(14 + len)
      }
    })

    const controller = new AbortController()
    const execPromise = client.exec({ cmd: 'sleep 60' }, { signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 10))
    controller.abort()
    await expect(execPromise).rejects.toMatchObject({ code: 'ABORTED' })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(sentTypes).toContain(FSH2_MSG.EXEC_REQ)
    expect(sentTypes).toContain(FSH2_MSG.CANCEL)
    client.close()
  })

  test('未提供输出回调时累计 stdout 受上限保护，且逐字节分片帧仍可正确解析', async () => {
    const clientToServer = new PassThrough()
    const serverToClient = new PassThrough()
    const client = new Fsh2Client(clientToServer, serverToClient, {
      helloTimeoutMs: 3_000,
      maxCollectOutputBytes: 8,
    })
    serverToClient.write(encodeFsh2Frame(
      0,
      FSH2_MSG.HELLO,
      FSH2_FLAG_END,
      Buffer.from(JSON.stringify({ protocol: 'FSH2', version: '1.1.0', os: 'linux', arch: 'x86_64', pid: 1, home: '/', capabilities: [] })),
    ))
    await client.ready()

    clientToServer.once('data', (buf: Buffer) => {
      const reqId = buf.readUInt32LE(4)
      const frames = [
        encodeFsh2Frame(reqId, FSH2_MSG.EXEC_STDOUT, FSH2_FLAG_END, Buffer.from('hello ')),
        encodeFsh2Frame(reqId, FSH2_MSG.EXEC_STDOUT, FSH2_FLAG_END, Buffer.from('world')),
        encodeFsh2Frame(reqId, FSH2_MSG.EXEC_EXIT, FSH2_FLAG_END, Buffer.from(JSON.stringify({ exit_code: 0 }))),
      ]
      for (const frame of frames) {
        for (let i = 0; i < frame.length; i++) serverToClient.write(frame.subarray(i, i + 1))
      }
    })

    const res = await client.exec({ cmd: 'echo hello world' })
    expect(res.exitCode).toBe(0)
    expect(res.stdout.toString('utf-8')).toBe('hello wo')
    client.close()
  })
})

const LOCAL_FLASH_SH_BIN = resolve(
  process.cwd(),
  '..',
  'components',
  'fl-bash',
  'target',
  'release',
  process.platform === 'win32' ? 'flash-sh.exe' : 'flash-sh',
)

describe.skipIf(!existsSync(LOCAL_FLASH_SH_BIN))('Fsh2Client <-> real flash-sh --serve E2E', () => {
  test('完整联调 HELLO / ping / exec 流式输出 / fs 读写编辑 / grep / bg 任务', async () => {
    const tempHome = mkdtempSync(join(tmpdir(), 'proma-fsh2-e2e-'))
    const child = spawn(LOCAL_FLASH_SH_BIN, ['--serve'], {
      env: { ...process.env, HOME: tempHome, USERPROFILE: tempHome },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    try {
      const client = new Fsh2Client(child.stdin!, child.stdout!, { helloTimeoutMs: 5_000 })
      const hello = await client.ready()
      expect(hello.protocol).toBe('FSH2')
      expect(hello.capabilities).toContain('exec')
      expect(hello.capabilities).toContain('fs')

      // PING
      const pong = await client.ping(777)
      expect(pong.ts).toBe(777)

      // EXEC streaming
      const chunks: string[] = []
      const execRes = await client.exec(
        { cmd: 'echo hello_ts_fsh2; exit 0', cwd: tempHome },
        { onStdout: (b) => chunks.push(b.toString('utf-8')) },
      )
      expect(execRes.exitCode).toBe(0)
      expect(chunks.join('')).toContain('hello_ts_fsh2')

      // FS write -> read -> edit -> grep
      const sampleFile = join(tempHome, 'demo.txt')
      const w = await client.fsWrite(sampleFile, 'alpha\nbeta\ngamma\n')
      expect(w.sha256.length).toBe(64)

      const r = await client.fsRead(sampleFile, { startLine: 2, maxLines: 1 })
      expect(r.content).toBe('beta')
      expect(r.total_lines).toBe(3)

      const ed = await client.fsEdit(
        sampleFile,
        [{ old_text: 'beta', new_text: 'BETA_PATCHED' }],
        w.sha256,
      )
      expect(ed.replacements).toBe(1)

      const grep = await client.searchGrep({ root: tempHome, pattern: 'BETA_PATCHED' })
      expect(grep.matches.length).toBe(1)
      expect(grep.matches[0]?.line).toBe(2)

      // BG start -> logs -> stop
      const job = await client.bgStart({
        jobId: 'ts_e2e_job',
        cmd: 'echo bg_alive; sleep 10',
        cwd: tempHome,
      })
      expect(job.job_id).toBe('ts_e2e_job')
      await new Promise((res) => setTimeout(res, 250))
      const logs = await client.bgLogs('ts_e2e_job', { tailLines: 5 })
      expect(logs.content).toContain('bg_alive')
      const stopped = await client.bgStop('ts_e2e_job', true)
      expect(stopped.running).toBe(false)

      client.close()
    } finally {
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      rmSync(tempHome, { recursive: true, force: true })
    }
  })
})
