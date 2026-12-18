/**
 * SSH 本地端口转发管理器（SshPortForwardManager）
 *
 * 通过系统 `ssh -N -L [localHost:]localPort:remoteHost:remotePort` 建立本地端口隧道，
 * 让用户在本地浏览器或客户端直接访问远端开发服务（如 Vite / FastAPI / vLLM / TensorBoard）。
 */

import { randomUUID } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import type { SshPortForwardRecord, SshPortForwardStartInput } from '@proma/shared'
import { buildSshBaseArgs, type SshConnectionTarget } from './ssh-config-parser'
import { buildSshSessionKey } from './ssh-session-manager'

const STARTUP_VERIFY_MS = 1_200

interface ForwardEntry {
  record: SshPortForwardRecord
  child: ChildProcess | null
}

function validatePort(port: number, label: string): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${label}必须为 1–65535 之间的整数`)
  }
  return port
}

function validateBindHost(host: string | undefined, fallback: string, label: string): string {
  const value = (host?.trim() || fallback)
  if (value.startsWith('-') || /[\s\r\n\0:]/.test(value)) {
    throw new Error(`${label}格式无效`)
  }
  return value
}

/** 本地监听地址只允许回环，禁止模型或调用方把本地端口默认暴露到局域网。 */
function validateLocalBindHost(host: string | undefined): string {
  const value = validateBindHost(host, '127.0.0.1', '本地监听地址')
  if (value !== '127.0.0.1' && value.toLowerCase() !== 'localhost') {
    throw new Error('本地监听地址仅允许 127.0.0.1 或 localhost（避免端口暴露到局域网）')
  }
  return value
}

export function buildPortForwardSshArgs(input: {
  target: SshConnectionTarget
  localHost: string
  localPort: number
  remoteHost: string
  remotePort: number
}): string[] {
  const baseArgs = buildSshBaseArgs(input.target, {
    connectTimeoutSec: 10,
    batchMode: true,
    useControlMaster: false,
  })
  // buildSshBaseArgs 末项为 destination；转发选项必须位于 destination 之前
  const dest = baseArgs[baseArgs.length - 1]!
  const opts = baseArgs.slice(0, -1)
  return [
    ...opts,
    '-N',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-L', `${input.localHost}:${input.localPort}:${input.remoteHost}:${input.remotePort}`,
    dest,
  ]
}

const MAX_INACTIVE_FORWARD_ENTRIES = 20

export class SshPortForwardManager {
  private readonly entries = new Map<string, ForwardEntry>()

  /** 已失败/停止的转发仅保留最近若干条，防止长时间运行后记录无限累积。 */
  private pruneInactiveEntries(): void {
    const inactive = [...this.entries.values()]
      .filter((entry) => entry.record.status === 'error' || entry.record.status === 'stopped')
      .sort((a, b) => a.record.createdAt - b.record.createdAt)
    while (inactive.length > MAX_INACTIVE_FORWARD_ENTRIES) {
      const oldest = inactive.shift()
      if (oldest) this.entries.delete(oldest.record.id)
    }
  }

  listForwards(target?: SshConnectionTarget): SshPortForwardRecord[] {
    const filterKey = target ? buildSshSessionKey(target) : null
    const list: SshPortForwardRecord[] = []
    for (const entry of this.entries.values()) {
      if (filterKey && entry.record.targetKey !== filterKey) continue
      list.push({ ...entry.record })
    }
    return list.sort((a, b) => b.createdAt - a.createdAt)
  }

  countActiveForwards(target?: SshConnectionTarget): number {
    return this.listForwards(target).filter(
      (r) => r.status === 'active' || r.status === 'starting',
    ).length
  }

  async startForward(input: SshPortForwardStartInput): Promise<SshPortForwardRecord> {
    const localPort = validatePort(input.localPort, '本地端口')
    const remotePort = validatePort(input.remotePort, '远端端口')
    const localHost = validateLocalBindHost(input.localHost)
    const remoteHost = validateBindHost(input.remoteHost, '127.0.0.1', '远端目标地址')

    // 防止同本地端口重复绑定
    for (const existing of this.entries.values()) {
      if (
        (existing.record.status === 'active' || existing.record.status === 'starting')
        && existing.record.localPort === localPort
        && existing.record.localHost === localHost
      ) {
        throw new Error(`本地端口 ${localHost}:${localPort} 已被另一条转发占用`)
      }
    }

    const id = `fwd-${randomUUID().slice(0, 8)}`
    const targetKey = buildSshSessionKey(input.target)
    const hostLabel = input.target.hostAlias?.trim()
      || (input.target.username ? `${input.target.username}@${input.target.host}` : input.target.host)

    const args = buildPortForwardSshArgs({
      target: input.target,
      localHost,
      localPort,
      remoteHost,
      remotePort,
    })

    const child = spawn('ssh', args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    })

    const record: SshPortForwardRecord = {
      id,
      targetKey,
      hostLabel,
      localHost,
      localPort,
      remoteHost,
      remotePort,
      ...(input.label?.trim() ? { label: input.label.trim() } : {}),
      status: 'starting',
      pid: child.pid,
      createdAt: Date.now(),
    }

    const entry: ForwardEntry = { record, child }
    this.pruneInactiveEntries()
    this.entries.set(id, entry)

    let stderrBuf = ''
    child.stderr?.setEncoding('utf-8')
    child.stderr?.on('data', (chunk: string) => {
      if (stderrBuf.length < 4096) stderrBuf += chunk
    })

    return new Promise<SshPortForwardRecord>((resolve, reject) => {
      let settled = false

      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        if (record.status === 'starting') {
          record.status = 'active'
        }
        resolve({ ...record })
      }, STARTUP_VERIFY_MS)

      child.on('error', (err) => {
        record.status = 'error'
        record.error = err.message
        entry.child = null
        if (!settled) {
          settled = true
          clearTimeout(timer)
          reject(new Error(`启动端口转发失败: ${err.message}`))
        }
      })

      child.on('close', (code) => {
        entry.child = null
        if (record.status !== 'stopped') {
          record.status = 'error'
          record.error = stderrBuf.trim() || `ssh 进程退出（exitCode=${code ?? -1}）`
        }
        if (!settled) {
          settled = true
          clearTimeout(timer)
          this.entries.delete(id)
          reject(new Error(`端口转发建立失败: ${record.error}`))
        }
      })
    })
  }

  stopForward(id: string): boolean {
    const entry = this.entries.get(id)
    if (!entry) return false
    entry.record.status = 'stopped'
    if (entry.child) {
      const child = entry.child
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      // 宽限期后仍未退出则强制结束，避免残留 ssh -N 进程。
      const killTimer = setTimeout(() => {
        try {
          if (child.exitCode === null) child.kill('SIGKILL')
        } catch {
          // ignore
        }
      }, 1_500)
      killTimer.unref?.()
      entry.child = null
    }
    this.entries.delete(id)
    return true
  }

  stopAll(): void {
    for (const id of Array.from(this.entries.keys())) {
      this.stopForward(id)
    }
  }
}

export const sshPortForwardManager = new SshPortForwardManager()
