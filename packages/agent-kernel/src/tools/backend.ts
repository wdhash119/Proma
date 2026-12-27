/**
 * WorkspaceBackend：内核工具与工作区文件系统/Shell 之间的双层抽象。
 *
 * 工具只调用本接口，不直接依赖 node:path / node:fs，也不对后端返回的路径做本地反解，
 * 从而让 LocalWorkspaceBackend 与后续 SSH 远端后端共享同一套工具实现。
 */

/** 后端服务的工作区描述。 */
export interface BackendStat {
  isFile: boolean
  isDirectory: boolean
  size: number
  mtimeMs?: number
}

export interface BackendDirEntry {
  name: string
  isFile: boolean
  isDirectory: boolean
  size?: number
}

export interface BackendReadOptions {
  signal?: AbortSignal
}

export interface BackendWriteOptions {
  signal?: AbortSignal
}

export interface BackendMkdirOptions {
  recursive?: boolean
  signal?: AbortSignal
}

export interface BackendReaddirOptions {
  signal?: AbortSignal
}

export interface BackendGrepRequest {
  pattern: string
  /** 目录或文件路径（相对 backend.cwd 或绝对路径；由 backend 解析）。 */
  path?: string
  glob?: string
  ignoreCase?: boolean
  literal?: boolean
  limit?: number
  signal?: AbortSignal
}

export interface BackendGrepMatch {
  path: string
  line: number
  text: string
}

export interface BackendGrepResult {
  matches: BackendGrepMatch[]
  truncated: boolean
  engine: 'rg' | 'fallback'
}

export interface BackendFindRequest {
  pattern: string
  path?: string
  limit?: number
  signal?: AbortSignal
}

export interface BackendFindResult {
  paths: string[]
  truncated: boolean
}

/** shell 方言偏好：bash 走 backend 配置的 POSIX 兼容 shell，powershell 固定走 PowerShell。 */
export type ShellFlavor = 'bash' | 'powershell'

export interface ShellExecRequest {
  command: string
  cwd?: string
  timeoutMs?: number
  signal?: AbortSignal
  /** 流式输出回调（stdout/stderr 合并顺序回调）。 */
  onData?: (chunk: string) => void
  flavor?: ShellFlavor
}

export interface ShellExecResult {
  exitCode: number
  stdout: string
  stderr: string
  timedOut: boolean
  aborted: boolean
  truncated: boolean
  fullOutputPath?: string
  durationMs: number
}

/** 双层后端抽象；本地与远端（SSH 等）实现同一契约。 */
export interface WorkspaceBackend {
  readonly kind: string
  readonly cwd: string
  /** 解析路径为后端内部规范绝对路径；不要求主机与后端同机。 */
  resolvePath(path: string, cwd?: string): string
  readFile(path: string, options?: BackendReadOptions): Promise<Buffer>
  writeFile(path: string, data: string | Uint8Array, options?: BackendWriteOptions): Promise<void>
  stat(path: string, options?: BackendReadOptions): Promise<BackendStat>
  mkdir(path: string, options?: BackendMkdirOptions): Promise<void>
  readdir(path: string, options?: BackendReaddirOptions): Promise<BackendDirEntry[]>
  grep(request: BackendGrepRequest): Promise<BackendGrepResult>
  find(request: BackendFindRequest): Promise<BackendFindResult>
  execShell(request: ShellExecRequest): Promise<ShellExecResult>
}
