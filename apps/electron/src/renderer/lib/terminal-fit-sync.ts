import type { TerminalState } from '@proma/shared'

export interface TerminalDimensions {
  cols: number
  rows: number
}

/** 从后端返回的 TerminalState 提取真实 PTY 尺寸；未知尺寸时不预填，保证首帧可正常触发 resize 校准。 */
export function resolveInitialPtyDimensions(
  state?: Pick<TerminalState, 'cols' | 'rows'>,
): TerminalDimensions | undefined {
  if (!state || typeof state.cols !== 'number' || typeof state.rows !== 'number') return undefined
  if (state.cols <= 0 || state.rows <= 0) return undefined
  return { cols: state.cols, rows: state.rows }
}

/** 仅在 PTY 已就绪、尺寸有效且与上次同步尺寸不同时下发 resize，避免把隐藏 2×1 容器同步给 ConPTY。 */
export function shouldSyncPtyResize(params: {
  ptyCreated: boolean
  lastSynced?: TerminalDimensions
  cols: number
  rows: number
}): boolean {
  if (!params.ptyCreated) return false
  if (params.cols <= 1 || params.rows <= 1) return false
  return params.lastSynced?.cols !== params.cols || params.lastSynced?.rows !== params.rows
}

/** 存在历史快照输出且 PTY 快照尺寸与当前容器尺寸不一致时，先对齐尺寸再重放，避免 ConPTY 光标序列错位。 */
export function shouldTemporarilyResizeForSnapshot(params: {
  snapshotOutputLength: number
  snapshotCols?: number
  snapshotRows?: number
  currentCols: number
  currentRows: number
}): boolean {
  if (params.snapshotOutputLength <= 0) return false
  if (!params.snapshotCols || !params.snapshotRows) return false
  if (params.snapshotCols <= 0 || params.snapshotRows <= 0) return false
  return params.currentCols !== params.snapshotCols || params.currentRows !== params.snapshotRows
}
