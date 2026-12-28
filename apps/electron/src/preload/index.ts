/**
 * Preload 脚本
 *
 * 通过 contextBridge 安全地将 API 暴露给渲染进程
 * 使用上下文隔离确保安全性
 */

import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { IPC_CHANNELS, CHANNEL_IPC_CHANNELS, AGENT_IPC_CHANNELS, STEWARD_IPC_CHANNELS, STEWARD_PROJECT_IPC_CHANNELS, STEWARD_RELAY_IPC_CHANNELS, ENVIRONMENT_IPC_CHANNELS, INSTALLER_IPC_CHANNELS, PROXY_IPC_CHANNELS, GITHUB_RELEASE_IPC_CHANNELS, PERSONA_IPC_CHANNELS, FEISHU_IPC_CHANNELS, DINGTALK_IPC_CHANNELS, SLACK_IPC_CHANNELS, WECHAT_IPC_CHANNELS, AUTOMATION_IPC_CHANNELS, PLANNING_IPC_CHANNELS, VAULT_IPC_CHANNELS, TERMINAL_IPC_CHANNELS, MEMORY_IPC_CHANNELS, COMPUTER_USE_IPC_CHANNELS, CHANGE_REQUESTS_IPC_CHANNELS, SSH_IPC_CHANNELS, EXTERNAL_API_IPC_CHANNELS, DIAGNOSTICS_IPC_CHANNELS, WEB_SEARCH_IPC_CHANNELS } from '@proma/shared'
import { USER_PROFILE_IPC_CHANNELS, SETTINGS_IPC_CHANNELS, APP_ICON_IPC_CHANNELS, DOCK_BADGE_IPC_CHANNELS, STORAGE_IPC_CHANNELS } from '../types'
import type {
  RuntimeStatus,
  GitRepoStatus,
  Channel,
  ChannelCreateInput,
  ChannelUpdateInput,
  ChannelTestResult,
  ChannelDirectTestInput,
  FetchModelsInput,
  FetchModelsResult,
  ProviderType,
  ChannelPlanQuotaResult,
  CodexOAuthLoginResult,
  XaiOAuthLoginResult,
  XaiOAuthDeviceCode,
  FileDialogResult,
  FileOrFolderDialogResult,
  AgentSessionMeta,
  DeleteAgentSessionOptions,
  AgentActiveSessionSnapshot,
  AgentSdkMessagesRequest,
  AgentSdkMessagesResponse,
  SetAgentSessionActiveWorktreeInput,
  SDKMessage,
  AgentSendInput,
  AgentDelegationPolicy,
  CollaborationBoardState,
  AgentThinkingLevel,
  AgentStreamEvent,
  AgentStreamCompletePayload,
  AgentStreamErrorPayload,
  RendererDiagnosticReport,
  AgentWorkspace,
  SshConfigHostEntry,
  SshCreateDirInput,
  ExternalApiServerStatus,
  SessionApiTokenSummary,
  CreateSessionApiTokenInput,
  CreateSessionApiTokenResult,
  UpdateExternalApiConfigInput,
  SshListDirInput,
  SshListDirResult,
  SshProjectTarget,
  SshReadFileInput,
  SshTestConnectionInput,
  SshTestConnectionResult,
  SshWriteFileInput,
  SshBgJobSummary,
  SshBgLogsPayload,
  SshPortForwardRecord,
  SshPortForwardStartInput,
  SshRuntimeStatus,
  CreateAgentWorkspaceInput,
  CreateAgentProjectResult,
  StewardConfig,
  StewardEnableResult,
  StewardUpdateConfigInput,
  StewardRelayDto,
  StewardRelayListFilter,
  StewardWorkerMessageEvent,
  AgentSaveFilesInput,
  AgentSaveWorkspaceFilesInput,
  AgentSavedFile,
  AgentAttachDirectoryInput,
  AgentAttachFileInput,
  WorkspaceAttachDirectoryInput,
  WorkspaceAttachFileInput,
  WorkspaceMcpConfig,
  SkillMeta,
  OtherWorkspaceSkillsGroup,
  WorkspaceCapabilities,
  WorkspaceMemorySummary,
  FileEntry,
  FileSearchResult,
  FileContentSearchResult,
  WorkspaceFileIndexCacheStatus,
  EnvironmentCheckResult,
  InstallerManifest,
  InstallerDownloadRequest,
  InstallerDownloadResult,
  InstallerProgressPayload,
  ProxyConfig,
  SystemProxyDetectResult,
  GitHubRelease,
  GitHubReleaseListOptions,
  AskUserResponse,
  PersonaConfig,
  Persona,
  PersonaCreateInput,
  PersonaUpdateInput,
  PersonaImportResult,
  PersonaExportResult,
  MoveSessionToWorkspaceInput,
  ForkSessionInput,
  RewindSessionInput,
  RewindSessionResult,
  AgentMessageSearchInput,
  AgentMessageSearchResult,
  AgentSessionReferenceSearchInput,
  AgentSessionReferenceSearchResult,
  FeishuConfig,
  FeishuBridgeState,
  FeishuTestResult,
  FeishuChatBinding,
  FeishuPresenceReport,
  FeishuUpdateBindingInput,
  DingTalkConfig,
  DingTalkBridgeState,
  DingTalkTestResult,
  WeChatConfig,
  WeChatBridgeState,
  AgentSubmitOrEnqueueInput,
  AgentSubmitOrEnqueueResult,
  AgentQueuedMessageControlInput,
  AgentMoveQueuedMessageInput,
  AgentQueuedMessageStatus,
  AgentQueuedMessageSnapshot,
  VaultCandidate,
  VaultDeleteInput,
  VaultTreeEntry,
  VaultFocus,
  VaultReadResult,
  VaultRenameInput,
  VaultSavePastedImageInput,
  VaultSummary,
  VaultWriteInput,
  VaultWriteResult,
  Automation,
  CreateAutomationInput,
  UpdateAutomationInput,
  Todo,
  TodoListQuery,
  CalendarEvent,
  CalendarEventListQuery,
  PlanningGroup,
  PlanningGroupScope,
  PlanningTag,
  PlanningReminder,
  ActivePlanningReminder,
  PlanningAgentOperation,
  PlanningChange,
  CreateTodoInput,
  StartTodoAgentInput,
  StartTodoAgentResult,
  UpdateTodoInput,
  CreateCalendarEventInput,
  UpdateCalendarEventInput,
  CreatePlanningGroupInput,
  UpdatePlanningGroupInput,
  SnoozePlanningReminderInput,
  PlanningNativeSyncEntity,
  PlanningNativeSyncStatus,
  PlanningNativeSyncPermissionResult,
  PlanningNativeSyncTarget,
  PlanningNativeConnection,
  PlanningNativeSyncConflict,
  ConnectPlanningNativeConnectionInput,
  ResolvePlanningNativeSyncConflictInput,
  PlanningSyncProfile,
  SavePlanningSyncProfileInput,
  AgentTerminalCloseEvent,
  AgentTerminalOpenEvent,
  TerminalCreateInput,
  TerminalInput,
  TerminalResizeInput,
  TerminalState,
  TerminalOutputEvent,
  TerminalOutputAck,
  TerminalSnapshot,
  TerminalExitEvent,
} from '@proma/shared'
import type {
  UserProfile,
  AppSettings,
  AppSettingsPatch,
  QuickTaskSubmitInput,
  QuickTaskOpenSessionData,
  VoiceDictationAudioChunkInput,
  VoiceDictationCommitInput,
  VoiceDictationCommitResult,
  VoiceDictationPreviewInput,
  VoiceDictationResizeInput,
  VoiceDictationSettings,
  VoiceDictationSettingsUpdate,
  VoiceDictationShownEvent,
  VoiceDictationStartInput,
  VoiceDictationIndicatorEvent,
  VoiceDictationStateEvent,
  VoiceDictationStopInput,
  VoiceDictationTestResult,
  VoiceDictationToggleInput,
  VoiceDictationTranscriptEvent,
  VoiceDictationTextDeliveryInput,
  VoiceDictationTextEvent,
  MicPermissionResult,
  TrayCreateSessionData,
  TrayOpenAgentSessionData,
  DataRootInfo,
  DataMigrationPreflightResult,
  DataMigrationProgress,
  DataMigrationResult,
  DataRootRollbackResult,
  OrphanScanResult,
  StorageCleanupResult,
} from '../types'
import { QUICK_TASK_IPC_CHANNELS, TRAY_IPC_CHANNELS, VOICE_DICTATION_IPC_CHANNELS, DATA_ROOT_IPC_CHANNELS } from '../types'
import type {
  SessionArtifact,
  ChangeRequestBinding,
  ChangeRequestsActionInput,
  MemoryDocumentPayload,
  MemoryDeleteRevisionInput,
  MemoryRevisionItem,
  MemorySearchResultItem,
  MemoryRestoreRevisionInput,
  MemoryRestoreRevisionResult,
  MemoryOverviewPayload,
  MemoryUpdateTargetInput,
  MemoryUpdateTargetResult,
  MemoryDeleteTargetInput,
  MemoryDeleteTargetResult,
  MemoryExportScope,
  MemoryExportResult,
  MemoryImportPickResult,
  MemoryImportApplyInput,
  MemoryImportApplyResult,
  WorkspaceMemorySettings,
  UpdateWorkspaceMemorySettingsInput,
  MemoryDreamProposal,
  MemoryDreamTriggerInput,
  MemoryDreamTriggerResult,
  MemoryDreamApplyInput,
  MemoryDreamApplyResult,
  MemoryDreamDismissInput,
  MemoryDreamUpdatedEvent,
  TranscriptIndexRebuildResult,
  TranscriptIndexStatus,
  MemoryIndexStatus,
  ProjectMapHealthSummary,
  ProjectMapProposal,
  ProjectMapProposalGenerateInput,
  ProjectMapProposalGenerateResult,
  ProjectMapProposalApplyInput,
  ProjectMapProposalApplyResult,
  ProjectMapProposalDismissInput,
  ProjectMapUpdatedEvent,
  MemoryMcpSetupInfo,
  MemoryGraphReconciliationReport,
  MemoryGraphProposeLinksResult,
  MemoryEmbeddingSettings,
  MemoryEmbeddingSettingsPatch,
  WebSearchSettingsUpdate,
  WebSearchSettingsView,
  WebSearchTestResult,
} from '@proma/shared'

/**
 * 暴露给渲染进程的 API 接口定义
 */
export interface ElectronAPI {
  // ===== 运行时相关 =====

  /**
   * 获取运行时状态
   * @returns 运行时状态，包含 Bun、Git 等信息
   */
  getRuntimeStatus: () => Promise<RuntimeStatus | null>

  /**
   * 重新初始化运行时状态（重新跑 Node / Bun / Git / Shell 检测）
   * 用户安装完 Git / Node 后触发，强制刷新缓存
   */
  reinitRuntime: () => Promise<RuntimeStatus>

  /** 上报渲染进程未捕获异常 / React 渲染错误（主进程落盘到诊断日志） */
  reportRendererDiagnostic: (report: RendererDiagnosticReport) => void

  // ===== 本地终端 =====
  createTerminal: (input: TerminalCreateInput) => Promise<TerminalState>
  writeTerminal: (input: TerminalInput) => Promise<void>
  resizeTerminal: (input: TerminalResizeInput) => Promise<void>
  killTerminal: (terminalId: string) => Promise<void>
  getTerminalSnapshot: (terminalId: string) => Promise<TerminalSnapshot>
  acknowledgeTerminalOutput: (input: TerminalOutputAck) => void
  onAgentTerminalOpen: (callback: (event: AgentTerminalOpenEvent) => void) => () => void
  onAgentTerminalClose: (callback: (event: AgentTerminalCloseEvent) => void) => () => void
  onTerminalOutput: (callback: (event: TerminalOutputEvent) => void) => () => void
  onTerminalExit: (callback: (event: TerminalExitEvent) => void) => () => void

  /**
   * 获取指定目录的 Git 仓库状态
   * @param dirPath - 目录路径
   * @returns Git 仓库状态
   */
  getGitRepoStatus: (dirPath: string) => Promise<GitRepoStatus | null>

  /** 获取未暂存的变更文件列表 */
  getUnstagedChanges: (dirPath: string, sessionPath?: string, workspaceFilesPath?: string, extraPaths?: string[], sessionId?: string) => Promise<import('@proma/shared').UnstagedChangesResult>
  /** 失效 Git Diff 扫描缓存；省略路径时失效全部仓库 */
  invalidateGitDiffCache: (changedPath?: string) => Promise<void>
  /** 还原文件变更 */
  revertFile: (input: import('@proma/shared').RevertFileInput) => Promise<void>
  /** 获取文件新旧版本内容 */
  getDiffContents: (input: import('@proma/shared').GetFileDiffInput) => Promise<{ oldContent: string; newContent: string } | null>
  /** 列出 Git Worktree */
  listWorktrees: (repoPath: string, sessionId: string) => Promise<import('@proma/shared').WorktreeInfo[]>
  /** 获取 Worktree 相对于基准分支的全量变更 */
  getWorktreeChanges: (worktreePath: string, baseBranch: string, sessionId: string) => Promise<import('@proma/shared').UnstagedChangesResult>

  // ===== Pi 受管浏览器（主进程 WebContentsView） =====
  openAgentBrowser: (sessionId: string) => Promise<import('@proma/shared').BrowserViewState>
  createAgentBrowserTab: (input: import('@proma/shared').BrowserCreateTabInput) => Promise<import('@proma/shared').BrowserViewState>
  selectAgentBrowserTab: (input: import('@proma/shared').BrowserTabInput) => Promise<import('@proma/shared').BrowserViewState>
  closeAgentBrowserTab: (input: import('@proma/shared').BrowserTabInput) => Promise<import('@proma/shared').BrowserViewState | null>
  getAgentBrowserState: (sessionId: string) => Promise<import('@proma/shared').BrowserViewState | null>
  setAgentBrowserLayout: (layout: import('@proma/shared').BrowserViewLayout) => Promise<void>
  navigateAgentBrowser: (input: import('@proma/shared').BrowserNavigateInput) => Promise<import('@proma/shared').BrowserViewState>
  goBackAgentBrowser: (sessionId: string) => Promise<import('@proma/shared').BrowserViewState>
  goForwardAgentBrowser: (sessionId: string) => Promise<import('@proma/shared').BrowserViewState>
  reloadAgentBrowser: (sessionId: string) => Promise<import('@proma/shared').BrowserViewState>
  closeAgentBrowser: (sessionId: string) => Promise<void>
  onAgentBrowserStateChanged: (callback: (state: import('@proma/shared').BrowserStateChange) => void) => () => void
  onAgentBrowserTabFocused: (callback: (change: import('@proma/shared').BrowserTabFocusChange) => void) => () => void

  // ===== Computer Use 窗口镜像预览 =====

  /** 轮询当前会话的预览状态（含 base64 画面）；没有活跃预览时返回 null */
  getComputerUsePreview: (sessionId: string) => Promise<import('@proma/shared').ComputerUsePreviewState | null>
  /** 把预览目标窗口切换到前台 */
  activateComputerUsePreview: (sessionId: string, previewId: string) => Promise<void>
  /** 采集失败后重新采集 */
  retryComputerUsePreview: (sessionId: string, previewId: string) => Promise<import('@proma/shared').ComputerUsePreviewState | null>
  /** 关闭预览面板并释放采集会话 */
  dismissComputerUsePreview: (sessionId: string, previewId: string) => Promise<void>

  // ===== Computer Use 驱动安装与更新 =====

  /** 查询本地驱动安装状态（平台、驱动路径、`--version` 输出） */
  getComputerUseInstallationStatus: () => Promise<import('@proma/shared').ComputerUseInstallation>
  /** 主动向 CDN 检查一次更新；并发调用会合并为同一次请求 */
  checkComputerUseUpdateStatus: () => Promise<import('@proma/shared').CuaUpdateStatus>
  /** 读取缓存的更新检查结论，不触发网络请求 */
  getComputerUseUpdateStatus: () => Promise<import('@proma/shared').CuaUpdateStatus>
  /** 订阅更新检查结论变化；返回取消订阅函数 */
  onComputerUseUpdateStatusChanged: (callback: (status: import('@proma/shared').CuaUpdateStatus) => void) => () => void

  // ===== 通用工具 =====

  /** 在系统默认浏览器中打开外部链接 */
  openExternal: (url: string) => Promise<void>
  /** 在系统剪贴板中写入纯文本 */
  writeClipboardText: (text: string) => Promise<void>

  // ===== 窗口控制（Windows 自定义标题栏）=====

  /** 最小化窗口 */
  windowMinimize: () => Promise<void>
  /** 最大化/还原窗口 */
  windowMaximize: () => Promise<void>
  /** 关闭窗口 */
  windowClose: () => Promise<void>
  /** 窗口是否处于最大化状态 */
  windowIsMaximized: () => Promise<boolean>
  /** 宿主 BrowserWindow 是否处于前台（焦点可位于原生 WebContentsView） */
  windowIsFocused: () => Promise<boolean>
  /** 订阅窗口最大化/还原事件 */
  onWindowResize: (callback: () => void) => () => void

  // ===== 渠道管理相关 =====

  /** 获取所有渠道列表（apiKey 保持加密态） */
  listChannels: () => Promise<Channel[]>

  /** 创建渠道（apiKey 为明文，主进程加密） */
  createChannel: (input: ChannelCreateInput) => Promise<Channel>

  /** 更新渠道 */
  updateChannel: (id: string, input: ChannelUpdateInput) => Promise<Channel>

  /** 删除渠道 */
  deleteChannel: (id: string) => Promise<void>

  /** 解密获取明文 API Key（仅在用户查看时调用） */
  decryptApiKey: (channelId: string) => Promise<string>

  /** 直接测试连接（无需已保存渠道，传入明文凭证） */
  testChannelDirect: (input: ChannelDirectTestInput) => Promise<ChannelTestResult>

  /** 从供应商拉取可用模型列表（直接传入凭证，无需已保存渠道） */
  fetchModels: (input: FetchModelsInput) => Promise<FetchModelsResult>

  /** 批量解析模型能力自动检测摘要（单次 IPC，失败项不出现在 summaries 中） */
  resolveModelCapabilitiesBatch: (
    provider: ProviderType,
    modelIds: string[],
  ) => Promise<import('@proma/shared').ResolveModelCapabilitiesBatchResult>

  /** 查询渠道订阅 Plan 额度 */
  getChannelPlanQuota: (channelId: string) => Promise<ChannelPlanQuotaResult>

  /**
   * 主进程在后台改写渠道数据（目前只有千问额度凭据自动续期）时通知；
   * 参数为目标渠道 ID，渲染层据此重拉渠道列表。返回取消订阅函数。
   */
  onChannelChanged: (callback: (channelId: string) => void) => () => void

  /** 发起 ChatGPT (Codex) OAuth 登录，返回序列化凭据（作为 apiKey 存储） */
  codexOAuthLogin: (method?: import('@proma/shared').CodexOAuthLoginMethod) => Promise<CodexOAuthLoginResult>

  /** 取消进行中的 ChatGPT (Codex) OAuth 登录 */
  codexOAuthCancel: () => Promise<void>

  /** 订阅登录期间，接收 Codex device code 与授权链接。返回取消订阅函数。 */
  onCodexOAuthDeviceCode: (callback: (deviceCode: import('@proma/shared').CodexOAuthDeviceCode) => void) => () => void

  /** 发起 GitHub Copilot device-code OAuth 登录。enterpriseUrl 为空时登录 github.com。 */
  githubCopilotOAuthLogin: (enterpriseUrl?: string) => Promise<import('@proma/shared').GithubCopilotOAuthLoginResult>

  /** 取消进行中的 GitHub Copilot OAuth 登录 */
  githubCopilotOAuthCancel: () => Promise<void>

  /** 订阅登录期间，接收 GitHub Copilot device code 与授权链接。 */
  onGithubCopilotOAuthDeviceCode: (callback: (deviceCode: import('@proma/shared').GithubCopilotOAuthDeviceCode) => void) => () => void

  /** 发起 xAI（Grok/X 订阅）OAuth 登录 */
  xaiOAuthLogin: () => Promise<XaiOAuthLoginResult>

  /** 取消进行中的 xAI OAuth 登录 */
  xaiOAuthCancel: () => Promise<void>

  /** 订阅登录期间，接收 xAI device code 与授权链接。返回取消订阅函数。 */
  onXaiOAuthDeviceCode: (callback: (deviceCode: XaiOAuthDeviceCode) => void) => () => void

  /** 发起千问账号登录；仅用于读取 Token Plan 订阅额度，不参与模型推理。 */
  qianwenOAuthLogin: () => Promise<import('@proma/shared').QianwenOAuthLoginResult>

  /** 取消进行中的千问账号登录 */
  qianwenOAuthCancel: () => Promise<void>

  /** 千问登录期间，接收需要用户打开的授权链接。返回取消订阅函数。 */
  onQianwenOAuthDeviceCode: (
    callback: (deviceCode: import('@proma/shared').QianwenOAuthDeviceCode) => void,
  ) => () => void

  // ===== 通用文件读写 =====

  /** 读取文件（返回 base64 字符串） */
  readAttachment: (localPath: string) => Promise<string>

  /** 另存图片到用户选择的位置（原生 Save As 对话框） */
  saveImageAs: (localPath: string, defaultFilename: string) => Promise<boolean>

  /** 保存应用内置资源文件到用户选择的位置（原生 Save As 对话框） */
  saveResourceFileAs: (resourceRelativePath: string, defaultFilename: string) => Promise<boolean>

  /** 打开文件选择对话框 */
  openFileDialog: () => Promise<FileDialogResult>

  // ===== 用户档案相关 =====

  /** 获取用户档案 */
  getUserProfile: () => Promise<UserProfile>

  /** 更新用户档案 */
  updateUserProfile: (updates: Partial<UserProfile>) => Promise<UserProfile>

  // ===== 应用设置相关 =====

  /** 获取应用设置 */
  getSettings: () => Promise<AppSettings>

  /** 更新应用设置 */
  updateSettings: (updates: AppSettingsPatch) => Promise<AppSettings>

  /** 同步更新应用设置（用于 beforeunload 场景） */
  updateSettingsSync: (updates: AppSettingsPatch) => boolean

  /** 获取系统主题（是否深色模式） */
  getSystemTheme: () => Promise<boolean>
  /** 同步返回 Windows build 号（os.release 第三段）；非 Windows 或解析失败返回 0。 */
  getWindowsBuildNumber: () => number

  /** 订阅系统主题变化事件（返回清理函数） */
  onSystemThemeChanged: (callback: (isDark: boolean) => void) => () => void

  /** 订阅用户手动切换主题事件（跨窗口同步，返回清理函数） */
  onThemeSettingsChanged: (callback: (payload: { themeMode: string; themeStyle: string }) => void) => () => void

  // ===== 用户授权的 Markdown Vault =====

  getVaultConfig: () => Promise<VaultSummary | null>
  selectDefaultVault: () => Promise<VaultSummary>
  listVaultCandidates: () => Promise<VaultCandidate[]>
  selectVault: (options?: { inboxPath?: string; allowAgentWrites?: boolean }) => Promise<VaultSummary | null>
  authorizeDiscoveredVault: (rootPath: string, options?: { inboxPath?: string; allowAgentWrites?: boolean }) => Promise<VaultSummary>
  listVaultFiles: () => Promise<VaultTreeEntry[]>
  readVaultFile: (relativePath: string) => Promise<VaultReadResult>
  resolveVaultMedia: (noteRelativePath: string, src: string) => Promise<import('@proma/shared').ResolvedFileUrl | null>
  saveVaultPastedImage: (input: VaultSavePastedImageInput) => Promise<{ src: string } | null>
  writeVaultFile: (input: VaultWriteInput) => Promise<VaultWriteResult>
  createUntitledVaultFile: () => Promise<VaultWriteResult>
  createUntitledVaultFileInFolder: (folderPath: string) => Promise<VaultWriteResult>
  createVaultFolder: (relativePath: string) => Promise<void>
  renameVaultFile: (input: VaultRenameInput) => Promise<VaultReadResult>
  deleteVaultFile: (input: VaultDeleteInput) => Promise<void>
  setVaultUserContext: (sessionId: string, focus: VaultFocus | null, open?: boolean) => Promise<void>

  // ===== 应用图标切换 =====

  /** 设置应用图标变体（传入 variant ID，如 'blue'、'cyberpunk'，'default' 恢复默认） */
  setAppIcon: (variantId: string) => Promise<boolean>

  /** 设置 Dock/Launcher 角标数量（0 表示清除） */
  setDockBadgeCount: (count: number) => Promise<boolean>

  // ===== 环境检测相关 =====

  /** 执行环境检测 */
  checkEnvironment: () => Promise<EnvironmentCheckResult>

  // ===== 第三方安装包（Git / Node.js）相关 =====

  /** 获取安装包清单（远程，失败回退内置） */
  fetchInstallerManifest: () => Promise<InstallerManifest>

  /** 开始下载指定安装包，resolve 时文件已落地并通过 sha256 校验 */
  downloadInstaller: (req: InstallerDownloadRequest) => Promise<InstallerDownloadResult>

  /** 取消指定 key 的进行中下载 */
  cancelInstallerDownload: (key: string) => Promise<boolean>

  /** 拉起已下载的安装程序（等效双击） */
  launchInstaller: (filePath: string) => Promise<void>

  /** 订阅下载进度事件，返回取消订阅函数 */
  onInstallerProgress: (
    callback: (payload: InstallerProgressPayload) => void,
  ) => () => void

  // ===== 代理配置相关 =====

  /** 获取代理配置 */
  getProxySettings: () => Promise<ProxyConfig>

  /** 更新代理配置 */
  updateProxySettings: (config: ProxyConfig) => Promise<void>

  /** 检测系统代理 */
  detectSystemProxy: () => Promise<SystemProxyDetectResult>

  // ===== Agent 会话管理相关 =====

  /** 获取 Agent 会话列表 */
  listAgentSessions: () => Promise<AgentSessionMeta[]>

  /** 获取未归档会话列表，供左侧 active 视图使用 */
  listActiveAgentSessions: () => Promise<AgentSessionMeta[]>

  /** 获取归档会话列表，进入归档视图时按需调用 */
  listArchivedAgentSessions: () => Promise<AgentSessionMeta[]>

  /** 获取归档会话数量，不返回归档元数据 */
  countArchivedAgentSessions: () => Promise<number>

  /** 创建 Agent 会话；草稿会话在首条消息发送前不会出现在侧栏。 */
  createAgentSession: (title?: string, channelId?: string, workspaceId?: string, modelId?: string, isDraft?: boolean) => Promise<AgentSessionMeta>

  /** 获取当前主进程仍在执行的 Agent 会话，供 renderer 重载后恢复运行态 */
  listActiveAgentSessionSnapshots: () => Promise<AgentActiveSessionSnapshot[]>

  /** 获取 Agent 会话 SDKMessage（Phase 4 新格式） */
  getAgentSessionSDKMessages: (id: string) => Promise<SDKMessage[]>

  /**
   * 版本化获取 Agent 会话 SDKMessage；主进程确认未变化时返回 notModified 并省略 messages，
   * 请求带 knownRevision + acceptDelta 且基线世代命中时只返回追加尾部与 delta。
   * request 对象原样透传（接受 delta 等可选字段无需在此解构）。
   */
  getAgentSessionSDKMessagesState: (request: AgentSdkMessagesRequest) => Promise<AgentSdkMessagesResponse>

  /** 更新 Agent 会话标题 */
  updateAgentSessionTitle: (id: string, title: string) => Promise<AgentSessionMeta>

  /** 切换 Agent 会话 runtime */

  /** 切换当前会话的 ChatGPT Codex Fast Mode */
  updateSessionCodexFastMode: (sessionId: string, enabled: boolean) => Promise<AgentSessionMeta>

  /**
   * 切换当前会话的 Live Compact 开关。
   * 写会话 meta 并把生效态推给运行中的会话；全局主闸关时仅为落盘。
   */
  updateSessionLiveCompact: (sessionId: string, enabled: boolean) => Promise<AgentSessionMeta>

  /** 更新当前会话的 Live Compact 控制态（enabled / frozen / preset）。 */
  updateSessionLiveCompactControl: (input: import('@proma/shared').UpdateSessionLiveCompactControlInput) => Promise<AgentSessionMeta>

  /** 监听会话 Live Compact 运行态与遥测更新。 */
  onLiveCompactStateUpdated: (callback: (payload: { sessionId: string; liveCompactState: import('@proma/shared').LiveCompactSessionState }) => void) => () => void

  /** 查询 Pi catalog 或专属 profile 支持的会话级推理档位 */
  getPiReasoningCapability: (channelId: string, modelId: string) => Promise<import('@proma/shared').ReasoningCapability | undefined>

  /** 更新当前会话的推理深度 */
  updateSessionReasoningLevel: (sessionId: string, thinkingLevel: AgentThinkingLevel) => Promise<AgentSessionMeta>

  /** 更新 Agent 会话模型选择 */
  updateAgentSessionModel: (id: string, channelId?: string, modelId?: string) => Promise<AgentSessionMeta>

  /** 更新 Agent 会话人设选择（下一轮生效；undefined 回退默认人设） */
  updateAgentSessionPersona: (id: string, personaId?: string) => Promise<AgentSessionMeta>

  /** 更新会话委派策略（下一轮生效；null 清除回标准模式） */
  updateAgentSessionDelegationPolicy: (sessionId: string, policy: AgentDelegationPolicy | null) => Promise<AgentSessionMeta>

  /** 获取会话的协作模式共享实时看板快照 */
  getCollaborationBoard: (sessionId: string) => Promise<CollaborationBoardState>

  /** 选择或清除当前会话的活动 worktree */
  setAgentSessionActiveWorktree: (input: SetAgentSessionActiveWorktreeInput) => Promise<AgentSessionMeta>
  /** 从会话检出日志恢复被删除的 worktree */
  restoreSessionWorktree: (sessionId: string, worktreePath: string) => Promise<AgentSessionMeta>
  /** 变更请求（PR）操作：list / discover / refresh / track / dismiss / restore / remove */
  changeRequestsAction: (input: ChangeRequestsActionInput) => Promise<{ bindings: ChangeRequestBinding[]; error?: string }>
  /** 主进程推送：会话的变更请求状态已更新 */
  onChangeRequestsChanged: (callback: (payload: { sessionIds: string[] }) => void) => () => void

  /** 删除 Agent 会话；deleteSessionData=true 时同时清理 Proma 工作区下的会话目录与文件 */
  deleteAgentSession: (id: string, options?: DeleteAgentSessionOptions) => Promise<void>

  /** 切换 Agent 会话置顶状态 */
  togglePinAgentSession: (id: string) => Promise<AgentSessionMeta>

  /** 切换 Agent 会话星标状态 */
  toggleStarAgentSession: (id: string) => Promise<AgentSessionMeta>

  /** 清除 Agent 会话完成状态（兼容清除旧版 manualWorking） */
  clearAgentCompletionState: (id: string) => Promise<AgentSessionMeta>

  /** 切换 Agent 会话归档状态 */
  toggleArchiveAgentSession: (id: string) => Promise<AgentSessionMeta>

  /** 搜索 Agent 会话消息内容（支持对象筛选入参与旧版单字符串入参） */
  searchAgentSessionMessages: (input: string | AgentMessageSearchInput) => Promise<AgentMessageSearchResult[]>

  /** 搜索可引用的 Agent 会话；省略 workspaceId 时跨工作区搜索。 */
  searchAgentSessionReferences: (input: AgentSessionReferenceSearchInput) => Promise<AgentSessionReferenceSearchResult[]>

  /** 迁移 Agent 会话到另一个工作区 */
  moveAgentSessionToWorkspace: (input: MoveSessionToWorkspaceInput) => Promise<AgentSessionMeta>

  /** 分叉 Agent 会话 */
  forkAgentSession: (input: ForkSessionInput) => Promise<AgentSessionMeta>

  /** 快照回退（同一会话内回退到指定点，恢复文件 + 截断对话） */
  rewindSession: (input: RewindSessionInput) => Promise<RewindSessionResult>

  /** 发送 Agent 消息 */
  sendAgentMessage: (input: AgentSendInput) => Promise<void>

  /** 中止 Agent 执行 */
  stopAgent: (sessionId: string) => Promise<void>

  // ===== Agent 队列消息 =====

  /** 主进程原子决定立即注入或等待当前 run 结束后发送。 */
  submitOrEnqueueAgentMessage: (input: AgentSubmitOrEnqueueInput) => Promise<AgentSubmitOrEnqueueResult>
  cancelAgentQueuedMessage: (input: AgentQueuedMessageControlInput) => Promise<boolean>
  moveAgentQueuedMessage: (input: AgentMoveQueuedMessageInput) => Promise<boolean>
  onAgentQueuedMessageStatus: (callback: (status: AgentQueuedMessageStatus) => void) => () => void
  /** 获取主进程持有的 deferred queue 快照；用于 renderer 重载恢复队列 UI。 */
  getQueuedAgentMessages: (sessionId: string) => Promise<AgentQueuedMessageSnapshot[]>

  // ===== Agent 工作区管理相关 =====

  /** 获取 Agent 工作区列表 */
  listAgentWorkspaces: () => Promise<AgentWorkspace[]>

  /** 创建项目及其首个 Agent 会话 */
  createAgentProject: (input: CreateAgentWorkspaceInput, channelId?: string, modelId?: string) => Promise<CreateAgentProjectResult>

  /** 更新 Agent 工作区 */
  updateAgentWorkspace: (id: string, updates: { name: string }) => Promise<AgentWorkspace>

  /** 将本地项目关联到一个已存在的目录，保留项目和会话。 */
  relinkAgentWorkspaceProjectRoot: (id: string, projectRootPath: string) => Promise<AgentWorkspace>

  /** 在丢失的本地项目原路径新建空目录。 */
  restoreAgentWorkspaceProjectRoot: (id: string) => Promise<AgentWorkspace>

  // ===== SSH 远端项目 =====
  listSshConfigHosts: () => Promise<SshConfigHostEntry[]>
  testSshConnection: (input: SshTestConnectionInput) => Promise<SshTestConnectionResult>
  listSshRemoteDir: (input: SshListDirInput) => Promise<SshListDirResult>
  createSshRemoteDir: (input: SshCreateDirInput) => Promise<string>
  readSshRemoteFile: (input: SshReadFileInput) => Promise<string>
  writeSshRemoteFile: (input: SshWriteFileInput) => Promise<void>
  getSshRuntimeStatus: (target: SshProjectTarget) => Promise<SshRuntimeStatus>
  listSshBgJobs: (target: SshProjectTarget) => Promise<SshBgJobSummary[]>
  getSshBgLogs: (input: { target: SshProjectTarget; jobId: string; offset?: number; tailLines?: number; maxBytes?: number }) => Promise<SshBgLogsPayload>
  stopSshBgJob: (input: { target: SshProjectTarget; jobId: string; force?: boolean }) => Promise<SshBgJobSummary>
  listSshPortForwards: (target?: SshProjectTarget) => Promise<SshPortForwardRecord[]>

  // ===== 外部控制 / 会话级 API =====
  getExternalApiStatus: () => Promise<ExternalApiServerStatus>
  updateExternalApiConfig: (input: UpdateExternalApiConfigInput) => Promise<ExternalApiServerStatus>
  listSessionApiTokens: (sessionId: string) => Promise<SessionApiTokenSummary[]>
  listAllSessionApiTokens: () => Promise<SessionApiTokenSummary[]>
  createSessionApiToken: (input: CreateSessionApiTokenInput) => Promise<CreateSessionApiTokenResult>
  revokeSessionApiToken: (tokenId: string) => Promise<boolean>
  startSshPortForward: (input: SshPortForwardStartInput) => Promise<SshPortForwardRecord>
  stopSshPortForward: (id: string) => Promise<boolean>

  /** 删除 Agent 工作区 */
  deleteAgentWorkspace: (id: string) => Promise<void>

  /** 重排工作区顺序 */
  reorderAgentWorkspaces: (orderedIds: string[]) => Promise<AgentWorkspace[]>

  // ===== 管家（Steward） =====

  /** 读取管家配置 */
  getStewardConfig: () => Promise<StewardConfig>

  /** 启用管家并返回首个会话 */
  enableSteward: (channelId?: string, modelId?: string) => Promise<StewardEnableResult>

  /** 更新管辖范围、验收策略与远程边界 */
  updateStewardConfig: (input: StewardUpdateConfigInput) => Promise<StewardConfig>

  /** 项目或会话归属变化 */
  onStewardProjectsChanged: (callback: () => void) => () => void

  /** 读取管家中继列表（脱敏 DTO）；originSessionId 必须是管家会话。 */
  listStewardRelays: (originSessionId: string, filter?: StewardRelayListFilter) => Promise<StewardRelayDto[]>

  /** 取消运行中的转发任务（脱敏 DTO）；originSessionId 必须是智能会话。 */
  cancelStewardRelay: (originSessionId: string, relayId: string, reason?: string) => Promise<StewardRelayDto>

  /** 中继状态变化通知 */
  onStewardRelaysChanged: (callback: () => void) => () => void

  /** 中继进入终态（completed / failed）时的脱敏推送，供桌面端即时提醒 */
  onStewardRelaySettled: (callback: (relay: StewardRelayDto) => void) => () => void

  /** 智能会话派出 Worker 的独立系统消息推送 */
  onStewardWorkerMessage: (callback: (event: StewardWorkerMessageEvent) => void) => () => void

  // ===== 工作区能力（MCP + Skill） =====

  /** 获取工作区能力摘要 */
  getWorkspaceCapabilities: (workspaceSlug: string) => Promise<WorkspaceCapabilities>

  /** 获取工作区 MCP 配置 */
  getWorkspaceMcpConfig: (workspaceSlug: string) => Promise<WorkspaceMcpConfig>

  /** 保存工作区 MCP 配置；显式关闭的条目会取消进行中的验证。 */
  saveWorkspaceMcpConfig: (workspaceSlug: string, config: WorkspaceMcpConfig, options?: import('@proma/shared').SaveWorkspaceMcpConfigOptions) => Promise<void>

  /** 原子删除单个 MCP，保留其他条目的当前状态。 */
  deleteWorkspaceMcp: (workspaceSlug: string, name: string) => Promise<WorkspaceMcpConfig>

  /** 原子切换 MCP 启用状态，并在启用时条件持久化验证结果。 */
  setMcpEnabledAndValidate: (workspaceSlug: string, name: string, enabled: boolean) => Promise<import('@proma/shared').McpConnectionMutationResult>

  /** 原子新增 MCP，并在初始启用时条件持久化验证结果。 */
  installMcpAndValidate: (workspaceSlug: string, name: string, entry: import('@proma/shared').McpServerEntry) => Promise<import('@proma/shared').McpInstallMutationResult>
  startMcpOAuth: (input: import('@proma/shared').StartMcpOAuthInput) => Promise<import('@proma/shared').McpOAuthStartResult>
  /** 将 OAuth client secret 加密保存到系统 Keychain；不会回传给渲染器或 Agent。 */
  saveMcpOAuthClientSecret: (input: import('@proma/shared').SaveMcpOAuthClientSecretInput) => Promise<void>

  /** 将静态 MCP API Key / Token 加密保存到系统 Keychain。 */
  saveMcpApiKey: (input: import('@proma/shared').SaveMcpApiKeyInput) => Promise<void>

  /** 删除工作区 MCP 对应的系统安全凭据；不返回任何认证值。 */
  deleteMcpCredential: (workspaceSlug: string, serverName: string) => Promise<void>

  /** 查询本机 CLI 集成状态；不返回任何认证值。 */
  getCliIntegrationStatuses: (workspaceSlug: string) => Promise<import('@proma/shared').CliIntegrationStatus[]>

  /** 仅切换 Proma 对工作区 CLI 集成的使用权限；绝不登出或撤销第三方授权。 */
  setCliIntegrationEnabled: (workspaceSlug: string, id: string, enabled: boolean) => Promise<import('@proma/shared').CliIntegrationStatus[]>

  /** 测试 MCP 服务器连接 */
  testMcpServer: (workspaceSlug: string, name: string, entry: import('@proma/shared').McpServerEntry) => Promise<{ success: boolean; message: string }>

  /** 获取工作区 Skill 列表（含活跃和不活跃） */
  getWorkspaceSkills: (workspaceSlug: string) => Promise<SkillMeta[]>
  /** 工作区 Skill 使用记录：slug → 最后使用时间与次数 */
  getSkillUsage: (workspaceSlug: string) => Promise<Record<string, { lastUsedAt: number; useCount: number }>>
  /** 全局快捷键要求打开清单快速捕获 */
  onOpenPlanningQuickCapture: (callback: () => void) => () => void
  /** 会话交付物（Present 登记的最终产物） */
  listSessionArtifacts: (sessionId: string) => Promise<SessionArtifact[]>
  removeSessionArtifact: (sessionId: string, path: string) => Promise<SessionArtifact[]>

  /** 获取工作区 Skills 目录绝对路径 */
  getWorkspaceSkillsDir: (workspaceSlug: string) => Promise<string>

  /** 用系统文件管理器打开指定 Skill 的实际目录 */
  openWorkspaceSkillFolder: (workspaceSlug: string, skillSlug: string) => Promise<void>

  /** 删除工作区 Skill */
  deleteWorkspaceSkill: (workspaceSlug: string, skillSlug: string) => Promise<void>

  /** 切换工作区 Skill 启用/禁用 */
  toggleWorkspaceSkill: (workspaceSlug: string, skillSlug: string, enabled: boolean) => Promise<void>

  /** 获取其他工作区的 Skill 列表 */
  getOtherWorkspaceSkills: (currentSlug: string) => Promise<OtherWorkspaceSkillsGroup[]>

  /** 将 Proma 内置 Skill 复制为当前工作区的可编辑副本（fork） */
  forkDefaultSkill: (workspaceSlug: string, skillSlug: string) => Promise<SkillMeta>

  /** 从其他工作区批量导入多个 Skill */
  batchImportSkillsFromWorkspaces: (targetSlug: string, selections: import('@proma/shared').BulkImportWorkspaceSelection[]) => Promise<import('@proma/shared').BulkImportSkillsResult>

  /** 从源工作区同步更新已导入的 Skill */
  updateSkillFromSource: (targetSlug: string, skillSlug: string) => Promise<SkillMeta>

  /** 读取 SKILL.md 全文内容 */
  readSkillContent: (workspaceSlug: string, skillSlug: string) => Promise<string>

  /** 写入 SKILL.md 全文内容 */
  writeSkillContent: (workspaceSlug: string, skillSlug: string, content: string) => Promise<void>

  /** 列出 Skill 目录下的子文件树（不含 SKILL.md） */
  listSkillFiles: (workspaceSlug: string, skillSlug: string) => Promise<import('@proma/shared').SkillFileNode[]>

  /** 读取 Skill 目录下的子文件内容 */
  readSkillFile: (workspaceSlug: string, skillSlug: string, relativePath: string) => Promise<import('@proma/shared').SkillFileContent>

  /** 写入 Skill 目录下的子文件内容（文本） */
  writeSkillFile: (workspaceSlug: string, skillSlug: string, relativePath: string, content: string) => Promise<void>

  /** 在 Skill 目录下创建文件或目录 */
  createSkillEntry: (workspaceSlug: string, skillSlug: string, relativePath: string, type: 'file' | 'directory') => Promise<void>

  /** 删除 Skill 目录下的文件或目录 */
  deleteSkillEntry: (workspaceSlug: string, skillSlug: string, relativePath: string) => Promise<void>

  /** 重命名/移动 Skill 目录下的文件或目录 */
  renameSkillEntry: (workspaceSlug: string, skillSlug: string, fromRelative: string, toRelative: string) => Promise<void>

  /** 获取工作区记忆摘要 */
  getWorkspaceMemorySummary: (workspaceSlug: string) => Promise<WorkspaceMemorySummary>

  /** 读取工作区 AGENTS.md */
  readWorkspaceAgentsMd: (workspaceSlug: string) => Promise<import('@proma/shared').SkillFileContent>

  /** 写入工作区 AGENTS.md */
  writeWorkspaceAgentsMd: (workspaceSlug: string, content: string, expectedContent?: string) => Promise<void>

  /** 列出工作区长期记忆文件树 */
  listWorkspaceAutoMemoryFiles: (workspaceSlug: string) => Promise<import('@proma/shared').SkillFileNode[]>

  /** 读取工作区长期记忆文件 */
  readWorkspaceAutoMemoryFile: (workspaceSlug: string, relativePath: string) => Promise<import('@proma/shared').SkillFileContent>

  /** 写入工作区长期记忆文件 */
  writeWorkspaceAutoMemoryFile: (workspaceSlug: string, relativePath: string, content: string, expectedContent?: string) => Promise<void>

  /** 仅在当前 Memory 页面存活时订阅当前 workspace 的 memory/ 文件变化。 */
  subscribeWorkspaceMemoryChanges: (
    workspaceSlug: string,
    callback: (change: import('@proma/shared').WorkspaceMemoryFileChange) => void,
  ) => () => void

  /** renderer 报告当前可见的 Agent 会话，用于提升其流式更新频率。 */
  setVisibleAgentStreamSession: (sessionId: string | null) => Promise<void>

  /** renderer 报告嵌入视图（右侧面板等）当前可见的 Agent 会话。 */
  setVisibleAgentStreamEmbeddedSessions: (sessionIds: string[]) => Promise<void>

  /** 订阅 Agent 流式事件（返回清理函数） */
  onAgentStreamEvent: (callback: (event: AgentStreamEvent) => void) => () => void

  /** 订阅 Agent 流式完成事件 */
  onAgentStreamComplete: (callback: (data: AgentStreamCompletePayload) => void) => () => void

  /** 订阅 Agent 流式错误事件 */
  onAgentStreamError: (callback: (data: AgentStreamErrorPayload) => void) => () => void

  /** 订阅 Agent 标题自动更新事件 */
  onAgentTitleUpdated: (callback: (data: { sessionId: string; title: string }) => void) => () => void
  /** 订阅 Agent 主动更新活动 Worktree 的事件 */
  onAgentActiveWorktreeUpdated: (callback: (session: AgentSessionMeta) => void) => () => void

  // ===== AskUserQuestion 交互式问答 =====

  /** 响应 AskUser 请求 */
  respondAskUser: (response: AskUserResponse) => Promise<void>

  // ===== Agent 附件 =====

  /** 保存文件到 Agent session 工作目录 */
  saveFilesToAgentSession: (input: AgentSaveFilesInput) => Promise<AgentSavedFile[]>

  /** 保存文件到工作区文件目录 */
  saveFilesToWorkspaceFiles: (input: AgentSaveWorkspaceFilesInput) => Promise<AgentSavedFile[]>

  /** 获取工作区文件目录路径 */
  getWorkspaceFilesPath: (workspaceSlug: string) => Promise<string>

  /** 打开文件夹选择对话框 */
  openFolderDialog: () => Promise<{ path: string; name: string } | null>

  /** 打开支持文件与文件夹混合选择的 Composer 对话框 */
  openFileOrFolderDialog: () => Promise<FileOrFolderDialogResult>

  /** 附加外部目录到 Agent 会话 */
  attachDirectory: (input: AgentAttachDirectoryInput) => Promise<string[]>

  /** 移除会话的附加目录 */
  detachDirectory: (input: AgentAttachDirectoryInput) => Promise<string[]>

  /** 附加外部文件到 Agent 会话 */
  attachFile: (input: AgentAttachFileInput) => Promise<string[]>

  /** 移除会话的附加文件 */
  detachFile: (input: AgentAttachFileInput) => Promise<string[]>

  /** 附加外部目录到工作区（所有会话可访问） */
  attachWorkspaceDirectory: (input: WorkspaceAttachDirectoryInput) => Promise<string[]>

  /** 移除工作区的附加目录 */
  detachWorkspaceDirectory: (input: WorkspaceAttachDirectoryInput) => Promise<string[]>

  /** 附加外部文件到工作区（所有会话可访问） */
  attachWorkspaceFile: (input: WorkspaceAttachFileInput) => Promise<string[]>

  /** 移除工作区的附加文件 */
  detachWorkspaceFile: (input: WorkspaceAttachFileInput) => Promise<string[]>

  /** 获取工作区附加目录列表 */
  getWorkspaceDirectories: (workspaceSlug: string) => Promise<string[]>

  /** 获取工作区附加文件列表 */
  getWorkspaceAttachedFiles: (workspaceSlug: string) => Promise<string[]>
  /** 获取工作区 worktree 仓库配置列表 */
  getWorktreeRepos: (workspaceSlug: string) => Promise<import('@proma/shared').WorkspaceWorktreeRepo[]>

  // ===== Agent 文件系统操作 =====

  /** 获取 session 工作路径 */
  getAgentSessionPath: (workspaceId: string, sessionId: string) => Promise<string | null>

  /** 列出目录内容 */
  listDirectory: (dirPath: string, access?: import('@proma/shared').FileAccessOptions) => Promise<FileEntry[]>

  /** 删除文件/目录 */
  deleteFile: (filePath: string, access?: import('@proma/shared').FileAccessOptions) => Promise<void>

  /** 用系统默认应用打开文件 */
  openFile: (filePath: string, access?: import('@proma/shared').FileAccessOptions) => Promise<void>

  /** 将剪贴板文本写入临时预览文件并返回绝对路径 */
  writeClipboardPreview: (filename: string, content: string) => Promise<string>

  /** 用系统默认应用打开任意文件（无工作区限制） */
  systemOpenFile: (filePath: string, appName?: string, access?: import('@proma/shared').FileAccessOptions) => Promise<void>

  /** 查询本机为该文件类型注册的默认打开应用（含图标 dataURL） */
  getDefaultAppForFile: (filePath: string, access?: import('@proma/shared').FileAccessOptions) => Promise<import('@proma/shared').DefaultAppInfo | null>

  /** 在系统文件管理器中显示文件 */
  showInFolder: (filePath: string, access?: import('@proma/shared').FileAccessOptions) => Promise<void>

  /** 使用系统终端打开文件夹 */
  openFolderInTerminal: (folderPath: string, access?: import('@proma/shared').FileAccessOptions) => Promise<void>

  /** 在系统文件管理器中显示文件（无工作区限制，支持候选基础目录） */
  showItemInFolder: (filePath: string, candidateBasePaths?: string[]) => Promise<boolean>

  /** 解析文件路径并读取内容（供内联预览使用） */
  resolveAndReadFile: (filePath: string, access?: import('@proma/shared').FileAccessOptions) => Promise<import('@proma/shared').FilePreviewReadResult | null>

  /** 批量检查文件是否仍存在（用于清理已删除的会话文件变更记录） */
  filterExistingFilePaths: (filePaths: string[], access?: import('@proma/shared').FileAccessOptions) => Promise<string[]>

  /** 写入文本文件（供 Markdown 内联编辑使用） */
  writeTextFile: (filePath: string, content: string, access?: import('@proma/shared').FileAccessOptions) => Promise<boolean>

  // 仅解析文件路径（供 PDF/图片等用 proma-file:// 加载）
  resolveFilePath: (filePath: string, access?: import('@proma/shared').FileAccessOptions) => Promise<(import('@proma/shared').ResolvedFileUrl & { resolvedPath?: string }) | null>

  /** 解析当前 Markdown 同目录内的相对媒体文件（仅供 LiveMarkdown 图片使用） */
  resolveMarkdownMedia: (markdownFilePath: string, src: string, access?: import('@proma/shared').FileAccessOptions) => Promise<import('@proma/shared').ResolvedFileUrl | null>

  /** 解析 HTML 预览路径，并授权加载同目录的相对资源 */
  resolveHtmlPreviewPath: (filePath: string, access?: import('@proma/shared').FileAccessOptions) => Promise<import('@proma/shared').ResolvedFileUrl | null>

  /** 为内联 PDF 预览生成临时 HTML 文件，返回文件路径 */
  preparePdfPreview: (filePath: string, access?: import('@proma/shared').FileAccessOptions) => Promise<{ tmpHtmlUrl: string } | null>

  /** 读取文件为 base64（带路径校验，供内联图片预览等） */
  readBinaryBase64: (filePath: string, access?: import('@proma/shared').FileAccessOptions, maxSize?: number) => Promise<string | null>

  /** Office 文件转高保真 HTML（内联预览） */
  officeToHtml: (filePath: string, access?: import('@proma/shared').FileAccessOptions) => Promise<import('@proma/shared').OfficePreviewResult | null>

  /** 重命名文件/目录 */
  renameFile: (filePath: string, newName: string, access?: import('@proma/shared').FileAccessOptions) => Promise<void>

  /** 移动文件/目录到目标目录 */
  moveFile: (filePath: string, targetDir: string, access?: import('@proma/shared').FileAccessOptions) => Promise<void>

  /** 列出附加目录内容 */
  listAttachedDirectory: (dirPath: string, access?: import('@proma/shared').FileAccessOptions) => Promise<FileEntry[]>

  /** 在文件管理器中显示附加目录文件 */
  showAttachedInFolder: (filePath: string, access?: import('@proma/shared').FileAccessOptions) => Promise<void>

  /** 重命名附加目录文件/目录（无工作区路径限制） */
  renameAttachedFile: (filePath: string, newName: string, access?: import('@proma/shared').FileAccessOptions) => Promise<void>

  /** 移动附加目录文件/目录（无工作区路径限制） */
  moveAttachedFile: (filePath: string, targetDir: string, access?: import('@proma/shared').FileAccessOptions) => Promise<void>

  /** 检查路径类型（文件 or 目录），用于拖拽检测 */
  checkPathsType: (paths: string[]) => Promise<{ directories: string[]; files: string[] }>

  /** 获取拖拽文件的本地路径（替代已废弃的 File.path） */
  getPathForFile: (file: File) => string

  /** 搜索工作区文件（用于 @ 引用，支持附加目录） */
  searchWorkspaceFiles: (rootPath: string, query: string, limit?: number, additionalPaths?: string[], sessionPaths?: string[]) => Promise<FileSearchResult>

  /** 搜索工作区文件内容（Grep 模式，返回 file:line:snippet） */
  searchWorkspaceFileContent: (rootPath: string, query: string, limit?: number, additionalPaths?: string[], sessionPaths?: string[]) => Promise<FileContentSearchResult>

  /** 查询工作区文件索引缓存状态（只读诊断） */
  getWorkspaceFileIndexCacheStatus: () => Promise<WorkspaceFileIndexCacheStatus>

  // ===== 人设管理 =====

  /** 获取人设配置 */
  getPersonaConfig: () => Promise<PersonaConfig>

  /** 创建人设 */
  createPersona: (input: PersonaCreateInput) => Promise<Persona>

  /** 更新人设 */
  updatePersona: (id: string, input: PersonaUpdateInput) => Promise<Persona>

  /** 删除人设 */
  deletePersona: (id: string) => Promise<void>

  /** 设置默认人设 */
  setDefaultPersona: (id: string | null) => Promise<void>

  /** 从 Markdown 文件导入人设 */
  importPersonaMarkdown: () => Promise<PersonaImportResult>

  /** 导出人设为 Markdown 文件 */
  exportPersonaMarkdown: (id: string) => Promise<PersonaExportResult>

  /** 获取 Proma 默认系统提示词只读预览（设置页用，中性上下文） */
  getDefaultSystemPrompt: () => Promise<string>

  // ===== 自动更新 =====

  /** 更新 API */
  updater?: {
    checkForUpdates: () => Promise<void>
    getStatus: () => Promise<{
      status: 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'not-available' | 'error'
      version?: string
      releaseNotes?: string
      progress?: { percent: number; transferred: number; total: number; bytesPerSecond: number }
      error?: string
      installScheduled?: boolean
    }>
    onStatusChanged: (callback: (status: {
      status: 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'not-available' | 'error'
      version?: string
      releaseNotes?: string
      progress?: { percent: number; transferred: number; total: number; bytesPerSecond: number }
      error?: string
      installScheduled?: boolean
    }) => void) => () => void
    /** 在所有运行中的 Agent 结束后重启并安装更新 */
    installWhenIdle: () => Promise<boolean>
    /** 取消尚未执行的空闲安装请求 */
    cancelIdleInstall: () => Promise<void>
  }

  listReleases: (options?: GitHubReleaseListOptions) => Promise<GitHubRelease[]>
  getReleaseByTag: (tag: string) => Promise<GitHubRelease | null>

  /** 工作区能力变化通知 */
  onCapabilitiesChanged: (callback: () => void) => () => void
  /** 工作区文件变化通知；可选携带 debounce 窗口内的实际变化绝对路径 */
  onWorkspaceFilesChanged: (callback: (changedPaths?: string[]) => void) => () => void

  // ===== 飞书集成 =====

  /** 获取飞书配置 */
  getFeishuConfig: () => Promise<FeishuConfig>
  /** 获取解密后的 App Secret */
  getDecryptedFeishuSecret: () => Promise<string>
  /** 测试飞书连接 */
  testFeishuConnection: (appId: string, appSecret: string, domain?: import('@proma/shared').FeishuDomain) => Promise<FeishuTestResult>
  /** 获取飞书 Bridge 状态 */
  getFeishuStatus: () => Promise<FeishuBridgeState>
  /** 获取绑定列表（包含已归档，调用方按视图过滤） */
  listFeishuBindings: () => Promise<FeishuChatBinding[]>
  /** 更新绑定（修改工作区/会话） */
  updateFeishuBinding: (input: FeishuUpdateBindingInput) => Promise<FeishuChatBinding | null>
  /** 移除绑定 */
  removeFeishuBinding: (chatId: string) => Promise<boolean>
  /** 上报用户在场状态 */
  reportFeishuPresence: (report: FeishuPresenceReport) => Promise<void>
  /** 订阅飞书 Bridge 状态变化 */
  onFeishuStatusChanged: (callback: (state: FeishuBridgeState) => void) => () => void

  // --- 多 Bot v2 API ---

  /** 获取多 Bot 配置 */
  getFeishuMultiConfig: () => Promise<import('@proma/shared').FeishuMultiBotConfig>
  /** 保存单个 Bot 配置 */
  saveFeishuBotConfig: (input: import('@proma/shared').FeishuBotConfigInput) => Promise<import('@proma/shared').FeishuBotConfig>
  /** 获取单个 Bot 解密后的 App Secret */
  getDecryptedFeishuBotSecret: (botId: string) => Promise<string>
  /** 删除 Bot */
  removeFeishuBot: (botId: string) => Promise<boolean>
  /** 启动单个 Bot */
  startFeishuBot: (botId: string) => Promise<void>
  /** 停止单个 Bot */
  stopFeishuBot: (botId: string) => Promise<void>
  /** 获取多 Bot 状态 */
  getFeishuMultiStatus: () => Promise<import('@proma/shared').FeishuMultiBridgeState>

  // --- 扫码注册 ---

  /** 启动扫码注册流程，等待用户扫码 + 飞书确认后返回 App ID/Secret */
  registerFeishuApp: () => Promise<import('@proma/shared').FeishuRegisterAppResult>
  /** 取消正在进行的扫码注册流程 */
  cancelFeishuRegistration: () => Promise<void>
  /** 监听二维码 URL 生成 */
  onFeishuRegisterQrcode: (callback: (payload: import('@proma/shared').FeishuRegisterAppQRCode) => void) => () => void
  /** 监听注册流程状态变化 */
  onFeishuRegisterStatus: (callback: (payload: import('@proma/shared').FeishuRegisterAppStatus) => void) => () => void

  // ===== 钉钉集成 =====

  /** 获取钉钉配置 */
  getDingTalkConfig: () => Promise<DingTalkConfig>
  /** 获取解密后的 Client Secret */
  getDecryptedDingTalkSecret: () => Promise<string>
  /** 测试钉钉连接 */
  testDingTalkConnection: (clientId: string, clientSecret: string) => Promise<DingTalkTestResult>
  /** 获取钉钉 Bridge 状态 */
  getDingTalkStatus: () => Promise<DingTalkBridgeState>
  /** 订阅钉钉 Bridge 状态变化 */
  onDingTalkStatusChanged: (callback: (state: DingTalkBridgeState) => void) => () => void

  // --- 钉钉多 Bot v2 API ---

  /** 获取多 Bot 配置 */
  getDingTalkMultiConfig: () => Promise<import('@proma/shared').DingTalkMultiBotConfig>
  /** 保存单个 Bot 配置 */
  saveDingTalkBotConfig: (input: import('@proma/shared').DingTalkBotConfigInput) => Promise<import('@proma/shared').DingTalkBotConfig>
  /** 获取单个 Bot 解密后的 Client Secret */
  getDecryptedDingTalkBotSecret: (botId: string) => Promise<string>
  /** 删除 Bot */
  removeDingTalkBot: (botId: string) => Promise<boolean>
  /** 启动单个 Bot */
  startDingTalkBot: (botId: string) => Promise<void>
  /** 停止单个 Bot */
  stopDingTalkBot: (botId: string) => Promise<void>
  /** 获取多 Bot 状态 */
  getDingTalkMultiStatus: () => Promise<import('@proma/shared').DingTalkMultiBridgeState>

  // ===== Slack 集成 =====

  getSlackConfig: () => Promise<import('@proma/shared').SlackSettingsConfig>
  saveSlackBotConfig: (input: import('@proma/shared').SlackBotConfigInput) => Promise<import('@proma/shared').SlackBotSettingsConfig>
  removeSlackBot: (botId: string) => Promise<boolean>
  getSlackManifest: (options?: { botName?: string }) => Promise<import('@proma/shared').SlackAppManifestResult>
  testSlackConnection: (botToken: string) => Promise<import('@proma/shared').SlackTestResult>
  startSlackBot: (botId: string) => Promise<void>
  stopSlackBot: (botId: string) => Promise<void>
  getSlackStatus: () => Promise<import('@proma/shared').SlackMultiBridgeState>
  onSlackStatusChanged: (callback: (state: import('@proma/shared').SlackBotBridgeState) => void) => () => void

  // ===== 微信集成 =====

  /** 获取微信配置 */
  getWeChatConfig: () => Promise<WeChatConfig>
  /** 开始扫码登录 */
  startWeChatLogin: () => Promise<void>
  /** 登出微信 */
  logoutWeChat: () => Promise<void>
  /** 启动微信 Bridge（用已有凭证） */
  startWeChatBridge: () => Promise<void>
  /** 停止微信 Bridge */
  stopWeChatBridge: () => Promise<void>
  /** 获取微信 Bridge 状态 */
  getWeChatStatus: () => Promise<WeChatBridgeState>
  /** 订阅微信 Bridge 状态变化 */
  onWeChatStatusChanged: (callback: (state: WeChatBridgeState) => void) => () => void

  /** 订阅菜单关闭标签页事件（Cmd+W 被菜单拦截后转发） */
  onMenuCloseTab: (callback: () => void) => () => void

  // ===== 快速任务窗口 =====

  /** 提交快速任务 */
  submitQuickTask: (input: QuickTaskSubmitInput) => Promise<void>
  /** 隐藏快速任务窗口 */
  hideQuickTask: () => Promise<void>
  /** 重新注册全局快捷键（设置变更后） */
  reregisterGlobalShortcuts: () => Promise<Record<string, boolean>>
  /** 获取全局快捷键当前是否已被系统成功注册 */
  getGlobalShortcutRegistrationStatus: () => Promise<Record<string, boolean>>
  /** 订阅快速任务窗口聚焦事件 */
  onQuickTaskFocus: (callback: () => void) => () => void
  /** 订阅快速任务打开会话事件（主窗口接收，由渲染进程负责创建会话） */
  onQuickTaskOpenSession: (callback: (data: QuickTaskOpenSessionData) => void) => () => void

  // ===== 联网搜索 =====

  /** 获取联网搜索设置（不含明文密钥，只暴露 hasApiKey 与脱敏后缀） */
  getWebSearchSettings: () => Promise<WebSearchSettingsView>
  /** 更新联网搜索设置 */
  updateWebSearchSettings: (updates: WebSearchSettingsUpdate) => Promise<WebSearchSettingsView>
  /** 一键测试搜索连通性（走完整降级链） */
  testWebSearchConnection: (query?: string) => Promise<WebSearchTestResult>

  // ===== 语音输入 =====

  /** 获取语音输入设置 */
  getVoiceDictationSettings: () => Promise<VoiceDictationSettings>
  /** 更新语音输入设置 */
  updateVoiceDictationSettings: (updates: VoiceDictationSettingsUpdate) => Promise<VoiceDictationSettings>
  /** 测试语音输入连接 */
  testVoiceDictationConnection: (updates?: VoiceDictationSettingsUpdate) => Promise<VoiceDictationTestResult>
  /** 唤起或停止语音输入浮窗；返回主进程是否真的执行了本次切换 */
  toggleVoiceDictation: (input?: VoiceDictationToggleInput) => Promise<boolean>
  /** 开始语音输入会话 */
  startVoiceDictation: (input: VoiceDictationStartInput) => Promise<void>
  /** 发送语音音频分片 */
  sendVoiceDictationAudio: (input: VoiceDictationAudioChunkInput) => Promise<void>
  /** 上报实时麦克风音量，用于外部应用听写状态条。 */
  reportVoiceDictationVolume: (volume: number) => void
  /** 上报实时转写，用于外部应用听写状态条。 */
  reportVoiceDictationTranscript: (text: string) => void
  /** 停止语音输入会话 */
  stopVoiceDictation: (input: VoiceDictationStopInput) => Promise<void>
  /** 取消语音输入会话 */
  cancelVoiceDictation: (input: VoiceDictationStopInput) => Promise<void>
  /** 输出最终语音文本 */
  commitVoiceDictation: (input: VoiceDictationCommitInput) => Promise<VoiceDictationCommitResult>
  /** 更新 Proma 输入框中的临时识别文本 */
  previewVoiceDictation: (input: VoiceDictationPreviewInput) => Promise<void>
  /** 隐藏语音输入窗口 */
  hideVoiceDictation: () => Promise<void>
  /** 调整语音输入窗口高度 */
  resizeVoiceDictation: (input: VoiceDictationResizeInput) => Promise<void>
  /** 订阅语音输入窗口显示事件 */
  onVoiceDictationShown: (callback: (event: VoiceDictationShownEvent) => void) => () => void
  /** 订阅语音输入停止请求事件 */
  onVoiceDictationToggleStop: (callback: () => void) => () => void
  /** 订阅语音输入转写事件 */
  onVoiceDictationTranscript: (callback: (event: VoiceDictationTranscriptEvent) => void) => () => void
  /** 订阅语音输入状态事件 */
  onVoiceDictationState: (callback: (event: VoiceDictationStateEvent) => void) => () => void
  /** 订阅外部应用的听写状态条事件 */
  onVoiceDictationIndicatorState: (callback: (event: VoiceDictationIndicatorEvent) => void) => () => void
  /** 订阅主窗口插入语音文本事件 */
  onVoiceDictationInsertText: (callback: (data: VoiceDictationTextEvent) => void) => () => void
  /** 确认最终语音文本是否已被当前输入目标消费。 */
  acknowledgeVoiceDictationTextDelivery: (input: VoiceDictationTextDeliveryInput) => void
  /** 订阅主窗口临时识别文本更新事件 */
  onVoiceDictationPreviewText: (callback: (data: VoiceDictationTextEvent) => void) => () => void
  /** 订阅主窗口撤销临时识别文本事件 */
  onVoiceDictationClearPreviewText: (callback: (data: Pick<VoiceDictationTextEvent, 'sessionId' | 'targetInputId'>) => void) => () => void

  /** 检查麦克风权限状态 */
  checkMicrophonePermission: () => Promise<MicPermissionResult>
  /** 请求麦克风权限（仅 macOS 有效） */
  requestMicrophonePermission: () => Promise<MicPermissionResult>

  // ===== 菜单栏 =====

  /** 订阅菜单栏打开 Agent 会话事件 */
  onTrayOpenAgentSession: (callback: (data: TrayOpenAgentSessionData) => void) => () => void
  /** 订阅菜单栏创建会话事件 */
  onTrayCreateSession: (callback: (data: TrayCreateSessionData) => void) => () => void

  // ===== 数据迁移 =====

  /** 在系统文件管理器中打开 Proma 数据文件夹 */
  openMigrationDataFolder: () => Promise<void>

  // ===== 存储管理 =====

  /** 获取各目录存储统计 */
  getStorageStats: () => Promise<unknown>
  /** 清理临时文件（快速） */
  cleanupTempStorage: () => Promise<unknown>

  // ===== 孤儿数据清理 =====

  storage: {
    /** 扫描过期孤儿数据（只预览，不删除） */
    scanOrphans: (days: number) => Promise<OrphanScanResult>
    /** 删除最近一次预览中确认过的过期孤儿数据 */
    cleanupOrphans: (days: number) => Promise<StorageCleanupResult>
  }

  // ===== 数据目录迁移 =====

  dataRoot: {
    /** 当前/默认数据根、旧数据与运行中会话信息 */
    getInfo: () => Promise<DataRootInfo>
    /** 迁移前检查目标目录 */
    preflight: (target: string) => Promise<DataMigrationPreflightResult>
    /** 复制 → 校验 → 写指针（重启后生效） */
    migrate: (target: string) => Promise<DataMigrationResult>
    /** 删除默认数据根下的旧数据 */
    deleteOld: () => Promise<StorageCleanupResult>
    /** 删除指针文件，回滚到默认数据根 */
    rollback: () => Promise<DataRootRollbackResult>
    /** 重启应用使迁移生效 */
    restart: () => Promise<void>
    /** 选择新的数据目录 */
    selectDirectory: () => Promise<string | null>
    /** 订阅迁移进度；返回取消订阅函数 */
    onProgress: (callback: (progress: DataMigrationProgress) => void) => () => void
  }

  // ===== 定时任务（Automation）=====
  /** 获取全部定时任务 */
  listAutomations: () => Promise<Automation[]>
  /** 创建定时任务 */
  createAutomation: (input: CreateAutomationInput) => Promise<Automation>
  /** 更新定时任务 */
  updateAutomation: (input: UpdateAutomationInput) => Promise<Automation | undefined>
  /** 删除定时任务 */
  deleteAutomation: (id: string) => Promise<boolean>
  /** 切换启用/暂停 */
  toggleAutomation: (id: string, active: boolean) => Promise<Automation | undefined>
  /** 立即运行一次 */
  runAutomationNow: (id: string) => Promise<void>
  /** 订阅任务列表变更事件 */
  onAutomationChanged: (callback: () => void) => () => void

  // ===== 任务 / 日程（Planning）=====
  listTodos: (query?: TodoListQuery) => Promise<Todo[]>
  createTodo: (input: CreateTodoInput) => Promise<Todo>
  /** 在主进程原子地关联项目并创建 Todo 的 Agent 会话。 */
  startTodoAgent: (input: StartTodoAgentInput) => Promise<StartTodoAgentResult>
  updateTodo: (input: UpdateTodoInput) => Promise<Todo | undefined>
  deleteTodo: (id: string) => Promise<boolean>
  listCalendarEvents: (query?: CalendarEventListQuery) => Promise<CalendarEvent[]>
  createCalendarEvent: (input: CreateCalendarEventInput) => Promise<CalendarEvent>
  updateCalendarEvent: (input: UpdateCalendarEventInput) => Promise<CalendarEvent | undefined>
  deleteCalendarEvent: (id: string) => Promise<boolean>
  listPlanningGroups: (scope: PlanningGroupScope) => Promise<PlanningGroup[]>
  createPlanningGroup: (input: CreatePlanningGroupInput) => Promise<PlanningGroup>
  updatePlanningGroup: (input: UpdatePlanningGroupInput) => Promise<PlanningGroup | undefined>
  deletePlanningGroup: (scope: PlanningGroupScope, id: string) => Promise<boolean>
  listPlanningTags: () => Promise<PlanningTag[]>
  listActivePlanningReminders: () => Promise<ActivePlanningReminder[]>
  acknowledgePlanningReminder: (id: string) => Promise<PlanningReminder | undefined>
  snoozePlanningReminder: (input: SnoozePlanningReminderInput) => Promise<PlanningReminder | undefined>
  onPlanningRemindersDue: (callback: (reminders: ActivePlanningReminder[]) => void) => () => void
  onPlanningChanged: (callback: (change: PlanningChange) => void) => () => void
  onPlanningAgentOperation: (callback: (operation: PlanningAgentOperation) => void) => () => void
  /** macOS EventKit 同步设置；非 macOS 返回 unsupported 或空集合。 */
  getPlanningNativeSyncStatus: () => Promise<PlanningNativeSyncStatus>
  requestPlanningNativeSyncAccess: (entity: PlanningNativeSyncEntity) => Promise<PlanningNativeSyncPermissionResult>
  openPlanningNativeSyncPrivacySettings: (entity: PlanningNativeSyncEntity) => Promise<void>
  listPlanningNativeSyncTargets: (entity: PlanningNativeSyncEntity) => Promise<PlanningNativeSyncTarget[]>
  listPlanningNativeConnectionTargets: (entity: PlanningNativeSyncEntity) => Promise<PlanningNativeSyncTarget[]>
  listPlanningNativeConnections: (entity?: PlanningNativeSyncEntity) => Promise<PlanningNativeConnection[]>
  connectPlanningNativeConnection: (input: ConnectPlanningNativeConnectionInput) => Promise<PlanningNativeConnection>
  disconnectPlanningNativeConnection: (id: string) => Promise<boolean>
  listPlanningNativeSyncConflicts: () => Promise<PlanningNativeSyncConflict[]>
  resolvePlanningNativeSyncConflict: (input: ResolvePlanningNativeSyncConflictInput) => Promise<boolean>
  listPlanningSyncProfiles: () => Promise<PlanningSyncProfile[]>
  savePlanningSyncProfile: (input: SavePlanningSyncProfileInput) => Promise<PlanningSyncProfile>

  // ===== 记忆维护（全局画像 + 项目记忆） =====

  getMemoryOverview: () => Promise<MemoryOverviewPayload>
  readMemoryTarget: (target: string, workspaceSlug?: string) => Promise<MemoryDocumentPayload>
  searchMemory: (query: string, workspaceSlug?: string, limit?: number) => Promise<MemorySearchResultItem[]>
  searchAllMemory: (query: string, limit?: number) => Promise<MemorySearchResultItem[]>
  listMemoryHistory: (target: string, workspaceSlug?: string, limit?: number) => Promise<MemoryRevisionItem[]>
  restoreMemoryRevision: (input: MemoryRestoreRevisionInput) => Promise<MemoryRestoreRevisionResult>
  deleteMemoryRevision: (input: MemoryDeleteRevisionInput) => Promise<void>
  updateMemoryTarget: (input: MemoryUpdateTargetInput) => Promise<MemoryUpdateTargetResult>
  deleteMemoryTarget: (input: MemoryDeleteTargetInput) => Promise<MemoryDeleteTargetResult>
  exportMemory: (scope: MemoryExportScope) => Promise<MemoryExportResult>
  pickMemoryImport: () => Promise<MemoryImportPickResult>
  importMemory: (input: MemoryImportApplyInput) => Promise<MemoryImportApplyResult>
  getWorkspaceMemorySettings: (workspaceSlug: string) => Promise<WorkspaceMemorySettings>
  updateWorkspaceMemorySettings: (input: UpdateWorkspaceMemorySettingsInput) => Promise<WorkspaceMemorySettings>
  getMemoryEmbeddingSettings: () => Promise<MemoryEmbeddingSettings>
  updateMemoryEmbeddingSettings: (input: MemoryEmbeddingSettingsPatch) => Promise<MemoryEmbeddingSettings>
  triggerMemoryDream: (input: MemoryDreamTriggerInput) => Promise<MemoryDreamTriggerResult>
  listMemoryDreamProposals: (workspaceSlug: string) => Promise<MemoryDreamProposal[]>
  applyMemoryDreamItems: (input: MemoryDreamApplyInput) => Promise<MemoryDreamApplyResult>
  dismissMemoryDreamProposal: (input: MemoryDreamDismissInput) => Promise<MemoryDreamProposal>
  onMemoryDreamUpdated: (callback: (event: MemoryDreamUpdatedEvent) => void) => () => void
  getTranscriptIndexStatus: (workspaceSlug?: string) => Promise<TranscriptIndexStatus>
  rebuildTranscriptIndex: (workspaceSlug?: string) => Promise<TranscriptIndexRebuildResult>
  clearTranscriptIndex: (workspaceSlug?: string) => Promise<TranscriptIndexStatus>
  getMemoryIndexStatus: () => Promise<MemoryIndexStatus>
  getProjectMapHealth: (workspaceSlug: string) => Promise<ProjectMapHealthSummary>
  listProjectMapProposals: (workspaceSlug: string) => Promise<ProjectMapProposal[]>
  generateProjectMapProposal: (input: ProjectMapProposalGenerateInput) => Promise<ProjectMapProposalGenerateResult>
  applyProjectMapProposal: (input: ProjectMapProposalApplyInput) => Promise<ProjectMapProposalApplyResult>
  dismissProjectMapProposal: (input: ProjectMapProposalDismissInput) => Promise<ProjectMapProposal>
  onProjectMapUpdated: (callback: (event: ProjectMapUpdatedEvent) => void) => () => void
  getMemoryMcpSetupInfo: () => Promise<MemoryMcpSetupInfo>
  getMemoryGraphHealth: (workspaceSlug: string) => Promise<MemoryGraphReconciliationReport>
  proposeMemoryGraphLinks: (workspaceSlug: string) => Promise<MemoryGraphProposeLinksResult>
}

/**
 * 实现 ElectronAPI 接口
 */
const electronAPI: ElectronAPI = {
  // 运行时
  getRuntimeStatus: () => {
    return ipcRenderer.invoke(IPC_CHANNELS.GET_RUNTIME_STATUS)
  },

  reinitRuntime: () => {
    return ipcRenderer.invoke(IPC_CHANNELS.REINIT_RUNTIME)
  },

  reportRendererDiagnostic: (report) => {
    ipcRenderer.send(DIAGNOSTICS_IPC_CHANNELS.REPORT_RENDERER_EVENT, report)
  },

  createTerminal: (input: TerminalCreateInput) => ipcRenderer.invoke(TERMINAL_IPC_CHANNELS.CREATE, input),
  writeTerminal: (input: TerminalInput) => ipcRenderer.invoke(TERMINAL_IPC_CHANNELS.INPUT, input),
  resizeTerminal: (input: TerminalResizeInput) => ipcRenderer.invoke(TERMINAL_IPC_CHANNELS.RESIZE, input),
  killTerminal: (terminalId: string) => ipcRenderer.invoke(TERMINAL_IPC_CHANNELS.KILL, terminalId),
  getTerminalSnapshot: (terminalId: string) => ipcRenderer.invoke(TERMINAL_IPC_CHANNELS.SNAPSHOT, terminalId),
  acknowledgeTerminalOutput: (input: TerminalOutputAck) => ipcRenderer.send(TERMINAL_IPC_CHANNELS.ACK_OUTPUT, input),
  onAgentTerminalOpen: (callback: (event: AgentTerminalOpenEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, event: AgentTerminalOpenEvent): void => callback(event)
    ipcRenderer.on(TERMINAL_IPC_CHANNELS.AGENT_OPEN, listener)
    return () => ipcRenderer.removeListener(TERMINAL_IPC_CHANNELS.AGENT_OPEN, listener)
  },
  onAgentTerminalClose: (callback: (event: AgentTerminalCloseEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, event: AgentTerminalCloseEvent): void => callback(event)
    ipcRenderer.on(TERMINAL_IPC_CHANNELS.AGENT_CLOSE, listener)
    return () => ipcRenderer.removeListener(TERMINAL_IPC_CHANNELS.AGENT_CLOSE, listener)
  },
  onTerminalOutput: (callback: (event: TerminalOutputEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, event: TerminalOutputEvent): void => callback(event)
    ipcRenderer.on(TERMINAL_IPC_CHANNELS.OUTPUT, listener)
    return () => ipcRenderer.removeListener(TERMINAL_IPC_CHANNELS.OUTPUT, listener)
  },
  onTerminalExit: (callback: (event: TerminalExitEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, event: TerminalExitEvent): void => callback(event)
    ipcRenderer.on(TERMINAL_IPC_CHANNELS.EXIT, listener)
    return () => ipcRenderer.removeListener(TERMINAL_IPC_CHANNELS.EXIT, listener)
  },

  getGitRepoStatus: (dirPath: string) => {
    return ipcRenderer.invoke(IPC_CHANNELS.GET_GIT_REPO_STATUS, dirPath)
  },

  getUnstagedChanges: (dirPath: string, sessionPath?: string, workspaceFilesPath?: string, extraPaths?: string[], sessionId?: string) => {
    return ipcRenderer.invoke(IPC_CHANNELS.GET_UNSTAGED_CHANGES, dirPath, sessionPath, workspaceFilesPath, extraPaths, sessionId)
  },

  invalidateGitDiffCache: (changedPath?: string) => {
    return ipcRenderer.invoke(IPC_CHANNELS.INVALIDATE_GIT_DIFF_CACHE, changedPath)
  },

  revertFile: (input: import('@proma/shared').RevertFileInput) => {
    return ipcRenderer.invoke(IPC_CHANNELS.REVERT_FILE, input)
  },

  getDiffContents: (input: import('@proma/shared').GetFileDiffInput) => {
    return ipcRenderer.invoke(IPC_CHANNELS.GET_DIFF_CONTENTS, input)
  },

  listWorktrees: (repoPath: string, sessionId: string) => {
    return ipcRenderer.invoke(IPC_CHANNELS.LIST_WORKTREES, repoPath, sessionId)
  },

  getWorktreeChanges: (worktreePath: string, baseBranch: string, sessionId: string) => {
    return ipcRenderer.invoke(IPC_CHANNELS.GET_WORKTREE_CHANGES, worktreePath, baseBranch, sessionId)
  },

  openAgentBrowser: (sessionId: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.OPEN_BROWSER, sessionId)
  },
  createAgentBrowserTab: (input: import('@proma/shared').BrowserCreateTabInput) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.CREATE_BROWSER_TAB, input),
  selectAgentBrowserTab: (input: import('@proma/shared').BrowserTabInput) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.SELECT_BROWSER_TAB, input),
  closeAgentBrowserTab: (input: import('@proma/shared').BrowserTabInput) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.CLOSE_BROWSER_TAB, input),
  getAgentBrowserState: (sessionId: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_BROWSER_STATE, sessionId)
  },
  setAgentBrowserLayout: (layout: import('@proma/shared').BrowserViewLayout) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.SET_BROWSER_LAYOUT, layout)
  },
  navigateAgentBrowser: (input: import('@proma/shared').BrowserNavigateInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.NAVIGATE_BROWSER, input)
  },
  goBackAgentBrowser: (sessionId: string) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.GO_BACK_BROWSER, sessionId),
  goForwardAgentBrowser: (sessionId: string) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.GO_FORWARD_BROWSER, sessionId),
  reloadAgentBrowser: (sessionId: string) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.RELOAD_BROWSER, sessionId),
  closeAgentBrowser: (sessionId: string) => ipcRenderer.invoke(AGENT_IPC_CHANNELS.CLOSE_BROWSER, sessionId),
  onAgentBrowserStateChanged: (callback: (state: import('@proma/shared').BrowserStateChange) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: import('@proma/shared').BrowserStateChange) => callback(state)
    ipcRenderer.on(AGENT_IPC_CHANNELS.BROWSER_STATE_CHANGED, listener)
    return () => ipcRenderer.removeListener(AGENT_IPC_CHANNELS.BROWSER_STATE_CHANGED, listener)
  },
  onAgentBrowserTabFocused: (callback: (change: import('@proma/shared').BrowserTabFocusChange) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, change: import('@proma/shared').BrowserTabFocusChange) => callback(change)
    ipcRenderer.on(AGENT_IPC_CHANNELS.BROWSER_TAB_FOCUSED, listener)
    return () => ipcRenderer.removeListener(AGENT_IPC_CHANNELS.BROWSER_TAB_FOCUSED, listener)
  },

  // Computer Use 预览：renderer 只投影状态快照，不接触驱动与窗口句柄。
  getComputerUsePreview: (sessionId: string) => ipcRenderer.invoke(COMPUTER_USE_IPC_CHANNELS.GET_PREVIEW, sessionId),
  activateComputerUsePreview: (sessionId: string, previewId: string) =>
    ipcRenderer.invoke(COMPUTER_USE_IPC_CHANNELS.ACTIVATE, sessionId, previewId),
  retryComputerUsePreview: (sessionId: string, previewId: string) =>
    ipcRenderer.invoke(COMPUTER_USE_IPC_CHANNELS.RETRY, sessionId, previewId),
  dismissComputerUsePreview: (sessionId: string, previewId: string) =>
    ipcRenderer.invoke(COMPUTER_USE_IPC_CHANNELS.DISMISS, sessionId, previewId),

  // Computer Use 驱动安装状态与更新检查：renderer 只接收结论，不接触驱动与 CDN。
  getComputerUseInstallationStatus: () =>
    ipcRenderer.invoke(COMPUTER_USE_IPC_CHANNELS.GET_INSTALLATION_STATUS),
  checkComputerUseUpdateStatus: () =>
    ipcRenderer.invoke(COMPUTER_USE_IPC_CHANNELS.CHECK_UPDATE_STATUS),
  getComputerUseUpdateStatus: () =>
    ipcRenderer.invoke(COMPUTER_USE_IPC_CHANNELS.GET_UPDATE_STATUS),
  onComputerUseUpdateStatusChanged: (callback: (status: import('@proma/shared').CuaUpdateStatus) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, status: import('@proma/shared').CuaUpdateStatus) => callback(status)
    ipcRenderer.on(COMPUTER_USE_IPC_CHANNELS.UPDATE_STATUS_CHANGED, listener)
    return () => ipcRenderer.removeListener(COMPUTER_USE_IPC_CHANNELS.UPDATE_STATUS_CHANGED, listener)
  },

  // 通用工具
  openExternal: (url: string) => {
    return ipcRenderer.invoke(IPC_CHANNELS.OPEN_EXTERNAL, url)
  },

  writeClipboardText: (text: string) => {
    return ipcRenderer.invoke(IPC_CHANNELS.WRITE_CLIPBOARD_TEXT, text)
  },

  // 窗口控制
  windowMinimize: () => {
    return ipcRenderer.invoke(IPC_CHANNELS.WINDOW_MINIMIZE)
  },

  windowMaximize: () => {
    return ipcRenderer.invoke(IPC_CHANNELS.WINDOW_MAXIMIZE)
  },

  windowClose: () => {
    return ipcRenderer.invoke(IPC_CHANNELS.WINDOW_CLOSE)
  },

  windowIsMaximized: () => {
    return ipcRenderer.invoke(IPC_CHANNELS.WINDOW_IS_MAXIMIZED)
  },

  windowIsFocused: () => {
    return ipcRenderer.invoke(IPC_CHANNELS.WINDOW_IS_FOCUSED)
  },

  onWindowResize: (callback: () => void) => {
    const handler = (): void => callback()
    window.addEventListener('resize', handler)
    return () => window.removeEventListener('resize', handler)
  },

  // 渠道管理
  listChannels: () => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.LIST)
  },

  createChannel: (input: ChannelCreateInput) => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.CREATE, input)
  },

  updateChannel: (id: string, input: ChannelUpdateInput) => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.UPDATE, id, input)
  },

  deleteChannel: (id: string) => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.DELETE, id)
  },

  decryptApiKey: (channelId: string) => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.DECRYPT_KEY, channelId)
  },

  testChannelDirect: (input: ChannelDirectTestInput) => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.TEST_DIRECT, input)
  },

  fetchModels: (input: FetchModelsInput) => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.FETCH_MODELS, input)
  },

  resolveModelCapabilitiesBatch: (provider: ProviderType, modelIds: string[]) => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.RESOLVE_MODEL_CAPABILITIES_BATCH, { provider, modelIds })
  },

  getChannelPlanQuota: (channelId: string) => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.GET_PLAN_QUOTA, channelId)
  },

  onChannelChanged: (callback: (channelId: string) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, channelId: string): void => callback(channelId)
    ipcRenderer.on(CHANNEL_IPC_CHANNELS.CHANGED, listener)
    return () => ipcRenderer.removeListener(CHANNEL_IPC_CHANNELS.CHANGED, listener)
  },

  codexOAuthLogin: (method?: import('@proma/shared').CodexOAuthLoginMethod) => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.CODEX_OAUTH_LOGIN, method)
  },

  codexOAuthCancel: () => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.CODEX_OAUTH_CANCEL)
  },

  onCodexOAuthDeviceCode: (callback: (deviceCode: import('@proma/shared').CodexOAuthDeviceCode) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, deviceCode: import('@proma/shared').CodexOAuthDeviceCode) => callback(deviceCode)
    ipcRenderer.on(CHANNEL_IPC_CHANNELS.CODEX_OAUTH_DEVICE_CODE, listener)
    return () => ipcRenderer.removeListener(CHANNEL_IPC_CHANNELS.CODEX_OAUTH_DEVICE_CODE, listener)
  },

  githubCopilotOAuthLogin: (enterpriseUrl?: string) => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.GITHUB_COPILOT_OAUTH_LOGIN, enterpriseUrl)
  },

  githubCopilotOAuthCancel: () => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.GITHUB_COPILOT_OAUTH_CANCEL)
  },

  onGithubCopilotOAuthDeviceCode: (callback: (deviceCode: import('@proma/shared').GithubCopilotOAuthDeviceCode) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, deviceCode: import('@proma/shared').GithubCopilotOAuthDeviceCode) => callback(deviceCode)
    ipcRenderer.on(CHANNEL_IPC_CHANNELS.GITHUB_COPILOT_OAUTH_DEVICE_CODE, listener)
    return () => ipcRenderer.removeListener(CHANNEL_IPC_CHANNELS.GITHUB_COPILOT_OAUTH_DEVICE_CODE, listener)
  },

  xaiOAuthLogin: () => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.XAI_OAUTH_LOGIN)
  },

  xaiOAuthCancel: () => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.XAI_OAUTH_CANCEL)
  },

  onXaiOAuthDeviceCode: (callback: (deviceCode: XaiOAuthDeviceCode) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, deviceCode: XaiOAuthDeviceCode) => callback(deviceCode)
    ipcRenderer.on(CHANNEL_IPC_CHANNELS.XAI_OAUTH_DEVICE_CODE, listener)
    return () => ipcRenderer.removeListener(CHANNEL_IPC_CHANNELS.XAI_OAUTH_DEVICE_CODE, listener)
  },

  qianwenOAuthLogin: () => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.QIANWEN_OAUTH_LOGIN)
  },

  qianwenOAuthCancel: () => {
    return ipcRenderer.invoke(CHANNEL_IPC_CHANNELS.QIANWEN_OAUTH_CANCEL)
  },

  onQianwenOAuthDeviceCode: (
    callback: (deviceCode: import('@proma/shared').QianwenOAuthDeviceCode) => void,
  ) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      deviceCode: import('@proma/shared').QianwenOAuthDeviceCode,
    ) => callback(deviceCode)
    ipcRenderer.on(CHANNEL_IPC_CHANNELS.QIANWEN_OAUTH_DEVICE_CODE, listener)
    return () => ipcRenderer.removeListener(CHANNEL_IPC_CHANNELS.QIANWEN_OAUTH_DEVICE_CODE, listener)
  },

  // 通用文件读写
  readAttachment: (localPath: string) => {
    return ipcRenderer.invoke(IPC_CHANNELS.READ_ATTACHMENT, localPath)
  },

  saveImageAs: (localPath: string, defaultFilename: string) => {
    return ipcRenderer.invoke(IPC_CHANNELS.SAVE_IMAGE_AS, localPath, defaultFilename)
  },

  saveResourceFileAs: (resourceRelativePath: string, defaultFilename: string) => {
    return ipcRenderer.invoke(IPC_CHANNELS.SAVE_RESOURCE_FILE_AS, resourceRelativePath, defaultFilename)
  },

  openFileDialog: () => {
    return ipcRenderer.invoke(IPC_CHANNELS.OPEN_FILE_DIALOG)
  },

  // 用户档案
  getUserProfile: () => {
    return ipcRenderer.invoke(USER_PROFILE_IPC_CHANNELS.GET)
  },

  updateUserProfile: (updates: Partial<UserProfile>) => {
    return ipcRenderer.invoke(USER_PROFILE_IPC_CHANNELS.UPDATE, updates)
  },

  // 应用设置
  getSettings: () => {
    return ipcRenderer.invoke(SETTINGS_IPC_CHANNELS.GET)
  },

  updateSettings: (updates: AppSettingsPatch) => {
    return ipcRenderer.invoke(SETTINGS_IPC_CHANNELS.UPDATE, updates)
  },

  updateSettingsSync: (updates: AppSettingsPatch) => {
    return ipcRenderer.sendSync(SETTINGS_IPC_CHANNELS.UPDATE_SYNC, updates)
  },

  getSystemTheme: () => {
    return ipcRenderer.invoke(SETTINGS_IPC_CHANNELS.GET_SYSTEM_THEME)
  },

  getWindowsBuildNumber: () => {
    // 沙箱 preload 无法使用 node:os，同步 IPC 由主进程代查 os.release() 第三段。
    return ipcRenderer.sendSync(TERMINAL_IPC_CHANNELS.GET_WINDOWS_BUILD_NUMBER) as number
  },

  onSystemThemeChanged: (callback: (isDark: boolean) => void) => {
    const listener = (_: unknown, isDark: boolean): void => callback(isDark)
    ipcRenderer.on(SETTINGS_IPC_CHANNELS.ON_SYSTEM_THEME_CHANGED, listener)
    return () => { ipcRenderer.removeListener(SETTINGS_IPC_CHANNELS.ON_SYSTEM_THEME_CHANGED, listener) }
  },

  onThemeSettingsChanged: (callback: (payload: { themeMode: string; themeStyle: string }) => void) => {
    const listener = (_: unknown, payload: { themeMode: string; themeStyle: string }): void => callback(payload)
    ipcRenderer.on(SETTINGS_IPC_CHANNELS.ON_THEME_SETTINGS_CHANGED, listener)
    return () => { ipcRenderer.removeListener(SETTINGS_IPC_CHANNELS.ON_THEME_SETTINGS_CHANGED, listener) }
  },

  // 用户授权的 Markdown Vault
  getVaultConfig: () => ipcRenderer.invoke(VAULT_IPC_CHANNELS.GET_CONFIG),
  selectDefaultVault: () => ipcRenderer.invoke(VAULT_IPC_CHANNELS.SELECT_DEFAULT),
  listVaultCandidates: () => ipcRenderer.invoke(VAULT_IPC_CHANNELS.LIST_CANDIDATES),
  selectVault: (options?: { inboxPath?: string; allowAgentWrites?: boolean }) => ipcRenderer.invoke(VAULT_IPC_CHANNELS.SELECT, options),
  authorizeDiscoveredVault: (rootPath: string, options?: { inboxPath?: string; allowAgentWrites?: boolean }) => ipcRenderer.invoke(VAULT_IPC_CHANNELS.AUTHORIZE_CANDIDATE, rootPath, options),
  listVaultFiles: () => ipcRenderer.invoke(VAULT_IPC_CHANNELS.LIST_FILES),
  readVaultFile: (relativePath: string) => ipcRenderer.invoke(VAULT_IPC_CHANNELS.READ_FILE, relativePath),
  resolveVaultMedia: (noteRelativePath: string, src: string) => ipcRenderer.invoke(VAULT_IPC_CHANNELS.RESOLVE_MEDIA, noteRelativePath, src),
  saveVaultPastedImage: (input: VaultSavePastedImageInput) => ipcRenderer.invoke(VAULT_IPC_CHANNELS.SAVE_PASTED_IMAGE, input),
  writeVaultFile: (input: VaultWriteInput) => ipcRenderer.invoke(VAULT_IPC_CHANNELS.WRITE_FILE, input),
  createUntitledVaultFile: () => ipcRenderer.invoke(VAULT_IPC_CHANNELS.CREATE_UNTITLED_FILE),
  createUntitledVaultFileInFolder: (folderPath: string) => ipcRenderer.invoke(VAULT_IPC_CHANNELS.CREATE_UNTITLED_FILE_IN_FOLDER, folderPath),
  createVaultFolder: (relativePath: string) => ipcRenderer.invoke(VAULT_IPC_CHANNELS.CREATE_FOLDER, relativePath),
  renameVaultFile: (input: VaultRenameInput) => ipcRenderer.invoke(VAULT_IPC_CHANNELS.RENAME_FILE, input),
  deleteVaultFile: (input: VaultDeleteInput) => ipcRenderer.invoke(VAULT_IPC_CHANNELS.DELETE_FILE, input),
  setVaultUserContext: (sessionId: string, focus: VaultFocus | null, open = true) => ipcRenderer.invoke(VAULT_IPC_CHANNELS.SET_USER_CONTEXT, sessionId, focus, open),

  // 应用图标切换
  setAppIcon: (variantId: string) => {
    return ipcRenderer.invoke(APP_ICON_IPC_CHANNELS.SET, variantId)
  },

  // Dock/Launcher 角标
  setDockBadgeCount: (count: number) => {
    return ipcRenderer.invoke(DOCK_BADGE_IPC_CHANNELS.SET_COUNT, count)
  },

  // 环境检测
  checkEnvironment: () => {
    return ipcRenderer.invoke(ENVIRONMENT_IPC_CHANNELS.CHECK)
  },

  // 第三方安装包（Git / Node.js）
  fetchInstallerManifest: () => {
    return ipcRenderer.invoke(INSTALLER_IPC_CHANNELS.MANIFEST)
  },
  downloadInstaller: (req: InstallerDownloadRequest) => {
    return ipcRenderer.invoke(INSTALLER_IPC_CHANNELS.DOWNLOAD, req)
  },
  cancelInstallerDownload: (key: string) => {
    return ipcRenderer.invoke(INSTALLER_IPC_CHANNELS.CANCEL, key)
  },
  launchInstaller: (filePath: string) => {
    return ipcRenderer.invoke(INSTALLER_IPC_CHANNELS.LAUNCH, filePath)
  },
  onInstallerProgress: (callback: (payload: InstallerProgressPayload) => void) => {
    const listener = (_: unknown, payload: InstallerProgressPayload) => callback(payload)
    ipcRenderer.on(INSTALLER_IPC_CHANNELS.PROGRESS, listener)
    return () => ipcRenderer.off(INSTALLER_IPC_CHANNELS.PROGRESS, listener)
  },

  // 代理配置
  getProxySettings: () => {
    return ipcRenderer.invoke(PROXY_IPC_CHANNELS.GET_SETTINGS)
  },

  updateProxySettings: (config: ProxyConfig) => {
    return ipcRenderer.invoke(PROXY_IPC_CHANNELS.UPDATE_SETTINGS, config)
  },

  detectSystemProxy: () => {
    return ipcRenderer.invoke(PROXY_IPC_CHANNELS.DETECT_SYSTEM)
  },

  // Agent 会话管理
  listAgentSessions: () => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.LIST_SESSIONS)
  },

  listActiveAgentSessions: () => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.LIST_ACTIVE_SESSIONS)
  },

  listArchivedAgentSessions: () => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.LIST_ARCHIVED_SESSIONS)
  },

  countArchivedAgentSessions: () => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.COUNT_ARCHIVED_SESSIONS)
  },

  createAgentSession: (title?: string, channelId?: string, workspaceId?: string, modelId?: string, isDraft?: boolean) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.CREATE_SESSION, title, channelId, workspaceId, modelId, isDraft)
  },

  listActiveAgentSessionSnapshots: () => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.ACTIVE_SESSIONS_SNAPSHOT)
  },

  getAgentSessionSDKMessages: (id: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_SDK_MESSAGES, id)
  },

  getAgentSessionSDKMessagesState: (request: AgentSdkMessagesRequest) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_SDK_MESSAGES_STATE, request)
  },

  updateAgentSessionTitle: (id: string, title: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.UPDATE_TITLE, id, title)
  },



  updateSessionCodexFastMode: (sessionId: string, enabled: boolean) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.UPDATE_SESSION_CODEX_FAST_MODE, sessionId, enabled)
  },

  updateSessionLiveCompact: (sessionId: string, enabled: boolean) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.UPDATE_SESSION_LIVE_COMPACT, sessionId, enabled)
  },

  updateSessionLiveCompactControl: (input: import('@proma/shared').UpdateSessionLiveCompactControlInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.UPDATE_SESSION_LIVE_COMPACT_CONTROL, input)
  },

  getPiReasoningCapability: (channelId: string, modelId: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_PI_REASONING_CAPABILITY, channelId, modelId)
  },

  updateSessionReasoningLevel: (sessionId: string, thinkingLevel: AgentThinkingLevel) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.UPDATE_SESSION_REASONING_LEVEL, sessionId, thinkingLevel)
  },

  updateAgentSessionModel: (id: string, channelId?: string, modelId?: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.UPDATE_SESSION_MODEL, id, channelId, modelId)
  },

  updateAgentSessionPersona: (id: string, personaId?: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.UPDATE_SESSION_PERSONA, id, personaId)
  },

  updateAgentSessionDelegationPolicy: (sessionId: string, policy: AgentDelegationPolicy | null) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.UPDATE_SESSION_DELEGATION_POLICY, sessionId, policy)
  },

  getCollaborationBoard: (sessionId: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_COLLABORATION_BOARD, sessionId)
  },

  setAgentSessionActiveWorktree: (input: SetAgentSessionActiveWorktreeInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.SET_ACTIVE_WORKTREE, input)
  },

  restoreSessionWorktree: (sessionId: string, worktreePath: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.RESTORE_SESSION_WORKTREE, sessionId, worktreePath)
  },

  changeRequestsAction: (input: ChangeRequestsActionInput) => {
    return ipcRenderer.invoke(CHANGE_REQUESTS_IPC_CHANNELS.ACTION, input)
  },
  onChangeRequestsChanged: (callback: (payload: { sessionIds: string[] }) => void) => {
    const listener = (_: Electron.IpcRendererEvent, payload: { sessionIds: string[] }): void => callback(payload)
    ipcRenderer.on(CHANGE_REQUESTS_IPC_CHANNELS.CHANGED, listener)
    return () => { ipcRenderer.removeListener(CHANGE_REQUESTS_IPC_CHANNELS.CHANGED, listener) }
  },

  deleteAgentSession: (id: string, options?: DeleteAgentSessionOptions) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.DELETE_SESSION, id, options)
  },

  togglePinAgentSession: (id: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.TOGGLE_PIN, id)
  },

  toggleStarAgentSession: (id: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.TOGGLE_STAR, id)
  },

  clearAgentCompletionState: (id: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.CLEAR_COMPLETION_STATE, id)
  },

  toggleArchiveAgentSession: (id: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.TOGGLE_ARCHIVE, id)
  },

  searchAgentSessionMessages: (input: string | AgentMessageSearchInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.SEARCH_MESSAGES, input)
  },

  searchAgentSessionReferences: (input: AgentSessionReferenceSearchInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.SEARCH_SESSION_REFERENCES, input)
  },

  moveAgentSessionToWorkspace: (input: MoveSessionToWorkspaceInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.MOVE_SESSION_TO_WORKSPACE, input)
  },

  forkAgentSession: (input: ForkSessionInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.FORK_SESSION, input)
  },

  rewindSession: (input: RewindSessionInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.REWIND_SESSION, input)
  },

  sendAgentMessage: (input: AgentSendInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.SEND_MESSAGE, input)
  },

  stopAgent: (sessionId: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.STOP_AGENT, sessionId)
  },

  submitOrEnqueueAgentMessage: (input: AgentSubmitOrEnqueueInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.SUBMIT_OR_ENQUEUE_MESSAGE, input)
  },
  cancelAgentQueuedMessage: (input: AgentQueuedMessageControlInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.CANCEL_QUEUED_MESSAGE, input)
  },
  moveAgentQueuedMessage: (input: AgentMoveQueuedMessageInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.MOVE_QUEUED_MESSAGE, input)
  },
  getQueuedAgentMessages: (sessionId: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_QUEUED_MESSAGES, sessionId)
  },
  onAgentQueuedMessageStatus: (callback: (status: AgentQueuedMessageStatus) => void) => {
    const listener = (_: unknown, status: AgentQueuedMessageStatus): void => callback(status)
    ipcRenderer.on(AGENT_IPC_CHANNELS.QUEUED_MESSAGE_STATUS, listener)
    return () => { ipcRenderer.removeListener(AGENT_IPC_CHANNELS.QUEUED_MESSAGE_STATUS, listener) }
  },

  // Agent 工作区管理
  listAgentWorkspaces: () => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.LIST_WORKSPACES)
  },

  createAgentProject: (input: CreateAgentWorkspaceInput, channelId?: string, modelId?: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.CREATE_PROJECT, input, channelId, modelId)
  },

  updateAgentWorkspace: (id: string, updates: { name: string }) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.UPDATE_WORKSPACE, id, updates)
  },

  relinkAgentWorkspaceProjectRoot: (id: string, projectRootPath: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.RELINK_WORKSPACE_PROJECT_ROOT, id, projectRootPath)
  },

  restoreAgentWorkspaceProjectRoot: (id: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.RESTORE_WORKSPACE_PROJECT_ROOT, id)
  },

  listSshConfigHosts: () => ipcRenderer.invoke(SSH_IPC_CHANNELS.LIST_CONFIG_HOSTS),
  testSshConnection: (input: SshTestConnectionInput) => ipcRenderer.invoke(SSH_IPC_CHANNELS.TEST_CONNECTION, input),
  listSshRemoteDir: (input: SshListDirInput) => ipcRenderer.invoke(SSH_IPC_CHANNELS.LIST_REMOTE_DIR, input),
  createSshRemoteDir: (input: SshCreateDirInput) => ipcRenderer.invoke(SSH_IPC_CHANNELS.CREATE_REMOTE_DIR, input),
  readSshRemoteFile: (input: SshReadFileInput) => ipcRenderer.invoke(SSH_IPC_CHANNELS.READ_REMOTE_FILE, input),
  writeSshRemoteFile: (input: SshWriteFileInput) => ipcRenderer.invoke(SSH_IPC_CHANNELS.WRITE_REMOTE_FILE, input),
  getSshRuntimeStatus: (target: SshProjectTarget) => ipcRenderer.invoke(SSH_IPC_CHANNELS.GET_RUNTIME_STATUS, target),
  listSshBgJobs: (target: SshProjectTarget) => ipcRenderer.invoke(SSH_IPC_CHANNELS.BG_LIST, target),
  getSshBgLogs: (input: { target: SshProjectTarget; jobId: string; offset?: number; tailLines?: number; maxBytes?: number }) => ipcRenderer.invoke(SSH_IPC_CHANNELS.BG_LOGS, input),
  stopSshBgJob: (input: { target: SshProjectTarget; jobId: string; force?: boolean }) => ipcRenderer.invoke(SSH_IPC_CHANNELS.BG_STOP, input),
  listSshPortForwards: (target?: SshProjectTarget) => ipcRenderer.invoke(SSH_IPC_CHANNELS.FORWARD_LIST, target),
  startSshPortForward: (input: SshPortForwardStartInput) => ipcRenderer.invoke(SSH_IPC_CHANNELS.FORWARD_START, input),
  stopSshPortForward: (id: string) => ipcRenderer.invoke(SSH_IPC_CHANNELS.FORWARD_STOP, id),

  deleteAgentWorkspace: (id: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.DELETE_WORKSPACE, id)
  },

  reorderAgentWorkspaces: (orderedIds: string[]) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.REORDER_WORKSPACES, orderedIds)
  },

  // ===== 管家（Steward） =====
  getStewardConfig: () => {
    return ipcRenderer.invoke(STEWARD_IPC_CHANNELS.GET_CONFIG)
  },

  enableSteward: (channelId?: string, modelId?: string) => {
    return ipcRenderer.invoke(STEWARD_IPC_CHANNELS.ENABLE, channelId, modelId)
  },

  updateStewardConfig: (input: StewardUpdateConfigInput) => {
    return ipcRenderer.invoke(STEWARD_IPC_CHANNELS.UPDATE_CONFIG, input)
  },

  onStewardProjectsChanged: (callback: () => void) => {
    const listener = (): void => callback()
    ipcRenderer.on(STEWARD_PROJECT_IPC_CHANNELS.CHANGED, listener)
    return () => { ipcRenderer.removeListener(STEWARD_PROJECT_IPC_CHANNELS.CHANGED, listener) }
  },

  listStewardRelays: (originSessionId: string, filter?: StewardRelayListFilter) => {
    return ipcRenderer.invoke(STEWARD_RELAY_IPC_CHANNELS.LIST, originSessionId, filter)
  },

  cancelStewardRelay: (originSessionId: string, relayId: string, reason?: string) => {
    return ipcRenderer.invoke(STEWARD_RELAY_IPC_CHANNELS.CANCEL, originSessionId, relayId, reason)
  },

  onStewardRelaysChanged: (callback: () => void) => {
    const listener = (): void => callback()
    ipcRenderer.on(STEWARD_RELAY_IPC_CHANNELS.CHANGED, listener)
    return () => { ipcRenderer.removeListener(STEWARD_RELAY_IPC_CHANNELS.CHANGED, listener) }
  },

  onStewardRelaySettled: (callback: (relay: StewardRelayDto) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, relay: StewardRelayDto): void => callback(relay)
    ipcRenderer.on(STEWARD_RELAY_IPC_CHANNELS.SETTLED, listener)
    return () => { ipcRenderer.removeListener(STEWARD_RELAY_IPC_CHANNELS.SETTLED, listener) }
  },

  onStewardWorkerMessage: (callback: (event: StewardWorkerMessageEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: StewardWorkerMessageEvent): void => callback(payload)
    ipcRenderer.on(STEWARD_RELAY_IPC_CHANNELS.WORKER_MESSAGE, listener)
    return () => { ipcRenderer.removeListener(STEWARD_RELAY_IPC_CHANNELS.WORKER_MESSAGE, listener) }
  },

  // 工作区能力（MCP + Skill）
  getWorkspaceCapabilities: (workspaceSlug: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_CAPABILITIES, workspaceSlug)
  },

  getWorkspaceMcpConfig: (workspaceSlug: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_MCP_CONFIG, workspaceSlug)
  },

  saveWorkspaceMcpConfig: (workspaceSlug: string, config: WorkspaceMcpConfig, options?: import('@proma/shared').SaveWorkspaceMcpConfigOptions) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.SAVE_MCP_CONFIG, workspaceSlug, config, options)
  },

  deleteWorkspaceMcp: (workspaceSlug: string, name: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.DELETE_MCP, workspaceSlug, name) as Promise<WorkspaceMcpConfig>
  },

  setMcpEnabledAndValidate: (workspaceSlug: string, name: string, enabled: boolean) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.SET_MCP_ENABLED_AND_VALIDATE, workspaceSlug, name, enabled) as Promise<import('@proma/shared').McpConnectionMutationResult>
  },

  installMcpAndValidate: (workspaceSlug: string, name: string, entry: import('@proma/shared').McpServerEntry) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.INSTALL_MCP_AND_VALIDATE, workspaceSlug, name, entry) as Promise<import('@proma/shared').McpInstallMutationResult>
  },

  startMcpOAuth: (input: import('@proma/shared').StartMcpOAuthInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.START_MCP_OAUTH, input)
  },

  saveMcpOAuthClientSecret: (input: import('@proma/shared').SaveMcpOAuthClientSecretInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.SAVE_MCP_OAUTH_CLIENT_SECRET, input)
  },

  saveMcpApiKey: (input: import('@proma/shared').SaveMcpApiKeyInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.SAVE_MCP_API_KEY, input)
  },

  deleteMcpCredential: (workspaceSlug: string, serverName: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.DELETE_MCP_CREDENTIAL, workspaceSlug, serverName) as Promise<void>
  },

  getCliIntegrationStatuses: (workspaceSlug: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_CLI_INTEGRATION_STATUSES, workspaceSlug) as Promise<import('@proma/shared').CliIntegrationStatus[]>
  },

  setCliIntegrationEnabled: (workspaceSlug: string, id: string, enabled: boolean) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.SET_CLI_INTEGRATION_ENABLED, workspaceSlug, id, enabled) as Promise<import('@proma/shared').CliIntegrationStatus[]>
  },

  testMcpServer: (workspaceSlug: string, name: string, entry: import('@proma/shared').McpServerEntry) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.TEST_MCP_SERVER, workspaceSlug, name, entry) as Promise<{ success: boolean; message: string }>
  },

  getSkillUsage: (workspaceSlug: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_SKILL_USAGE, workspaceSlug)
  },
  onOpenPlanningQuickCapture: (callback: () => void) => {
    const listener = (): void => callback()
    ipcRenderer.on(PLANNING_IPC_CHANNELS.OPEN_QUICK_CAPTURE, listener)
    return () => { ipcRenderer.removeListener(PLANNING_IPC_CHANNELS.OPEN_QUICK_CAPTURE, listener) }
  },
  listSessionArtifacts: (sessionId: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.LIST_SESSION_ARTIFACTS, sessionId)
  },
  removeSessionArtifact: (sessionId: string, path: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.REMOVE_SESSION_ARTIFACT, sessionId, path)
  },
  getWorkspaceSkills: (workspaceSlug: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_SKILLS, workspaceSlug)
  },

  getWorkspaceSkillsDir: (workspaceSlug: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_SKILLS_DIR, workspaceSlug)
  },

  openWorkspaceSkillFolder: (workspaceSlug: string, skillSlug: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.OPEN_SKILL_FOLDER, workspaceSlug, skillSlug)
  },

  deleteWorkspaceSkill: (workspaceSlug: string, skillSlug: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.DELETE_SKILL, workspaceSlug, skillSlug)
  },

  toggleWorkspaceSkill: (workspaceSlug: string, skillSlug: string, enabled: boolean) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.TOGGLE_SKILL, workspaceSlug, skillSlug, enabled)
  },

  getOtherWorkspaceSkills: (currentSlug: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_OTHER_WORKSPACE_SKILLS, currentSlug)
  },

  forkDefaultSkill: (workspaceSlug: string, skillSlug: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.FORK_DEFAULT_SKILL, workspaceSlug, skillSlug)
  },

  batchImportSkillsFromWorkspaces: (targetSlug: string, selections: import('@proma/shared').BulkImportWorkspaceSelection[]) => {
    return ipcRenderer.invoke(
      AGENT_IPC_CHANNELS.BATCH_IMPORT_SKILLS_FROM_WORKSPACES,
      targetSlug,
      selections,
    )
  },

  updateSkillFromSource: (targetSlug: string, skillSlug: string) => {
    return ipcRenderer.invoke(
      AGENT_IPC_CHANNELS.UPDATE_SKILL_FROM_SOURCE,
      targetSlug,
      skillSlug,
    )
  },

  readSkillContent: (workspaceSlug: string, skillSlug: string) => {
    return ipcRenderer.invoke(
      AGENT_IPC_CHANNELS.READ_SKILL_CONTENT,
      workspaceSlug,
      skillSlug,
    )
  },

  writeSkillContent: (workspaceSlug: string, skillSlug: string, content: string) => {
    return ipcRenderer.invoke(
      AGENT_IPC_CHANNELS.WRITE_SKILL_CONTENT,
      workspaceSlug,
      skillSlug,
      content,
    )
  },

  listSkillFiles: (workspaceSlug: string, skillSlug: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.LIST_SKILL_FILES, workspaceSlug, skillSlug)
  },

  readSkillFile: (workspaceSlug: string, skillSlug: string, relativePath: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.READ_SKILL_FILE, workspaceSlug, skillSlug, relativePath)
  },

  writeSkillFile: (workspaceSlug: string, skillSlug: string, relativePath: string, content: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.WRITE_SKILL_FILE, workspaceSlug, skillSlug, relativePath, content)
  },

  createSkillEntry: (workspaceSlug: string, skillSlug: string, relativePath: string, type: 'file' | 'directory') => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.CREATE_SKILL_ENTRY, workspaceSlug, skillSlug, relativePath, type)
  },

  deleteSkillEntry: (workspaceSlug: string, skillSlug: string, relativePath: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.DELETE_SKILL_ENTRY, workspaceSlug, skillSlug, relativePath)
  },

  renameSkillEntry: (workspaceSlug: string, skillSlug: string, fromRelative: string, toRelative: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.RENAME_SKILL_ENTRY, workspaceSlug, skillSlug, fromRelative, toRelative)
  },

  getWorkspaceMemorySummary: (workspaceSlug: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_WORKSPACE_MEMORY_SUMMARY, workspaceSlug)
  },

  readWorkspaceAgentsMd: (workspaceSlug: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.READ_WORKSPACE_AGENTS_MD, workspaceSlug)
  },

  writeWorkspaceAgentsMd: (workspaceSlug: string, content: string, expectedContent?: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.WRITE_WORKSPACE_AGENTS_MD, workspaceSlug, content, expectedContent)
  },

  listWorkspaceAutoMemoryFiles: (workspaceSlug: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.LIST_WORKSPACE_AUTO_MEMORY_FILES, workspaceSlug)
  },

  readWorkspaceAutoMemoryFile: (workspaceSlug: string, relativePath: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.READ_WORKSPACE_AUTO_MEMORY_FILE, workspaceSlug, relativePath)
  },

  writeWorkspaceAutoMemoryFile: (workspaceSlug: string, relativePath: string, content: string, expectedContent?: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.WRITE_WORKSPACE_AUTO_MEMORY_FILE, workspaceSlug, relativePath, content, expectedContent)
  },

  subscribeWorkspaceMemoryChanges: (workspaceSlug: string, callback: (change: import('@proma/shared').WorkspaceMemoryFileChange) => void) => {
    const listener = (_: unknown, payload: { workspaceSlug: string; change: import('@proma/shared').WorkspaceMemoryFileChange }): void => {
      if (payload.workspaceSlug === workspaceSlug) callback(payload.change)
    }
    ipcRenderer.on(AGENT_IPC_CHANNELS.WORKSPACE_MEMORY_FILE_CHANGED, listener)
    void ipcRenderer.invoke(AGENT_IPC_CHANNELS.START_WORKSPACE_MEMORY_WATCH, workspaceSlug)
    return () => {
      ipcRenderer.removeListener(AGENT_IPC_CHANNELS.WORKSPACE_MEMORY_FILE_CHANGED, listener)
      void ipcRenderer.invoke(AGENT_IPC_CHANNELS.STOP_WORKSPACE_MEMORY_WATCH, workspaceSlug)
    }
  },


  setVisibleAgentStreamSession: (sessionId: string | null) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.SET_VISIBLE_STREAM_SESSION, sessionId)
  },

  setVisibleAgentStreamEmbeddedSessions: (sessionIds: string[]) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.SET_VISIBLE_STREAM_EMBEDDED_SESSIONS, sessionIds)
  },

  onAgentStreamEvent: (callback: (event: AgentStreamEvent) => void) => {
    const listener = (_: unknown, event: AgentStreamEvent): void => callback(event)
    ipcRenderer.on(AGENT_IPC_CHANNELS.STREAM_EVENT, listener)
    return () => { ipcRenderer.removeListener(AGENT_IPC_CHANNELS.STREAM_EVENT, listener) }
  },

  onAgentStreamComplete: (callback: (data: AgentStreamCompletePayload) => void) => {
    const listener = (_: unknown, data: AgentStreamCompletePayload): void => callback(data)
    ipcRenderer.on(AGENT_IPC_CHANNELS.STREAM_COMPLETE, listener)
    return () => { ipcRenderer.removeListener(AGENT_IPC_CHANNELS.STREAM_COMPLETE, listener) }
  },

  onAgentStreamError: (callback: (data: AgentStreamErrorPayload) => void) => {
    const listener = (_: unknown, data: AgentStreamErrorPayload): void => callback(data)
    ipcRenderer.on(AGENT_IPC_CHANNELS.STREAM_ERROR, listener)
    return () => { ipcRenderer.removeListener(AGENT_IPC_CHANNELS.STREAM_ERROR, listener) }
  },

  // 标题自动更新通知
  onAgentTitleUpdated: (callback: (data: { sessionId: string; title: string }) => void) => {
    const listener = (_: unknown, data: { sessionId: string; title: string }): void => callback(data)
    ipcRenderer.on(AGENT_IPC_CHANNELS.TITLE_UPDATED, listener)
    return () => { ipcRenderer.removeListener(AGENT_IPC_CHANNELS.TITLE_UPDATED, listener) }
  },
  onLiveCompactStateUpdated: (callback: (payload: { sessionId: string; liveCompactState: import('@proma/shared').LiveCompactSessionState }) => void) => {
    const listener = (_: unknown, payload: { sessionId: string; liveCompactState: import('@proma/shared').LiveCompactSessionState }): void => callback(payload)
    ipcRenderer.on(AGENT_IPC_CHANNELS.LIVE_COMPACT_STATE_UPDATED, listener)
    return () => { ipcRenderer.removeListener(AGENT_IPC_CHANNELS.LIVE_COMPACT_STATE_UPDATED, listener) }
  },
  onAgentActiveWorktreeUpdated: (callback: (session: AgentSessionMeta) => void) => {
    const listener = (_: unknown, session: AgentSessionMeta): void => callback(session)
    ipcRenderer.on(AGENT_IPC_CHANNELS.ACTIVE_WORKTREE_UPDATED, listener)
    return () => { ipcRenderer.removeListener(AGENT_IPC_CHANNELS.ACTIVE_WORKTREE_UPDATED, listener) }
  },

  // AskUserQuestion 交互式问答
  respondAskUser: (response: AskUserResponse) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.ASK_USER_RESPOND, response)
  },

  // 工作区文件变化通知
  onCapabilitiesChanged: (callback: () => void) => {
    const listener = (): void => callback()
    ipcRenderer.on(AGENT_IPC_CHANNELS.CAPABILITIES_CHANGED, listener)
    return () => { ipcRenderer.removeListener(AGENT_IPC_CHANNELS.CAPABILITIES_CHANGED, listener) }
  },

  onWorkspaceFilesChanged: (callback: (changedPaths?: string[]) => void) => {
    const listener = (_event: unknown, changedPaths?: unknown): void => {
      callback(Array.isArray(changedPaths)
        ? changedPaths.filter((path): path is string => typeof path === 'string')
        : undefined)
    }
    ipcRenderer.on(AGENT_IPC_CHANNELS.WORKSPACE_FILES_CHANGED, listener)
    return () => { ipcRenderer.removeListener(AGENT_IPC_CHANNELS.WORKSPACE_FILES_CHANGED, listener) }
  },

  // Agent 附件
  saveFilesToAgentSession: (input: AgentSaveFilesInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.SAVE_FILES_TO_SESSION, input)
  },

  saveFilesToWorkspaceFiles: (input: AgentSaveWorkspaceFilesInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.SAVE_FILES_TO_WORKSPACE, input)
  },

  getWorkspaceFilesPath: (workspaceSlug: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_WORKSPACE_FILES_PATH, workspaceSlug)
  },

  openFolderDialog: () => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.OPEN_FOLDER_DIALOG)
  },

  openFileOrFolderDialog: () => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.OPEN_FILE_OR_FOLDER_DIALOG)
  },

  attachDirectory: (input: AgentAttachDirectoryInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.ATTACH_DIRECTORY, input)
  },

  detachDirectory: (input: AgentAttachDirectoryInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.DETACH_DIRECTORY, input)
  },

  attachFile: (input: AgentAttachFileInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.ATTACH_FILE, input)
  },

  detachFile: (input: AgentAttachFileInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.DETACH_FILE, input)
  },

  attachWorkspaceDirectory: (input: WorkspaceAttachDirectoryInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.ATTACH_WORKSPACE_DIRECTORY, input)
  },

  detachWorkspaceDirectory: (input: WorkspaceAttachDirectoryInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.DETACH_WORKSPACE_DIRECTORY, input)
  },

  attachWorkspaceFile: (input: WorkspaceAttachFileInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.ATTACH_WORKSPACE_FILE, input)
  },

  detachWorkspaceFile: (input: WorkspaceAttachFileInput) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.DETACH_WORKSPACE_FILE, input)
  },

  getWorkspaceDirectories: (workspaceSlug: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_WORKSPACE_DIRECTORIES, workspaceSlug)
  },

  getWorkspaceAttachedFiles: (workspaceSlug: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_WORKSPACE_ATTACHED_FILES, workspaceSlug)
  },

  getWorktreeRepos: (workspaceSlug: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_WORKTREE_REPOS, workspaceSlug)
  },

  // Agent 文件系统操作
  getAgentSessionPath: (workspaceId: string, sessionId: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.GET_SESSION_PATH, workspaceId, sessionId)
  },

  listDirectory: (dirPath: string, access?: import('@proma/shared').FileAccessOptions) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.LIST_DIRECTORY, dirPath, access)
  },

  deleteFile: (filePath: string, access?: import('@proma/shared').FileAccessOptions) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.DELETE_FILE, filePath, access)
  },

  openFile: (filePath: string, access?: import('@proma/shared').FileAccessOptions) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.OPEN_FILE, filePath, access)
  },

  writeClipboardPreview: (filename: string, content: string) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.WRITE_CLIPBOARD_PREVIEW, filename, content)
  },

  systemOpenFile: (filePath: string, appName?: string, access?: import('@proma/shared').FileAccessOptions) => {
    return ipcRenderer.invoke(IPC_CHANNELS.SYSTEM_OPEN_FILE, filePath, appName, access)
  },

  getDefaultAppForFile: (filePath: string, access?: import('@proma/shared').FileAccessOptions) => {
    return ipcRenderer.invoke(IPC_CHANNELS.GET_DEFAULT_APP_FOR_FILE, filePath, access) as Promise<import('@proma/shared').DefaultAppInfo | null>
  },

  showInFolder: (filePath: string, access?: import('@proma/shared').FileAccessOptions) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.SHOW_IN_FOLDER, filePath, access)
  },

  openFolderInTerminal: (folderPath: string, access?: import('@proma/shared').FileAccessOptions) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.OPEN_FOLDER_IN_TERMINAL, folderPath, access)
  },

  /** 在系统文件管理器中显示文件（无工作区限制，支持候选基础目录） */
  showItemInFolder: (filePath: string, candidateBasePaths?: string[]): Promise<boolean> => {
    return ipcRenderer.invoke(IPC_CHANNELS.SHOW_ITEM_IN_FOLDER, filePath, candidateBasePaths)
  },

  resolveAndReadFile: (filePath: string, access?: import('@proma/shared').FileAccessOptions) => {
    return ipcRenderer.invoke('file:resolve-and-read', filePath, access) as Promise<import('@proma/shared').FilePreviewReadResult | null>
  },

  filterExistingFilePaths: (filePaths: string[], access?: import('@proma/shared').FileAccessOptions) => {
    return ipcRenderer.invoke('file:exists-batch', filePaths, access) as Promise<string[]>
  },

  writeTextFile: (filePath: string, content: string, access?: import('@proma/shared').FileAccessOptions) => {
    return ipcRenderer.invoke('file:write-text', filePath, content, access) as Promise<boolean>
  },

  resolveFilePath: (filePath: string, access?: import('@proma/shared').FileAccessOptions) => {
    return ipcRenderer.invoke('file:resolve-path', filePath, access) as Promise<(import('@proma/shared').ResolvedFileUrl & { resolvedPath?: string }) | null>
  },

  resolveMarkdownMedia: (markdownFilePath: string, src: string, access?: import('@proma/shared').FileAccessOptions) => {
    return ipcRenderer.invoke('file:resolve-markdown-media', markdownFilePath, src, access) as Promise<import('@proma/shared').ResolvedFileUrl | null>
  },

  resolveHtmlPreviewPath: (filePath: string, access?: import('@proma/shared').FileAccessOptions) => {
    return ipcRenderer.invoke('file:resolve-html-preview-path', filePath, access) as Promise<import('@proma/shared').ResolvedFileUrl | null>
  },

  preparePdfPreview: (filePath: string, access?: import('@proma/shared').FileAccessOptions) => {
    return ipcRenderer.invoke('file:prepare-pdf-preview', filePath, access) as Promise<{ tmpHtmlUrl: string } | null>
  },

  readBinaryBase64: (filePath: string, access?: import('@proma/shared').FileAccessOptions, maxSize?: number) => {
    return ipcRenderer.invoke('file:read-binary-base64', filePath, access, maxSize) as Promise<string | null>
  },

  officeToHtml: (filePath: string, access?: import('@proma/shared').FileAccessOptions) => {
    return ipcRenderer.invoke('file:office-to-html', filePath, access) as Promise<import('@proma/shared').OfficePreviewResult | null>
  },

  renameFile: (filePath: string, newName: string, access?: import('@proma/shared').FileAccessOptions) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.RENAME_FILE, filePath, newName, access)
  },

  moveFile: (filePath: string, targetDir: string, access?: import('@proma/shared').FileAccessOptions) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.MOVE_FILE, filePath, targetDir, access)
  },

  listAttachedDirectory: (dirPath: string, access?: import('@proma/shared').FileAccessOptions) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.LIST_ATTACHED_DIRECTORY, dirPath, access)
  },

  showAttachedInFolder: (filePath: string, access?: import('@proma/shared').FileAccessOptions) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.SHOW_ATTACHED_IN_FOLDER, filePath, access)
  },

  renameAttachedFile: (filePath: string, newName: string, access?: import('@proma/shared').FileAccessOptions) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.RENAME_ATTACHED_FILE, filePath, newName, access)
  },

  moveAttachedFile: (filePath: string, targetDir: string, access?: import('@proma/shared').FileAccessOptions) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.MOVE_ATTACHED_FILE, filePath, targetDir, access)
  },

  checkPathsType: (paths: string[]) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.CHECK_PATHS_TYPE, paths)
  },

  getPathForFile: (file: File) => {
    return webUtils.getPathForFile(file)
  },

  searchWorkspaceFiles: (rootPath: string, query: string, limit = 20, additionalPaths?: string[], sessionPaths?: string[]) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.SEARCH_WORKSPACE_FILES, rootPath, query, limit, additionalPaths, sessionPaths)
  },

  searchWorkspaceFileContent: (rootPath: string, query: string, limit = 50, additionalPaths?: string[], sessionPaths?: string[]) => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.SEARCH_WORKSPACE_FILE_CONTENT, rootPath, query, limit, additionalPaths, sessionPaths)
  },

  getWorkspaceFileIndexCacheStatus: () => {
    return ipcRenderer.invoke(AGENT_IPC_CHANNELS.WORKSPACE_FILE_INDEX_STATUS)
  },

  // 人设管理
  getPersonaConfig: () => {
    return ipcRenderer.invoke(PERSONA_IPC_CHANNELS.GET_CONFIG)
  },

  createPersona: (input: PersonaCreateInput) => {
    return ipcRenderer.invoke(PERSONA_IPC_CHANNELS.CREATE, input)
  },

  updatePersona: (id: string, input: PersonaUpdateInput) => {
    return ipcRenderer.invoke(PERSONA_IPC_CHANNELS.UPDATE, id, input)
  },

  deletePersona: (id: string) => {
    return ipcRenderer.invoke(PERSONA_IPC_CHANNELS.DELETE, id)
  },

  setDefaultPersona: (id: string | null) => {
    return ipcRenderer.invoke(PERSONA_IPC_CHANNELS.SET_DEFAULT, id)
  },

  importPersonaMarkdown: () => {
    return ipcRenderer.invoke(PERSONA_IPC_CHANNELS.IMPORT_MARKDOWN)
  },

  exportPersonaMarkdown: (id: string) => {
    return ipcRenderer.invoke(PERSONA_IPC_CHANNELS.EXPORT_MARKDOWN, id)
  },

  getDefaultSystemPrompt: (): Promise<string> => {
    return ipcRenderer.invoke(PERSONA_IPC_CHANNELS.GET_DEFAULT_SYSTEM_PROMPT)
  },

  // 自动更新
  updater: {
    checkForUpdates: () => ipcRenderer.invoke('updater:check'),
    getStatus: () => ipcRenderer.invoke('updater:get-status'),
    onStatusChanged: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, status: Parameters<typeof callback>[0]): void => callback(status)
      ipcRenderer.on('updater:status-changed', listener)
      return () => { ipcRenderer.removeListener('updater:status-changed', listener) }
    },
    installWhenIdle: () => ipcRenderer.invoke('updater:install-when-idle'),
    cancelIdleInstall: () => ipcRenderer.invoke('updater:cancel-idle-install'),
  },

  listReleases: (options) => {
    return ipcRenderer.invoke(GITHUB_RELEASE_IPC_CHANNELS.LIST_RELEASES, options)
  },

  getReleaseByTag: (tag) => {
    return ipcRenderer.invoke(GITHUB_RELEASE_IPC_CHANNELS.GET_RELEASE_BY_TAG, tag)
  },

  // ===== 飞书集成 =====

  getFeishuConfig: () => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.GET_CONFIG)
  },

  getDecryptedFeishuSecret: () => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.GET_DECRYPTED_SECRET)
  },

  testFeishuConnection: (appId: string, appSecret: string, domain?: import('@proma/shared').FeishuDomain) => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.TEST_CONNECTION, appId, appSecret, domain)
  },

  getFeishuStatus: () => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.GET_STATUS)
  },

  listFeishuBindings: () => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.LIST_BINDINGS)
  },

  updateFeishuBinding: (input: FeishuUpdateBindingInput) => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.UPDATE_BINDING, input)
  },

  removeFeishuBinding: (chatId: string) => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.REMOVE_BINDING, chatId)
  },

  reportFeishuPresence: (report: FeishuPresenceReport) => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.REPORT_PRESENCE, report)
  },

  onFeishuStatusChanged: (callback: (state: FeishuBridgeState) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: FeishuBridgeState): void => callback(state)
    ipcRenderer.on(FEISHU_IPC_CHANNELS.STATUS_CHANGED, listener)
    return () => { ipcRenderer.removeListener(FEISHU_IPC_CHANNELS.STATUS_CHANGED, listener) }
  },

  // --- 多 Bot v2 API ---

  getFeishuMultiConfig: () => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.GET_MULTI_CONFIG)
  },

  saveFeishuBotConfig: (input: import('@proma/shared').FeishuBotConfigInput) => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.SAVE_BOT_CONFIG, input)
  },

  getDecryptedFeishuBotSecret: (botId: string) => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.GET_BOT_DECRYPTED_SECRET, botId)
  },

  removeFeishuBot: (botId: string) => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.REMOVE_BOT, botId)
  },

  startFeishuBot: (botId: string) => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.START_BOT, botId)
  },

  stopFeishuBot: (botId: string) => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.STOP_BOT, botId)
  },

  getFeishuMultiStatus: () => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.GET_MULTI_STATUS)
  },

  // --- 扫码注册 ---

  registerFeishuApp: () => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.REGISTER_APP_START)
  },

  cancelFeishuRegistration: () => {
    return ipcRenderer.invoke(FEISHU_IPC_CHANNELS.REGISTER_APP_CANCEL)
  },

  onFeishuRegisterQrcode: (callback: (payload: import('@proma/shared').FeishuRegisterAppQRCode) => void) => {
    const listener = (_: unknown, payload: import('@proma/shared').FeishuRegisterAppQRCode) => callback(payload)
    ipcRenderer.on(FEISHU_IPC_CHANNELS.REGISTER_APP_QRCODE, listener)
    return () => { ipcRenderer.removeListener(FEISHU_IPC_CHANNELS.REGISTER_APP_QRCODE, listener) }
  },

  onFeishuRegisterStatus: (callback: (payload: import('@proma/shared').FeishuRegisterAppStatus) => void) => {
    const listener = (_: unknown, payload: import('@proma/shared').FeishuRegisterAppStatus) => callback(payload)
    ipcRenderer.on(FEISHU_IPC_CHANNELS.REGISTER_APP_STATUS, listener)
    return () => { ipcRenderer.removeListener(FEISHU_IPC_CHANNELS.REGISTER_APP_STATUS, listener) }
  },

  // ===== Slack 集成 =====

  getSlackConfig: () => ipcRenderer.invoke(SLACK_IPC_CHANNELS.GET_CONFIG),

  saveSlackBotConfig: (input: import('@proma/shared').SlackBotConfigInput) =>
    ipcRenderer.invoke(SLACK_IPC_CHANNELS.SAVE_BOT_CONFIG, input),

  removeSlackBot: (botId: string) => ipcRenderer.invoke(SLACK_IPC_CHANNELS.REMOVE_BOT, botId),

  getSlackManifest: (options?: { botName?: string }) =>
    ipcRenderer.invoke(SLACK_IPC_CHANNELS.GET_MANIFEST, options),

  testSlackConnection: (botToken: string) => ipcRenderer.invoke(SLACK_IPC_CHANNELS.TEST_CONNECTION, botToken),

  startSlackBot: (botId: string) => ipcRenderer.invoke(SLACK_IPC_CHANNELS.START_BOT, botId),

  stopSlackBot: (botId: string) => ipcRenderer.invoke(SLACK_IPC_CHANNELS.STOP_BOT, botId),

  getSlackStatus: () => ipcRenderer.invoke(SLACK_IPC_CHANNELS.GET_STATUS),

  onSlackStatusChanged: (callback: (state: import('@proma/shared').SlackBotBridgeState) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: import('@proma/shared').SlackBotBridgeState): void => callback(state)
    ipcRenderer.on(SLACK_IPC_CHANNELS.STATUS_CHANGED, listener)
    return () => { ipcRenderer.removeListener(SLACK_IPC_CHANNELS.STATUS_CHANGED, listener) }
  },

  // ===== 微信集成 =====

  getWeChatConfig: () => {
    return ipcRenderer.invoke(WECHAT_IPC_CHANNELS.GET_CONFIG)
  },

  startWeChatLogin: () => {
    return ipcRenderer.invoke(WECHAT_IPC_CHANNELS.START_LOGIN)
  },

  logoutWeChat: () => {
    return ipcRenderer.invoke(WECHAT_IPC_CHANNELS.LOGOUT)
  },

  startWeChatBridge: () => {
    return ipcRenderer.invoke(WECHAT_IPC_CHANNELS.START_BRIDGE)
  },

  stopWeChatBridge: () => {
    return ipcRenderer.invoke(WECHAT_IPC_CHANNELS.STOP_BRIDGE)
  },

  getWeChatStatus: () => {
    return ipcRenderer.invoke(WECHAT_IPC_CHANNELS.GET_STATUS)
  },

  onWeChatStatusChanged: (callback: (state: WeChatBridgeState) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: WeChatBridgeState): void => callback(state)
    ipcRenderer.on(WECHAT_IPC_CHANNELS.STATUS_CHANGED, listener)
    return () => { ipcRenderer.removeListener(WECHAT_IPC_CHANNELS.STATUS_CHANGED, listener) }
  },

  // ===== 钉钉集成 =====

  getDingTalkConfig: () => {
    return ipcRenderer.invoke(DINGTALK_IPC_CHANNELS.GET_CONFIG)
  },

  getDecryptedDingTalkSecret: () => {
    return ipcRenderer.invoke(DINGTALK_IPC_CHANNELS.GET_DECRYPTED_SECRET)
  },

  testDingTalkConnection: (clientId: string, clientSecret: string) => {
    return ipcRenderer.invoke(DINGTALK_IPC_CHANNELS.TEST_CONNECTION, clientId, clientSecret)
  },

  getDingTalkStatus: () => {
    return ipcRenderer.invoke(DINGTALK_IPC_CHANNELS.GET_STATUS)
  },

  onDingTalkStatusChanged: (callback: (state: DingTalkBridgeState) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: DingTalkBridgeState): void => callback(state)
    ipcRenderer.on(DINGTALK_IPC_CHANNELS.STATUS_CHANGED, listener)
    return () => { ipcRenderer.removeListener(DINGTALK_IPC_CHANNELS.STATUS_CHANGED, listener) }
  },

  // --- 钉钉多 Bot v2 API ---

  getDingTalkMultiConfig: () => {
    return ipcRenderer.invoke(DINGTALK_IPC_CHANNELS.GET_MULTI_CONFIG)
  },

  saveDingTalkBotConfig: (input: import('@proma/shared').DingTalkBotConfigInput) => {
    return ipcRenderer.invoke(DINGTALK_IPC_CHANNELS.SAVE_BOT_CONFIG, input)
  },

  getDecryptedDingTalkBotSecret: (botId: string) => {
    return ipcRenderer.invoke(DINGTALK_IPC_CHANNELS.GET_BOT_DECRYPTED_SECRET, botId)
  },

  removeDingTalkBot: (botId: string) => {
    return ipcRenderer.invoke(DINGTALK_IPC_CHANNELS.REMOVE_BOT, botId)
  },

  startDingTalkBot: (botId: string) => {
    return ipcRenderer.invoke(DINGTALK_IPC_CHANNELS.START_BOT, botId)
  },

  stopDingTalkBot: (botId: string) => {
    return ipcRenderer.invoke(DINGTALK_IPC_CHANNELS.STOP_BOT, botId)
  },

  getDingTalkMultiStatus: () => {
    return ipcRenderer.invoke(DINGTALK_IPC_CHANNELS.GET_MULTI_STATUS)
  },

  onMenuCloseTab: (callback: () => void) => {
    const listener = (): void => callback()
    ipcRenderer.on('menu:close-tab', listener)
    return () => { ipcRenderer.removeListener('menu:close-tab', listener) }
  },

  // ===== 快速任务窗口 =====

  submitQuickTask: (input: QuickTaskSubmitInput) => {
    return ipcRenderer.invoke(QUICK_TASK_IPC_CHANNELS.SUBMIT, input)
  },

  hideQuickTask: () => {
    return ipcRenderer.invoke(QUICK_TASK_IPC_CHANNELS.HIDE)
  },

  reregisterGlobalShortcuts: () => {
    return ipcRenderer.invoke(QUICK_TASK_IPC_CHANNELS.REREGISTER_GLOBAL_SHORTCUTS)
  },

  getGlobalShortcutRegistrationStatus: () => {
    return ipcRenderer.invoke(QUICK_TASK_IPC_CHANNELS.GET_GLOBAL_SHORTCUT_REGISTRATION_STATUS)
  },

  onQuickTaskFocus: (callback: () => void) => {
    const listener = (): void => callback()
    ipcRenderer.on(QUICK_TASK_IPC_CHANNELS.FOCUS, listener)
    return () => { ipcRenderer.removeListener(QUICK_TASK_IPC_CHANNELS.FOCUS, listener) }
  },

  onQuickTaskOpenSession: (callback: (data: QuickTaskOpenSessionData) => void) => {
    const listener = (_: unknown, data: QuickTaskOpenSessionData): void => callback(data)
    ipcRenderer.on('quick-task:open-session', listener)
    return () => { ipcRenderer.removeListener('quick-task:open-session', listener) }
  },

  // ===== 联网搜索 =====

  getWebSearchSettings: () => {
    return ipcRenderer.invoke(WEB_SEARCH_IPC_CHANNELS.GET_SETTINGS)
  },

  updateWebSearchSettings: (updates: WebSearchSettingsUpdate) => {
    return ipcRenderer.invoke(WEB_SEARCH_IPC_CHANNELS.UPDATE_SETTINGS, updates)
  },

  testWebSearchConnection: (query?: string) => {
    return ipcRenderer.invoke(WEB_SEARCH_IPC_CHANNELS.TEST_SEARCH, query)
  },

  // ===== 语音输入 =====

  getVoiceDictationSettings: () => {
    return ipcRenderer.invoke(VOICE_DICTATION_IPC_CHANNELS.GET_SETTINGS)
  },

  updateVoiceDictationSettings: (updates: VoiceDictationSettingsUpdate) => {
    return ipcRenderer.invoke(VOICE_DICTATION_IPC_CHANNELS.UPDATE_SETTINGS, updates)
  },

  testVoiceDictationConnection: (updates?: VoiceDictationSettingsUpdate) => {
    return ipcRenderer.invoke(VOICE_DICTATION_IPC_CHANNELS.TEST_CONNECTION, updates)
  },

  toggleVoiceDictation: (input?: VoiceDictationToggleInput) => {
    return ipcRenderer.invoke(VOICE_DICTATION_IPC_CHANNELS.TOGGLE, input) as Promise<boolean>
  },

  startVoiceDictation: (input: VoiceDictationStartInput) => {
    return ipcRenderer.invoke(VOICE_DICTATION_IPC_CHANNELS.START, input)
  },

  sendVoiceDictationAudio: (input: VoiceDictationAudioChunkInput) => {
    return ipcRenderer.invoke(VOICE_DICTATION_IPC_CHANNELS.SEND_AUDIO, input)
  },

  reportVoiceDictationVolume: (volume: number) => {
    ipcRenderer.send(VOICE_DICTATION_IPC_CHANNELS.REPORT_VOLUME, volume)
  },

  reportVoiceDictationTranscript: (text: string) => {
    ipcRenderer.send(VOICE_DICTATION_IPC_CHANNELS.REPORT_TRANSCRIPT, text)
  },

  stopVoiceDictation: (input: VoiceDictationStopInput) => {
    return ipcRenderer.invoke(VOICE_DICTATION_IPC_CHANNELS.STOP, input)
  },

  cancelVoiceDictation: (input: VoiceDictationStopInput) => {
    return ipcRenderer.invoke(VOICE_DICTATION_IPC_CHANNELS.CANCEL, input)
  },

  commitVoiceDictation: (input: VoiceDictationCommitInput) => {
    return ipcRenderer.invoke(VOICE_DICTATION_IPC_CHANNELS.COMMIT, input)
  },

  previewVoiceDictation: (input: VoiceDictationPreviewInput) => {
    return ipcRenderer.invoke(VOICE_DICTATION_IPC_CHANNELS.PREVIEW, input)
  },

  hideVoiceDictation: () => {
    return ipcRenderer.invoke(VOICE_DICTATION_IPC_CHANNELS.HIDE)
  },

  resizeVoiceDictation: (input: VoiceDictationResizeInput) => {
    return ipcRenderer.invoke(VOICE_DICTATION_IPC_CHANNELS.RESIZE, input)
  },

  onVoiceDictationShown: (callback: (event: VoiceDictationShownEvent) => void) => {
    const listener = (_: unknown, event: VoiceDictationShownEvent): void => callback(event)
    ipcRenderer.on(VOICE_DICTATION_IPC_CHANNELS.SHOWN, listener)
    return () => { ipcRenderer.removeListener(VOICE_DICTATION_IPC_CHANNELS.SHOWN, listener) }
  },

  onVoiceDictationToggleStop: (callback: () => void) => {
    const listener = (): void => callback()
    ipcRenderer.on(VOICE_DICTATION_IPC_CHANNELS.TOGGLE_STOP, listener)
    return () => { ipcRenderer.removeListener(VOICE_DICTATION_IPC_CHANNELS.TOGGLE_STOP, listener) }
  },

  onVoiceDictationTranscript: (callback: (event: VoiceDictationTranscriptEvent) => void) => {
    const listener = (_: unknown, event: VoiceDictationTranscriptEvent): void => callback(event)
    ipcRenderer.on(VOICE_DICTATION_IPC_CHANNELS.TRANSCRIPT, listener)
    return () => { ipcRenderer.removeListener(VOICE_DICTATION_IPC_CHANNELS.TRANSCRIPT, listener) }
  },

  onVoiceDictationState: (callback: (event: VoiceDictationStateEvent) => void) => {
    const listener = (_: unknown, event: VoiceDictationStateEvent): void => callback(event)
    ipcRenderer.on(VOICE_DICTATION_IPC_CHANNELS.STATE, listener)
    return () => { ipcRenderer.removeListener(VOICE_DICTATION_IPC_CHANNELS.STATE, listener) }
  },

  onVoiceDictationIndicatorState: (callback: (event: VoiceDictationIndicatorEvent) => void) => {
    const listener = (_: unknown, event: VoiceDictationIndicatorEvent): void => callback(event)
    ipcRenderer.on(VOICE_DICTATION_IPC_CHANNELS.INDICATOR_STATE, listener)
    return () => { ipcRenderer.removeListener(VOICE_DICTATION_IPC_CHANNELS.INDICATOR_STATE, listener) }
  },

  onVoiceDictationInsertText: (callback: (data: VoiceDictationTextEvent) => void) => {
    const listener = (_: unknown, data: VoiceDictationTextEvent): void => callback(data)
    ipcRenderer.on(VOICE_DICTATION_IPC_CHANNELS.INSERT_TEXT, listener)
    return () => { ipcRenderer.removeListener(VOICE_DICTATION_IPC_CHANNELS.INSERT_TEXT, listener) }
  },

  acknowledgeVoiceDictationTextDelivery: (input: VoiceDictationTextDeliveryInput) => {
    ipcRenderer.send(VOICE_DICTATION_IPC_CHANNELS.ACK_INSERT_TEXT, input)
  },

  onVoiceDictationPreviewText: (callback: (data: VoiceDictationTextEvent) => void) => {
    const listener = (_: unknown, data: VoiceDictationTextEvent): void => callback(data)
    ipcRenderer.on(VOICE_DICTATION_IPC_CHANNELS.PREVIEW_TEXT, listener)
    return () => { ipcRenderer.removeListener(VOICE_DICTATION_IPC_CHANNELS.PREVIEW_TEXT, listener) }
  },

  onVoiceDictationClearPreviewText: (callback: (data: Pick<VoiceDictationTextEvent, 'sessionId' | 'targetInputId'>) => void) => {
    const listener = (_: unknown, data: Pick<VoiceDictationTextEvent, 'sessionId' | 'targetInputId'>): void => callback(data)
    ipcRenderer.on(VOICE_DICTATION_IPC_CHANNELS.CLEAR_PREVIEW_TEXT, listener)
    return () => { ipcRenderer.removeListener(VOICE_DICTATION_IPC_CHANNELS.CLEAR_PREVIEW_TEXT, listener) }
  },

  checkMicrophonePermission: () => {
    return ipcRenderer.invoke(VOICE_DICTATION_IPC_CHANNELS.CHECK_MIC_PERMISSION)
  },

  requestMicrophonePermission: () => {
    return ipcRenderer.invoke(VOICE_DICTATION_IPC_CHANNELS.REQUEST_MIC_PERMISSION)
  },

  onTrayOpenAgentSession: (callback: (data: TrayOpenAgentSessionData) => void) => {
    const listener = (_: unknown, data: TrayOpenAgentSessionData): void => callback(data)
    ipcRenderer.on(TRAY_IPC_CHANNELS.OPEN_AGENT_SESSION, listener)
    return () => { ipcRenderer.removeListener(TRAY_IPC_CHANNELS.OPEN_AGENT_SESSION, listener) }
  },

  onTrayCreateSession: (callback: (data: TrayCreateSessionData) => void) => {
    const listener = (_: unknown, data: TrayCreateSessionData): void => callback(data)
    ipcRenderer.on(TRAY_IPC_CHANNELS.CREATE_SESSION, listener)
    return () => { ipcRenderer.removeListener(TRAY_IPC_CHANNELS.CREATE_SESSION, listener) }
  },

  openMigrationDataFolder: () => ipcRenderer.invoke('migration:open-data-folder'),

  // ===== 存储管理 =====

  getStorageStats: () => {
    return ipcRenderer.invoke(STORAGE_IPC_CHANNELS.GET_STATS)
  },

  cleanupTempStorage: () => {
    return ipcRenderer.invoke(STORAGE_IPC_CHANNELS.CLEANUP_TEMP)
  },

  // ===== 孤儿数据清理 =====

  storage: {
    scanOrphans: (days: number) => ipcRenderer.invoke(STORAGE_IPC_CHANNELS.SCAN_ORPHANS, days),
    cleanupOrphans: (days: number) => ipcRenderer.invoke(STORAGE_IPC_CHANNELS.CLEANUP_ORPHANS, days),
  },

  // ===== 数据目录迁移 =====

  dataRoot: {
    getInfo: () => ipcRenderer.invoke(DATA_ROOT_IPC_CHANNELS.GET_INFO),
    preflight: (target: string) => ipcRenderer.invoke(DATA_ROOT_IPC_CHANNELS.PREFLIGHT, target),
    migrate: (target: string) => ipcRenderer.invoke(DATA_ROOT_IPC_CHANNELS.MIGRATE, target),
    deleteOld: () => ipcRenderer.invoke(DATA_ROOT_IPC_CHANNELS.DELETE_OLD),
    rollback: () => ipcRenderer.invoke(DATA_ROOT_IPC_CHANNELS.ROLLBACK),
    restart: () => ipcRenderer.invoke(DATA_ROOT_IPC_CHANNELS.RESTART),
    selectDirectory: () => ipcRenderer.invoke(DATA_ROOT_IPC_CHANNELS.SELECT_DIR),
    onProgress: (callback: (progress: DataMigrationProgress) => void) => {
      const listener = (_: unknown, progress: DataMigrationProgress): void => callback(progress)
      ipcRenderer.on(DATA_ROOT_IPC_CHANNELS.PROGRESS, listener)
      return () => { ipcRenderer.removeListener(DATA_ROOT_IPC_CHANNELS.PROGRESS, listener) }
    },
  },

  // ===== 定时任务（Automation）=====
  listAutomations: () => ipcRenderer.invoke(AUTOMATION_IPC_CHANNELS.LIST),
  createAutomation: (input: CreateAutomationInput) =>
    ipcRenderer.invoke(AUTOMATION_IPC_CHANNELS.CREATE, input),
  updateAutomation: (input: UpdateAutomationInput) =>
    ipcRenderer.invoke(AUTOMATION_IPC_CHANNELS.UPDATE, input),
  deleteAutomation: (id: string) =>
    ipcRenderer.invoke(AUTOMATION_IPC_CHANNELS.DELETE, id),
  toggleAutomation: (id: string, active: boolean) =>
    ipcRenderer.invoke(AUTOMATION_IPC_CHANNELS.TOGGLE, id, active),
  runAutomationNow: (id: string) =>
    ipcRenderer.invoke(AUTOMATION_IPC_CHANNELS.RUN_NOW, id),
  onAutomationChanged: (callback: () => void) => {
    const listener = (): void => callback()
    ipcRenderer.on(AUTOMATION_IPC_CHANNELS.CHANGED, listener)
    return () => { ipcRenderer.removeListener(AUTOMATION_IPC_CHANNELS.CHANGED, listener) }
  },

  // ===== 任务 / 日程（Planning）=====
  listTodos: (query?: TodoListQuery) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.LIST_TODOS, query),
  createTodo: (input: CreateTodoInput) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.CREATE_TODO, input),
  startTodoAgent: (input: StartTodoAgentInput) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.START_TODO_AGENT, input),
  updateTodo: (input: UpdateTodoInput) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.UPDATE_TODO, input),
  deleteTodo: (id: string) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.DELETE_TODO, id),
  listCalendarEvents: (query?: CalendarEventListQuery) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.LIST_CALENDAR_EVENTS, query),
  createCalendarEvent: (input: CreateCalendarEventInput) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.CREATE_CALENDAR_EVENT, input),
  updateCalendarEvent: (input: UpdateCalendarEventInput) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.UPDATE_CALENDAR_EVENT, input),
  deleteCalendarEvent: (id: string) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.DELETE_CALENDAR_EVENT, id),
  listPlanningGroups: (scope: PlanningGroupScope) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.LIST_GROUPS, scope),
  createPlanningGroup: (input: CreatePlanningGroupInput) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.CREATE_GROUP, input),
  updatePlanningGroup: (input: UpdatePlanningGroupInput) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.UPDATE_GROUP, input),
  deletePlanningGroup: (scope: PlanningGroupScope, id: string) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.DELETE_GROUP, scope, id),
  listPlanningTags: () => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.LIST_TAGS),
  listActivePlanningReminders: () => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.LIST_ACTIVE_REMINDERS),
  acknowledgePlanningReminder: (id: string) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.ACKNOWLEDGE_REMINDER, id),
  snoozePlanningReminder: (input: SnoozePlanningReminderInput) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.SNOOZE_REMINDER, input),
  onPlanningRemindersDue: (callback: (reminders: ActivePlanningReminder[]) => void) => {
    const listener = (_: Electron.IpcRendererEvent, reminders: ActivePlanningReminder[]): void => callback(reminders)
    ipcRenderer.on(PLANNING_IPC_CHANNELS.REMINDER_DUE, listener)
    return () => { ipcRenderer.removeListener(PLANNING_IPC_CHANNELS.REMINDER_DUE, listener) }
  },
  onPlanningChanged: (callback: (change: PlanningChange) => void) => {
    const listener = (_: Electron.IpcRendererEvent, change: PlanningChange): void => callback(change)
    ipcRenderer.on(PLANNING_IPC_CHANNELS.CHANGED, listener)
    return () => { ipcRenderer.removeListener(PLANNING_IPC_CHANNELS.CHANGED, listener) }
  },
  onPlanningAgentOperation: (callback: (operation: PlanningAgentOperation) => void) => {
    const listener = (_: Electron.IpcRendererEvent, operation: PlanningAgentOperation): void => callback(operation)
    ipcRenderer.on(PLANNING_IPC_CHANNELS.AGENT_OPERATION, listener)
    return () => { ipcRenderer.removeListener(PLANNING_IPC_CHANNELS.AGENT_OPERATION, listener) }
  },
  getPlanningNativeSyncStatus: () => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.GET_NATIVE_SYNC_STATUS),
  requestPlanningNativeSyncAccess: (entity: PlanningNativeSyncEntity) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.REQUEST_NATIVE_SYNC_ACCESS, entity),
  openPlanningNativeSyncPrivacySettings: (entity: PlanningNativeSyncEntity) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.OPEN_NATIVE_SYNC_PRIVACY_SETTINGS, entity),
  listPlanningNativeSyncTargets: (entity: PlanningNativeSyncEntity) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.LIST_NATIVE_SYNC_TARGETS, entity),
  listPlanningNativeConnectionTargets: (entity: PlanningNativeSyncEntity) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.LIST_NATIVE_CONNECTION_TARGETS, entity),
  listPlanningNativeConnections: (entity?: PlanningNativeSyncEntity) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.LIST_NATIVE_CONNECTIONS, entity),
  connectPlanningNativeConnection: (input: ConnectPlanningNativeConnectionInput) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.CONNECT_NATIVE_CONNECTION, input),
  disconnectPlanningNativeConnection: (id: string) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.DISCONNECT_NATIVE_CONNECTION, id),
  listPlanningNativeSyncConflicts: () => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.LIST_NATIVE_SYNC_CONFLICTS),
  resolvePlanningNativeSyncConflict: (input: ResolvePlanningNativeSyncConflictInput) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.RESOLVE_NATIVE_SYNC_CONFLICT, input),
  listPlanningSyncProfiles: () => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.LIST_SYNC_PROFILES),
  savePlanningSyncProfile: (input: SavePlanningSyncProfileInput) => ipcRenderer.invoke(PLANNING_IPC_CHANNELS.SAVE_SYNC_PROFILE, input),

  // ===== 记忆维护（全局画像 + 项目记忆） =====
  getMemoryOverview: () =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.OVERVIEW),
  readMemoryTarget: (target: string, workspaceSlug?: string) =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.READ_TARGET, target, workspaceSlug),
  searchMemory: (query: string, workspaceSlug?: string, limit?: number) =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.SEARCH, query, workspaceSlug, limit),
  searchAllMemory: (query: string, limit?: number) =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.SEARCH_ALL, query, limit),
  listMemoryHistory: (target: string, workspaceSlug?: string, limit?: number) =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.LIST_HISTORY, target, workspaceSlug, limit),
  restoreMemoryRevision: (input: MemoryRestoreRevisionInput) =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.RESTORE_REVISION, input),
  deleteMemoryRevision: (input: MemoryDeleteRevisionInput) =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.DELETE_REVISION, input),
  updateMemoryTarget: (input: MemoryUpdateTargetInput) =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.UPDATE_TARGET, input),
  deleteMemoryTarget: (input: MemoryDeleteTargetInput) =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.DELETE_TARGET, input),
  exportMemory: (scope: MemoryExportScope) =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.EXPORT, scope),
  pickMemoryImport: () =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.IMPORT_PICK),
  importMemory: (input: MemoryImportApplyInput) =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.IMPORT_APPLY, input),
  getWorkspaceMemorySettings: (workspaceSlug: string) =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.GET_WORKSPACE_SETTINGS, workspaceSlug),
  updateWorkspaceMemorySettings: (input: UpdateWorkspaceMemorySettingsInput) =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.UPDATE_WORKSPACE_SETTINGS, input),
  getMemoryEmbeddingSettings: () =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.GET_EMBEDDING_SETTINGS),
  updateMemoryEmbeddingSettings: (input: MemoryEmbeddingSettingsPatch) =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.UPDATE_EMBEDDING_SETTINGS, input),
  triggerMemoryDream: (input: MemoryDreamTriggerInput) =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.DREAM_TRIGGER, input),
  listMemoryDreamProposals: (workspaceSlug: string) =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.DREAM_LIST, workspaceSlug),
  applyMemoryDreamItems: (input: MemoryDreamApplyInput) =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.DREAM_APPLY, input),
  dismissMemoryDreamProposal: (input: MemoryDreamDismissInput) =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.DREAM_DISMISS, input),
  getTranscriptIndexStatus: (workspaceSlug?: string) =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.TRANSCRIPT_INDEX_STATUS, workspaceSlug),
  rebuildTranscriptIndex: (workspaceSlug?: string) =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.TRANSCRIPT_INDEX_REBUILD, workspaceSlug),
  clearTranscriptIndex: (workspaceSlug?: string) =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.TRANSCRIPT_INDEX_CLEAR, workspaceSlug),
  getMemoryIndexStatus: () =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.MEMORY_INDEX_STATUS),
  onMemoryDreamUpdated: (callback: (event: MemoryDreamUpdatedEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: MemoryDreamUpdatedEvent): void => callback(payload)
    ipcRenderer.on(MEMORY_IPC_CHANNELS.DREAM_UPDATED, listener)
    return () => {
      ipcRenderer.removeListener(MEMORY_IPC_CHANNELS.DREAM_UPDATED, listener)
    }
  },
  getProjectMapHealth: (workspaceSlug: string) =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.PROJECT_MAP_HEALTH, workspaceSlug),
  listProjectMapProposals: (workspaceSlug: string) =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.PROJECT_MAP_PROPOSAL_LIST, workspaceSlug),
  generateProjectMapProposal: (input: ProjectMapProposalGenerateInput) =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.PROJECT_MAP_PROPOSAL_GENERATE, input),
  applyProjectMapProposal: (input: ProjectMapProposalApplyInput) =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.PROJECT_MAP_PROPOSAL_APPLY, input),
  dismissProjectMapProposal: (input: ProjectMapProposalDismissInput) =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.PROJECT_MAP_PROPOSAL_DISMISS, input),
  onProjectMapUpdated: (callback: (event: ProjectMapUpdatedEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: ProjectMapUpdatedEvent): void => callback(payload)
    ipcRenderer.on(MEMORY_IPC_CHANNELS.PROJECT_MAP_UPDATED, listener)
    return () => {
      ipcRenderer.removeListener(MEMORY_IPC_CHANNELS.PROJECT_MAP_UPDATED, listener)
    }
  },
  getMemoryMcpSetupInfo: () =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.GET_MCP_SETUP_INFO),
  getMemoryGraphHealth: (workspaceSlug: string) =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.GRAPH_HEALTH, workspaceSlug),
  proposeMemoryGraphLinks: (workspaceSlug: string) =>
    ipcRenderer.invoke(MEMORY_IPC_CHANNELS.GRAPH_PROPOSE_LINKS, workspaceSlug),

  // ===== 外部控制 / 会话级 API =====
  getExternalApiStatus: () =>
    ipcRenderer.invoke(EXTERNAL_API_IPC_CHANNELS.GET_STATUS),
  updateExternalApiConfig: (input: UpdateExternalApiConfigInput) =>
    ipcRenderer.invoke(EXTERNAL_API_IPC_CHANNELS.UPDATE_CONFIG, input),
  listSessionApiTokens: (sessionId: string) =>
    ipcRenderer.invoke(EXTERNAL_API_IPC_CHANNELS.LIST_SESSION_TOKENS, sessionId),
  listAllSessionApiTokens: () =>
    ipcRenderer.invoke(EXTERNAL_API_IPC_CHANNELS.LIST_ALL_SESSION_TOKENS),
  createSessionApiToken: (input: CreateSessionApiTokenInput) =>
    ipcRenderer.invoke(EXTERNAL_API_IPC_CHANNELS.CREATE_SESSION_TOKEN, input),
  revokeSessionApiToken: (tokenId: string) =>
    ipcRenderer.invoke(EXTERNAL_API_IPC_CHANNELS.REVOKE_SESSION_TOKEN, tokenId),
}

// 将 API 暴露到渲染进程的 window 对象上
contextBridge.exposeInMainWorld('electronAPI', electronAPI)

// 扩展 Window 接口的类型定义
declare global {
  interface Window {
    electronAPI: ElectronAPI
  }
}
