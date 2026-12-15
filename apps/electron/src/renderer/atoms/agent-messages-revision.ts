/**
 * 会话持久化消息文件 revision 的 renderer 侧缓存。
 *
 * 主进程按 mtimeMs + size 生成 revision；renderer 在已有
 * agentSDKMessagesCacheAtom 缓存时把上次读取到的 revision 一并发送，
 * 主进程发现文件未变化即返回 notModified，跳过整份消息数组的 IPC 传输。
 *
 * 这里刻意使用模块级 Map 而不是 atom：revision 只在发起读取时同步读取，
 * 不参与渲染，放在 atom 里反而会引入不必要的订阅与重渲染。
 */
const AGENT_MESSAGES_REVISION_MAX = 100
const revisions = new Map<string, string>()

/** 读取会话当前已知的持久化消息 revision；未知时返回 undefined（强制全量读取）。 */
export function getAgentMessagesRevision(sessionId: string): string | undefined {
  return revisions.get(sessionId)
}

/** 记录会话消息文件的最新 revision（LRU：超出上限淘汰最旧条目）。 */
export function setAgentMessagesRevision(sessionId: string, revision: string): void {
  revisions.delete(sessionId)
  revisions.set(sessionId, revision)
  while (revisions.size > AGENT_MESSAGES_REVISION_MAX) {
    const oldest = revisions.keys().next().value
    if (oldest === undefined) break
    revisions.delete(oldest)
  }
}

/** 清除会话的 revision 记录，使下一次读取回退为全量同步。 */
export function clearAgentMessagesRevision(sessionId: string): void {
  revisions.delete(sessionId)
}
