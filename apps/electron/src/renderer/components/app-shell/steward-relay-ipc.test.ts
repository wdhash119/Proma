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

describe('管家中继 IPC main handler', () => {
  test('LIST / GET 都先校验来源会话属于已启用管家', () => {
    const listIndex = ipcSource.indexOf('STEWARD_RELAY_IPC_CHANNELS.LIST')
    const getIndex = ipcSource.indexOf('STEWARD_RELAY_IPC_CHANNELS.GET')
    expect(listIndex).toBeGreaterThan(-1)
    expect(getIndex).toBeGreaterThan(-1)

    const listBody = ipcSource.slice(listIndex, listIndex + 700)
    const getBody = ipcSource.slice(getIndex, getIndex + 700)
    expect(listBody).toContain('assertStewardOriginSession(originSessionId)')
    expect(getBody).toContain('assertStewardOriginSession(originSessionId)')
    // 必须使用主进程已校验的 origin.id，不能回传调用方原始字符串。
    expect(listBody).toContain('originSessionId: origin.id')
    expect(getBody).toContain('getStewardRelayDto(relayId, origin.id)')
    expect(listBody).toContain('listStewardRelayDtos')
    expect(getBody).toContain('getStewardRelayDto')
  })

  test('changed 广播订阅中继事件通道，并在启动阶段先 prune 再恢复 outbox', () => {
    expect(ipcSource).toContain('onStewardRelaysChanged(broadcastRelaysChanged)')
    expect(ipcSource).toContain('STEWARD_RELAY_IPC_CHANNELS.CHANGED')
    const pruneIndex = ipcSource.indexOf('pruneStewardRelays()')
    const outboxIndex = ipcSource.indexOf('void processRelayDeliveryOutbox()')
    expect(pruneIndex).toBeGreaterThan(-1)
    expect(outboxIndex).toBeGreaterThan(pruneIndex)
  })
})

describe('管家中继 preload API', () => {
  test('暴露 typed list/get/changed 方法并转发 originSessionId', () => {
    expect(preloadSource).toContain('listStewardRelays: (originSessionId: string, filter?: StewardRelayListFilter)')
    expect(preloadSource).toContain('getStewardRelay: (originSessionId: string, relayId: string)')
    expect(preloadSource).toContain('onStewardRelaysChanged: (callback: () => void)')
    expect(preloadSource).toContain('ipcRenderer.invoke(STEWARD_RELAY_IPC_CHANNELS.LIST, originSessionId, filter)')
    expect(preloadSource).toContain('ipcRenderer.invoke(STEWARD_RELAY_IPC_CHANNELS.GET, originSessionId, relayId)')
    expect(preloadSource).toContain("ipcRenderer.on(STEWARD_RELAY_IPC_CHANNELS.CHANGED, listener)")
  })
})

describe('管家中继 renderer', () => {
  test('弹窗只走 preload DTO API，不直接接触 ipcRenderer', () => {
    expect(dialogSource).toContain('window.electronAPI.listStewardRelays(originSessionId')
    expect(dialogSource).toContain('window.electronAPI.onStewardRelaysChanged')
    expect(dialogSource).not.toContain('ipcRenderer')
    expect(dialogSource).not.toContain('contextToken')
    expect(dialogSource).not.toContain('sessionWebhook')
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
