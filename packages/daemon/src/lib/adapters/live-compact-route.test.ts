import { describe, expect, test } from 'bun:test'
import { appendOnlyReason } from './live-compact-route'

describe('live-compact-route: 追加只读路由守卫', () => {
  test('Given mode=off 或 mode=on When 判定路由 Then 严格按强制开关返回', () => {
    const protectedMsg = {
      role: 'assistant',
      api: 'anthropic-messages',
      content: [{ type: 'redacted_thinking', data: 'opaque' }],
    }
    expect(appendOnlyReason('off', { id: 'o3', api: 'openai-responses' }, [protectedMsg])).toBeUndefined()
    expect(appendOnlyReason('on', { id: 'deepseek-v4.1-flash', api: 'openai-completions' }, [])).toBe('forced')
  })

  test('Given openai-completions 明文思考块 When thinkingSignature 为源字段名 Then 放行（P0 修复）', () => {
    for (const field of ['reasoning_content', 'reasoning', 'reasoning_text', '  reasoning_content  ']) {
      const msg = {
        role: 'assistant',
        api: 'openai-completions',
        content: [
          { type: 'thinking', thinking: 'step by step', thinkingSignature: field },
          { type: 'text', text: 'done' },
        ],
      }
      expect(appendOnlyReason('auto', { id: 'deepseek-r1', api: 'openai-completions' }, [msg])).toBeUndefined()
    }
  })

  test('Given openai-completions OpenRouter JSON 数组 thinkingSignature When 无签名项放行、有签名项拦截、非法 JSON/空数组 fail-closed', () => {
    const unsigned = {
      role: 'assistant',
      api: 'openai-completions',
      content: [
        {
          type: 'thinking',
          thinking: 'plain',
          thinkingSignature: JSON.stringify([{ type: 'reasoning.text', text: 'hello' }]),
        },
      ],
    }
    expect(appendOnlyReason('auto', { id: 'openrouter/model', api: 'openai-completions' }, [unsigned])).toBeUndefined()

    const signed = {
      role: 'assistant',
      api: 'openai-completions',
      content: [
        {
          type: 'thinking',
          thinking: 'enc',
          thinkingSignature: JSON.stringify([{ type: 'reasoning.encrypted', encrypted_content: 'enc123' }]),
        },
      ],
    }
    expect(appendOnlyReason('auto', { id: 'openrouter/model', api: 'openai-completions' }, [signed])).toBe('protected-replay')

    const malformed = {
      role: 'assistant',
      api: 'openai-completions',
      content: [{ type: 'thinking', thinking: 'bad', thinkingSignature: '[{not-json' }],
    }
    expect(appendOnlyReason('auto', { id: 'openrouter/model', api: 'openai-completions' }, [malformed])).toBe('protected-replay')

    const emptyArray = {
      role: 'assistant',
      api: 'openai-completions',
      content: [{ type: 'thinking', thinking: 'empty', thinkingSignature: '[]' }],
    }
    expect(appendOnlyReason('auto', { id: 'openrouter/model', api: 'openai-completions' }, [emptyArray])).toBe('protected-replay')

    const copilotObject = {
      role: 'assistant',
      api: 'openai-completions',
      content: [{ type: 'thinking', thinking: 'obj', thinkingSignature: '{"reasoning_opaque":"abc"}' }],
    }
    expect(appendOnlyReason('auto', { id: 'copilot/model', api: 'openai-completions' }, [copilotObject])).toBe('protected-replay')
  })

  test('Given 非 openai-completions 协议 When 携带非空 thinkingSignature 或 Anthropic 签名 Then 一律拦截', () => {
    const anthropicThinking = {
      role: 'assistant',
      api: 'anthropic-messages',
      content: [{ type: 'thinking', thinking: 'plan', thinkingSignature: 'reasoning_content' }],
    }
    expect(appendOnlyReason('auto', { id: 'claude-sonnet-4-6', api: 'anthropic-messages' }, [anthropicThinking])).toBe('protected-replay')

    const anthropicRedacted = {
      role: 'assistant',
      api: 'anthropic-messages',
      content: [{ type: 'redacted_thinking', data: 'cipher' }],
    }
    expect(appendOnlyReason('auto', { id: 'claude-sonnet-4-6', api: 'anthropic-messages' }, [anthropicRedacted])).toBe('protected-replay')

    const flagRedacted = {
      role: 'assistant',
      api: 'openai-completions',
      content: [{ type: 'reasoning', redacted: true }],
    }
    expect(appendOnlyReason('auto', { id: 'deepseek-r1', api: 'openai-completions' }, [flagRedacted])).toBe('protected-replay')
  })

  test('Given 顶层或块级 reasoning_opaque / reasoning_details / reasoningDetails When 含受保护字段 Then 拦截', () => {
    const topOpaque = {
      role: 'assistant',
      api: 'openai-completions',
      reasoning_opaque: 'tok_opaque',
      content: [{ type: 'text', text: 'ok' }],
    }
    expect(appendOnlyReason('auto', undefined, [topOpaque])).toBe('protected-replay')

    const camelDetails = {
      role: 'assistant',
      api: 'openai-completions',
      reasoningDetails: [{ signature: 'sig_1' }],
      content: [{ type: 'text', text: 'ok' }],
    }
    expect(appendOnlyReason('auto', undefined, [camelDetails])).toBe('protected-replay')

    const userOpaqueIgnored = {
      role: 'user',
      reasoning_opaque: 'ignored',
      content: [{ type: 'text', text: 'hi' }],
    }
    expect(appendOnlyReason('auto', undefined, [userOpaqueIgnored])).toBeUndefined()
  })

  test('Given Google thoughtSignature 与 textSignature When 区分协议 Then Google textSignature 拦截而其它协议放行', () => {
    const googleTextSig = {
      role: 'assistant',
      api: 'google-generative-ai',
      content: [{ type: 'text', text: 'answer', textSignature: 'gsig_1' }],
    }
    expect(appendOnlyReason('auto', { id: 'gemini-2.5-pro', api: 'google-generative-ai' }, [googleTextSig])).toBe('protected-replay')

    const vertexTextSig = {
      role: 'assistant',
      api: 'google-vertex',
      content: [{ type: 'text', text: 'answer', textSignature: 'vsig_1' }],
    }
    expect(appendOnlyReason('auto', { id: 'gemini-2.5-pro', api: 'google-vertex' }, [vertexTextSig])).toBe('protected-replay')

    const openaiTextId = {
      role: 'assistant',
      api: 'openai-completions',
      content: [{ type: 'text', text: 'answer', textSignature: 'msg_123' }],
    }
    expect(appendOnlyReason('auto', { id: 'gpt-4o', api: 'openai-completions' }, [openaiTextId])).toBeUndefined()

    const toolCallThoughtSig = {
      role: 'assistant',
      api: 'google-generative-ai',
      content: [{ type: 'toolCall', id: 'c1', name: 'bash', thoughtSignature: 'tsig_1' }],
    }
    expect(appendOnlyReason('auto', undefined, [toolCallThoughtSig])).toBe('protected-replay')
  })

  test('Given pi-ai v2 source.replayState When 元数据完整匹配且含签名 reasoning Then 拦截，否则放行', () => {
    const validReplay = {
      role: 'assistant',
      source: {
        kind: 'model',
        provider: 'openai',
        model: 'gpt-5.4',
        replayState: {
          response: {
            kind: 'pi-ai',
            version: 2,
            api: 'openai-responses',
            provider: 'openai',
            model: 'gpt-5.4',
          },
          blocks: [
            { type: 'reasoning', encrypted_content: 'enc_blob' },
            { type: 'text' },
          ],
        },
      },
      content: [{ type: 'reasoning' }, { type: 'text', text: 'done' }],
    }
    expect(appendOnlyReason('auto', { id: 'gpt-5.4', api: 'openai-completions' }, [validReplay])).toBe('protected-replay')

    const mismatchedModel = {
      ...validReplay,
      source: {
        ...validReplay.source,
        model: 'other-model',
      },
    }
    expect(appendOnlyReason('auto', { id: 'gpt-5.4', api: 'openai-completions' }, [mismatchedModel])).toBeUndefined()

    const mismatchedBlocks = {
      ...validReplay,
      content: [{ type: 'text', text: 'done' }],
    }
    expect(appendOnlyReason('auto', { id: 'gpt-5.4', api: 'openai-completions' }, [mismatchedBlocks])).toBeUndefined()
  })

  test('Given Responses API 路由上的 o3/o4/gpt-6.2+ 模型 When 判定路由 Then 返回 responses', () => {
    expect(appendOnlyReason('auto', { id: 'openai/o3', api: 'openai-responses' }, [])).toBe('responses')
    expect(appendOnlyReason('auto', { id: 'o4-mini', api: 'azure-openai-responses' }, [])).toBe('responses')
    expect(appendOnlyReason('auto', { id: 'gpt-6.2', api: 'responses' }, [])).toBe('responses')
    expect(appendOnlyReason('auto', { id: 'gpt-7', api: 'openai-responses' }, [])).toBe('responses')
    expect(appendOnlyReason('auto', { id: 'gpt-6.1', api: 'openai-responses' }, [])).toBeUndefined()
    expect(appendOnlyReason('auto', { id: 'gpt-5.4', api: 'openai-responses' }, [])).toBeUndefined()
    expect(appendOnlyReason('auto', { id: 'o3', api: 'openai-completions' }, [])).toBeUndefined()
  })
})
