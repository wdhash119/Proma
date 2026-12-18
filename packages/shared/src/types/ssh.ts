/**
 * SSH 远端项目相关类型与 IPC 通道定义
 *
 * 用于「通过 SSH 创建项目」功能：
 * - 远端目录作为项目根目录（文件系统与命令执行环境）
 * - Proma 工作区自身的 Skills、MCP、Memory、AGENTS.md 与会话仍由本地独立管理
 */

/** SSH 远端连接运行时状态；仅在运行时计算或缓存，不持久化到工作区索引。 */
export type SshConnectionStatus = 'connected' | 'connecting' | 'disconnected' | 'error'

/** SSH 项目目标配置（持久化到工作区索引，不包含任何明文密码或私钥口令）。 */
export interface SshProjectTarget {
  /** 可选的 ~/.ssh/config Host 别名（优先交给 OpenSSH 解析跳板机与密钥配置） */
  hostAlias?: string
  /** 远端主机地址（IP、域名或 Host 别名） */
  host: string
  /** SSH 端口，默认 22 */
  port?: number
  /** 远端登录用户名（省略时由 ~/.ssh/config 或当前系统用户决定） */
  username?: string
  /** 私钥文件路径（可选，省略时由 ssh-agent 或 ~/.ssh/config 决定） */
  identityFile?: string
  /** 跳板机配置（等价于 ssh -J / ProxyJump） */
  proxyJump?: string
  /** 远端项目根目录路径（如 /home/dev/app 或 ~/projects/app） */
  remotePath: string
}

/** 从 ~/.ssh/config 解析出的单条主机配置 */
export interface SshConfigHostEntry {
  /** Host 别名 */
  alias: string
  /** HostName 实际地址 */
  hostName?: string
  /** User 用户名 */
  user?: string
  /** Port 端口 */
  port?: number
  /** IdentityFile 私钥路径 */
  identityFile?: string
  /** ProxyJump 跳板机 */
  proxyJump?: string
}

/** SSH 连接测试输入（remotePath 可选，传入时一并检查远端目录是否存在） */
export interface SshTestConnectionInput {
  hostAlias?: string
  host: string
  port?: number
  username?: string
  identityFile?: string
  proxyJump?: string
  remotePath?: string
}

/** SSH 连接测试结果 */
export interface SshTestConnectionResult {
  /** 连接是否成功 */
  ok: boolean
  /** 面向用户的中文结果说明 */
  message: string
  /** 远端用户家目录绝对路径（如 /home/ubuntu） */
  resolvedHomeDir?: string
  /** 远端操作系统（如 Linux / Darwin） */
  remotePlatform?: string
  /** 如果传入了 remotePath，标记该目录是否已存在且为文件夹 */
  remotePathExists?: boolean
  /** 握手耗时（毫秒） */
  latencyMs?: number
}

/** 远端目录条目 */
export interface SshRemoteEntry {
  /** 文件或文件夹名 */
  name: string
  /** 远端绝对路径 */
  path: string
  /** 是否为文件夹 */
  isDirectory: boolean
  /** 文件大小（字节，文件夹通常为 0） */
  size?: number
}

/** 列出远端目录的请求参数 */
export interface SshListDirInput {
  target: Omit<SshProjectTarget, 'remotePath'> & { remotePath?: string }
  /** 要列举的远端路径；省略或传 ~ 时列举远端用户家目录 */
  dirPath?: string
}

/** 列出远端目录的返回结果 */
export interface SshListDirResult {
  /** 规范化后的当前远端目录绝对路径 */
  currentPath: string
  /** 上级目录路径（根目录时为 null） */
  parentPath: string | null
  /** 目录条目列表（文件夹优先，按名称排序） */
  entries: SshRemoteEntry[]
}

/** 在远端创建目录的请求参数 */
export interface SshCreateDirInput {
  target: Omit<SshProjectTarget, 'remotePath'> & { remotePath?: string }
  /** 要创建的远端绝对路径 */
  dirPath: string
}

/** 读取远端文件的请求参数 */
export interface SshReadFileInput {
  target: SshProjectTarget
  /** 远端文件路径 */
  filePath: string
  /** 最大读取字节数（默认 2MB） */
  maxBytes?: number
}

/** 写入远端文件的请求参数 */
export interface SshWriteFileInput {
  target: SshProjectTarget
  /** 远端文件路径 */
  filePath: string
  /** UTF-8 文本内容 */
  content: string
}

/** 在远端执行命令的请求参数 */
export interface SshExecInput {
  target: SshProjectTarget
  /** 要执行的命令 */
  command: string
  /** 可选的工作目录（默认使用 target.remotePath） */
  cwd?: string
  /** 超时时间（毫秒） */
  timeoutMs?: number
}

/** 远端命令执行结果 */
export interface SshExecResult {
  exitCode: number
  stdout: string
  stderr: string
}

/** SSH 本地端口转发状态 */
export type SshPortForwardStatus = 'starting' | 'active' | 'error' | 'stopped'

/** SSH 本地端口转发记录 */
export interface SshPortForwardRecord {
  id: string
  targetKey: string
  hostLabel: string
  localHost: string
  localPort: number
  remoteHost: string
  remotePort: number
  label?: string
  status: SshPortForwardStatus
  error?: string
  pid?: number
  createdAt: number
}

/** 启动 SSH 本地端口转发参数 */
export interface SshPortForwardStartInput {
  target: SshProjectTarget
  localPort: number
  remotePort: number
  remoteHost?: string
  localHost?: string
  label?: string
}

/** 远端托管后台任务摘要 */
export interface SshBgJobSummary {
  jobId: string
  pid: number
  running: boolean
  cmd: string
  cwd: string
  logPath: string
  logSize: number
  startedAtMs: number
}

/** 远端后台任务日志读取结果 */
export interface SshBgLogsPayload {
  jobId: string
  running: boolean
  content: string
  offset: number
  nextOffset: number
  totalSize: number
  truncated: boolean
}

/** SSH 远端运行时通道状态 */
export interface SshRuntimeStatus {
  mode: 'fsh2' | 'openssh'
  connected: boolean
  version?: string
  os?: string
  arch?: string
  activeForwards: number
}

/** SSH 相关 IPC 通道常量 */
export const SSH_IPC_CHANNELS = {
  /** 读取本地 ~/.ssh/config 主机列表 */
  LIST_CONFIG_HOSTS: 'ssh:list-config-hosts',
  /** 测试 SSH 连接并解析远端家目录 */
  TEST_CONNECTION: 'ssh:test-connection',
  /** 列举远端目录内容 */
  LIST_REMOTE_DIR: 'ssh:list-remote-dir',
  /** 在远端创建目录 */
  CREATE_REMOTE_DIR: 'ssh:create-remote-dir',
  /** 读取远端文本文件 */
  READ_REMOTE_FILE: 'ssh:read-remote-file',
  /** 写入远端文本文件 */
  WRITE_REMOTE_FILE: 'ssh:write-remote-file',
  /** 在远端执行命令 */
  EXEC_REMOTE: 'ssh:exec-remote',
  /** 查询当前目标的 FSH2 / OpenSSH 运行时通道状态 */
  GET_RUNTIME_STATUS: 'ssh:get-runtime-status',
  /** 列出远端托管后台任务 */
  BG_LIST: 'ssh:bg-list',
  /** 读取远端托管后台任务日志 */
  BG_LOGS: 'ssh:bg-logs',
  /** 停止远端托管后台任务 */
  BG_STOP: 'ssh:bg-stop',
  /** 列出本地端口转发 */
  FORWARD_LIST: 'ssh:forward-list',
  /** 启动本地端口转发 */
  FORWARD_START: 'ssh:forward-start',
  /** 停止本地端口转发 */
  FORWARD_STOP: 'ssh:forward-stop',
} as const
