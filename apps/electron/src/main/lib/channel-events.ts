/**
 * 渠道变更广播（主进程 → 渲染层）。
 *
 * 渠道数据通常由渲染层主动保存，保存后自己就能拿到新值。但后台流程会**绕过 IPC
 * 调用方**直接改写渠道配置：典型是千问额度凭据自动续期成功后由主进程写入新凭据。
 * 这条路径没有任何 invoke 可以回传结果，若不广播，渲染层的渠道缓存（channelsAtom）
 * 与额度徽标会一直停在续期前的状态，直到用户重新打开模型选择器。
 */

import { BrowserWindow } from 'electron'
import { CHANNEL_IPC_CHANNELS } from '@proma/shared'

/** 通知所有窗口某个渠道已变更；参数为渠道 ID，便于渲染层只刷新受影响的展示。 */
export function broadcastChannelChanged(channelId: string): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(CHANNEL_IPC_CHANNELS.CHANGED, channelId)
  }
}
