/**
 * ToolRunningInvocationPanel — 工具执行中（尚无 tool_result）的展开面板
 *
 * 复用已完成的专属渲染器展示「输入 + 实时输出」：
 * - Bash / PowerShell：终端风格回显命令，有增量输出时实时增长
 * - Write：按 input.content 渲染新增 diff
 * - Edit：按 input.old_string / new_string 渲染 diff
 * - 其他工具：渲染参数键值列表
 *
 * 本组件不订阅任何 atom，实时输出由调用方通过 partialOutput 传入。
 */

import * as React from 'react'
import { BashResultRenderer } from './bash-result'
import { WriteResultRenderer } from './write-result'
import { EditResultRenderer } from './edit-result'

interface ToolRunningInvocationPanelProps {
  toolName: string
  input: Record<string, unknown>
  /** 工具执行中的增量输出（目前 Bash 提供） */
  partialOutput?: string
  basePath?: string
}

/** 通用工具的参数键值列表：每个字段一行，长值可滚动 */
function InputKeyValueList({ input }: { input: Record<string, unknown> }): React.ReactElement {
  const entries = Object.entries(input).filter(([, value]) => value !== undefined)
  if (entries.length === 0) return <></>

  return (
    <div className="rounded-md border border-border/40 bg-muted/20 overflow-hidden max-h-[240px] overflow-y-auto">
      {entries.map(([key, value]) => (
        <div key={key} className="border-b border-border/20 last:border-b-0 px-3 py-1.5">
          <div className="text-[11px] font-mono text-muted-foreground/60">{key}</div>
          {typeof value === 'string' ? (
            <pre className="mt-0.5 text-[12px] font-mono text-foreground/75 whitespace-pre-wrap break-all">
              {value}
            </pre>
          ) : (
            <pre className="mt-0.5 text-[12px] font-mono text-foreground/75 whitespace-pre-wrap break-all">
              {JSON.stringify(value, null, 2)}
            </pre>
          )}
        </div>
      ))}
    </div>
  )
}

export function ToolRunningInvocationPanel({
  toolName,
  input,
  partialOutput,
  basePath,
}: ToolRunningInvocationPanelProps): React.ReactElement {
  if (Object.keys(input).length === 0) return <></>

  switch (toolName) {
    case 'Bash':
    case 'PowerShell':
      // 无需结果的终端：有增量输出时实时增长，无输出时只显示命令
      return (
        <BashResultRenderer
          result={partialOutput ?? ''}
          isError={false}
          input={input}
        />
      )
    case 'Write':
      return (
        <WriteResultRenderer
          result=""
          isError={false}
          input={input}
        />
      )
    case 'Edit':
      return (
        <EditResultRenderer
          result=""
          isError={false}
          input={input}
          basePath={basePath}
        />
      )
    default:
      return <InputKeyValueList input={input} />
  }
}
