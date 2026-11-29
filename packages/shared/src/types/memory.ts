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

/** 单条事实操作；与服务层 MemoryEntryOperation 结构一致。 */
export interface MemoryFactOperationPayload {
  op: 'add' | 'update' | 'remove'
  /** add / update 的新条目，必须是以 `- ` 开头的单行事实。 */
  entry?: string
  /** update / remove 的匹配文本；按行匹配，必须唯一命中。 */
  match?: string
  /** add 时插入到指定条目之后。 */
  after?: string
  source?: string
  occurredAt?: string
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

export interface MemoryImportPreviewProject {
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

export const MEMORY_IPC_CHANNELS = {
  /** 列出全局画像与所有项目的记忆概况 */
  OVERVIEW: 'memory:overview',
  /** 列出全局画像与当前工作区的记忆目标 */
  LIST_TARGETS: 'memory:list-targets',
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
} as const