export type MemoryHistoryRange = '1m' | '2m' | '3m' | 'all'

export const MEMORY_HISTORY_RANGE_OPTIONS: Array<{ value: MemoryHistoryRange; label: string; promptLabel: string }> = [
  { value: '1m', label: '近 1 个月', promptLabel: '最近 1 个月内' },
  { value: '2m', label: '近 2 个月', promptLabel: '最近 2 个月内' },
  { value: '3m', label: '近 3 个月', promptLabel: '最近 3 个月内' },
  { value: 'all', label: '全部', promptLabel: '全部可用历史' },
]

function getMemoryHistoryRangeLabel(value: MemoryHistoryRange): string {
  return MEMORY_HISTORY_RANGE_OPTIONS.find((option) => option.value === value)?.promptLabel ?? '最近 1 个月内'
}

/** Builds an explicit, bounded historical-session evidence pass after profile bootstrap. */
export function buildWorkspaceSessionEvidencePrompt(historyRange: MemoryHistoryRange): string {
  const rangeLabel = getMemoryHistoryRangeLabel(historyRange)
  const rangeGuidance = historyRange === 'all'
    ? '用户明确选择全部可用历史；仍必须优先近期和高信号会话，并在得到足够证据后停止。'
    : `只处理${rangeLabel}的会话；若证据不足，不得自行扩大范围。`

  return `用户已授权你将当前项目工作区的历史会话作为**补充证据**，不是全量记忆蒸馏。协作记忆或项目地图的既有内容仍是优先上下文。

范围与预算：
- ${rangeGuidance}
- 先只查看会话元信息（时间、标题、完成状态）；选择至多 3 个近期、已完成、与当前项目直接相关的高信号会话作为第一批。
- 对每个入选会话，只读取回答问题所需的摘要或局部片段；不要读取完整原始 JSONL，不要无差别扫描，也不要为了凑数量继续消耗 tokens。
- 每批提炼后判断证据是否已经足够；足够即停止。不足时说明缺口，并由用户决定是否授权下一批。

写入边界：
- 你可以基于已核验的项目事实，小幅维护系统提示中给出的项目根或 Proma 工作区 \`AGENTS.md\`，但必须保留用户内容并遵守两份文件的职责边界。
- 对 \`memory/\` 的用户画像、偏好、纠错、经验和决策理由，基于明确证据的最小增量可直接写入并说明；时间敏感、可更新或有后续价值的过程性内容必须在正文相邻标注对应的发生、生效或截至时间，不能以文件修改时间替代；稳定事实无需额外添加时间戳。只有删除/大段覆盖、冲突、不确定推断或敏感信息才先展示候选并取得确认。
- 不要把会话流水账、一次性任务过程或未经验证的推断写入任何长期文件；不要读取或写入其他工作区的会话或记忆。`
}
