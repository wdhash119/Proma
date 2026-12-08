/**
 * 管家中继 IPC 四层契约测试。
 *
 * 锁住：shared 通道常量、main handler 的 origin 校验、preload typed API、
 * renderer 弹窗的脱敏调用与 changed 刷新。防止功能只存在常量里没有接线。
 */

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const appRoot = join(import.meta.dir, '../../../..')

function readAppFile(relativePath: string): string {
  return readFileSync(join(appRoot, relativePath), 'utf8')
}

const ipcSource = readAppFile('src/main/ipc.ts')
const preloadSource = readAppFile('src/preload/index.ts')
const dialogSource = readAppFile('src/renderer/components/app-shell/StewardRelaysDialog.tsx')
const sidebarSource = readAppFile('src/renderer/components/app-shell/LeftSidebar.tsx')
const listenersSource = readAppFile('src/renderer/hooks/useGlobalAgentListeners.ts')

describe('智能会话中继 IPC main handler', () => {
  test('LIST / GET / CANCEL 都先校验来源会话属于已启用智能会话', () => {
    const listIndex = ipcSource.indexOf('STEWARD_RELAY_IPC_CHANNELS.LIST')
    const getIndex = ipcSource.indexOf('STEWARD_RELAY_IPC_CHANNELS.GET')
    const cancelIndex = ipcSource.indexOf('STEWARD_RELAY_IPC_CHANNELS.CANCEL')
    expect(listIndex).toBeGreaterThan(-1)
    expect(getIndex).toBeGreaterThan(-1)
    expect(cancelIndex).toBeGreaterThan(-1)

    const listBody = ipcSource.slice(listIndex, listIndex + 700)
    const getBody = ipcSource.slice(getIndex, getIndex + 700)
    const cancelBody = ipcSource.slice(cancelIndex, cancelIndex + 700)
    expect(listBody).toContain('assertStewardOriginSession(originSessionId)')
    expect(getBody).toContain('assertStewardOriginSession(originSessionId)')
    expect(cancelBody).toContain('assertStewardOriginSession(originSessionId)')
    // 必须使用主进程已校验的 origin.id，不能回传调用方原始字符串。
    expect(listBody).toContain('originSessionId: origin.id')
    expect(getBody).toContain('getStewardRelayDto(relayId, origin.id)')
    expect(cancelBody).toContain('cancelStewardRelay(relayId, origin.id, reason)')
    expect(listBody).toContain('listStewardRelayDtos')
    expect(getBody).toContain('getStewardRelayDto')
  })

  test('changed / settled 广播订阅中继事件通道，并在启动阶段先 prune 再恢复 outbox', () => {
    expect(ipcSource).toContain('onStewardRelaysChanged(broadcastRelaysChanged)')
    expect(ipcSource).toContain('STEWARD_RELAY_IPC_CHANNELS.CHANGED')
    expect(ipcSource).toContain('onStewardRelaySettled(broadcastRelaySettled)')
    expect(ipcSource).toContain('STEWARD_RELAY_IPC_CHANNELS.SETTLED')
    const pruneIndex = ipcSource.indexOf('pruneStewardRelays()')
    const outboxIndex = ipcSource.indexOf('void processRelayDeliveryOutbox()')
    expect(pruneIndex).toBeGreaterThan(-1)
    expect(outboxIndex).toBeGreaterThan(pruneIndex)
  })
})

describe('智能会话中继 preload API', () => {
  test('暴露 typed list/get/cancel/changed/settled 方法并转发 originSessionId', () => {
    expect(preloadSource).toContain('listStewardRelays: (originSessionId: string, filter?: StewardRelayListFilter)')
    expect(preloadSource).toContain('getStewardRelay: (originSessionId: string, relayId: string)')
    expect(preloadSource).toContain('cancelStewardRelay: (originSessionId: string, relayId: string, reason?: string)')
    expect(preloadSource).toContain('onStewardRelaysChanged: (callback: () => void)')
    expect(preloadSource).toContain('onStewardRelaySettled: (callback: (relay: StewardRelayDto) => void)')
    expect(preloadSource).toContain('ipcRenderer.invoke(STEWARD_RELAY_IPC_CHANNELS.LIST, originSessionId, filter)')
    expect(preloadSource).toContain('ipcRenderer.invoke(STEWARD_RELAY_IPC_CHANNELS.GET, originSessionId, relayId)')
    expect(preloadSource).toContain('ipcRenderer.invoke(STEWARD_RELAY_IPC_CHANNELS.CANCEL, originSessionId, relayId, reason)')
    expect(preloadSource).toContain("ipcRenderer.on(STEWARD_RELAY_IPC_CHANNELS.CHANGED, listener)")
    expect(preloadSource).toContain("ipcRenderer.on(STEWARD_RELAY_IPC_CHANNELS.SETTLED, listener)")
  })
})

describe('智能会话中继 renderer', () => {
  test('弹窗只走 preload DTO API，支持停止与跳转目标会话，不接触敏感字段', () => {
    expect(dialogSource).toContain('window.electronAPI.listStewardRelays(originSessionId')
    expect(dialogSource).toContain('window.electronAPI.cancelStewardRelay(originSessionId')
    expect(dialogSource).toContain('window.electronAPI.onStewardRelaysChanged')
    expect(dialogSource).toContain('打开会话')
    expect(dialogSource).not.toContain('ipcRenderer')
    expect(dialogSource).not.toContain('contextToken')
    expect(dialogSource).not.toContain('sessionWebhook')
  })

  test('桌面全局监听器订阅 onStewardRelaySettled 并在终态弹出可跳转通知', () => {
    expect(listenersSource).toContain('onStewardRelaySettled')
    expect(listenersSource).toContain('查看会话')
  })

  test('侧栏管家菜单提供「转发记录」入口并传入当前管家会话 ID', () => {
    expect(sidebarSource).toContain('转发记录')
    expect(sidebarSource).toContain('onOpenStewardRelays')
    expect(sidebarSource).toContain('originSessionId={stewardOriginSessionId}')
    expect(sidebarSource).toContain('sourceStewardAssignmentId')
  })

  test('回传失败提示直接使用 DTO note，不再无条件声称自动重试', () => {
    expect(dialogSource).toContain("relay.delivery.status === 'failed' && relay.note")
    expect(dialogSource).not.toContain('将自动重试')
  })

  test('failed/cancelled 摘要优先展示 result.error', () => {
    expect(dialogSource).toContain("relay.status === 'failed' || relay.status === 'cancelled'")
    expect(dialogSource).toContain('relay.result?.error')
  })
})
