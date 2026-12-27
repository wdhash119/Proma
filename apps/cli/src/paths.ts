/**
 * 会话存储路径解析（electron-free）。
 *
 * Proma 主进程用 config-paths.ts 里的 getConfigDir()，它从 HostPlatform 的
 * `runtime.isPackaged`（Electron 下映射自 app.isPackaged）在 .proma / .proma-dev 间切换——
 * CLI 进程没有初始化 HostPlatform，也不依赖 Electron，因此这里独立实现一份等价逻辑：
 *   - 默认 ~/.proma
 *   - 环境变量 PROMA_DEV=1 → ~/.proma-dev
 *   - 显式 configDir 覆盖（CLI 的 --config-dir）优先级最高
 *
 * 与 config-paths.ts 的目录布局保持一致：
 *   <configDir>/agent-sessions.json        会话索引
 *   <configDir>/agent-sessions/<id>.jsonl   单会话消息
 */
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface PathOptions {
  /** 显式指定配置目录（绝对路径）。优先级最高。 */
  configDir?: string
  /** 使用开发目录 .proma-dev（等价于 PROMA_DEV=1）。 */
  dev?: boolean
}

export function resolveConfigDir(opts: PathOptions = {}): string {
  if (opts.configDir) return opts.configDir
  const useDev = opts.dev || process.env.PROMA_DEV === '1'
  return join(homedir(), useDev ? '.proma-dev' : '.proma')
}

export function getApiServerDiscoveryPath(opts: PathOptions = {}): string {
  return join(resolveConfigDir(opts), 'api-server.json')
}

export function getSessionsIndexPath(opts: PathOptions = {}): string {
  return join(resolveConfigDir(opts), 'agent-sessions.json')
}

function getSessionsDir(opts: PathOptions = {}): string {
  return join(resolveConfigDir(opts), 'agent-sessions')
}

export function getSessionMessagesPath(id: string, opts: PathOptions = {}): string {
  return join(getSessionsDir(opts), `${id}.jsonl`)
}

export function getWorkspacesIndexPath(opts: PathOptions = {}): string {
  return join(resolveConfigDir(opts), 'agent-workspaces.json')
}

export function getGlobalMemoryFilePath(opts: PathOptions = {}): string {
  return join(resolveConfigDir(opts), 'memory', 'user_profile.md')
}

export function getWorkspaceMemoryDir(slug: string, opts: PathOptions = {}): string {
  return join(resolveConfigDir(opts), 'agent-workspaces', slug, 'memory')
}
