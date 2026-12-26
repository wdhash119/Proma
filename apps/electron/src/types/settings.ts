/**
 * 应用设置类型
 *
 * 主题模式、IPC 通道等设置相关定义。
 */

import type { EnvironmentCheckResult, ThinkingConfig, AgentEffort, AgentThinkingLevel, FeishuSessionMirrorSettings, TerminalProfile, WindowsShellPreference } from '@proma/shared'

/** 通知音场景类型 */
export type NotificationSoundType = 'taskComplete' | 'permissionRequest' | 'exitPlanMode' | 'planningReminder'

/** UI SFX 音效主题。旧 ID 保留用于兼容已有设置。 */
export type NotificationSoundPackId = 'minimal' | 'soft' | 'glass' | 'arcade' | 'mechanical' | 'organic' | 'dreamy' | 'scifi' | 'rubber' | 'cinematic' | 'studio' | 'zen'

/** 可选通知音 ID */
export type NotificationSoundId = NotificationSoundPackId | 'ding' | 'ding-dong' | 'discord' | 'done' | 'down-power' | 'food' | 'lite' | 'quiet' | 'none'

/** 各场景通知音配置 */
export interface NotificationSoundSettings {
  /** 任务完成 */
  taskComplete?: NotificationSoundId
  /** 权限审批（含 AskUser） */
  permissionRequest?: NotificationSoundId
  /** 计划审批 */
  exitPlanMode?: NotificationSoundId
  /** Todo / 日程到期提醒 */
  planningReminder?: NotificationSoundId
}

/** 语音输入供应商 */
export type VoiceDictationProvider = 'doubao'

/** 豆包 ASR 连接模式 */
export type VoiceDictationEndpointMode = 'async' | 'duplex'

/** 语音输入输出方式 */
export type VoiceDictationOutputMode = 'auto' | 'clipboard' | 'proma-input'

/** 语音输入浮窗位置 */
export interface VoiceDictationWindowPosition {
  x: number
  y: number
  /** 窗口相对于所在屏幕 workArea 的归一化水平偏移 (0~1) */
  relativeX?: number
  /** 窗口相对于所在屏幕 workArea 的归一化垂直偏移 (0~1) */
  relativeY?: number
}

/** 语音输入设置（渲染进程读取到的是解密后的值） */
export interface VoiceDictationSettings {
  /** 是否启用语音输入 */
  enabled: boolean
  /** 语音识别供应商 */
  provider: VoiceDictationProvider
  /** 豆包 APP ID，对应 X-Api-App-Key 请求头 */
  appId: string
  /** 豆包 Access Token，对应 X-Api-Access-Key 请求头 */
  accessToken: string
  /** 豆包 Resource ID */
  resourceId: string
  /** 语言，空字符串表示自动 */
  language: string
  /** WebSocket 端点模式 */
  endpointMode: VoiceDictationEndpointMode
  /** 输出方式 */
  outputMode: VoiceDictationOutputMode
  /** 自定义热词，按行或逗号分隔，启动识别时直传给豆包 ASR */
  customHotwords: string
  /** 是否启用「按住说话」：按住输入框麦克风按钮说话，松开结束 */
  pressToTalkEnabled?: boolean
  /** 语音输入浮窗上次拖动后的位置 */
  windowPosition?: VoiceDictationWindowPosition
}

/** 语音输入设置更新 */
export type VoiceDictationSettingsUpdate = Partial<VoiceDictationSettings>

/** 落盘配置，保留旧字段用于从 MVP 早期版本平滑迁移 */
export interface VoiceDictationPersistedSettings extends Partial<VoiceDictationSettings> {
  /** @deprecated 使用 appId */
  appKey?: string
  /** @deprecated 使用 accessToken */
  accessKey?: string
}

/** 语音输入转写事件 */
export interface VoiceDictationTranscriptEvent {
  sessionId: string
  text: string
  isFinal: boolean
}

/** 语音输入状态事件 */
export interface VoiceDictationStateEvent {
  sessionId?: string
  status: 'idle' | 'connecting' | 'recording' | 'stopping' | 'completed' | 'error'
  message?: string
}

/** 渲染进程请求切换听写时携带的来源输入框。 */
export interface VoiceDictationToggleInput {
  sourceInputId?: string
  /** 「按住说话」长按事件：带 token 才能区分同一次按下与松开。 */
  pressToTalk?: VoicePressToTalkRequest
}

/**
 * 「按住说话」的一次长按请求。
 *
 * 渲染端为每次按下生成唯一 token，主进程只在 token 匹配时才允许结束该会话，
 * 避免旧会话迟到的松开事件误停新会话。
 */
export interface VoicePressToTalkRequest {
  action: 'start' | 'stop'
  token: string
}

/** 主进程冻结的一次听写输出上下文。 */
export interface VoiceDictationOutputContext {
  /** 本次听写是否写入 Proma 内部输入框。 */
  routeToPromaInput: boolean
  /** 会话开始时选择的输出模式。 */
  outputMode: VoiceDictationOutputMode
}

/** 主进程确认开始听写时，告知渲染进程本次输出是否应路由到 Proma 输入框。 */
export interface VoiceDictationShownEvent {
  routeToPromaInput: boolean
  /** 主进程生成的冻结输出上下文 ID，后续 preview / commit / cancel 必须原样带回。 */
  outputContextId: string
  sourceInputId?: string
}

/** 外部应用听写状态条的实时显示数据。 */
export interface VoiceDictationIndicatorEvent {
  state: 'preparing' | 'recording' | 'stopping'
  /** 已归一化、平滑处理后的麦克风音量（0~1）。 */
  volume: number
  /** 尚未提交给第三方应用的实时转写文本。 */
  transcript: string
}

/** 开始语音输入会话参数 */
export interface VoiceDictationStartInput {
  sessionId: string
}

/** 语音音频分片 */
export interface VoiceDictationAudioChunkInput {
  sessionId: string
  data: ArrayBuffer
}

/** 将当前识别结果作为 Proma 输入框中的临时组合文本预览。 */
export interface VoiceDictationPreviewInput {
  sessionId: string
  text: string
  /** 本次听写会话冻结的 Proma 输入目标；null 表示不路由到内部输入框。 */
  targetInputId?: string | null
  /** 主进程生成的冻结输出上下文 ID。 */
  outputContextId?: string
}

/** 结束语音输入会话参数 */
export interface VoiceDictationStopInput {
  /** 当前 ASR WebSocket 会话 ID */
  sessionId: string
  /** 跨 ASR 重连保持稳定的听写会话 ID */
  previewSessionId?: string
  /** 取消预览时应清理的 Proma 输入目标。 */
  targetInputId?: string | null
  /** 主进程生成的冻结输出上下文 ID。 */
  outputContextId?: string
}

/** 输出语音输入文本参数 */
export interface VoiceDictationCommitInput {
  sessionId: string
  text: string
  /** 本次听写会话冻结的 Proma 输入目标；null 表示不路由到内部输入框。 */
  targetInputId?: string | null
  /** 主进程生成的冻结输出上下文 ID。 */
  outputContextId?: string
}

/** 主窗口接收的语音组合文本事件。 */
export interface VoiceDictationTextEvent {
  sessionId: string
  text: string
  /** 本次听写会话冻结的 Proma 输入目标；null 表示交给全局 fallback 处理。 */
  targetInputId?: string | null
}

/** 渲染进程确认最终听写文本是否被目标输入框消费。 */
export interface VoiceDictationTextDeliveryInput {
  sessionId: string
  delivered: boolean
}

/** 调整语音输入浮窗尺寸参数 */
export interface VoiceDictationResizeInput {
  height: number
}

/** 输出语音输入文本结果 */
export interface VoiceDictationCommitResult {
  mode: 'proma-input' | 'cursor' | 'clipboard'
  success: boolean
  message: string
}

/** 语音输入测试结果 */
export interface VoiceDictationTestResult {
  success: boolean
  message: string
}

/** 麦克风权限检查结果 */
export interface MicPermissionResult {
  status: 'granted' | 'denied' | 'not-determined' | 'unsupported'
  platform: NodeJS.Platform
}

/**
 * 用户自定义快捷键覆盖（持久化到 settings.json）
 *
 * 字段三态语义：
 * - `undefined`（字段缺失）→ 使用默认快捷键
 * - 非空字符串 → 使用该自定义 accelerator
 * - `null` → 用户已主动禁用此平台的快捷键，不注册任何监听
 */
export interface ShortcutOverrides {
  [shortcutId: string]: {
    mac?: string | null
    win?: string | null
  }
}

/** 主题模式 */
export type ThemeMode = 'light' | 'dark' | 'system' | 'special'

/** 所有合法的特殊风格值（白名单，新增主题时只需追加这里） */
export const THEME_STYLES = [
  'default',
  'ocean-light',
  'ocean-dark',
  'forest-light',
  'forest-dark',
  'slate-light',
  'slate-dark',
  'terminal-dark',
] as const

/** 特殊风格主题 */
export type ThemeStyle = (typeof THEME_STYLES)[number]

/** 默认主题模式 */
export const DEFAULT_THEME_MODE: ThemeMode = 'dark'

/** 默认特殊风格 */
export const DEFAULT_THEME_STYLE: ThemeStyle = 'default'

/** Markdown 预览字号档位 */
export type MarkdownFontSize = 'small' | 'medium' | 'large'

/** 默认 Markdown 字号档位 */
export const DEFAULT_MARKDOWN_FONT_SIZE: MarkdownFontSize = 'medium'

/**
 * 视觉助手挡位。
 *
 * - `off`：完全不参与，不注入工具、不接管 Read 图片。
 * - `auto`：仅在当前模型图片输入能力不是 `supported` 时注入视觉助手工具。
 * - `force`：不依赖当前模型能力，注入工具并接管 Read 的全部图片结果。
 */
export type VisionRelayMode = 'off' | 'auto' | 'force'

/**
 * 给无视觉输入能力的 Agent 使用的独立视觉模型路由。
 * 仅保存用户已有渠道和模型的 ID，凭据继续由渠道加密存储管理。
 */
export interface VisionRelaySettings {
  /** 有效挡位；旧配置的 `enabled: true` 迁移为 `auto`，其余为 `off`。 */
  mode: VisionRelayMode
  channelId?: string
  modelId?: string
}

/** 可在通用设置中关闭的本地生产力工具；缺省保持开启以兼容已有用户。 */
export interface ProductivityToolsSettings {
  todosEnabled: boolean
  calendarEnabled: boolean
  obsidianEnabled: boolean
}

/**
 * Live Compact 四条线的取值模式。
 *
 * - `ratio`（缺省）：四条线按模型上下文窗口的比例换算，跟随窗口大小；
 * - `absolute`：四条线直接使用 token 数，与上游 dsh-live-compact 的默认值语义一致（不随窗口变化）；
 * - `origin`：上游 Origin 绝对值只读档，四条线固定为上游原值（20000 / 32000 / 48000 / 650000），
 *   设置页不提供编辑入口，只用于“完全复现上游行为”。
 */
export type LiveCompactLineMode = 'ratio' | 'absolute' | 'origin'

/**
 * Live Compact 压缩策略：
 * - `observation_masking`：L1 大工具结果定向瘦身（默认，保留全部对话骨架、最大化缓存命中率与保真度）
 * - `spine_cards`：按多轮段落提取 Spine 卡片（兼容上游行为，`lineMode: 'origin'` 强制使用）
 */
export type LiveCompactStrategy = 'observation_masking' | 'spine_cards'

/**
 * 比例模式下四条线的窗口占比（0..1）。
 *
 * - `trigger`：起切线（上游 MIN_TOKENS 的 Proma 化），上下文低于它整个 turn 直接返回，缺省 0.5；
 * - `keepRound`：收尾线（上游 KEEP_ROUND_TOKENS 的 Proma 化），只是 drain 的收尾停止水位
 *   （压到这个量就停）；最新三轮由 `KEEP_ROUNDS` 恒定保留，不受这条线限制，缺省 0.35；
 * - `urgent`：紧急线（上游硬编码 URGENT_TOKENS 的 Proma 化），本地与云端转入主动收尾
 *   （强制 drain）的门槛，缺省 0.75；
 * - `bigGate`：停手线（上游 BIG_GATE 的 Proma 化），总量到这里即完全让位给官方压缩，缺省 0.9。
 *
 * 组内必须满足 `keepRound ≤ trigger < urgent < bigGate`，否则整组回落缺省。
 */
export interface LiveCompactLineRatios {
  trigger: number
  keepRound: number
  urgent: number
  bigGate: number
}

/**
 * 绝对值模式下四条线的 token 数。
 *
 * 语义与比例模式逐项对应，只是不再乘窗口。缺省等于上游 Origin 值
 * （20000 / 32000 / 48000 / 650000），其中收尾线 32000 高于起切线 20000
 * 是上游既定顺序（drain 只在达到起切线后才可能发生），绝对值模式不把这种情况当非法。
 */
export interface LiveCompactLineAbsolute {
  triggerTokens: number
  keepRoundTokens: number
  urgentTokens: number
  bigGateTokens: number
}

/**
 * Live Compact 全局设置。
 *
 * 缺省关闭：只有显式打开后 Agent 会话才把长工具输出就地压成卡片（可经 spine_recall 取回原文）。
 * 本字段是**主闸**：关闭时硬停全部会话（即使会话 meta 上写了 liveCompact=true）；
 * 开启后每个会话默认启用，可经会话级 liveCompact=false 单独关闭。
 */
export interface LiveCompactSettings {
  /** 全局主闸；缺省 false。false 时无论会话设置如何都不生效，运行链路零变化。 */
  enabled: boolean
  /**
   * 当前轮保护开关；缺省 true。
   *
   * true 时刚结束的这一轮（末条消息与工具结果）与投影尾部永不被切；
   * 只有显式 false 才恢复上游“当前轮也可被切”的行为。
   */
  protectCurrentTurn?: boolean
  /**
   * 轮中小切开关；缺省 true。
   *
   * Spine 段落卡片模式下，完整工具步骤结束（带 toolResults 的 turn_end）时走受限单刀：
   * 保留最新三轮（含长读轮）、受步间隔/重写预算/缓存前缀门约束；轮末 turn_end 仍跑完整
   * 维护并重置预算。大结果瘦身模式沿用既有步骤级瘦身行为，不受本开关影响。
   */
  midTurn?: boolean
  /**
   * 入站大工具结果预归档开关（L0 层，灰度默认 false）。
   *
   * 仅在非 Origin 档位下生效；命中经济核门控时在 tool_result 钩子先把原文原子落盘到
   * recall sidecar，再把模型可见文本替换为结构化/诊断预览与分页回读提示。
   * 环境变量 SPINE_INGRESS_OFFLOAD=0 可作为急停开关强制关闭。
   */
  ingressOffload?: boolean
  /**
   * 费率感知 Cache ROI 与定价悬崖门控开关（L1 层）；缺省 true。
   *
   * 开启时 observation_masking 的批量掩码按模型缓存价差精算（热缓存 Ski-Rental 租金、
   * 物理刹车边际与定价悬崖动态紧急线）；关闭时回落固定后缀比例门控。
   * origin 档位强制视作 false；环境变量 SPINE_ECONOMICS_GATE=0 可作为急停开关。
   */
  economicsGate?: boolean
  /**
   * Penro Loop 预设（PORTING #69）；缺省 'latest'。
   *
   * - 'latest'：跟随最新默认策略（轻量模型自动 lambda=2）；
   * - 'paper-v1'：论文 v1 口径（lambda 固定 1）；
   * - 'experimental'：实验特性（暂只影响后续阶段折叠）。
   */
  penroPreset?: 'latest' | 'paper-v1' | 'experimental'
  /**
   * 折叠/压缩保守度覆盖；缺省 'auto'（按模型自动识别轻量模型 lambda=2）。
   * 'light' 或正数可强制保守度；仅影响经济学门控的 lambda，不改变四线阈值。
   */
  foldConservatism?: 'auto' | 'light' | number
  /**
   * 阶段折叠开关（P2，PORTING #70）；缺省 false（实验/灰度）。
   * 仅在 Penro 策略核可用且非 origin 档位生效；开启后请求前可注入临时 notice，
   * 模型单独调用 spine_recall(action=fold) 后于 turn_end 落 context_edit 摘要。
   */
  stageFold?: boolean
  /**
   * 追加只读路由保护（appendOnlyReasoningGuard）；缺省 'auto'。
   * auto 对签名 thinking / 加密 reasoning 或 Responses 新模型暂停阶段折叠；on 强制；off 关闭。
   */
  appendOnlyGuard?: 'auto' | 'on' | 'off'
  /**
   * 显示压缩事件开关；缺省 true。
   *
   * 纯渲染层开关，不影响切割行为本身：切割事件始终以 system 消息（spine_cut）发射并持久化，
   * 本开关只决定会话界面是否显示它们——true 时切割通知与原文召回（spine_recall）工具行都显示，
   * false 时两者都隐藏（含历史记录）。切换即时生效，无需重启会话。
   */
  showEvents?: boolean
  /**
   * 四条线的取值模式；缺省 'ratio'（按窗口比例）。
   *
   * `origin` 时设置里的 ratios/absolute 仍原样保留（切回自定义时不丢），但阈值一律取上游 Origin。
   */
  lineMode?: LiveCompactLineMode
  /** 压缩策略；缺省 'observation_masking'（'origin' 阈值档位下运行时强制走 'spine_cards'）。 */
  strategy?: LiveCompactStrategy
  /** 比例模式的四条线占比；缺失或组内顺序非法时整组回落 0.5 / 0.35 / 0.75 / 0.9。 */
  ratios?: LiveCompactLineRatios
  /** 绝对值模式的四条线 token 数；缺失或三段顺序非法时整组回落 20000 / 32000 / 48000 / 650000。 */
  absolute?: LiveCompactLineAbsolute
}

/**
 * Live Compact 设置补丁。
 *
 * 用于 `updateSettings` 的部分更新：省略的字段保留主进程已落盘的现值，
 * 因此保存某一块设置时不必回传页面加载时的其它字段（例如全局主闸 `enabled`），
 * 也就不会用旧值覆盖其它窗口刚改过的开关。
 */
export type LiveCompactSettingsPatch = Partial<LiveCompactSettings>

/**
 * 应用设置补丁。
 *
 * 与 `Partial<AppSettings>` 的唯一区别是 `liveCompact` 收窄为补丁类型：
 * 其余顶层字段本来就是省略即保留现值，而 Live Compact 之前要求整组回传。
 */
export type AppSettingsPatch = Omit<Partial<AppSettings>, 'liveCompact'> & {
  liveCompact?: LiveCompactSettingsPatch
}

export const DEFAULT_PRODUCTIVITY_TOOLS_SETTINGS: ProductivityToolsSettings = {
  todosEnabled: true,
  calendarEnabled: true,
  obsidianEnabled: true,
}

/** 容错读取旧配置与手写 settings.json，未知或缺失字段默认开启。 */
export function normalizeProductivityToolsSettings(input: unknown): ProductivityToolsSettings {
  const raw = input && typeof input === 'object' ? input as Partial<ProductivityToolsSettings> : {}
  return {
    todosEnabled: typeof raw.todosEnabled === 'boolean' ? raw.todosEnabled : true,
    calendarEnabled: typeof raw.calendarEnabled === 'boolean' ? raw.calendarEnabled : true,
    obsidianEnabled: typeof raw.obsidianEnabled === 'boolean' ? raw.obsidianEnabled : true,
  }
}

/** 容错读取全局禁用的用户级 Skill slug 名单；缺省为空（全部启用）。 */
export function normalizeDisabledUserSkillSlugs(input: unknown): string[] {
  if (!Array.isArray(input)) return []
  const slugs = input.filter((slug): slug is string => typeof slug === 'string' && slug.trim().length > 0)
  return [...new Set(slugs.map((slug) => slug.trim()))]
}

/** 提升此版本可要求用户重新确认更新后的受管浏览器风险告知。 */
export const BROWSER_RISK_DISCLAIMER_VERSION = 1

/** 应用设置 */
export interface AppSettings {
  /** 主题模式 */
  themeMode: ThemeMode
  /** 特殊风格主题 */
  themeStyle?: ThemeStyle
  /** Agent 默认渠道 ID（由当前 Agent Core 解释） — 当前选中的渠道 */
  agentChannelId?: string
  /** Agent 默认模型 ID */
  agentModelId?: string
  /** Agent 当前工作区 ID */
  agentWorkspaceId?: string
  /** Windows 上用户最近一次明确选择的 Agent 终端 Shell；未设置时使用系统默认。 */
  lastWindowsTerminalProfile?: TerminalProfile
  /** Windows 上 Agent Bash 工具的运行环境；默认自动使用内置 flash-sh，不可用时回退到 Git Bash / WSL。 */
  windowsShellPreference?: WindowsShellPreference
  /** 侧栏「自动任务」合成项目组在项目列表中的位置索引（默认 0 = 最靠前；可拖拽调整） */
  agentAutomationGroupOrder?: number
  /** 是否已完成 Onboarding 流程 */
  onboardingCompleted?: boolean
  /** 已完成的 Onboarding 版本；低于当前版本时会再次展示引导。 */
  onboardingVersion?: number
  /** 是否跳过了环境检测 */
  environmentCheckSkipped?: boolean
  /** 最后一次环境检测结果（缓存） */
  lastEnvironmentCheck?: EnvironmentCheckResult
  /** 是否启用桌面通知 */
  notificationsEnabled?: boolean
  /** 是否启用通知提示音（阻塞 Hook 触发时播放） */
  notificationSoundEnabled?: boolean
  /** 各场景通知音选择 */
  notificationSounds?: NotificationSoundSettings
  /** 标签页持久化状态（重启恢复） */
  tabState?: PersistedTabSettings
  /** Agent 思考模式 */
  agentThinking?: ThinkingConfig
  /** Agent 推理深度 */
  agentEffort?: AgentEffort
  /** OpenAI 新会话默认思考深度 */
  defaultOpenAIThinkingLevel?: AgentThinkingLevel
  /** Agent 最大预算（美元/次） */
  agentMaxBudgetUsd?: number
  /** Agent 最大轮次（0 或 undefined = SDK 默认） */
  agentMaxTurns?: number
  /** 自动归档天数（0 = 禁用，默认 7） */
  archiveAfterDays?: number
  /** 发送消息快捷键模式：true = Cmd/Ctrl+Enter 发送，false(默认) = Enter 发送 */
  sendWithCmdEnter?: boolean
  /** 用户自定义快捷键覆盖 */
  shortcutOverrides?: ShortcutOverrides
  /** 左侧会话列表悬浮预览迷你地图（默认 false，需手动开启） */
  sessionHoverPreviewEnabled?: boolean
  /** 粘贴超过阈值的长文本时是否自动转为附件（默认 false） */
  longTextPasteAsAttachmentEnabled?: boolean
  /** 输入框是否渲染 Markdown 富文本格式（默认 false，关闭后为纯文本模式，仍保留 Mention 引用） */
  richTextRenderingEnabled?: boolean
  /** Markdown 预览字号档位（默认 'medium'，对应 15px） */
  markdownFontSize?: MarkdownFontSize
  /** 应用图标变体 ID（dock + window icon），'default' 或 logo 变体 id */
  appIconVariant?: string
  /** 语音输入设置（Access Token 以加密态存储，由专用服务解密后返回渲染进程） */
  voiceDictation?: VoiceDictationPersistedSettings
  /** 飞书 Session 镜像设置：每个 Proma Session 可创建一个仅包含用户与指定 Bot 的飞书群 */
  feishuSessionMirror?: FeishuSessionMirrorSettings
  /** 无视觉输入能力 Agent 的视觉助手路由 */
  visionRelay?: VisionRelaySettings
  /** Live Compact 全局主闸（关闭即硬停全部会话）；缺省关闭。 */
  liveCompact?: LiveCompactSettings
  /** 已确认的受管浏览器风险告知版本；低于当前版本时首次使用会再次要求确认。 */
  browserRiskDisclaimerVersion?: number
  /** Todo、日程与 Obsidian 的可见性和 Agent 工具注入开关，默认全部开启。 */
  productivityTools: ProductivityToolsSettings
  /**
   * 全局禁用的用户级 Skills（~/.AGENTS/skills）slug 名单，跨工作区生效。
   * 只影响 Agent 运行时的 Skill 注入，不改动用户目录磁盘内容。
   */
  disabledUserSkillSlugs: string[]
  /** 启动时自动清理临时文件（proma-preview、proma-installers），默认 true */
  autoCleanupTempOnStart?: boolean
  /** 自动清理 N 天前已归档会话的 SDK 数据（0 = 禁用，默认 0） */
  autoCleanupArchivedDays?: number
  /** 过期孤儿数据的天数阈值（0=即时，7 / 30 / 90，缺省 30） */
  orphanCleanupDays?: number
  /** 启动时自动清理过期孤儿数据，默认关闭 */
  autoCleanupOrphansOnStart?: boolean
  /**
   * Agent 代创建 git commit / PR 时是否附加 Proma 推广标识。
   * 默认 true：commit trailer `Made-with: Proma`，PR body 末尾含 https://proma.cool 与 https://github.com/proma-ai/Proma。
   * 关闭后不注入任何 Proma 归因，并覆盖 Claude SDK 默认 Co-Authored-By。
   */
  gitAttributionEnabled?: boolean
  /** 主窗口状态（大小、位置、是否最大化） */
  mainWindowState?: MainWindowState
}

/** 当前发布的 Onboarding 内容版本。提升该值可让所有用户重新完成新版引导。 */
export const CURRENT_ONBOARDING_VERSION = 2

/** 仅当用户完成过当前版本的引导时，才不再展示 Onboarding。 */
export function hasCompletedCurrentOnboarding(
  settings: Pick<AppSettings, 'onboardingCompleted' | 'onboardingVersion'>,
): boolean {
  return settings.onboardingCompleted === true
    && (settings.onboardingVersion ?? 0) >= CURRENT_ONBOARDING_VERSION
}

/** 主窗口大小、位置和最大化状态 */
export interface MainWindowState {
  width: number
  height: number
  x: number
  y: number
  isMaximized: boolean
}

/** 持久化的标签页状态 */
export interface PersistedTabSettings {
  tabs: import('../renderer/atoms/tab-atoms').TabItem[]
  activeTabId: string | null
}

/** 设置 IPC 通道 */
export const SETTINGS_IPC_CHANNELS = {
  GET: 'settings:get',
  UPDATE: 'settings:update',
  UPDATE_SYNC: 'settings:update-sync',
  GET_SYSTEM_THEME: 'settings:get-system-theme',
  ON_SYSTEM_THEME_CHANGED: 'settings:system-theme-changed',
  /** 用户手动切换主题时广播给所有窗口 */
  ON_THEME_SETTINGS_CHANGED: 'settings:theme-settings-changed',
} as const

/** 应用图标 IPC 通道 */
export const APP_ICON_IPC_CHANNELS = {
  /** 设置应用图标（variant ID） */
  SET: 'app-icon:set',
} as const

/** Dock/Launcher 角标 IPC 通道 */
export const DOCK_BADGE_IPC_CHANNELS = {
  /** 设置系统应用角标数量 */
  SET_COUNT: 'dock-badge:set-count',
} as const

/** 快速任务窗口 IPC 通道 */
export const QUICK_TASK_IPC_CHANNELS = {
  /** 提交快速任务（渲染进程 → 主进程） */
  SUBMIT: 'quick-task:submit',
  /** 隐藏快速任务窗口 */
  HIDE: 'quick-task:hide',
  /** 通知渲染进程聚焦输入框 */
  FOCUS: 'quick-task:focus',
  /** 重新注册全局快捷键（设置变更后） */
  REREGISTER_GLOBAL_SHORTCUTS: 'quick-task:reregister-global-shortcuts',
  /** 查询当前已成功注册的全局快捷键 */
  GET_GLOBAL_SHORTCUT_REGISTRATION_STATUS: 'quick-task:get-global-shortcut-registration-status',
} as const

/** 语音输入 IPC 通道 */
export const VOICE_DICTATION_IPC_CHANNELS = {
  /** 获取语音输入设置 */
  GET_SETTINGS: 'voice-dictation:get-settings',
  /** 更新语音输入设置 */
  UPDATE_SETTINGS: 'voice-dictation:update-settings',
  /** 测试豆包 ASR 连接 */
  TEST_CONNECTION: 'voice-dictation:test-connection',
  /** 唤起或停止语音输入浮窗 */
  TOGGLE: 'voice-dictation:toggle',
  /** 开始语音输入会话 */
  START: 'voice-dictation:start',
  /** 发送音频分片 */
  SEND_AUDIO: 'voice-dictation:send-audio',
  /** 停止语音输入会话 */
  STOP: 'voice-dictation:stop',
  /** 取消语音输入会话 */
  CANCEL: 'voice-dictation:cancel',
  /** 同步 Proma 输入框中的临时识别文本 */
  PREVIEW: 'voice-dictation:preview',
  /** 输出最终文本 */
  COMMIT: 'voice-dictation:commit',
  /** 隐藏语音输入窗口 */
  HIDE: 'voice-dictation:hide',
  /** 调整语音输入窗口高度 */
  RESIZE: 'voice-dictation:resize',
  /** 窗口显示后通知渲染进程开始 */
  SHOWN: 'voice-dictation:shown',
  /** 全局快捷键请求当前录音停止 */
  TOGGLE_STOP: 'voice-dictation:toggle-stop',
  /** 转写文本事件 */
  TRANSCRIPT: 'voice-dictation:transcript',
  /** 状态事件 */
  STATE: 'voice-dictation:state',
  /** 外部应用听写状态条事件 */
  INDICATOR_STATE: 'voice-dictation:indicator-state',
  /** 主窗口上报麦克风音量，用于外部应用状态条。 */
  REPORT_VOLUME: 'voice-dictation:report-volume',
  /** 主窗口上报实时转写，用于外部应用状态条。 */
  REPORT_TRANSCRIPT: 'voice-dictation:report-transcript',
  /** 主窗口插入文本 */
  INSERT_TEXT: 'voice-dictation:insert-text',
  /** 主窗口确认最终文本是否已被输入目标消费。 */
  ACK_INSERT_TEXT: 'voice-dictation:ack-insert-text',
  /** 主窗口更新临时组合文本 */
  PREVIEW_TEXT: 'voice-dictation:preview-text',
  /** 主窗口撤销临时组合文本 */
  CLEAR_PREVIEW_TEXT: 'voice-dictation:clear-preview-text',
  /** 检查麦克风权限状态 */
  CHECK_MIC_PERMISSION: 'voice-dictation:check-mic-permission',
  /** 请求麦克风权限 */
  REQUEST_MIC_PERMISSION: 'voice-dictation:request-mic-permission',
} as const

/** 快速任务提交输入 */
export interface QuickTaskSubmitInput {
  /** 任务文本内容 */
  text: string
  /** 目标模式（仅 Agent 一种入口） */
  mode: 'agent'
  /** 附件列表（base64 编码或本地路径引用） */
  files?: QuickTaskFile[]
}

/** 快速任务附件 */
export interface QuickTaskFile {
  filename: string
  mediaType: string
  base64?: string
  sourcePath?: string
  size: number
}

/** 主窗口接收的快速任务打开会话数据 */
export interface QuickTaskOpenSessionData {
  mode: 'agent'
  text: string
  files?: QuickTaskFile[]
}

/** 菜单栏打开 Agent 会话事件 */
export interface TrayOpenAgentSessionData {
  /** Agent 会话 ID */
  sessionId: string
  /** 标签页标题 */
  title: string
}

/** 菜单栏创建会话事件 */
export interface TrayCreateSessionData {
  /** 目标模式（仅 Agent 一种入口） */
  mode: 'agent'
}

/** 菜单栏 IPC 事件通道 */
export const TRAY_IPC_CHANNELS = {
  /** 打开已有 Agent 会话 */
  OPEN_AGENT_SESSION: 'tray:open-agent-session',
  /** 创建新会话 */
  CREATE_SESSION: 'tray:create-session',
} as const

/** 存储管理 IPC 通道 */
export const STORAGE_IPC_CHANNELS = {
  /** 计算各目录存储统计 */
  GET_STATS: 'storage:get-stats',
  /** 仅清理临时文件（启动时/快速清理） */
  CLEANUP_TEMP: 'storage:cleanup-temp',
  /** 扫描过期孤儿数据（仅预览，不删除） */
  SCAN_ORPHANS: 'storage:scan-orphans',
  /** 删除已预览并确认的过期孤儿数据 */
  CLEANUP_ORPHANS: 'storage:cleanup-orphans',
} as const

/** 数据目录管理 IPC 通道 */
export const DATA_ROOT_IPC_CHANNELS = {
  /** 读取当前/默认数据根与运行中会话数 */
  GET_INFO: 'data-root:get-info',
  /** 迁移前检查目标目录 */
  PREFLIGHT: 'data-root:preflight',
  /** 执行数据根迁移（复制 → 校验 → 写指针） */
  MIGRATE: 'data-root:migrate',
  /** 删除默认数据根下的旧数据（仅迁移后可用） */
  DELETE_OLD: 'data-root:delete-old',
  /** 删除指针文件，回滚到默认数据根 */
  ROLLBACK: 'data-root:rollback',
  /** 重启应用使迁移生效 */
  RESTART: 'data-root:restart',
  /** 选择目标目录 */
  SELECT_DIR: 'data-root:select-dir',
  /** 迁移进度事件（主进程 → 渲染进程） */
  PROGRESS: 'data-root:progress',
} as const

/** 清理结果：临时文件、孤儿数据、归档数据共用 */
export interface StorageCleanupResult {
  freedBytes: number
  deletedCount: number
  errors: string[]
}

/** 兼容命名：孤儿/归档清理仍返回同一结构。 */
export type CleanupResult = StorageCleanupResult

/** 孤儿数据类目 */
export type OrphanCategoryKey =
  | 'agent-sessions'
  | 'sdk-artifacts'
  | 'spine-sidecars'
  | 'session-attachments'
  | 'orphan-workspaces'
  | 'legacy-sdk'

/** 单条孤儿数据明细 */
export interface OrphanEntry {
  /** 绝对路径 */
  path: string
  sizeBytes: number
  /** 最后修改时间（目录取递归最大 mtime），Unix 毫秒 */
  lastModified: number
}

/** 单个孤儿类目的预览 */
export interface OrphanCategoryPreview {
  key: OrphanCategoryKey
  label: string
  count: number
  sizeBytes: number
  /** 是否可以清理删除；false 表示引用关系无法确认，仅预览 */
  deletable: boolean
  /** 每类最多 200 条明细 */
  entries: OrphanEntry[]
  totalEntries: number
}

/** 孤儿扫描结果 */
export interface OrphanScanResult {
  days: number
  categories: OrphanCategoryPreview[]
  totalCount: number
  totalSizeBytes: number
  scannedAt: number
}

/** 数据根信息 */
export interface DataRootInfo {
  /** 当前生效的数据根 */
  currentRoot: string
  /** 默认数据根（~/.proma 或 ~/.proma-dev） */
  defaultRoot: string
  /** 是否已迁移到自定义位置 */
  isCustom: boolean
  /** 迁移时间（ISO 8601），仅 isCustom 时存在 */
  migratedAt?: string
  /** 默认数据根下是否仍有旧数据 */
  oldDataPresent: boolean
  /** 旧数据大小（字节，排除指针文件） */
  oldDataSizeBytes?: number
  /** 运行中 Agent 会话数；> 0 时禁止迁移/删除/回滚 */
  runningSessions: number
}

/** 迁移前的目标目录检查结果 */
export interface DataMigrationPreflightResult {
  ok: boolean
  /** 不可迁移的原因（ok=false 时给出） */
  reason?: string
  sourceSizeBytes: number
  sourceFileCount: number
  /** 目标所在磁盘剩余空间；无法探测时为 0 */
  targetFreeBytes: number
}

/** 兼容命名 */
export type PreflightResult = DataMigrationPreflightResult

/** 迁移进度阶段 */
export type DataMigrationPhase = 'scan' | 'copy' | 'verify' | 'done' | 'error'

/** 迁移进度事件载荷 */
export interface DataMigrationProgress {
  phase: DataMigrationPhase
  copiedFiles: number
  totalFiles: number
  copiedBytes: number
  totalBytes: number
  message?: string
}

/** 迁移结果 */
export interface DataMigrationResult {
  success: boolean
  error?: string
  copiedFiles: number
  copiedBytes: number
}

/** 兼容命名 */
export type MigrationResult = DataMigrationResult

/** 回滚结果 */
export interface DataRootRollbackResult {
  success: boolean
  error?: string
}
