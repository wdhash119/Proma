/**
 * 运行时相关类型定义
 * 用于 Electron 应用的运行时环境检测和状态管理
 */

/**
 * 支持的操作系统平台
 */
export type Platform = 'darwin' | 'linux' | 'win32'

/**
 * 平台-架构组合标识
 * 用于确定下载哪个 Bun 二进制文件
 */
export type PlatformArch =
  | 'darwin-arm64'
  | 'darwin-x64'
  | 'linux-arm64'
  | 'linux-x64'
  | 'win32-x64'

/**
 * Bun 二进制下载信息
 */
export interface BunDownloadInfo {
  /** 目标平台架构 */
  platformArch: PlatformArch
  /** 下载 URL */
  url: string
  /** Bun GitHub releases 中的文件名 */
  zipFileName: string
  /** 解压后的二进制文件名 */
  binaryName: string
}

/**
 * Bun 运行时状态
 */
export interface BunRuntimeStatus {
  /** 是否可用 */
  available: boolean
  /** Bun 二进制路径 */
  path: string | null
  /** Bun 版本号 */
  version: string | null
  /** 来源：system（系统 PATH）| bundled（打包内置）| vendor（开发环境 vendor 目录）*/
  source: 'system' | 'bundled' | 'vendor' | null
  /** 错误信息（如果不可用）*/
  error: string | null
}

/**
 * Node.js 运行时状态
 */
export interface NodeRuntimeStatus {
  /** 是否可用 */
  available: boolean
  /** Node.js 版本号 */
  version: string | null
  /** Node.js 可执行路径 */
  path: string | null
  /** 错误信息（如果不可用）*/
  error: string | null
}

/**
 * Git 运行时状态
 */
export interface GitRuntimeStatus {
  /** 是否可用 */
  available: boolean
  /** Git 版本号 */
  version: string | null
  /** Git 可执行路径 */
  path: string | null
  /** 错误信息（如果不可用）*/
  error: string | null
}

/**
 * Git 仓库状态
 */
export interface GitRepoStatus {
  /** 是否为 Git 仓库 */
  isRepo: boolean
  /** 当前分支名称 */
  branch: string | null
  /** 是否有未提交的更改 */
  hasChanges: boolean
  /** 远程仓库 URL */
  remoteUrl: string | null
}

/** 变更文件状态 */
export type ChangedFileStatus = 'modified' | 'deleted' | 'untracked'

/** 文件来源标识 */
export type ChangeSource = 'session' | 'workspace' | 'both' | 'none'

/** 单个变更文件条目 */
export interface ChangedFileEntry {
  /** 文件路径（相对于仓库根） */
  filePath: string
  /** 变更状态 */
  status: ChangedFileStatus
  /** 新增行数 */
  additions: number
  /** 删除行数 */
  deletions: number
  /** 文件来源 */
  source: ChangeSource
  /** 所属 Git 仓库根目录 */
  gitRoot: string
}

/** 单个未追踪文件条目 */
export interface UntrackedFileEntry {
  /** 文件路径（相对于仓库根） */
  filePath: string
  /** 新增行数；二进制或无法安全读取的文件为 0 */
  additions: number
  /** 删除行数；未追踪文件始终为 0 */
  deletions: number
  /** 所属 Git 仓库根目录 */
  gitRoot: string
}

/** 未暂存变更结果 */
export interface UnstagedChangesResult {
  /** 是否为 Git 仓库 */
  isGitRepo: boolean
  /** 已追踪文件的变更列表 */
  files: ChangedFileEntry[]
  /** 未追踪文件列表 */
  untrackedFiles: UntrackedFileEntry[]
  /** Git 仓库根目录名数组（多仓库场景用于分组显示） */
  gitRootNames: string[]
}

/** Git Worktree 信息 */
export interface WorktreeInfo {
  /** worktree 绝对路径 */
  path: string
  /** 分支名 */
  branch: string
  /** HEAD commit hash (short) */
  head: string
  /** 是否为主 worktree */
  isMain: boolean
  /** 显示名（路径最后一段） */
  name: string
}

/** 获取文件 Diff 的输入 */
export interface GetFileDiffInput {
  dirPath: string
  filePath: string
  /** 文件所属 Git 仓库根，多仓库场景下必须传入 */
  gitRoot?: string
  /** 当前 Agent 会话 ID，用于主进程校验可访问路径 */
  sessionId?: string
  /** 基准 ref（如 "origin/main"），用于 worktree vs main 模式 */
  baseRef?: string
}

/** 独立预览窗口输入 */
export interface DetachedPreviewWindowInput {
  /** 当前 Agent 会话 ID，用于主进程校验可访问路径 */
  sessionId: string
  /** 要预览的文件路径 */
  filePath: string
  /** Diff 模式下的工作目录；纯预览模式下作为路径解析候选 */
  dirPath: string
  /** 文件所属 Git 仓库根，多仓库场景下必须传入 */
  gitRoot?: string
  /** true = 纯文件预览，false/undefined = diff 模式 */
  previewOnly?: boolean
  /** true = 预览只读，不允许从预览面板写回临时/源文件 */
  readOnly?: boolean
  /** 候选基础目录（previewOnly 模式下用于路径解析） */
  basePaths?: string[]
  /** 仅由可信 UI 主动选择的外部文件允许超出会话授权根。 */
  unrestricted?: boolean
  /** Managed Skill workspace slug for a relocatable relative path. */
  workspaceSkillSlug?: string
  /** Original absolute Skill entry path used as a legacy fallback. */
  legacySkillFilePath?: string
  /** 窗口标题 */
  title?: string
}

/** 独立预览窗口数据 */
export interface DetachedPreviewWindowData extends DetachedPreviewWindowInput {
  id: string
}

/** Revert 文件变更的输入 */
export interface RevertFileInput {
  dirPath: string
  filePath: string
  /** 文件所属 Git 仓库根，多仓库场景下必须传入 */
  gitRoot?: string
  /** 当前 Agent 会话 ID，用于主进程校验可访问路径 */
  sessionId?: string
}

/** 文件预览/附加目录 IPC 的访问上下文 */
export interface FileAccessOptions {
  /** 当前 Agent 会话 ID，主进程据此查会话和工作区授权目录 */
  sessionId?: string
  /** 工作区 slug；通常可由 sessionId 推导，少数无 session 调用可显式传入 */
  workspaceSlug?: string
  /** Stable managed-Skill workspace slug used to resolve a relocatable skill path. */
  workspaceSkillSlug?: string
  /** Original absolute Skill entry path retained as a fallback for legacy sessions. */
  legacySkillFilePath?: string
  /** 路径解析候选目录；主进程会先过滤到已授权目录内再使用 */
  candidateBasePaths?: string[]
  /**
   * 文件面板以 Agent 实际可操作的文件系统为准，不再按会话附件二次收窄。
   * 启用后，调用方可以操作任意已存在的本地路径。
   */
  unrestricted?: boolean
}

/** 已授权本地文件的 proma-file URL */
export interface ResolvedFileUrl {
  url: string
}

/** Office 文件内联预览类型 */
type OfficePreviewKind = 'document' | 'spreadsheet' | 'presentation'

/** Office 文件内联预览结果 */
export interface OfficePreviewResult {
  resolvedPath: string
  kind: OfficePreviewKind
  /** 内置解析器生成、可直接嵌入的净化后 HTML。 */
  html: string
  /** 高保真渲染器生成的受令牌保护独立 HTML 文档地址。 */
  htmlUrl?: string
  /** 实际产出该预览的渲染器；未指定时表示内置解析器。 */
  renderer?: 'builtin' | 'officecli'
  text: string
}

/**
 * Git Bash 运行时状态（Windows 平台）
 */
export interface GitBashStatus {
  /** 是否可用 */
  available: boolean
  /** bash.exe 可执行路径 */
  path: string | null
  /** Bash 版本号 */
  version: string | null
  /** 错误信息（如果不可用）*/
  error: string | null
}

/** 某个文件路径在本机系统中的默认打开应用信息 */
export interface DefaultAppInfo {
  /** 显示名称，如 "Visual Studio Code"、"Typora"、"Preview" */
  name: string
  /** 应用绝对路径（macOS 为 .app bundle，Windows 为 .exe），用于点击打开/调试 */
  appPath: string
  /** App 图标的 PNG dataURL；通过 Electron app.getFileIcon 抓取 */
  iconDataUrl: string
}

/** 无法内联渲染时仍可安全展示的基础文件信息。 */
export interface FilePreviewMetadata {
  /** 已解析文件的名称，不包含目录。 */
  name: string
  /** 小写扩展名，包含点；无扩展名时为空字符串。 */
  extension: string
  /** 文件大小（字节）。 */
  size: number
  /** 最近修改时间（Unix milliseconds）。 */
  modifiedAt: number
}

/** 主进程完成安全文本检测后的预览读取结果。 */
export interface FilePreviewReadResult {
  /** 已解析的本机绝对路径，仅用于现有受控预览链路。 */
  resolvedPath: string
  /** 仅当 isBinary/isTooLarge 均为 false 时返回安全文本。 */
  content: string
  /** 内容不是可安全传给文本高亮器的 UTF-8 文本。 */
  isBinary: boolean
  /** 文件超过内联文本预览的大小上限。 */
  isTooLarge: boolean
  /** 无论是否可内联预览都返回的基础元数据。 */
  metadata: FilePreviewMetadata
}

/**
 * Windows Agent Shell 偏好。
 *
 * auto 与 flash-sh 都按 flash-sh → Git Bash → WSL 解析；显式 git-bash / wsl
 * 保留旧的优先顺序，只在首选不可用时按原回退链降级。
 */
export type WindowsShellPreference = 'auto' | 'flash-sh' | 'git-bash' | 'wsl'

/** Windows Agent Shell 实际解析结果 */
export type WindowsShellKind = 'flash-sh' | 'git-bash' | 'wsl'

/**
 * WSL 运行时状态（Windows 平台）
 */
export interface WslStatus {
  /** 是否可用 */
  available: boolean
  /** WSL 版本（1 或 2）*/
  version: 1 | 2 | null
  /** 默认 WSL 发行版 */
  defaultDistro: string | null
  /** 已安装的发行版列表 */
  distros: string[]
  /** 错误信息（如果不可用）*/
  error: string | null
}

/**
 * flash-sh 内置运行时状态（Windows 平台）
 */
export interface FlashShStatus {
  /** 是否可用 */
  available: boolean
  /** flash-sh.exe 可执行路径 */
  path: string | null
  /** flash-sh 版本号 */
  version: string | null
  /** 错误信息（如果不可用）*/
  error: string | null
}

/**
 * Shell 环境状态（Windows 平台特有）
 */
export interface ShellEnvironmentStatus {
  /** 内置 flash-sh 状态 */
  flashSh: FlashShStatus
  /** Git Bash 状态 */
  gitBash: GitBashStatus
  /** WSL 状态 */
  wsl: WslStatus
  /** 推荐使用的 Shell 环境（默认偏好下的解析结果） */
  recommended: WindowsShellKind | null
}

/**
 * 完整运行时状态
 */
export interface RuntimeStatus {
  /** Node.js 运行时状态 */
  node: NodeRuntimeStatus
  /** Bun 运行时状态 */
  bun: BunRuntimeStatus
  /** Git 运行时状态 */
  git: GitRuntimeStatus
  /** Shell 环境状态（仅 Windows 平台）*/
  shell?: ShellEnvironmentStatus
  /** Shell 环境变量是否已加载（仅 macOS 相关）*/
  envLoaded: boolean
  /** 初始化时间戳 */
  initializedAt: number
}

/**
 * 运行时初始化选项
 */
export interface RuntimeInitOptions {
  /** 是否跳过 Shell 环境加载（用于测试或特殊场景）*/
  skipEnvLoad?: boolean
  /** 是否跳过 Node.js 检测 */
  skipNodeDetection?: boolean
  /** 是否跳过 Bun 检测 */
  skipBunDetection?: boolean
  /** 是否跳过 Git 检测 */
  skipGitDetection?: boolean
  /** 是否跳过 Shell 环境检测（仅 Windows）*/
  skipShellDetection?: boolean
}

/**
 * Shell 环境加载结果
 */
export interface ShellEnvResult {
  /** 是否成功加载 */
  success: boolean
  /** 加载的环境变量数量 */
  loadedCount: number
  /** 错误信息（如果失败）*/
  error: string | null
}

/**
 * IPC 通道名称常量
 */
export const IPC_CHANNELS = {
  /** 获取运行时状态 */
  GET_RUNTIME_STATUS: 'runtime:get-status',
  /** 重新初始化运行时（用户安装完 Git/Node 后触发） */
  REINIT_RUNTIME: 'runtime:reinit',
  /** 获取指定目录的 Git 仓库状态 */
  GET_GIT_REPO_STATUS: 'git:get-repo-status',
  /** 获取未暂存的变更文件列表 */
  GET_UNSTAGED_CHANGES: 'git:get-unstaged-changes',
  /** 失效 Git Diff 扫描缓存；可按文件/目录定向失效 */
  INVALIDATE_GIT_DIFF_CACHE: 'git:invalidate-diff-cache',
  /** 还原文件变更 */
  REVERT_FILE: 'git:revert-file',
  GET_DIFF_CONTENTS: 'git:get-diff-contents',
  /** 列出 Git Worktree */
  LIST_WORKTREES: 'git:list-worktrees',
  /** 获取 Worktree 相对于基准分支的全量变更 */
  GET_WORKTREE_CHANGES: 'git:get-worktree-changes',
  /** 在系统默认浏览器中打开外部链接 */
  OPEN_EXTERNAL: 'shell:open-external',
  /** 用系统默认应用打开任意文件 */
  SYSTEM_OPEN_FILE: 'shell:system-open-file',
  /** 在系统文件管理器（访达/资源管理器）中显示文件 */
  SHOW_ITEM_IN_FOLDER: 'shell:show-item-in-folder',
  /** 查询某个文件在本机系统中的默认打开应用信息（带图标） */
  GET_DEFAULT_APP_FOR_FILE: 'shell:get-default-app-for-file',
  /** 获取独立预览窗口数据 */
  GET_DETACHED_PREVIEW_DATA: 'preview:get-detached-data',
  /** 最小化窗口 */
  WINDOW_MINIMIZE: 'window:minimize',
  /** 最大化/还原窗口 */
  WINDOW_MAXIMIZE: 'window:maximize',
  /** 关闭窗口 */
  WINDOW_CLOSE: 'window:close',
  /** 窗口是否最大化 */
  WINDOW_IS_MAXIMIZED: 'window:is-maximized',
  /** 宿主 BrowserWindow 是否处于前台（包含焦点位于 WebContentsView 的情况） */
  WINDOW_IS_FOCUSED: 'window:is-focused',
  /** 在系统剪贴板中写入纯文本 */
  WRITE_CLIPBOARD_TEXT: 'clipboard:write-text',

  // ===== 通用文件读写（Agent 图片/资源另存与附件读取） =====
  /** 读取本机文件为 base64（绝对路径需位于安全目录内） */
  READ_ATTACHMENT: 'file:read-attachment',
  /** 另存图片到用户选择的位置（原生 Save As 对话框） */
  SAVE_IMAGE_AS: 'file:save-image-as',
  /** 保存应用内置资源文件到用户选择的位置（原生 Save As 对话框） */
  SAVE_RESOURCE_FILE_AS: 'file:save-resource-file-as',
  /** 打开文件选择对话框 */
  OPEN_FILE_DIALOG: 'file:open-dialog',
} as const

