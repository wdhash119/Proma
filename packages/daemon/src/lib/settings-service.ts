/**
 * 应用设置服务
 *
 * 管理应用设置（主题模式等）的读写。
 * 存储在 ~/.proma/settings.json
 */

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { getSettingsPath, getAgentWorkspacesDir } from './config-paths'
import { writeJsonFileAtomic } from './safe-file'
import { DEFAULT_THEME_MODE, normalizeDisabledUserSkillSlugs, normalizeProductivityToolsSettings } from '@proma/shared'
import { assertLocalEmbeddingUrl } from './memory-embedding-url'
import type {
  AppSettings,
  AppSettingsPatch,
  LiveCompactAppendOnlyGuard,
  LiveCompactMode,
  LiveCompactPenroPreset,
  LiveCompactSettings,
  LiveCompactSettingsPatch,
  MemoryEmbeddingSettings,
  MemoryEmbeddingSettingsPatch,
} from '@proma/shared'
import { getTerminalProfilesForPlatform, isTerminalProfile } from '@proma/shared'
import { normalizeVisionRelaySettings } from './vision-relay-policy'

const DEFAULT_ACTIVE_WORK_HYSTERESIS = 2

function normalizeLiveCompactMode(input: unknown): LiveCompactMode {
  if (input === 'pure_penro' || input === 'local_only' || input === 'fusion') return input
  return 'fusion'
}

function normalizeLiveCompactPenroPreset(input: unknown): LiveCompactPenroPreset {
  if (input === 'vnext' || input === 'latest') return 'latest'
  if (input === 'paper-v1' || input === 'experimental') return input
  return 'latest'
}

function normalizeLiveCompactAppendOnlyGuard(input: unknown): LiveCompactAppendOnlyGuard {
  if (input === 'on' || input === 'off' || input === 'auto') return input
  return 'auto'
}

function normalizeActiveWorkHysteresis(input: unknown): number {
  if (typeof input === 'number' && Number.isFinite(input) && input > 0) return input
  return DEFAULT_ACTIVE_WORK_HYSTERESIS
}

/**
 * 容错读取 Live Compact 设置：只有显式 true 才启用，脏值与老字段（四条线 / origin 等）
 * 一律安全忽略并落回缺省。
 */
export function normalizeLiveCompactSettings(input: unknown): LiveCompactSettings {
  const raw = input && typeof input === 'object' ? input as Record<string, unknown> : {}
  const penroPreset = normalizeLiveCompactPenroPreset(raw.penroPreset)
  return {
    enabled: raw.enabled === true,
    mode: normalizeLiveCompactMode(raw.mode),
    penroPreset,
    foldConservatism: raw.foldConservatism === 'light' || raw.foldConservatism === 'auto'
      ? raw.foldConservatism
      : typeof raw.foldConservatism === 'number' && Number.isFinite(raw.foldConservatism) && raw.foldConservatism > 0
        ? raw.foldConservatism
        : 'auto',
    activeWorkHysteresis: penroPreset === 'paper-v1'
      ? DEFAULT_ACTIVE_WORK_HYSTERESIS
      : normalizeActiveWorkHysteresis(raw.activeWorkHysteresis),
    appendOnlyGuard: normalizeLiveCompactAppendOnlyGuard(raw.appendOnlyGuard),
    showEvents: raw.showEvents !== false,
  }
}

/**
 * 把 Live Compact 补丁合并到已落盘设置上，再统一归一化。
 *
 * 补丁里省略的字段一律保留磁盘现值：渲染层的保存路径因此不必回传 `enabled`
 * 等与本次改动无关的字段，也不会用页面加载时的旧值覆盖其它窗口刚改过的主闸。
 */
export function mergeLiveCompactSettings(
  current: LiveCompactSettings | undefined,
  patch: LiveCompactSettingsPatch | undefined,
): LiveCompactSettings {
  if (patch === undefined) return normalizeLiveCompactSettings(current)
  return normalizeLiveCompactSettings({ ...current, ...patch })
}

function sanitizeWindowsTerminalProfile(input: unknown): AppSettings['lastWindowsTerminalProfile'] {
  return isTerminalProfile(input) && getTerminalProfilesForPlatform('win32').includes(input)
    ? input
    : undefined
}

/**
 * 归一化全局本地/局域网 Embedding 设置：
 * - enabled 仅显式 true 才开启；
 * - baseUrl 非法或公网地址会被丢弃（回落到默认本地地址），不会向公网发送请求；
 * - 空字符串/非字符串字段一律忽略。
 */
export function normalizeMemoryEmbeddingSettings(input: unknown): MemoryEmbeddingSettings {
  const raw = input && typeof input === 'object' ? input as Record<string, unknown> : {}
  let baseUrl: string | undefined
  if (typeof raw.baseUrl === 'string' && raw.baseUrl.trim()) {
    try {
      baseUrl = assertLocalEmbeddingUrl(raw.baseUrl.trim())
    } catch {
      baseUrl = undefined
    }
  }
  const model = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : undefined
  return {
    enabled: raw.enabled === true,
    ollamaFallbackEnabled: raw.ollamaFallbackEnabled === true,
    ...(baseUrl ? { baseUrl } : {}),
    ...(model ? { model } : {}),
  }
}

/** 获取全局（所有项目共用）Embedding 设置。 */
export function getMemoryEmbeddingSettings(): MemoryEmbeddingSettings {
  return normalizeMemoryEmbeddingSettings(getSettings().memoryEmbedding)
}

/**
 * 更新全局 Embedding 设置（部分更新；省略字段保留现有值）。
 * 传入非法/公网 baseUrl 会直接报错，而不是静默回落到默认地址；空字符串用于清空回默认。
 */
export function updateMemoryEmbeddingSettings(patch: MemoryEmbeddingSettingsPatch): MemoryEmbeddingSettings {
  const current = getMemoryEmbeddingSettings()
  const next: MemoryEmbeddingSettings = {
    enabled: patch.enabled === undefined ? current.enabled : patch.enabled === true,
    ollamaFallbackEnabled: patch.ollamaFallbackEnabled === undefined
      ? current.ollamaFallbackEnabled
      : patch.ollamaFallbackEnabled === true,
    ...(current.baseUrl ? { baseUrl: current.baseUrl } : {}),
    ...(current.model ? { model: current.model } : {}),
  }
  if (patch.baseUrl !== undefined) {
    const trimmed = patch.baseUrl.trim()
    if (trimmed) next.baseUrl = assertLocalEmbeddingUrl(trimmed)
    else delete next.baseUrl
  }
  if (patch.model !== undefined) {
    const trimmed = patch.model.trim()
    if (trimmed) next.model = trimmed
    else delete next.model
  }
  updateSettings({ memoryEmbedding: normalizeMemoryEmbeddingSettings(next) })
  return getMemoryEmbeddingSettings()
}

let legacyEmbeddingMigrationAttempted = false

/**
 * 从旧版工作区配置（agent-workspaces/<slug>/config.json 的 memoryLocalEmbedding）
 * 迁移最近修改的一条 Embedding 配置到全局设置。仅在全局尚未配置 memoryEmbedding 时执行一次。
 */
function readLegacyWorkspaceEmbeddingSettings(): MemoryEmbeddingSettings | undefined {
  try {
    const root = getAgentWorkspacesDir()
    let best: { mtimeMs: number; settings: MemoryEmbeddingSettings } | undefined
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const configPath = join(root, entry.name, 'config.json')
      if (!existsSync(configPath)) continue
      let legacy: unknown
      try {
        const parsed = JSON.parse(readFileSync(configPath, 'utf-8')) as { memoryLocalEmbedding?: unknown }
        legacy = parsed.memoryLocalEmbedding
      } catch {
        continue
      }
      if (!legacy || typeof legacy !== 'object') continue
      const normalized = normalizeMemoryEmbeddingSettings(legacy)
      if (!normalized.enabled && !normalized.baseUrl && !normalized.model) continue
      let mtimeMs = 0
      try { mtimeMs = statSync(configPath).mtimeMs } catch { /* ignore */ }
      if (!best || mtimeMs > best.mtimeMs) best = { mtimeMs, settings: normalized }
    }
    return best?.settings
  } catch {
    return undefined
  }
}

/**
 * 获取应用设置
 *
 * 如果文件不存在，返回默认设置。
 */
export function getSettings(): AppSettings {
  const filePath = getSettingsPath()

  if (!existsSync(filePath)) {
    const defaults: AppSettings = {
      themeMode: DEFAULT_THEME_MODE,
      onboardingCompleted: false,
      environmentCheckSkipped: false,
      notificationsEnabled: true,
      longTextPasteAsAttachmentEnabled: false,
      richTextRenderingEnabled: false,
      feishuSessionMirror: { mode: 'off' },
      visionRelay: normalizeVisionRelaySettings(undefined),
      liveCompact: { enabled: false },
      memoryEmbedding: normalizeMemoryEmbeddingSettings(undefined),
      windowsShellPreference: 'auto',
      agentThinking: { type: 'adaptive' },
      gitAttributionEnabled: true,
      productivityTools: normalizeProductivityToolsSettings(undefined),
      disabledUserSkillSlugs: [],
    }
    if (!legacyEmbeddingMigrationAttempted) {
      legacyEmbeddingMigrationAttempted = true
      const migratedEmbedding = readLegacyWorkspaceEmbeddingSettings()
      if (migratedEmbedding) {
        defaults.memoryEmbedding = migratedEmbedding
        try {
          writeJsonFileAtomic(filePath, defaults)
        } catch (error) {
          console.warn('[设置] 迁移旧版工作区 Embedding 配置到全局设置失败:', error)
          legacyEmbeddingMigrationAttempted = false
        }
      }
    }
    return defaults
  }

  try {
    const raw = readFileSync(filePath, 'utf-8')
    const data = JSON.parse(raw) as Partial<AppSettings> & {
      experimentalAgentRuntimeSwitchEnabled?: boolean
      agentRuntime?: unknown
      agentChannelIds?: unknown
      builtinMcpDisabledIds?: unknown
      interfaceVariant?: unknown
      /** PR #1895 早期构建写入的无平台 profile 字段；仅在 Windows 上迁移。 */
      lastTerminalProfile?: unknown
    }
    // Pi-only：读取时丢弃旧 runtime selector、界面风格与 Claude 白名单，避免下次写回复活。
    const {
      experimentalAgentRuntimeSwitchEnabled: _legacyRuntimeSwitch,
      agentRuntime: _legacyAgentRuntime,
      agentChannelIds: _legacyAgentChannelIds,
      builtinMcpDisabledIds: _legacyBuiltinMcpDisabledIds,
      interfaceVariant: _legacyInterfaceVariant,
      lastTerminalProfile: legacyLastTerminalProfile,
      ...settings
    } = data
    // 若全局尚未保存过 memoryEmbedding，则一次性从旧版工作区配置迁移（选最近修改的一条）。
    const migratedEmbedding = data.memoryEmbedding === undefined && !legacyEmbeddingMigrationAttempted
      ? (() => {
          legacyEmbeddingMigrationAttempted = true
          return readLegacyWorkspaceEmbeddingSettings()
        })()
      : undefined
    const normalized: AppSettings = {
      ...settings,
      themeMode: data.themeMode || DEFAULT_THEME_MODE,
      onboardingCompleted: data.onboardingCompleted ?? false,
      environmentCheckSkipped: data.environmentCheckSkipped ?? false,
      notificationsEnabled: data.notificationsEnabled ?? true,
      longTextPasteAsAttachmentEnabled: data.longTextPasteAsAttachmentEnabled ?? false,
      richTextRenderingEnabled: data.richTextRenderingEnabled ?? false,
      feishuSessionMirror: data.feishuSessionMirror ?? { mode: 'off' },
      // 旧 enabled 设置只在此归一化边界迁移为 mode，运行逻辑不再读取 enabled。
      visionRelay: normalizeVisionRelaySettings(data.visionRelay),
      // 缺省关闭：老配置文件没有该字段时，Live Compact 不参与任何会话。
      liveCompact: normalizeLiveCompactSettings(data.liveCompact),
      memoryEmbedding: migratedEmbedding ?? normalizeMemoryEmbeddingSettings(data.memoryEmbedding),
      windowsShellPreference: settings.windowsShellPreference ?? 'auto',
      lastWindowsTerminalProfile: process.platform === 'win32'
        ? sanitizeWindowsTerminalProfile(settings.lastWindowsTerminalProfile ?? legacyLastTerminalProfile)
        : undefined,
      agentThinking: settings.agentThinking ?? { type: 'adaptive' },
      // 缺省 true：老配置文件未写该字段时保持推广默认开启
      gitAttributionEnabled: settings.gitAttributionEnabled ?? true,
      // 缺省全部开启：老配置文件不会因升级意外隐藏生产力工具。
      productivityTools: normalizeProductivityToolsSettings(data.productivityTools),
      // 旧配置没有该字段时视为没有禁用任何用户级 Skill。
      disabledUserSkillSlugs: normalizeDisabledUserSkillSlugs(data.disabledUserSkillSlugs),
      // 仅保留 macOS 原生 Island 开关；清理旧非原生 surface 的持久化残留字段。
    }
    if (migratedEmbedding) {
      try {
        writeJsonFileAtomic(filePath, normalized)
      } catch (error) {
        console.warn('[设置] 迁移旧版工作区 Embedding 配置到全局设置失败:', error)
        legacyEmbeddingMigrationAttempted = false
      }
    }
    return normalized
  } catch (error) {
    console.error('[设置] 读取失败:', error)
    return {
      themeMode: DEFAULT_THEME_MODE,
      onboardingCompleted: false,
      environmentCheckSkipped: false,
      notificationsEnabled: true,
      longTextPasteAsAttachmentEnabled: false,
      richTextRenderingEnabled: false,
      feishuSessionMirror: { mode: 'off' },
      visionRelay: normalizeVisionRelaySettings(undefined),
      liveCompact: { enabled: false },
      memoryEmbedding: normalizeMemoryEmbeddingSettings(undefined),
      windowsShellPreference: 'auto',
      agentThinking: { type: 'adaptive' },
      gitAttributionEnabled: true,
      productivityTools: normalizeProductivityToolsSettings(undefined),
      disabledUserSkillSlugs: [],
    }
  }
}

/**
 * 更新应用设置
 *
 * 合并更新字段并写入文件。
 */
export function updateSettings(updates: AppSettingsPatch): AppSettings {
  const current = getSettings()
  const updated: AppSettings = {
    ...current,
    ...updates,
    // 仅保留 macOS 原生 Island 开关，避免旧非原生 surface 字段被继续回写。
    productivityTools: updates.productivityTools === undefined
      ? normalizeProductivityToolsSettings(current.productivityTools)
      : normalizeProductivityToolsSettings({ ...current.productivityTools, ...updates.productivityTools }),
    disabledUserSkillSlugs: updates.disabledUserSkillSlugs === undefined
      ? normalizeDisabledUserSkillSlugs(current.disabledUserSkillSlugs)
      : normalizeDisabledUserSkillSlugs(updates.disabledUserSkillSlugs),
    // Live Compact 写入同样容错：省略字段保留磁盘现值，非布尔 enabled 一律落回 false（避免“意外开启”）。
    liveCompact: mergeLiveCompactSettings(current.liveCompact, updates.liveCompact),
    // 视觉助手：本次部分更新与已存路由合并后统一归一化，非法 mode 不可能经 IPC 落盘。
    visionRelay: updates.visionRelay === undefined
      ? normalizeVisionRelaySettings(current.visionRelay)
      : normalizeVisionRelaySettings({ ...current.visionRelay, ...updates.visionRelay }),
    // 全局 Embedding 设置：省略字段保留磁盘现值；部分更新语义由 updateMemoryEmbeddingSettings 负责，
    // 此处不再与现值合并（否则无法用空字符串清空 baseUrl/model）。
    memoryEmbedding: normalizeMemoryEmbeddingSettings(
      updates.memoryEmbedding === undefined ? current.memoryEmbedding : updates.memoryEmbedding,
    ),
  }
  const filePath = getSettingsPath()

  try {
    // 原子写：崩溃或强制关机时不会留下截断的 settings.json。
    writeJsonFileAtomic(filePath, updated)
    console.log('[设置] 已更新 keys:', Object.keys(updates).join(', '))
  } catch (error) {
    console.error('[设置] 写入失败:', error)
    throw new Error('写入应用设置失败')
  }

  return updated
}
