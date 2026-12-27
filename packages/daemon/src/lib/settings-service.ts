/**
 * 应用设置服务
 *
 * 管理应用设置（主题模式等）的读写。
 * 存储在 ~/.proma/settings.json
 */

import { readFileSync, existsSync } from 'node:fs'
import { getSettingsPath } from './config-paths'
import { writeJsonFileAtomic } from './safe-file'
import { DEFAULT_THEME_MODE, normalizeDisabledUserSkillSlugs, normalizeProductivityToolsSettings } from '@proma/shared'
import type {
  AppSettings,
  AppSettingsPatch,
  LiveCompactAppendOnlyGuard,
  LiveCompactMode,
  LiveCompactPenroPreset,
  LiveCompactSettings,
  LiveCompactSettingsPatch,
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
 * 获取应用设置
 *
 * 如果文件不存在，返回默认设置。
 */
export function getSettings(): AppSettings {
  const filePath = getSettingsPath()

  if (!existsSync(filePath)) {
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
      windowsShellPreference: 'auto',
      agentThinking: { type: 'adaptive' },
      gitAttributionEnabled: true,
      productivityTools: normalizeProductivityToolsSettings(undefined),
      disabledUserSkillSlugs: [],
    }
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
    return {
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
