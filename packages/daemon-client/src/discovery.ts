/**
 * 控制面自动发现（读取 `<configDir>/daemon-control.json`）。
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type DaemonClientTransport = 'uds' | 'named-pipe' | 'tcp-loopback'

export interface DaemonClientDiscovery {
  readonly version: 1
  readonly pid: number
  readonly transport: DaemonClientTransport
  readonly endpoint: string
  readonly token: string
  readonly startedAt: number
  readonly mode: 'headless' | 'electron'
}

export function resolveClientConfigDir(configDir?: string): string {
  return configDir ?? (process.env.PROMA_CONFIG_DIR || join(homedir(), '.proma'))
}

export function getClientDiscoveryPath(configDir?: string): string {
  return join(resolveClientConfigDir(configDir), 'daemon-control.json')
}

export function discoverDaemonControl(configDir?: string): DaemonClientDiscovery | null {
  const path = getClientDiscoveryPath(configDir)
  if (!existsSync(path)) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<DaemonClientDiscovery>
    if (
      parsed.version !== 1
      || typeof parsed.pid !== 'number'
      || typeof parsed.endpoint !== 'string'
      || typeof parsed.token !== 'string'
      || typeof parsed.startedAt !== 'number'
      || (parsed.mode !== 'headless' && parsed.mode !== 'electron')
      || (parsed.transport !== 'uds' && parsed.transport !== 'named-pipe' && parsed.transport !== 'tcp-loopback')
    ) {
      return null
    }
    return parsed as DaemonClientDiscovery
  } catch {
    return null
  }
}
