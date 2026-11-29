/**
 * 「从此处重新问」在新会话中预填内容时的提示文案。
 *
 * 附件只按路径回填，可以带入；引用片段的主体已从原消息文本中剔除，
 * 无法安全重建。因此只要原消息带引用，就必须明确提示引用不会带入，
 * 否则用户会以为引用仍然有效。没有附件、也没有引用时不需要提示。
 */
export function buildRetryInBranchCarriedNote(
  carriedFileCount: number,
  hasQuotedSelection: boolean,
): string | undefined {
  const hasFiles = carriedFileCount > 0
  if (hasFiles && hasQuotedSelection) return '附件已带入，引用片段不会带入分支'
  if (hasFiles) return '原消息的附件已带入输入框'
  if (hasQuotedSelection) return '原消息的引用片段不会带入，需要时请重新选择'
  return undefined
}
