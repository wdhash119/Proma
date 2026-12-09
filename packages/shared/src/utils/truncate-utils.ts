/**
 * 基础文本截断：超长时截到 maxLength 个字符并追加后缀。
 *
 * 仓库中仍有多处同名 truncate，语义不同，刻意不合并：
 * - `automation-notification-format.ts` / `feishu-message.ts`：追加「内容过长，请在 Proma 中查看」引导文案；
 * - `card-renderer-v2.ts`：后缀为 `…（已截断）`；
 * - `session-mirror.ts`：群名截到 57 字符 + `...`；
 * - `agent-collaboration-tools.ts#truncateText`：后缀携带被截断的字符数。
 * 它们各自与展示场景强耦合，仅本函数覆盖「截断 + 省略号」这一最通用形态。
 */
export function truncate(text: string, maxLength: number, suffix = '…'): string {
  return text.length > maxLength ? text.slice(0, maxLength) + suffix : text
}