/**
 * SettingsPanel - 设置面板
 *
 * 在应用主工作区中展示左侧导航和右侧 ScrollArea 内容区域。
 * 使用 Jotai atom 管理当前标签页状态，保持已有设置项与分组顺序。
 */

import * as React from "react";
import { useAtom, useAtomValue } from "jotai";
import { cn } from "@/lib/utils";
import { detectIsWindows } from "@/lib/platform";
import { getWindowTitlebarDragInsetStyle } from "@/lib/window-titlebar-layout";
import {
  Settings,
  Radio,
  Eye,
  Palette,
  Info,
  Globe,
  Bot,
  GraduationCap,
  ArrowLeft,
  Keyboard,
  Mic,
  Database,
  Brain,
  Monitor,
  Layers,
  Search,
} from "lucide-react";
import { ScrollArea } from "@/components/ui/scroll-area";
import { ShortcutKeycaps } from "@/components/shortcuts/ShortcutKeycaps";
import {
  settingsTabAtom,
  channelFormDirtyAtom,
  memoryPageDirtyAtom,
  settingsCloseRequestedAtom,
  settingsPendingSessionNavigationAtom,
  normalizeSettingsTab,
  type SettingsSessionNavigation,
} from "@/atoms/settings-tab";
import type { SettingsTab } from "@/atoms/settings-tab";
import { hasUpdateAtom } from "@/atoms/updater";
import { hasEnvironmentIssuesAtom } from "@/atoms/environment";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { lazyNamed } from "@/components/lazy/LazyPanel";
import { useOpenSession } from '@/hooks/useOpenSession'
import { useComputerUseUpdateStatus } from '@/hooks/useComputerUseUpdateStatus'

// 各设置页分别在对应 tab 激活时按需加载；保留组件常量名便于源码契约测试。
const ChannelSettings = lazyNamed(() => import('./ChannelSettings'), 'ChannelSettings')
const ComputerUseSettings = lazyNamed(() => import('./ComputerUseSettings'), 'ComputerUseSettings')
const LiveCompactSettings = lazyNamed(() => import('./LiveCompactSettings'), 'LiveCompactSettings')
const VisionRelaySettings = lazyNamed(() => import('./VisionRelaySettings'), 'VisionRelaySettings')
const GeneralSettings = lazyNamed(() => import('./GeneralSettings'), 'GeneralSettings')
const ProxySettings = lazyNamed(() => import('./ProxySettings'), 'ProxySettings')
const AppearanceSettings = lazyNamed(() => import('./AppearanceSettings'), 'AppearanceSettings')
const AboutSettings = lazyNamed(() => import('./AboutSettings'), 'AboutSettings')
const PersonaSettings = lazyNamed(() => import('./PersonaSettings'), 'PersonaSettings')
const BotHubSettings = lazyNamed(() => import('./BotHubSettings'), 'BotHubSettings')
const ShortcutSettings = lazyNamed(() => import('./ShortcutSettings'), 'ShortcutSettings')
const VoiceInputSettings = lazyNamed(() => import('./VoiceInputSettings'), 'VoiceInputSettings')
const SearchSettings = lazyNamed(() => import('./SearchSettings'), 'SearchSettings')
const DataManagementSettings = lazyNamed(() => import('./DataManagementSettings'), 'DataManagementSettings')
const OnboardingSettings = lazyNamed(() => import('./OnboardingSettings'), 'OnboardingSettings')
const MemorySettings = lazyNamed(() => import('./MemorySettings'), 'MemorySettings')

/** 导航悬停/聚焦时预取对应设置页 chunk（失败时忽略，等真实渲染再进 Suspense 错误边界）。 */
const TAB_PRELOADERS: Partial<Record<SettingsTab, () => Promise<unknown>>> = {
  general: () => import('./GeneralSettings'),
  channels: () => import('./ChannelSettings'),
  'computer-use': () => import('./ComputerUseSettings'),
  'live-compact': () => import('./LiveCompactSettings'),
  'vision-relay': () => import('./VisionRelaySettings'),
  personas: () => import('./PersonaSettings'),
  memory: () => import('./MemorySettings'),
  proxy: () => import('./ProxySettings'),
  appearance: () => import('./AppearanceSettings'),
  about: () => import('./AboutSettings'),
  bots: () => import('./BotHubSettings'),
  shortcuts: () => import('./ShortcutSettings'),
  'voice-input': () => import('./VoiceInputSettings'),
  search: () => import('./SearchSettings'),
  storage: () => import('./DataManagementSettings'),
  onboarding: () => import('./OnboardingSettings'),
}

function preloadSettingsTab(tab: SettingsTab): void {
  void TAB_PRELOADERS[tab]?.().catch(() => undefined)
}

/** 设置 Tab 定义 */
interface TabItem {
  id: SettingsTab;
  label: string;
  icon: React.ReactNode;
}

/** Computer Use 独立标签页：安装状态、更新入口与 Agent 配置会话 */
const COMPUTER_USE_TAB: TabItem = {
  id: "computer-use",
  label: "Computer Use",
  icon: <Monitor size={16} />,
};

/** Live Compact 独立标签页：全局主闸、上游同步与版本回退 */
const LIVE_COMPACT_TAB: TabItem = {
  id: "live-compact",
  label: "Live Compact",
  icon: <Layers size={16} />,
};

/** 基础 Tabs（所有模式都有） */
const BASE_TABS: TabItem[] = [
  { id: "general", label: "通用设置", icon: <Settings size={16} /> },
  { id: "channels", label: "模型配置", icon: <Radio size={16} /> },
  COMPUTER_USE_TAB,
  LIVE_COMPACT_TAB,
  { id: "vision-relay", label: "视觉助手", icon: <Eye size={16} /> },
  { id: "personas", label: "人设管理", icon: <Bot size={16} /> },
  { id: "memory", label: "记忆管理", icon: <Brain size={16} /> },
  { id: "proxy", label: "代理设置", icon: <Globe size={16} /> },
];

const BOTS_TAB: TabItem = {
  id: "bots",
  label: "远程连接",
  icon: <Bot size={16} />,
};
const SHORTCUTS_TAB: TabItem = {
  id: "shortcuts",
  label: "快捷键管理",
  icon: <Keyboard size={16} />,
};
const ONBOARDING_TAB: TabItem = {
  id: "onboarding",
  label: "Proma 新手引导",
  icon: <GraduationCap size={16} />,
};
const VOICE_INPUT_TAB: TabItem = {
  id: "voice-input",
  label: "语音输入",
  icon: <Mic size={16} />,
};
/** 联网搜索设置：多引擎、密钥、代理策略与连通性诊断 */
const SEARCH_TAB: TabItem = {
  id: "search",
  label: "联网搜索",
  icon: <Search size={16} />,
};
/** 尾部 Tabs */
const TAIL_TABS: TabItem[] = [
  { id: "storage", label: "数据管理", icon: <Database size={16} /> },
  { id: "appearance", label: "外观设置", icon: <Palette size={16} /> },
  ONBOARDING_TAB,
  { id: "about", label: "关于/更新", icon: <Info size={16} /> },
];

/** 根据标签页 id 渲染对应内容 */
function renderTabContent(tab: SettingsTab): React.ReactElement {
  switch (tab) {
    case "general":
      return <GeneralSettings />;
    case "channels":
      return <ChannelSettings />;
    case "computer-use":
      return <ComputerUseSettings />;
    case "live-compact":
      return <LiveCompactSettings />;
    case "vision-relay":
      return <VisionRelaySettings />;
    case "personas":
      return <PersonaSettings />;
    case "memory":
      return <MemorySettings />
    case "proxy":
      return <ProxySettings />;
    case "appearance":
      return <AppearanceSettings />;
    case "about":
      return <AboutSettings />;
    case "bots":
      return <BotHubSettings />;
    case "shortcuts":
      return <ShortcutSettings />;
    case "voice-input":
      return <VoiceInputSettings />;
    case "search":
      return <SearchSettings />;
    case "storage":
      return <DataManagementSettings />;
    case "onboarding":
      return <OnboardingSettings />;
    default:
      return <GeneralSettings />;
  }
}

interface SettingsPanelProps {
  onClose?: () => void;
}

export function SettingsPanel({
  onClose,
}: SettingsPanelProps): React.ReactElement {
  const isWindows = React.useMemo(() => detectIsWindows(), [])
  const [storedTab, setActiveTab] = useAtom(settingsTabAtom);
  // 已移除的标签页（历史 Chat）或热更新后的残留值回退默认页，避免设置面板空白。
  const activeTab = React.useMemo(() => normalizeSettingsTab(storedTab), [storedTab]);
  React.useEffect(() => {
    if (storedTab !== activeTab) setActiveTab(activeTab);
  }, [activeTab, setActiveTab, storedTab]);
  const channelFormDirty = useAtomValue(channelFormDirtyAtom);
  const memoryPageDirty = useAtomValue(memoryPageDirtyAtom);
  const [closeRequested, setCloseRequested] = useAtom(settingsCloseRequestedAtom);
  const [pendingSessionNavigation, setPendingSessionNavigation] = useAtom(settingsPendingSessionNavigationAtom);
  const hasUpdate = useAtomValue(hasUpdateAtom);
  const hasEnvironmentIssues = useAtomValue(hasEnvironmentIssuesAtom);
  const { status: computerUseUpdateStatus } = useComputerUseUpdateStatus();
  const hasComputerUseUpdate = computerUseUpdateStatus.status === "available";
  const openSession = useOpenSession()
  /** 统一的退出拦截对话框状态 */
  type PendingAction =
    | { type: 'tab'; tabId: SettingsTab }
    | { type: 'close' }
    | { type: 'session'; navigation: SettingsSessionNavigation }
    | null
  const [pendingAction, setPendingAction] = React.useState<PendingAction>(null)
  const showNavDialog = pendingAction !== null

  /** 执行待处理的操作 */
  const executePendingAction = (): void => {
    if (!pendingAction) return
    if (pendingAction.type === 'tab') {
      setActiveTab(pendingAction.tabId)
    } else if (pendingAction.type === 'session') {
      openSession(
        pendingAction.navigation.type,
        pendingAction.navigation.sessionId,
        pendingAction.navigation.title,
        {
          bypassSettingsGuard: true,
          onOpened: pendingAction.navigation.onOpened,
        },
      )
    } else {
      onClose?.()
    }
    setPendingAction(null)
  }

  /** 取消待处理的操作 */
  const cancelPendingAction = (): void => {
    setPendingAction(null)
  }

  /** 当前设置页是否有未保存内容；渠道表单与记忆正文各自维护 dirty 状态。 */
  const hasUnsavedSettingsForm =
    (activeTab === 'channels' && channelFormDirty) ||
    (activeTab === 'memory' && memoryPageDirty)

  /** 切换标签页时检测是否有未保存内容 */
  const handleTabChange = (tabId: SettingsTab): void => {
    if (tabId === activeTab) return
    if (hasUnsavedSettingsForm) {
      setPendingAction({ type: 'tab', tabId })
      return
    }
    setActiveTab(tabId)
  }

  /** 关闭设置面板时检测是否有未保存内容 */
  const handleClose = React.useCallback((): void => {
    if (hasUnsavedSettingsForm) {
      setPendingAction({ type: 'close' })
      return
    }
    onClose?.()
  }, [hasUnsavedSettingsForm, onClose])

  /** 按 ESC 退出设置面板：window 级监听确保焦点在设置面板内任何位置（含 body）都生效；
   *  Radix 弹层（Select 下拉/AlertDialog/Popover 等）处理 ESC 时会 preventDefault，
   *  此时交给弹层自行关闭，不退出设置。 */
  React.useEffect(() => {
    const handleWindowKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      if (e.defaultPrevented) return
      handleClose()
    }
    window.addEventListener('keydown', handleWindowKeyDown)
    return () => window.removeEventListener('keydown', handleWindowKeyDown)
  }, [handleClose])

  // 左侧会话点击在渠道表单或记忆管理页有未保存内容时，由 useOpenSession 暂存目标并交给此处确认。
  React.useEffect(() => {
    if (!pendingSessionNavigation) return
    setPendingAction({ type: 'session', navigation: pendingSessionNavigation })
    setPendingSessionNavigation(null)
  }, [pendingSessionNavigation, setPendingSessionNavigation])

  // Cmd+W 等外部关闭请求：弹出确认对话框
  React.useEffect(() => {
    if (closeRequested && hasUnsavedSettingsForm) {
      setPendingAction({ type: 'close' })
      setCloseRequested(false)
    }
  }, [closeRequested, hasUnsavedSettingsForm, setCloseRequested])

  // 通用设置导航；Agent Skills / MCP 独立在侧边栏能力中心管理。
  const tabs = React.useMemo(() => {
    return [
      ...BASE_TABS,
      VOICE_INPUT_TAB,
      SEARCH_TAB,
      BOTS_TAB,
      SHORTCUTS_TAB,
      ...TAIL_TABS,
    ];
  }, []);

  return (
    <div className="flex h-full min-h-0 flex-col bg-content-area text-foreground">
      <div className="relative h-[35px] flex-shrink-0 bg-[hsl(var(--sidebar-surface))]">
        <div
          aria-hidden="true"
          className="titlebar-drag-region pointer-events-none absolute inset-y-0 left-0"
          style={getWindowTitlebarDragInsetStyle(isWindows)}
        />
      </div>

      {/* 主体：左导航 + 右内容 */}
      <div className="flex flex-1 min-h-0">
        {/* 左侧 Tab 导航 */}
        <div className="flex h-full min-h-0 w-[277px] flex-shrink-0 flex-col border-r border-border/80 bg-[hsl(var(--sidebar-surface))] dark:border-border/70">
          <nav className="flex flex-1 flex-col gap-0.5 overflow-y-auto px-3 pt-5 scrollbar-thin">
            {tabs.map((tab) => (
              <button
                key={tab.id}
                onClick={() => handleTabChange(tab.id)}
                onPointerEnter={() => preloadSettingsTab(tab.id)}
                onFocus={() => preloadSettingsTab(tab.id)}
                className={cn(
                  "flex items-center gap-2 rounded-md px-3 py-2.5 text-sm transition-colors",
                  activeTab === tab.id
                    ? "bg-muted text-foreground font-medium"
                    : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                )}
              >
                {tab.icon}
                <span>{tab.label}</span>
                {tab.id === "about" && (hasUpdate || hasEnvironmentIssues) && (
                  <span className="w-2 h-2 rounded-full bg-red-500" />
                )}
                {tab.id === "computer-use" && hasComputerUseUpdate && (
                  <span
                    aria-label="Cua Driver 有更新"
                    role="img"
                    className="w-2 h-2 rounded-full bg-red-500"
                  />
                )}
              </button>
            ))}
          </nav>
          <div className="flex-shrink-0 p-3">
            <button
              onClick={handleClose}
              className="group flex w-full items-center gap-2 rounded-md px-3 py-2.5 text-sm text-muted-foreground transition-colors hover:bg-background/60 hover:text-foreground"
            >
              <ArrowLeft size={16} />
              <span>返回</span>
              <span aria-hidden="true" className="ml-auto inline-flex opacity-0 transition-opacity group-hover:opacity-100">
                <ShortcutKeycaps accelerator="Esc" />
              </span>
            </button>
          </div>
        </div>

        {/* 右侧内容区域 */}
        <ScrollArea className="min-w-0 flex-1 bg-content-area">
          <div className="mx-auto w-full max-w-[1080px] px-5 py-8 pb-12 sm:px-8">
            <React.Suspense fallback={<div className="min-h-[240px]" aria-busy="true" />}>
              {renderTabContent(activeTab)}
            </React.Suspense>
          </div>
        </ScrollArea>
      </div>

      {/* 退出拦截弹窗（侧边栏导航 / X 关闭 / Cmd+W） */}
      <AlertDialog open={showNavDialog} onOpenChange={(open) => { if (!open) cancelPendingAction() }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>放弃未保存的更改？</AlertDialogTitle>
            <AlertDialogDescription>
              {activeTab === 'memory'
                ? '记忆管理页有未保存的正文修改，确定要离开吗？'
                : '当前渠道配置尚未保存，确定要离开吗？'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={cancelPendingAction}>留在当前页</AlertDialogCancel>
            <AlertDialogAction onClick={executePendingAction}>放弃并离开</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
