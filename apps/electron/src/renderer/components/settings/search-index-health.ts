/**
 * 搜索索引健康态纯函数描述层
 *
 * 负责把三类派生索引状态（会话全文索引 / 记忆 FTS 索引 / 工作区文件索引缓存）
 * 翻译成数据管理页可直接渲染的徽标、摘要与字段列表，便于独立单测。
 */

import type {
  MemoryIndexStatus,
  TranscriptIndexStatus,
  WorkspaceFileIndexCacheStatus,
} from '@proma/shared'
import { formatBytes } from '@/lib/format-bytes'

/** 健康态等级：可用 / 尚未建立 / 不可用 / 未获取 */
export type SearchIndexHealthLevel = 'healthy' | 'empty' | 'unavailable' | 'unknown'

/** 健康态字段（标签 + 已格式化值） */
export interface SearchIndexHealthField {
  label: string
  value: string
}

/** 单个索引健康态视图模型 */
export interface SearchIndexHealthView {
  level: SearchIndexHealthLevel
  badge: string
  summary: string
  fields: SearchIndexHealthField[]
  note?: string
}

/** 将毫秒时间戳格式化为本地时间；缺失或非法值返回「暂无记录」。 */
export function formatIndexTimestamp(timestamp?: number): string {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) return '暂无记录'
  const date = new Date(timestamp)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 将毫秒耗时格式化为紧凑中文描述；缺失返回「暂无记录」。 */
export function formatIndexDuration(durationMs?: number): string {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) return '暂无记录'
  if (durationMs < 1000) return `${Math.round(durationMs)} ms`
  if (durationMs < 60_000) return `${(durationMs / 1000).toFixed(1)} 秒`
  return `${(durationMs / 60_000).toFixed(1)} 分钟`
}

/** 描述会话全文索引（Transcript FTS5）健康态。 */
export function describeTranscriptIndexHealth(status: TranscriptIndexStatus | null): SearchIndexHealthView {
  if (!status) {
    return {
      level: 'unknown',
      badge: '未获取',
      summary: '尚未读取到会话全文索引状态，请稍后刷新。',
      fields: [],
    }
  }
  if (!status.available) {
    return {
      level: 'unavailable',
      badge: '不可用',
      summary: '当前运行环境无法使用 SQLite FTS5，会话搜索会自动回退到逐条流式扫描。',
      fields: [
        { label: 'FTS5 引擎', value: status.fts5Supported ? '可用' : '不可用' },
        { label: '不可用原因', value: status.unavailableReason ?? '未知原因' },
      ],
      note: '已有缓存无需手动清空，运行环境恢复 FTS5 支持后会自动回到索引检索。',
    }
  }
  if (!status.exists) {
    return {
      level: 'empty',
      badge: '尚未建立',
      summary: '会话全文索引缓存尚未建立，首次会话搜索或重建后会自动生成。',
      fields: [
        { label: '已索引会话', value: '0 个' },
        { label: '已索引分块', value: '0 个' },
      ],
    }
  }
  return {
    level: 'healthy',
    badge: '可用',
    summary: `已索引 ${status.indexedSessions} 个会话，共 ${status.indexedChunks} 个分块。`,
    fields: [
      { label: '索引格式', value: status.schemaVersion ? `v${status.schemaVersion}` : '未知' },
      { label: '已索引会话', value: `${status.indexedSessions} 个` },
      { label: '已索引分块', value: `${status.indexedChunks} 个` },
      { label: '最近同步', value: formatIndexTimestamp(status.lastUpdatedAt) },
      { label: '缓存占用', value: formatBytes(status.dbSizeBytes) },
    ],
  }
}

/** 描述记忆 FTS5 索引健康态。 */
export function describeMemoryIndexHealth(status: MemoryIndexStatus | null): SearchIndexHealthView {
  if (!status) {
    return {
      level: 'unknown',
      badge: '未获取',
      summary: '尚未读取到记忆 FTS 索引状态，请稍后刷新。',
      fields: [],
    }
  }
  if (!status.available) {
    return {
      level: 'unavailable',
      badge: '不可用',
      summary: '记忆 FTS 索引当前不可用，记忆检索会自动回退为逐行精确词法检索。',
      fields: [
        { label: 'FTS5 引擎', value: status.fts5Supported ? '可用' : '不可用' },
        { label: '不可用原因', value: status.unavailableReason ?? '未知原因' },
      ],
    }
  }
  if (!status.exists) {
    return {
      level: 'empty',
      badge: '尚未建立',
      summary: '记忆 FTS 索引缓存尚未建立，首次记忆检索或记忆文件变更后会自动生成。',
      fields: [
        { label: '已分块小节', value: '0 个' },
        { label: '已收录文件', value: '0 个' },
      ],
    }
  }
  return {
    level: 'healthy',
    badge: '可用',
    summary: `已收录 ${status.indexedFiles} 个记忆文件，共 ${status.indexedChunks} 个小节块。`,
    fields: [
      { label: '索引格式', value: status.schemaVersion ? `v${status.schemaVersion}` : '未知' },
      { label: '已分块小节', value: `${status.indexedChunks} 个` },
      { label: '已收录文件', value: `${status.indexedFiles} 个` },
      { label: '最近更新', value: formatIndexTimestamp(status.lastUpdatedAt) },
      { label: '缓存占用', value: formatBytes(status.dbSizeBytes) },
    ],
  }
}

/** 描述工作区文件索引缓存健康态。 */
export function describeWorkspaceFileCacheHealth(
  status: WorkspaceFileIndexCacheStatus | null,
): SearchIndexHealthView {
  if (!status) {
    return {
      level: 'unknown',
      badge: '未获取',
      summary: '尚未读取到工作区文件索引缓存状态，请稍后刷新。',
      fields: [],
    }
  }
  const fields: SearchIndexHealthField[] = [
    {
      label: '文件列举引擎',
      value: status.rgAvailable
        ? (status.rgPath ? `ripgrep（${status.rgPath}）` : 'ripgrep')
        : '未检测到 rg，降级为目录扫描',
    },
    { label: '缓存条目', value: `${status.cacheEntries} 条` },
    { label: '进行中扫描', value: `${status.activeScans} 个` },
    { label: '最近扫描耗时', value: formatIndexDuration(status.lastScanDurationMs) },
    { label: '最近刷新', value: formatIndexTimestamp(status.lastScanCompletedAt) },
    { label: '缓存有效期', value: `${Math.round(status.ttlMs / 1000)} 秒` },
  ]
  const note = status.rgAvailable
    ? undefined
    : '未检测到 ripgrep，文件列举与内容搜索将使用内置降级扫描（遵守根 .gitignore）。'
  if (status.cacheEntries === 0) {
    return {
      level: 'empty',
      badge: '待命中',
      summary: '工作区文件索引尚未产生缓存，首次文件搜索时自动建立。',
      fields,
      ...(note ? { note } : {}),
    }
  }
  return {
    level: 'healthy',
    badge: '缓存就绪',
    summary: `当前缓存 ${status.cacheEntries} 份工作区文件索引快照，过期后后台静默刷新。`,
    fields,
    ...(note ? { note } : {}),
  }
}
