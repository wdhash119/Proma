import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CHANNEL_IPC_CHANNELS } from '@proma/shared'

/**
 * 渠道变更推送（主进程 → 渲染层）的四层契约。
 *
 * 回归背景：千问额度凭据自动续期在**后台**改写渠道配置，没有任何 invoke 能把
 * 新值回传给渲染层。当时只写了凭据就结束，注释还假设「updatedAt 变化后轮询自然
 * 取到新凭据」，但主进程既不广播、徽标也不轮询渠道列表，于是续期成功后徽标
 * 一直显示「额度不可用」，直到用户重新打开模型选择器。
 *
 * 这条链路跨越 shared → main（广播）→ preload → renderer 四层，任何一层漏掉
 * 都会让界面与磁盘状态长期不一致，因此用源码断言守住四端都在。
 */

const mainLib = import.meta.dir
const preloadPath = join(mainLib, '../../preload/index.ts')
const broadcastPath = join(mainLib, 'channel-events.ts')
const autoRenewPath = join(mainLib, 'qianwen-quota-auto-renew.ts')
const badgePath = join(mainLib, '../../renderer/components/models/ChannelPlanQuotaBadge.tsx')

function read(path: string): string {
  return readFileSync(path, 'utf8')
}

describe('渠道变更推送四层契约', () => {
  test('Given shared 通道常量 When 检查 Then 声明 channel:changed 推送通道', () => {
    expect(CHANNEL_IPC_CHANNELS.CHANGED).toBe('channel:changed')
  })

  test('Given 主进程广播模块 When 检查实现 Then 用该常量推给所有存活窗口', () => {
    const source = read(broadcastPath)
    expect(source).toContain('CHANNEL_IPC_CHANNELS.CHANGED')
    expect(source).toContain('BrowserWindow.getAllWindows()')
    expect(source).toContain('isDestroyed()')
  })

  test('Given 自动续期成功 When 检查写入后的动作 Then 广播渠道变更', () => {
    const source = read(autoRenewPath)
    expect(source).toContain('broadcastChannelChanged')
    expect(source).toContain('notifyChanged')
    // 广播必须在保存凭据之后，否则渲染层重拉到的还是旧凭据。
    expect(source.indexOf('await save(channel.id')).toBeLessThan(source.indexOf('defaultNotifyChanged)'))
  })

  test('Given preload 桥接 When 检查 Then 监听 channel:changed 并返回取消订阅函数', () => {
    const source = read(preloadPath)
    expect(source).toContain('onChannelChanged:')
    expect(source).toContain('ipcRenderer.on(CHANNEL_IPC_CHANNELS.CHANGED')
    expect(source).toContain('removeListener(CHANNEL_IPC_CHANNELS.CHANGED')
  })

  test('Given 额度徽标 When 检查订阅 Then 收到本渠道变更后清缓存并重拉渠道列表', () => {
    const source = read(badgePath)
    expect(source).toContain('window.electronAPI.onChannelChanged')
    expect(source).toContain('invalidateChannelPlanQuota')
    expect(source).toContain('listChannels()')
    expect(source).toContain('setChannels')
  })
})
