/**
 * Pi Built-in Tools SSH 统一路由适配器（V2）
 *
 * 将 Pi 的 7 个标准内置工具（read / bash / edit / write / grep / find / ls）
 * 直接路由到 SshSessionManager（优先 FSH2 常驻通道，不可用时无缝降级到 OpenSSH CLI）。
 *
 * 这样模型在 SSH 远端项目中无需学习额外的专用工具名，直接沿用原生的 Read/Write/Edit/Bash/Grep/Find/Ls
 * 即可零摩擦完成远端开发，且完整保留 Pi 原生的权限拦截、输出截断、Diff 预览与文件变更队列。
 */

import { homedir } from 'node:os'
import { posix as posixPath } from 'node:path'
import type {
  BashOperations,
  EditOperations,
  FindOperations,
  GrepToolDetails,
  GrepToolInput,
  LsOperations,
  ReadOperations,
  ToolDefinition,
  WriteOperations,
} from '@earendil-works/pi-coding-agent'
import type { SshProjectTarget } from '@proma/shared'
import { sshSessionManager, type SshSessionManager } from '../ssh-session-manager'

type PiSdk = typeof import('@earendil-works/pi-coding-agent')

function normalizeSlashes(p: string): string {
  return p.replace(/\\/g, '/')
}

function stripTrailingSlash(p: string): string {
  if (p === '/' || p === '~') return p
  return p.replace(/\/+$/, '') || '/'
}

function startsWithPrefix(full: string, prefix: string, caseInsensitive: boolean): boolean {
  if (!prefix) return false
  const f = caseInsensitive ? full.toLowerCase() : full
  const p = caseInsensitive ? prefix.toLowerCase() : prefix
  return f === p || f.startsWith(`${p}/`)
}

/**
 * 将 Pi 内置工具经过本地 `path.resolve(localWorkspaceCwd, inputPath)` 后的路径
 * 还原为远端 SSH 主机上的 POSIX 路径。
 *
 * 处理场景：
 * 1. 相对路径（经 Pi resolve 到 `localWorkspaceCwd/...`）：剥离本地工作区前缀并拼接到 `remoteRoot`
 * 2. Windows 上对 `/etc/hosts` 做 `path.resolve` 产生的 `C:\etc\hosts`：剥离盘符还原为 `/etc/hosts`
 * 3. `~` 经本地 `os.homedir()` 展开后的路径（且不在 `localWorkspaceCwd` 内）：还原为 `~/...`
 * 4. 原本就是 `/` 或 `~` 开头的 POSIX 路径：直接规范化返回
 */
export function mapToolPathToRemotePath(
  inputPath: string,
  localWorkspaceCwd: string,
  remoteRoot: string,
  options?: { platform?: NodeJS.Platform; localHomeDir?: string },
): string {
  if (inputPath.includes('\0')) {
    throw new Error('路径包含非法 NUL 字符')
  }
  const platform = options?.platform ?? process.platform
  const isWin = platform === 'win32'
  const cleanRemoteRoot = stripTrailingSlash(normalizeSlashes(remoteRoot.trim() || '~'))
  const raw = inputPath.trim()
  if (!raw || raw === '.') return cleanRemoteRoot

  const normInput = stripTrailingSlash(normalizeSlashes(raw))
  const normLocalCwd = stripTrailingSlash(normalizeSlashes(localWorkspaceCwd.trim()))

  // 1. 优先匹配本地工作区前缀（必须在 homedir 之前判断，因为托管工作区通常位于 homedir 下）
  if (normLocalCwd && startsWithPrefix(normInput, normLocalCwd, isWin)) {
    const rel = normInput.slice(normLocalCwd.length).replace(/^\/+/, '')
    if (!rel) return cleanRemoteRoot
    return cleanRemoteRoot === '/' ? `/${rel}` : `${cleanRemoteRoot}/${rel}`
  }

  // 2. 检查是否由本地 ~ 展开而来
  const normHome = stripTrailingSlash(normalizeSlashes((options?.localHomeDir ?? homedir()).trim()))
  if (normHome && startsWithPrefix(normInput, normHome, isWin)) {
    const rel = normInput.slice(normHome.length).replace(/^\/+/, '')
    return rel ? `~/${rel}` : '~'
  }

  // 3. Windows 盘符路径（例如 `path.resolve('C:\\ws', '/home/user/a.ts')` -> `C:/home/user/a.ts`）
  if (isWin && /^[a-zA-Z]:\//.test(normInput)) {
    return stripTrailingSlash(normInput.slice(2))
  }

  // 4. 已经是远端绝对路径或 ~ 路径
  if (normInput === '/' || normInput === '~' || normInput.startsWith('/') || normInput.startsWith('~/')) {
    return normInput
  }

  // 5. 兜底：相对路径拼接到 remoteRoot
  if (cleanRemoteRoot.startsWith('~')) {
    const cleanRel = normInput.replace(/^\.\//, '')
    return `${cleanRemoteRoot}/${cleanRel}`
  }
  return stripTrailingSlash(posixPath.resolve(cleanRemoteRoot, normInput))
}

function detectMimeByExt(remotePath: string): string | null {
  const lower = remotePath.toLowerCase()
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.gif')) return 'image/gif'
  if (lower.endsWith('.webp')) return 'image/webp'
  return null
}

/** 创建基于 SshSessionManager 的 Pi `BashOperations`。 */
export function createSshBashOperations(
  target: SshProjectTarget,
  localWorkspaceCwd: string,
  manager: SshSessionManager = sshSessionManager,
): BashOperations {
  return {
    async exec(command, cwd, options) {
      const remoteCwd = mapToolPathToRemotePath(cwd, localWorkspaceCwd, target.remotePath)
      const timeoutMs = options.timeout && options.timeout > 0
        ? Math.ceil(options.timeout * 1000)
        : undefined
      const result = await manager.execStream(target, command, {
        cwd: remoteCwd,
        timeoutMs,
        signal: options.signal,
        onData: options.onData,
      })
      if (result.cancelled) {
        throw new Error('aborted')
      }
      if (result.timedOut) {
        throw new Error(`timeout:${options.timeout ?? 0}`)
      }
      return { exitCode: result.exitCode }
    },
  }
}

/** 创建基于 SshSessionManager 的 Pi `ReadOperations`。 */
export function createSshReadOperations(
  target: SshProjectTarget,
  localWorkspaceCwd: string,
  manager: SshSessionManager = sshSessionManager,
): ReadOperations {
  return {
    async access(absolutePath) {
      const remotePath = mapToolPathToRemotePath(absolutePath, localWorkspaceCwd, target.remotePath)
      const st = await manager.stat(target, remotePath)
      if (!st.exists) {
        const err = new Error(`ENOENT: no such file or directory, access '${remotePath}'`) as NodeJS.ErrnoException
        err.code = 'ENOENT'
        throw err
      }
      if (st.is_dir) {
        const err = new Error(`EISDIR: illegal operation on a directory, read '${remotePath}'`) as NodeJS.ErrnoException
        err.code = 'EISDIR'
        throw err
      }
    },
    async readFile(absolutePath) {
      const remotePath = mapToolPathToRemotePath(absolutePath, localWorkspaceCwd, target.remotePath)
      return manager.readFileBuffer(target, remotePath)
    },
    async detectImageMimeType(absolutePath) {
      const remotePath = mapToolPathToRemotePath(absolutePath, localWorkspaceCwd, target.remotePath)
      return detectMimeByExt(remotePath)
    },
  }
}

/** 创建基于 SshSessionManager 的 Pi `WriteOperations`。 */
export function createSshWriteOperations(
  target: SshProjectTarget,
  localWorkspaceCwd: string,
  manager: SshSessionManager = sshSessionManager,
): WriteOperations {
  return {
    async mkdir(dir) {
      const remoteDir = mapToolPathToRemotePath(dir, localWorkspaceCwd, target.remotePath)
      await manager.mkdir(target, remoteDir)
    },
    async writeFile(absolutePath, content) {
      const remotePath = mapToolPathToRemotePath(absolutePath, localWorkspaceCwd, target.remotePath)
      await manager.writeFileText(target, remotePath, content)
    },
  }
}

/** 创建基于 SshSessionManager 的 Pi `EditOperations`。 */
export function createSshEditOperations(
  target: SshProjectTarget,
  localWorkspaceCwd: string,
  manager: SshSessionManager = sshSessionManager,
): EditOperations {
  return {
    async access(absolutePath) {
      const remotePath = mapToolPathToRemotePath(absolutePath, localWorkspaceCwd, target.remotePath)
      const st = await manager.stat(target, remotePath)
      if (!st.exists) {
        const err = new Error(`ENOENT: no such file or directory, access '${remotePath}'`) as NodeJS.ErrnoException
        err.code = 'ENOENT'
        throw err
      }
    },
    async readFile(absolutePath) {
      const remotePath = mapToolPathToRemotePath(absolutePath, localWorkspaceCwd, target.remotePath)
      return manager.readFileBuffer(target, remotePath)
    },
    async writeFile(absolutePath, content) {
      const remotePath = mapToolPathToRemotePath(absolutePath, localWorkspaceCwd, target.remotePath)
      await manager.writeFileText(target, remotePath, content)
    },
  }
}

/** 创建基于 SshSessionManager 的 Pi `FindOperations`。 */
export function createSshFindOperations(
  target: SshProjectTarget,
  localWorkspaceCwd: string,
  manager: SshSessionManager = sshSessionManager,
): FindOperations {
  return {
    async exists(absolutePath) {
      const remotePath = mapToolPathToRemotePath(absolutePath, localWorkspaceCwd, target.remotePath)
      const st = await manager.stat(target, remotePath)
      return st.exists
    },
    async glob(pattern, cwd, options) {
      const remoteRoot = mapToolPathToRemotePath(cwd, localWorkspaceCwd, target.remotePath)
      const res = await manager.find(target, {
        root: remoteRoot,
        pattern,
        maxResults: options.limit,
      })
      return res.entries.map((entry) => entry.rel_path || entry.path)
    },
  }
}

/** 创建基于 SshSessionManager 的 Pi `LsOperations`。 */
export function createSshLsOperations(
  target: SshProjectTarget,
  localWorkspaceCwd: string,
  manager: SshSessionManager = sshSessionManager,
): LsOperations {
  return {
    async exists(absolutePath) {
      const remotePath = mapToolPathToRemotePath(absolutePath, localWorkspaceCwd, target.remotePath)
      const st = await manager.stat(target, remotePath)
      return st.exists
    },
    async stat(absolutePath) {
      const remotePath = mapToolPathToRemotePath(absolutePath, localWorkspaceCwd, target.remotePath)
      const st = await manager.stat(target, remotePath)
      if (!st.exists) {
        const err = new Error(`ENOENT: no such file or directory, stat '${remotePath}'`) as NodeJS.ErrnoException
        err.code = 'ENOENT'
        throw err
      }
      return { isDirectory: () => st.is_dir }
    },
    async readdir(absolutePath) {
      const remotePath = mapToolPathToRemotePath(absolutePath, localWorkspaceCwd, target.remotePath)
      const list = await manager.listDirectory(target, remotePath)
      return list.entries.map((entry) => entry.name)
    },
  }
}

/**
 * 创建路由到远端 SSH 主机的 Pi `grep` 工具定义。
 * Pi 的 `GrepOperations` 仅支持本地 ripgrep，因此沿用原生 schema/元信息并覆写 `execute()`。
 */
export function createSshGrepToolDefinition(
  sdk: PiSdk,
  localWorkspaceCwd: string,
  target: SshProjectTarget,
  manager: SshSessionManager = sshSessionManager,
): ToolDefinition {
  const base = sdk.createGrepToolDefinition(localWorkspaceCwd)
  return {
    ...base,
    async execute(_toolCallId: string, rawParams: GrepToolInput, signal?: AbortSignal) {
      const params = rawParams
      const remoteRoot = mapToolPathToRemotePath(
        params.path || '.',
        localWorkspaceCwd,
        target.remotePath,
      )
      const limit = typeof params.limit === 'number' && params.limit > 0
        ? Math.min(Math.floor(params.limit), 500)
        : 100
      const res = await manager.grep(
        target,
        {
          root: remoteRoot,
          pattern: params.pattern,
          regex: !params.literal,
          ignoreCase: Boolean(params.ignoreCase),
          glob: params.glob,
          maxMatches: limit,
        },
        signal,
      )

      if (res.matches.length === 0) {
        return {
          content: [{ type: 'text', text: 'No matches found' }],
          details: undefined as GrepToolDetails | undefined,
        }
      }

      const rootClean = stripTrailingSlash(remoteRoot)
      const lines = res.matches.map((m) => {
        const displayPath = m.path.startsWith(`${rootClean}/`)
          ? m.path.slice(rootClean.length + 1)
          : m.path
        return `${displayPath}:${m.line}: ${m.text}`
      })

      let output = lines.join('\n')
      if (res.truncated) {
        output += `\n\n[${limit} matches limit reached. Narrow your pattern or path for more specific results.]`
      }

      return {
        content: [{ type: 'text', text: output }],
        details: res.truncated ? { matchLimitReached: limit } : undefined,
      }
    },
  } as unknown as ToolDefinition
}

/**
 * 为 SSH 远端工作区构建完整的 7 个 Pi 原生内置工具（全部透明路由至远端主机）。
 */
export function buildSshBuiltinToolDefinitions(
  sdk: PiSdk,
  localWorkspaceCwd: string,
  target: SshProjectTarget,
  withDefaultTimeout: (ops: BashOperations) => BashOperations,
  manager: SshSessionManager = sshSessionManager,
): ToolDefinition[] {
  return [
    sdk.createReadToolDefinition(localWorkspaceCwd, {
      operations: createSshReadOperations(target, localWorkspaceCwd, manager),
    }),
    sdk.createBashToolDefinition(localWorkspaceCwd, {
      operations: withDefaultTimeout(createSshBashOperations(target, localWorkspaceCwd, manager)),
      exposeSessionEnvironment: false,
    }),
    sdk.createEditToolDefinition(localWorkspaceCwd, {
      operations: createSshEditOperations(target, localWorkspaceCwd, manager),
    }),
    sdk.createWriteToolDefinition(localWorkspaceCwd, {
      operations: createSshWriteOperations(target, localWorkspaceCwd, manager),
    }),
    createSshGrepToolDefinition(sdk, localWorkspaceCwd, target, manager),
    sdk.createFindToolDefinition(localWorkspaceCwd, {
      operations: createSshFindOperations(target, localWorkspaceCwd, manager),
    }),
    sdk.createLsToolDefinition(localWorkspaceCwd, {
      operations: createSshLsOperations(target, localWorkspaceCwd, manager),
    }),
  ] as unknown as ToolDefinition[]
}

/** 向系统提示词注入 SSH 远端工作区上下文说明。 */
export function appendSshWorkspaceInstruction(
  systemPrompt: string,
  target: SshProjectTarget | undefined,
): string {
  if (!target) return systemPrompt
  const hostLabel = target.hostAlias?.trim() || (target.username ? `${target.username}@${target.host}` : target.host)
  return `${systemPrompt}

<ssh_remote_workspace>
当前工作区已直接连接到 SSH 远端主机 \`${hostLabel}\`，项目根目录为 \`${target.remotePath}\`。
- 你的标准开发工具（\`read\`、\`write\`、\`edit\`、\`bash\`、\`grep\`、\`find\`、\`ls\`）均已透明路由到该远端主机并默认以 \`${target.remotePath}\` 为工作目录。
- 请直接使用相对路径或远端 POSIX 绝对路径（例如 \`src/main.ts\` 或 \`${target.remotePath}/...\`），无需在命令中手动嵌套 \`ssh\`。
- 需要启动长驻远端服务、训练或构建任务（需在断线后保持运行）时，请使用 \`RemoteBgStart\` / \`RemoteBgList\` / \`RemoteBgStatus\` / \`RemoteBgLogs\` / \`RemoteBgStop\`。
- 需要向用户展示交互式远端终端输出时，\`TerminalOpen\` / \`TerminalExecute\` 会直接打开连接到该 SSH 远端主机的可见终端。
</ssh_remote_workspace>`
}
