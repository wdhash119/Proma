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
  /** 命中角色：primary 为直接检索/扩散重排主命中，bridge 为跨主题二跳桥接物化小节。 */
  matchRole?: 'primary' | 'bridge'
  /** 当 matchRole 为 bridge 时，记录该桥接小节所连接的两个主题文件。 */
  bridgedTargets?: string[]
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

/** 记忆图谱对齐产出的单条补链建议。 */
export interface MemoryGraphLinkSuggestion {
  kind: 'missing-cross-link' | 'asymmetric-wikilink'
  /** 建议补充链接的源文件。 */
  sourceTarget: string
  /** 建议指向的目标主题文件。 */
  targetFile: string
  /** 触发该建议的共享稀疏技术符号（asymmetric-wikilink 时可能为空数组）。 */
  sharedSymbols: string[]
  /** 源文件中命中最相关的二级/三级小节标题（若有）。 */
  sourceHeading?: string
  /** 可直接作为 `- ` 事实条目追加的显式补链文本示例。 */
  suggestedEntry: string
  /** 排序分（越高越优先）。 */
  score: number
}

/** 非索引主题文件枢纽膨胀告警。 */
export interface MemoryGraphHubWarning {
  target: string
  degree: number
  linkedTargets: string[]
}

/** 工作区记忆图谱健康度只读诊断报告。 */
export interface MemoryGraphReconciliationReport {
  workspaceSlug: string
  scannedThemes: number
  missingLinkSuggestions: MemoryGraphLinkSuggestion[]
  asymmetricLinkSuggestions: MemoryGraphLinkSuggestion[]
  hubWarnings: MemoryGraphHubWarning[]
}

/** 一键生成确定性图谱补链提案的结果；existing 表示已有相同内容且待审的提案被复用。 */
export interface MemoryGraphProposeLinksResult {
  status: 'created' | 'existing' | 'empty'
  proposal?: MemoryDreamProposal
  report: MemoryGraphReconciliationReport
}

/** 全局（所有项目共用）可选本地/局域网 Embedding 语义路配置。 */
export interface MemoryEmbeddingSettings {
  /** 是否启用可选本地/局域网 Embedding 语义检索路（默认 false，仅允许本机回环或同局域网私有地址）。 */
  enabled: boolean
  /** 是否在 OpenAI 兼容 /v1/embeddings 失败时显式回退尝试 Ollama /api/embed（默认 false，不自动回退）。 */
  ollamaFallbackEnabled: boolean
  /** OpenAI 兼容 Embedding 服务基地址（本机或同局域网，如 127.0.0.1:8000/v1 或 192.168.x.x:8000/v1）；缺省使用默认地址。 */
  baseUrl?: string
  /** Embedding 模型名称（默认 bge-m3，如 Qwen3-Embedding-0.6B）。 */
  model?: string
}

/** 全局 Embedding 设置的部分更新补丁：省略字段保留现有值，空字符串可清空 baseUrl/model 回到缺省。 */
export interface MemoryEmbeddingSettingsPatch {
  enabled?: boolean
  ollamaFallbackEnabled?: boolean
  baseUrl?: string
  model?: string
}

/** 工作区级记忆高级设置（TranscriptSearch 授权与 Dreaming 自动模式）。 */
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
  /** 磁盘缓存的实际 schema 版本（PRAGMA user_version）；缓存未建立时省略。 */
  schemaVersion?: number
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

/** 派生记忆 FTS5 索引缓存状态（纯派生缓存，可随时清空重建，不承载记忆真相）。 */
export interface MemoryIndexStatus {
  available: boolean
  fts5Supported: boolean
  exists: boolean
  dbSizeBytes: number
  /** 已分块的记忆小节数 */
  indexedChunks: number
  /** 已收录的记忆文件数 */
  indexedFiles: number
  /** 磁盘缓存的实际 schema 版本（PRAGMA user_version）；缓存未建立时省略。 */
  schemaVersion?: number
  lastUpdatedAt?: number
  unavailableReason?: string
}

// ===== 项目地图只读诊断与 Diff 提案审批流（阶段 2） =====

/** 项目根 AGENTS.md 健康状态。 */
export type ProjectMapHealthStatus =
  | 'healthy'
  | 'missing'
  | 'empty'
  | 'too_short'
  | 'over_budget'
  | 'review_due'
  | 'unwritable'

/** 项目根 AGENTS.md 中检测到的遗留 Proma 受管注释块。 */
export interface ProjectMapLegacyBlocks {
  hasMemoryBlock: boolean
  hasKnowledgeBlock: boolean
}

/** 项目根 AGENTS.md 只读健康诊断摘要。 */
export interface ProjectMapHealthSummary {
  workspaceSlug: string
  projectRoot: string
  /** 项目根 AGENTS.md 绝对路径。 */
  path: string
  exists: boolean
  status: ProjectMapHealthStatus
  /** 剔除旧受管块后的净非空白字符数。 */
  characterCount: number
  /** 常驻项目护栏预算（非空白字符，固定 4000）。 */
  budgetChars: number
  /** 低于该字符数视为内容过短（固定 200）。 */
  minChars: number
  modifiedAt?: number
  checkedAt?: number
  reviewDue: boolean
  /** 内容哈希（sha256(content ?? '')，不含 mtime）。 */
  revision?: string
  legacyBlocks: ProjectMapLegacyBlocks
  /** 项目根存在 CLAUDE.md / CLAUDE.MD 且尚未建立有效 AGENTS.md。 */
  hasLegacyClaudeMd: boolean
  /** Proma 工作区外层存在待合并的旧 AGENTS.md 路径列表（重合时为空）。 */
  legacyOuterAgentsPaths: string[]
}

/** 项目地图提案类型。 */
export type ProjectMapProposalKind =
  | 'strip_legacy_blocks'
  | 'migrate_outer_agents'
  | 'create'
  | 'slim_down'
  | 'refresh'
  | 'migrate_claude'

/** 旧外层规则源文件快照，用于批准时并发校验与可恢复归档。 */
export interface ProjectMapLegacyOuterSource {
  path: string
  revision: string
}

/** 单份待审/已审项目地图修改提案。 */
export interface ProjectMapProposal {
  id: string
  workspaceSlug: string
  projectRoot: string
  targetPath: string
  kind: ProjectMapProposalKind
  /** 生成提案时目标 AGENTS.md 的 64 位 sha256；缺失时为 sha256('')。 */
  baseRevision: string
  beforeContent: string
  afterContent: string
  summary: string
  /** slim_down 等场景配套下沉到 memory/*.md 与 MEMORY.md 的记忆项。 */
  memoryItems?: MemoryDreamProposalItem[]
  /** migrate_outer_agents 场景关联的旧外层源文件列表。 */
  legacyOuterSources?: ProjectMapLegacyOuterSource[]
  status: 'pending' | 'applied' | 'dismissed' | 'stale'
  createdAt: number
  appliedAt?: number
  backupPath?: string
}

export interface ProjectMapProposalGenerateInput {
  workspaceSlug: string
  kind: ProjectMapProposalKind
  channelId?: string
  modelId?: string
}

export interface ProjectMapProposalGenerateResult {
  status: 'completed' | 'empty' | 'error'
  sessionId?: string
  proposal?: ProjectMapProposal
  message?: string
}

export interface ProjectMapProposalApplyInput {
  workspaceSlug: string
  proposalId: string
}

export interface ProjectMapProposalApplyResult {
  status: 'applied' | 'stale' | 'error'
  proposal: ProjectMapProposal
  backupPath?: string
  message?: string
}

export interface ProjectMapProposalDismissInput {
  workspaceSlug: string
  proposalId: string
}

export interface ProjectMapUpdatedEvent {
  workspaceSlug: string
  proposalId?: string
  reason: 'created' | 'applied' | 'dismissed' | 'stale' | 'gc'
}

/** 跨工具共享记忆（MCP）本地配置生成器所需的基础信息。 */
export interface MemoryMcpSetupInfo {
  cliPath: string
  cliExists: boolean
  configDir: string
  apiServerRunning: boolean
  apiBaseUrl?: string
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
  /** 查询派生记忆 FTS5 索引缓存状态（只读诊断） */
  MEMORY_INDEX_STATUS: 'memory:memory-index-status',
  /** 只读诊断项目根 AGENTS.md 健康度 */
  PROJECT_MAP_HEALTH: 'memory:project-map-health',
  /** 列出工作区的项目地图修改提案 */
  PROJECT_MAP_PROPOSAL_LIST: 'memory:project-map-proposal-list',
  /** 生成项目地图修改提案（确定性快路径或只读 Headless LLM） */
  PROJECT_MAP_PROPOSAL_GENERATE: 'memory:project-map-proposal-generate',
  /** 审批并应用一条项目地图修改提案 */
  PROJECT_MAP_PROPOSAL_APPLY: 'memory:project-map-proposal-apply',
  /** 忽略一条项目地图修改提案 */
  PROJECT_MAP_PROPOSAL_DISMISS: 'memory:project-map-proposal-dismiss',
  /** 主进程推送项目地图状态/提案变更事件 */
  PROJECT_MAP_UPDATED: 'memory:project-map-updated',
  /** 获取跨工具共享记忆（MCP）本地接入信息 */
  GET_MCP_SETUP_INFO: 'memory:get-mcp-setup-info',
  /** 只读诊断工作区记忆图谱健康度（缺失跨主题链接、单向断链、枢纽膨胀） */
  GRAPH_HEALTH: 'memory:graph-health',
  /** 基于图谱诊断结果一键生成确定性补链 Dreaming 提案（零 LLM，不直接改写文件） */
  GRAPH_PROPOSE_LINKS: 'memory:graph-propose-links',
  /** 获取全局（所有项目共用）Embedding 语义路设置 */
  GET_EMBEDDING_SETTINGS: 'memory:get-embedding-settings',
  /** 更新全局（所有项目共用）Embedding 语义路设置 */
  UPDATE_EMBEDDING_SETTINGS: 'memory:update-embedding-settings',
} as const