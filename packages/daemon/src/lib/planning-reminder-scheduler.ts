/**
 * 本地任务/日程提醒调度器。
 *
 * 已解耦 Electron 直接依赖：通知通过 `@proma/host-platform` 的 `notifications` 服务发送，
 * 点击聚焦窗口行为由宿主层（如 Electron 主进程）通过可选回调注入。
 * 每条提醒在首次到期及每次推迟重新到期时各通知一次；未确认的提醒会由渲染进程从 SQLite 恢复为固定通知条。
 */

import { tryGetHostPlatform } from '@proma/host-platform'
import { claimDuePlanningReminders } from './planning-manager'
import { getSettings } from './settings-service'
import { broadcastPlanningChanged, broadcastPlanningRemindersDue } from './planning-events'
import type { ActivePlanningReminder } from '@proma/shared'

const POLL_INTERVAL_MS = 30_000
let timer: ReturnType<typeof setInterval> | null = null
let checking = false
let notificationClickHandler: (() => void) | undefined

export interface PlanningReminderSchedulerOptions {
  /** 用户点击系统通知时的宿主回调（例如 Electron 唤起主窗口） */
  onNotificationClick?: () => void
}

/** 原生通知经 HostPlatform 发送，窗口隐藏或未聚焦时不依赖渲染进程的 Web Notification。 */
function showPlanningSystemNotification(reminder: ActivePlanningReminder): void {
  const notifications = tryGetHostPlatform()?.notifications
  if (!getSettings().notificationsEnabled || !notifications?.isSupported()) return

  notifications.show({
    title: reminder.targetType === 'todo' ? 'Todo 提醒' : '日程提醒',
    body: reminder.targetTitle,
    silent: true,
    onClick: notificationClickHandler,
  })
}

function checkDueReminders(): void {
  if (checking) return
  checking = true
  try {
    const reminders = claimDuePlanningReminders()
    if (reminders.length > 0) {
      for (const reminder of reminders) showPlanningSystemNotification(reminder)
      broadcastPlanningRemindersDue(reminders)
      broadcastPlanningChanged(['reminders'])
    }
  } catch (error) {
    console.error('[任务/日程] 检查提醒失败:', error)
  } finally {
    checking = false
  }
}

export function startPlanningReminderScheduler(options?: PlanningReminderSchedulerOptions): void {
  if (options?.onNotificationClick) {
    notificationClickHandler = options.onNotificationClick
  }
  if (timer) return
  checkDueReminders()
  timer = setInterval(checkDueReminders, POLL_INTERVAL_MS)
}

export function stopPlanningReminderScheduler(): void {
  if (!timer) return
  clearInterval(timer)
  timer = null
  notificationClickHandler = undefined
}
