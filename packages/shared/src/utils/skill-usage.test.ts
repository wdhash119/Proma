import { describe, expect, test } from 'bun:test'
import type { SDKMessage } from '../types/agent'
import { collectSkillActivations, createSkillActivationFromPath } from './skill-usage'

describe('Skill activation path recognition', () => {
  test('recognizes workspace, bundled builtin and user-global SKILL.md paths', () => {
    expect(createSkillActivationFromPath('C:\\Users\\u\\.proma\\agent-workspaces\\w\\skills\\local\\SKILL.md', 'explicit')?.slug)
      .toBe('local')
    expect(createSkillActivationFromPath('/Users/u/proma/resources/default-skills/pdf/SKILL.md', 'explicit', 'pdf')?.slug)
      .toBe('pdf')
    expect(createSkillActivationFromPath('C:\\Users\\u\\.AGENTS\\skills\\docx\\SKILL.md', 'read')?.slug)
      .toBe('docx')
  })

  test('records a successful Read of a shared builtin SKILL.md without a workspace locator', () => {
    const messages = [
      {
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: '/app/resources/default-skills/docx/SKILL.md' } },
          ],
        },
      },
      {
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'read-1', is_error: false },
          ],
        },
      },
    ] as unknown as SDKMessage[]

    const activations = collectSkillActivations(messages, { workspaceSlug: 'demo', workspaceSkillsRoot: '/home/u/.proma/agent-workspaces/demo/skills' })
    expect(activations).toHaveLength(1)
    expect(activations[0]).toMatchObject({ slug: 'docx', sources: ['read'] })
    expect(activations[0]?.workspaceSlug).toBeUndefined()
    expect(activations[0]?.workspaceSkillPath).toBeUndefined()
  })

  test('ignores failed Read results so failed reads do not become activation chips', () => {
    const messages = [
      {
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', id: 'read-2', name: 'Read', input: { file_path: '/app/resources/default-skills/pdf/SKILL.md' } },
          ],
        },
      },
      {
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'read-2', is_error: true },
          ],
        },
      },
    ] as unknown as SDKMessage[]

    expect(collectSkillActivations(messages)).toEqual([])
  })
})
