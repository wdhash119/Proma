import * as React from 'react'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import type { SshProjectTarget, TerminalOutputEvent } from '@proma/shared'
import '@xterm/xterm/css/xterm.css'
import { detectIsWindows } from '@/lib/platform'
import {
  resolveInitialPtyDimensions,
  shouldSyncPtyResize,
  shouldTemporarilyResizeForSnapshot,
  type TerminalDimensions,
} from '@/lib/terminal-fit-sync'
import { getWindowsPtyOptions } from '@/lib/terminal-windows-pty'

// 保持系统等宽字体的字形度量；仅在 Powerline 私有区字符缺字时回退到 Nerd Font。
const TERMINAL_FONT_FALLBACKS = [
  'ui-monospace',
  'SFMono-Regular',
  'Menlo',
  'Monaco',
  'Consolas',
  '"MesloLGS NF"',
  '"JetBrainsMono Nerd Font"',
  '"JetBrains Mono Nerd Font"',
  '"FiraCode Nerd Font"',
  '"Fira Code Nerd Font"',
  'monospace',
].join(', ')

interface TerminalTabContentProps {
  terminalId: string
  sessionId: string
  cwd?: string
  sshTarget?: SshProjectTarget
  sshRemoteCwd?: string
  /** 右侧工作区切换 Agent 时由所属 Tab 的关闭动作统一终止 PTY。 */
  terminateOnUnmount?: boolean
}

/**
 * 每个 Terminal Tab 保有自己的 xterm 实例和滚动缓冲。父层仅切换 CSS visibility，
 * 因此切 Tab 不会销毁 PTY 或终端屏幕。
 */
export function TerminalTabContent({ terminalId, sessionId, cwd, sshTarget, sshRemoteCwd, terminateOnUnmount = true }: TerminalTabContentProps): React.ReactElement {
  const hostRef = React.useRef<HTMLDivElement>(null)
  const terminalRef = React.useRef<Terminal>()
  const fitAddonRef = React.useRef<FitAddon>()
  const lastPtyDimensionsRef = React.useRef<TerminalDimensions>()
  // StrictMode 会模拟一次卸载再挂载；用单调 generation 区分真实关闭与这次重挂载。
  const lifecycleGenerationRef = React.useRef(0)

  React.useEffect(() => {
    const host = hostRef.current
    if (!host) return
    lastPtyDimensionsRef.current = undefined
    const lifecycleGeneration = ++lifecycleGenerationRef.current
    const terminal = new Terminal({
      cursorBlink: true,
      // ConPTY 已输出 \r\n；再开 convertEol 会把重绘序列里的裸 \n 变成 \r\n，
      // 额外回车使光标列复位，产生同行叠影。仅非 Windows 保留旧行为。
      convertEol: !detectIsWindows(),
      // 真实 build ≥ 21376 时 xterm 关闭旧版包装启发式并启用 reflow，
      // 与 ConPTY 的现代重绘协议一致；旧 Win10 仍走保守兼容路径。
      reflowCursorLine: false,
      fontFamily: TERMINAL_FONT_FALLBACKS,
      fontSize: 13,
      lineHeight: 1.25,
      scrollback: 5_000,
      windowsPty: detectIsWindows() ? getWindowsPtyOptions(window.electronAPI.getWindowsBuildNumber()) : undefined,
      theme: {
        background: '#111113',
        foreground: '#e6e6e9',
        cursor: '#e6e6e9',
        selectionBackground: '#3f3f46',
      },
    })
    const fitAddon = new FitAddon()
    terminal.loadAddon(fitAddon)
    terminal.open(host)
    terminalRef.current = terminal
    fitAddonRef.current = fitAddon

    let disposed = false
    let restoring = true
    let snapshotReplaying = false
    let ptyCreated = false
    let wasHidden = false
    let lastRenderedSequence = 0
    let resizeTimer: ReturnType<typeof setTimeout> | undefined
    let rafFitId: number | undefined
    const pendingOutput: TerminalOutputEvent[] = []

    const acknowledge = (sequence: number): void => {
      if (sequence > 0) window.electronAPI.acknowledgeTerminalOutput({ terminalId, sequence })
    }

    const syncPtySize = (cols: number, rows: number, immediate: boolean): void => {
      if (!shouldSyncPtyResize({ ptyCreated, lastSynced: lastPtyDimensionsRef.current, cols, rows })) return
      if (resizeTimer) {
        clearTimeout(resizeTimer)
        resizeTimer = undefined
      }
      const sendResize = (): void => {
        if (disposed || !ptyCreated) return
        if (!shouldSyncPtyResize({ ptyCreated, lastSynced: lastPtyDimensionsRef.current, cols, rows })) return
        lastPtyDimensionsRef.current = { cols, rows }
        void window.electronAPI.resizeTerminal({ terminalId, cols, rows }).catch(console.error)
      }
      if (immediate) sendResize()
      else resizeTimer = setTimeout(() => { resizeTimer = undefined; sendResize() }, 50)
    }

    const fit = (options: { forceRefresh?: boolean; immediatePtySync?: boolean } = {}): void => {
      try {
        // 不可见的 Tab 会得到 0×0；禁止把 PTY 缩成 FitAddon 的最小 2×1，
        // 否则 Windows ConPTY 会重排屏幕并让交互光标跳动。
        if (host.clientWidth <= 0 || host.clientHeight <= 0 || host.offsetParent === null) {
          wasHidden = true
          return
        }

        const prevCols = terminal.cols
        const prevRows = terminal.rows
        fitAddon.fit()
        const { cols, rows } = terminal
        const resized = cols !== prevCols || rows !== prevRows
        // 尺寸变化或从隐藏恢复可见时强制重绘全视口行，避免 Chromium/xterm 下半部分 canvas 未重刷残留或黑屏。
        if (resized || wasHidden || options.forceRefresh) {
          wasHidden = false
          if (rows > 0) terminal.refresh(0, rows - 1)
        }
        syncPtySize(cols, rows, options.immediatePtySync === true)
      } catch {
        // 终端字体尚未完成测量时忽略；下一次布局变化会再次尝试。
      }
    }

    const scheduleFit = (): void => {
      if (rafFitId !== undefined) cancelAnimationFrame(rafFitId)
      rafFitId = requestAnimationFrame(() => {
        rafFitId = undefined
        if (!disposed && !snapshotReplaying) fit()
      })
    }

    const resizeObserver = new ResizeObserver(scheduleFit)
    resizeObserver.observe(host)
    // 同步完成首帧测量，创建 PTY 时直接使用真实行列，避免 Windows 首次 80×24 → 实际尺寸的重排。
    fit()
    rafFitId = requestAnimationFrame(() => {
      rafFitId = undefined
      if (!disposed && !snapshotReplaying) fit({ forceRefresh: true })
    })
    void document.fonts?.ready.then(() => {
      if (!disposed && !snapshotReplaying) fit({ forceRefresh: true })
    })
    const onVisibilityChange = (): void => {
      if (!disposed && !snapshotReplaying && document.visibilityState === 'visible') {
        fit({ forceRefresh: true })
      }
    }
    document.addEventListener('visibilitychange', onVisibilityChange)

    const renderOutput = (event: TerminalOutputEvent): void => {
      if (event.sequence <= lastRenderedSequence) {
        acknowledge(event.sequence)
        return
      }
      terminal.write(event.data, () => {
        // 即使组件在 write 回调触发前卸载，也必须归还 ACK，防止 terminal-runtime 的 inFlight 背压永久卡死。
        acknowledge(event.sequence)
        if (disposed) return
        lastRenderedSequence = event.sequence
      })
    }
    const flushPendingOutput = (): void => {
      pendingOutput.sort((left, right) => left.sequence - right.sequence)
      for (const event of pendingOutput.splice(0)) renderOutput(event)
    }

    const disposeInput = terminal.onData((data) => {
      void window.electronAPI.writeTerminal({ terminalId, data }).catch(console.error)
    })
    const disposeOutput = window.electronAPI.onTerminalOutput((event) => {
      if (event.terminalId !== terminalId) return
      if (restoring) pendingOutput.push(event)
      else renderOutput(event)
    })
    const disposeExit = window.electronAPI.onTerminalExit((event) => {
      if (event.terminalId === terminalId) terminal.write(`\r\n\x1b[90m终端已退出（${event.exitCode}）\x1b[0m\r\n`)
    })

    let creation: Promise<Awaited<ReturnType<typeof window.electronAPI.createTerminal>>> | undefined
    const create = async (): Promise<void> => {
      try {
        fit()
        const initialCols = Math.max(terminal.cols, 1)
        const initialRows = Math.max(terminal.rows, 1)
        creation = window.electronAPI.createTerminal({
          terminalId,
          sessionId,
          cwd,
          sshTarget,
          sshRemoteCwd,
          cols: initialCols,
          rows: initialRows,
        })
        const state = await creation
        if (disposed) return
        // 以 PTY 实际返回尺寸为基准：例如 Agent 先以 80×24 启动后前端首次挂载，
        // 这里才会检测到尺寸差异并在重放快照后立即将 ConPTY 扩到面板真实行列。
        lastPtyDimensionsRef.current = resolveInitialPtyDimensions(state)
        const snapshot = await window.electronAPI.getTerminalSnapshot(terminalId)
        if (disposed) return

        const snapshotCols = snapshot.state?.cols ?? state?.cols
        const snapshotRows = snapshot.state?.rows ?? state?.rows
        const finishRestore = (): void => {
          snapshotReplaying = false
          ptyCreated = true
          lastRenderedSequence = snapshot.sequence
          fit({ forceRefresh: true, immediatePtySync: true })
          restoring = false
          flushPendingOutput()
          if (terminal.rows > 0) terminal.refresh(0, terminal.rows - 1)
          terminal.focus()
        }

        if (snapshot.output.length > 0) {
          snapshotReplaying = true
          if (shouldTemporarilyResizeForSnapshot({
            snapshotOutputLength: snapshot.output.length,
            snapshotCols,
            snapshotRows,
            currentCols: terminal.cols,
            currentRows: terminal.rows,
          }) && snapshotCols && snapshotRows) {
            terminal.resize(snapshotCols, snapshotRows)
          }
          terminal.write(snapshot.output, () => {
            acknowledge(snapshot.sequence)
            if (disposed) return
            finishRestore()
          })
        } else {
          acknowledge(snapshot.sequence)
          finishRestore()
        }
      } catch (error) {
        if (disposed) return
        snapshotReplaying = false
        restoring = false
        terminal.write(`\r\n\x1b[31m无法启动终端：${error instanceof Error ? error.message : String(error)}\x1b[0m\r\n`)
      }
    }
    void create()

    return () => {
      disposed = true
      if (rafFitId !== undefined) cancelAnimationFrame(rafFitId)
      if (resizeTimer) clearTimeout(resizeTimer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      resizeObserver.disconnect()
      for (const event of pendingOutput.splice(0)) acknowledge(event.sequence)
      disposeInput.dispose()
      disposeOutput()
      disposeExit()
      terminal.dispose()
      terminalRef.current = undefined
      fitAddonRef.current = undefined
      if (terminateOnUnmount) {
        const killIfStillUnmounted = (): void => {
          if (lifecycleGenerationRef.current === lifecycleGeneration) {
            void window.electronAPI.killTerminal(terminalId).catch(console.error)
          }
        }
        // If creation is still pending, wait until it settles so the main process can
        // cancel the newly created PTY instead of leaking it during a real unmount.
        if (creation) void creation.then(killIfStillUnmounted, killIfStillUnmounted)
        else killIfStillUnmounted()
      }
    }
  }, [cwd, sessionId, sshRemoteCwd, sshTarget, terminalId, terminateOnUnmount])

  return (
    <div className="h-full w-full overflow-hidden bg-[#111113] p-2">
      <div ref={hostRef} className="h-full min-h-0 w-full min-w-0" />
    </div>
  )
}
