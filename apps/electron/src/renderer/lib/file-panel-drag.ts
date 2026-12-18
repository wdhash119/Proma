/**
 * file-panel-drag — 右侧文件面板（会话文件 / 项目文件）拖拽协议
 *
 * 支持两种拖拽目标：
 * 1. 拖拽到 Agent 输入框：作为文件引用（添加到 Agent 输入框）；
 * 2. 拖拽到文件面板内的文件夹 / 会话文件与项目文件区域 / 来源标签：移动文件或文件夹。
 *
 * 载荷结构：
 *   application/x-proma-file-panel → JSON string of FilePanelDragItem[]
 */

const FILE_PANEL_DRAG_MIME = 'application/x-proma-file-panel'

/**
 * 当前窗口内正在进行的面板拖拽载荷快照。
 * HTML5 DnD 在 dragover 阶段会隐藏 dataTransfer.getData()，通过模块级快照
 * 可在悬停阶段实时校验目标目录合法性（禁止拖入自身/子目录或无意义的同目录投放）。
 */
let activeFilePanelDragItems: FilePanelDragItem[] | null = null

/**
 * 三点菜单「引用到 Agent」触发的事件名。
 * detail 携带 FilePanelDragItem[]；AgentView 监听后调用 RichTextInput.insertFileMentions。
 */
export const INSERT_FILE_MENTION_EVENT = 'proma:insert-file-mention'

export interface FilePanelDragItem {
  /** 文件绝对路径 */
  path: string
  /** 显示名 */
  name: string
  /** 是否目录（目录拖入时作为附加目录处理） */
  isDirectory: boolean
  /** 来源范围：项目文件 / 会话文件 */
  scope: 'project' | 'session'
}

export function dispatchInsertFileMention(items: FilePanelDragItem[]): void {
  window.dispatchEvent(new CustomEvent(INSERT_FILE_MENTION_EVENT, { detail: items }))
}

let dragCleanupInstalled = false

/** 注册 window 级兑底清理，覆盖源行卸载/拖出窗口导致 dragend 未触发的情况。 */
function ensureDragCleanupListeners(): void {
  if (dragCleanupInstalled || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
  dragCleanupInstalled = true
  const cleanup = (): void => { clearFilePanelDragData() }
  window.addEventListener('dragend', cleanup, true)
  window.addEventListener('drop', cleanup, true)
  window.addEventListener('blur', cleanup)
}

export function setFilePanelDragData(dataTransfer: DataTransfer, items: FilePanelDragItem[]): void {
  activeFilePanelDragItems = items.length > 0 ? [...items] : null
  ensureDragCleanupListeners()
  dataTransfer.setData(FILE_PANEL_DRAG_MIME, JSON.stringify(items))
  // 兜底：同时写入 text/plain，避免部分宿主环境要求必须有文本载荷
  dataTransfer.setData('text/plain', items.map((i) => i.path).join('\n'))
  dataTransfer.effectAllowed = 'copyMove'
}

export function clearFilePanelDragData(): void {
  activeFilePanelDragItems = null
}

export function getActiveFilePanelDragItems(): FilePanelDragItem[] | null {
  return activeFilePanelDragItems
}

function getDataTransferTypes(dataTransfer: DataTransfer | null | undefined): string[] {
  if (!dataTransfer) return []
  try {
    return Array.from(dataTransfer.types ?? [])
  } catch {
    return []
  }
}

function hasFilePanelMimeType(dataTransfer: DataTransfer | null | undefined): boolean {
  return getDataTransferTypes(dataTransfer).includes(FILE_PANEL_DRAG_MIME)
}

export function hasFilePanelDragData(dataTransfer: DataTransfer | null | undefined): boolean {
  const types = getDataTransferTypes(dataTransfer)
  if (types.includes(FILE_PANEL_DRAG_MIME)) return true
  // 仅当宿主在 dragover 阶段完全拿不到 types 时才回退当前会话快照；
  // 系统文件拖放会声明 Files 等类型，绝不能消费可能残留的面板快照。
  return types.length === 0 && activeFilePanelDragItems !== null
}

export function getFilePanelDragData(dataTransfer: DataTransfer): FilePanelDragItem[] | null {
  const raw = dataTransfer.getData(FILE_PANEL_DRAG_MIME)
  if (!raw) {
    // 仅当 dataTransfer 类型声明本身携带面板 MIME（例如 getData 被宿主隐藏）时才回退快照；
    // 没有该 MIME 的外部拖放应返回 null，不能被残留快照污染。
    return hasFilePanelMimeType(dataTransfer) ? activeFilePanelDragItems : null
  }
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed) || parsed.length === 0) return null
    const items = parsed.filter(isFilePanelDragItem)
    return items.length > 0 ? items : null
  } catch {
    return null
  }
}

function normalizePathForCompare(filePath: string): string {
  const unified = filePath.replace(/\\/g, '/')
  const trimmed = unified.length > 1 && !/^[A-Za-z]:\/$/.test(unified)
    ? unified.replace(/\/+$/, '')
    : unified
  // Windows 盘符路径大小写不敏感
  return /^[A-Za-z]:\//.test(trimmed) || /^[A-Za-z]:$/.test(trimmed)
    ? trimmed.toLowerCase()
    : trimmed
}

export function isSamePath(a: string, b: string): boolean {
  if (!a || !b) return false
  return normalizePathForCompare(a) === normalizePathForCompare(b)
}

export function isDescendantPath(parentPath: string, candidatePath: string): boolean {
  if (!parentPath || !candidatePath) return false
  const parent = normalizePathForCompare(parentPath)
  const candidate = normalizePathForCompare(candidatePath)
  if (parent === candidate) return false
  const prefix = parent.endsWith('/') ? parent : `${parent}/`
  return candidate.startsWith(prefix)
}

export function getParentDirPath(filePath: string): string {
  if (!filePath) return ''
  const trimmed = filePath.replace(/[/\\]+$/, '')
  const lastSlash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (lastSlash < 0) return ''
  if (lastSlash === 0) return trimmed.slice(0, 1)
  // Windows 根目录如 C:\foo -> C:\
  if (lastSlash === 2 && /^[A-Za-z]:/.test(trimmed)) {
    return trimmed.slice(0, 3)
  }
  return trimmed.slice(0, lastSlash)
}

/**
 * 过滤多选拖拽中的冗余子项：若同时选中了父目录与其中的子文件/子目录，只移动顶层项。
 */
export function filterRedundantNestedDragItems(items: readonly FilePanelDragItem[]): FilePanelDragItem[] {
  const deduped: FilePanelDragItem[] = []
  const seen = new Set<string>()
  for (const item of items) {
    const key = normalizePathForCompare(item.path)
    if (seen.has(key)) continue
    seen.add(key)
    deduped.push(item)
  }
  const dirPaths = deduped.filter((item) => item.isDirectory).map((item) => item.path)
  return deduped.filter((item) => !dirPaths.some((dirPath) => isDescendantPath(dirPath, item.path)))
}

/**
 * 判断一批拖拽项是否允许移动到 targetDir：
 * - targetDir 必须非空；
 * - 任何目录都不能拖入自身或其子目录；
 * - 至少有一项不在 targetDir 根下（避免原地无意义投放）。
 */
export function canDropFilePanelItemsIntoDir(
  items: readonly FilePanelDragItem[] | null | undefined,
  targetDir: string | null | undefined,
): boolean {
  if (!targetDir || !items || items.length === 0) return false
  const topLevel = filterRedundantNestedDragItems(items)
  if (topLevel.length === 0) return false
  for (const item of topLevel) {
    if (item.isDirectory && (isSamePath(item.path, targetDir) || isDescendantPath(item.path, targetDir))) {
      return false
    }
  }
  return topLevel.some((item) => !isSamePath(getParentDirPath(item.path), targetDir))
}

/** 从文件名推断媒体类型（与 SidePanel 保持一致） */
export function getMediaTypeFromFilename(filename: string): string {
  const ext = filename.split('.').pop()?.toLowerCase() ?? ''
  const imageExts = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico'])
  if (!imageExts.has(ext)) return 'application/octet-stream'
  const mimeExt = ext === 'jpg' ? 'jpeg' : ext === 'svg' ? 'svg+xml' : ext
  return `image/${mimeExt}`
}

function isFilePanelDragItem(item: unknown): item is FilePanelDragItem {
  if (!item || typeof item !== 'object') return false
  const candidate = item as Partial<FilePanelDragItem>
  return (
    typeof candidate.path === 'string' && candidate.path.length > 0
    && typeof candidate.name === 'string' && candidate.name.length > 0
    && typeof candidate.isDirectory === 'boolean'
    && (candidate.scope === 'project' || candidate.scope === 'session')
  )
}
