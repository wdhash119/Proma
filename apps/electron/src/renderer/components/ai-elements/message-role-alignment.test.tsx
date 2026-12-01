import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { Message, MessageContent, UserMessageContent } from './message'
import { TurnFileChangesSummary } from '../agent/TurnFileChangesSummary'
import { TurnSkillUsageSummary } from '../agent/TurnSkillUsageSummary'
import { TooltipProvider } from '@/components/ui/tooltip'
import type { SDKMessage, SDKUserMessage } from '@proma/shared'

/** 按出现顺序取出每个元素的 class，并拆成单个工具类 token */
function collectClassTokens(html: string): string[][] {
  return [...html.matchAll(/class="([^"]*)"/g)].map((match) => (match[1] ?? '')
    .replaceAll('&amp;', '&')
    .replaceAll('&gt;', '>')
    .replaceAll('&lt;', '<')
    .split(/\s+/)
    .filter(Boolean))
}

/** 渲染一条指定角色的消息，返回 [根容器 tokens, 内容区 tokens] */
function renderRoleMessage(from: 'user' | 'assistant'): [string[], string[]] {
  const html = renderToStaticMarkup(
    <Message from={from}>
      <MessageContent>一段用来看排布方向的消息文本</MessageContent>
    </Message>,
  )
  const [root = [], content = []] = collectClassTokens(html)
  return [root, content]
}

/**
 * 会话排布约定：
 * - 用户消息整块贴右、Agent 回复贴左，用位置区分发送方
 * - 内容区两侧都让出 46px 头像槽，长消息只到对方头像边缘为止，不从头像下面穿过
 * - 气泡内正文保持左对齐，长段落不因整体靠右而难读
 */
describe('消息按发送方对齐', () => {
  test('Given 用户消息 When 渲染 Then 内容块贴右边缘', () => {
    const [root, content] = renderRoleMessage('user')

    expect(root).toContain('is-user')
    expect(root).toContain('items-end')
    expect(root).not.toContain('items-start')
    expect(content).toContain('group-[.is-user]:items-end')
  })

  test('Given Agent 消息 When 渲染 Then 保持整行宽度并贴左边缘', () => {
    const [root, content] = renderRoleMessage('assistant')

    expect(root).toContain('is-assistant')
    expect(root).toContain('items-start')
    expect(root).not.toContain('items-end')
    expect(content).toContain('group-[.is-assistant]:w-full')
    // 内容区会同时带两个角色变体类，真正生效的是根容器上的 is-assistant；
    // 所以这里只能断言 assistant 自己没有声明右对齐
    expect(content).not.toContain('group-[.is-assistant]:items-end')
  })

  test('Given 双方内容区 When 渲染 Then 两侧都让出头像槽，长消息不越过对方头像', () => {
    const [, userContent] = renderRoleMessage('user')
    const [, assistantContent] = renderRoleMessage('assistant')

    for (const tokens of [userContent, assistantContent]) {
      // 双侧共用同一条排版列：46px 头像 + 间距，左右各一份
      expect(tokens).toContain('px-[46px]')
      // 不允许只让一侧的单边缩进：那样长行会从对方头像下面穿过
      expect(tokens).not.toContain('pl-[46px]')
      expect(tokens).not.toContain('pr-[46px]')
      // 内容区自身要能被 max-w-full 约束住，不靠 nowrap 撑破
      expect(tokens).toContain('max-w-full')
      expect(tokens).toContain('min-w-0')
      expect(tokens).not.toContain('whitespace-nowrap')
    }
  })

  test('Given 内容区包含固定宽度附件 When 可用宽度变窄 Then 直接子块允许收缩且不越出正文列', () => {
    const [, userContent] = renderRoleMessage('user')
    const [, assistantContent] = renderRoleMessage('assistant')

    for (const tokens of [userContent, assistantContent]) {
      // 附件、引用和正文都是内容区直接子块；必须同时约束最小宽度与最大宽度。
      expect(tokens).toContain('[&>*]:min-w-0')
      expect(tokens).toContain('[&>*]:max-w-full')
    }
  })

  test('Given 用户正文 When 渲染浅色气泡 Then 缩到内容宽度但不强制正文右对齐', () => {
    const tokens = collectClassTokens(
      renderToStaticMarkup(<UserMessageContent>一段很长的用户输入，看看会不会靠右</UserMessageContent>),
    ).flat()

    // inline-block + max-w-full：由父级 items-end 推到右边，长文本仍受宽度约束回绕
    expect(tokens).toContain('inline-block')
    expect(tokens).toContain('max-w-full')
    // 正文保持左对齐，不因整体靠右而难以阅读
    expect(tokens).not.toContain('text-right')
  })

  test('Given Agent 完成后显示 Skill 和文件汇总 When 渲染 Then 汇总区与正文共用完整宽度及双侧头像槽', () => {
    const inputMessage = {
      _vaultFocus: {
        displayName: 'Vault',
        rootPath: 'D:/vault',
        focus: { kind: 'file', relativePath: 'notes/layout.md', sequence: 1 },
      },
    } as unknown as SDKUserMessage
    const toolUse = {
      type: 'tool_use',
      id: 'edit-layout',
      name: 'Edit',
      input: { file_path: 'D:/workspace/layout.ts', old_string: 'before' },
    }
    const toolResult = { type: 'tool_result', tool_use_id: 'edit-layout', is_error: false }
    const turnMessages = [
      { type: 'assistant', message: { content: [toolUse] } },
      { type: 'user', message: { content: [toolResult] } },
    ] as unknown as SDKMessage[]

    const summaries: Array<[string, string]> = [
      ['Skill 汇总', renderToStaticMarkup(
        <TooltipProvider>
          <TurnSkillUsageSummary inputMessage={inputMessage} turnMessages={[]} />
        </TooltipProvider>,
      )],
      ['文件汇总', renderToStaticMarkup(
        <TooltipProvider>
          <TurnFileChangesSummary turnMessages={turnMessages} />
        </TooltipProvider>,
      )],
    ]

    for (const [label, html] of summaries) {
      expect(html, `${label}应渲染`).not.toBe('')
      const [container = []] = collectClassTokens(html)
      expect(container).toContain('w-full')
      expect(container).toContain('px-[46px]')
      expect(container).not.toContain('pl-[46px]')
      expect(container).not.toContain('pr-[46px]')
    }
  })
})
