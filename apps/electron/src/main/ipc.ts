/**
 * IPC 处理器模块
 *
 * 负责注册主进程和渲染进程之间的通信处理器
 */

import {
  listSshConfigHosts,
  testSshConnection,
} from '@proma/daemon/lib/ssh-service'
import { sshSessionManager } from '@proma/daemon/lib/ssh-session-manager'
import { sshPortForwardManager } from '@proma/daemon/lib/ssh-port-forward-manager'
import {
  applyExternalApiConfigUpdate,
  ensureExternalApiServerRunning,
  getExternalApiServerStatus,
} from '@proma/daemon/lib/external-api-server'
import {
  createSessionApiToken,
  listAllSessionApiTokens,
  listSessionApiTokens,
  normalizeExternalApiHost,
  revokeSessionApiToken,
} from '@proma/daemon/lib/external-api-token-store'
import { getCollaborationBoard } from '@proma/daemon/lib/agent-collaboration-board'
import {
  logRendererDiagnostic,
  normalizeRendererDiagnosticReport,
} from '@proma/daemon/lib/app-diagnostics-logger'
import type { CollaborationBoardState, DeleteAgentSessionOptions, MemoryMcpSetupInfo } from '@proma/shared'
import { ipcMain, nativeTheme, shell, dialog, BrowserWindow, app, clipboard } from 'electron'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { release as osRelease } from 'node:os'
import { createHash } from 'node:crypto'
import { IPC_CHANNELS, CHANNEL_IPC_CHANNELS, AGENT_IPC_CHANNELS, STEWARD_IPC_CHANNELS, STEWARD_PROJECT_IPC_CHANNELS, STEWARD_RELAY_IPC_CHANNELS, normalizeDelegationPolicy, COMPUTER_USE_IPC_CHANNELS, ENVIRONMENT_IPC_CHANNELS, INSTALLER_IPC_CHANNELS, PROXY_IPC_CHANNELS, GITHUB_RELEASE_IPC_CHANNELS, PERSONA_IPC_CHANNELS, FEISHU_IPC_CHANNELS, DINGTALK_IPC_CHANNELS, SLACK_IPC_CHANNELS, WECHAT_IPC_CHANNELS, AUTOMATION_IPC_CHANNELS, PLANNING_IPC_CHANNELS, VAULT_IPC_CHANNELS, MEMORY_IPC_CHANNELS, PLANNING_CONFLICT_ERROR, MAX_ATTACHMENT_SIZE, normalizePathForCompare, removeMcpServerFromConfig, TERMINAL_IPC_CHANNELS, CHANGE_REQUESTS_IPC_CHANNELS, SSH_IPC_CHANNELS, EXTERNAL_API_IPC_CHANNELS, DIAGNOSTICS_IPC_CHANNELS } from '@proma/shared'
import { USER_PROFILE_IPC_CHANNELS, SETTINGS_IPC_CHANNELS, QUICK_TASK_IPC_CHANNELS, VOICE_DICTATION_IPC_CHANNELS, APP_ICON_IPC_CHANNELS, DOCK_BADGE_IPC_CHANNELS, STORAGE_IPC_CHANNELS, DATA_ROOT_IPC_CHANNELS } from '../types'
import { WEB_SEARCH_IPC_CHANNELS } from '@proma/shared'
import type {
  WebSearchSettingsUpdate,
  WebSearchSettingsView,
  WebSearchTestResult,
} from '@proma/shared'
import type {
  QuickTaskSubmitInput,
  VoiceDictationAudioChunkInput,
  VoiceDictationCommitInput,
  VoiceDictationCommitResult,
  VoiceDictationPreviewInput,
  VoiceDictationResizeInput,
  VoiceDictationSettings,
  VoiceDictationSettingsUpdate,
  VoiceDictationStartInput,
  VoiceDictationStopInput,
  VoiceDictationTestResult,
  VoiceDictationTextDeliveryInput,
  VoiceDictationToggleInput,
  MicPermissionResult,
  DataMigrationProgress,
} from '../types'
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
  FileDialogResult,
  FileOrFolderDialogResult,
  AgentSessionMeta,
  AgentActiveSessionSnapshot,
  AgentSdkMessagesRequest,
  AgentSdkMessagesResponse,
  SetAgentSessionActiveWorktreeInput,
  AgentSendInput,
  AgentThinkingLevel,
  AgentWorkspace,
  SshConfigHostEntry,
  SshCreateDirInput,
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
  AgentSaveFilesInput,
  AgentSaveWorkspaceFilesInput,
  AgentSavedFile,
  AgentAttachDirectoryInput,
  AgentAttachFileInput,
  WorkspaceAttachDirectoryInput,
  WorkspaceAttachFileInput,
  WorkspaceMcpConfig,
  SkillMeta,
  BulkImportSkillsResult,
  BulkImportWorkspaceSelection,
  SkillFileContent,
  WorkspaceCapabilities,
  WorkspaceMemorySummary,
  FileEntry,
  FileSearchResult,
  EnvironmentCheckResult,
  InstallerManifest,
  InstallerDownloadRequest,
  InstallerDownloadResult,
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
  AgentSessionReferenceSearchInput,
  FeishuConfig,
  FeishuBridgeState,
  FeishuTestResult,
  FeishuChatBinding,
  FeishuPresenceReport,
  FeishuUpdateBindingInput,
  FeishuRegisterAppQRCode,
  FeishuRegisterAppStatus,
  FeishuRegisterAppResult,
  DingTalkConfig,
  DingTalkBridgeState,
  DingTalkTestResult,
  SlackTestResult,
  WeChatConfig,
  WeChatBridgeState,
  SDKMessage,
  GetFileDiffInput,
  RevertFileInput,
  FileAccessOptions,
  ResolvedFileUrl,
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
  BrowserViewState,
  BrowserViewLayout,
  BrowserNavigateInput,
  BrowserTabInput,
  BrowserCreateTabInput,
  ComputerUsePreviewState,
  ComputerUseInstallation,
  ExternalApiServerStatus,
  SessionApiTokenSummary,
  CreateSessionApiTokenInput,
  CreateSessionApiTokenResult,
  UpdateExternalApiConfigInput,
  CuaUpdateStatus,
  AgentDelegationPolicy,
} from '@proma/shared'
import type { UserProfile, AppSettings, AppSettingsPatch } from '../types'
import { getRuntimeReady, getRuntimeStatus, getGitRepoStatus, reinitializeRuntime } from '@proma/daemon/lib/runtime-init'
import { ensureDefaultSkillsReady } from '@proma/daemon/lib/default-skills-migration'
import { browserController } from '@proma/daemon/lib/browser-controller'
import { computerUsePreview } from '@proma/daemon/lib/computer-use-preview'
import { getComputerUseInstallationStatus } from '@proma/daemon/lib/computer-use-installation'
import { getCuaUpdateStatus, refreshCuaUpdateStatus } from '@proma/daemon/lib/computer-use-cdn-runtime'
import { acknowledgeTerminalOutput, closeTerminalsForSession, createTerminal, getTerminalSnapshot, killTerminal, resizeTerminal, writeTerminal } from '@proma/daemon/lib/terminal-service'
import { getMainWindow } from '@proma/daemon/lib/main-window-store'
import { resolveBrowserProfileKey } from '@proma/daemon/lib/browser-profile-policy'
import { getUnstagedChanges, invalidateGitDiffCache, revertFile, getDiffContents, listWorktrees, getWorktreeChanges, getMainRepoRoot } from '@proma/daemon/lib/git-diff-service'
import { getSshDiffContents, getSshUnstagedChanges, revertSshFile } from '@proma/daemon/lib/ssh-git-diff-service'
import { registerPromaDirectoryPath, registerPromaFilePath } from '@proma/daemon/lib/local-file-protocol'
import {
  authorizeDiscoveredVault,
  configureVault,
  createUntitledVaultFile,
  createUntitledVaultFileInFolder,
  createVaultFolder,
  discoverVaultCandidates,
  selectDefaultVault,
  getConfiguredVaultFileSystem,
  getVaultSummary,
  setVaultUserContext,
  clearVaultUserContext,
} from '@proma/daemon/lib/vault-service'
import { registerUpdaterIpc } from './lib/updater/updater-ipc'
import {
  listChannels,
  createChannel,
  updateChannel,
  deleteChannel,
  decryptApiKey,
  testChannelDirect,
  fetchModels,
  getChannelById,
  getChannelPlanQuota,
} from '@proma/daemon/lib/channel-manager'
import { loginCodexOAuth, cancelCodexOAuthLogin } from '@proma/daemon/lib/codex-oauth-service'
import { loginGithubCopilotOAuth, cancelGithubCopilotOAuthLogin } from '@proma/daemon/lib/github-copilot-oauth-service'
import { loginXaiOAuth, cancelXaiOAuthLogin } from '@proma/daemon/lib/xai-oauth-service'
import { loginQianwenOAuth, cancelQianwenOAuthLogin, sanitizeQianwenLoginError } from '@proma/daemon/lib/qianwen-oauth-service'
import { openQianwenAuthWindow } from '@proma/daemon/lib/qianwen-auth-window'
import type { QianwenAuthWindowHandle } from '@proma/daemon/lib/qianwen-auth-window'
import { resolvePiReasoningCapability, resolveModelCapabilitySummariesBatch } from '@proma/daemon/lib/adapters/pi-model-registry'
import { serializeCodexCredentials, serializeGithubCopilotCredentials, serializeQianwenPlanQuotaCredentials, serializeXaiCredentials } from '@proma/shared'
import type { ChangeRequestsActionInput } from '@proma/shared'
import type { CodexOAuthLoginMethod, QianwenOAuthDeviceCode } from '@proma/shared'
import type {
  MemoryDreamAutoMode,
  MemoryExportScope,
  MemoryImportApplyInput,
  MemoryOverviewPayload,
  MemoryUpdateTargetInput,
} from '@proma/shared'
import {
  readAttachmentAsBase64,
  openFileDialog,
  openFileOrFolderDialog,
} from './lib/attachment-service'
import { getUserProfile, updateUserProfile } from '@proma/daemon/lib/user-profile-service'
import { getSettings, updateSettings, getMemoryEmbeddingSettings, updateMemoryEmbeddingSettings } from '@proma/daemon/lib/settings-service'
import { promaSelfController } from '@proma/daemon/lib/proma-self-controller'
import { appendCheckoutEntry, checkoutFromActiveWorktree } from '@proma/daemon/lib/session-checkout'
import { handleChangeRequestsAction } from '@proma/daemon/lib/change-request-service'
import { readWorktreeHeadCommit, restoreWorktree } from '@proma/daemon/lib/session-checkout-restore'
import { getPreviewTempDir } from '@proma/daemon/lib/preview-temp-path'
import {
  applyMemoryImportBundle,
  buildMemoryExportBundle,
  deleteMemoryRevision,
  deleteMemoryTarget,
  isValidMemoryRevisionId,
  listMemoryHistory,
  listMemoryOverview,
  normalizeMemoryImportBundle,
  previewMemoryImportBundle,
  readMemoryDocument,
  restoreMemoryRevision,
  searchAllMemory,
  updateMemory,
} from '@proma/daemon/lib/memory-service'
import {
  searchMemoryHybridAsync,
} from '@proma/daemon/lib/memory-local-embedding'
import {
  GRAPH_LINK_PROPOSAL_SUMMARY_PREFIX,
  analyzeWorkspaceMemoryGraph,
  buildDeterministicGraphLinkProposalItems,
  buildGraphLinkProposalSummary,
  isSameGraphLinkProposalItemSet,
} from '@proma/daemon/lib/memory-graph-reconcile'
import {
  applyDreamProposalItems,
  dismissDreamProposal,
  listDreamProposals,
  onMemoryDreamUpdated,
  runMemoryDream,
  submitDreamProposal,
} from '@proma/daemon/lib/memory-dream-service'
import {
  applyProjectMapProposal,
  dismissProjectMapProposal,
  generateProjectMapProposal,
  getProjectMapHealth,
  listProjectMapProposals,
  onProjectMapUpdated,
} from '@proma/daemon/lib/project-map-proposal-service'
import {
  clearTranscriptIndex,
  getTranscriptIndexStatus,
  rebuildWorkspaceTranscriptIndex,
} from '@proma/daemon/lib/transcript-index-service'
import {
  getWorkspaceMemorySettings,
  updateWorkspaceMemorySettings,
} from '@proma/daemon/lib/agent-workspace-manager'
import { writeTextFileAtomic } from '@proma/daemon/lib/safe-file'
import { getSkillUsage } from '@proma/daemon/lib/skill-usage-service'
import { listSessionArtifacts, removeSessionArtifact } from '@proma/daemon/lib/session-artifact-service'
import { setDockBadgeCount } from './lib/dock-badge-service'

import { checkEnvironment } from '@proma/daemon/lib/environment-checker'
import { fetchInstallerManifest, findInstallerSource } from '@proma/daemon/lib/installer-manifest'
import {
  cancelInstallerDownload,
  downloadInstaller,
  launchInstaller,
} from '@proma/daemon/lib/installer-downloader'
import { getProxySettings, saveProxySettings } from '@proma/daemon/lib/proxy-settings-service'
import { detectSystemProxy } from '@proma/daemon/lib/system-proxy-detector'
import {
  listAutomations,
  getAutomation,
  createAutomation,
  getEffectiveAutomationScheduleFields,
  validateExplicitAutomationScheduleFields,
  updateAutomation,
  deleteAutomation,
} from '@proma/daemon/lib/automation-manager'
import { runAutomationNow, broadcastChanged as broadcastAutomationsChanged } from '@proma/daemon/lib/automation-scheduler'
import {
  listTodos,
  getTodo,
  createTodo,
  updateTodo,
  deleteTodo,
  listCalendarEvents,
  createCalendarEvent,
  updateCalendarEvent,
  deleteCalendarEvent,
  listPlanningGroups,
  createPlanningGroup,
  updatePlanningGroup,
  deletePlanningGroup,
  listPlanningTags,
  listActivePlanningReminders,
  acknowledgePlanningReminder,
  snoozePlanningReminder,
  listPlanningSyncProfiles,
  listPlanningNativeConnections,
  connectPlanningNativeConnection,
  disconnectPlanningNativeConnection,
  listPlanningNativeSyncConflicts,
  resolvePlanningNativeSyncConflict,
  savePlanningSyncProfile,
} from '@proma/daemon/lib/planning-manager'
import { broadcastPlanningChanged } from '@proma/daemon/lib/planning-events'
import {
  getPlanningNativeSyncStatus,
  listPlanningNativeSyncTargets,
  listPlanningNativeConnectionTargets,
  requestPlanningNativeSyncAccess,
} from '@proma/daemon/lib/planning-native-sync-service'
import { runPlanningNativeSync } from '@proma/daemon/lib/planning-native-sync-coordinator'
import {
  listAgentSessions,
  listActiveAgentSessions,
  listArchivedAgentSessions,
  countArchivedAgentSessions,
  createAgentSession,
  getAgentSessionMeta,
  getAgentSessionSDKMessagesAsync,
  getAgentSessionSDKMessagesVersioned,
  updateAgentSessionMeta,
  deleteAgentSession,
  moveSessionToWorkspace,
  forkAgentSession,
  autoArchiveAgentSessions,
  cleanupStaleAttachedPaths,
  searchAgentSessionMessages,
  searchAgentSessionReferences,
  resolveAgentCwd,
  buildWorktreeClearUpdates,
} from '@proma/daemon/lib/agent-session-manager'
import { runAgent, stopAgent, stopAgentAndDrain, saveFilesToAgentSession, saveFilesToWorkspaceFiles, isAgentSessionActive, isAgentSessionBusy, listActiveAgentSessionSnapshots, listQueuedAgentMessages, reserveAgentSessionStart, submitOrEnqueueAgentMessage, cancelAgentQueuedMessage, moveAgentQueuedMessage, rewindAgentSession, setVisibleAgentSession, setVisibleEmbeddedAgentSessions, setAgentSessionLiveCompactEnabled, updateAgentSessionLiveCompactControl, resyncLiveCompactForActiveSessions } from '@proma/daemon/lib/agent-service'
import { normalizeVisibleEmbeddedSessionIds } from '@proma/daemon/lib/agent-stream-forwarder'
import { deleteAgentSessionCompletely, releaseAttachedFileWatchers, releaseDirectoryWatcherIfUnreferenced } from '@proma/daemon/lib/agent-session-delete'
import { enableSteward, getStewardConfig, updateStewardConfig } from '@proma/daemon/lib/steward-service'
import { onStewardProjectsChanged, onStewardRelaysChanged, onStewardRelaySettled, onStewardWorkerMessage } from '@proma/daemon/lib/steward-events'
import { cancelStewardRelay, listStewardRelayDtos, processRelayDeliveryOutbox, pruneStewardRelays, toStewardRelayDto } from '@proma/daemon/lib/steward-relay-service'
import {
  assertStewardOriginSession,
} from '@proma/daemon/lib/adapters/pi-steward-tools'
import { resolvePathAgainstAgentCwd } from '@proma/daemon/lib/agent-file-path'
import { askUserService } from '@proma/daemon/lib/agent-ask-user-service'
import { getAgentSessionWorkspacePath, getAgentWorkspacesDir, getBundledCliPath, getBundledDefaultSkillsDir, getConfigDir, getWorkspaceSkillsDir } from '@proma/daemon/lib/config-paths'
import { getCachedDefaultAppInfo, saveCachedDefaultAppInfo } from '@proma/daemon/lib/default-app-cache'
import { calculateStorageStats, cleanupStorage, cleanupTempFiles, scanOrphanData, cleanupOrphanData } from '@proma/daemon/lib/storage-service'
import {
  deleteOldData,
  getDataRootInfo,
  migrateDataRoot,
  preflightDataMigration,
  rollbackDataRoot,
} from '@proma/daemon/lib/data-migration-service'
import {
  listAgentWorkspaces,
  listAgentWorkspacesWithProjectRootStatus,
  createAgentWorkspace,
  updateAgentWorkspace,
  relinkAgentWorkspaceProjectRoot,
  restoreAgentWorkspaceProjectRoot,
  deleteAgentWorkspace,
  reorderAgentWorkspaces,
  ensureDefaultWorkspace,
  getWorkspaceMcpConfig,
  saveWorkspaceMcpConfig,
  getDisabledCliIntegrationIds,
  setCliIntegrationEnabled,
  getAllWorkspaceSkills,
  getOtherWorkspaceSkills,
  setBundledDefaultSkillEnabled,
  forkBundledDefaultSkill,
  getBundledDefaultSkillFolder,
  isBundledDefaultSkill,
  hasWorkspaceLocalSkill,
  readBundledSkillContent,
  BUNDLED_SKILL_READ_ONLY_MESSAGE,
  getWorkspaceCapabilities,
  getAgentWorkspace,
  getProjectFilesPath,
  deleteWorkspaceSkill,
  batchImportSkillsFromWorkspaces,
  updateSkillFromSource,
  getWorkspaceSkillFolder,
  readWorkspaceSkillContent,
  writeWorkspaceSkillContent,
  toggleWorkspaceSkill,
  listSkillFiles,
  readSkillFile,
  writeSkillFile,
  createSkillEntry,
  deleteSkillEntry,
  renameSkillEntry,
  getWorkspaceMemorySummary,
  readWorkspaceAgentsMd,
  writeWorkspaceAgentsMd,
  listWorkspaceAutoMemoryFiles,
  readWorkspaceAutoMemoryFile,
  writeWorkspaceAutoMemoryFile,
  getWorkspaceAttachedDirectories,
  getWorkspaceAttachedFiles,
  attachWorkspaceDirectory,
  attachWorkspaceFile,
  detachWorkspaceDirectory,
  detachWorkspaceFile,
  getWorktreeRepos,
  cleanupStaleWorkspaceAttachedPaths,
} from '@proma/daemon/lib/agent-workspace-manager'
import {
  assertNotUserGlobalSkill,
  getUserGlobalSkills,
  isUserGlobalSkillSlug,
  readUserGlobalSkillContent,
  setUserGlobalSkillEnabled,
} from '@proma/daemon/lib/user-global-skills'
import { movePathSafely } from '@proma/daemon/lib/file-move-service'
import { subscribeWorkspaceMemoryChanges } from '@proma/daemon/lib/workspace-memory-change-watcher'
import { deleteMcpCredential, startMcpOAuth, saveMcpApiKey, saveMcpOAuthClientSecret } from '@proma/daemon/lib/mcp-oauth-service'

/** Renderer-scoped refcounted subscriptions; disposed on explicit tab cleanup or renderer destruction. */
const workspaceMemoryWatchSubscriptions = new Map<number, Map<string, { count: number; unsubscribe: () => void }>>()
const workspaceMemoryWatchDestroyedListeners = new Set<number>()

/**
 * 每次保存或刷新都会推进工作区代数，使较早的异步 MCP 刷新不能回写较新的配置。
 * 该代数仅用于进程内竞态保护，不写入用户的 mcp.json。
 */
const workspaceMcpRefreshGenerations = new Map<string, number>()
const workspaceMcpPendingValidations = new Map<string, Map<string, import('@proma/shared').McpServerEntry>>()

function advanceWorkspaceMcpRefreshGeneration(workspaceSlug: string): number {
  const generation = (workspaceMcpRefreshGenerations.get(workspaceSlug) ?? 0) + 1
  workspaceMcpRefreshGenerations.set(workspaceSlug, generation)
  return generation
}

function getWorkspaceMcpPendingValidation(workspaceSlug: string, name: string): import('@proma/shared').McpServerEntry | undefined {
  return workspaceMcpPendingValidations.get(workspaceSlug)?.get(name)
}

function setWorkspaceMcpPendingValidation(workspaceSlug: string, name: string, entry: import('@proma/shared').McpServerEntry): void {
  const pending = workspaceMcpPendingValidations.get(workspaceSlug) ?? new Map<string, import('@proma/shared').McpServerEntry>()
  pending.set(name, entry)
  workspaceMcpPendingValidations.set(workspaceSlug, pending)
}

function clearWorkspaceMcpPendingValidation(workspaceSlug: string, name: string): void {
  const pending = workspaceMcpPendingValidations.get(workspaceSlug)
  if (!pending) return
  pending.delete(name)
  if (pending.size === 0) workspaceMcpPendingValidations.delete(workspaceSlug)
}

function clearMissingWorkspaceMcpPendingValidations(workspaceSlug: string, serverNames: ReadonlySet<string>): void {
  const pending = workspaceMcpPendingValidations.get(workspaceSlug)
  if (!pending) return
  for (const name of pending.keys()) {
    if (!serverNames.has(name)) pending.delete(name)
  }
  if (pending.size === 0) workspaceMcpPendingValidations.delete(workspaceSlug)
}

function isWorkspaceMcpRefreshCurrent(workspaceSlug: string, generation: number): boolean {
  return workspaceMcpRefreshGenerations.get(workspaceSlug) === generation
}

function stopWorkspaceMemoryWatch(webContentsId: number, workspaceSlug: string, force = false): void {
  const subscriptions = workspaceMemoryWatchSubscriptions.get(webContentsId)
  const entry = subscriptions?.get(workspaceSlug)
  if (!entry) return
  if (!force && entry.count > 1) {
    entry.count -= 1
    return
  }
  entry.unsubscribe()
  subscriptions?.delete(workspaceSlug)
  if (subscriptions?.size === 0) workspaceMemoryWatchSubscriptions.delete(webContentsId)
}

import {
  getPersonaConfig,
  createPersona,
  updatePersona,
  deletePersona,
  setDefaultPersona,
  importPersonaMarkdown,
  exportPersonaMarkdown,
} from '@proma/daemon/lib/persona-manager'
import { buildSystemPrompt } from '@proma/daemon/lib/agent-prompt-builder'
import {
  listReleases as listGitHubReleases,
  getReleaseByTag,
} from '@proma/daemon/lib/github-release-service'
import { watchAttachedDirectory } from '@proma/daemon/lib/workspace-watcher'
import {
  getFeishuConfig,
  getDecryptedAppSecret,
  getFeishuMultiBotConfig,
  saveFeishuBotConfig,
  removeFeishuBot,
  getDecryptedBotAppSecret,
} from '@proma/daemon/lib/feishu-config'
import { feishuBridgeManager } from '@proma/daemon/lib/feishu-bridge-manager'
import { syncFeishuSyncSleepBlocker } from '@proma/daemon/lib/feishu-sleep-blocker'
import { presenceService } from '@proma/daemon/lib/feishu-presence'
import { getDingTalkConfig, getDecryptedClientSecret, getDingTalkMultiBotConfig, saveDingTalkBotConfig, removeDingTalkBot, getDecryptedBotClientSecret } from '@proma/daemon/lib/dingtalk-config'
import { listShallowDirectory } from '@proma/daemon/lib/directory-listing'
import { dingtalkBridgeManager } from '@proma/daemon/lib/dingtalk-bridge-manager'
import { redactSensitiveLogValue } from '@proma/daemon/lib/bridge-log-redaction'
import {
  getSlackSettingsConfig,
  removeSlackBot,
  saveSlackBotConfig,
  toSlackBotSettingsConfig,
} from '@proma/daemon/lib/slack-config'
import { slackBridgeManager } from '@proma/daemon/lib/slack-bridge-manager'
import { buildSlackManifest } from '@proma/daemon/lib/slack/manifest'
import { getWeChatConfig } from '@proma/daemon/lib/wechat-config'
import { wechatBridge } from '@proma/daemon/lib/wechat-bridge'

/** 已知编辑器应用名称白名单（macOS） */
const KNOWN_EDITORS = [
  'Visual Studio Code', 'Cursor', 'Sublime Text', 'Windsurf',
  'Zed', 'CotEditor', 'IntelliJ IDEA', 'Xcode', 'TextEdit',
]

/**
 * 检查路径是否在允许的目录范围内（解析 symlink）
 *
 * extraAllowedPaths 来自 renderer 的 basePaths（用户通过 UI 附加的目录），
 * 虽然 renderer 不可信，但附加目录功能本身就允许用户授权 workspaces 外的路径访问。
 * 攻击者需要先控制 renderer 才能伪造 basePaths，此时已有更大的攻击面。
 */
function realpathOrResolve(path: string): string {
  try {
    return realpathSync(resolve(path))
  } catch {
    return resolve(path)
  }
}

function getAuthorizedRoots(options?: FileAccessOptions): string[] {
  const roots: string[] = [
    getAgentWorkspacesDir(),
    getPreviewTempDir(),
  ]

  const workspaceSlugs = new Set<string>()

  if (options?.sessionId) {
    const meta = getAgentSessionMeta(options.sessionId)
    if (meta?.attachedDirectories) {
      roots.push(...meta.attachedDirectories)
    }
    if (meta?.activeWorktree?.path) {
      roots.push(meta.activeWorktree.path)
    }
    if (meta?.attachedFiles) {
      roots.push(...meta.attachedFiles)
    }
    if (meta?.workspaceId) {
      const workspace = getAgentWorkspace(meta.workspaceId)
      if (workspace?.slug) workspaceSlugs.add(workspace.slug)
    }
  }

  if (options?.workspaceSlug) {
    workspaceSlugs.add(options.workspaceSlug)
  }

  for (const slug of workspaceSlugs) {
    roots.push(getProjectFilesPath(slug))
    roots.push(...getWorkspaceAttachedDirectories(slug))
    roots.push(...getWorkspaceAttachedFiles(slug))
  }

  return roots
}

function isUnderRoot(resolvedPath: string, root: string): boolean {
  const resolvedRoot = realpathOrResolve(root)
  const relativePath = relative(resolvedRoot, resolvedPath)
  return relativePath === '' || (
    relativePath !== '..'
    && !relativePath.startsWith(`..${sep}`)
    && !isAbsolute(relativePath)
  )
}

function isPathAllowed(filePath: string, options?: FileAccessOptions): boolean {
  let resolved: string
  try {
    resolved = realpathSync(resolve(filePath))
  } catch {
    return false
  }
  // 文件面板应反映 Agent 实际可访问的路径。调用方已明确开启 unrestricted 时，
  // 保留 realpath 校验以拒绝不存在的目标，但不再按会话附件重复收窄范围。
  if (options?.unrestricted) return true
  return getAuthorizedRoots(options).some((root) => isUnderRoot(resolved, root))
}

async function getResolvedAuthorizedRoots(options?: FileAccessOptions): Promise<string[]> {
  const roots = getAuthorizedRoots(options)
  return Promise.all(roots.map(async (root) => {
    try {
      return await realpath(resolve(root))
    } catch {
      return resolve(root)
    }
  }))
}

function isResolvedPathAllowed(resolvedPath: string, resolvedRoots: readonly string[]): boolean {
  return resolvedRoots.some((root) => {
    const relativePath = relative(root, resolvedPath)
    return relativePath === '' || (
      relativePath !== '..'
      && !relativePath.startsWith(`..${sep}`)
      && !isAbsolute(relativePath)
    )
  })
}

function normalizeFileAccessOptions(value?: FileAccessOptions | string[]): FileAccessOptions | undefined {
  if (!value || Array.isArray(value) || typeof value !== 'object') return undefined
  return {
    sessionId: typeof value.sessionId === 'string' ? value.sessionId : undefined,
    workspaceSlug: typeof value.workspaceSlug === 'string' ? value.workspaceSlug : undefined,
    workspaceSkillSlug: typeof value.workspaceSkillSlug === 'string' ? value.workspaceSkillSlug : undefined,
    legacySkillFilePath: typeof value.legacySkillFilePath === 'string' ? value.legacySkillFilePath : undefined,
    candidateBasePaths: Array.isArray(value.candidateBasePaths)
      ? value.candidateBasePaths.filter((p): p is string => typeof p === 'string' && p.length > 0)
      : undefined,
    unrestricted: value.unrestricted === true,
  }
}

function getWorkspaceSlugsForAccess(options?: FileAccessOptions): string[] {
  const workspaceSlugs = new Set<string>()
  if (options?.sessionId) {
    const meta = getAgentSessionMeta(options.sessionId)
    if (meta?.workspaceId) {
      const workspace = getAgentWorkspace(meta.workspaceId)
      if (workspace?.slug) workspaceSlugs.add(workspace.slug)
    }
  }
  if (options?.workspaceSlug) {
    workspaceSlugs.add(options.workspaceSlug)
  }
  return Array.from(workspaceSlugs)
}

function getManagedSkillBasePath(options?: FileAccessOptions): string | undefined {
  const workspaceSlug = options?.workspaceSkillSlug
  if (!workspaceSlug || !getWorkspaceSlugsForAccess(options).includes(workspaceSlug)) return undefined
  const workspace = listAgentWorkspaces().find((item) => item.slug === workspaceSlug)
  return workspace ? getWorkspaceSkillsDir(workspace.slug) : undefined
}

/** 内置 Skill 共享只读；用户全局 Skill 由用户自行管理，两者都不能通过 Proma 写接口修改。 */
function assertSkillMutable(workspaceSlug: string, skillSlug: string): void {
  if (hasWorkspaceLocalSkill(workspaceSlug, skillSlug)) return
  if (isBundledDefaultSkill(skillSlug)) throw new Error(BUNDLED_SKILL_READ_ONLY_MESSAGE)
  assertNotUserGlobalSkill(skillSlug)
}

/** 定位 UI 可打开的真实 Skill 目录：工作区本地优先，其次内置共享根（只读）；用户全局拒绝。 */
function resolveSkillFolderForUi(workspaceSlug: string, skillSlug: string): string {
  if (hasWorkspaceLocalSkill(workspaceSlug, skillSlug)) {
    return getWorkspaceSkillFolder(workspaceSlug, skillSlug)
  }
  const bundledFolder = getBundledDefaultSkillFolder(skillSlug)
  if (bundledFolder) return bundledFolder
  assertNotUserGlobalSkill(skillSlug)
  return getWorkspaceSkillFolder(workspaceSlug, skillSlug)
}

/**
 * 可作为相对路径根或 HTML 资源根的显式目录授权。
 * 不包含 getAgentWorkspacesDir() 这种聚合根，避免单个会话/文件的权限借聚合根横向扩张。
 */
function getExplicitPreviewDirectoryRoots(options?: FileAccessOptions): string[] {
  const roots: string[] = []
  const add = (path?: string): void => {
    if (path && !roots.includes(path)) roots.push(path)
  }

  add(getAgentCwdForFileAccess(options))
  // 应用自管的临时预览目录：剪贴板长文本草稿与 Office/PDF 临时页面都写在这里。
  // 它们不在会话 cwd 下，但点击剪贴板附件时需要在右侧面板正常内联预览。
  add(getPreviewTempDir())
  const managedSkillBasePath = getManagedSkillBasePath(options)
  add(managedSkillBasePath)
  add(getBundledDefaultSkillsDir())
  add(getLegacySkillBasePath(options))

  if (options?.sessionId) {
    const meta = getAgentSessionMeta(options.sessionId)
    if (meta?.attachedDirectories) meta.attachedDirectories.forEach(add)
    add(meta?.activeWorktree?.path)
    if (meta?.workspaceId) {
      const workspace = getAgentWorkspace(meta.workspaceId)
      if (workspace) add(getAgentSessionWorkspacePath(workspace.slug, options.sessionId))
    }
  }

  for (const slug of getWorkspaceSlugsForAccess(options)) {
    add(getProjectFilesPath(slug))
    getWorkspaceAttachedDirectories(slug).forEach(add)
  }
  return roots
}

function getExplicitPreviewFilePaths(options?: FileAccessOptions): string[] {
  const files: string[] = []
  const add = (path?: string): void => {
    if (path && !files.includes(path)) files.push(path)
  }

  if (options?.sessionId) {
    getAgentSessionMeta(options.sessionId)?.attachedFiles?.forEach(add)
  }
  for (const slug of getWorkspaceSlugsForAccess(options)) {
    getWorkspaceAttachedFiles(slug).forEach(add)
  }
  return files
}

function isExplicitPreviewDirectoryPath(path: string, options?: FileAccessOptions): boolean {
  if (options?.unrestricted) return true
  const resolved = realpathOrResolve(path)
  return getExplicitPreviewDirectoryRoots(options).some((root) => isUnderRoot(resolved, root))
}

/** 预览文件必须属于显式目录根，或恰好是当前会话/工作区附加的单一文件。 */
function isExplicitPreviewFilePath(path: string, options?: FileAccessOptions): boolean {
  if (options?.unrestricted) return true
  const resolved = realpathOrResolve(path)
  if (getExplicitPreviewDirectoryRoots(options).some((root) => isUnderRoot(resolved, root))) return true
  return getExplicitPreviewFilePaths(options).some((file) => realpathOrResolve(file) === resolved)
}

function getAllowedCandidateBasePaths(options?: FileAccessOptions): string[] | undefined {
  const allowed = (getPreviewCandidateBasePaths(options) ?? []).filter((p) => isExplicitPreviewDirectoryPath(p, options))
  return allowed.length > 0 ? allowed : undefined
}

function getLegacySkillBasePath(options?: FileAccessOptions): string | undefined {
  const legacyFilePath = options?.legacySkillFilePath
  if (!legacyFilePath) return undefined
  const normalized = legacyFilePath.replace(/\\/g, '/')
  return normalized.match(/^(.*\/skills)\/[^/]+\/SKILL\.md$/i)?.[1]
}

function getPreviewCandidateBasePaths(options?: FileAccessOptions): string[] | undefined {
  const bases = options?.candidateBasePaths?.filter((p) => typeof p === 'string' && p.length > 0) ?? []
  // Agent 文本中的相对路径默认相对实际运行 cwd，而不是仅相对 session workbench。
  // 这覆盖 project / session / active worktree 三种 Agent CWD 模式；显式的 managed
  // Skill 定位器例外，它仅服务于 Skill 自身的相对资源，必须优先保持可迁移语义。
  const agentCwd = getAgentCwdForFileAccess(options)
  if (agentCwd && !bases.includes(agentCwd)) bases.unshift(agentCwd)
  const managedSkillBasePath = getManagedSkillBasePath(options)
  if (managedSkillBasePath && !bases.includes(managedSkillBasePath)) {
    bases.unshift(managedSkillBasePath)
  }
  const legacySkillBasePath = getLegacySkillBasePath(options)
  if (legacySkillBasePath && !bases.includes(legacySkillBasePath)) {
    bases.push(legacySkillBasePath)
  }
  return bases.length > 0 ? bases : undefined
}

/** Resolve preview-only relative paths before handing them to OS-level file actions. */
async function resolveFileAccessPath(filePath: string, options?: FileAccessOptions): Promise<string> {
  const [{ resolve }, { resolveFilePath }] = await Promise.all([
    import('node:path'),
    import('@proma/daemon/lib/file-preview-service'),
  ])
  return resolveFilePath(filePath, getPreviewCandidateBasePaths(options)) ?? resolve(filePath)
}

/** 所有内联预览在注册文件 URL 或读取内容前，都必须验证最终 realpath 的授权范围。 */
async function resolveAuthorizedPreviewPath(filePath: string, options?: FileAccessOptions): Promise<string | null> {
  const { isAbsolutePreviewPath, resolveFilePath } = await import('@proma/daemon/lib/file-preview-service')
  const candidateBasePaths = (getPreviewCandidateBasePaths(options) ?? [])
    .filter((basePath) => isExplicitPreviewDirectoryPath(basePath, options))
  const resolved = resolveFilePath(filePath, candidateBasePaths)
  if (!resolved || !isExplicitPreviewFilePath(resolved, options)) return null

  // 相对引用必须留在最初的显式候选目录中。聚合工作区授权不能让绝对或
  // 相对预览横向扩张到其他会话；绝对路径同样只接受当前会话的显式目录/文件授权。
  if (!isAbsolutePreviewPath(filePath) && !options?.unrestricted) {
    const realResolved = realpathOrResolve(resolved)
    if (!candidateBasePaths.some((basePath) => isUnderRoot(realResolved, basePath))) return null
  }
  return resolved
}

/** 当前 Agent 的 Write/Edit 相对路径必须按实际运行 cwd 解析。 */
function getAgentCwdForFileAccess(options?: FileAccessOptions): string | undefined {
  if (!options?.sessionId) return undefined
  const session = getAgentSessionMeta(options.sessionId)
  if (!session?.workspaceId) return undefined
  const workspace = getAgentWorkspace(session.workspaceId)
  return resolveAgentCwd(workspace, session.id, session.agentCwdMode, session.activeWorktree)
}

async function getAccessRootMainRepo(root: string): Promise<string | null> {
  if (!existsSync(root)) return null
  let probePath = root
  try {
    const stats = statSync(probePath)
    if (stats.isFile()) probePath = dirname(probePath)
  } catch {
    return null
  }
  return getMainRepoRoot(probePath)
}

function ensurePathAllowed(filePath: string, options?: FileAccessOptions): boolean {
  if (isPathAllowed(filePath, options)) return true
  console.warn('[IPC] 拒绝越界路径:', filePath)
  return false
}

/**
 * 在 ensurePathAllowed 基础上，额外放行「已授权仓库的 worktree」。
 *
 * worktree 常被放在主仓库之外（如 ~/proma-dev/worktrees/xxx），其路径不在任何
 * 授权根下，会被 ensurePathAllowed 拒绝。但只要它回溯到的主仓库已被授权，就应放行。
 * 用 git 自身背书（--git-common-dir），避免粗暴跳过安全检查。
 */
async function ensurePathAllowedWithWorktree(filePath: string, options?: FileAccessOptions): Promise<boolean> {
  if (isPathAllowed(filePath, options)) return true
  const mainRepo = await getMainRepoRoot(filePath)
  if (mainRepo && isPathAllowed(mainRepo, options)) return true
  if (mainRepo) {
    const targetMainRepo = normalizePathForCompare(realpathOrResolve(mainRepo))
    for (const root of getAuthorizedRoots(options)) {
      const authorizedMainRepo = await getAccessRootMainRepo(root)
      if (!authorizedMainRepo) continue
      const authorizedRoot = normalizePathForCompare(realpathOrResolve(authorizedMainRepo))
      if (authorizedRoot === targetMainRepo) return true
    }
    for (const workspaceSlug of getWorkspaceSlugsForAccess(options)) {
      let repos: import('@proma/shared').WorkspaceWorktreeRepo[]
      try {
        repos = await getWorktreeRepos(workspaceSlug)
      } catch {
        continue
      }
      for (const repo of repos) {
        const repoMain = await getMainRepoRoot(repo.repoPath)
        const repoRoot = normalizePathForCompare(realpathOrResolve(repoMain ?? repo.repoPath))
        if (repoRoot === targetMainRepo) return true
      }
    }
  }
  console.warn('[IPC] 拒绝越界路径:', filePath)
  return false
}

/**
 * 注册 IPC 处理器
 *
 * 注册的通道：
 * - runtime:get-status: 获取运行时状态
 * - git:get-repo-status: 获取指定目录的 Git 仓库状态
 * - channel:*: 渠道管理相关
 * - file:*: 通用文件读取、另存与文件选择对话框
 */
/**
 * 打包内置资源目录
 * dev: __dirname/resources（build:resources 阶段拷贝）
 * prod: process.resourcesPath（electron-builder extraResources 产物）
 */
function getBundledResourcesDir(): string {
  return app.isPackaged ? process.resourcesPath : join(__dirname, 'resources')
}

/**
 * 默认 App 探测结果按文件后缀缓存，避免反复 spawn Swift / 注册表查询。
 * 成功结果会落盘；失败只做短暂内存冷却，避免一次瞬时失败导致整会话都隐藏按钮。
 */
const defaultAppCache = new Map<string, import('@proma/shared').DefaultAppInfo>()
const defaultAppFailureCache = new Map<string, number>()
const DEFAULT_APP_FAILURE_RETRY_MS = 60_000

function extOf(filePath: string): string {
  const base = filePath.split(/[\\/]/).pop() ?? ''
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot).toLowerCase() : ''
}

async function getAppIconDataUrl(appPath: string): Promise<string> {
  // macOS: 用 sips 把 App bundle 的 .icns 转成 64×64 PNG 再读。
  // 不要用 nativeImage.createFromPath(.icns) + resize ——某些 Electron 版本对多分辨率 .icns
  // resize 时会 SIGTRAP 直接崩主进程。
  if (process.platform === 'darwin' && appPath.endsWith('.app')) {
    const dataUrl = await getMacAppIconViaSips(appPath)
    if (dataUrl) return dataUrl
  }

  const icon = await app.getFileIcon(appPath, { size: 'large' })
  if (icon.isEmpty()) return ''
  return icon.toDataURL()
}

async function getMacAppIconViaSips(appPath: string): Promise<string> {
  const { existsSync, readFileSync, unlinkSync, mkdtempSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')

  // 找 .icns 文件
  const resourcesDir = join(appPath, 'Contents', 'Resources')
  const plistPath = join(appPath, 'Contents', 'Info.plist')
  let iconName: string | null = null
  if (existsSync(plistPath)) {
    const r = await runCmd('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIconFile', plistPath], { timeoutMs: 2000 })
    if (r.status === 0) iconName = r.stdout.trim()
  }
  const candidates: string[] = []
  if (iconName) candidates.push(join(resourcesDir, iconName.endsWith('.icns') ? iconName : `${iconName}.icns`))
  candidates.push(join(resourcesDir, 'AppIcon.icns'), join(resourcesDir, 'app.icns'), join(resourcesDir, 'icon.icns'))
  const icnsPath = candidates.find((p) => existsSync(p))
  if (!icnsPath) return ''

  const tmp = mkdtempSync(join(tmpdir(), 'proma-icon-'))
  const outPath = join(tmp, 'icon.png')
  try {
    const r = await runCmd('sips', ['-s', 'format', 'png', '-Z', '64', icnsPath, '--out', outPath], { timeoutMs: 4000 })
    if (r.status !== 0 || !existsSync(outPath)) return ''
    const buf = readFileSync(outPath)
    return `data:image/png;base64,${buf.toString('base64')}`
  } finally {
    try { if (existsSync(outPath)) unlinkSync(outPath) } catch { /* ignore */ }
  }
}

/** 异步执行外部命令，超时即 kill；不经 shell，避免 shell 元字符注入。 */
async function runCmd(
  bin: string,
  args: string[],
  opts: { timeoutMs?: number; stdin?: string } = {},
): Promise<{ status: number | null; stdout: string }> {
  const { spawn } = await import('node:child_process')
  const { timeoutMs = 4000, stdin } = opts
  return new Promise((resolvePromise) => {
    const child = spawn(bin, args, {
      stdio: [stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'ignore'],
    })
    let stdout = ''
    let settled = false
    const finish = (status: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise({ status, stdout })
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      finish(null)
    }, timeoutMs)
    child.on('error', () => finish(null))
    child.on('close', (code) => finish(code))
    if (child.stdout) {
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => { stdout += chunk })
    }
    if (stdin !== undefined && child.stdin) {
      child.stdin.end(stdin)
    }
  })
}

type CliCommandResult = { status: number | null; stdout: string }
type CliCommandRunner = (bin: string, args: string[], opts: { timeoutMs?: number }) => Promise<CliCommandResult>

/**
 * npm-installed CLIs are commonly exposed as .cmd shims on Windows. Keep the
 * cmd.exe path isolated to fixed catalog commands instead of enabling a shell
 * for the general-purpose runCmd helper.
 */
export function getCliProbeInvocation(
  bin: string,
  args: string[],
  platform = process.platform,
  comSpec = process.env.ComSpec,
): { bin: string; args: string[] } {
  if (platform !== 'win32') return { bin, args }
  return {
    bin: comSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', [bin, ...args].join(' ')],
  }
}

async function runCliCommand(bin: string, args: string[], opts: { timeoutMs?: number }): Promise<CliCommandResult> {
  const invocation = getCliProbeInvocation(bin, args)
  return runCmd(invocation.bin, invocation.args, opts)
}

/**
 * 生成 MCP 可运行配置的稳定摘要。摘要只用于内存中比较，绝不记录或返回，避免暴露 headers/env 中的敏感值。
 */
export function getMcpEntryFingerprint(entry: import('@proma/shared').McpServerEntry): string {
  const sortedEntries = (record: Record<string, string> | undefined): Array<[string, string]> =>
    Object.entries(record ?? {}).sort(([left], [right]) => left.localeCompare(right))

  const canonical = {
    type: entry.type,
    command: entry.command ?? null,
    args: entry.args ? [...entry.args] : null,
    url: entry.url ?? null,
    headers: sortedEntries(entry.headers),
    env: sortedEntries(entry.env),
    timeout: entry.timeout ?? null,
    enabled: entry.enabled,
    isBuiltin: entry.isBuiltin ?? false,
  }
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

/**
 * Validates an enabled candidate while the persisted entry remains disabled. If
 * the configuration changed while validation was in flight, return that latest
 * snapshot instead of overwriting it. A failed validation is persisted as a
 * disabled entry, so invalid MCPs are never loaded by the runtime.
 */
async function validateAndConditionallyPersistMcp(
  workspaceSlug: string,
  name: string,
  candidateEntry: import('@proma/shared').McpServerEntry,
  expectedPersistedFingerprint: string,
  expectedRefreshGeneration: number,
): Promise<import('@proma/shared').McpConnectionMutationResult> {
  const { validateMcpServer } = await import('@proma/daemon/lib/mcp-validator')
  const result = await validateMcpServer(name, candidateEntry, workspaceSlug)
  const verification = {
    success: result.valid,
    message: result.valid ? (result.message ?? 'MCP 连接成功') : (result.reason ?? 'MCP 连接失败'),
  }
  const current = getWorkspaceMcpConfig(workspaceSlug)
  const currentEntry = current.servers[name]
  if (
    !isWorkspaceMcpRefreshCurrent(workspaceSlug, expectedRefreshGeneration) ||
    !currentEntry ||
    getMcpEntryFingerprint(currentEntry) !== expectedPersistedFingerprint
  ) {
    return { config: current, verification }
  }

  const nextEntry = {
    ...candidateEntry,
    enabled: verification.success,
    lastTestResult: { ...verification, timestamp: Date.now() },
  }
  const config = { servers: { ...current.servers, [name]: nextEntry } }
  clearWorkspaceMcpPendingValidation(workspaceSlug, name)
  saveWorkspaceMcpConfig(workspaceSlug, config)
  return { config, verification }
}

async function runCliProbe(
  runner: CliCommandRunner,
  bin: string,
  args: string[],
): Promise<CliCommandResult> {
  try {
    return await runner(bin, args, { timeoutMs: 2_000 })
  } catch {
    return { status: null, stdout: '' }
  }
}

/**
 * `dws auth status --format json` 是官方的非交互认证探测。只接受其完整、成功且 token 有效的结果；
 * 不读取、返回或持久化 CLI 输出中的任何身份字段。
 */
function isDingTalkCliAuthenticated(result: CliCommandResult): boolean {
  if (result.status !== 0) return false

  try {
    const status = JSON.parse(result.stdout) as {
      success?: unknown
      authenticated?: unknown
      token_valid?: unknown
    }
    return status.success === true && status.authenticated === true && status.token_valid === true
  } catch {
    return false
  }
}

/**
 * 仅将可由 CLI 本身的认证探测确认的集成标记为已连接；命令不存在、超时、未认证和未知探测均保守为 false。
 */
export async function getCliIntegrationStatuses(
  runner: CliCommandRunner = runCliCommand,
  disabledIds: ReadonlySet<string> = new Set(),
): Promise<import('@proma/shared').CliIntegrationStatus[]> {
  const [wecom, dingtalk, github, feishu] = await Promise.all([
    runCliProbe(runner, 'wecom-cli', ['auth', 'show', '--status']),
    runCliProbe(runner, 'dws', ['auth', 'status', '--format', 'json']),
    runCliProbe(runner, 'gh', ['auth', 'status', '--active']),
    runCliProbe(runner, 'lark-cli', ['auth', 'status', '--verify']),
  ])

  return [
    { id: 'wecom-cli', connected: wecom.status === 0 && wecom.stdout.trim().toLowerCase() === 'authorized', enabled: !disabledIds.has('wecom-cli') },
    { id: 'dingtalk-cli', connected: isDingTalkCliAuthenticated(dingtalk), enabled: !disabledIds.has('dingtalk-cli') },
    { id: 'github-cli', connected: github.status === 0, enabled: !disabledIds.has('github-cli') },
    { id: 'feishu-cli', connected: feishu.status === 0, enabled: !disabledIds.has('feishu-cli') },
  ]
}

function parseWindowsRegistryValue(stdout: string): string {
  for (const line of stdout.split(/\r?\n/)) {
    const match = line.match(/\s+REG_\w+\s+(.+)$/)
    if (match?.[1]) return match[1].trim()
  }
  return ''
}

function expandWindowsEnvPath(filePath: string): string {
  return filePath.replace(/%([^%]+)%/g, (token, name: string) => {
    const foundKey = Object.keys(process.env).find((key) => key.toLowerCase() === name.toLowerCase())
    return foundKey ? process.env[foundKey] ?? token : token
  })
}

function parseWindowsExecutablePath(command: string): string {
  const match = command.match(/"([^"]+\.exe)"|([^\s"]+\.exe)/i)
  return expandWindowsEnvPath((match?.[1] || match?.[2] || '').trim())
}

function isSafeWindowsProgId(progId: string): boolean {
  return /^[a-zA-Z0-9_.+-]+$/.test(progId)
}

async function getWindowsDefaultAppCommand(progId: string): Promise<string> {
  if (!isSafeWindowsProgId(progId)) return ''

  const registryResult = await runCmd('reg', [
    'query',
    `HKCR\\${progId}\\shell\\open\\command`,
    '/ve',
  ])
  const registryCommand = parseWindowsRegistryValue(registryResult.stdout)
  if (registryCommand) return registryCommand

  const ftypeResult = await runCmd('cmd', ['/c', `ftype ${progId}`])
  return (ftypeResult.stdout || '').split('=').slice(1).join('=').trim()
}

async function getWindowsDefaultAppInfo(filePath: string): Promise<{ appPath: string; appName: string; isUwp?: boolean } | null> {
  const ext = extOf(filePath)
  // ext 来自渲染进程的 filePath，必须严格校验：cmd /c "assoc ${ext}" 中 & | > < 等会触发命令链
  if (!/^\.[a-zA-Z0-9]+$/.test(ext)) {
    console.log('[DefaultApp] ext 校验失败:', ext)
    return null
  }

  const userChoiceResult = await runCmd('reg', [
    'query',
    `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\${ext}\\UserChoice`,
    '/v',
    'ProgId',
  ])
  let progId = parseWindowsRegistryValue(userChoiceResult.stdout)
  console.log('[DefaultApp] ext=%s UserChoice progId=%s', ext, progId)

  if (!progId) {
    const assoc = await runCmd('cmd', ['/c', `assoc ${ext}`])
    progId = (assoc.stdout || '').split('=').slice(1).join('=').trim()
    console.log('[DefaultApp] assoc fallback progId=%s', progId)
  }
  // 第三 fallback：HKCU OpenWithList MRU（取最近使用的 exe，与 Windows 设置显示一致）
  if (!progId) {
    const mruResult = await runCmd('reg', [
      'query',
      `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\${ext}\\OpenWithList`,
    ])
    const mruLine = mruResult.stdout.split(/\r?\n/).find((l) => /\s+MRUList\s+REG_SZ\s+/.test(l))
    const mruOrder = mruLine?.split(/\s+REG_SZ\s+/)[1]?.trim() ?? ''
    if (mruOrder) {
      const firstKey = mruOrder[0]
      const exeLine = mruResult.stdout.split(/\r?\n/).find((l) => new RegExp(`\\s+${firstKey}\\s+REG_SZ\\s+`).test(l))
      const exeName = exeLine?.split(/\s+REG_SZ\s+/)[1]?.trim() ?? ''
      if (exeName && /^[a-zA-Z0-9 _.+()-]+\.exe$/i.test(exeName)) {
        // 从 App Paths 把 exe 名转成 progId（取 exe 对应的 HKCR 下注册的 ProgId）
        // 直接用 exe 名（去掉 .exe）当 appName，appPath 从 App Paths 查
        const appName = exeName.replace(/\.exe$/i, '')
        const apResult = await runCmd('reg', [
          'query', `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exeName}`, '/ve',
        ])
        let exePath = parseWindowsRegistryValue(apResult.stdout)
        if (!exePath) {
          const apResult2 = await runCmd('reg', [
            'query', `HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exeName}`, '/ve',
          ])
          exePath = parseWindowsRegistryValue(apResult2.stdout)
        }
        console.log('[DefaultApp] OpenWithList MRU fallback: exe=%s path=%s', exeName, exePath)
        if (exePath) return { appPath: exePath, appName }
      }
    }
  }
  // 第四 fallback：HKCU OpenWithProgids（无 UserChoice 但有文件类型关联时）
  if (!progId) {
    const owpResult = await runCmd('reg', [
      'query',
      `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\${ext}\\OpenWithProgids`,
    ])
    // 取第一个非空值名（跳过空行和路径行）
    for (const line of owpResult.stdout.split(/\r?\n/)) {
      const m = line.match(/^\s+(\S+)\s+REG_/)
      if (m && m[1] && isSafeWindowsProgId(m[1])) {
        progId = m[1]
        console.log('[DefaultApp] OpenWithProgids fallback progId=%s', progId)
        break
      }
    }
  }
  if (!progId || !isSafeWindowsProgId(progId)) {
    console.log('[DefaultApp] progId 无效或不安全:', progId)
    return null
  }

  // UWP 应用：shell\open\command 下只有 DelegateExecute，没有传统 exe 路径
  // 从 Application 子键读 ApplicationName 作为 appName
  if (progId.startsWith('AppX')) {
    const nameResult = await runCmd('reg', [
      'query', `HKCR\\${progId}\\Application`, '/v', 'ApplicationName',
    ])
    let appName = parseWindowsRegistryValue(nameResult.stdout)
    // ApplicationName 通常是资源引用 "@{...?ms-resource://...}"，取最后一段
    if (appName.startsWith('@{')) {
      const appIdResult = await runCmd('reg', [
        'query', `HKCR\\${progId}\\Application`, '/v', 'AppUserModelId',
      ])
      const appUserModelId = parseWindowsRegistryValue(appIdResult.stdout)
      // AppUserModelId 形如 "Microsoft.ZuneVideo_8wekyb3d8bbwe!Microsoft.ZuneVideo"
      // 取 ! 之后的部分作为名字，再去掉前缀
      const parts = appUserModelId.split('!')
      appName = (parts[1] ?? parts[0] ?? '').replace(/^Microsoft\./, '').replace(/^Windows\./, '') || 'UWP App'
    }
    console.log('[DefaultApp] UWP app, appName=%s', appName)
    return { appPath: '', appName, isUwp: true }
  }

  const command = await getWindowsDefaultAppCommand(progId)
  console.log('[DefaultApp] open command:', command)
  const appPath = parseWindowsExecutablePath(command)
  console.log('[DefaultApp] parsed appPath:', appPath)
  if (!appPath) {
    // Fallback：从 HKCR\<progId> 默认值取 app 名，从 App Paths 找 exe
    const rootResult = await runCmd('reg', ['query', `HKCR\\${progId}`, '/ve'])
    const rootName = parseWindowsRegistryValue(rootResult.stdout)
    // AppUserModelId 字段（非 UWP 也可能有，如 Quark）
    const appModelResult = await runCmd('reg', ['query', `HKCR\\${progId}`, '/v', 'AppUserModelId'])
    const appModelId = parseWindowsRegistryValue(appModelResult.stdout)
    const candidateAppName = (appModelId || rootName || '').replace(/\s+(HTML?\s+)?(Document|File)$/i, '').trim()
    if (!candidateAppName || !/^[a-zA-Z0-9 _.+-]+$/.test(candidateAppName)) return null
    // 从 App Paths 找 exe（应用注册了 App Paths 就能找到）
    const appPathsResult = await runCmd('reg', [
      'query', `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${candidateAppName}.exe`, '/ve',
    ])
    let exePath = parseWindowsRegistryValue(appPathsResult.stdout)
    if (!exePath) {
      const appPathsResult2 = await runCmd('reg', [
        'query', `HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${candidateAppName}.exe`, '/ve',
      ])
      exePath = parseWindowsRegistryValue(appPathsResult2.stdout)
    }
    console.log('[DefaultApp] App Paths fallback: candidateAppName=%s exePath=%s', candidateAppName, exePath)
    if (!exePath) return null
    const base = exePath.split(/[\\/]/).pop() || ''
    return { appPath: exePath, appName: base.replace(/\.exe$/i, '') }
  }

  const base = appPath.split(/[\\/]/).pop() || ''
  return { appPath, appName: base.replace(/\.exe$/i, '') }
}

async function getDefaultAppInfoForFile(
  filePath: string,
  options?: FileAccessOptions,
): Promise<import('@proma/shared').DefaultAppInfo | null> {
  const absPath = await resolveFileAccessPath(filePath, options)

  const cacheKey = `${process.platform}:${extOf(filePath) || filePath}`
  const cachedInfo = defaultAppCache.get(cacheKey) ?? getCachedDefaultAppInfo(cacheKey)
  if (cachedInfo) {
    defaultAppCache.set(cacheKey, cachedInfo)
    return cachedInfo
  }
  if (isFailureCacheFresh(cacheKey)) return null

  let appPath = ''
  let appName = ''

  if (process.platform === 'darwin') {
    // 通过 swift + AppKit/NSWorkspace.urlForApplication(toOpen:) 调 LaunchServices。
    // 比 AppleScript 的 `default application of (file as alias)` 稳得多——后者在 macOS 14+
    // 经常返回 -1700（无法转 alias），即便文件存在、默认 App 已正确设置。
    // swift 通过 stdin 接收脚本，文件路径作为 argv[1]，杜绝任何字符串拼接注入。
    const swiftSrc = `import Foundation
import AppKit
let path = CommandLine.arguments.dropFirst().first ?? ""
let url = URL(fileURLWithPath: path)
if let appUrl = NSWorkspace.shared.urlForApplication(toOpen: url) {
  print(appUrl.path)
} else {
  exit(1)
}`
    const r = await runCmd('swift', ['-', absPath], { stdin: swiftSrc, timeoutMs: 6000 })
    if (r.status === 0) {
      appPath = r.stdout.trim().replace(/\/$/, '')
    }
    console.log('[DefaultApp] darwin swift 结果: status=%s appPath=%s', r.status, appPath)
    if (appPath.endsWith('.app')) {
      const base = appPath.split('/').pop() || ''
      appName = base.replace(/\.app$/, '')
    }
  } else if (process.platform === 'win32') {
    const info = await getWindowsDefaultAppInfo(filePath)
    console.log('[DefaultApp] win32 getWindowsDefaultAppInfo 结果:', info)
    if (!info) return cacheNull(cacheKey)
    appPath = info.isUwp ? absPath : info.appPath
    appName = info.appName
  } else {
    const mimeRes = await runCmd('xdg-mime', ['query', 'filetype', absPath])
    const mime = mimeRes.stdout.trim()
    if (!mime) return cacheNull(cacheKey)
    const defRes = await runCmd('xdg-mime', ['query', 'default', mime])
    const desktop = defRes.stdout.trim()
    if (!desktop) return cacheNull(cacheKey)
    const { homedir } = await import('node:os')
    const candidates = [
      `${homedir()}/.local/share/applications/${desktop}`,
      `/usr/share/applications/${desktop}`,
      `/usr/local/share/applications/${desktop}`,
    ]
    const { existsSync, readFileSync } = await import('node:fs')
    const desktopPath = candidates.find((p) => existsSync(p))
    if (!desktopPath) return cacheNull(cacheKey)
    const text = readFileSync(desktopPath, 'utf8')
    const execLine = text.split('\n').find((l) => l.startsWith('Exec='))?.slice(5) || ''
    const nameLine = text.split('\n').find((l) => l.startsWith('Name='))?.slice(5) || ''
    appPath = execLine.split(/\s+/)[0] || ''
    appName = nameLine || (appPath.split('/').pop() ?? '')
  }

  if (!appPath || !appName) {
    console.log('[DefaultApp] appPath 或 appName 为空，返回 null. appPath=%s appName=%s', appPath, appName)
    return cacheNull(cacheKey)
  }

  const iconDataUrl = await getAppIconDataUrl(appPath).catch((e) => { console.warn('[DefaultApp] getAppIconDataUrl 失败:', e); return '' })
  console.log('[DefaultApp] iconDataUrl 长度:', iconDataUrl?.length)
  if (!iconDataUrl) return cacheNull(cacheKey)

  const info: import('@proma/shared').DefaultAppInfo = { name: appName, appPath, iconDataUrl }
  defaultAppCache.set(cacheKey, info)
  defaultAppFailureCache.delete(cacheKey)
  saveCachedDefaultAppInfo(cacheKey, info)
  return info
}

function isFailureCacheFresh(key: string): boolean {
  const failedAt = defaultAppFailureCache.get(key)
  if (failedAt === undefined) return false
  if (Date.now() - failedAt < DEFAULT_APP_FAILURE_RETRY_MS) return true
  defaultAppFailureCache.delete(key)
  return false
}

function cacheNull(key: string): null {
  defaultAppFailureCache.set(key, Date.now())
  return null
}

/**
 * 解析应用图标变体的文件路径
 */
export function resolveAppIconPath(variantId: string): string | null {
  const resourcesDir = getBundledResourcesDir()
  if (!variantId || variantId === 'default') {
    return join(resourcesDir, 'icon.png')
  }
  return join(resourcesDir, 'proma-logos', `proma-${variantId}.png`)
}

/**
 * 为 device-code 登录补充二维码。
 *
 * 千问的设备授权只回传授权链接（用户码已编码在链接里），因此这里用结构约束而不是
 * 某一个具体类型，避免每接一家 OAuth 就扩一次联合类型。
 */
async function withOAuthDeviceCodeQr<T extends { verificationUri: string; qrCodeData?: string }>(deviceCode: T): Promise<T> {
  try {
    const QRCode = (await import('qrcode')).default
    return { ...deviceCode, qrCodeData: await QRCode.toDataURL(deviceCode.verificationUri, { width: 240, margin: 1 }) }
  } catch (error) {
    console.warn('[OAuth] 生成设备码二维码失败:', error)
    return deviceCode
  }
}

/** 目录选择对话框：项目新建与数据目录迁移共用同一套窗口/取消语义。 */
async function showDirectoryPicker(options: {
  title: string
  allowCreate?: boolean
  buttonLabel?: string
}): Promise<string | null> {
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
  if (!win) return null

  const result = await dialog.showOpenDialog(win, {
    title: options.title,
    properties: options.allowCreate ? ['openDirectory', 'createDirectory'] : ['openDirectory'],
    ...(options.buttonLabel ? { buttonLabel: options.buttonLabel } : {}),
  })
  if (result.canceled || result.filePaths.length === 0) return null
  return result.filePaths[0] ?? null
}

export function registerIpcHandlers(): void {
  // ===== 渲染进程诊断上报（仅写本地诊断日志，不返回业务数据） =====
  ipcMain.on(DIAGNOSTICS_IPC_CHANNELS.REPORT_RENDERER_EVENT, (event, raw: unknown) => {
    try {
      const report = normalizeRendererDiagnosticReport(raw)
      if (!report) return
      logRendererDiagnostic(report, { webContentsId: event.sender.id })
    } catch (error) {
      console.error('[诊断] 处理渲染进程异常上报失败:', error)
    }
  })

  // ===== 本地终端（仅主 renderer 可操作，不能指定可执行文件） =====
  const assertMainTerminalRenderer = (senderId: number): void => {
    const mainWindow = getMainWindow()
    if (!mainWindow || mainWindow.webContents.id !== senderId) {
      throw new Error('仅主窗口可以操作本地终端。')
    }
  }
  const assertMainSettingsRenderer = (senderId: number): void => {
    const mainWindow = getMainWindow()
    if (!mainWindow || mainWindow.webContents.id !== senderId) {
      throw new Error('仅主窗口可以访问 Slack Bot 设置。')
    }
  }
  ipcMain.handle(TERMINAL_IPC_CHANNELS.CREATE, async (event, input) => {
    assertMainTerminalRenderer(event.sender.id)
    if (!input.sessionId || !getAgentSessionMeta(input.sessionId)) {
      throw new Error('终端所属 Agent 会话不存在。')
    }
    return createTerminal(input)
  })
  ipcMain.handle(TERMINAL_IPC_CHANNELS.INPUT, async (event, input) => {
    assertMainTerminalRenderer(event.sender.id)
    return writeTerminal(input)
  })
  ipcMain.handle(TERMINAL_IPC_CHANNELS.RESIZE, async (event, input) => {
    assertMainTerminalRenderer(event.sender.id)
    return resizeTerminal(input)
  })
  ipcMain.handle(TERMINAL_IPC_CHANNELS.KILL, async (event, terminalId: string) => {
    assertMainTerminalRenderer(event.sender.id)
    return killTerminal(terminalId)
  })
  ipcMain.handle(TERMINAL_IPC_CHANNELS.SNAPSHOT, async (event, terminalId: string) => {
    assertMainTerminalRenderer(event.sender.id)
    return getTerminalSnapshot(terminalId)
  })
  ipcMain.on(TERMINAL_IPC_CHANNELS.ACK_OUTPUT, (event, input) => {
    assertMainTerminalRenderer(event.sender.id)
    acknowledgeTerminalOutput(input)
  })

  // 沙箱 preload 不能读 node:os；xterm 需要的 Windows build 号由主进程同步代查。
  ipcMain.on(TERMINAL_IPC_CHANNELS.GET_WINDOWS_BUILD_NUMBER, (event) => {
    const build = Number(osRelease().split('.')[2])
    event.returnValue = Number.isFinite(build) && build > 0 ? Math.floor(build) : 0
  })

  console.log('[IPC] 正在注册 IPC 处理器...')

  // ===== 运行时相关 =====

  // 获取运行时状态
  // 运行时探测已后置到建窗之后后台执行：尚未完成时在这里等待同一个 runtimeReady Promise
  // （ipcMain.handle 本就异步，不阻塞主进程事件循环与 UI；设置页在收到结果前显示“正在检测”态）。
  // 探测失败时 Promise 为 null，此处退化回缓存读取（同样为 null）。
  ipcMain.handle(
    IPC_CHANNELS.GET_RUNTIME_STATUS,
    async (): Promise<RuntimeStatus | null> => {
      const status = await getRuntimeReady()
      return status ?? getRuntimeStatus()
    }
  )

  // 重新初始化运行时（用户安装完 Git/Node 后触发，Windows 场景常用）
  ipcMain.handle(
    IPC_CHANNELS.REINIT_RUNTIME,
    async (): Promise<RuntimeStatus> => {
      return reinitializeRuntime()
    }
  )

  // 获取指定目录的 Git 仓库状态
  ipcMain.handle(
    IPC_CHANNELS.GET_GIT_REPO_STATUS,
    async (_, dirPath: string): Promise<GitRepoStatus | null> => {
      if (!dirPath || typeof dirPath !== 'string') {
        console.warn('[IPC] git:get-repo-status 收到无效的目录路径')
        return null
      }

      return getGitRepoStatus(dirPath)
    }
  )

  // 获取未暂存的变更文件列表
  ipcMain.handle(
    IPC_CHANNELS.GET_UNSTAGED_CHANGES,
    async (_, dirPath: string, sessionPath?: string, workspaceFilesPath?: string, extraPaths?: string[], sessionId?: string) => {
      if (sessionId) {
        const sshWorkspaceId = getAgentSessionMeta(sessionId)?.workspaceId
        const sshTarget = sshWorkspaceId ? getAgentWorkspace(sshWorkspaceId)?.sshTarget : undefined
        if (sshTarget) return getSshUnstagedChanges(sshTarget)
      }
      if (!dirPath || typeof dirPath !== 'string') {
        console.warn('[IPC] git:get-unstaged-changes 收到无效的目录路径')
        return { isGitRepo: false, files: [], untrackedFiles: [], gitRootNames: [] }
      }
      const access = normalizeFileAccessOptions({ sessionId })
      if (!ensurePathAllowed(dirPath, access)) {
        return { isGitRepo: false, files: [], untrackedFiles: [], gitRootNames: [] }
      }
      const allowedSessionPath = sessionPath && isPathAllowed(sessionPath, access) ? sessionPath : undefined
      const allowedWorkspaceFilesPath = workspaceFilesPath && isPathAllowed(workspaceFilesPath, access) ? workspaceFilesPath : undefined
      const allowedExtraPaths = extraPaths?.filter((p) => isPathAllowed(p, access))
      return getUnstagedChanges(dirPath, allowedSessionPath, allowedWorkspaceFilesPath, allowedExtraPaths)
    }
  )

  // Agent 写入、Git 变更及窗口重新聚焦前主动失效，避免长寿命缓存显示旧 Diff。
  ipcMain.handle(
    IPC_CHANNELS.INVALIDATE_GIT_DIFF_CACHE,
    async (_, changedPath?: string) => {
      if (changedPath && typeof changedPath === 'string') {
        // 仅影响进程内缓存，不读写目标路径；允许刚删除的文件路径参与失效。
        invalidateGitDiffCache(changedPath)
        return
      }
      invalidateGitDiffCache()
    },
  )

  // 还原文件变更
  ipcMain.handle(
    IPC_CHANNELS.REVERT_FILE,
    async (_, input: RevertFileInput) => {
      if (input.sessionId && input.filePath) {
        const sshWorkspaceId = getAgentSessionMeta(input.sessionId)?.workspaceId
        const sshTarget = sshWorkspaceId ? getAgentWorkspace(sshWorkspaceId)?.sshTarget : undefined
        if (sshTarget) {
          await revertSshFile(sshTarget, input.filePath)
          return
        }
      }
      const { dirPath, filePath, gitRoot, sessionId } = input
      if (!dirPath || !filePath || typeof dirPath !== 'string' || typeof filePath !== 'string') {
        console.warn('[IPC] git:revert-file 收到无效参数')
        return
      }
      const access = normalizeFileAccessOptions({ sessionId })
      if (!(await ensurePathAllowedWithWorktree(dirPath, access)) || (gitRoot && !(await ensurePathAllowedWithWorktree(gitRoot, access)))) return
      await revertFile(dirPath, filePath, gitRoot)
    }
  )

  // 获取文件新旧版本内容
  ipcMain.handle(
    IPC_CHANNELS.GET_DIFF_CONTENTS,
    async (_, input: GetFileDiffInput) => {
      if (input.sessionId && input.filePath) {
        const sshWorkspaceId = getAgentSessionMeta(input.sessionId)?.workspaceId
        const sshTarget = sshWorkspaceId ? getAgentWorkspace(sshWorkspaceId)?.sshTarget : undefined
        if (sshTarget) return getSshDiffContents(sshTarget, input.filePath, input.baseRef)
      }
      const { dirPath, filePath, gitRoot, sessionId } = input
      if (!dirPath || !filePath || typeof dirPath !== 'string' || typeof filePath !== 'string') {
        console.warn('[IPC] git:get-diff-contents 收到无效参数')
        return null
      }
      const access = normalizeFileAccessOptions({ sessionId })
      if (!(await ensurePathAllowedWithWorktree(dirPath, access)) || (gitRoot && !(await ensurePathAllowedWithWorktree(gitRoot, access)))) return null
      return getDiffContents(dirPath, filePath, gitRoot, input.baseRef)
    }
  )

  // 列出 Git Worktree（只读取 worktree 元信息，不涉及文件内容，跳过路径安全检查）
  ipcMain.handle(
    IPC_CHANNELS.LIST_WORKTREES,
    async (_, repoPath: string, _sessionId: string) => {
      if (!repoPath || typeof repoPath !== 'string') return []
      return await listWorktrees(repoPath)
    }
  )

  // 获取 Worktree 相对于基准分支的全量变更
  ipcMain.handle(
    IPC_CHANNELS.GET_WORKTREE_CHANGES,
    async (_, worktreePath: string, baseBranch: string, sessionId: string) => {
      if (!worktreePath || typeof worktreePath !== 'string') {
        return { isGitRepo: false, files: [], untrackedFiles: [], gitRootNames: [] }
      }
      const access = normalizeFileAccessOptions({ sessionId })
      if (!(await ensurePathAllowedWithWorktree(worktreePath, access))) {
        return { isGitRepo: false, files: [], untrackedFiles: [], gitRootNames: [] }
      }
      return getWorktreeChanges(worktreePath, baseBranch)
    }
  )

  // 在系统默认浏览器中打开外部链接
  ipcMain.handle(
    IPC_CHANNELS.OPEN_EXTERNAL,
    async (_, url: string): Promise<void> => {
      if (!url || typeof url !== 'string') {
        console.warn('[IPC] shell:open-external 收到无效的 URL')
        return
      }
      // 仅允许 http/https 协议，防止安全风险
      if (!url.startsWith('http://') && !url.startsWith('https://')) {
        console.warn('[IPC] shell:open-external 仅支持 http/https 协议:', url)
        return
      }
      await shell.openExternal(url)
    }
  )

  // 在系统剪贴板中写入纯文本
  ipcMain.handle(
    IPC_CHANNELS.WRITE_CLIPBOARD_TEXT,
    async (_, text: string): Promise<void> => {
      if (typeof text !== 'string') {
        throw new TypeError('剪贴板文本必须是字符串')
      }
      clipboard.writeText(text)
    }
  )

  // 用系统默认应用打开任意文件（appName 需在 KNOWN_EDITORS 白名单内）
  ipcMain.handle(
    IPC_CHANNELS.SYSTEM_OPEN_FILE,
    async (_, filePath: string, appName?: string, access?: FileAccessOptions | string[]): Promise<void> => {
      const options = normalizeFileAccessOptions(access)
      const absPath = await resolveFileAccessPath(filePath, options)
      if (!isPathAllowed(absPath, options)) {
        console.warn('[IPC] shell:system-open-file 拒绝越界路径:', absPath)
        return
      }
      if (process.platform === 'darwin') {
        const { spawnSync } = await import('node:child_process')
        if (appName) {
          if (!KNOWN_EDITORS.includes(appName)) {
            console.warn('[IPC] shell:system-open-file 拒绝未知应用:', appName)
            return
          }
          spawnSync('open', ['-a', appName, absPath], { timeout: 5000 })
        } else {
          spawnSync('open', [absPath], { timeout: 5000 })
        }
      } else {
        await shell.openPath(absPath)
      }
    }
  )

  // 查询某个文件在本机的默认打开应用信息（带图标）
  ipcMain.handle(
    IPC_CHANNELS.GET_DEFAULT_APP_FOR_FILE,
    async (_, filePath: string, access?: FileAccessOptions | string[]): Promise<import('@proma/shared').DefaultAppInfo | null> => {
      if (!filePath || typeof filePath !== 'string') return null
      try {
        const options = normalizeFileAccessOptions(access)
        const resolvedPath = await resolveFileAccessPath(filePath, options)
        if (options && !isPathAllowed(resolvedPath, options)) {
          console.warn('[IPC] shell:get-default-app-for-file 拒绝越界路径:', resolvedPath)
          return null
        }
        console.log('[IPC] get-default-app-for-file 收到请求:', resolvedPath)
        const result = await getDefaultAppInfoForFile(resolvedPath, options)
        console.log('[IPC] get-default-app-for-file 返回:', result ? `name=${result.name} appPath=${result.appPath} iconLen=${result.iconDataUrl?.length}` : 'null')
        return result
      } catch (err) {
        console.warn('[IPC] shell:get-default-app-for-file 失败:', err)
        return null
      }
    }
  )

  // ===== 渠道管理相关 =====

  // 获取所有渠道（apiKey 保持加密态）
  ipcMain.handle(
    CHANNEL_IPC_CHANNELS.LIST,
    async (): Promise<Channel[]> => {
      return listChannels()
    }
  )

  // 创建渠道
  ipcMain.handle(
    CHANNEL_IPC_CHANNELS.CREATE,
    async (_, input: ChannelCreateInput): Promise<Channel> => {
      return createChannel(input)
    }
  )

  // 更新渠道
  ipcMain.handle(
    CHANNEL_IPC_CHANNELS.UPDATE,
    async (_, id: string, input: ChannelUpdateInput): Promise<Channel> => {
      return updateChannel(id, input)
    }
  )

  // 删除渠道
  ipcMain.handle(
    CHANNEL_IPC_CHANNELS.DELETE,
    async (_, id: string): Promise<void> => {
      return deleteChannel(id)
    }
  )

  // 解密 API Key（仅在用户查看时调用）
  ipcMain.handle(
    CHANNEL_IPC_CHANNELS.DECRYPT_KEY,
    async (_, channelId: string): Promise<string> => {
      return decryptApiKey(channelId)
    }
  )

  // 直接测试连接（无需已保存渠道，传入明文凭证）
  ipcMain.handle(
    CHANNEL_IPC_CHANNELS.TEST_DIRECT,
    async (_, input: ChannelDirectTestInput): Promise<ChannelTestResult> => {
      return testChannelDirect(input)
    }
  )

  // 从供应商拉取可用模型列表（直接传入凭证，无需已保存渠道）
  ipcMain.handle(
    CHANNEL_IPC_CHANNELS.FETCH_MODELS,
    async (_, input: FetchModelsInput): Promise<FetchModelsResult> => {
      return fetchModels(input)
    }
  )

  // 批量解析模型能力自动检测摘要（单次 IPC，去重后逐项返回；单项失败仅跳过）
  ipcMain.handle(
    CHANNEL_IPC_CHANNELS.RESOLVE_MODEL_CAPABILITIES_BATCH,
    async (_, input: import('@proma/shared').ResolveModelCapabilitiesBatchInput): Promise<import('@proma/shared').ResolveModelCapabilitiesBatchResult> => {
      if (!input || typeof input.provider !== 'string' || !input.provider.trim() || !Array.isArray(input.modelIds)) {
        throw new Error('批量解析模型能力需要有效的供应商与模型 ID 列表')
      }
      const uniqueIds: string[] = []
      const seen = new Set<string>()
      for (const raw of input.modelIds) {
        if (typeof raw !== 'string') continue
        const id = raw.trim()
        if (!id) continue
        const lower = id.toLowerCase()
        if (seen.has(lower)) continue
        seen.add(lower)
        uniqueIds.push(id)
      }
      if (uniqueIds.length === 0) {
        throw new Error('批量解析模型能力至少需要一个有效模型 ID')
      }
      if (uniqueIds.length > 500) {
        throw new Error('单次批量解析模型能力最多支持 500 个模型')
      }
      const summaries = await resolveModelCapabilitySummariesBatch(input.provider, uniqueIds)
      return { summaries }
    }
  )

  // 查询渠道余额 / 订阅 Plan 额度（用于 Agent 输入工具栏独立额度徽标）
  ipcMain.handle(
    CHANNEL_IPC_CHANNELS.GET_PLAN_QUOTA,
    async (_, channelId: string): Promise<import('@proma/shared').ChannelPlanQuotaResult> => {
      return getChannelPlanQuota(channelId)
    }
  )

  // 发起 ChatGPT (Codex) OAuth 登录。登录在主进程执行（Pi SDK 用 Node crypto +
  // 本地 :1455 回调服务）；成功后返回序列化的凭据 JSON（明文），由渲染层作为
  // apiKey 传给 create/update，channel-manager 加密后存储——与现有 apiKey 明文回传模式一致。
  ipcMain.handle(
    CHANNEL_IPC_CHANNELS.CODEX_OAUTH_LOGIN,
    async (event, requestedMethod?: CodexOAuthLoginMethod): Promise<import('@proma/shared').CodexOAuthLoginResult> => {
      const method: CodexOAuthLoginMethod = requestedMethod === 'device_code' ? 'device_code' : 'browser'
      try {
        const credentials = await loginCodexOAuth({
          method,
          onDeviceCode: (deviceCode) => {
            void withOAuthDeviceCodeQr(deviceCode).then((payload) => {
              if (!event.sender.isDestroyed()) {
                event.sender.send(CHANNEL_IPC_CHANNELS.CODEX_OAUTH_DEVICE_CODE, payload)
              }
            }).catch((error) => console.warn('[OAuth] 发送 Codex device code 失败:', error))
          },
        })
        return {
          success: true,
          credentials: serializeCodexCredentials(credentials),
          ...(credentials.accountId ? { accountId: credentials.accountId } : {}),
        }
      } catch (error) {
        return {
          success: false,
          message: error instanceof Error ? error.message : String(error),
        }
      }
    }
  )

  // 取消进行中的 ChatGPT OAuth 登录流程
  ipcMain.handle(
    CHANNEL_IPC_CHANNELS.CODEX_OAUTH_CANCEL,
    async (): Promise<void> => {
      cancelCodexOAuthLogin()
    }
  )

  // 发起 GitHub Copilot OAuth device-code 登录。Pi 在完成授权后会同步当前订阅和
  // 组织策略可用的模型；成功后的凭据沿用 Channel.apiKey 加密存储。
  ipcMain.handle(
    CHANNEL_IPC_CHANNELS.GITHUB_COPILOT_OAUTH_LOGIN,
    async (event, enterpriseUrl?: string): Promise<import('@proma/shared').GithubCopilotOAuthLoginResult> => {
      try {
        const credentials = await loginGithubCopilotOAuth({
          enterpriseUrl,
          onDeviceCode: (deviceCode) => {
            void withOAuthDeviceCodeQr(deviceCode).then((payload) => {
              if (!event.sender.isDestroyed()) {
                event.sender.send(CHANNEL_IPC_CHANNELS.GITHUB_COPILOT_OAUTH_DEVICE_CODE, payload)
              }
            }).catch((error) => console.warn('[OAuth] 发送 GitHub Copilot device code 失败:', error))
          },
        })
        return { success: true, credentials: serializeGithubCopilotCredentials(credentials) }
      } catch (error) {
        return { success: false, message: error instanceof Error ? error.message : String(error) }
      }
    },
  )

  ipcMain.handle(
    CHANNEL_IPC_CHANNELS.GITHUB_COPILOT_OAUTH_CANCEL,
    async (): Promise<void> => {
      cancelGithubCopilotOAuthLogin()
    },
  )

  // 发起 xAI（Grok/X 订阅）OAuth device-code 登录。Pi 会通过 device-code 事件给出
  // 预填的浏览器授权链接；成功后的凭据沿用 Channel.apiKey 加密存储。
  ipcMain.handle(
    CHANNEL_IPC_CHANNELS.XAI_OAUTH_LOGIN,
    async (event): Promise<import('@proma/shared').XaiOAuthLoginResult> => {
      try {
        const credentials = await loginXaiOAuth({
          onDeviceCode: (deviceCode) => {
            void withOAuthDeviceCodeQr(deviceCode).then((payload) => {
              if (!event.sender.isDestroyed()) {
                event.sender.send(CHANNEL_IPC_CHANNELS.XAI_OAUTH_DEVICE_CODE, payload)
              }
            }).catch((error) => console.warn('[OAuth] 发送 xAI device code 失败:', error))
          },
        })
        return { success: true, credentials: serializeXaiCredentials(credentials) }
      } catch (error) {
        return { success: false, message: error instanceof Error ? error.message : String(error) }
      }
    }
  )

  ipcMain.handle(
    CHANNEL_IPC_CHANNELS.XAI_OAUTH_CANCEL,
    async (): Promise<void> => {
      cancelXaiOAuthLogin()
    }
  )

  // 发起千问账号登录（device-code + PKCE）。
  // 该登录只用于查询 Token Plan 订阅额度，不会写入或覆盖推理用的 sk-sp API Key。
  // 授权页在应用内持久 profile 窗口打开：网页登录态存活时自动完成授权，
  // 用户点击「登录/续期」即构成对这次授权的同意；登录态失效时窗口留给用户手动登录。
  ipcMain.handle(
    CHANNEL_IPC_CHANNELS.QIANWEN_OAUTH_LOGIN,
    async (event): Promise<import('@proma/shared').QianwenOAuthLoginResult> => {
      // 授权窗口是进程内单例，但归属本次登录：只关自己打开的窗口，
      // 不误关自动续期/另一条登录正在复用的窗口。
      let authWindowHandle: QianwenAuthWindowHandle | undefined
      try {
        const credentials = await loginQianwenOAuth({
          onDeviceCode: (deviceCode: QianwenOAuthDeviceCode) => {
            void withOAuthDeviceCodeQr(deviceCode).then((payload) => {
              if (!event.sender.isDestroyed()) {
                event.sender.send(CHANNEL_IPC_CHANNELS.QIANWEN_OAUTH_DEVICE_CODE, payload)
              }
            }).catch(() => console.warn('[OAuth] 发送千问授权链接失败'))
          },
        }, {
          // 用户提前关闭授权窗口 = 取消本次登录。
          openExternal: async (url: string) => {
            authWindowHandle = await openQianwenAuthWindow(url, () => cancelQianwenOAuthLogin())
          },
        })
        return {
          success: true,
          credentials: serializeQianwenPlanQuotaCredentials(credentials),
          ...(credentials.accountId ? { accountId: credentials.accountId } : {}),
        }
      } catch (error) {
        // 只返回固定文案：登录服务已在本层脱敏，这里再拦一次避免原始异常/路径回显。
        return { success: false, message: sanitizeQianwenLoginError(error) }
      } finally {
        authWindowHandle?.close()
      }
    },
  )

  ipcMain.handle(
    CHANNEL_IPC_CHANNELS.QIANWEN_OAUTH_CANCEL,
    async (): Promise<void> => {
      cancelQianwenOAuthLogin()
    },
  )

  // ===== 通用文件读写相关 =====

  // 读取本机文件为 base64（Agent 图片附件与图片预览共用）
  ipcMain.handle(
    IPC_CHANNELS.READ_ATTACHMENT,
    async (_, localPath: string): Promise<string> => {
      return readAttachmentAsBase64(localPath)
    }
  )

  // 另存图片到用户选择的位置（原生 Save As 对话框）
  ipcMain.handle(
    IPC_CHANNELS.SAVE_IMAGE_AS,
    async (event, localPath: string, defaultFilename: string): Promise<boolean> => {
      const { dialog, BrowserWindow } = await import('electron')
      const { writeFileSync } = await import('node:fs')
      const { extname: pathExtname } = await import('node:path')

      const win = BrowserWindow.fromWebContents(event.sender)
      const ext = pathExtname(defaultFilename).replace('.', '').toLowerCase()
      const filterMap: Record<string, string> = { jpg: 'JPEG', jpeg: 'JPEG', png: 'PNG', gif: 'GIF', webp: 'WebP', bmp: 'BMP' }
      const filterName = filterMap[ext] ?? 'Image'

      const result = await dialog.showSaveDialog(win ?? BrowserWindow.getFocusedWindow()!, {
        defaultPath: defaultFilename,
        filters: [
          { name: `${filterName} 图片`, extensions: [ext || 'png'] },
          { name: '所有文件', extensions: ['*'] },
        ],
      })

      if (result.canceled || !result.filePath) return false

      const base64 = readAttachmentAsBase64(localPath)
      writeFileSync(result.filePath, Buffer.from(base64, 'base64'))
      return true
    }
  )

  // 保存应用内置资源文件到用户选择的位置（原生 Save As 对话框）
  ipcMain.handle(
    IPC_CHANNELS.SAVE_RESOURCE_FILE_AS,
    async (event, resourceRelativePath: string, defaultFilename: string): Promise<boolean> => {
      const { dialog, BrowserWindow } = await import('electron')
      const { writeFileSync, readFileSync, existsSync } = await import('node:fs')
      const { join, normalize, sep, extname: pathExtname } = await import('node:path')

      // 解析到应用内置 resources 目录（dev 用 __dirname/resources，prod 用 process.resourcesPath）
      const resourcesDir = normalize(getBundledResourcesDir())
      const fullPath = normalize(join(resourcesDir, resourceRelativePath))

      // 安全校验：防止路径穿越（追加 sep 防止 resources-evil 绕过）
      if (!fullPath.startsWith(resourcesDir + sep)) {
        throw new Error('Path traversal not allowed')
      }
      if (!existsSync(fullPath)) {
        throw new Error(`Resource not found: ${resourceRelativePath}`)
      }

      const win = BrowserWindow.fromWebContents(event.sender)
      const ext = pathExtname(defaultFilename).replace('.', '').toLowerCase()
      const filterMap: Record<string, string> = { jpg: 'JPEG', jpeg: 'JPEG', png: 'PNG', gif: 'GIF', webp: 'WebP' }
      const filterName = filterMap[ext] ?? 'Image'

      const result = await dialog.showSaveDialog(win ?? BrowserWindow.getFocusedWindow()!, {
        defaultPath: defaultFilename,
        filters: [
          { name: `${filterName} 图片`, extensions: [ext || 'png'] },
          { name: '所有文件', extensions: ['*'] },
        ],
      })

      if (result.canceled || !result.filePath) return false

      writeFileSync(result.filePath, readFileSync(fullPath))
      return true
    }
  )

  // 打开文件选择对话框（Agent Composer 与文件浏览器共用）
  ipcMain.handle(
    IPC_CHANNELS.OPEN_FILE_DIALOG,
    async (): Promise<FileDialogResult> => {
      return openFileDialog()
    }
  )

  // ===== 用户档案相关 =====

  // 获取用户档案
  ipcMain.handle(
    USER_PROFILE_IPC_CHANNELS.GET,
    async (): Promise<UserProfile> => {
      return getUserProfile()
    }
  )

  // 更新用户档案
  ipcMain.handle(
    USER_PROFILE_IPC_CHANNELS.UPDATE,
    async (_, updates: Partial<UserProfile>): Promise<UserProfile> => {
      return updateUserProfile(updates)
    }
  )

  // ===== 应用设置相关 =====

  // 获取应用设置
  ipcMain.handle(
    SETTINGS_IPC_CHANNELS.GET,
    async (): Promise<AppSettings> => {
      return getSettings()
    }
  )

  // 更新应用设置
  ipcMain.handle(
    SETTINGS_IPC_CHANNELS.UPDATE,
    async (event, updates: AppSettingsPatch): Promise<AppSettings> => {
      const result = await updateSettings(updates)

      if (updates.feishuSessionMirror !== undefined) {
        syncFeishuSyncSleepBlocker(result)
      }

      // 全局主闸变化要让运行中会话立即停手（否则要等下一轮消息才生效）；
      // 这里不 await：设置写入是同步磁盘操作，推送结果不影响保存语义，
      // 失败只记日志（下一轮消息仍会按新设置重新解析）。
      if (updates.liveCompact !== undefined) {
        void resyncLiveCompactForActiveSessions().catch((error) => {
          console.error('[设置] Live Compact 全局开关推送失败:', error)
        })
      }

      // 主题相关设置变化时，广播给所有窗口（跨窗口同步，如 Quick Task 面板）
      if (updates.themeMode !== undefined || updates.themeStyle !== undefined) {
        const payload = {
          themeMode: result.themeMode,
          themeStyle: result.themeStyle,
        }
        BrowserWindow.getAllWindows().forEach((win) => {
          // 跳过发起者窗口，避免重复应用
          if (win.webContents.id !== event.sender.id) {
            win.webContents.send(SETTINGS_IPC_CHANNELS.ON_THEME_SETTINGS_CHANGED, payload)
          }
        })
      }

      return result
    }
  )

  // 同步更新应用设置（用于 beforeunload 场景）
  ipcMain.on(
    SETTINGS_IPC_CHANNELS.UPDATE_SYNC,
    (event, updates: AppSettingsPatch) => {
      try {
        const result = updateSettings(updates)
        if (updates.feishuSessionMirror !== undefined) {
          syncFeishuSyncSleepBlocker(result)
        }
        event.returnValue = true
      } catch {
        event.returnValue = false
      }
    }
  )

  // 获取系统主题（是否深色模式）
  ipcMain.handle(
    SETTINGS_IPC_CHANNELS.GET_SYSTEM_THEME,
    async (): Promise<boolean> => {
      return nativeTheme.shouldUseDarkColors
    }
  )

  // 监听系统主题变化，推送给所有渲染进程窗口
  nativeTheme.on('updated', () => {
    const isDark = nativeTheme.shouldUseDarkColors
    console.log(`[设置] 系统主题变化: ${isDark ? '深色' : '浅色'}`)
    BrowserWindow.getAllWindows().forEach((win) => {
      win.webContents.send(SETTINGS_IPC_CHANNELS.ON_SYSTEM_THEME_CHANGED, isDark)
    })
  })

  // ===== 应用图标切换 =====

  ipcMain.handle(
    APP_ICON_IPC_CHANNELS.SET,
    async (_, variantId: string): Promise<boolean> => {
      try {
        // 解析图标文件路径
        const iconPath = resolveAppIconPath(variantId)
        if (!iconPath || !existsSync(iconPath)) {
          console.warn('[图标] 图标文件不存在:', iconPath)
          return false
        }

        // macOS: 设置 Dock 图标
        if (process.platform === 'darwin' && app.dock) {
          app.dock.setIcon(iconPath)
        }

        // 持久化到设置
        await updateSettings({ appIconVariant: variantId })
        console.log(`[图标] 已切换到: ${variantId}`)
        return true
      } catch (error) {
        console.error('[图标] 切换失败:', error)
        return false
      }
    }
  )

  // ===== Dock/Launcher 角标 =====

  ipcMain.handle(
    DOCK_BADGE_IPC_CHANNELS.SET_COUNT,
    async (_, count: number): Promise<boolean> => {
      return setDockBadgeCount(count)
    }
  )

  // ===== 环境检测相关 =====

  // 执行环境检测
  ipcMain.handle(
    ENVIRONMENT_IPC_CHANNELS.CHECK,
    async (): Promise<EnvironmentCheckResult> => {
      const result = await checkEnvironment()
      // 自动保存检测结果到设置
      await updateSettings({
        lastEnvironmentCheck: result,
      })
      return result
    }
  )

  // ===== 第三方安装包（Git / Node.js）相关 =====

  ipcMain.handle(
    INSTALLER_IPC_CHANNELS.MANIFEST,
    async (): Promise<InstallerManifest> => {
      return fetchInstallerManifest()
    }
  )

  ipcMain.handle(
    INSTALLER_IPC_CHANNELS.DOWNLOAD,
    async (event, req: InstallerDownloadRequest): Promise<InstallerDownloadResult> => {
      const manifest = await fetchInstallerManifest()
      const source = findInstallerSource(manifest, req.id, req.arch)
      if (!source) {
        throw new Error(`未找到安装包：id=${req.id}, arch=${req.arch}`)
      }
      const window = BrowserWindow.fromWebContents(event.sender)
      if (!window) {
        throw new Error('发起下载的窗口已关闭')
      }
      const key = `${req.id}:${req.arch}`
      return downloadInstaller(source, key, window)
    }
  )

  ipcMain.handle(
    INSTALLER_IPC_CHANNELS.CANCEL,
    async (_event, key: string): Promise<boolean> => {
      return cancelInstallerDownload(key)
    }
  )

  ipcMain.handle(
    INSTALLER_IPC_CHANNELS.LAUNCH,
    async (_event, filePath: string): Promise<void> => {
      await launchInstaller(filePath)
    }
  )

  // ===== 代理配置相关 =====

  // 获取代理配置
  ipcMain.handle(
    PROXY_IPC_CHANNELS.GET_SETTINGS,
    async (): Promise<ProxyConfig> => {
      return getProxySettings()
    }
  )

  // 更新代理配置
  ipcMain.handle(
    PROXY_IPC_CHANNELS.UPDATE_SETTINGS,
    async (_, config: ProxyConfig): Promise<void> => {
      await saveProxySettings(config)
    }
  )

  // 检测系统代理
  ipcMain.handle(
    PROXY_IPC_CHANNELS.DETECT_SYSTEM,
    async (): Promise<SystemProxyDetectResult> => {
      return detectSystemProxy()
    }
  )

  // ===== Agent 会话管理相关 =====

  // 获取 Agent 会话列表
  ipcMain.handle(
    AGENT_IPC_CHANNELS.LIST_SESSIONS,
    async (): Promise<AgentSessionMeta[]> => listAgentSessions().filter((session) => session.memoryDreamMode !== true)
  )

  // 获取未归档会话列表（侧栏 active 视图）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.LIST_ACTIVE_SESSIONS,
    async (): Promise<AgentSessionMeta[]> => listActiveAgentSessions(),
  )

  // 获取当前主进程仍在执行的 Agent 会话快照，供 renderer 重载后恢复运行态
  ipcMain.handle(
    AGENT_IPC_CHANNELS.ACTIVE_SESSIONS_SNAPSHOT,
    async (): Promise<AgentActiveSessionSnapshot[]> => listActiveAgentSessionSnapshots(),
  )

  // 获取归档会话列表（进入归档视图时按需加载）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.LIST_ARCHIVED_SESSIONS,
    async (): Promise<AgentSessionMeta[]> => listArchivedAgentSessions(),
  )

  // 获取归档会话数量（active 视图只展示计数）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.COUNT_ARCHIVED_SESSIONS,
    async (): Promise<number> => countArchivedAgentSessions(),
  )

  // 创建 Agent 会话
  ipcMain.handle(
    AGENT_IPC_CHANNELS.CREATE_SESSION,
    async (_, title?: string, channelId?: string, workspaceId?: string, modelId?: string, isDraft?: boolean): Promise<AgentSessionMeta> => {
      if (isDraft !== undefined && typeof isDraft !== 'boolean') throw new Error('Agent 草稿状态非法')
      const session = createAgentSession(title, channelId, workspaceId, modelId, undefined, undefined, isDraft)
      feishuBridgeManager.ensureSessionMirror(session).catch((error) => {
        console.error('[飞书 Session 镜像] 新会话建群失败:', error)
      })
      return session
    }
  )

  // 受管浏览器：renderer 只能投影状态和更新 slot 布局，不能取得 WebContents/CDP。
  const assertMainRenderer = async (senderId: number): Promise<void> => {
    const { getMainWindow } = await import('./index')
    const mainWindow = getMainWindow()
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.id !== senderId) {
      throw new Error('仅主窗口可以操作受管浏览器。')
    }
  }
  const assertBrowserSessionAccess = async (senderId: number, sessionId: string): Promise<void> => {
    await assertMainRenderer(senderId)
    const session = getAgentSessionMeta(sessionId)
    if (!session) throw new Error('Agent 会话不存在。')
    // 自动任务与协作子会话同样可以使用受管浏览器；仅校验会话仍存在。
    browserController.configureSession(sessionId, {
      profileKey: resolveBrowserProfileKey(session.workspaceId, sessionId),
      executionSource: session.sourceDelegationId ? 'delegation' : session.sourceAutomationId ? 'automation' : 'user',
    })
  }

  ipcMain.handle(
    AGENT_IPC_CHANNELS.OPEN_BROWSER,
    async (event, sessionId: string): Promise<BrowserViewState> => {
      await assertBrowserSessionAccess(event.sender.id, sessionId)
      return browserController.open(sessionId)
    },
  )
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_BROWSER_STATE,
    async (event, sessionId: string): Promise<BrowserViewState | null> => {
      await assertBrowserSessionAccess(event.sender.id, sessionId)
      return browserController.getState(sessionId)
    },
  )
  // 受管浏览器是原生 WebContentsView，位置与可见性只能由 renderer 的 BrowserSlot 通过本通道驱动；
  // 缺了它浏览器面板会一直空白。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.SET_BROWSER_LAYOUT,
    async (event, layout: BrowserViewLayout): Promise<void> => {
      if (!layout || typeof layout.sessionId !== 'string' || !layout.bounds || !Number.isSafeInteger(layout.revision)) throw new Error('无效的浏览器布局。')
      await assertBrowserSessionAccess(event.sender.id, layout.sessionId)
      browserController.setLayout(layout)
    },
  )
  ipcMain.handle(
    AGENT_IPC_CHANNELS.NAVIGATE_BROWSER,
    async (event, input: BrowserNavigateInput): Promise<BrowserViewState> => {
      await assertBrowserSessionAccess(event.sender.id, input.sessionId)
      return browserController.navigateDisplay(input.sessionId, input.url, input.tabId)
    },
  )
  ipcMain.handle(AGENT_IPC_CHANNELS.GO_BACK_BROWSER, async (event, sessionId: string) => {
    await assertBrowserSessionAccess(event.sender.id, sessionId)
    return browserController.goBackDisplay(sessionId)
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.GO_FORWARD_BROWSER, async (event, sessionId: string) => {
    await assertBrowserSessionAccess(event.sender.id, sessionId)
    return browserController.goForwardDisplay(sessionId)
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.RELOAD_BROWSER, async (event, sessionId: string) => {
    await assertBrowserSessionAccess(event.sender.id, sessionId)
    return browserController.reloadDisplay(sessionId)
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.CLOSE_BROWSER, async (event, sessionId: string): Promise<void> => {
    await assertBrowserSessionAccess(event.sender.id, sessionId)
    await browserController.close(sessionId)
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.CREATE_BROWSER_TAB, async (event, input: BrowserCreateTabInput): Promise<BrowserViewState> => {
    await assertBrowserSessionAccess(event.sender.id, input.sessionId)
    return browserController.createDisplayTab(input.sessionId, input.url)
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.SELECT_BROWSER_TAB, async (event, input: BrowserTabInput): Promise<BrowserViewState> => {
    await assertBrowserSessionAccess(event.sender.id, input.sessionId)
    if (!input.tabId) throw new Error('tabId 必填。')
    return browserController.selectTab(input.sessionId, input.tabId)
  })
  ipcMain.handle(AGENT_IPC_CHANNELS.CLOSE_BROWSER_TAB, async (event, input: BrowserTabInput): Promise<BrowserViewState | null> => {
    await assertBrowserSessionAccess(event.sender.id, input.sessionId)
    if (!input.tabId) throw new Error('tabId 必填。')
    return browserController.closeTab(input.sessionId, input.tabId)
  })

  // Computer Use 窗口镜像：renderer 只能取得 data URL 快照与状态副本，
  // 驱动路径、采集会话与窗口句柄始终留在主进程。
  const requirePreviewIds = (sessionId: unknown, previewId: unknown): { sessionId: string; previewId: string } => {
    if (typeof sessionId !== 'string' || !sessionId || typeof previewId !== 'string' || !previewId) {
      throw new Error('预览参数非法。')
    }
    return { sessionId, previewId }
  }

  ipcMain.handle(
    COMPUTER_USE_IPC_CHANNELS.GET_PREVIEW,
    async (event, sessionId: string): Promise<ComputerUsePreviewState | null> => {
      await assertMainRenderer(event.sender.id)
      if (typeof sessionId !== 'string' || !sessionId) throw new Error('会话 ID 非法。')
      if (!getAgentSessionMeta(sessionId)) return null
      return computerUsePreview.get(sessionId, true)
    },
  )
  ipcMain.handle(
    COMPUTER_USE_IPC_CHANNELS.ACTIVATE,
    async (event, sessionId: string, previewId: string): Promise<void> => {
      await assertMainRenderer(event.sender.id)
      const ids = requirePreviewIds(sessionId, previewId)
      await computerUsePreview.activate(ids.sessionId, ids.previewId)
    },
  )
  ipcMain.handle(
    COMPUTER_USE_IPC_CHANNELS.RETRY,
    async (event, sessionId: string, previewId: string): Promise<ComputerUsePreviewState | null> => {
      await assertMainRenderer(event.sender.id)
      const ids = requirePreviewIds(sessionId, previewId)
      return computerUsePreview.retry(ids.sessionId, ids.previewId)
    },
  )
  ipcMain.handle(
    COMPUTER_USE_IPC_CHANNELS.DISMISS,
    async (event, sessionId: string, previewId: string): Promise<void> => {
      await assertMainRenderer(event.sender.id)
      const ids = requirePreviewIds(sessionId, previewId)
      computerUsePreview.dismiss(ids.sessionId, ids.previewId)
    },
  )

  // Computer Use 驱动安装状态与更新检查：renderer 只拿到结论，
  // 驱动路径与 CDN 访问始终留在主进程。
  ipcMain.handle(
    COMPUTER_USE_IPC_CHANNELS.GET_INSTALLATION_STATUS,
    async (event): Promise<ComputerUseInstallation> => {
      await assertMainRenderer(event.sender.id)
      return getComputerUseInstallationStatus()
    },
  )
  ipcMain.handle(
    COMPUTER_USE_IPC_CHANNELS.CHECK_UPDATE_STATUS,
    async (event): Promise<CuaUpdateStatus> => {
      await assertMainRenderer(event.sender.id)
      return refreshCuaUpdateStatus()
    },
  )
  ipcMain.handle(
    COMPUTER_USE_IPC_CHANNELS.GET_UPDATE_STATUS,
    async (event): Promise<CuaUpdateStatus> => {
      await assertMainRenderer(event.sender.id)
      return getCuaUpdateStatus()
    },
  )

  // 会话级 Live Compact 开关只允许主窗口操作。上游同步服务已删除，这个校验
  // 仅服务于「运行中切换会话级开关」这一条通道。
  const assertLiveCompactSessionToggle = async (senderId: number): Promise<void> => {
    const mainWindow = getMainWindow()
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.id !== senderId) {
      throw new Error('仅主窗口可以切换 Live Compact。')
    }
  }

  // 会话级 Live Compact 开关：写法与 Codex Fast Mode 同类（专用通道 + 布尔入参），
  // 但与它不同的是**允许运行中切换**：落 meta 后立即把生效态推给该会话，
  // 本轮剩余决策点即按新值执行。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.UPDATE_SESSION_LIVE_COMPACT,
    async (event, sessionId: string, enabled: boolean): Promise<AgentSessionMeta> => {
      await assertLiveCompactSessionToggle(event.sender.id)
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new Error('会话 ID 无效')
      }
      if (typeof enabled !== 'boolean') {
        throw new Error(`无效的 Live Compact 状态: ${String(enabled)}`)
      }
      return setAgentSessionLiveCompactEnabled(sessionId, enabled)
    },
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.UPDATE_SESSION_LIVE_COMPACT_CONTROL,
    async (event, input: import('@proma/shared').UpdateSessionLiveCompactControlInput): Promise<AgentSessionMeta> => {
      await assertLiveCompactSessionToggle(event.sender.id)
      if (!input || typeof input.sessionId !== 'string' || input.sessionId.length === 0) {
        throw new Error('会话 ID 无效')
      }
      if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
        throw new Error(`无效的 Live Compact 状态: ${String(input.enabled)}`)
      }
      if (input.frozen !== undefined && typeof input.frozen !== 'boolean') {
        throw new Error(`无效的 Live Compact 冻结状态: ${String(input.frozen)}`)
      }
      if (
        input.preset !== undefined
        && input.preset !== null
        && input.preset !== 'latest'
        && input.preset !== 'paper-v1'
        && input.preset !== 'experimental'
      ) {
        throw new Error(`无效的 Live Compact 预设: ${String(input.preset)}`)
      }
      return updateAgentSessionLiveCompactControl(input)
    },
  )


  // 获取 Agent 会话 SDKMessage（Phase 4 新格式）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_SDK_MESSAGES,
    async (_, id: string): Promise<SDKMessage[]> => {
      // IPC 走异步读盘路径，避免缓存未命中时 readFileSync 阻塞主进程。
      return getAgentSessionSDKMessagesAsync(id)
    }
  )

  // 版本化获取 Agent 会话 SDKMessage：renderer 已有同一 revision 的缓存时跳过整份数组传输；
  // 显式 acceptDelta 时，若已知 revision 仍在主进程世代历史上，只返回基线之后的追加尾部。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_SDK_MESSAGES_STATE,
    async (_, request: AgentSdkMessagesRequest): Promise<AgentSdkMessagesResponse> => {
      if (!request || typeof request.sessionId !== 'string' || request.sessionId.length === 0) {
        throw new Error('会话 ID 无效')
      }
      const knownRevision = typeof request.knownRevision === 'string' && request.knownRevision.length > 0
        ? request.knownRevision
        : undefined
      // 非负整数才作为基线条数传递；其余非法值忽略，由主进程回退完整快照。
      const knownMessageCount = typeof request.knownMessageCount === 'number'
        && Number.isInteger(request.knownMessageCount)
        && request.knownMessageCount >= 0
        ? request.knownMessageCount
        : undefined
      const acceptDelta = request.acceptDelta === true
      return getAgentSessionSDKMessagesVersioned(request.sessionId, knownRevision, {
        acceptDelta,
        knownMessageCount,
      })
    }
  )

  // 更新 Agent 会话标题
  ipcMain.handle(
    AGENT_IPC_CHANNELS.UPDATE_TITLE,
    async (_, id: string, title: string): Promise<AgentSessionMeta> => {
      return updateAgentSessionMeta(id, { title })
    }
  )

  // 更新 Agent 会话模型选择
  ipcMain.handle(
    AGENT_IPC_CHANNELS.UPDATE_SESSION_MODEL,
    async (_, id: string, channelId?: string, modelId?: string): Promise<AgentSessionMeta> => {
      // 模型切换允许在运行中提交；当前 query 继续使用启动时的模型，下一轮读取新配置。
      return updateAgentSessionMeta(id, { channelId, modelId })
    }
  )

  // 更新会话委派策略（下一轮生效；null 表示清除回默认模式）。
  // policy 一律经 normalizeDelegationPolicy 规范化，无效组合直接拒绝，避免脏数据落 meta。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.UPDATE_SESSION_DELEGATION_POLICY,
    async (_, sessionId: string, policy: AgentDelegationPolicy | null): Promise<AgentSessionMeta> => {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new Error('会话 ID 无效')
      }
      if (policy === null) {
        return updateAgentSessionMeta(sessionId, { delegationPolicy: undefined })
      }
      const normalized = normalizeDelegationPolicy(policy)
      if (!normalized) {
        throw new Error('无效的委派策略')
      }
      return updateAgentSessionMeta(sessionId, { delegationPolicy: normalized })
    },
  )

  // 获取会话的协作模式共享实时看板快照
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_COLLABORATION_BOARD,
    async (_, sessionId: string): Promise<CollaborationBoardState> => {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        return { sessionId: '', updatedAt: 0, tasks: [] }
      }
      return getCollaborationBoard(sessionId)
    },
  )

  // 更新 Agent 会话人设选择（下一轮生效；undefined 回退人设库默认）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.UPDATE_SESSION_PERSONA,
    async (_, id: string, personaId?: string): Promise<AgentSessionMeta> => {
      return updateAgentSessionMeta(id, { personaId })
    }
  )

  // 选择或清除 Agent 会话的活动 worktree
  ipcMain.handle(
    AGENT_IPC_CHANNELS.SET_ACTIVE_WORKTREE,
    async (_, input: SetAgentSessionActiveWorktreeInput): Promise<AgentSessionMeta> => {
      if (!input || typeof input.sessionId !== 'string' || (input.worktreePath !== null && typeof input.worktreePath !== 'string')) {
        throw new Error('活动 worktree 参数无效')
      }
      const session = getAgentSessionMeta(input.sessionId)
      if (!session) throw new Error(`Agent 会话不存在: ${input.sessionId}`)
      if (input.worktreePath === null) {
        // 同时追加默认检出，避免检出历史里的旧 worktree 目录仍在时继续劫持 cwd。
        return updateAgentSessionMeta(input.sessionId, buildWorktreeClearUpdates(session))
      }

      const access = normalizeFileAccessOptions({ sessionId: input.sessionId })
      if (!(await ensurePathAllowedWithWorktree(input.worktreePath, access))) {
        throw new Error('无权将该目录设为活动 worktree')
      }

      const requestedPath = normalizePathForCompare(realpathOrResolve(input.worktreePath))
      const selected = (await listWorktrees(input.worktreePath)).find((worktree) =>
        !worktree.isMain && normalizePathForCompare(realpathOrResolve(worktree.path)) === requestedPath,
      )
      if (!selected) throw new Error('指定目录不是可用的 linked worktree')

      const mainRepoRoot = await getMainRepoRoot(selected.path)
      if (!mainRepoRoot) throw new Error('无法确认 worktree 的主仓库')
      const activeWorktree = {
        path: realpathOrResolve(selected.path),
        mainRepoRoot: realpathOrResolve(mainRepoRoot),
        branch: selected.branch,
        selectedAt: Date.now(),
      }
      // 记下选择时的 HEAD，分支日后被删掉时仍能重建这个 worktree。
      const baseCommit = await readWorktreeHeadCommit(activeWorktree.path)
      return updateAgentSessionMeta(input.sessionId, {
        activeWorktree,
        checkoutHistory: appendCheckoutEntry(
          session.checkoutHistory,
          checkoutFromActiveWorktree(activeWorktree, baseCommit),
        ),
      })
    },
  )

  // ===== 变更请求（Pull Request）追踪 =====

  ipcMain.handle(
    CHANGE_REQUESTS_IPC_CHANNELS.ACTION,
    async (_, input: ChangeRequestsActionInput) => {
      if (!input || !isNonEmptyString(input.sessionId)) throw new Error('sessionId 必填')
      return handleChangeRequestsAction(input)
    }
  )

  // 从会话检出日志恢复被删除的 worktree
  ipcMain.handle(
    AGENT_IPC_CHANNELS.RESTORE_SESSION_WORKTREE,
    async (_, sessionId: unknown, worktreePath: unknown): Promise<AgentSessionMeta> => {
      if (!isNonEmptyString(sessionId) || !isNonEmptyString(worktreePath)) {
        throw new Error('恢复 worktree 参数无效')
      }
      const session = getAgentSessionMeta(sessionId)
      if (!session) throw new Error(`Agent 会话不存在: ${sessionId}`)

      const entry = (session.checkoutHistory ?? []).find((item) => (
        item.kind === 'worktree' && normalizePathForCompare(item.path) === normalizePathForCompare(worktreePath)
      ))
      if (!entry?.branch) throw new Error('检出日志中没有该 worktree 的记录')
      const repoPath = entry.mainRepoRoot ?? (await getMainRepoRoot(entry.path))
      if (!repoPath) throw new Error('无法确定 worktree 所属仓库，不能恢复')

      await restoreWorktree({ path: entry.path, branch: entry.branch, baseCommit: entry.baseCommit, repoPath })

      const activeWorktree = {
        path: entry.path,
        mainRepoRoot: repoPath,
        branch: entry.branch,
        selectedAt: Date.now(),
      }
      const restored = updateAgentSessionMeta(sessionId, {
        activeWorktree,
        checkoutHistory: appendCheckoutEntry(
          session.checkoutHistory,
          checkoutFromActiveWorktree(activeWorktree, entry.baseCommit),
        ),
      })
      const mainWindow = BrowserWindow.getAllWindows().find((window) => !window.isDestroyed())
      if (mainWindow) mainWindow.webContents.send(AGENT_IPC_CHANNELS.ACTIVE_WORKTREE_UPDATED, restored)
      return restored
    }
  )

  // 删除 Agent 会话
  ipcMain.handle(
    AGENT_IPC_CHANNELS.DELETE_SESSION,
    async (_, id: string, options?: DeleteAgentSessionOptions): Promise<void> => {
      // 仅当调用方显式传入 false 才保留工作区会话数据或跳过子会话级联；
      // 旧调用方与内部流程维持原有完整删除行为。
      const deleteSessionData = options?.deleteSessionData !== false
      const deleteDescendants = options?.deleteDescendants !== false
      await deleteAgentSessionCompletely(id, { deleteSessionData, deleteDescendants })
    }
  )

  // 切换 Agent 会话置顶状态
  ipcMain.handle(
    AGENT_IPC_CHANNELS.TOGGLE_PIN,
    async (_, id: string): Promise<AgentSessionMeta> => {
      const sessions = listAgentSessions()
      const current = sessions.find((s) => s.id === id)
      if (!current) throw new Error(`Agent session not found: ${id}`)
      const newPinned = !current.pinned
      // 置顶时自动取消归档
      const updates: Partial<AgentSessionMeta> = { pinned: newPinned }
      if (newPinned && current.archived) {
        updates.archived = false
      }
      // 用户明确置顶临时草稿时，将其提升为普通会话，避免被草稿过滤后不可见。
      if (newPinned && current.isDraft) {
        updates.isDraft = false
      }
      return updateAgentSessionMeta(id, updates)
    }
  )

  // 切换 Agent 会话星标状态
  ipcMain.handle(
    AGENT_IPC_CHANNELS.TOGGLE_STAR,
    async (_, id: string): Promise<AgentSessionMeta> => {
      const sessions = listAgentSessions()
      const current = sessions.find((s) => s.id === id)
      if (!current) throw new Error(`Agent session not found: ${id}`)
      return updateAgentSessionMeta(id, { starred: !current.starred })
    }
  )

  // 清除 Agent 会话完成状态（兼容清除旧版 manualWorking）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.CLEAR_COMPLETION_STATE,
    async (_, id: string): Promise<AgentSessionMeta> => {
      const sessions = listAgentSessions()
      const current = sessions.find((s) => s.id === id)
      if (!current) throw new Error(`Agent session not found: ${id}`)
      const updates: Partial<AgentSessionMeta> = {}
      if (current.manualWorking) updates.manualWorking = false
      if (current.completedButUnconfirmed) updates.completedButUnconfirmed = false
      if (Object.keys(updates).length === 0) return current
      return updateAgentSessionMeta(id, updates)
    }
  )

  // 切换 Agent 会话归档状态
  ipcMain.handle(
    AGENT_IPC_CHANNELS.TOGGLE_ARCHIVE,
    async (_, id: string): Promise<AgentSessionMeta> => {
      const sessions = listAgentSessions()
      const current = sessions.find((s) => s.id === id)
      if (!current) throw new Error(`Agent session not found: ${id}`)
      const newArchived = !current.archived
      // 归档时自动取消置顶
      const updates: Partial<AgentSessionMeta> = { archived: newArchived }
      if (newArchived && current.pinned) {
        updates.pinned = false
      }
      // 手动归档是明确的保留意图；将草稿提升为普通归档会话，保留可见入口。
      if (newArchived && current.isDraft) {
        updates.isDraft = false
      }
      return updateAgentSessionMeta(id, updates)
    }
  )

  // 搜索 Agent 会话消息内容（兼容旧版单字符串入参与新版对象入参）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.SEARCH_MESSAGES,
    async (_, input: unknown) => {
      if (typeof input === 'string') return searchAgentSessionMessages(input)
      if (!input || typeof input !== 'object') return []
      const payload = input as Record<string, unknown>
      return searchAgentSessionMessages({
        query: typeof payload.query === 'string' ? payload.query : '',
        ...(typeof payload.workspaceId === 'string' ? { workspaceId: payload.workspaceId } : {}),
        ...(payload.includeArchived === true ? { includeArchived: true } : {}),
        ...(payload.role === 'user' || payload.role === 'assistant' ? { role: payload.role } : {}),
        ...(typeof payload.since === 'number' || typeof payload.since === 'string' ? { since: payload.since } : {}),
        ...(typeof payload.until === 'number' || typeof payload.until === 'string' ? { until: payload.until } : {}),
        ...(typeof payload.limit === 'number' ? { limit: payload.limit } : {}),
      })
    }
  )

  // 搜索可引用的 Agent 会话；省略 workspaceId 时跨工作区搜索。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.SEARCH_SESSION_REFERENCES,
    async (_, input: AgentSessionReferenceSearchInput) => {
      return searchAgentSessionReferences(input)
    }
  )

  // 迁移 Agent 会话到另一个工作区
  ipcMain.handle(
    AGENT_IPC_CHANNELS.MOVE_SESSION_TO_WORKSPACE,
    async (_, input: MoveSessionToWorkspaceInput): Promise<AgentSessionMeta> => {
      if (isAgentSessionBusy(input.sessionId)) {
        throw new Error('会话正在启动、运行或仍有排队消息，请停止或清空队列后再迁移')
      }
      const moved = moveSessionToWorkspace(input.sessionId, input.targetWorkspaceId)
      feishuBridgeManager.syncWorkspaceForSession(moved.id, moved.workspaceId!)
      return moved
    }
  )

  // 分叉 Agent 会话
  ipcMain.handle(
    AGENT_IPC_CHANNELS.FORK_SESSION,
    async (_, input: ForkSessionInput): Promise<AgentSessionMeta> => {
      const session = await forkAgentSession(input)
      // Fork 直接在 session manager 内创建元数据，绕过 CREATE_SESSION 的镜像生命周期。
      // 将它作为新的桌面会话处理，确保 Pi fork 也会立即获得可双向续聊的飞书群。
      feishuBridgeManager.ensureSessionMirror(session).catch((error) => {
        console.error('[飞书 Session 镜像] 分叉会话建群失败:', error)
      })
      return session
    }
  )

  // 快照回退（同一会话内回退到指定点）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.REWIND_SESSION,
    async (_, input: RewindSessionInput): Promise<RewindSessionResult> => {
      return rewindAgentSession(
        input.sessionId,
        input.assistantMessageUuid,
      )
    }
  )

  // ===== Agent 工作区管理相关 =====

  // 确保默认工作区存在
  ensureDefaultWorkspace()

  // 获取 Agent 工作区列表
  ipcMain.handle(
    AGENT_IPC_CHANNELS.LIST_WORKSPACES,
    async (): Promise<AgentWorkspace[]> => {
      const workspaces = await listAgentWorkspacesWithProjectRootStatus()
      for (const workspace of workspaces) {
        if (workspace.projectRootPath) watchAttachedDirectory(workspace.projectRootPath)
        for (const filePath of getWorkspaceAttachedFiles(workspace.slug)) {
          watchAttachedDirectory(dirname(filePath))
        }
      }
      return workspaces
    }
  )

  // 创建项目时同时生成其首个 Agent 会话，避免项目以无会话状态进入界面。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.CREATE_PROJECT,
    async (_, input: import('@proma/shared').CreateAgentWorkspaceInput, channelId?: string, modelId?: string): Promise<import('@proma/shared').CreateAgentProjectResult> => {
      // 先等待一次性内置 Skills 迁移完成，确保后续读取/运行基于统一的共享只读根模型。
      await ensureDefaultSkillsReady()
      const workspace = await createAgentWorkspace(input)
      if (workspace.projectRootPath) watchAttachedDirectory(workspace.projectRootPath)

      try {
        const session = createAgentSession(undefined, channelId, workspace.id, modelId)
        feishuBridgeManager.ensureSessionMirror(session).catch((error) => {
          console.error('[飞书 Session 镜像] 项目首个会话建群失败:', error)
        })
        return { workspace, session }
      } catch (error) {
        try {
          deleteAgentWorkspace(workspace.id)
        } catch (rollbackError) {
          console.error('[项目创建] 首个会话创建失败后的项目回滚失败:', rollbackError)
        }
        throw error
      }
    }
  )

  // 更新 Agent 工作区
  ipcMain.handle(
    AGENT_IPC_CHANNELS.UPDATE_WORKSPACE,
    async (_, id: string, updates: { name: string }): Promise<AgentWorkspace> => {
      return updateAgentWorkspace(id, updates)
    }
  )

  // 重新选择本地项目根目录，保留原项目、会话和配置。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.RELINK_WORKSPACE_PROJECT_ROOT,
    async (_, id: string, projectRootPath: string): Promise<AgentWorkspace> => {
      const previousRoot = getAgentWorkspace(id)?.projectRootPath
      const updated = await relinkAgentWorkspaceProjectRoot(id, projectRootPath)
      if (previousRoot && previousRoot !== updated.projectRootPath) {
        releaseDirectoryWatcherIfUnreferenced(previousRoot)
      }
      if (updated.projectRootPath) watchAttachedDirectory(updated.projectRootPath)
      return updated
    }
  )

  // 在缺失本地项目的原路径恢复空目录。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.RESTORE_WORKSPACE_PROJECT_ROOT,
    async (_, id: string): Promise<AgentWorkspace> => {
      const updated = await restoreAgentWorkspaceProjectRoot(id)
      if (updated.projectRootPath) watchAttachedDirectory(updated.projectRootPath)
      return updated
    }
  )

  // ===== SSH 远端项目 IPC =====

  ipcMain.handle(SSH_IPC_CHANNELS.LIST_CONFIG_HOSTS, async (): Promise<SshConfigHostEntry[]> => {
    return listSshConfigHosts()
  })

  ipcMain.handle(SSH_IPC_CHANNELS.TEST_CONNECTION, async (_, input: SshTestConnectionInput): Promise<SshTestConnectionResult> => {
    return testSshConnection(input)
  })

  ipcMain.handle(SSH_IPC_CHANNELS.LIST_REMOTE_DIR, async (_, input: SshListDirInput): Promise<SshListDirResult> => {
    return sshSessionManager.listDirectory(input.target, input.dirPath ?? input.target.remotePath ?? '~')
  })

  ipcMain.handle(SSH_IPC_CHANNELS.CREATE_REMOTE_DIR, async (_, input: SshCreateDirInput): Promise<string> => {
    return sshSessionManager.mkdir(input.target, input.dirPath)
  })

  ipcMain.handle(SSH_IPC_CHANNELS.READ_REMOTE_FILE, async (_, input: SshReadFileInput): Promise<string> => {
    return sshSessionManager.readFileText(input.target, input.filePath, input.maxBytes)
  })

  ipcMain.handle(SSH_IPC_CHANNELS.WRITE_REMOTE_FILE, async (_, input: SshWriteFileInput): Promise<void> => {
    return sshSessionManager.writeFileText(input.target, input.filePath, input.content)
  })

  ipcMain.handle(SSH_IPC_CHANNELS.GET_RUNTIME_STATUS, async (_, target: SshProjectTarget): Promise<SshRuntimeStatus> => {
    const runtime = sshSessionManager.getRuntimeStatus(target)
    return {
      ...runtime,
      activeForwards: sshPortForwardManager.countActiveForwards(target),
    }
  })

  ipcMain.handle(SSH_IPC_CHANNELS.BG_LIST, async (_, target: SshProjectTarget): Promise<SshBgJobSummary[]> => {
    const jobs = await sshSessionManager.bgList(target)
    return jobs.map((j) => ({
      jobId: j.job_id,
      pid: j.pid,
      running: j.running,
      cmd: j.cmd,
      cwd: j.cwd,
      logPath: j.log_path,
      logSize: j.log_size,
      startedAtMs: j.started_at_ms,
    }))
  })

  ipcMain.handle(
    SSH_IPC_CHANNELS.BG_LOGS,
    async (
      _,
      input: { target: SshProjectTarget; jobId: string; offset?: number; tailLines?: number; maxBytes?: number },
    ): Promise<SshBgLogsPayload> => {
      const res = await sshSessionManager.bgLogs(input.target, input.jobId, {
        offset: input.offset,
        tailLines: input.tailLines,
        maxBytes: input.maxBytes,
      })
      return {
        jobId: res.job_id,
        running: res.running,
        content: res.content,
        offset: res.offset,
        nextOffset: res.next_offset,
        totalSize: res.total_size,
        truncated: res.truncated,
      }
    },
  )

  ipcMain.handle(
    SSH_IPC_CHANNELS.BG_STOP,
    async (_, input: { target: SshProjectTarget; jobId: string; force?: boolean }): Promise<SshBgJobSummary> => {
      const job = await sshSessionManager.bgStop(input.target, input.jobId, Boolean(input.force))
      return {
        jobId: job.job_id,
        pid: job.pid,
        running: job.running,
        cmd: job.cmd,
        cwd: job.cwd,
        logPath: job.log_path,
        logSize: job.log_size,
        startedAtMs: job.started_at_ms,
      }
    },
  )

  ipcMain.handle(SSH_IPC_CHANNELS.FORWARD_LIST, async (_, target?: SshProjectTarget): Promise<SshPortForwardRecord[]> => {
    return sshPortForwardManager.listForwards(target)
  })

  ipcMain.handle(SSH_IPC_CHANNELS.FORWARD_START, async (_, input: SshPortForwardStartInput): Promise<SshPortForwardRecord> => {
    return sshPortForwardManager.startForward(input)
  })

  ipcMain.handle(SSH_IPC_CHANNELS.FORWARD_STOP, async (_, id: string): Promise<boolean> => {
    return sshPortForwardManager.stopForward(id)
  })

  // 删除 Agent 工作区
  ipcMain.handle(
    AGENT_IPC_CHANNELS.DELETE_WORKSPACE,
    async (_, id: string): Promise<void> => {
      const deletingWorkspace = getAgentWorkspace(id)
      if (!deletingWorkspace) {
        return deleteAgentWorkspace(id)
      }

      // 守卫前置：在删除任何会话/自动任务前就拦截不可删除的工作区，
      // 否则会先把绑定数据删光、再由 deleteAgentWorkspace 抛错，造成数据丢失与状态不一致
      if (deletingWorkspace.slug === 'default') {
        throw new Error('默认项目不能删除')
      }
      if (deletingWorkspace.kind === 'steward') {
        throw new Error('智能会话工作区不能删除')
      }
      if (listAgentWorkspaces().length <= 1) {
        throw new Error('至少需要保留一个项目')
      }

      const affectedSessions = listAgentSessions()
        .filter((session) => session.workspaceId === id)
      const affectedSessionIds = affectedSessions.map((session) => session.id)
      const deletedAttachedFiles = [
        ...affectedSessions.flatMap((session) => session.attachedFiles ?? []),
        ...getWorkspaceAttachedFiles(deletingWorkspace.slug),
      ]
      const affectedAutomationIds = listAutomations()
        .filter((automation) => automation.workspaceId === id)
        .map((automation) => automation.id)
      const deletedProjectRoot = deletingWorkspace.projectRootPath
      const removedDingTalkBindings = dingtalkBridgeManager.removeBindingsForDeletedWorkspace(id, affectedSessionIds)
      const removedWeChatBindings = wechatBridge.removeBindingsForDeletedWorkspace(id, affectedSessionIds)
      const removedFeishuBindings = feishuBridgeManager.removeBindingsForDeletedWorkspace(id, affectedSessionIds)

      if (removedDingTalkBindings > 0) {
        console.log(`[项目删除] 已移除 ${removedDingTalkBindings} 条钉钉聊天绑定`)
      }
      if (removedWeChatBindings > 0) {
        console.log(`[项目删除] 已移除 ${removedWeChatBindings} 条微信聊天绑定`)
      }
      if (removedFeishuBindings > 0) {
        console.log(`[项目删除] 已移除 ${removedFeishuBindings} 条飞书聊天绑定`)
      }

      for (const sessionId of affectedSessionIds) {
        // Use the same tombstone-and-drain boundary as single-session deletion.
        // A headless/delegated run can be in preflight before it appears active.
        await stopAgentAndDrain(sessionId)
        closeTerminalsForSession(sessionId)
        await browserController.close(sessionId)
        deleteAgentSession(sessionId)
      }
      for (const automationId of affectedAutomationIds) {
        deleteAutomation(automationId)
      }
      if (affectedAutomationIds.length > 0) {
        broadcastAutomationsChanged()
      }
      deleteAgentWorkspace(id)

      releaseAttachedFileWatchers(deletedAttachedFiles)
      if (deletedProjectRoot) releaseDirectoryWatcherIfUnreferenced(deletedProjectRoot)
    }
  )

  // 重排工作区顺序
  ipcMain.handle(
    AGENT_IPC_CHANNELS.REORDER_WORKSPACES,
    async (_, orderedIds: string[]): Promise<AgentWorkspace[]> => {
      return reorderAgentWorkspaces(orderedIds)
    }
  )

  // ===== 管家（Steward） =====

  ipcMain.handle(
    STEWARD_IPC_CHANNELS.GET_CONFIG,
    async (): Promise<import('@proma/shared').StewardConfig> => getStewardConfig()
  )

  // 启用管家：创建工作区并复用或新建首个会话。工作区本身不可删除，停用只关闭功能。
  ipcMain.handle(
    STEWARD_IPC_CHANNELS.ENABLE,
    async (_, channelId?: string, modelId?: string): Promise<import('@proma/shared').StewardEnableResult> => {
      const { config, workspace } = await enableSteward()
      const existingSession = listAgentSessions()
        .filter((session) => session.workspaceId === workspace.id && !session.archived && !session.isDraft)
        .sort((a, b) => b.updatedAt - a.updatedAt)[0]
      // 启用智能会话：创建工作区并复用或新建首个默认标题会话（新智能会话，首条消息后自动命名）。
      const session = existingSession ?? createAgentSession(undefined, channelId, workspace.id, modelId)
      return { config, workspace, session }
    }
  )

  ipcMain.handle(
    STEWARD_IPC_CHANNELS.UPDATE_CONFIG,
    async (_, input: import('@proma/shared').StewardUpdateConfigInput): Promise<import('@proma/shared').StewardConfig> => {
      const config = updateStewardConfig(input)
      return config
    }
  )

  const broadcastProjectsChanged = (): void => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(STEWARD_PROJECT_IPC_CHANNELS.CHANGED)
    }
  }
  onStewardProjectsChanged(broadcastProjectsChanged)

  // 管家中继列表 / 详情：与项目 IPC 一样先核实来源会话属于已启用的管家；
  // 只返回脱敏 DTO，绝不把 origin / contextToken 等敏感字段交给 renderer。
  const broadcastRelaysChanged = (): void => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(STEWARD_RELAY_IPC_CHANNELS.CHANGED)
    }
  }
  onStewardRelaysChanged(broadcastRelaysChanged)
  const broadcastRelaySettled = (relay: import('@proma/shared').StewardRelayDto): void => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(STEWARD_RELAY_IPC_CHANNELS.SETTLED, relay)
    }
  }
  onStewardRelaySettled(broadcastRelaySettled)
  const broadcastWorkerMessage = (event: import('@proma/shared').StewardWorkerMessageEvent): void => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(STEWARD_RELAY_IPC_CHANNELS.WORKER_MESSAGE, event)
    }
  }
  onStewardWorkerMessage(broadcastWorkerMessage)
  // 启动时先 reconcile 旧进程遗留的 running / 过期记录，再推进回传 outbox。
  pruneStewardRelays()
  void processRelayDeliveryOutbox()

  ipcMain.handle(
    STEWARD_RELAY_IPC_CHANNELS.LIST,
    async (_, originSessionId: string, filter?: import('@proma/shared').StewardRelayListFilter): Promise<import('@proma/shared').StewardRelayDto[]> => {
      const origin = assertStewardOriginSession(originSessionId)
      // 使用主进程已校验的会话 ID，避免调用方尾随空格等导致过滤失效。
      return listStewardRelayDtos({ ...filter, originSessionId: origin.id })
    }
  )

  ipcMain.handle(
    STEWARD_RELAY_IPC_CHANNELS.CANCEL,
    async (_, originSessionId: string, relayId: string, reason?: string): Promise<import('@proma/shared').StewardRelayDto> => {
      const origin = assertStewardOriginSession(originSessionId)
      const { relay } = cancelStewardRelay(relayId, origin.id, reason)
      return toStewardRelayDto(relay)
    }
  )


  // ===== 工作区能力（MCP + Skill） =====

  // 获取工作区能力摘要
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_CAPABILITIES,
    async (_, workspaceSlug: string): Promise<WorkspaceCapabilities> => {
      await ensureDefaultSkillsReady()
      return getWorkspaceCapabilities(workspaceSlug)
    }
  )

  // 获取工作区 MCP 配置
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_MCP_CONFIG,
    async (_, workspaceSlug: string): Promise<WorkspaceMcpConfig> => {
      return getWorkspaceMcpConfig(workspaceSlug)
    }
  )

  // Save full MCP configurations defensively: renderer-provided test results are
  // display data, not authorization to load an MCP. Newly enabled or changed
  // entries are persisted disabled and receive the same real validation as a
  // card toggle before they can become enabled.
  ipcMain.handle(
    AGENT_IPC_CHANNELS.SAVE_MCP_CONFIG,
    async (_, workspaceSlug: string, config: WorkspaceMcpConfig, options?: import('@proma/shared').SaveWorkspaceMcpConfigOptions): Promise<void> => {
      for (const name of options?.explicitlyDisabledServerNames ?? []) {
        clearWorkspaceMcpPendingValidation(workspaceSlug, name)
      }
      const pendingValidations: Array<{ name: string; candidate: import('@proma/shared').McpServerEntry }> = []
      const servers: WorkspaceMcpConfig['servers'] = {}

      const configServerNames = new Set(Object.keys(config.servers))
      clearMissingWorkspaceMcpPendingValidations(workspaceSlug, configServerNames)
      for (const [name, entry] of Object.entries(config.servers)) {
        const entryWithoutTestResult = { ...entry }
        delete entryWithoutTestResult.lastTestResult
        const candidate = { ...entryWithoutTestResult, enabled: true }
        if (entry.enabled) {
          // `lastTestResult` is renderer-visible display data, not proof that an
          // MCP can be loaded. Re-validate every enabled entry, including
          // configs created by earlier app versions or manually edited on disk.
          servers[name] = { ...entryWithoutTestResult, enabled: false }
          pendingValidations.push({ name, candidate })
          setWorkspaceMcpPendingValidation(workspaceSlug, name, candidate)
        } else {
          const pendingCandidate = getWorkspaceMcpPendingValidation(workspaceSlug, name)
          const pendingEntry = pendingCandidate ? { ...pendingCandidate, enabled: false } : undefined
          if (pendingEntry && getMcpEntryFingerprint(pendingEntry) === getMcpEntryFingerprint(entry)) {
            servers[name] = pendingEntry
            pendingValidations.push({ name, candidate: pendingCandidate! })
          } else {
            clearWorkspaceMcpPendingValidation(workspaceSlug, name)
            // Do not persist renderer-provided verification data for disabled entries.
            servers[name] = entryWithoutTestResult
          }
        }
      }

      const pendingConfig = { servers }
      const refreshGeneration = advanceWorkspaceMcpRefreshGeneration(workspaceSlug)
      saveWorkspaceMcpConfig(workspaceSlug, pendingConfig)
      for (const validation of pendingValidations) {
        await validateAndConditionallyPersistMcp(
          workspaceSlug,
          validation.name,
          validation.candidate,
          getMcpEntryFingerprint(pendingConfig.servers[validation.name]!),
          refreshGeneration,
        )
      }
    }
  )

  // Remove a single MCP from the current main-process snapshot. This must not
  // use the full-config save flow: that flow deliberately re-validates enabled
  // entries, which would transiently disable unrelated MCPs during deletion.
  ipcMain.handle(
    AGENT_IPC_CHANNELS.DELETE_MCP,
    async (_, workspaceSlug: string, name: string): Promise<WorkspaceMcpConfig> => {
      const current = getWorkspaceMcpConfig(workspaceSlug)
      const config = removeMcpServerFromConfig(current, name)
      advanceWorkspaceMcpRefreshGeneration(workspaceSlug)
      clearWorkspaceMcpPendingValidation(workspaceSlug, name)
      saveWorkspaceMcpConfig(workspaceSlug, config)
      return config
    },
  )

  // Atomically toggle one MCP. Any later save advances the workspace refresh
  // generation, while fingerprint matching protects this entry's validation writeback.
  ipcMain.handle(
    AGENT_IPC_CHANNELS.SET_MCP_ENABLED_AND_VALIDATE,
    async (_, workspaceSlug: string, name: string, enabled: boolean): Promise<import('@proma/shared').McpConnectionMutationResult> => {
      const current = getWorkspaceMcpConfig(workspaceSlug)
      const entry = current.servers[name]
      if (!entry) throw new Error('找不到 MCP 配置')

      const entryWithoutTestResult = { ...entry }
      delete entryWithoutTestResult.lastTestResult
      if (!enabled) {
        const config = { servers: { ...current.servers, [name]: { ...entry, enabled: false } } }
        advanceWorkspaceMcpRefreshGeneration(workspaceSlug)
        clearWorkspaceMcpPendingValidation(workspaceSlug, name)
        saveWorkspaceMcpConfig(workspaceSlug, config)
        return { config, verification: { success: true, message: 'MCP 已关闭' } }
      }

      // Keep the entry disabled until the real handshake succeeds. This prevents
      // the runtime from repeatedly starting a known-invalid server.
      const pendingEntry = { ...entryWithoutTestResult, enabled: false }
      const pendingConfig = { servers: { ...current.servers, [name]: pendingEntry } }
      // Keep this candidate in memory so an unrelated full-config save during
      // the handshake preserves and resumes the validation instead of treating
      // the temporary disabled entry as a user-requested disable.
      const refreshGeneration = advanceWorkspaceMcpRefreshGeneration(workspaceSlug)
      setWorkspaceMcpPendingValidation(workspaceSlug, name, { ...entryWithoutTestResult, enabled: true })
      saveWorkspaceMcpConfig(workspaceSlug, pendingConfig)
      return validateAndConditionallyPersistMcp(
        workspaceSlug,
        name,
        { ...entryWithoutTestResult, enabled: true },
        getMcpEntryFingerprint(pendingEntry),
        refreshGeneration,
      )
    },
  )

  // Atomically install a catalog MCP. Existing configs win instead of being
  // replaced by a stale renderer snapshot.
  ipcMain.handle(
    AGENT_IPC_CHANNELS.INSTALL_MCP_AND_VALIDATE,
    async (_, workspaceSlug: string, name: string, entry: import('@proma/shared').McpServerEntry): Promise<import('@proma/shared').McpInstallMutationResult> => {
      const current = getWorkspaceMcpConfig(workspaceSlug)
      if (current.servers[name]) {
        return {
          installed: false,
          config: current,
          verification: { success: Boolean(current.servers[name]?.lastTestResult?.success), message: 'MCP 已存在' },
        }
      }

      const entryWithoutTestResult = { ...entry }
      delete entryWithoutTestResult.lastTestResult
      if (!entry.enabled) {
        const config = { servers: { ...current.servers, [name]: entryWithoutTestResult } }
        advanceWorkspaceMcpRefreshGeneration(workspaceSlug)
        saveWorkspaceMcpConfig(workspaceSlug, config)
        return { installed: true, config, verification: { success: true, message: 'MCP 已添加，等待配置' } }
      }

      // Newly installed catalog MCPs are also kept disabled until validation.
      const pendingEntry = { ...entryWithoutTestResult, enabled: false }
      const pendingConfig = { servers: { ...current.servers, [name]: pendingEntry } }
      // Keep this candidate in memory so an unrelated full-config save during
      // the handshake preserves and resumes the validation instead of treating
      // the temporary disabled entry as a user-requested disable.
      const refreshGeneration = advanceWorkspaceMcpRefreshGeneration(workspaceSlug)
      setWorkspaceMcpPendingValidation(workspaceSlug, name, { ...entryWithoutTestResult, enabled: true })
      saveWorkspaceMcpConfig(workspaceSlug, pendingConfig)
      const result = await validateAndConditionallyPersistMcp(
        workspaceSlug,
        name,
        { ...entryWithoutTestResult, enabled: true },
        getMcpEntryFingerprint(pendingEntry),
        refreshGeneration,
      )
      return { installed: true, ...result }
    },
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.START_MCP_OAUTH,
    async (_, input: import('@proma/shared').StartMcpOAuthInput): Promise<import('@proma/shared').McpOAuthStartResult> => {
      return startMcpOAuth(input)
    }
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.SAVE_MCP_OAUTH_CLIENT_SECRET,
    (_, input: import('@proma/shared').SaveMcpOAuthClientSecretInput): void => {
      saveMcpOAuthClientSecret(input)
    }
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.SAVE_MCP_API_KEY,
    async (_, input: import('@proma/shared').SaveMcpApiKeyInput): Promise<void> => {
      return saveMcpApiKey(input)
    }
  )

  // The renderer removes the transport config first, then calls this handler
  // to remove only the matching encrypted Keychain payload.
  ipcMain.handle(
    AGENT_IPC_CHANNELS.DELETE_MCP_CREDENTIAL,
    async (_, workspaceSlug: string, serverName: string): Promise<void> => {
      return deleteMcpCredential(workspaceSlug, serverName)
    }
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_CLI_INTEGRATION_STATUSES,
    async (_, workspaceSlug: string): Promise<import('@proma/shared').CliIntegrationStatus[]> => {
      return getCliIntegrationStatuses(undefined, getDisabledCliIntegrationIds(workspaceSlug))
    }
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.SET_CLI_INTEGRATION_ENABLED,
    async (_, workspaceSlug: string, id: string, enabled: boolean): Promise<import('@proma/shared').CliIntegrationStatus[]> => {
      setCliIntegrationEnabled(workspaceSlug, id, enabled)
      return getCliIntegrationStatuses(undefined, getDisabledCliIntegrationIds(workspaceSlug))
    },
  )

  // 测试 MCP 服务器连接
  ipcMain.handle(
    AGENT_IPC_CHANNELS.TEST_MCP_SERVER,
    async (_, workspaceSlug: string, name: string, entry: import('@proma/shared').McpServerEntry): Promise<{ success: boolean; message: string }> => {
      const { validateMcpServer } = await import('@proma/daemon/lib/mcp-validator')
      const result = await validateMcpServer(name, entry, workspaceSlug)
      return {
        success: result.valid,
        message: result.valid ? (result.message ?? '连接成功') : (result.reason || '连接失败'),
      }
    }
  )

  // 获取 Skill 列表（工作区本地 + 内置共享根 + 用户全局），设置页 UI 用
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_SKILLS,
    async (_, workspaceSlug: string): Promise<SkillMeta[]> => {
      // 旧版内置副本迁移后置：首次读取列表前等它完成，避免展示迁移前的工作区副本。
      await ensureDefaultSkillsReady()
      const workspaceSkills = getAllWorkspaceSkills(workspaceSlug)
      // 同名时按 工作区 > 内置 > 用户全局 的优先级去重（列表不出现重复 slug）。
      const visibleSlugs = new Set(workspaceSkills.map((skill) => skill.slug))
      const userGlobalSkills = getUserGlobalSkills().filter((skill) => !visibleSlugs.has(skill.slug))
      return [...workspaceSkills, ...userGlobalSkills]
    }
  )

  // 获取工作区 Skill 使用记录（最后使用时间与次数）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_SKILL_USAGE,
    async (_, workspaceSlug: unknown) => {
      if (!isNonEmptyString(workspaceSlug)) return {}
      return getSkillUsage(workspaceSlug)
    }
  )

  // 读取会话交付物（Present 登记的文件）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.LIST_SESSION_ARTIFACTS,
    async (_, sessionId: unknown) => {
      if (!isNonEmptyString(sessionId)) return []
      const session = getAgentSessionMeta(sessionId)
      if (!session?.workspaceId) return []
      const workspace = getAgentWorkspace(session.workspaceId)
      if (!workspace?.slug) return []
      return listSessionArtifacts(workspace.slug, sessionId)
    }
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.REMOVE_SESSION_ARTIFACT,
    async (_, sessionId: unknown, path: unknown) => {
      if (!isNonEmptyString(sessionId) || !isNonEmptyString(path)) return []
      const session = getAgentSessionMeta(sessionId)
      if (!session?.workspaceId) return []
      const workspace = getAgentWorkspace(session.workspaceId)
      if (!workspace?.slug) return []
      return removeSessionArtifact(workspace.slug, sessionId, path)
    }
  )

  // 获取工作区 Skills 目录绝对路径
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_SKILLS_DIR,
    async (_, workspaceSlug: string): Promise<string> => {
      return getWorkspaceSkillsDir(workspaceSlug)
    }
  )

  // 由主进程按 workspace + slug 重新定位目录，避免 renderer 的异步 Skills 根路径过期。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.OPEN_SKILL_FOLDER,
    async (_, workspaceSlug: string, skillSlug: string): Promise<void> => {
      await ensureDefaultSkillsReady()
      const error = await shell.openPath(resolveSkillFolderForUi(workspaceSlug, skillSlug))
      if (error) throw new Error(`无法打开 Skill 目录: ${error}`)
    }
  )

  // 删除工作区本地 Skill（内置共享只读与用户全局 Skill 拒绝）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.DELETE_SKILL,
    async (_, workspaceSlug: string, skillSlug: string): Promise<void> => {
      await ensureDefaultSkillsReady()
      assertSkillMutable(workspaceSlug, skillSlug)
      return deleteWorkspaceSkill(workspaceSlug, skillSlug)
    }
  )

  // 切换 Skill 启用/禁用
  // 优先级与 Skill 列表一致：工作区本地 > 内置只读根 > 用户全局。
  // 用户全局写 settings.json 全局名单；内置写工作区 config.json 名单；本地仍移动目录。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.TOGGLE_SKILL,
    async (_, workspaceSlug: string, skillSlug: string, enabled: boolean): Promise<void> => {
      await ensureDefaultSkillsReady()
      if (hasWorkspaceLocalSkill(workspaceSlug, skillSlug)) {
        return toggleWorkspaceSkill(workspaceSlug, skillSlug, enabled)
      }
      if (isBundledDefaultSkill(skillSlug)) {
        setBundledDefaultSkillEnabled(workspaceSlug, skillSlug, enabled)
        return
      }
      if (isUserGlobalSkillSlug(skillSlug)) {
        setUserGlobalSkillEnabled(skillSlug, enabled)
        return
      }
      throw new Error(`Skill 不存在: ${skillSlug}`)
    }
  )

  // 将内置 Skill 复制为当前工作区的可编辑副本（fork）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.FORK_DEFAULT_SKILL,
    async (_, workspaceSlug: string, skillSlug: string): Promise<SkillMeta> => {
      await ensureDefaultSkillsReady()
      return forkBundledDefaultSkill(workspaceSlug, skillSlug)
    }
  )

  // 获取其他工作区的 Skill 列表（仅工作区本地 Skill，不含共享内置）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_OTHER_WORKSPACE_SKILLS,
    async (_, currentSlug: string) => {
      await ensureDefaultSkillsReady()
      return getOtherWorkspaceSkills(currentSlug)
    }
  )

  // 从其他工作区批量导入多个 Skill
  ipcMain.handle(
    AGENT_IPC_CHANNELS.BATCH_IMPORT_SKILLS_FROM_WORKSPACES,
    async (_, targetSlug: string, selections: BulkImportWorkspaceSelection[]): Promise<BulkImportSkillsResult> => {
      return batchImportSkillsFromWorkspaces(targetSlug, selections)
    }
  )

  // 从源工作区同步更新已导入的 Skill
  ipcMain.handle(
    AGENT_IPC_CHANNELS.UPDATE_SKILL_FROM_SOURCE,
    async (_, targetSlug: string, skillSlug: string): Promise<SkillMeta> => {
      await ensureDefaultSkillsReady()
      assertSkillMutable(targetSlug, skillSlug)
      return updateSkillFromSource(targetSlug, skillSlug)
    }
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.READ_SKILL_CONTENT,
    async (_, workspaceSlug: string, skillSlug: string): Promise<string> => {
      await ensureDefaultSkillsReady()
      // 读取优先级与列表一致：工作区本地 → 内置共享只读根 → 用户全局。
      try {
        return readWorkspaceSkillContent(workspaceSlug, skillSlug)
      } catch (error) {
        const bundledContent = readBundledSkillContent(skillSlug)
        if (bundledContent !== undefined) return bundledContent
        return readUserGlobalSkillContent(workspaceSlug, skillSlug, readWorkspaceSkillContent)
      }
    }
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.WRITE_SKILL_CONTENT,
    async (_, workspaceSlug: string, skillSlug: string, content: string): Promise<void> => {
      await ensureDefaultSkillsReady()
      assertSkillMutable(workspaceSlug, skillSlug)
      writeWorkspaceSkillContent(workspaceSlug, skillSlug, content)
    }
  )

  // ===== Skill 子文件管理 =====

  ipcMain.handle(
    AGENT_IPC_CHANNELS.LIST_SKILL_FILES,
    async (_, workspaceSlug: string, skillSlug: string) => {
      await ensureDefaultSkillsReady()
      return listSkillFiles(workspaceSlug, skillSlug)
    }
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.READ_SKILL_FILE,
    async (_, workspaceSlug: string, skillSlug: string, relativePath: string) => {
      await ensureDefaultSkillsReady()
      return readSkillFile(workspaceSlug, skillSlug, relativePath)
    }
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.WRITE_SKILL_FILE,
    async (_, workspaceSlug: string, skillSlug: string, relativePath: string, content: string): Promise<void> => {
      await ensureDefaultSkillsReady()
      assertSkillMutable(workspaceSlug, skillSlug)
      writeSkillFile(workspaceSlug, skillSlug, relativePath, content)
    }
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.CREATE_SKILL_ENTRY,
    async (_, workspaceSlug: string, skillSlug: string, relativePath: string, type: 'file' | 'directory'): Promise<void> => {
      await ensureDefaultSkillsReady()
      assertSkillMutable(workspaceSlug, skillSlug)
      createSkillEntry(workspaceSlug, skillSlug, relativePath, type)
    }
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.DELETE_SKILL_ENTRY,
    async (_, workspaceSlug: string, skillSlug: string, relativePath: string): Promise<void> => {
      await ensureDefaultSkillsReady()
      assertSkillMutable(workspaceSlug, skillSlug)
      deleteSkillEntry(workspaceSlug, skillSlug, relativePath)
    }
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.RENAME_SKILL_ENTRY,
    async (_, workspaceSlug: string, skillSlug: string, fromRelative: string, toRelative: string): Promise<void> => {
      await ensureDefaultSkillsReady()
      assertSkillMutable(workspaceSlug, skillSlug)
      renameSkillEntry(workspaceSlug, skillSlug, fromRelative, toRelative)
    }
  )

  // ===== 工作区记忆文件管理 =====

  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_WORKSPACE_MEMORY_SUMMARY,
    async (_, workspaceSlug: string): Promise<WorkspaceMemorySummary> => {
      return getWorkspaceMemorySummary(workspaceSlug)
    }
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.READ_WORKSPACE_AGENTS_MD,
    async (_, workspaceSlug: string): Promise<SkillFileContent> => {
      return readWorkspaceAgentsMd(workspaceSlug)
    }
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.WRITE_WORKSPACE_AGENTS_MD,
    async (_, workspaceSlug: string, content: string, expectedContent?: string): Promise<void> => {
      writeWorkspaceAgentsMd(workspaceSlug, content, expectedContent)
    }
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.LIST_WORKSPACE_AUTO_MEMORY_FILES,
    async (_, workspaceSlug: string) => {
      return listWorkspaceAutoMemoryFiles(workspaceSlug)
    }
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.READ_WORKSPACE_AUTO_MEMORY_FILE,
    async (_, workspaceSlug: string, relativePath: string): Promise<SkillFileContent> => {
      return readWorkspaceAutoMemoryFile(workspaceSlug, relativePath)
    }
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.WRITE_WORKSPACE_AUTO_MEMORY_FILE,
    async (_, workspaceSlug: string, relativePath: string, content: string, expectedContent?: string): Promise<void> => {
      writeWorkspaceAutoMemoryFile(workspaceSlug, relativePath, content, expectedContent)
    }
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.START_WORKSPACE_MEMORY_WATCH,
    async (event, workspaceSlug: string): Promise<void> => {
      const webContents = event.sender
      const existingSubscriptions = workspaceMemoryWatchSubscriptions.get(webContents.id)
      const existingEntry = existingSubscriptions?.get(workspaceSlug)
      if (existingEntry) {
        existingEntry.count += 1
        return
      }
      const unsubscribe = subscribeWorkspaceMemoryChanges(workspaceSlug, (change) => {
        if (!webContents.isDestroyed()) {
          webContents.send(AGENT_IPC_CHANNELS.WORKSPACE_MEMORY_FILE_CHANGED, { workspaceSlug, change })
        }
      })
      const subscriptions = existingSubscriptions ?? new Map<string, { count: number; unsubscribe: () => void }>()
      subscriptions.set(workspaceSlug, { count: 1, unsubscribe })
      workspaceMemoryWatchSubscriptions.set(webContents.id, subscriptions)
      if (!workspaceMemoryWatchDestroyedListeners.has(webContents.id)) {
        workspaceMemoryWatchDestroyedListeners.add(webContents.id)
        webContents.once('destroyed', () => {
          const active = workspaceMemoryWatchSubscriptions.get(webContents.id)
          if (active) {
            for (const entry of active.values()) entry.unsubscribe()
            workspaceMemoryWatchSubscriptions.delete(webContents.id)
          }
          workspaceMemoryWatchDestroyedListeners.delete(webContents.id)
        })
      }
    },
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.STOP_WORKSPACE_MEMORY_WATCH,
    async (event, workspaceSlug: string): Promise<void> => {
      stopWorkspaceMemoryWatch(event.sender.id, workspaceSlug)
    },
  )

  // 发送 Agent 消息（触发 Agent SDK 流式响应）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.SEND_MESSAGE,
    async (event, input: AgentSendInput): Promise<void> => {
      const releaseStart = reserveAgentSessionStart(input.sessionId)
      try {
        const session = getAgentSessionMeta(input.sessionId)
        if (session) {
          await feishuBridgeManager.startSessionMirrorRun(session).catch((error) => {
            console.error('[飞书 Session 镜像] 流式卡片初始化失败:', error)
          })
        }
        // runGeneration 是主进程内部运行身份；internalTurn / memoryDreamMode / projectMapProposalMode 是主进程内部模式标记；renderer IPC 绝不能指定或复用它们。
        const {
          runGeneration: _ignoredRunGeneration,
          internalTurn: _ignoredInternalTurn,
          memoryDreamMode: _ignoredMemoryDreamMode,
          projectMapProposalMode: _ignoredProjectMapProposalMode,
          ...publicInput
        } = input as AgentSendInput & { runGeneration?: unknown }
        await runAgent(publicInput, event.sender)
      } finally {
        releaseStart()
      }
    }
  )

  // renderer 的当前 Agent Tab 决定 partial 消息是前台 20fps 还是后台 4fps。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.SET_VISIBLE_STREAM_SESSION,
    async (event, sessionId: string | null): Promise<void> => {
      if (sessionId !== null && (typeof sessionId !== 'string' || sessionId.length === 0)) {
        throw new Error('可见 Agent 会话 ID 非法')
      }
      setVisibleAgentSession(event.sender, sessionId)
    },
  )

  // renderer 的嵌入视图（右侧面板等）上报可见会话：集合内会话后台 4fps，其余不可见会话只缓冲合并。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.SET_VISIBLE_STREAM_EMBEDDED_SESSIONS,
    async (event, sessionIds: unknown): Promise<void> => {
      setVisibleEmbeddedAgentSessions(event.sender, normalizeVisibleEmbeddedSessionIds(sessionIds))
    },
  )

  // 中止 Agent 执行
  ipcMain.handle(
    AGENT_IPC_CHANNELS.STOP_AGENT,
    async (_, sessionId: string): Promise<void> => {
      feishuBridgeManager.stopSessionMirrorRun(sessionId)
      stopAgent(sessionId)
    }
  )

  // ===== Agent 队列消息 =====

  // 主进程原子决定立即注入活跃 Agent 或进入 deferred queue。
  ipcMain.handle(
    AGENT_IPC_CHANNELS.SUBMIT_OR_ENQUEUE_MESSAGE,
    async (event, input: import('@proma/shared').AgentSubmitOrEnqueueInput): Promise<import('@proma/shared').AgentSubmitOrEnqueueResult> => {
      // internalTurn / memoryDreamMode / projectMapProposalMode 仅限主进程内部入口设置；renderer 提交消息入口必须剥离。
      const {
        internalTurn: _ignoredInternalTurn,
        memoryDreamMode: _ignoredMemoryDreamMode,
        projectMapProposalMode: _ignoredProjectMapProposalMode,
        ...publicInput
      } = input
      return submitOrEnqueueAgentMessage(publicInput, event.sender)
    },
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_QUEUED_MESSAGES,
    async (_, sessionId: string): Promise<import('@proma/shared').AgentQueuedMessageSnapshot[]> => {
      if (!sessionId || typeof sessionId !== 'string') return []
      return listQueuedAgentMessages(sessionId)
    },
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.CANCEL_QUEUED_MESSAGE,
    async (_, input: import('@proma/shared').AgentQueuedMessageControlInput): Promise<boolean> => {
      return cancelAgentQueuedMessage(input)
    },
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.MOVE_QUEUED_MESSAGE,
    async (_, input: import('@proma/shared').AgentMoveQueuedMessageInput): Promise<boolean> => {
      return moveAgentQueuedMessage(input)
    },
  )

  // ===== Agent 运行时设置 =====

  // 切换指定会话的 Agent runtime（空闲后下一轮生效）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.UPDATE_SESSION_CODEX_FAST_MODE,
    async (_, sessionId: string, enabled: boolean): Promise<AgentSessionMeta> => {
      if (typeof enabled !== 'boolean') {
        throw new Error(`无效的 Codex Fast Mode 状态: ${String(enabled)}`)
      }
      if (!getAgentSessionMeta(sessionId)) {
        throw new Error(`Agent 会话不存在: ${sessionId}`)
      }
      if (isAgentSessionActive(sessionId)) {
        throw new Error('Agent 正在运行，完成后再切换快速模式')
      }
      return updateAgentSessionMeta(sessionId, { codexFastMode: enabled })
    }
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_PI_REASONING_CAPABILITY,
    async (_, channelId: string, modelId: string) => {
      if (!channelId || !modelId) return undefined
      const channel = getChannelById(channelId)
      if (!channel) return undefined
      const channelModel = channel.models.find(
        (model) => model.id.trim().toLowerCase() === modelId.trim().toLowerCase(),
      )
      return resolvePiReasoningCapability(channel.provider, modelId, channelModel?.capabilities)
    }
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.UPDATE_SESSION_REASONING_LEVEL,
    async (_, sessionId: string, thinkingLevel: AgentThinkingLevel): Promise<AgentSessionMeta> => {
      const validThinkingLevels: AgentThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
      if (!validThinkingLevels.includes(thinkingLevel)) {
        throw new Error(`无效的 Codex 思考深度: ${String(thinkingLevel)}`)
      }
      if (!getAgentSessionMeta(sessionId)) {
        throw new Error(`Agent 会话不存在: ${sessionId}`)
      }
      // 当前运行已在启动时读取推理深度；此处只更新会话的下一轮配置。
      return updateAgentSessionMeta(sessionId, { reasoningLevel: thinkingLevel })
    }
  )



  // ===== AskUserQuestion 交互式问答 =====

  // 响应 AskUser 请求
  ipcMain.handle(
    AGENT_IPC_CHANNELS.ASK_USER_RESPOND,
    async (event, response: AskUserResponse): Promise<void> => {
      const { requestId, answers } = response
      const sessionId = askUserService.respondToAskUser(requestId, answers)

      if (sessionId) {
        // 用户回答时很可能已经离开 Agent 打开的界面（例如关掉设置回到对话），
        // 之前持有的界面引用一律作废，避免拿失效节点继续操作。
        promaSelfController.invalidateSessionRefs(sessionId)
        event.sender.send(AGENT_IPC_CHANNELS.STREAM_EVENT, {
          sessionId,
          payload: { kind: 'proma_event', event: { type: 'ask_user_resolved', requestId } },
        })
      }
    }
  )

  // ===== Agent 附件 =====

  // 保存文件到 Agent session 工作目录
  ipcMain.handle(
    AGENT_IPC_CHANNELS.SAVE_FILES_TO_SESSION,
    async (_, input: AgentSaveFilesInput): Promise<AgentSavedFile[]> => {
      return saveFilesToAgentSession(input)
    }
  )

  // 保存文件到工作区文件目录
  ipcMain.handle(
    AGENT_IPC_CHANNELS.SAVE_FILES_TO_WORKSPACE,
    async (_, input: AgentSaveWorkspaceFilesInput): Promise<AgentSavedFile[]> => {
      return saveFilesToWorkspaceFiles(input)
    }
  )

  // 获取工作区文件目录路径
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_WORKSPACE_FILES_PATH,
    async (_, workspaceSlug: string): Promise<string> => {
      return getProjectFilesPath(workspaceSlug)
    }
  )

  // 打开文件夹选择对话框
  ipcMain.handle(
    AGENT_IPC_CHANNELS.OPEN_FOLDER_DIALOG,
    async (): Promise<{ path: string; name: string } | null> => {
      const folderPath = await showDirectoryPicker({ title: '选择文件夹' })
      if (!folderPath) return null
      const name = basename(folderPath) || 'folder'
      return { path: folderPath, name }
    }
  )

  // 打开支持文件与文件夹混合选择的 Composer 对话框
  ipcMain.handle(
    AGENT_IPC_CHANNELS.OPEN_FILE_OR_FOLDER_DIALOG,
    async (): Promise<FileOrFolderDialogResult> => {
      return openFileOrFolderDialog()
    }
  )

  // 附加外部目录到 Agent 会话
  ipcMain.handle(
    AGENT_IPC_CHANNELS.ATTACH_DIRECTORY,
    async (_, input: AgentAttachDirectoryInput): Promise<string[]> => {
      const meta = getAgentSessionMeta(input.sessionId)
      if (!meta) throw new Error(`会话不存在: ${input.sessionId}`)

      const existing = meta.attachedDirectories ?? []
      if (existing.includes(input.directoryPath)) return existing

      const updated = [...existing, input.directoryPath]
      updateAgentSessionMeta(input.sessionId, { attachedDirectories: updated })
      // 启动附加目录文件监听
      watchAttachedDirectory(input.directoryPath)
      return updated
    }
  )

  // 移除会话的附加目录
  ipcMain.handle(
    AGENT_IPC_CHANNELS.DETACH_DIRECTORY,
    async (_, input: AgentAttachDirectoryInput): Promise<string[]> => {
      const meta = getAgentSessionMeta(input.sessionId)
      if (!meta) throw new Error(`会话不存在: ${input.sessionId}`)

      const existing = meta.attachedDirectories ?? []
      const updated = existing.filter((d) => d !== input.directoryPath)
      updateAgentSessionMeta(input.sessionId, { attachedDirectories: updated })
      releaseDirectoryWatcherIfUnreferenced(input.directoryPath)
      return updated
    }
  )

  // 附加外部文件到 Agent 会话
  ipcMain.handle(
    AGENT_IPC_CHANNELS.ATTACH_FILE,
    async (_, input: AgentAttachFileInput): Promise<string[]> => {
      const meta = getAgentSessionMeta(input.sessionId)
      if (!meta) throw new Error(`会话不存在: ${input.sessionId}`)

      const { realpathSync, statSync } = await import('node:fs')
      const { resolve } = await import('node:path')
      const safePath = realpathSync(resolve(input.filePath))
      const stats = statSync(safePath)
      if (!stats.isFile()) throw new Error('只能附加文件')

      const existing = meta.attachedFiles ?? []
      if (existing.includes(safePath)) return existing

      const updated = [...existing, safePath]
      updateAgentSessionMeta(input.sessionId, { attachedFiles: updated })
      watchAttachedDirectory(dirname(safePath))
      return updated
    }
  )

  // 移除会话的附加文件
  ipcMain.handle(
    AGENT_IPC_CHANNELS.DETACH_FILE,
    async (_, input: AgentAttachFileInput): Promise<string[]> => {
      const meta = getAgentSessionMeta(input.sessionId)
      if (!meta) throw new Error(`会话不存在: ${input.sessionId}`)

      const existing = meta.attachedFiles ?? []
      const updated = existing.filter((f) => f !== input.filePath)
      updateAgentSessionMeta(input.sessionId, { attachedFiles: updated })
      releaseDirectoryWatcherIfUnreferenced(dirname(input.filePath))
      return updated
    }
  )

  // 附加外部目录到工作区（所有会话可访问）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.ATTACH_WORKSPACE_DIRECTORY,
    async (_, input: WorkspaceAttachDirectoryInput): Promise<string[]> => {
      const updated = attachWorkspaceDirectory(input.workspaceSlug, input.directoryPath)
      watchAttachedDirectory(input.directoryPath)
      return updated
    }
  )

  // 移除工作区的附加目录
  ipcMain.handle(
    AGENT_IPC_CHANNELS.DETACH_WORKSPACE_DIRECTORY,
    async (_, input: WorkspaceAttachDirectoryInput): Promise<string[]> => {
      const updated = detachWorkspaceDirectory(input.workspaceSlug, input.directoryPath)
      releaseDirectoryWatcherIfUnreferenced(input.directoryPath)
      return updated
    }
  )

  // 附加外部文件到工作区（所有会话可访问）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.ATTACH_WORKSPACE_FILE,
    async (_, input: WorkspaceAttachFileInput): Promise<string[]> => {
      const { realpathSync, statSync } = await import('node:fs')
      const { resolve } = await import('node:path')
      const safePath = realpathSync(resolve(input.filePath))
      const stats = statSync(safePath)
      if (!stats.isFile()) throw new Error('只能附加文件')

      const updated = attachWorkspaceFile(input.workspaceSlug, safePath)
      watchAttachedDirectory(dirname(safePath))
      return updated
    }
  )

  // 移除工作区的附加文件
  ipcMain.handle(
    AGENT_IPC_CHANNELS.DETACH_WORKSPACE_FILE,
    async (_, input: WorkspaceAttachFileInput): Promise<string[]> => {
      const updated = detachWorkspaceFile(input.workspaceSlug, input.filePath)
      releaseDirectoryWatcherIfUnreferenced(dirname(input.filePath))
      return updated
    }
  )

  // 获取工作区附加目录列表
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_WORKSPACE_DIRECTORIES,
    async (_, workspaceSlug: string): Promise<string[]> => {
      return getWorkspaceAttachedDirectories(workspaceSlug)
    }
  )

  // 获取工作区附加文件列表
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_WORKSPACE_ATTACHED_FILES,
    async (_, workspaceSlug: string): Promise<string[]> => {
      return getWorkspaceAttachedFiles(workspaceSlug)
    }
  )

  // ===== Worktree 仓库配置管理 =====

  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_WORKTREE_REPOS,
    async (_, workspaceSlug: string) => {
      return await getWorktreeRepos(workspaceSlug)
    }
  )

  // ===== Agent 文件系统操作 =====

  // 获取 session 工作路径
  ipcMain.handle(
    AGENT_IPC_CHANNELS.GET_SESSION_PATH,
    async (_, workspaceId: string, sessionId: string): Promise<string | null> => {
      const ws = getAgentWorkspace(workspaceId)
      if (!ws) return null
      return getAgentSessionWorkspacePath(ws.slug, sessionId)
    }
  )

  // 列出目录内容（浅层，安全校验）
  ipcMain.handle(
    AGENT_IPC_CHANNELS.LIST_DIRECTORY,
    async (_, dirPath: string, access?: FileAccessOptions): Promise<FileEntry[]> => {
      const safePath = resolve(dirPath)
      // 目录可能已被删除（如删除 Agent 会话后面板仍持有旧路径），优雅返回空列表。
      if (!existsSync(safePath)) return []
      if (!isPathAllowed(safePath, normalizeFileAccessOptions(access))) {
        // 路径可能刚好在 existsSync 与 realpath 校验之间被删除。
        if (!existsSync(safePath)) return []
        throw new Error('访问路径超出当前会话的授权范围')
      }

      return listShallowDirectory(safePath)
    }
  )

  // 删除文件或目录
  ipcMain.handle(
    AGENT_IPC_CHANNELS.DELETE_FILE,
    async (_, filePath: string, access?: FileAccessOptions): Promise<void> => {
      const { rmSync } = await import('node:fs')
      const { resolve } = await import('node:path')

      const safePath = resolve(filePath)
      if (!isPathAllowed(safePath, normalizeFileAccessOptions(access))) {
        throw new Error('访问路径超出当前会话的授权范围')
      }

      rmSync(safePath, { recursive: true, force: true })
      console.log(`[Agent 文件] 已删除: ${safePath}`)
    }
  )

  // 用系统默认应用打开文件
  ipcMain.handle(
    AGENT_IPC_CHANNELS.OPEN_FILE,
    async (_, filePath: string, access?: FileAccessOptions): Promise<void> => {
      const { resolve } = await import('node:path')

      const safePath = resolve(filePath)
      if (!isPathAllowed(safePath, normalizeFileAccessOptions(access))) {
        throw new Error('访问路径超出当前会话的授权范围')
      }

      await shell.openPath(safePath)
    }
  )

  // 将剪贴板文本写入临时预览文件
  ipcMain.handle(
    AGENT_IPC_CHANNELS.WRITE_CLIPBOARD_PREVIEW,
    async (_, filename: string, content: string): Promise<string> => {
      if (typeof filename !== 'string' || !filename) {
        throw new Error('filename 必须是非空字符串')
      }
      if (typeof content !== 'string') {
        throw new Error('content 必须是字符串')
      }

      const { isAbsolute, relative, resolve } = await import('node:path')
      const { existsSync, mkdirSync } = await import('node:fs')
      const { writeFile } = await import('node:fs/promises')

      const tmpDir = getPreviewTempDir()
      if (!existsSync(tmpDir)) {
        mkdirSync(tmpDir, { recursive: true })
      }

      // 安全文件名：替换路径分隔符和特殊字符，防止目录穿越
      const safeFilename = filename.replace(/[<>:"/\\|?*]/g, '_').replace(/^\.+/, '_')
      const tmpPath = resolve(tmpDir, safeFilename)

      // 确保 resolve 后的路径仍在 tmpDir 内，兼容 Windows 路径分隔符
      const relativePath = relative(tmpDir, tmpPath)
      if (!relativePath || relativePath.startsWith('..') || isAbsolute(relativePath)) {
        throw new Error('文件名越界')
      }

      await writeFile(tmpPath, content, 'utf-8')
      console.log(`[IPC] clipboard 预览文件已写入: ${tmpPath}`)
      return tmpPath
    }
  )

  // 在系统文件管理器中显示文件
  ipcMain.handle(
    AGENT_IPC_CHANNELS.SHOW_IN_FOLDER,
    async (_, filePath: string, access?: FileAccessOptions): Promise<void> => {
      const options = normalizeFileAccessOptions(access)
      const safePath = resolvePathAgainstAgentCwd(filePath, getAgentCwdForFileAccess(options))
      if (!existsSync(safePath)) {
        throw new Error('文件不存在或已被移动')
      }
      if (!isPathAllowed(safePath, options)) {
        throw new Error('访问路径超出当前会话的授权范围')
      }

      shell.showItemInFolder(safePath)
    }
  )

  // 使用 macOS 系统 Terminal 在指定工作目录打开会话/工作区文件夹
  ipcMain.handle(
    AGENT_IPC_CHANNELS.OPEN_FOLDER_IN_TERMINAL,
    async (_, folderPath: string, access?: FileAccessOptions): Promise<void> => {
      if (process.platform !== 'darwin') {
        throw new Error('当前仅支持在 macOS 终端中打开文件夹')
      }
      if (!isPathAllowed(folderPath, normalizeFileAccessOptions(access))) {
        throw new Error('访问路径超出当前会话的授权范围')
      }

      const safePath = realpathSync(resolve(folderPath))
      if (!statSync(safePath).isDirectory()) {
        throw new Error('只能在终端中打开文件夹')
      }

      const { spawn } = await import('node:child_process')
      await new Promise<void>((resolvePromise, reject) => {
        const child = spawn('open', ['-a', 'Terminal', safePath], { detached: true, stdio: 'ignore' })
        child.once('error', reject)
        child.once('spawn', () => {
          child.unref()
          resolvePromise()
        })
      })
    }
  )

  // 在系统文件管理器中显示任意路径（无工作区限制，用户主动点击触发）
  ipcMain.handle(
    IPC_CHANNELS.SHOW_ITEM_IN_FOLDER,
    async (_, filePath: string, candidateBasePaths?: string[]): Promise<boolean> => {
      const { resolve } = await import('node:path')
      const { existsSync } = await import('node:fs')
      const { resolveTargetPath } = await import('@proma/daemon/lib/file-preview-service')

      const resolvedPath = resolveTargetPath(filePath, candidateBasePaths?.length ? candidateBasePaths : undefined)
      if (!existsSync(resolvedPath)) {
        console.warn('[IPC] shell:show-item-in-folder 路径不存在:', resolvedPath)
        return false
      }
      shell.showItemInFolder(resolve(resolvedPath))
      return true
    }
  )

  // 解析文件路径并读取内容（供内联预览使用）
  ipcMain.handle(
    'file:resolve-and-read',
    async (_, filePath: string, access?: FileAccessOptions | string[]): Promise<import('@proma/shared').FilePreviewReadResult | null> => {
      const { resolveAndReadFile } = await import('@proma/daemon/lib/file-preview-service')
      const options = normalizeFileAccessOptions(access)
      const resolved = await resolveAuthorizedPreviewPath(filePath, options)
      return resolved ? resolveAndReadFile(resolved) : null
    }
  )

  // 批量检查文件是否仍存在（供渲染端清理已删除的会话文件变更记录）。
  // 只接受绝对路径；以有限并发异步执行，避免慢盘或网络路径阻塞 Electron 主进程。
  ipcMain.handle(
    'file:exists-batch',
    async (_, filePaths: unknown, access?: FileAccessOptions | string[]): Promise<string[]> => {
      if (!Array.isArray(filePaths)) return []
      const options = normalizeFileAccessOptions(access)
      const candidates = filePaths.slice(0, 1000).filter(
        (rawPath): rawPath is string => typeof rawPath === 'string' && rawPath.length > 0 && isAbsolute(rawPath),
      )
      const resolvedRoots = options?.unrestricted ? [] : await getResolvedAuthorizedRoots(options)
      const existing = new Array<boolean>(candidates.length).fill(false)
      let nextIndex = 0
      const checkNext = async (): Promise<void> => {
        while (nextIndex < candidates.length) {
          const index = nextIndex++
          const filePath = candidates[index]!
          try {
            if (!(await stat(filePath)).isFile()) continue
            if (options?.unrestricted) {
              existing[index] = true
              continue
            }
            const resolvedPath = await realpath(filePath)
            existing[index] = isResolvedPathAllowed(resolvedPath, resolvedRoots)
          } catch {
            // 不存在、不可读或不在授权路径内：视为已删除。
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(candidates.length, 32) }, checkNext))
      return candidates.filter((_, index) => existing[index])
    },
  )

  // 写入文本文件（供 Markdown 内联编辑使用）
  ipcMain.handle(
    'file:write-text',
    async (_, filePath: string, content: string, access?: FileAccessOptions | string[]): Promise<boolean> => {
      if (typeof content !== 'string') return false
      const { writeFileSync } = await import('node:fs')
      const { resolveFilePath } = await import('@proma/daemon/lib/file-preview-service')
      const options = normalizeFileAccessOptions(access)
      const allowedBasePaths = getAllowedCandidateBasePaths(options)
      const resolved = resolveFilePath(filePath, allowedBasePaths)
      if (!resolved || !isPathAllowed(resolved, options)) {
        console.warn('[IPC] file:write-text 拒绝越界路径:', resolved ?? filePath)
        return false
      }
      writeFileSync(resolved, content, 'utf-8')
      return true
    }
  )

  // 解析当前 Markdown 同目录内的相对图片。该接口不接受 unrestricted，避免
  // Markdown 文本中的任意路径借通用预览接口换取本地文件 token。
  ipcMain.handle(
    'file:resolve-markdown-media',
    async (_, markdownFilePath: string, src: string, access?: FileAccessOptions | string[]): Promise<ResolvedFileUrl | null> => {
      const { resolveMarkdownRelativeMediaPath } = await import('@proma/daemon/lib/markdown-media-service')
      const options = normalizeFileAccessOptions(access)
      const result = resolveMarkdownRelativeMediaPath(markdownFilePath, src, options)
      if (!result) return null
      try {
        return { url: registerPromaFilePath(result) }
      } catch (err) {
        console.warn('[IPC] file:resolve-markdown-media 无法注册图片，跳过:', result, err instanceof Error ? err.message : err)
        return null
      }
    },
  )

  // 仅解析文件路径（供 PDF/图片等用 proma-file:// 加载）
  ipcMain.handle(
    'file:resolve-path',
    async (_, filePath: string, access?: FileAccessOptions | string[]): Promise<(ResolvedFileUrl & { resolvedPath: string }) | null> => {
      const options = normalizeFileAccessOptions(access)
      const result = await resolveAuthorizedPreviewPath(filePath, options)
      if (!result) return null
      // registerPromaFilePath 对目录路径会抛「不是文件」。渲染端（如悬浮预览解析 markdown
      // 链接）可能传入目录路径，此处优雅降级为 null，而不是让异常冒泡成未捕获的 handler 错误。
      try {
        return { url: registerPromaFilePath(result), resolvedPath: result }
      } catch (err) {
        console.warn('[IPC] file:resolve-path 无法注册为文件，跳过:', result, err instanceof Error ? err.message : err)
        return null
      }
    }
  )

  // 当所在目录本身已授权时，为 HTML 预览注册它以加载相对 CSS、脚本和图片资源；
  // 单文件授权仅注册 HTML 本体。返回的仍是 token-gated proma-file URL。
  ipcMain.handle(
    'file:resolve-html-preview-path',
    async (_, filePath: string, access?: FileAccessOptions | string[]): Promise<ResolvedFileUrl | null> => {
      const options = normalizeFileAccessOptions(access)
      const result = await resolveAuthorizedPreviewPath(filePath, options)
      if (!result) return null
      try {
        const parentDir = dirname(result)
        // 单文件附件只授权该文件本身，不能因 HTML 预览而将父目录整体注册为 URL 根；
        // 此时仍可加载 HTML 本体，但同目录资源会按授权边界被拒绝。
        if (!isExplicitPreviewDirectoryPath(parentDir, options)) {
          return { url: registerPromaFilePath(result) }
        }
        const directoryUrl = registerPromaDirectoryPath(parentDir)
        return { url: `${directoryUrl}/${encodeURIComponent(basename(result))}` }
      } catch (err) {
        console.warn('[IPC] file:resolve-html-preview-path 无法注册预览目录，跳过:', result, err instanceof Error ? err.message : err)
        return null
      }
    }
  )

  // 为内联 PDF 预览生成临时 HTML 文件，返回文件路径
  ipcMain.handle(
    'file:prepare-pdf-preview',
    async (_, filePath: string, access?: FileAccessOptions | string[]): Promise<{ tmpHtmlUrl: string } | null> => {
      const { preparePdfPreview } = await import('@proma/daemon/lib/file-preview-service')
      const options = normalizeFileAccessOptions(access)
      const resolved = await resolveAuthorizedPreviewPath(filePath, options)
      if (!resolved) return null
      const result = await preparePdfPreview(resolved)
      return result ? { tmpHtmlUrl: result.tmpHtmlUrl } : null
    }
  )

  // Office 文件转高保真 HTML（内联预览；失败时由服务层降级到内置解析器）
  ipcMain.handle(
    'file:office-to-html',
    async (_, filePath: string, access?: FileAccessOptions | string[]): Promise<import('@proma/shared').OfficePreviewResult | null> => {
      const { convertOfficeToHtml } = await import('@proma/daemon/lib/file-preview-service')
      const options = normalizeFileAccessOptions(access)
      const resolved = await resolveAuthorizedPreviewPath(filePath, options)
      if (!resolved) return null
      return convertOfficeToHtml(resolved)
    }
  )

  // 读取文件为 base64（供内联图片预览等使用）
  ipcMain.handle(
    'file:read-binary-base64',
    async (_, filePath: string, access?: FileAccessOptions | string[], maxSize?: number): Promise<string | null> => {
      const { readFileSync, statSync } = await import('node:fs')
      const { resolveFilePath } = await import('@proma/daemon/lib/file-preview-service')
      const options = normalizeFileAccessOptions(access)
      // 该接口会把原始文件内容送回 renderer，只允许读取已授权路径；不能接受
      // 预览场景使用的 unrestricted 标志，避免 renderer 借此读取任意本地文件。
      const restrictedOptions = options?.unrestricted ? { ...options, unrestricted: false } : options
      const allowedBasePaths = getAllowedCandidateBasePaths(restrictedOptions)
      const resolved = resolveFilePath(filePath, allowedBasePaths)
      if (!resolved || !isPathAllowed(resolved, restrictedOptions)) return null
      const requestedMaxSize = typeof maxSize === 'number' && Number.isFinite(maxSize) && maxSize > 0
        ? maxSize
        : MAX_ATTACHMENT_SIZE
      const effectiveMaxSize = Math.min(requestedMaxSize, MAX_ATTACHMENT_SIZE)
      const st = statSync(resolved)
      if (st.size > effectiveMaxSize) return null
      return readFileSync(resolved).toString('base64')
    }
  )

  // 重命名文件/目录
  ipcMain.handle(
    AGENT_IPC_CHANNELS.RENAME_FILE,
    async (_, filePath: string, newName: string, access?: FileAccessOptions): Promise<void> => {
      const { renameSync } = await import('node:fs')
      const { resolve, dirname, join, sep } = await import('node:path')

      if (newName.includes('/') || newName.includes('\\') || newName.includes('..') || newName.includes(sep)) {
        throw new Error('文件名不能包含路径分隔符或 ".."')
      }

      const safePath = resolve(filePath)
      if (!isPathAllowed(safePath, normalizeFileAccessOptions(access))) {
        throw new Error('访问路径超出当前会话的授权范围')
      }

      const newPath = join(dirname(safePath), newName)
      renameSync(safePath, newPath)
      console.log(`[Agent 文件] 已重命名: ${safePath} → ${newPath}`)
    }
  )

  // 移动文件/目录到目标目录
  ipcMain.handle(
    AGENT_IPC_CHANNELS.MOVE_FILE,
    async (_, filePath: string, targetDir: string, access?: FileAccessOptions): Promise<void> => {
      const { resolve } = await import('node:path')

      const safePath = resolve(filePath)
      const safeTarget = resolve(targetDir)
      const options = normalizeFileAccessOptions(access)
      if (!isPathAllowed(safePath, options) || !isPathAllowed(safeTarget, options)) {
        throw new Error('访问路径超出当前会话的授权范围')
      }

      const newPath = movePathSafely(safePath, safeTarget)
      console.log(`[Agent 文件] 已移动: ${safePath} → ${newPath}`)
    }
  )

  // 列出附加目录内容
  ipcMain.handle(
    AGENT_IPC_CHANNELS.LIST_ATTACHED_DIRECTORY,
    async (_, dirPath: string, access?: FileAccessOptions | string[]): Promise<FileEntry[]> => {
      const safePath = resolve(dirPath)
      const options = normalizeFileAccessOptions(access)
      if (!isPathAllowed(safePath, options)) {
        // 已解绑或被删除的附加目录不应让文件面板持续报错。
        if (!existsSync(safePath)) return []
        throw new Error('访问路径不在允许范围内')
      }

      return listShallowDirectory(safePath)
    }
  )

  // 在文件管理器中显示附加目录文件
  ipcMain.handle(
    AGENT_IPC_CHANNELS.SHOW_ATTACHED_IN_FOLDER,
    async (_, filePath: string, access?: FileAccessOptions | string[]): Promise<void> => {
      const { resolve } = await import('node:path')
      const safePath = resolve(filePath)
      const options = normalizeFileAccessOptions(access)
      if (!isPathAllowed(safePath, options)) {
        console.warn('[IPC] show-attached-in-folder 拒绝越界路径:', safePath)
        return
      }
      shell.showItemInFolder(safePath)
    }
  )

  // 重命名附加目录文件/目录
  ipcMain.handle(
    AGENT_IPC_CHANNELS.RENAME_ATTACHED_FILE,
    async (_, filePath: string, newName: string, access?: FileAccessOptions | string[]): Promise<void> => {
      const { renameSync } = await import('node:fs')
      const { resolve, dirname, join, sep } = await import('node:path')

      if (newName.includes('/') || newName.includes('\\') || newName.includes('..') || newName.includes(sep)) {
        throw new Error('文件名不能包含路径分隔符或 ".."')
      }
      const safePath = resolve(filePath)
      const options = normalizeFileAccessOptions(access)
      if (!isPathAllowed(safePath, options)) {
        throw new Error('访问路径不在允许范围内')
      }
      const newPath = join(dirname(safePath), newName)
      renameSync(safePath, newPath)
      console.log(`[附加目录] 已重命名: ${safePath} → ${newPath}`)
    }
  )

  // 移动附加目录文件/目录
  ipcMain.handle(
    AGENT_IPC_CHANNELS.MOVE_ATTACHED_FILE,
    async (_, filePath: string, targetDir: string, access?: FileAccessOptions | string[]): Promise<void> => {
      const { resolve } = await import('node:path')

      const safePath = resolve(filePath)
      const safeTarget = resolve(targetDir)
      const options = normalizeFileAccessOptions(access)
      if (!isPathAllowed(safePath, options) || !isPathAllowed(safeTarget, options)) {
        throw new Error('访问路径不在允许范围内')
      }
      const newPath = movePathSafely(safePath, safeTarget)
      console.log(`[附加目录] 已移动: ${safePath} → ${newPath}`)
    }
  )

  // 检查路径类型（文件 or 目录），用于拖拽检测
  ipcMain.handle(
    AGENT_IPC_CHANNELS.CHECK_PATHS_TYPE,
    async (_, paths: string[]): Promise<{ directories: string[]; files: string[] }> => {
      const { statSync } = await import('node:fs')
      const directories: string[] = []
      const files: string[] = []
      for (const p of paths) {
        try {
          const stat = statSync(p)
          if (stat.isDirectory()) {
            directories.push(p)
          } else {
            files.push(p)
          }
        } catch {
          // 无法访问的路径忽略
        }
      }
      return { directories, files }
    }
  )

  // 搜索工作区文件（用于 @ 引用，递归扫描，支持附加目录）
  type WorkspaceFileSearchEntry = {
    name: string
    path: string
    type: 'file' | 'dir'
    source: 'session' | 'workspace'
  }
  const workspaceFileSearchIndexCache = new Map<string, {
    expiresAt: number
    rootEntries: WorkspaceFileSearchEntry[]
    workspaceEntries: WorkspaceFileSearchEntry[]
  }>()
  const WORKSPACE_FILE_INDEX_CACHE_TTL_MS = 3_000
  const WORKSPACE_FILE_INDEX_CACHE_MAX_ENTRIES = 20

  ipcMain.handle(
    AGENT_IPC_CHANNELS.SEARCH_WORKSPACE_FILES,
    async (_, rootPath: string, query: string, limit = 20, additionalPaths?: string[], sessionPaths?: string[]): Promise<FileSearchResult> => {
      const { readdirSync, statSync } = await import('node:fs')
      const { resolve, relative, basename } = await import('node:path')

      const safeRoot = resolve(rootPath)
      const resolvedAdditionalPaths = (additionalPaths ?? []).map((entry) => resolve(entry))
      const resolvedSessionPaths = (sessionPaths ?? []).map((entry) => resolve(entry))
      const ignoreDirs = new Set(['node_modules', '.git', 'dist', '.next', '__pycache__', '.venv', 'build', '.cache'])
      const ignoreFiles = new Set(['.DS_Store', '.Spotlight-V100', '.Trashes', 'Thumbs.db', 'desktop.ini'])
      const BROWSE_LIMIT_PER_GROUP = 2000
      const BROWSE_TOTAL_CAP = 3000
      const INDEX_ENTRY_CAP_PER_GROUP = 10_000

      // 按来源分组收集文件
      type Entry = WorkspaceFileSearchEntry
      let rootEntries: Entry[] = []
      let workspaceEntries: Entry[] = []

      function scan(
        dir: string,
        depth: number,
        baseRoot: string,
        target: Entry[],
        useAbsPath: boolean,
        source: 'session' | 'workspace',
      ): void {
        if (depth > 10 || target.length >= INDEX_ENTRY_CAP_PER_GROUP) return
        try {
          const items = readdirSync(dir, { withFileTypes: true })
          for (const item of items) {
            if (target.length >= INDEX_ENTRY_CAP_PER_GROUP) break
            if (ignoreFiles.has(item.name)) continue
            if (item.isDirectory() && ignoreDirs.has(item.name)) continue

            const fullPath = resolve(dir, item.name)
            const entryPath = useAbsPath ? fullPath : relative(baseRoot, fullPath)
            target.push({
              name: item.name,
              path: entryPath,
              type: item.isDirectory() ? 'dir' : 'file',
              source,
            })

            if (item.isDirectory()) {
              scan(fullPath, depth + 1, baseRoot, target, useAbsPath, source)
            }
          }
        } catch {
          // 忽略无权限的目录
        }
      }

      function addAttachedPath(pathValue: string, target: Entry[], source: 'session' | 'workspace'): void {
        if (target.length >= INDEX_ENTRY_CAP_PER_GROUP) return
        try {
          const attachedPath = resolve(pathValue)
          const name = basename(attachedPath)
          if (ignoreFiles.has(name)) return

          const stats = statSync(attachedPath)
          if (stats.isFile()) {
            if (target.length >= INDEX_ENTRY_CAP_PER_GROUP) return
            target.push({
              name,
              path: attachedPath,
              type: 'file',
              source,
            })
            return
          }

          if (!stats.isDirectory()) return
          if (ignoreDirs.has(name)) return

          if (target.length >= INDEX_ENTRY_CAP_PER_GROUP) return
          target.push({
            name: name === 'workspace-files' ? '项目文件' : name,
            path: attachedPath,
            type: 'dir',
            source,
          })
          scan(attachedPath, 0, attachedPath, target, true, source)
        } catch {
          // 忽略不存在或无权限的附加路径
        }
      }

      const cacheKey = JSON.stringify([safeRoot, resolvedAdditionalPaths, resolvedSessionPaths])
      const now = Date.now()
      const cachedIndex = workspaceFileSearchIndexCache.get(cacheKey)
      if (cachedIndex && cachedIndex.expiresAt > now) {
        // 查询排序会原地修改数组；每次从缓存复制外壳，索引条目本身保持只读复用。
        rootEntries = [...cachedIndex.rootEntries]
        workspaceEntries = [...cachedIndex.workspaceEntries]
      } else {
        // session 目录：相对路径
        scan(safeRoot, 0, safeRoot, rootEntries, false, 'session')

        // 会话级附加路径：绝对路径，标记为 session（归入会话文件分组）
        for (const sessionPath of resolvedSessionPaths) {
          addAttachedPath(sessionPath, rootEntries, 'session')
        }

        // 工作区文件 + 工作区级附加路径：绝对路径，标记为 workspace
        for (const additionalPath of resolvedAdditionalPaths) {
          addAttachedPath(additionalPath, workspaceEntries, 'workspace')
        }

        for (const [key, cached] of workspaceFileSearchIndexCache) {
          if (cached.expiresAt <= now) workspaceFileSearchIndexCache.delete(key)
        }
        while (workspaceFileSearchIndexCache.size >= WORKSPACE_FILE_INDEX_CACHE_MAX_ENTRIES) {
          const oldestKey = workspaceFileSearchIndexCache.keys().next().value
          if (typeof oldestKey !== 'string') break
          workspaceFileSearchIndexCache.delete(oldestKey)
        }
        workspaceFileSearchIndexCache.set(cacheKey, {
          expiresAt: now + WORKSPACE_FILE_INDEX_CACHE_TTL_MS,
          rootEntries: [...rootEntries],
          workspaceEntries: [...workspaceEntries],
        })
      }

      // 连续排序：来源仅用于解析与 badge，不作为结果分组依据。
      function sortEntries(entries: Entry[], q: string): void {
        entries.sort((a, b) => {
          const aStartsWith = a.name.toLowerCase().startsWith(q) ? 0 : 1
          const bStartsWith = b.name.toLowerCase().startsWith(q) ? 0 : 1
          if (aStartsWith !== bStartsWith) return aStartsWith - bStartsWith
          if (a.type === 'dir' && b.type !== 'dir') return -1
          if (a.type !== 'dir' && b.type === 'dir') return 1
          const byPathLength = a.path.length - b.path.length
          if (byPathLength !== 0) return byPathLength
          const byName = a.name.localeCompare(b.name)
          if (byName !== 0) return byName
          return a.path.localeCompare(b.path)
        })
      }

      function matchEntries(entries: Entry[], q: string): Entry[] {
        return entries.filter((entry) => {
          const nameLower = entry.name.toLowerCase()
          const pathLower = entry.path.toLowerCase()
          if (nameLower.startsWith(q)) return true
          if (nameLower.includes(q) || pathLower.includes(q)) return true
          let qi = 0
          for (let i = 0; i < nameLower.length && qi < q.length; i++) {
            if (nameLower[i] === q[qi]) qi++
          }
          return qi === q.length
        })
      }

      // 目录优先排序：确保截断前所有目录（特别是顶层目录）排在前面
      function sortDirsFirst(entries: Entry[]): void {
        entries.sort((a, b) => {
          if (a.type === 'dir' && b.type !== 'dir') return -1
          if (a.type !== 'dir' && b.type === 'dir') return 1
          return a.path.length - b.path.length || a.name.localeCompare(b.name)
        })
      }

      const q = query.toLowerCase()

      if (!q) {
        // 空 query：目录优先排序后再截断，保证文件夹结构完整可见
        sortDirsFirst(rootEntries)
        sortDirsFirst(workspaceEntries)
        const maxPerGroup = Math.max(limit, BROWSE_LIMIT_PER_GROUP)
        const sessionSlice = rootEntries.slice(0, maxPerGroup)
        const workspaceSlice = workspaceEntries.slice(0, maxPerGroup)
        const combined = [...sessionSlice, ...workspaceSlice]
        sortEntries(combined, '')
        const capped = combined.length > BROWSE_TOTAL_CAP ? combined.slice(0, BROWSE_TOTAL_CAP) : combined
        return {
          entries: capped,
          total: rootEntries.length + workspaceEntries.length,
          sessionEntries: sessionSlice,
          workspaceEntries: workspaceSlice,
        }
      }

      const sessionMatched = matchEntries(rootEntries, q)
      const workspaceMatched = matchEntries(workspaceEntries, q)
      sortEntries(sessionMatched, q)
      sortEntries(workspaceMatched, q)

      const totalMatched = sessionMatched.length + workspaceMatched.length
      let sessionSlice: Entry[]
      let workspaceSlice: Entry[]
      if (totalMatched <= limit) {
        sessionSlice = sessionMatched
        workspaceSlice = workspaceMatched
      } else {
        const sessionQuota = Math.max(
          sessionMatched.length > 0 ? 1 : 0,
          Math.round(limit * sessionMatched.length / totalMatched),
        )
        const workspaceQuota = Math.max(
          workspaceMatched.length > 0 ? 1 : 0,
          limit - sessionQuota,
        )
        sessionSlice = sessionMatched.slice(0, sessionQuota)
        workspaceSlice = workspaceMatched.slice(0, workspaceQuota)
      }

      const entries = [...sessionSlice, ...workspaceSlice]
      sortEntries(entries, q)
      return {
        entries,
        total: sessionMatched.length + workspaceMatched.length,
        sessionEntries: sessionSlice,
        workspaceEntries: workspaceSlice,
      }
    }
  )

  // ===== 人设管理 =====

  // 获取人设配置
  ipcMain.handle(
    PERSONA_IPC_CHANNELS.GET_CONFIG,
    async (): Promise<PersonaConfig> => {
      return getPersonaConfig()
    }
  )

  // 创建人设
  ipcMain.handle(
    PERSONA_IPC_CHANNELS.CREATE,
    async (_, input: PersonaCreateInput): Promise<Persona> => {
      return createPersona(input)
    }
  )

  // 更新人设
  ipcMain.handle(
    PERSONA_IPC_CHANNELS.UPDATE,
    async (_, id: string, input: PersonaUpdateInput): Promise<Persona> => {
      return updatePersona(id, input)
    }
  )

  // 删除人设
  ipcMain.handle(
    PERSONA_IPC_CHANNELS.DELETE,
    async (_, id: string): Promise<void> => {
      return deletePersona(id)
    }
  )

  // 设置默认人设
  ipcMain.handle(
    PERSONA_IPC_CHANNELS.SET_DEFAULT,
    async (_, id: string | null): Promise<void> => {
      return setDefaultPersona(id)
    }
  )

  // 从 Markdown 文件导入人设
  ipcMain.handle(
    PERSONA_IPC_CHANNELS.IMPORT_MARKDOWN,
    async (): Promise<PersonaImportResult> => {
      return importPersonaMarkdown()
    }
  )

  // 导出人设为 Markdown 文件
  ipcMain.handle(
    PERSONA_IPC_CHANNELS.EXPORT_MARKDOWN,
    async (_, id: string): Promise<PersonaExportResult> => {
      return exportPersonaMarkdown(id)
    }
  )

  // Proma 默认系统提示词只读预览
  // 设置页展示用：用中性上下文生成一份产品提示词快照，不代表任何具体会话、
  // 工作区或权限状态；不写入磁盘，也不影响会话实际使用的提示词。
  ipcMain.handle(
    PERSONA_IPC_CHANNELS.GET_DEFAULT_SYSTEM_PROMPT,
    async (): Promise<string> => {
      const settings = getSettings()
      return buildSystemPrompt({
        sessionId: 'persona-default-preview',
        permissionMode: 'plan',
        productivityTools: settings.productivityTools,
      })
    }
  )

  // ===== GitHub Release =====

  // 获取 Release 列表
  ipcMain.handle(
    GITHUB_RELEASE_IPC_CHANNELS.LIST_RELEASES,
    async (_, options?: GitHubReleaseListOptions): Promise<GitHubRelease[]> => {
      return listGitHubReleases(options)
    }
  )

  // 获取指定版本的 Release
  ipcMain.handle(
    GITHUB_RELEASE_IPC_CHANNELS.GET_RELEASE_BY_TAG,
    async (_, tag: string): Promise<GitHubRelease | null> => {
      return getReleaseByTag(tag)
    }
  )

  // ===== 飞书集成 =====

  // --- 旧 API（向后兼容，操作 bots[0]）---

  // 获取飞书配置
  ipcMain.handle(
    FEISHU_IPC_CHANNELS.GET_CONFIG,
    async (): Promise<FeishuConfig> => {
      return getFeishuConfig()
    }
  )

  // 获取解密后的 App Secret
  ipcMain.handle(
    FEISHU_IPC_CHANNELS.GET_DECRYPTED_SECRET,
    async (): Promise<string> => {
      return getDecryptedAppSecret()
    }
  )

  // 获取飞书 Bridge 状态（旧格式，返回第一个 Bot 状态）
  ipcMain.handle(
    FEISHU_IPC_CHANNELS.GET_STATUS,
    async (): Promise<FeishuBridgeState> => {
      const states = feishuBridgeManager.getStates()
      const first = Object.values(states.bots)[0]
      return first ?? { status: 'disconnected', activeBindings: 0 }
    }
  )

  // --- 新 API（多 Bot v2）---

  // 获取多 Bot 配置
  ipcMain.handle(
    FEISHU_IPC_CHANNELS.GET_MULTI_CONFIG,
    async () => {
      return getFeishuMultiBotConfig()
    }
  )

  // 保存单个 Bot 配置
  ipcMain.handle(
    FEISHU_IPC_CHANNELS.SAVE_BOT_CONFIG,
    async (_, input: import('@proma/shared').FeishuBotConfigInput) => {
      const saved = saveFeishuBotConfig(input)
      feishuBridgeManager.setSessionMirrorOperator(saved.id, input.operatorOpenId)
      // 配置变更后自动重启或停止（不阻塞保存结果）
      if (saved.enabled && saved.appId && saved.appSecret) {
        feishuBridgeManager.restartBot(saved.id).catch((err) => {
          console.error(`[飞书 IPC] Bot "${saved.name}" 重启失败:`, err)
        })
      } else {
        feishuBridgeManager.stopBot(saved.id)
      }
      return saved
    }
  )

  // 删除 Bot
  ipcMain.handle(
    FEISHU_IPC_CHANNELS.REMOVE_BOT,
    async (_, botId: string) => {
      feishuBridgeManager.stopBot(botId)
      return removeFeishuBot(botId)
    }
  )

  // 获取单个 Bot 解密 Secret
  ipcMain.handle(
    FEISHU_IPC_CHANNELS.GET_BOT_DECRYPTED_SECRET,
    async (_, botId: string) => {
      return getDecryptedBotAppSecret(botId)
    }
  )

  // 启动单个 Bot
  ipcMain.handle(
    FEISHU_IPC_CHANNELS.START_BOT,
    async (_, botId: string) => {
      await feishuBridgeManager.startBot(botId)
    }
  )

  // 停止单个 Bot
  ipcMain.handle(
    FEISHU_IPC_CHANNELS.STOP_BOT,
    async (_, botId: string) => {
      feishuBridgeManager.stopBot(botId)
    }
  )

  // 获取多 Bot 状态
  ipcMain.handle(
    FEISHU_IPC_CHANNELS.GET_MULTI_STATUS,
    async () => {
      return feishuBridgeManager.getStates()
    }
  )

  // 测试飞书连接
  ipcMain.handle(
    FEISHU_IPC_CHANNELS.TEST_CONNECTION,
    async (_, appId: string, appSecret: string, domain?: import('@proma/shared').FeishuDomain): Promise<FeishuTestResult> => {
      return feishuBridgeManager.testConnection(appId, appSecret, domain)
    }
  )

  // 获取绑定列表（包含已归档，前端按视图过滤）
  ipcMain.handle(
    FEISHU_IPC_CHANNELS.LIST_BINDINGS,
    async (): Promise<FeishuChatBinding[]> => {
      return feishuBridgeManager.listAllBindings()
    }
  )

  // 更新绑定（工作区/会话）
  ipcMain.handle(
    FEISHU_IPC_CHANNELS.UPDATE_BINDING,
    async (_, input: FeishuUpdateBindingInput): Promise<FeishuChatBinding | null> => {
      const bridge = feishuBridgeManager.findBridgeByChatId(input.chatId)
      return bridge?.updateBinding(input) ?? null
    }
  )

  // 移除绑定
  ipcMain.handle(
    FEISHU_IPC_CHANNELS.REMOVE_BINDING,
    async (_, chatId: string): Promise<boolean> => {
      const bridge = feishuBridgeManager.findBridgeByChatId(chatId)
      return bridge?.removeBinding(chatId) ?? false
    }
  )

  // 上报用户在场状态
  ipcMain.handle(
    FEISHU_IPC_CHANNELS.REPORT_PRESENCE,
    async (_, report: FeishuPresenceReport): Promise<void> => {
      presenceService.updatePresence(report)
    }
  )

  // ===== 飞书扫码注册 =====

  /** 当前进行中的注册流程的 AbortController（同一时间只允许一个） */
  let activeRegisterAbort: AbortController | null = null

  ipcMain.handle(
    FEISHU_IPC_CHANNELS.REGISTER_APP_START,
    async (event): Promise<FeishuRegisterAppResult> => {
      // 同一时间只允许一个注册流程
      if (activeRegisterAbort) {
        activeRegisterAbort.abort()
      }
      const abort = new AbortController()
      activeRegisterAbort = abort

      try {
        const lark = await import('@larksuiteoapi/node-sdk')
        const QRCode = (await import('qrcode')).default
        const result = await lark.registerApp({
          source: 'proma',
          signal: abort.signal,
          onQRCodeReady: async (info) => {
            if (event.sender.isDestroyed()) return
            try {
              const dataUrl = await QRCode.toDataURL(info.url, { width: 280, margin: 2, errorCorrectionLevel: 'M' })
              if (event.sender.isDestroyed()) return
              const payload: FeishuRegisterAppQRCode = {
                url: info.url,
                dataUrl,
                expireIn: info.expireIn,
              }
              event.sender.send(FEISHU_IPC_CHANNELS.REGISTER_APP_QRCODE, payload)
            } catch (err) {
              console.error('[飞书扫码注册] QRCode 生成失败:', err)
              if (event.sender.isDestroyed()) return
              // 兜底：仍把 url 发过去，渲染层可用浏览器打开
              event.sender.send(FEISHU_IPC_CHANNELS.REGISTER_APP_QRCODE, {
                url: info.url,
                dataUrl: '',
                expireIn: info.expireIn,
              })
            }
          },
          onStatusChange: (info) => {
            if (event.sender.isDestroyed()) return
            const payload: FeishuRegisterAppStatus = {
              status: info.status,
              interval: info.interval,
            }
            event.sender.send(FEISHU_IPC_CHANNELS.REGISTER_APP_STATUS, payload)
          },
        })
        return {
          appId: result.client_id,
          appSecret: result.client_secret,
          tenantBrand: result.user_info?.tenant_brand,
          operatorOpenId: result.user_info?.open_id,
        }
      } finally {
        if (activeRegisterAbort === abort) {
          activeRegisterAbort = null
        }
      }
    }
  )

  ipcMain.handle(
    FEISHU_IPC_CHANNELS.REGISTER_APP_CANCEL,
    async (): Promise<void> => {
      activeRegisterAbort?.abort()
      activeRegisterAbort = null
    }
  )

  // ===== 钉钉集成 =====

  // 获取钉钉配置（旧 API，向后兼容）
  ipcMain.handle(
    DINGTALK_IPC_CHANNELS.GET_CONFIG,
    async (): Promise<DingTalkConfig> => {
      return getDingTalkConfig()
    }
  )

  // 获取解密后的 Client Secret（旧 API，向后兼容）
  ipcMain.handle(
    DINGTALK_IPC_CHANNELS.GET_DECRYPTED_SECRET,
    async (): Promise<string> => {
      return getDecryptedClientSecret()
    }
  )

  // 测试钉钉连接
  ipcMain.handle(
    DINGTALK_IPC_CHANNELS.TEST_CONNECTION,
    async (_, clientId: string, clientSecret: string): Promise<DingTalkTestResult> => {
      return dingtalkBridgeManager.testConnection(clientId, clientSecret)
    }
  )

  // 获取钉钉 Bridge 状态（旧 API，返回第一个 Bot 状态）
  ipcMain.handle(
    DINGTALK_IPC_CHANNELS.GET_STATUS,
    async (): Promise<DingTalkBridgeState> => {
      const states = dingtalkBridgeManager.getStates()
      const first = Object.values(states.bots)[0]
      return first ?? { status: 'disconnected' }
    }
  )

  // --- 钉钉多 Bot v2 API ---

  // 获取多 Bot 配置
  ipcMain.handle(
    DINGTALK_IPC_CHANNELS.GET_MULTI_CONFIG,
    async () => {
      return getDingTalkMultiBotConfig()
    }
  )

  // 保存单个 Bot 配置
  ipcMain.handle(
    DINGTALK_IPC_CHANNELS.SAVE_BOT_CONFIG,
    async (_, input: import('@proma/shared').DingTalkBotConfigInput) => {
      const saved = saveDingTalkBotConfig(input)
      // 配置变更后自动重启或停止（不阻塞保存结果）
      if (saved.enabled && saved.clientId && saved.clientSecret) {
        dingtalkBridgeManager.restartBot(saved.id).catch((err) => {
          console.error(`[钉钉 IPC] Bot "${saved.name}" 重启失败:`, err)
        })
      } else {
        dingtalkBridgeManager.stopBot(saved.id)
      }
      return saved
    }
  )

  // 删除 Bot
  ipcMain.handle(
    DINGTALK_IPC_CHANNELS.REMOVE_BOT,
    async (_, botId: string) => {
      dingtalkBridgeManager.stopBot(botId)
      return removeDingTalkBot(botId)
    }
  )

  // 获取单个 Bot 解密 Secret
  ipcMain.handle(
    DINGTALK_IPC_CHANNELS.GET_BOT_DECRYPTED_SECRET,
    async (_, botId: string) => {
      return getDecryptedBotClientSecret(botId)
    }
  )

  // 启动单个 Bot
  ipcMain.handle(
    DINGTALK_IPC_CHANNELS.START_BOT,
    async (_, botId: string) => {
      await dingtalkBridgeManager.startBot(botId)
    }
  )

  // 停止单个 Bot
  ipcMain.handle(
    DINGTALK_IPC_CHANNELS.STOP_BOT,
    async (_, botId: string) => {
      dingtalkBridgeManager.stopBot(botId)
    }
  )

  // 获取多 Bot 状态
  ipcMain.handle(
    DINGTALK_IPC_CHANNELS.GET_MULTI_STATUS,
    async () => {
      return dingtalkBridgeManager.getStates()
    }
  )

  // ===== Slack 集成 =====

  ipcMain.handle(
    SLACK_IPC_CHANNELS.GET_CONFIG,
    async (event) => {
      assertMainSettingsRenderer(event.sender.id)
      return getSlackSettingsConfig()
    },
  )

  ipcMain.handle(
    SLACK_IPC_CHANNELS.SAVE_BOT_CONFIG,
    async (event, input: import('@proma/shared').SlackBotConfigInput) => {
      assertMainSettingsRenderer(event.sender.id)
      const saved = saveSlackBotConfig(input)
      if (saved.enabled && saved.botToken && saved.appToken) {
        void slackBridgeManager.restartBot(saved.id).catch((error) => {
          console.error(`[Slack IPC] Bot "${saved.name}" 重启失败:`, redactSensitiveLogValue(error))
        })
      } else {
        void slackBridgeManager.stopBot(saved.id)
      }
      return toSlackBotSettingsConfig(saved)
    },
  )

  ipcMain.handle(
    SLACK_IPC_CHANNELS.REMOVE_BOT,
    async (event, botId: string) => {
      assertMainSettingsRenderer(event.sender.id)
      await slackBridgeManager.stopBot(botId)
      return removeSlackBot(botId)
    },
  )

  ipcMain.handle(
    SLACK_IPC_CHANNELS.GET_MANIFEST,
    async (event, options?: { botName?: string }) => {
      assertMainSettingsRenderer(event.sender.id)
      return buildSlackManifest(options)
    },
  )

  ipcMain.handle(
    SLACK_IPC_CHANNELS.TEST_CONNECTION,
    async (event, botToken: string): Promise<SlackTestResult> => {
      assertMainSettingsRenderer(event.sender.id)
      return slackBridgeManager.testConnection(botToken)
    },
  )

  ipcMain.handle(
    SLACK_IPC_CHANNELS.START_BOT,
    async (event, botId: string): Promise<void> => {
      assertMainSettingsRenderer(event.sender.id)
      await slackBridgeManager.startBot(botId)
    },
  )

  ipcMain.handle(
    SLACK_IPC_CHANNELS.STOP_BOT,
    async (event, botId: string): Promise<void> => {
      assertMainSettingsRenderer(event.sender.id)
      await slackBridgeManager.stopBot(botId)
    },
  )

  ipcMain.handle(
    SLACK_IPC_CHANNELS.GET_STATUS,
    async (event) => {
      assertMainSettingsRenderer(event.sender.id)
      return slackBridgeManager.getStates()
    },
  )

  // ===== 微信集成 =====

  // 获取微信配置
  ipcMain.handle(
    WECHAT_IPC_CHANNELS.GET_CONFIG,
    async (): Promise<WeChatConfig> => {
      return getWeChatConfig()
    }
  )

  // 开始扫码登录
  ipcMain.handle(
    WECHAT_IPC_CHANNELS.START_LOGIN,
    async (): Promise<void> => {
      await wechatBridge.startLogin()
    }
  )

  // 登出
  ipcMain.handle(
    WECHAT_IPC_CHANNELS.LOGOUT,
    async (): Promise<void> => {
      wechatBridge.logout()
    }
  )

  // 启动 Bridge（用已有凭证）
  ipcMain.handle(
    WECHAT_IPC_CHANNELS.START_BRIDGE,
    async (): Promise<void> => {
      await wechatBridge.start()
    }
  )

  // 停止 Bridge
  ipcMain.handle(
    WECHAT_IPC_CHANNELS.STOP_BRIDGE,
    async (): Promise<void> => {
      wechatBridge.stop()
    }
  )

  // 获取 Bridge 状态
  ipcMain.handle(
    WECHAT_IPC_CHANNELS.GET_STATUS,
    async (): Promise<WeChatBridgeState> => {
      return wechatBridge.getStatus()
    }
  )

  console.log('[IPC] IPC 处理器注册完成')

  // 注册更新 IPC 处理器
  registerUpdaterIpc()

  // 启动时自动归档 + 每 24 小时定期检查
  const runAutoArchive = (): void => {
    try {
      const settings = getSettings()
      const days = settings.archiveAfterDays ?? 7
      if (days > 0) {
        const archivedSessions = autoArchiveAgentSessions(days)
        if (archivedSessions > 0) {
          console.log(`[自动归档] 已归档 ${archivedSessions} 个 Agent 会话`)
        }
      }
    } catch (error) {
      console.error('[自动归档] 自动归档失败:', error)
    }
  }

  runAutoArchive()
  setInterval(runAutoArchive, 24 * 60 * 60 * 1000)

  // 启动时清理不存在的附加目录/文件（如已删除的 worktree）
  try {
    cleanupStaleAttachedPaths()
    cleanupStaleWorkspaceAttachedPaths()
  } catch (error) {
    console.error('[启动清理] 清理失效附加路径失败:', error)
  }

  // ===== 存储管理 =====

  ipcMain.handle(STORAGE_IPC_CHANNELS.GET_STATS, async () => {
    return calculateStorageStats()
  })

  ipcMain.handle(STORAGE_IPC_CHANNELS.CLEANUP_TEMP, async () => {
    return cleanupTempFiles()
  })

  /** 孤儿清理阈值只接受 0（即时）/7/30/90，其他值一律按 30 处理。 */
  const normalizeOrphanCleanupDays = (value: unknown): number => {
    return value === 0 || value === 7 || value === 30 || value === 90 ? value : 30
  }

  ipcMain.handle(STORAGE_IPC_CHANNELS.SCAN_ORPHANS, async (_, days: unknown) => {
    return scanOrphanData(normalizeOrphanCleanupDays(days), { configDir: getConfigDir() })
  })

  ipcMain.handle(STORAGE_IPC_CHANNELS.CLEANUP_ORPHANS, async (_, days: unknown) => {
    return cleanupOrphanData(normalizeOrphanCleanupDays(days), { configDir: getConfigDir() })
  })

  // ===== 数据目录迁移 =====

  const sendDataRootProgress = (progress: DataMigrationProgress): void => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue
      win.webContents.send(DATA_ROOT_IPC_CHANNELS.PROGRESS, progress)
    }
  }

  ipcMain.handle(DATA_ROOT_IPC_CHANNELS.GET_INFO, async () => {
    return getDataRootInfo()
  })

  ipcMain.handle(DATA_ROOT_IPC_CHANNELS.PREFLIGHT, async (_, target: unknown) => {
    return preflightDataMigration(typeof target === 'string' ? target : '')
  })

  ipcMain.handle(DATA_ROOT_IPC_CHANNELS.MIGRATE, async (_, target: unknown) => {
    return migrateDataRoot(typeof target === 'string' ? target : '', sendDataRootProgress)
  })

  ipcMain.handle(DATA_ROOT_IPC_CHANNELS.DELETE_OLD, async () => {
    return deleteOldData()
  })

  ipcMain.handle(DATA_ROOT_IPC_CHANNELS.ROLLBACK, async () => {
    return rollbackDataRoot()
  })

  ipcMain.handle(DATA_ROOT_IPC_CHANNELS.RESTART, async (): Promise<void> => {
    // 先让 invoke 的回复有机会发出，再退出；否则渲染进程会看到未处理的 rejection。
    app.relaunch()
    setTimeout(() => app.exit(0), 150)
  })

  ipcMain.handle(DATA_ROOT_IPC_CHANNELS.SELECT_DIR, async (): Promise<string | null> => {
    // 复用与「新建项目」相同的目录选择实现，只是允许用户在对话框里新建目录。
    return showDirectoryPicker({ title: '选择新的数据目录', allowCreate: true, buttonLabel: '选择' })
  })

  // 启动时自动清理临时文件
  const runStartupCleanup = async (): Promise<void> => {
    try {
      const settings = getSettings()
      if (settings.autoCleanupTempOnStart !== false) {
        const result = await cleanupTempFiles()
        if (result.freedBytes > 0) {
          console.log(`[存储清理] 启动时清理了 ${(result.freedBytes / 1024 / 1024).toFixed(1)} MB 临时文件`)
        }
      }
      const archiveDays = settings.autoCleanupArchivedDays ?? 0
      if (archiveDays > 0) {
        const result = await cleanupStorage({
          categories: ['agent-sessions', 'sdk-config'],
          orphansOnly: false,
          archivedBeforeDays: archiveDays,
          roots: { configDir: getConfigDir() },
        })
        if (result.freedBytes > 0) {
          console.log(`[存储清理] 启动时清理了 ${(result.freedBytes / 1024 / 1024).toFixed(1)} MB 归档数据`)
        }
      }

      // 过期孤儿数据：默认关闭；开启时先扫描取得当前预览集，再在安全网内清理。
      if (settings.autoCleanupOrphansOnStart === true) {
        const orphanDays = normalizeOrphanCleanupDays(settings.orphanCleanupDays ?? 30)
        const roots = { configDir: getConfigDir() }
        await scanOrphanData(orphanDays, roots)
        const result = await cleanupOrphanData(orphanDays, roots)
        if (result.deletedCount > 0) {
          console.log(
            `[存储清理] 启动时清理了 ${(result.freedBytes / 1024 / 1024).toFixed(1)} MB 过期孤儿数据（${result.deletedCount} 项）`,
          )
        }
        for (const error of result.errors) {
          console.warn('[存储清理] 启动孤儿清理提示:', error)
        }
      }
    } catch (e) {
      console.error('[存储清理] 启动时清理失败:', e)
    }
  }
  runStartupCleanup()

  // ===== 快速任务窗口 =====

  // 提交快速任务 → 隐藏窗口 + 转发到主窗口（由渲染进程创建会话并发送消息）
  ipcMain.handle(
    QUICK_TASK_IPC_CHANNELS.SUBMIT,
    async (_, input: QuickTaskSubmitInput): Promise<void> => {
      const { hideQuickTaskWindow } = await import('./lib/quick-task-window')
      const { getMainWindow } = await import('./index')
      hideQuickTaskWindow()

      const mainWin = getMainWindow()
      if (mainWin && !mainWin.isDestroyed()) {
        // 转发到主窗口渲染进程，由 GlobalShortcuts 创建会话并触发发送
        mainWin.webContents.send('quick-task:open-session', {
          mode: input.mode,
          text: input.text,
          files: input.files,
        })
        mainWin.show()
        mainWin.focus()
      }
    }
  )

  // 隐藏快速任务窗口
  ipcMain.handle(
    QUICK_TASK_IPC_CHANNELS.HIDE,
    async (): Promise<void> => {
      const { hideQuickTaskWindow } = await import('./lib/quick-task-window')
      hideQuickTaskWindow()
    }
  )

  // 重新注册全局快捷键（设置中修改快捷键后调用）
  ipcMain.handle(
    QUICK_TASK_IPC_CHANNELS.REREGISTER_GLOBAL_SHORTCUTS,
    async (): Promise<Record<string, boolean>> => {
      const { reregisterAllGlobalShortcuts } = await import('./lib/global-shortcut-service')
      return reregisterAllGlobalShortcuts()
    }
  )

  // 查询系统实际接受的全局快捷键，供快捷键地图标示未注册项。
  ipcMain.handle(
    QUICK_TASK_IPC_CHANNELS.GET_GLOBAL_SHORTCUT_REGISTRATION_STATUS,
    async (): Promise<Record<string, boolean>> => {
      const { getGlobalShortcutRegistrationStatus } = await import('./lib/global-shortcut-service')
      return getGlobalShortcutRegistrationStatus()
    }
  )

  // ===== 联网搜索 =====

  ipcMain.handle(
    WEB_SEARCH_IPC_CHANNELS.GET_SETTINGS,
    async (): Promise<WebSearchSettingsView> => {
      const { getWebSearchSettings } = await import('@proma/daemon/lib/web-search-settings-service')
      // 只返回视图（hasApiKey + 脱敏后缀），绝不向渲染进程暴露明文密钥。
      return getWebSearchSettings()
    }
  )

  ipcMain.handle(
    WEB_SEARCH_IPC_CHANNELS.UPDATE_SETTINGS,
    async (_, updates: WebSearchSettingsUpdate): Promise<WebSearchSettingsView> => {
      const { updateWebSearchSettings } = await import('@proma/daemon/lib/web-search-settings-service')
      return updateWebSearchSettings(updates ?? {})
    }
  )

  ipcMain.handle(
    WEB_SEARCH_IPC_CHANNELS.TEST_SEARCH,
    async (_, query?: string): Promise<WebSearchTestResult> => {
      const { testWebSearchConnection } = await import('@proma/daemon/lib/web-search-service')
      return testWebSearchConnection(typeof query === 'string' ? query : undefined)
    }
  )

  // ===== 语音输入 =====

  ipcMain.handle(
    VOICE_DICTATION_IPC_CHANNELS.GET_SETTINGS,
    async (): Promise<VoiceDictationSettings> => {
      const { getVoiceDictationSettings } = await import('@proma/daemon/lib/voice-dictation-settings-service')
      return getVoiceDictationSettings()
    }
  )

  ipcMain.handle(
    VOICE_DICTATION_IPC_CHANNELS.UPDATE_SETTINGS,
    async (_, updates: VoiceDictationSettingsUpdate): Promise<VoiceDictationSettings> => {
      const { updateVoiceDictationSettings } = await import('@proma/daemon/lib/voice-dictation-settings-service')
      return updateVoiceDictationSettings(updates)
    }
  )

  ipcMain.handle(
    VOICE_DICTATION_IPC_CHANNELS.TEST_CONNECTION,
    async (_, updates?: VoiceDictationSettingsUpdate): Promise<VoiceDictationTestResult> => {
      const { getVoiceDictationSettings } = await import('@proma/daemon/lib/voice-dictation-settings-service')
      const { testDoubaoAsrConnection } = await import('@proma/daemon/lib/doubao-asr-service')
      const settings = { ...getVoiceDictationSettings(), ...(updates ?? {}) }
      return testDoubaoAsrConnection(settings)
    }
  )

  ipcMain.handle(
    VOICE_DICTATION_IPC_CHANNELS.TOGGLE,
    async (event, input?: VoiceDictationToggleInput): Promise<boolean> => {
      const [{ toggleVoiceDictationWindow }, { normalizeVoicePressToTalkRequest }] = await Promise.all([
        import('./lib/voice-dictation-window'),
        import('@proma/daemon/lib/voice-press-to-talk-ownership'),
      ])
      const sourceWindow = BrowserWindow.fromWebContents(event.sender)
      const sourceInputId = typeof input?.sourceInputId === 'string' && input.sourceInputId.length > 0 && input.sourceInputId.length <= 512
        ? input.sourceInputId
        : undefined
      // 「按住说话」长按事件来自渲染端，token 与 action 必须校验后再透传。
      const pressToTalk = normalizeVoicePressToTalkRequest(input?.pressToTalk)
      return toggleVoiceDictationWindow({ targetIsProma: !!sourceWindow, sourceInputId, pressToTalk })
    }
  )

  ipcMain.handle(
    VOICE_DICTATION_IPC_CHANNELS.START,
    async (event, input: VoiceDictationStartInput): Promise<void> => {
      const { getVoiceDictationSettings } = await import('@proma/daemon/lib/voice-dictation-settings-service')
      const { startDoubaoAsrSession } = await import('@proma/daemon/lib/doubao-asr-service')
      const win = BrowserWindow.fromWebContents(event.sender)
      if (!win) throw new Error('语音输入窗口不存在')
      await startDoubaoAsrSession(input.sessionId, getVoiceDictationSettings(), win)
    }
  )

  ipcMain.handle(
    VOICE_DICTATION_IPC_CHANNELS.SEND_AUDIO,
    async (_, input: VoiceDictationAudioChunkInput): Promise<void> => {
      const { sendDoubaoAsrAudio } = await import('@proma/daemon/lib/doubao-asr-service')
      sendDoubaoAsrAudio(input.sessionId, input.data)
    }
  )

  ipcMain.on(VOICE_DICTATION_IPC_CHANNELS.REPORT_VOLUME, (event, volume: unknown) => {
    void Promise.all([
      import('./index'),
      import('./lib/voice-dictation-window'),
    ]).then(([{ getMainWindow }, { updateVoiceDictationIndicatorVolume }]) => {
      const mainWindow = getMainWindow()
      if (!mainWindow || mainWindow.isDestroyed() || event.sender.id !== mainWindow.webContents.id) return
      updateVoiceDictationIndicatorVolume(typeof volume === 'number' ? volume : 0)
    }).catch(console.error)
  })

  ipcMain.on(VOICE_DICTATION_IPC_CHANNELS.REPORT_TRANSCRIPT, (event, text: unknown) => {
    void Promise.all([
      import('./index'),
      import('./lib/voice-dictation-window'),
    ]).then(([{ getMainWindow }, { updateVoiceDictationIndicatorTranscript }]) => {
      const mainWindow = getMainWindow()
      if (!mainWindow || mainWindow.isDestroyed() || event.sender.id !== mainWindow.webContents.id) return
      updateVoiceDictationIndicatorTranscript(typeof text === 'string' ? text.slice(-4_000) : '')
    }).catch(console.error)
  })

  ipcMain.handle(
    VOICE_DICTATION_IPC_CHANNELS.STOP,
    async (_, input: VoiceDictationStopInput): Promise<void> => {
      const { stopDoubaoAsrSession } = await import('@proma/daemon/lib/doubao-asr-service')
      await stopDoubaoAsrSession(input.sessionId)
    }
  )

  ipcMain.handle(
    VOICE_DICTATION_IPC_CHANNELS.CANCEL,
    async (_, input: VoiceDictationStopInput): Promise<void> => {
      const { cancelDoubaoAsrSession } = await import('@proma/daemon/lib/doubao-asr-service')
      const { clearVoiceDictationPreview } = await import('./lib/text-output-service')
      clearVoiceDictationPreview(
        input.previewSessionId ?? input.sessionId,
        input.targetInputId,
        input.outputContextId,
      )
      cancelDoubaoAsrSession(input.sessionId)
    }
  )

  ipcMain.handle(
    VOICE_DICTATION_IPC_CHANNELS.PREVIEW,
    async (_, input: VoiceDictationPreviewInput): Promise<void> => {
      const { getVoiceDictationSettings } = await import('@proma/daemon/lib/voice-dictation-settings-service')
      const { previewVoiceDictationText } = await import('./lib/text-output-service')
      previewVoiceDictationText(input, getVoiceDictationSettings())
    }
  )

  ipcMain.on(VOICE_DICTATION_IPC_CHANNELS.ACK_INSERT_TEXT, (event, input: VoiceDictationTextDeliveryInput) => {
    void Promise.all([
      import('./index'),
      import('./lib/text-output-service'),
    ]).then(([{ getMainWindow }, { acknowledgeVoiceDictationTextDelivery }]) => {
      const mainWindow = getMainWindow()
      if (!mainWindow || mainWindow.isDestroyed() || event.sender.id !== mainWindow.webContents.id) return
      if (!input || typeof input.sessionId !== 'string' || typeof input.delivered !== 'boolean') return
      acknowledgeVoiceDictationTextDelivery(input.sessionId, input.delivered)
    }).catch(console.error)
  })

  ipcMain.handle(
    VOICE_DICTATION_IPC_CHANNELS.COMMIT,
    async (_, input: VoiceDictationCommitInput): Promise<VoiceDictationCommitResult> => {
      const { getVoiceDictationSettings } = await import('@proma/daemon/lib/voice-dictation-settings-service')
      const { commitVoiceDictationText } = await import('./lib/text-output-service')
      return commitVoiceDictationText(input, getVoiceDictationSettings())
    }
  )

  ipcMain.handle(
    VOICE_DICTATION_IPC_CHANNELS.HIDE,
    async (): Promise<void> => {
      const { hideVoiceDictationWindow } = await import('./lib/voice-dictation-window')
      hideVoiceDictationWindow()
    }
  )

  ipcMain.handle(
    VOICE_DICTATION_IPC_CHANNELS.RESIZE,
    async (_, input: VoiceDictationResizeInput): Promise<void> => {
      const { resizeVoiceDictationWindow } = await import('./lib/voice-dictation-window')
      resizeVoiceDictationWindow(input.height)
    }
  )

  ipcMain.handle(
    VOICE_DICTATION_IPC_CHANNELS.CHECK_MIC_PERMISSION,
    async (): Promise<MicPermissionResult> => {
      const { checkMicrophonePermission } = await import('./lib/microphone-permission-service')
      return checkMicrophonePermission()
    }
  )

  ipcMain.handle(
    VOICE_DICTATION_IPC_CHANNELS.REQUEST_MIC_PERMISSION,
    async (): Promise<MicPermissionResult> => {
      const { requestMicrophonePermission } = await import('./lib/microphone-permission-service')
      return requestMicrophonePermission()
    }
  )

  // ===== 数据迁移 =====

  ipcMain.handle('migration:open-data-folder', async (): Promise<void> => {
    const dataDir = getConfigDir()
    const error = await shell.openPath(dataDir)
    if (error) throw new Error(`无法打开 Proma 数据文件夹：${error}`)
  })

  // ===== 窗口控制（Windows 自定义标题栏按钮）=====

  ipcMain.handle(
    IPC_CHANNELS.WINDOW_MINIMIZE,
    async (event) => {
      const win = BrowserWindow.fromWebContents(event.sender)
      if (win && !win.isDestroyed()) win.minimize()
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.WINDOW_MAXIMIZE,
    async (event) => {
      const win = BrowserWindow.fromWebContents(event.sender)
      if (win && !win.isDestroyed()) {
        win.isMaximized() ? win.unmaximize() : win.maximize()
      }
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.WINDOW_CLOSE,
    async (event) => {
      const win = BrowserWindow.fromWebContents(event.sender)
      if (win && !win.isDestroyed()) win.close()
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.WINDOW_IS_MAXIMIZED,
    async (event) => {
      const win = BrowserWindow.fromWebContents(event.sender)
      return win && !win.isDestroyed() ? win.isMaximized() : false
    }
  )

  ipcMain.handle(
    IPC_CHANNELS.WINDOW_IS_FOCUSED,
    async (event) => {
      const win = BrowserWindow.fromWebContents(event.sender)
      return win && !win.isDestroyed() ? win.isFocused() : false
    }
  )

  // ===== 任务 / 日程（Planning）=====

  const isPlanningTitle = (value: unknown): value is string =>
    typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 500
  const isPlanningTimestamp = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0
  const isTodoPriority = (value: unknown): value is 'low' | 'medium' | 'high' =>
    value === 'low' || value === 'medium' || value === 'high'
  const isTodoStatus = (value: unknown): value is 'open' | 'completed' =>
    value === 'open' || value === 'completed'
  const parseTodoListQuery = (input: unknown): TodoListQuery => {
    if (input === undefined) return {}
    if (!input || typeof input !== 'object') throw new Error('Todo 查询参数非法')
    const query = input as TodoListQuery
    if (query.status !== undefined && !isTodoStatus(query.status)) throw new Error('Todo status 非法')
    if (query.dueBefore !== undefined && !isPlanningTimestamp(query.dueBefore)) throw new Error('Todo dueBefore 非法')
    if (query.limit !== undefined && (!Number.isInteger(query.limit) || query.limit < 1)) throw new Error('Todo limit 非法')
    return query
  }
  const parseCalendarEventListQuery = (input: unknown): CalendarEventListQuery => {
    if (input === undefined) return {}
    if (!input || typeof input !== 'object') throw new Error('日程查询参数非法')
    const query = input as CalendarEventListQuery
    if (query.from !== undefined && !isPlanningTimestamp(query.from)) throw new Error('日程 from 非法')
    if (query.to !== undefined && !isPlanningTimestamp(query.to)) throw new Error('日程 to 非法')
    if (query.from !== undefined && query.to !== undefined && query.from > query.to) throw new Error('日程范围非法')
    if (query.limit !== undefined && (!Number.isInteger(query.limit) || query.limit < 1)) throw new Error('日程 limit 非法')
    return query
  }

  ipcMain.handle(PLANNING_IPC_CHANNELS.LIST_TODOS, async (_, input?: unknown): Promise<Todo[]> => listTodos(parseTodoListQuery(input)))
  ipcMain.handle(PLANNING_IPC_CHANNELS.CREATE_TODO, async (_, input: CreateTodoInput): Promise<Todo> => {
    if (!input || !isPlanningTitle(input.title)) throw new Error('Todo 标题不能为空且不能超过 500 字')
    if (input.priority !== undefined && !isTodoPriority(input.priority)) throw new Error('Todo priority 非法')
    if (input.dueAt !== undefined && !isPlanningTimestamp(input.dueAt)) throw new Error('Todo dueAt 非法')
    if (input.sessionId !== undefined && (typeof input.sessionId !== 'string' || !input.sessionId.trim())) throw new Error('Todo sessionId 非法')
    const todo = createTodo(input)
    broadcastPlanningChanged(['todos', 'reminders'])
    return todo
  })
  // Todo 项目归属更新与 Agent 会话创建必须在一次主进程同步处理内完成，
  // 避免项目选择、Todo 更新与会话创建之间出现状态竞争。
  ipcMain.handle(PLANNING_IPC_CHANNELS.START_TODO_AGENT, (_, input: StartTodoAgentInput): StartTodoAgentResult => {
    if (!input || typeof input.todoId !== 'string' || !input.todoId.trim()) throw new Error('Todo id 必填')
    if (typeof input.workspaceId !== 'string' || !input.workspaceId.trim()) throw new Error('项目 id 必填')
    if (!isPlanningTimestamp(input.expectedUpdatedAt)) throw new Error('Todo expectedUpdatedAt 非法')
    if (typeof input.channelId !== 'string' || !input.channelId.trim()) throw new Error('Agent 渠道必填')
    if (input.modelId !== undefined && (typeof input.modelId !== 'string' || !input.modelId.trim())) throw new Error('Agent 模型非法')
    if (!getAgentWorkspace(input.workspaceId)) throw new Error('所选项目已不可用，请重新选择')

    const existing = getTodo(input.todoId)
    if (!existing) throw new Error('Todo 不存在')
    if (existing.updatedAt !== input.expectedUpdatedAt) throw new Error(PLANNING_CONFLICT_ERROR)

    const todo = existing.workspaceId === input.workspaceId
      ? existing
      : updateTodo({
        id: existing.id,
        workspaceId: input.workspaceId,
        expectedUpdatedAt: existing.updatedAt,
      })
    if (!todo) throw new Error('Todo 不存在')
    if (todo !== existing) broadcastPlanningChanged(['todos', 'reminders'], { todo })

    const session = createAgentSession(
      `处理：${todo.title}`,
      input.channelId,
      input.workspaceId,
      input.modelId,
    )
    // 对齐普通 Agent 会话创建入口；镜像初始化异步执行，不打断上面的原子状态转换。
    feishuBridgeManager.ensureSessionMirror(session).catch((error) => {
      console.error('[飞书 Session 镜像] Todo 启动会话建群失败:', error)
    })

    return { todo, session }
  })
  ipcMain.handle(PLANNING_IPC_CHANNELS.UPDATE_TODO, async (_, input: UpdateTodoInput): Promise<Todo | undefined> => {
    if (!input || typeof input.id !== 'string' || !input.id) throw new Error('Todo id 必填')
    if (input.title !== undefined && !isPlanningTitle(input.title)) throw new Error('Todo 标题不能为空且不能超过 500 字')
    if (input.priority !== undefined && !isTodoPriority(input.priority)) throw new Error('Todo priority 非法')
    if (input.status !== undefined && !isTodoStatus(input.status)) throw new Error('Todo status 非法')
    if (input.dueAt !== undefined && input.dueAt !== null && !isPlanningTimestamp(input.dueAt)) throw new Error('Todo dueAt 非法')
    if (input.expectedUpdatedAt !== undefined && !isPlanningTimestamp(input.expectedUpdatedAt)) throw new Error('Todo expectedUpdatedAt 非法')
    const todo = updateTodo(input)
    if (todo) broadcastPlanningChanged(['todos', 'reminders'], { todo })
    return todo
  })
  ipcMain.handle(PLANNING_IPC_CHANNELS.DELETE_TODO, async (_, id: string): Promise<boolean> => {
    if (!id || typeof id !== 'string') throw new Error('Todo id 必填')
    const deleted = deleteTodo(id)
    // calendar_events.todo_id uses ON DELETE SET NULL, so linked events must refresh too.
    if (deleted) broadcastPlanningChanged(['todos', 'calendar_events', 'reminders'])
    return deleted
  })

  ipcMain.handle(PLANNING_IPC_CHANNELS.LIST_CALENDAR_EVENTS, async (_, input?: unknown): Promise<CalendarEvent[]> => listCalendarEvents(parseCalendarEventListQuery(input)))
  ipcMain.handle(PLANNING_IPC_CHANNELS.CREATE_CALENDAR_EVENT, async (_, input: CreateCalendarEventInput): Promise<CalendarEvent> => {
    if (!input || !isPlanningTitle(input.title) || !isPlanningTimestamp(input.startAt)) throw new Error('日程标题和 startAt 必填')
    if (input.endAt !== undefined && (!isPlanningTimestamp(input.endAt) || input.endAt < input.startAt)) throw new Error('日程 endAt 非法')
    const event = createCalendarEvent(input)
    broadcastPlanningChanged(['calendar_events', 'reminders'])
    return event
  })
  ipcMain.handle(PLANNING_IPC_CHANNELS.UPDATE_CALENDAR_EVENT, async (_, input: UpdateCalendarEventInput): Promise<CalendarEvent | undefined> => {
    if (!input || typeof input.id !== 'string' || !input.id) throw new Error('日程 id 必填')
    if (input.title !== undefined && !isPlanningTitle(input.title)) throw new Error('日程标题不能为空且不能超过 500 字')
    if (input.startAt !== undefined && !isPlanningTimestamp(input.startAt)) throw new Error('日程 startAt 非法')
    if (input.endAt !== undefined && input.endAt !== null && !isPlanningTimestamp(input.endAt)) throw new Error('日程 endAt 非法')
    if (input.expectedUpdatedAt !== undefined && !isPlanningTimestamp(input.expectedUpdatedAt)) throw new Error('日程 expectedUpdatedAt 非法')
    const event = updateCalendarEvent(input)
    if (event) broadcastPlanningChanged(['calendar_events', 'reminders'])
    return event
  })
  ipcMain.handle(PLANNING_IPC_CHANNELS.DELETE_CALENDAR_EVENT, async (_, id: string): Promise<boolean> => {
    if (!id || typeof id !== 'string') throw new Error('日程 id 必填')
    const deleted = deleteCalendarEvent(id)
    if (deleted) broadcastPlanningChanged(['calendar_events', 'reminders'])
    return deleted
  })


  const isPlanningShortName = (value: unknown): value is string =>
    typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 100
  const isPlanningGroupScope = (value: unknown): value is PlanningGroupScope => value === 'todo' || value === 'calendar'
  const isOptionalColor = (value: unknown): boolean => value === undefined || value === null || typeof value === 'string'

  ipcMain.handle(PLANNING_IPC_CHANNELS.LIST_GROUPS, async (_, scope: PlanningGroupScope): Promise<PlanningGroup[]> => {
    if (!isPlanningGroupScope(scope)) throw new Error('分组范围非法')
    return listPlanningGroups(scope)
  })
  ipcMain.handle(PLANNING_IPC_CHANNELS.CREATE_GROUP, async (_, input: CreatePlanningGroupInput): Promise<PlanningGroup> => {
    if (!input || !isPlanningGroupScope(input.scope) || !isPlanningShortName(input.name) || !isOptionalColor(input.color)) throw new Error('分组参数非法')
    const group = createPlanningGroup(input); broadcastPlanningChanged(input.scope === 'todo' ? ['todo_groups', 'todos', 'reminders'] : ['calendar_groups', 'calendar_events', 'reminders']); return group
  })
  ipcMain.handle(PLANNING_IPC_CHANNELS.UPDATE_GROUP, async (_, input: UpdatePlanningGroupInput): Promise<PlanningGroup | undefined> => {
    if (!input || !isPlanningGroupScope(input.scope) || typeof input.id !== 'string' || (input.name !== undefined && !isPlanningShortName(input.name)) || !isOptionalColor(input.color)) throw new Error('分组参数非法')
    const group = updatePlanningGroup(input); if (group) broadcastPlanningChanged(input.scope === 'todo' ? ['todo_groups', 'todos', 'reminders'] : ['calendar_groups', 'calendar_events', 'reminders']); return group
  })
  ipcMain.handle(PLANNING_IPC_CHANNELS.DELETE_GROUP, async (_, scope: PlanningGroupScope, id: string): Promise<boolean> => {
    if (!isPlanningGroupScope(scope) || !id || typeof id !== 'string') throw new Error('分组参数非法')
    const deleted = deletePlanningGroup(scope, id); if (deleted) broadcastPlanningChanged(scope === 'todo' ? ['todo_groups', 'todos', 'reminders'] : ['calendar_groups', 'calendar_events', 'reminders']); return deleted
  })

  ipcMain.handle(PLANNING_IPC_CHANNELS.LIST_TAGS, async (): Promise<PlanningTag[]> => listPlanningTags())

  ipcMain.handle(PLANNING_IPC_CHANNELS.LIST_ACTIVE_REMINDERS, async (): Promise<ActivePlanningReminder[]> => listActivePlanningReminders())
  ipcMain.handle(PLANNING_IPC_CHANNELS.ACKNOWLEDGE_REMINDER, async (_, id: string): Promise<PlanningReminder | undefined> => {
    if (!id || typeof id !== 'string') throw new Error('提醒 id 必填')
    const reminder = acknowledgePlanningReminder(id); if (reminder) broadcastPlanningChanged(['todos', 'calendar_events', 'reminders']); return reminder
  })
  ipcMain.handle(PLANNING_IPC_CHANNELS.SNOOZE_REMINDER, async (_, input: SnoozePlanningReminderInput): Promise<PlanningReminder | undefined> => {
    if (!input || typeof input.id !== 'string' || !Number.isInteger(input.minutes) || input.minutes < 1 || input.minutes > 10080) throw new Error('推迟分钟数非法')
    const reminder = snoozePlanningReminder(input.id, input.minutes); if (reminder) broadcastPlanningChanged(['todos', 'calendar_events', 'reminders']); return reminder
  })

  // ===== macOS Calendar / Reminders 同步（授权、受管目标与单向发布） =====
  const isPlanningNativeSyncEntity = (value: unknown): value is PlanningNativeSyncEntity => value === 'calendar' || value === 'reminder'
  ipcMain.handle(PLANNING_IPC_CHANNELS.GET_NATIVE_SYNC_STATUS, async (): Promise<PlanningNativeSyncStatus> => getPlanningNativeSyncStatus())
  ipcMain.handle(PLANNING_IPC_CHANNELS.REQUEST_NATIVE_SYNC_ACCESS, async (_, entity: unknown): Promise<PlanningNativeSyncPermissionResult> => {
    if (!isPlanningNativeSyncEntity(entity)) throw new Error('同步实体类型非法')
    return requestPlanningNativeSyncAccess(entity)
  })
  ipcMain.handle(PLANNING_IPC_CHANNELS.OPEN_NATIVE_SYNC_PRIVACY_SETTINGS, async (_, entity: unknown): Promise<void> => {
    if (!isPlanningNativeSyncEntity(entity)) throw new Error('同步实体类型非法')
    if (process.platform !== 'darwin') return
    await shell.openExternal(entity === 'calendar'
      ? 'x-apple.systempreferences:com.apple.preference.security?Privacy_Calendars'
      : 'x-apple.systempreferences:com.apple.preference.security?Privacy_Reminders')
  })
  ipcMain.handle(PLANNING_IPC_CHANNELS.LIST_NATIVE_SYNC_TARGETS, async (_, entity: unknown): Promise<PlanningNativeSyncTarget[]> => {
    if (!isPlanningNativeSyncEntity(entity)) throw new Error('同步实体类型非法')
    return listPlanningNativeSyncTargets(entity)
  })
  ipcMain.handle(PLANNING_IPC_CHANNELS.LIST_NATIVE_CONNECTION_TARGETS, async (_, entity: unknown): Promise<PlanningNativeSyncTarget[]> => {
    if (!isPlanningNativeSyncEntity(entity)) throw new Error('同步实体类型非法')
    return listPlanningNativeConnectionTargets(entity)
  })
  ipcMain.handle(PLANNING_IPC_CHANNELS.LIST_NATIVE_CONNECTIONS, async (_, entity?: unknown): Promise<PlanningNativeConnection[]> => {
    if (entity !== undefined && !isPlanningNativeSyncEntity(entity)) throw new Error('同步实体类型非法')
    return listPlanningNativeConnections(entity)
  })
  ipcMain.handle(PLANNING_IPC_CHANNELS.CONNECT_NATIVE_CONNECTION, async (_, input: ConnectPlanningNativeConnectionInput): Promise<PlanningNativeConnection> => {
    if (!input || !isPlanningNativeSyncEntity(input.entity) || !input.target || typeof input.target.id !== 'string') throw new Error('连接参数非法')
    // renderer 不可信：用 EventKit 当前返回的完整目标覆盖传入元数据。
    const target = (await listPlanningNativeConnectionTargets(input.entity)).find((item) => item.id === input.target.id)
    if (!target) throw new Error('系统集合不存在或尚未授权')
    const connection = connectPlanningNativeConnection({ entity: input.entity, target })
    // 用户刚确认连接时必须立刻回流，不能被全局定期同步 cooldown 延后。
    void runPlanningNativeSync(true)
    return connection
  })
  ipcMain.handle(PLANNING_IPC_CHANNELS.DISCONNECT_NATIVE_CONNECTION, async (_, id: unknown): Promise<boolean> => {
    if (typeof id !== 'string' || !id) throw new Error('连接 id 非法')
    const disconnected = disconnectPlanningNativeConnection(id)
    if (disconnected) broadcastPlanningChanged(['todos', 'calendar_events'])
    return disconnected
  })
  ipcMain.handle(PLANNING_IPC_CHANNELS.LIST_NATIVE_SYNC_CONFLICTS, async (): Promise<PlanningNativeSyncConflict[]> => listPlanningNativeSyncConflicts())
  ipcMain.handle(PLANNING_IPC_CHANNELS.RESOLVE_NATIVE_SYNC_CONFLICT, async (_, input: ResolvePlanningNativeSyncConflictInput): Promise<boolean> => {
    if (!input || typeof input.id !== 'string' || !['keep_proma', 'keep_system'].includes(input.resolution)) throw new Error('冲突解决参数非法')
    const resolved = resolvePlanningNativeSyncConflict(input)
    if (resolved) { broadcastPlanningChanged(['todos', 'calendar_events']); void runPlanningNativeSync(true) }
    return resolved
  })
  ipcMain.handle(PLANNING_IPC_CHANNELS.LIST_SYNC_PROFILES, async (): Promise<PlanningSyncProfile[]> => listPlanningSyncProfiles())
  ipcMain.handle(PLANNING_IPC_CHANNELS.SAVE_SYNC_PROFILE, async (_, input: SavePlanningSyncProfileInput): Promise<PlanningSyncProfile> => {
    if (!input || !isPlanningNativeSyncEntity(input.entity) || !input.target || typeof input.target.id !== 'string' || typeof input.target.title !== 'string' || typeof input.target.sourceTitle !== 'string' || (input.enabled !== undefined && typeof input.enabled !== 'boolean')) throw new Error('同步目标参数非法')
    // renderer 不可信：必须由主进程重新确认目标仍存在且可写，不能接受伪造的 Calendar/List 标识。
    const target = (await listPlanningNativeSyncTargets(input.entity)).find((item) => item.id === input.target.id)
    if (!target) throw new Error('同步目标不存在、不可写或尚未授权')
    const profile = savePlanningSyncProfile({ ...input, target })
    // 受管 Calendar 的系统存量也必须立即回流；不能被 30 秒 reconcile 冷却窗口延后。
    void runPlanningNativeSync(true)
    return profile
  })

  // ===== 定时任务（Automation）=====

  // 渲染进程可能被注入内容污染（XSS via markdown / MCP tool output），主进程必须自己校验入参,
  // 否则 NaN / -Infinity / 越界值会污染 ~/.proma/automations.json，无法回滚。
  const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.length > 0
  const isNonBlankString = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0
  const isFiniteInt = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v)
  const validScheduleType = (v: unknown): v is 'interval' | 'daily' | 'weekly' | 'monthly' | 'once' =>
    v === 'interval' || v === 'daily' || v === 'weekly' || v === 'monthly' || v === 'once'
  const validPermissionMode = (v: unknown): v is 'bypassPermissions' =>
    v === 'bypassPermissions'
  const validAutomationNotificationTrigger = (v: unknown): v is 'always' | 'success' | 'error' =>
    v === 'always' || v === 'success' || v === 'error'
  const validTimeOfDay = (v: unknown): boolean => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v)

  const validateAutomationNotificationTargets = (targets: unknown): void => {
    if (targets === undefined) return
    if (!Array.isArray(targets)) throw new Error('notificationTargets 必须是数组')
    if (targets.length > 5) throw new Error('notificationTargets 最多 5 个')

    for (const target of targets) {
      if (!target || typeof target !== 'object') throw new Error('notificationTargets 包含非法目标')
      const t = target as Record<string, unknown>
      if (t.type !== 'feishu') throw new Error(`不支持的通知目标: ${String(t.type)}`)
      if (typeof t.enabled !== 'boolean') throw new Error('notificationTargets.enabled 必须是 boolean')
      if (!validAutomationNotificationTrigger(t.trigger)) {
        throw new Error(`非法的 notificationTargets.trigger: ${String(t.trigger)}`)
      }
      if (!isNonEmptyString(t.botId)) throw new Error('notificationTargets.botId 必填')
      if (!isNonEmptyString(t.chatId)) throw new Error('notificationTargets.chatId 必填')
    }
  }

  const validateAutomationFields = (i: Partial<CreateAutomationInput | UpdateAutomationInput>): void => {
    if (i.scheduleType !== undefined && !validScheduleType(i.scheduleType)) {
      throw new Error(`非法的 scheduleType: ${String(i.scheduleType)}`)
    }
    if (i.intervalMinutes !== undefined && (!isFiniteInt(i.intervalMinutes) || i.intervalMinutes < 1)) {
      throw new Error(`非法的 intervalMinutes: ${String(i.intervalMinutes)}`)
    }
    if (i.timeOfDay !== undefined && !validTimeOfDay(i.timeOfDay)) {
      throw new Error(`非法的 timeOfDay: ${String(i.timeOfDay)}`)
    }
    if (i.activeWindowStart !== undefined && i.activeWindowStart !== null && !validTimeOfDay(i.activeWindowStart)) {
      throw new Error(`非法的 activeWindowStart: ${String(i.activeWindowStart)}`)
    }
    if (i.activeWindowEnd !== undefined && i.activeWindowEnd !== null && !validTimeOfDay(i.activeWindowEnd)) {
      throw new Error(`非法的 activeWindowEnd: ${String(i.activeWindowEnd)}`)
    }
    if (i.activeWeekdays !== undefined && i.activeWeekdays !== null && (!Array.isArray(i.activeWeekdays) || i.activeWeekdays.some((day) => !isFiniteInt(day) || day < 0 || day > 6))) {
      throw new Error(`非法的 activeWeekdays: ${String(i.activeWeekdays)}`)
    }
    if (i.dayOfWeek !== undefined && (!isFiniteInt(i.dayOfWeek) || i.dayOfWeek < 0 || i.dayOfWeek > 6)) {
      throw new Error(`非法的 dayOfWeek: ${String(i.dayOfWeek)}`)
    }
    if (i.dayOfMonth !== undefined && (!isFiniteInt(i.dayOfMonth) || i.dayOfMonth < 1 || i.dayOfMonth > 31)) {
      throw new Error(`非法的 dayOfMonth: ${String(i.dayOfMonth)}`)
    }
    if (i.scheduledAt !== undefined && (typeof i.scheduledAt !== 'number' || !Number.isFinite(i.scheduledAt) || i.scheduledAt <= 0)) {
      throw new Error(`非法的 scheduledAt: ${String(i.scheduledAt)}`)
    }
    if (i.maxRuns !== undefined && i.maxRuns !== null && (!isFiniteInt(i.maxRuns) || i.maxRuns < 1)) {
      throw new Error(`非法的 maxRuns: ${String(i.maxRuns)}`)
    }
    if (i.permissionMode !== undefined && !validPermissionMode(i.permissionMode)) {
      throw new Error(`非法的 permissionMode: ${String(i.permissionMode)}`)
    }
    if (i.sessionMode !== undefined && i.sessionMode !== 'daily' && i.sessionMode !== 'reuse') {
      throw new Error(`非法的 sessionMode: ${String(i.sessionMode)}`)
    }
    validateAutomationNotificationTargets(i.notificationTargets)
  }



  const validateAutomationScheduleComplete = (
    input: Partial<CreateAutomationInput | UpdateAutomationInput>,
    existing?: Automation,
  ): void => {
    const scheduleType = input.scheduleType ?? existing?.scheduleType
    if (!scheduleType) throw new Error('scheduleType 必填')
    validateExplicitAutomationScheduleFields(input, scheduleType)
    const effective = getEffectiveAutomationScheduleFields(input, existing)
    if (effective.scheduleType === 'interval') {
      if (!isFiniteInt(effective.intervalMinutes) || effective.intervalMinutes < 1) throw new Error('scheduleType=interval 时 intervalMinutes 必填')
    }
    if ((effective.activeWindowStart === undefined) !== (effective.activeWindowEnd === undefined)) {
      throw new Error('activeWindowStart 与 activeWindowEnd 必须同时设置或同时清除')
    }
    if (effective.activeWeekdays !== undefined && effective.activeWeekdays.length > 0 && effective.scheduleType !== 'interval') {
      throw new Error('周内运行日限制仅支持 scheduleType=interval')
    }
    if (effective.activeWindowStart !== undefined && effective.activeWindowEnd !== undefined) {
      if (effective.scheduleType !== 'interval') throw new Error('每日执行窗口仅支持 scheduleType=interval')
      if (!validTimeOfDay(effective.activeWindowStart) || !validTimeOfDay(effective.activeWindowEnd) || effective.activeWindowStart >= effective.activeWindowEnd) {
        throw new Error('每日执行窗口必须是同一天内有效的 HH:MM 范围，且开始早于结束')
      }
    }
    if (effective.scheduleType === 'daily' || effective.scheduleType === 'weekly' || effective.scheduleType === 'monthly') {
      if (!validTimeOfDay(effective.timeOfDay)) throw new Error('scheduleType=daily/weekly/monthly 时 timeOfDay 必填')
    }
    if (effective.scheduleType === 'weekly' && !isFiniteInt(effective.dayOfWeek)) {
      throw new Error('scheduleType=weekly 时 dayOfWeek 必填')
    }
    if (effective.scheduleType === 'monthly' && !isFiniteInt(effective.dayOfMonth)) {
      throw new Error('scheduleType=monthly 时 dayOfMonth 必填')
    }
    if (effective.scheduleType === 'once' && (typeof effective.scheduledAt !== 'number' || !Number.isFinite(effective.scheduledAt) || effective.scheduledAt <= 0)) {
      throw new Error('scheduleType=once 时 scheduledAt 必填')
    }
  }

  ipcMain.handle(
    AUTOMATION_IPC_CHANNELS.LIST,
    async (): Promise<Automation[]> => listAutomations()
  )

  ipcMain.handle(
    AUTOMATION_IPC_CHANNELS.CREATE,
    async (_, input: CreateAutomationInput): Promise<Automation> => {
      if (!input || typeof input !== 'object') throw new Error('input 必须是对象')
      if (!isNonEmptyString(input.name)) throw new Error('name 必填')
      if (!isNonEmptyString(input.prompt)) throw new Error('prompt 必填')
      // channelId / workspaceId 允许为空（草稿态），但此时任务不能被启用
      validateAutomationFields(input)
      validateAutomationScheduleComplete(input)
      const a = createAutomation(input)
      broadcastAutomationsChanged()
      return a
    }
  )

  ipcMain.handle(
    AUTOMATION_IPC_CHANNELS.UPDATE,
    async (_, input: UpdateAutomationInput): Promise<Automation | undefined> => {
      if (!input || typeof input !== 'object') throw new Error('input 必须是对象')
      if (!isNonEmptyString(input.id)) throw new Error('id 必填')
      if (input.name !== undefined && !isNonBlankString(input.name)) throw new Error('name 不能为空')
      if (input.prompt !== undefined && !isNonBlankString(input.prompt)) throw new Error('prompt 不能为空')
      const existing = getAutomation(input.id)
      if (!existing) return undefined
      validateAutomationFields(input)
      validateAutomationScheduleComplete(input, existing)
      const a = updateAutomation(input)
      broadcastAutomationsChanged()
      return a
    }
  )

  ipcMain.handle(
    AUTOMATION_IPC_CHANNELS.DELETE,
    async (_, id: string): Promise<boolean> => {
      if (!isNonEmptyString(id)) throw new Error('id 必填')
      const ok = deleteAutomation(id)
      broadcastAutomationsChanged()
      return ok
    }
  )

  ipcMain.handle(
    AUTOMATION_IPC_CHANNELS.TOGGLE,
    async (_, id: string, active: boolean): Promise<Automation | undefined> => {
      if (!isNonEmptyString(id)) throw new Error('id 必填')
      if (typeof active !== 'boolean') throw new Error('active 必须是 boolean')
      const a = updateAutomation({ id, active })
      broadcastAutomationsChanged()
      return a
    }
  )

  ipcMain.handle(
    AUTOMATION_IPC_CHANNELS.RUN_NOW,
    async (_, id: string): Promise<void> => {
      if (!isNonEmptyString(id)) throw new Error('id 必填')
      await runAutomationNow(id)
    }
  )

  // ===== 记忆维护（全局画像 + 项目记忆） =====

  const readOptionalSlug = (value: unknown): string | undefined => (
    typeof value === 'string' && value.trim() ? value.trim() : undefined
  )

  ipcMain.handle(MEMORY_IPC_CHANNELS.READ_TARGET, async (_, target: unknown, workspaceSlug: unknown) => {
    if (!isNonEmptyString(target)) throw new Error('target 必填')
    return readMemoryDocument(target, readOptionalSlug(workspaceSlug))
  })

  ipcMain.handle(MEMORY_IPC_CHANNELS.SEARCH, async (_, query: unknown, workspaceSlug: unknown, limit: unknown) => {
    if (!isNonEmptyString(query)) return []
    return searchMemoryHybridAsync(query, readOptionalSlug(workspaceSlug), typeof limit === 'number' ? limit : undefined)
  })

  ipcMain.handle(MEMORY_IPC_CHANNELS.LIST_HISTORY, async (_, target: unknown, workspaceSlug: unknown, limit: unknown) => {
    if (!isNonEmptyString(target)) return []
    return listMemoryHistory(target, readOptionalSlug(workspaceSlug), typeof limit === 'number' ? limit : undefined)
  })

  ipcMain.handle(MEMORY_IPC_CHANNELS.RESTORE_REVISION, async (_, input: unknown) => {
    const payload = input && typeof input === 'object' ? input as Record<string, unknown> : {}
    const target = typeof payload.target === 'string' ? payload.target : ''
    const id = typeof payload.id === 'string' ? payload.id : ''
    const expectedCurrentRevision = typeof payload.expectedCurrentRevision === 'string'
      ? payload.expectedCurrentRevision
      : ''
    if (!isNonEmptyString(target) || !isNonEmptyString(id) || !isNonEmptyString(expectedCurrentRevision)) {
      throw new Error('target、id 与 expectedCurrentRevision 必填')
    }
    if (!isValidMemoryRevisionId(target, id)) throw new Error('历史版本 ID 非法')
    return restoreMemoryRevision(
      target,
      id,
      expectedCurrentRevision,
      readOptionalSlug(payload.workspaceSlug),
    )
  })

  ipcMain.handle(MEMORY_IPC_CHANNELS.DELETE_REVISION, async (_, input: unknown) => {
    const payload = input && typeof input === 'object' ? input as Record<string, unknown> : {}
    const target = typeof payload.target === 'string' ? payload.target : ''
    const id = typeof payload.id === 'string' ? payload.id : ''
    if (!isNonEmptyString(target) || !isNonEmptyString(id)) {
      throw new Error('target 与 id 必填')
    }
    if (!isValidMemoryRevisionId(target, id)) throw new Error('历史版本 ID 非法')
    deleteMemoryRevision(target, id, readOptionalSlug(payload.workspaceSlug))
  })

  /** 解析导出范围；只接受明确的 all / global / workspace。 */
  const parseMemoryExportScope = (value: unknown): MemoryExportScope => {
    const payload = value && typeof value === 'object' ? value as Record<string, unknown> : {}
    if (payload.kind === 'all') return { kind: 'all' }
    if (payload.kind === 'global') return { kind: 'global' }
    if (payload.kind === 'workspace') {
      const workspaceSlug = readOptionalSlug(payload.workspaceSlug)
      if (!workspaceSlug) throw new Error('导出项目记忆需要 workspaceSlug')
      return { kind: 'workspace', workspaceSlug }
    }
    throw new Error('导出范围非法')
  }

  const formatMemoryBackupFilename = (scope: MemoryExportScope): string => {
    const stamp = new Date().toISOString().replace(/:/g, '-').slice(0, 16)
    if (scope.kind === 'workspace') return `proma-memory-project-${scope.workspaceSlug}-${stamp}.json`
    return `proma-memory-${scope.kind}-${stamp}.json`
  }

  ipcMain.handle(MEMORY_IPC_CHANNELS.OVERVIEW, async (): Promise<MemoryOverviewPayload> => (
    listMemoryOverview()
  ))

  ipcMain.handle(MEMORY_IPC_CHANNELS.SEARCH_ALL, async (_, query: unknown, limit: unknown) => {
    if (!isNonEmptyString(query)) return []
    return searchAllMemory(query, typeof limit === 'number' ? limit : undefined)
  })

  ipcMain.handle(MEMORY_IPC_CHANNELS.UPDATE_TARGET, async (_, input: unknown) => {
    const payload = input && typeof input === 'object' ? input as Record<string, unknown> : {}
    const target = typeof payload.target === 'string' ? payload.target : ''
    const revision = typeof payload.revision === 'string' ? payload.revision : ''
    if (!isNonEmptyString(target) || !isNonEmptyString(revision)) throw new Error('target 与 revision 必填')
    if (payload.content !== undefined && payload.operations !== undefined) {
      throw new Error('content 与 operations 只能二选一')
    }
    if (typeof payload.content !== 'undefined' && typeof payload.content !== 'string') {
      throw new Error('content 必须是字符串')
    }
    if (payload.operations !== undefined && !Array.isArray(payload.operations)) {
      throw new Error('operations 必须是数组')
    }
    if (payload.content === undefined && payload.operations === undefined) {
      throw new Error('需要提供 content 或 operations')
    }
    const summary = typeof payload.summary === 'string' && payload.summary.trim()
      ? payload.summary.trim()
      : '从记忆管理页编辑'
    const update: MemoryUpdateTargetInput = {
      target,
      revision,
      summary,
      ...(typeof payload.content === 'string' ? { content: payload.content } : {}),
      ...(Array.isArray(payload.operations)
        ? { operations: payload.operations as MemoryUpdateTargetInput['operations'] }
        : {}),
    }
    return updateMemory(update, readOptionalSlug(payload.workspaceSlug))
  })

  ipcMain.handle(MEMORY_IPC_CHANNELS.DELETE_TARGET, async (_, input: unknown) => {
    const payload = input && typeof input === 'object' ? input as Record<string, unknown> : {}
    const target = typeof payload.target === 'string' ? payload.target : ''
    const revision = typeof payload.revision === 'string' ? payload.revision : ''
    if (!isNonEmptyString(target) || !isNonEmptyString(revision)) throw new Error('target 与 revision 必填')
    return deleteMemoryTarget(target, revision, readOptionalSlug(payload.workspaceSlug))
  })

  ipcMain.handle(MEMORY_IPC_CHANNELS.EXPORT, async (event, rawScope: unknown) => {
    const scope = parseMemoryExportScope(rawScope)
    const bundle = buildMemoryExportBundle(scope)
    const win = BrowserWindow.fromWebContents(event.sender)
    const targetCount = (bundle.globalProfile ? 1 : 0) + bundle.projects.reduce((sum, project) => sum + project.files.length, 0)
    const options = {
      title: '导出记忆备份',
      defaultPath: formatMemoryBackupFilename(scope),
      filters: [{ name: 'Proma 记忆备份', extensions: ['json'] }],
    }
    const result = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options)
    if (result.canceled || !result.filePath) return { success: false, message: '已取消导出' }
    writeTextFileAtomic(result.filePath, JSON.stringify(bundle, null, 2))
    return {
      success: true,
      filePath: result.filePath,
      targetCount,
      projectCount: bundle.projects.length,
    }
  })

  ipcMain.handle(MEMORY_IPC_CHANNELS.IMPORT_PICK, async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const options = {
      title: '选择记忆备份',
      properties: ['openFile' as const],
      filters: [{ name: 'Proma 记忆备份', extensions: ['json'] }],
    }
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    if (result.canceled || result.filePaths.length === 0) return { success: false, message: '已取消导入' }
    const filePath = result.filePaths[0]!
    try {
      const fileSize = statSync(filePath).size
      if (fileSize > 20 * 1024 * 1024) return { success: false, message: '备份文件超过 20 MB，无法导入' }
      const bundle = normalizeMemoryImportBundle(JSON.parse(readFileSync(filePath, 'utf8')))
      return { success: true, filePath, preview: previewMemoryImportBundle(bundle), bundle }
    } catch (error) {
      return { success: false, message: error instanceof Error ? error.message : '读取记忆备份失败' }
    }
  })

  ipcMain.handle(MEMORY_IPC_CHANNELS.IMPORT_APPLY, async (_, input: unknown) => {
    const payload = input && typeof input === 'object' ? input as Record<string, unknown> : {}
    if (!payload.bundle || typeof payload.bundle !== 'object') throw new Error('缺少备份内容')
    const destinationRaw = payload.destination && typeof payload.destination === 'object'
      ? payload.destination as Record<string, unknown>
      : {}
    let destination: MemoryImportApplyInput['destination']
    if (destinationRaw.kind === 'global') {
      destination = { kind: 'global' }
    } else if (destinationRaw.kind === 'workspace') {
      const workspaceSlug = readOptionalSlug(destinationRaw.workspaceSlug)
      if (!workspaceSlug) throw new Error('导入项目记忆需要 workspaceSlug')
      destination = { kind: 'workspace', workspaceSlug }
    } else {
      throw new Error('导入目的地非法')
    }
    const sourceProjectSlug = readOptionalSlug(payload.sourceProjectSlug)
    return applyMemoryImportBundle({
      bundle: payload.bundle as MemoryImportApplyInput['bundle'],
      destination,
      ...(sourceProjectSlug ? { sourceProjectSlug } : {}),
    })
  })

  // ===== 记忆 v2 P1-a：工作区高级设置与离线 Dreaming 提案 =====

  ipcMain.handle(MEMORY_IPC_CHANNELS.GET_WORKSPACE_SETTINGS, async (_, workspaceSlug: unknown) => {
    const slug = readOptionalSlug(workspaceSlug)
    if (!slug) throw new Error('workspaceSlug 必填')
    return getWorkspaceMemorySettings(slug)
  })

  ipcMain.handle(MEMORY_IPC_CHANNELS.UPDATE_WORKSPACE_SETTINGS, async (_, input: unknown) => {
    const payload = input && typeof input === 'object' ? input as Record<string, unknown> : {}
    const slug = readOptionalSlug(payload.workspaceSlug)
    if (!slug) throw new Error('workspaceSlug 必填')
    const transcriptSearchEnabled = typeof payload.transcriptSearchEnabled === 'boolean'
      ? payload.transcriptSearchEnabled
      : undefined
    const dreamAutoMode: MemoryDreamAutoMode | undefined =
      payload.dreamAutoMode === 'off' || payload.dreamAutoMode === 'idle_propose' || payload.dreamAutoMode === 'idle_auto_safe'
        ? payload.dreamAutoMode
        : undefined
    return updateWorkspaceMemorySettings({
      workspaceSlug: slug,
      ...(transcriptSearchEnabled !== undefined ? { transcriptSearchEnabled } : {}),
      ...(dreamAutoMode !== undefined ? { dreamAutoMode } : {}),
    })
  })

  ipcMain.handle(MEMORY_IPC_CHANNELS.GET_EMBEDDING_SETTINGS, async () => {
    return getMemoryEmbeddingSettings()
  })

  ipcMain.handle(MEMORY_IPC_CHANNELS.UPDATE_EMBEDDING_SETTINGS, async (_, input: unknown) => {
    const payload = input && typeof input === 'object' ? input as Record<string, unknown> : {}
    return updateMemoryEmbeddingSettings({
      ...(typeof payload.enabled === 'boolean' ? { enabled: payload.enabled } : {}),
      ...(typeof payload.ollamaFallbackEnabled === 'boolean' ? { ollamaFallbackEnabled: payload.ollamaFallbackEnabled } : {}),
      ...(typeof payload.baseUrl === 'string' ? { baseUrl: payload.baseUrl } : {}),
      ...(typeof payload.model === 'string' ? { model: payload.model } : {}),
    })
  })

  ipcMain.handle(MEMORY_IPC_CHANNELS.DREAM_LIST, async (_, workspaceSlug: unknown) => {
    const slug = readOptionalSlug(workspaceSlug)
    return slug ? listDreamProposals(slug) : []
  })

  ipcMain.handle(MEMORY_IPC_CHANNELS.DREAM_TRIGGER, async (_, input: unknown) => {
    const payload = input && typeof input === 'object' ? input as Record<string, unknown> : {}
    const slug = readOptionalSlug(payload.workspaceSlug)
    if (!slug) throw new Error('workspaceSlug 必填')
    const trigger = payload.trigger === 'idle' || payload.trigger === 'scheduled' ? payload.trigger : 'manual'
    return runMemoryDream({
      workspaceSlug: slug,
      trigger,
      ...(typeof payload.channelId === 'string' && payload.channelId.trim() ? { channelId: payload.channelId.trim() } : {}),
      ...(typeof payload.modelId === 'string' && payload.modelId.trim() ? { modelId: payload.modelId.trim() } : {}),
    })
  })

  ipcMain.handle(MEMORY_IPC_CHANNELS.DREAM_APPLY, async (_, input: unknown) => {
    const payload = input && typeof input === 'object' ? input as Record<string, unknown> : {}
    const slug = readOptionalSlug(payload.workspaceSlug)
    const proposalId = typeof payload.proposalId === 'string' ? payload.proposalId.trim() : ''
    if (!slug || !proposalId) throw new Error('workspaceSlug 与 proposalId 必填')
    const itemIds = Array.isArray(payload.itemIds)
      ? payload.itemIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      : undefined
    return applyDreamProposalItems({
      workspaceSlug: slug,
      proposalId,
      ...(itemIds?.length ? { itemIds } : {}),
    })
  })

  ipcMain.handle(MEMORY_IPC_CHANNELS.DREAM_DISMISS, async (_, input: unknown) => {
    const payload = input && typeof input === 'object' ? input as Record<string, unknown> : {}
    const slug = readOptionalSlug(payload.workspaceSlug)
    const proposalId = typeof payload.proposalId === 'string' ? payload.proposalId.trim() : ''
    if (!slug || !proposalId) throw new Error('workspaceSlug 与 proposalId 必填')
    return dismissDreamProposal({ workspaceSlug: slug, proposalId })
  })

  ipcMain.handle(MEMORY_IPC_CHANNELS.GRAPH_HEALTH, async (_, workspaceSlug: unknown) => {
    const slug = readOptionalSlug(workspaceSlug)
    if (!slug) throw new Error('workspaceSlug 必填')
    return analyzeWorkspaceMemoryGraph(slug)
  })

  ipcMain.handle(MEMORY_IPC_CHANNELS.GRAPH_PROPOSE_LINKS, async (_, workspaceSlug: unknown) => {
    const slug = readOptionalSlug(workspaceSlug)
    if (!slug) throw new Error('workspaceSlug 必填')
    const report = analyzeWorkspaceMemoryGraph(slug)
    // 复用同一次分析结果，避免重复扫描全部主题文件
    const items = buildDeterministicGraphLinkProposalItems(slug, undefined, report)
    if (items.length === 0) {
      return { status: 'empty' as const, report }
    }
    const summary = buildGraphLinkProposalSummary(items.length)
    const existing = listDreamProposals(slug).find(
      (proposal) => proposal.status === 'pending'
        && proposal.summary.startsWith(GRAPH_LINK_PROPOSAL_SUMMARY_PREFIX)
        && isSameGraphLinkProposalItemSet(proposal.items, items),
    )
    if (existing) {
      return { status: 'existing' as const, proposal: existing, report }
    }
    const proposal = submitDreamProposal(slug, {
      trigger: 'manual',
      summary,
      items,
    })
    return { status: 'created' as const, proposal, report }
  })

  ipcMain.handle(MEMORY_IPC_CHANNELS.TRANSCRIPT_INDEX_STATUS, async (_, workspaceSlug?: unknown) => {
    const slug = readOptionalSlug(workspaceSlug)
    return getTranscriptIndexStatus(slug)
  })

  ipcMain.handle(MEMORY_IPC_CHANNELS.TRANSCRIPT_INDEX_REBUILD, async (_, workspaceSlug: unknown) => {
    const slug = readOptionalSlug(workspaceSlug)
    if (!slug) throw new Error('workspaceSlug 必填')
    return rebuildWorkspaceTranscriptIndex(slug)
  })

  ipcMain.handle(MEMORY_IPC_CHANNELS.TRANSCRIPT_INDEX_CLEAR, async (_, workspaceSlug?: unknown) => {
    const slug = readOptionalSlug(workspaceSlug)
    return clearTranscriptIndex(slug)
  })

  onMemoryDreamUpdated((event) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(MEMORY_IPC_CHANNELS.DREAM_UPDATED, event)
      }
    }
  })

  // ===== 阶段 2：项目地图只读诊断与 Diff 提案审批 =====

  ipcMain.handle(MEMORY_IPC_CHANNELS.PROJECT_MAP_HEALTH, async (_, workspaceSlug: unknown) => {
    const slug = readOptionalSlug(workspaceSlug)
    if (!slug) throw new Error('workspaceSlug 必填')
    return getProjectMapHealth(slug)
  })

  ipcMain.handle(MEMORY_IPC_CHANNELS.PROJECT_MAP_PROPOSAL_LIST, async (_, workspaceSlug: unknown) => {
    const slug = readOptionalSlug(workspaceSlug)
    return slug ? listProjectMapProposals(slug) : []
  })

  ipcMain.handle(MEMORY_IPC_CHANNELS.PROJECT_MAP_PROPOSAL_GENERATE, async (_, input: unknown) => {
    const payload = input && typeof input === 'object' ? input as Record<string, unknown> : {}
    const slug = readOptionalSlug(payload.workspaceSlug)
    const kind = payload.kind
    const validKinds = new Set([
      'strip_legacy_blocks',
      'migrate_outer_agents',
      'create',
      'slim_down',
      'refresh',
      'migrate_claude',
    ])
    if (!slug || typeof kind !== 'string' || !validKinds.has(kind)) {
      throw new Error('workspaceSlug 与合法的 kind 必填')
    }
    return generateProjectMapProposal({
      workspaceSlug: slug,
      kind: kind as import('@proma/shared').ProjectMapProposalKind,
      ...(typeof payload.channelId === 'string' && payload.channelId.trim() ? { channelId: payload.channelId.trim() } : {}),
      ...(typeof payload.modelId === 'string' && payload.modelId.trim() ? { modelId: payload.modelId.trim() } : {}),
    })
  })

  ipcMain.handle(MEMORY_IPC_CHANNELS.PROJECT_MAP_PROPOSAL_APPLY, async (_, input: unknown) => {
    const payload = input && typeof input === 'object' ? input as Record<string, unknown> : {}
    const slug = readOptionalSlug(payload.workspaceSlug)
    const proposalId = typeof payload.proposalId === 'string' ? payload.proposalId.trim() : ''
    if (!slug || !proposalId) throw new Error('workspaceSlug 与 proposalId 必填')
    return applyProjectMapProposal({ workspaceSlug: slug, proposalId })
  })

  ipcMain.handle(MEMORY_IPC_CHANNELS.PROJECT_MAP_PROPOSAL_DISMISS, async (_, input: unknown) => {
    const payload = input && typeof input === 'object' ? input as Record<string, unknown> : {}
    const slug = readOptionalSlug(payload.workspaceSlug)
    const proposalId = typeof payload.proposalId === 'string' ? payload.proposalId.trim() : ''
    if (!slug || !proposalId) throw new Error('workspaceSlug 与 proposalId 必填')
    return dismissProjectMapProposal({ workspaceSlug: slug, proposalId })
  })

  onProjectMapUpdated((event) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(MEMORY_IPC_CHANNELS.PROJECT_MAP_UPDATED, event)
      }
    }
  })

  // ===== 阶段 3：跨工具共享记忆（MCP）配置信息 =====

  ipcMain.handle(MEMORY_IPC_CHANNELS.GET_MCP_SETUP_INFO, async (): Promise<MemoryMcpSetupInfo> => {
    const binName = process.platform === 'win32' ? 'proma.exe' : 'proma'
    const bundled = getBundledCliPath()
    const candidate = bundled ?? (
      app.isPackaged
        ? join(process.resourcesPath, 'bin', binName)
        : join(app.getAppPath(), 'resources', 'bin', binName)
    )
    const status = getExternalApiServerStatus()
    return {
      cliPath: candidate,
      cliExists: Boolean(bundled) || existsSync(candidate),
      configDir: getConfigDir(),
      apiServerRunning: status.running,
      ...(status.baseUrl ? { apiBaseUrl: status.baseUrl } : {}),
    }
  })

  // ===== 用户授权的 Markdown Vault =====

  ipcMain.handle(VAULT_IPC_CHANNELS.GET_CONFIG, async () => getVaultSummary())

  ipcMain.handle(VAULT_IPC_CHANNELS.SELECT_DEFAULT, async () => selectDefaultVault())

  ipcMain.handle(VAULT_IPC_CHANNELS.LIST_CANDIDATES, async () => discoverVaultCandidates())

  ipcMain.handle(VAULT_IPC_CHANNELS.SELECT, async (_, options: unknown) => {
    const input = options && typeof options === 'object' ? options as Record<string, unknown> : {}
    const inboxPath = typeof input.inboxPath === 'string' ? input.inboxPath : undefined
    const allowAgentWrites = input.allowAgentWrites === true
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
    if (!win) return null
    const result = await dialog.showOpenDialog(win, {
      properties: ['openDirectory'],
      title: '选择 Vault 文件夹',
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return configureVault(result.filePaths[0]!, { inboxPath, allowAgentWrites })
  })

  ipcMain.handle(VAULT_IPC_CHANNELS.AUTHORIZE_CANDIDATE, async (_, rootPath: unknown, options: unknown) => {
    if (typeof rootPath !== 'string') throw new Error('Vault 候选路径非法')
    const input = options && typeof options === 'object' ? options as Record<string, unknown> : {}
    return authorizeDiscoveredVault(rootPath, {
      inboxPath: typeof input.inboxPath === 'string' ? input.inboxPath : undefined,
      allowAgentWrites: input.allowAgentWrites === true,
    })
  })


  ipcMain.handle(VAULT_IPC_CHANNELS.LIST_FILES, async () => getConfiguredVaultFileSystem().listFiles())

  ipcMain.handle(VAULT_IPC_CHANNELS.READ_FILE, async (_, relativePath: unknown) => {
    if (typeof relativePath !== 'string') throw new Error('Vault relativePath 必填')
    return getConfiguredVaultFileSystem().readFile(relativePath)
  })

  ipcMain.handle(VAULT_IPC_CHANNELS.RESOLVE_MEDIA, async (_, noteRelativePath: unknown, src: unknown): Promise<ResolvedFileUrl | null> => {
    if (typeof noteRelativePath !== 'string' || typeof src !== 'string') return null
    const resolvedPath = getConfiguredVaultFileSystem().resolveMedia(noteRelativePath, src)
    return resolvedPath ? { url: registerPromaFilePath(resolvedPath) } : null
  })

  ipcMain.handle(VAULT_IPC_CHANNELS.SAVE_PASTED_IMAGE, async (_, input: unknown): Promise<{ src: string } | null> => {
    if (!input || typeof input !== 'object') return null
    const value = input as Record<string, unknown>
    if (typeof value.noteRelativePath !== 'string' || typeof value.mimeType !== 'string' || typeof value.base64 !== 'string') return null
    return getConfiguredVaultFileSystem().savePastedImage({
      noteRelativePath: value.noteRelativePath,
      mimeType: value.mimeType,
      base64: value.base64,
    })
  })

  ipcMain.handle(VAULT_IPC_CHANNELS.WRITE_FILE, async (_, input: unknown) => {
    if (!input || typeof input !== 'object') throw new Error('Vault 写入参数非法')
    const value = input as Record<string, unknown>
    if (typeof value.relativePath !== 'string' || typeof value.content !== 'string') {
      throw new Error('Vault relativePath 和 content 必填')
    }
    return getConfiguredVaultFileSystem().writeFile({
      relativePath: value.relativePath,
      content: value.content,
      expectedSha256: typeof value.expectedSha256 === 'string' ? value.expectedSha256 : undefined,
      createOnly: value.createOnly === true,
    })
  })


  ipcMain.handle(VAULT_IPC_CHANNELS.CREATE_UNTITLED_FILE, async () => createUntitledVaultFile())

  ipcMain.handle(VAULT_IPC_CHANNELS.CREATE_UNTITLED_FILE_IN_FOLDER, async (_, folderPath: unknown) => {
    if (typeof folderPath !== 'string') throw new Error('Vault 文件夹路径非法')
    return createUntitledVaultFileInFolder(folderPath)
  })

  ipcMain.handle(VAULT_IPC_CHANNELS.CREATE_FOLDER, async (_, relativePath: unknown): Promise<void> => {
    if (typeof relativePath !== 'string') throw new Error('Vault 文件夹路径非法')
    createVaultFolder(relativePath)
  })

  ipcMain.handle(VAULT_IPC_CHANNELS.RENAME_FILE, async (_, input: unknown) => {
    if (!input || typeof input !== 'object') throw new Error('Vault 重命名参数非法')
    const value = input as Record<string, unknown>
    if (typeof value.relativePath !== 'string' || typeof value.name !== 'string') {
      throw new Error('Vault relativePath 和 name 必填')
    }
    return getConfiguredVaultFileSystem().renameFile({
      relativePath: value.relativePath,
      name: value.name,
      expectedSha256: typeof value.expectedSha256 === 'string' ? value.expectedSha256 : undefined,
    })
  })

  ipcMain.handle(VAULT_IPC_CHANNELS.DELETE_FILE, async (_, input: unknown): Promise<void> => {
    if (!input || typeof input !== 'object') throw new Error('Vault 删除参数非法')
    const value = input as Record<string, unknown>
    if (typeof value.relativePath !== 'string') throw new Error('Vault relativePath 必填')
    getConfiguredVaultFileSystem().deleteFile({
      relativePath: value.relativePath,
      expectedSha256: typeof value.expectedSha256 === 'string' ? value.expectedSha256 : undefined,
    })
  })



  ipcMain.handle(VAULT_IPC_CHANNELS.SET_USER_CONTEXT, async (_, sessionId: unknown, focus: unknown, open: unknown): Promise<void> => {
    if (typeof sessionId !== 'string' || sessionId.trim().length === 0) throw new Error('Vault 会话 ID 非法')
    if (open === false || focus === null || focus === undefined) {
      clearVaultUserContext(sessionId)
      return
    }
    if (!focus || typeof focus !== 'object') throw new Error('Vault focus 非法')
    const value = focus as Record<string, unknown>
    if (
      (value.kind !== 'file' && value.kind !== 'folder')
      || typeof value.relativePath !== 'string'
      || !Number.isSafeInteger(value.sequence)
    ) {
      throw new Error('Vault focus 非法')
    }
    setVaultUserContext(sessionId, {
      kind: value.kind,
      relativePath: value.relativePath,
      sequence: value.sequence as number,
    })
  })

  // ===== 外部控制 / 会话级 API =====

  ipcMain.handle(
    EXTERNAL_API_IPC_CHANNELS.GET_STATUS,
    async (): Promise<ExternalApiServerStatus> => getExternalApiServerStatus(),
  )

  ipcMain.handle(
    EXTERNAL_API_IPC_CHANNELS.UPDATE_CONFIG,
    async (_, input: UpdateExternalApiConfigInput): Promise<ExternalApiServerStatus> => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new Error('外部 API 配置参数无效')
      }
      const sanitized: UpdateExternalApiConfigInput = {}
      if (input.enabled !== undefined) {
        if (typeof input.enabled !== 'boolean') throw new Error('enabled 必须为布尔值')
        sanitized.enabled = input.enabled
      }
      if (input.host !== undefined) {
        if (typeof input.host !== 'string') throw new Error('外部 API 监听地址参数无效')
        const rawHost = input.host.trim().toLowerCase().replace(/^\[|\]$/g, '')
        if (rawHost !== '127.0.0.1' && rawHost !== 'localhost' && rawHost !== '::1') {
          throw new Error('外部 API 监听地址仅允许 127.0.0.1、localhost 或 ::1')
        }
        sanitized.host = normalizeExternalApiHost(input.host)
      }
      if (input.port !== undefined) {
        if (typeof input.port !== 'number' || !Number.isInteger(input.port) || input.port < 1024 || input.port > 65535) {
          throw new Error('外部 API 端口必须为 1024–65535 的整数')
        }
        sanitized.port = input.port
      }
      return applyExternalApiConfigUpdate(sanitized)
    }
  )

  ipcMain.handle(
    EXTERNAL_API_IPC_CHANNELS.LIST_SESSION_TOKENS,
    async (_, sessionId: string): Promise<SessionApiTokenSummary[]> => {
      if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 200) {
        throw new Error('sessionId 参数无效')
      }
      return listSessionApiTokens(sessionId.trim())
    },
  )

  ipcMain.handle(
    EXTERNAL_API_IPC_CHANNELS.LIST_ALL_SESSION_TOKENS,
    async (): Promise<SessionApiTokenSummary[]> => listAllSessionApiTokens(),
  )

  ipcMain.handle(
    EXTERNAL_API_IPC_CHANNELS.CREATE_SESSION_TOKEN,
    async (_, input: CreateSessionApiTokenInput): Promise<CreateSessionApiTokenResult> => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new Error('创建 API Key 参数无效')
      }
      const scope = input.scope === 'global' ? 'global' : input.scope === 'session' || input.scope === undefined ? 'session' : null
      if (!scope) throw new Error('scope 仅支持 session 或 global')
      const rawSessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : ''
      let sessionId = '*'
      if (scope === 'session') {
        // 会话级 Key 必须绑定真实存在的会话，禁止 renderer 用 sessionId='*' 隐式升级为全局 Key。
        if (!rawSessionId || rawSessionId === '*' || rawSessionId.length > 200) {
          throw new Error('会话级 API Key 需要有效的 sessionId')
        }
        if (!getAgentSessionMeta(rawSessionId)) throw new Error('目标会话不存在')
        sessionId = rawSessionId
      }
      const name = typeof input.name === 'string' ? input.name.trim().slice(0, 100) : ''
      if (input.permissionPolicy !== undefined && !['plan', 'inherit', 'bypassPermissions'].includes(input.permissionPolicy)) {
        throw new Error('permissionPolicy 参数无效')
      }
      if (input.concurrencyPolicy !== undefined && !['queue', 'reject'].includes(input.concurrencyPolicy)) {
        throw new Error('concurrencyPolicy 参数无效')
      }
      const created = createSessionApiToken({
        scope,
        sessionId,
        name: name || (scope === 'global' ? '全局编排 Key' : '外部调用 Key'),
        ...(input.permissionPolicy !== undefined ? { permissionPolicy: input.permissionPolicy } : {}),
        ...(input.concurrencyPolicy !== undefined ? { concurrencyPolicy: input.concurrencyPolicy } : {}),
      })
      const serverStatus = await ensureExternalApiServerRunning()
      return {
        token: created.token,
        record: created.record,
        serverStatus,
      }
    },
  )

  ipcMain.handle(
    EXTERNAL_API_IPC_CHANNELS.REVOKE_SESSION_TOKEN,
    async (_, tokenId: string): Promise<boolean> => {
      if (typeof tokenId !== 'string' || !tokenId.trim() || tokenId.length > 200) {
        throw new Error('tokenId 参数无效')
      }
      return revokeSessionApiToken(tokenId.trim())
    },
  )

}
