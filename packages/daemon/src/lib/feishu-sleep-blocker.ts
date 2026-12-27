import { isHostSleepBlockerStarted, startHostSleepBlocker, stopHostSleepBlocker } from './host-power'
import type { AppSettings } from '@proma/shared'
import { FeishuSyncSleepBlocker } from './feishu/sleep-blocker'
import type { SleepBlockerAdapter, SleepBlockerType } from './feishu/sleep-blocker'

const hostSleepBlocker: SleepBlockerAdapter = {
  start: (type: SleepBlockerType): number => startHostSleepBlocker(type),
  stop: (id: number): void => {
    stopHostSleepBlocker(id)
  },
  isStarted: (id: number): boolean => isHostSleepBlockerStarted(id),
}

const blocker = new FeishuSyncSleepBlocker(hostSleepBlocker)

export function syncFeishuSyncSleepBlocker(settings: Pick<AppSettings, 'feishuSessionMirror'>): void {
  try {
    blocker.sync(settings)
  } catch (error) {
    console.error('[飞书防休眠] 同步状态失败:', error)
  }
}

export function stopFeishuSyncSleepBlocker(): void {
  try {
    blocker.stop()
  } catch (error) {
    console.error('[飞书防休眠] 关闭失败:', error)
  }
}
