/**
 * 记忆维护 IPC 通道：全局画像与项目记忆的浏览、检索、编辑、整理与迁移。
 *
 * 所有写入仍走主进程记忆服务：带 revision 乐观锁、单条预算校验与历史快照，
 * 渲染进程只提供界面，不直接改文件。
 */

export interface MemoryTargetSummary {
  target: string
  kind: 'global-profile' | 'project-index' | 'project-theme'
  label: string
  chars: number
  revision: string
  updatedAt?: number
  budgetChars?: number
}

export interface MemoryDocumentPayload {
  target: string
  kind: MemoryTargetSummary['kind']
  content: string
  revision: string
  chars: number
  path: string
  budgetChars?: number
}

export interface MemoryRevisionItem {
  id: string
  target: string
  createdAt: number
  summary: string
  chars: number
}

export interface MemorySearchResultItem {
  /** 展示用来源：`全局画像` 或 `项目名/项目记忆/xxx.md`。 */
  source: string
  target: string
  line: number
  text: string
  score: number
  /** 跨项目检索时告诉界面该命中来自哪个项目。 */
  workspaceSlug?: string
  /** 跨项目检索时的项目显示名；全局画像不设置。 */
  projectName?: string
  /** 命中小节标题（混合检索/小节分块命中时附带）。 */
  heading?: string
  /** 1-hop 双向链接关联主题文件列表（P2 轻量 Wiki 图谱扩展）。 */
  linkedTargets?: string[]
}

/** 单个项目的记忆概况，用于「记忆来自哪个项目」的来源列表。 */
export interface MemoryWorkspaceSummary {
  workspaceId: string
  slug: string
  name: string
  /** 用户选择的本地项目根；Proma 托管项目不设置。 */
  projectRootPath?: string
  /** 该项目记忆目录的绝对路径。 */
  memoryPath: string
  targets: MemoryTargetSummary[]
  /** 主题文件数量（不含 MEMORY.md）。 */
  themeCount: number
  /** 全部记忆文件的正文字符数合计。 */
  totalChars: number
  updatedAt?: number
}

export interface MemoryOverviewPayload {
  globalProfile: MemoryTargetSummary
  globalProfilePath: string
  projects: MemoryWorkspaceSummary[]
}

/** 单条事实或块级小节操作；与服务层 MemoryEntryOperation 结构一致。 */
export interface MemoryFactOperationPayload {
  op: 'add' | 'update' | 'remove' | 'upsert-section' | 'remove-section'
  /** add / update 的新条目，必须是以 `- ` 开头的单行事实。 */
  entry?: string
  /** update / remove 的匹配文本；按行匹配，必须唯一命中。 */
  match?: string
  /** add 时插入到指定条目之后。 */
  after?: string
  /** upsert-section / remove-section 的二级或三级标题（如 `### 经验：...`）。 */
  heading?: string
  /** upsert-section 的多行小节正文。 */
  body?: string
  source?: string
  occurredAt?: string
}

/** 委派子会话提交的持久化候选记忆（P2 单写者协议，落盘于 memory/.candidates/<parentSessionId>.jsonl）。 */
export interface MemoryCandidateRecord {
  candidateId: string
  parentSessionId: string
  workspaceSlug: string
  delegationId?: string
  childSessionId: string
  target?: string
  rule: string
  evidence: string
  pitfall?: string
  createdAt: number
  status: 'pending' | 'consumed' | 'dismissed'
  consumedAt?: number
}

/** 从设置页写入单个记忆目标；content 与 operations 只能二选一。 */
export interface MemoryUpdateTargetInput {
  target: string
  revision: string
  content?: string
  operations?: MemoryFactOperationPayload[]
  summary: string
  workspaceSlug?: string
}

export interface MemoryDeleteTargetInput {
  target: string
  revision: string
  workspaceSlug?: string
}

export interface MemoryUpdateTargetResult {
  target: string
  revision: string
  chars: number
  snapshotId?: string
}

export interface MemoryDeleteTargetResult {
  target: string
  kind: MemoryTargetSummary['kind']
  revision: string
  chars: number
  /** 主题归档后的绝对路径；核心记忆清空时不存在。 */
  archivedTo?: string
  snapshotId?: string
  indexRevision?: string
}

/** 删除历史版本快照的请求；只移除快照文件，不改动当前正文。 */
export interface MemoryDeleteRevisionInput {
  target: string
  id: string
  workspaceSlug?: string
}

/** 恢复历史版本的请求；expectedCurrentRevision 用于拒绝并发覆盖。 */
export interface MemoryRestoreRevisionInput {
  target: string
  id: string
  /** 调用方读取正文时拿到的 revision；与恢复前当前正文不一致即拒绝。 */
  expectedCurrentRevision: string
  workspaceSlug?: string
}

export interface MemoryRestoreRevisionResult {
  target: string
  revision: string
  chars: number
  snapshotId?: string
}

/** 导出范围：全部、仅全局画像、或单个项目。 */
export interface MemoryExportScope {
  kind: 'all' | 'global' | 'workspace'
  workspaceSlug?: string
}

export interface MemoryExportFile {
  target: string
  content: string
}

export interface MemoryExportProject {
  name: string
  slug: string
  projectRootPath?: string
  files: MemoryExportFile[]
}

/** 记忆备份文件格式；写入时严格校验，避免被当成任意文件写入口。 */
export interface MemoryExportBundle {
  format: 'proma-memory'
  version: 1
  exportedAt: number
  globalProfile?: { content: string }
  projects: MemoryExportProject[]
}

export interface MemoryExportResult {
  success: boolean
  filePath?: string
  targetCount?: number
  projectCount?: number
  message?: string
}

interface MemoryImportPreviewProject {
  name: string
  slug: string
  targetCount: number
  targets: string[]
}

export interface MemoryImportPreview {
  /** 备份包含全局画像时给出字符数。 */
  globalProfileChars?: number
  projects: MemoryImportPreviewProject[]
}

export interface MemoryImportPickResult {
  success: boolean
  filePath?: string
  preview?: MemoryImportPreview
  bundle?: MemoryExportBundle
  message?: string
}

/** 导入目的地：全局画像，或指定项目的记忆目录。 */
export type MemoryImportDestination =
  | { kind: 'global' }
  | { kind: 'workspace'; workspaceSlug: string }

export interface MemoryImportApplyInput {
  bundle: MemoryExportBundle
  destination: MemoryImportDestination
  /** 备份包含多个项目时，选择要导入的项目 slug；省略则取第一个。 */
  sourceProjectSlug?: string
}

export interface MemoryImportApplyResult {
  success: boolean
  imported: string[]
  unchanged: string[]
  errors: Array<{ target: string; message: string }>
}

/** Dreaming 整理触发方式。 */
export type MemoryDreamTrigger = 'manual' | 'idle' | 'scheduled'

/** 工作区后台 Dreaming 自动模式；默认 'off'（仅手动触发）。 */
export type MemoryDreamAutoMode = 'off' | 'idle_propose' | 'idle_auto_safe'

/** Dreaming 提案证据锚点：使用会话内稳定 messageId，避免数组下标漂移。 */
export interface MemoryDreamEvidence {
  sessionId: string
  messageId: string
  quote: string
}

/** 单条 Dreaming 整理提案项。 */
export interface MemoryDreamProposalItem {
  itemId: string
  kind: 'correct' | 'add' | 'merge' | 'archive' | 'index_sync'
  target: string
  /** 生成提案时目标文件的 64 位 revision；应用前必须复核。 */
  baseRevision: string
  rationale: string
  evidence: MemoryDreamEvidence[]
  operations?: MemoryFactOperationPayload[]
  content?: string
  indexRevision?: string
  indexContent?: string
  confidence: 'high' | 'medium'
  status: 'pending' | 'applied' | 'rejected' | 'stale'
  appliedSnapshotId?: string
}

/** 单次 Dreaming 产出的待审/已审提案包。 */
export interface MemoryDreamProposal {
  id: string
  workspaceSlug: string
  createdAt: number
  trigger: MemoryDreamTrigger
  status: 'pending' | 'partially_applied' | 'applied' | 'dismissed'
  sourceSessionIds: string[]
  summary: string
  items: MemoryDreamProposalItem[]
}

/** 工作区级记忆高级设置（TranscriptSearch 显式授权开关 + Dreaming 自动模式）。 */
export interface WorkspaceMemorySettings {
  workspaceSlug: string
  /** 是否授权本工作区 Agent 使用 TranscriptSearch / TranscriptRead 检索历史会话（默认 false）。 */
  transcriptSearchEnabled: boolean
  /** 后台 Dreaming 自动模式（默认 'off'）。 */
  dreamAutoMode: MemoryDreamAutoMode
  /** 最近一次 Dreaming 完成时间戳。 */
  lastDreamedAt?: number
}

export interface UpdateWorkspaceMemorySettingsInput {
  workspaceSlug: string
  transcriptSearchEnabled?: boolean
  dreamAutoMode?: MemoryDreamAutoMode
}

export interface MemoryDreamTriggerInput {
  workspaceSlug: string
  trigger?: MemoryDreamTrigger
  channelId?: string
  modelId?: string
}

export interface MemoryDreamTriggerResult {
  status: 'completed' | 'empty' | 'error'
  sessionId?: string
  proposal?: MemoryDreamProposal
  message?: string
}

export interface MemoryDreamApplyInput {
  workspaceSlug: string
  proposalId: string
  /** 指定要应用的 itemId 列表；省略则应用该提案下全部 pending 项。 */
  itemIds?: string[]
}

export interface MemoryDreamApplyResult {
  proposal: MemoryDreamProposal
  appliedItemIds: string[]
  staleItemIds: string[]
  errors: Array<{ itemId: string; message: string }>
}

export interface MemoryDreamDismissInput {
  workspaceSlug: string
  proposalId: string
}

export interface MemoryDreamUpdatedEvent {
  workspaceSlug: string
  proposalId?: string
  reason: 'created' | 'applied' | 'dismissed' | 'gc'
}

/** 派生 Transcript FTS5 索引缓存状态（纯派生缓存，不承载记忆真相，可随时清空重建）。 */
export interface TranscriptIndexStatus {
  available: boolean
  fts5Supported: boolean
  exists: boolean
  dbSizeBytes: number
  indexedSessions: number
  indexedChunks: number
  workspaceIndexedSessions?: number
  workspaceIndexedChunks?: number
  lastUpdatedAt?: number
  unavailableReason?: string
}

/** 重建工作区 Transcript FTS5 索引缓存结果。 */
export interface TranscriptIndexRebuildResult {
  indexedSessions: number
  indexedChunks: number
  removedSessions: number
  durationMs: number
  status: TranscriptIndexStatus
}

export const MEMORY_IPC_CHANNELS = {
  /** 列出全局画像与所有项目的记忆概况 */
  OVERVIEW: 'memory:overview',
  /** 读取单个记忆目标正文 */
  READ_TARGET: 'memory:read-target',
  /** 跨全局画像与项目记忆检索 */
  SEARCH: 'memory:search',
  /** 跨全部项目检索 */
  SEARCH_ALL: 'memory:search-all',
  /** 列出某个目标的历史版本 */
  LIST_HISTORY: 'memory:list-history',
  /** 恢复到某个历史版本 */
  RESTORE_REVISION: 'memory:restore-revision',
  /** 手动删除某个历史版本快照（不影响当前正文） */
  DELETE_REVISION: 'memory:delete-revision',
  /** 从设置页写入单个目标（正文或单条事实） */
  UPDATE_TARGET: 'memory:update-target',
  /** 删除目标：主题归档，核心记忆清空 */
  DELETE_TARGET: 'memory:delete-target',
  /** 导出记忆备份到用户选择的文件 */
  EXPORT: 'memory:export',
  /** 选择并解析记忆备份文件 */
  IMPORT_PICK: 'memory:import-pick',
  /** 把备份导入全局画像或指定项目 */
  IMPORT_APPLY: 'memory:import-apply',
  /** 获取工作区级记忆设置（TranscriptSearch 开关与 Dreaming 模式） */
  GET_WORKSPACE_SETTINGS: 'memory:get-workspace-settings',
  /** 更新工作区级记忆设置 */
  UPDATE_WORKSPACE_SETTINGS: 'memory:update-workspace-settings',
  /** 手动或空闲触发一次工作区 Dreaming 整理 */
  DREAM_TRIGGER: 'memory:dream-trigger',
  /** 列出工作区的 Dreaming 提案 */
  DREAM_LIST: 'memory:dream-list',
  /** 审批并应用 Dreaming 提案项 */
  DREAM_APPLY: 'memory:dream-apply',
  /** 忽略/归档一条 Dreaming 提案 */
  DREAM_DISMISS: 'memory:dream-dismiss',
  /** 主进程推送 Dreaming 提案变更事件 */
  DREAM_UPDATED: 'memory:dream-updated',
  /** 查询派生 Transcript FTS5 索引缓存状态 */
  TRANSCRIPT_INDEX_STATUS: 'memory:transcript-index-status',
  /** 重建工作区或全局派生 Transcript FTS5 索引缓存 */
  TRANSCRIPT_INDEX_REBUILD: 'memory:transcript-index-rebuild',
  /** 清空工作区或全局派生 Transcript FTS5 索引缓存 */
  TRANSCRIPT_INDEX_CLEAR: 'memory:transcript-index-clear',
} as const