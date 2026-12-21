/**
 * 会话持久化消息快照状态的 renderer 侧缓存。
 *
 * 主进程按 mtimeMs + size 生成 revision；renderer 记录上次响应确认的服务器快照
 * `{ revision, messageCount }`。发起读取时仅在 agentSDKMessagesCacheAtom 已有缓存时
 * 把该状态作为 knownRevision + knownMessageCount 发送，并声明 acceptDelta：
 * - 文件未变化时主进程返回 notModified，跳过整份消息数组的 IPC 传输；
 * - 文件仅有追加时主进程只返回基线之后的增量尾部（delta），renderer 按基线条数
 *   裁剪本地乐观后缀后拼接。
 *
 * messageCount 是服务器快照的消息条数，不是本地数组长度：本地数组额外包含
 * 发送后乐观插入的临时消息，或被重试清理删掉错误消息而临时变短。
 * 乐观追加与本地清理都不更新这里的状态，从而保留旧基线供合并算法识别并裁剪后缀。
 *
 * 这里刻意使用模块级 Map 而不是 atom：状态只在发起读取/应用响应时同步读写，
 * 不参与渲染，放在 atom 里反而会引入不必要的订阅与重渲染。
 */
export interface AgentMessagesSnapshotState {
  /** 服务器快照对应的会话消息文件 revision。 */
  revision: string
  /** 该服务器快照的消息条数（不是本地数组长度）。 */
  messageCount: number
}

const AGENT_MESSAGES_STATE_MAX = 100
const states = new Map<string, AgentMessagesSnapshotState>()

/** 读取会话当前已知的服务器快照状态；未知时返回 undefined（强制全量读取）。 */
export function getAgentMessagesState(sessionId: string): AgentMessagesSnapshotState | undefined {
  return states.get(sessionId)
}

/** 记录会话消息文件最新的服务器快照状态（LRU：超出上限淘汰最旧条目）。 */
export function setAgentMessagesState(sessionId: string, state: AgentMessagesSnapshotState): void {
  states.delete(sessionId)
  states.set(sessionId, { revision: state.revision, messageCount: state.messageCount })
  while (states.size > AGENT_MESSAGES_STATE_MAX) {
    const oldest = states.keys().next().value
    if (oldest === undefined) break
    states.delete(oldest)
  }
}
