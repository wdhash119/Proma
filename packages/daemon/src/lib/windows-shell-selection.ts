import type {
  ShellEnvironmentStatus,
  WindowsShellKind,
  WindowsShellPreference,
} from '@proma/shared'

/** 检测结果快照；老缓存或局部测试可以只提供部分字段。 */
type WindowsShellSnapshot = Partial<
  Pick<ShellEnvironmentStatus, 'flashSh' | 'gitBash' | 'wsl'>
>

/**
 * 每种偏好对应的解析顺序。
 *
 * auto / flash-sh 使用新的默认链（内置 flash-sh 优先）；
 * 显式 git-bash / wsl 保留旧的优先顺序，避免已有用户偏好被静默改变。
 */
const SHELL_FALLBACK_ORDER: Record<WindowsShellPreference, readonly WindowsShellKind[]> = {
  auto: ['flash-sh', 'git-bash', 'wsl'],
  'flash-sh': ['flash-sh', 'git-bash', 'wsl'],
  'git-bash': ['git-bash', 'wsl', 'flash-sh'],
  wsl: ['wsl', 'git-bash', 'flash-sh'],
}

/** 判断某个 Shell 在当前检测结果里是否真正可用。 */
export function isWindowsShellAvailable(
  shellStatus: WindowsShellSnapshot | null | undefined,
  kind: WindowsShellKind,
): boolean {
  if (kind === 'flash-sh') {
    return Boolean(shellStatus?.flashSh?.available && shellStatus.flashSh.path)
  }
  if (kind === 'git-bash') {
    return Boolean(shellStatus?.gitBash?.available && shellStatus.gitBash.path)
  }
  return Boolean(shellStatus?.wsl?.available)
}

/**
 * 解析 Windows Agent Shell。
 *
 * 默认策略优先内置 flash-sh；用户显式选择 Git Bash / WSL 时优先尊重该选择，
 * 首选不可用时按偏好对应的回退链降级，最终仍不可用则返回 null。
 */
export function selectWindowsShell(
  shellStatus: WindowsShellSnapshot | null | undefined,
  preference: WindowsShellPreference = 'auto',
): WindowsShellKind | null {
  const order = SHELL_FALLBACK_ORDER[preference] ?? SHELL_FALLBACK_ORDER.auto
  return order.find((kind) => isWindowsShellAvailable(shellStatus, kind)) ?? null
}
