import { describe, expect, test } from 'bun:test'
import type { ReasoningProfile } from '@proma/shared'
import { injectOpenAIReasoningLevel } from './pi-openai-reasoning-request-settings'

/** 构造带 openai-responses encoding 的测试 profile；effortMap 由各用例自行注入。 */
function makeProfile(effortMap: Record<string, string | null>): ReasoningProfile {
  return {
    id: 'openai-reasoning-standard',
    levels: ['low', 'high'],
    defaultLevel: 'high',
    normalize: (level) => level ?? 'high',
    encodings: {
      'openai-responses': {
        kind: 'openai-reasoning-effort',
        effortMap,
      },
    },
  }
}

describe('injectOpenAIReasoningLevel effort 映射语义', () => {
  test('Given effortMap 显式映射 null When 请求该档位 Then 不下发 reasoning 字段', () => {
    const payload = { model: 'gpt-5.5' }
    const result = injectOpenAIReasoningLevel(payload, {
      profile: makeProfile({ low: 'low', high: null }),
      thinkingLevel: 'high',
    })
    expect(result).toEqual(payload)
    expect(result).not.toHaveProperty('reasoning')
  })

  test('Given effortMap 缺少该档位 key When 请求该档位 Then 回落用档位名作为 effort', () => {
    const result = injectOpenAIReasoningLevel({ model: 'gpt-5.5' }, {
      profile: makeProfile({ low: 'low' }),
      thinkingLevel: 'high',
    })
    expect(result).toEqual({ model: 'gpt-5.5', reasoning: { effort: 'high' } })
  })

  test('Given effortMap 显式映射字符串 When 请求该档位 Then 使用映射值', () => {
    const result = injectOpenAIReasoningLevel({ model: 'gpt-5.5' }, {
      profile: makeProfile({ low: 'low', high: 'high' }),
      thinkingLevel: 'high',
    })
    expect(result).toEqual({ model: 'gpt-5.5', reasoning: { effort: 'high' } })
  })
})