import { describe, expect, test } from 'bun:test'
import {
  resolveInitialPtyDimensions,
  shouldSyncPtyResize,
  shouldTemporarilyResizeForSnapshot,
} from './terminal-fit-sync'

describe('终端真实 PTY 尺寸同步', () => {
  test('Given Agent 预先以 80×24 启动的终端 When 前端挂载到 105×38 容器 Then 以真实 PTY 尺寸初始化基线并立即触发 resize', () => {
    const initialSynced = resolveInitialPtyDimensions({ cols: 80, rows: 24 })
    expect(initialSynced).toEqual({ cols: 80, rows: 24 })
    expect(shouldSyncPtyResize({
      ptyCreated: true,
      lastSynced: initialSynced,
      cols: 105,
      rows: 38,
    })).toBe(true)
  })

  test('Given 新建终端按当前容器 105×38 启动 When 创建完成对账尺寸 Then 不重复下发相同 resize', () => {
    const initialSynced = resolveInitialPtyDimensions({ cols: 105, rows: 38 })
    expect(shouldSyncPtyResize({
      ptyCreated: true,
      lastSynced: initialSynced,
      cols: 105,
      rows: 38,
    })).toBe(false)
  })

  test('Given 隐藏面板导致的 2×1 或 1×1 极小尺寸 When 检查是否同步 PTY Then 跳过非法最小尺寸', () => {
    expect(shouldSyncPtyResize({
      ptyCreated: true,
      lastSynced: { cols: 80, rows: 24 },
      cols: 1,
      rows: 24,
    })).toBe(false)
    expect(shouldSyncPtyResize({
      ptyCreated: true,
      lastSynced: { cols: 80, rows: 24 },
      cols: 80,
      rows: 1,
    })).toBe(false)
  })

  test('Given 存在快照输出且快照尺寸与当前容器不一致 When 准备重放 Then 先临时对齐到快照尺寸', () => {
    expect(shouldTemporarilyResizeForSnapshot({
      snapshotOutputLength: 512,
      snapshotCols: 80,
      snapshotRows: 24,
      currentCols: 105,
      currentRows: 38,
    })).toBe(true)
    expect(shouldTemporarilyResizeForSnapshot({
      snapshotOutputLength: 0,
      snapshotCols: 80,
      snapshotRows: 24,
      currentCols: 105,
      currentRows: 38,
    })).toBe(false)
  })
})
