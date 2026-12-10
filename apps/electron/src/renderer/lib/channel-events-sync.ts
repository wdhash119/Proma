/**
 * 渠道变更事件的全局刷新。
 *
 * 主进程的后台路径（Codex / GitHub Copilot / xAI 凭据刷新、千问额度续期）会直接写盘，
 * 没有 invoke 能把新值回传给渲染层，只能靠 channel:changed 推送。渲染层若只在某个
 * 徽标组件里订阅，设置页、模型选择器、搜索等其它读取 channelsAtom 的入口仍会停留在
 * 旧凭据状态，直到用户重新打开面板。这里把「收到事件 → 重拉渠道列表 → 写回 atom」
 * 抽成可注入依赖的纯函数，便于单测覆盖退订与重复订阅。
 */

import type { Channel } from '@proma/shared'

export interface ChannelEventsSyncDeps {
  /** 订阅 channel:changed，返回取消订阅函数（对应 preload 的 onChannelChanged）。 */
  subscribe: (listener: (channelId: string) => void) => () => void
  /** 重新读取完整渠道列表。 */
  listChannels: () => Promise<Channel[]>
  /** 把最新列表写入全局 atom。 */
  applyChannels: (channels: Channel[]) => void
  /** 读取失败上报；不传时静默忽略（界面保持上一次的快照）。 */
  onError?: (error: unknown) => void
}

/**
 * 订阅渠道变更并在每次事件后刷新渠道列表。
 *
 * - 同一时刻最多一个 listChannels 在飞：期间到达的事件只置一个待办标记，当前请求
 *   结束后再补拉一次，拿到的是最新快照，既不会丢事件也不会把 IPC 打成风暴。
 * - 退订后到达的响应直接丢弃，避免已卸载的窗口把过期快照写回 atom。
 *
 * @returns 取消订阅函数，可重复调用。
 */
export function subscribeChannelEventsRefresh(deps: ChannelEventsSyncDeps): () => void {
  let disposed = false
  let inflight = false
  let pending = false

  const refresh = (): void => {
    if (disposed) return
    if (inflight) {
      pending = true
      return
    }
    inflight = true
    void deps.listChannels()
      .then((channels) => {
        if (!disposed) deps.applyChannels(channels)
      })
      .catch((error: unknown) => {
        if (!disposed) deps.onError?.(error)
      })
      .finally(() => {
        inflight = false
        if (pending && !disposed) {
          pending = false
          refresh()
        }
      })
  }

  const unsubscribe = deps.subscribe(refresh)

  return () => {
    if (disposed) return
    disposed = true
    unsubscribe()
  }
}
