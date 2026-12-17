import { describe, expect, test } from 'bun:test'
import {
  formatCompactTokenCount,
  inferModelCapabilities,
  inferModelCategory,
  normalizeModelIdForInference,
} from './model-capability-inference'

describe('模型 ID 归一化与 token 格式化', () => {
  test('剥离常见供应商命名空间前缀与 [1m] 后缀', () => {
    expect(normalizeModelIdForInference('openai/gpt-5.4')).toBe('gpt-5.4')
    expect(normalizeModelIdForInference('models/gemini-2.5-pro')).toBe('gemini-2.5-pro')
    expect(normalizeModelIdForInference('anthropic/claude-opus-4-6[1m]')).toBe('claude-opus-4-6')
    expect(normalizeModelIdForInference('pro/deepseek/deepseek-r1')).toBe('deepseek-r1')
  })

  test('紧凑格式化常见上下文与输出 token 数', () => {
    expect(formatCompactTokenCount(1_000_000)).toBe('1M')
    expect(formatCompactTokenCount(1_048_576)).toBe('1M')
    expect(formatCompactTokenCount(2_097_152)).toBe('2M')
    expect(formatCompactTokenCount(524_288)).toBe('512K')
    expect(formatCompactTokenCount(200_000)).toBe('200K')
    expect(formatCompactTokenCount(131_072)).toBe('128K')
    expect(formatCompactTokenCount(65_536)).toBe('64K')
    expect(formatCompactTokenCount(8_192)).toBe('8K')
  })
})

describe('图像 / 视频 / 音频模型识别', () => {
  test('识别常见图像生成模型与模态', () => {
    expect(inferModelCapabilities('gpt-image-1')).toMatchObject({
      category: 'image',
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      reasoning: false,
    })
    expect(inferModelCapabilities('imagen-4.0-generate-001')).toMatchObject({
      category: 'image',
      inputModalities: ['text'],
      outputModalities: ['image'],
    })
    expect(inferModelCapabilities('gemini-2.5-flash-image')).toMatchObject({
      category: 'image',
      inputModalities: ['text', 'image'],
      outputModalities: ['text', 'image'],
    })
    expect(inferModelCategory('black-forest-labs/flux-1.1-pro')).toBe('image')
    expect(inferModelCategory('seedream-3.0')).toBe('image')
  })

  test('识别常见视频生成模型与模态', () => {
    expect(inferModelCapabilities('sora-2')).toMatchObject({
      category: 'video',
      inputModalities: ['text', 'image'],
      outputModalities: ['video'],
      reasoning: false,
    })
    expect(inferModelCategory('veo-3.0-generate-001')).toBe('video')
    expect(inferModelCategory('kling-v2-master')).toBe('video')
    expect(inferModelCategory('seedance-1.0-pro')).toBe('video')
    expect(inferModelCategory('wan2.1-t2v-14b')).toBe('video')
  })

  test('识别常见音频（ASR / TTS / 音乐 / 实时语音）模型与模态', () => {
    expect(inferModelCapabilities('whisper-1')).toMatchObject({
      category: 'audio',
      inputModalities: ['audio'],
      outputModalities: ['text'],
    })
    expect(inferModelCapabilities('tts-1-hd')).toMatchObject({
      category: 'audio',
      inputModalities: ['text'],
      outputModalities: ['audio'],
    })
    expect(inferModelCapabilities('gpt-4o-realtime-preview')).toMatchObject({
      category: 'audio',
      inputModalities: ['text', 'audio'],
      outputModalities: ['text', 'audio'],
    })
    expect(inferModelCapabilities('lyria-002')).toMatchObject({
      category: 'audio',
      inputModalities: ['text'],
      outputModalities: ['audio'],
    })
    expect(inferModelCategory('cosyvoice-v2')).toBe('audio')
  })
})

describe('对话与多模态大模型识别', () => {
  test('识别带前缀与最新家族的上下文、输出、模态和思考能力', () => {
    expect(inferModelCapabilities('anthropic/claude-opus-4-6')).toMatchObject({
      category: 'chat',
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      reasoning: true,
    })
    expect(inferModelCapabilities('google/gemini-2.5-pro')).toMatchObject({
      category: 'chat',
      contextWindow: 1_000_000,
      maxOutputTokens: 65_536,
      inputModalities: ['text', 'image', 'video', 'audio'],
      outputModalities: ['text'],
      reasoning: true,
    })
    expect(inferModelCapabilities('qwen3.5-plus')).toMatchObject({
      category: 'chat',
      contextWindow: 1_000_000,
      maxOutputTokens: 65_536,
      inputModalities: ['text', 'image'],
      reasoning: true,
    })
    expect(inferModelCapabilities('qwen2.5-omni-7b')).toMatchObject({
      category: 'chat',
      inputModalities: ['text', 'image', 'video', 'audio'],
      outputModalities: ['text', 'audio'],
    })
    expect(inferModelCapabilities('glm-5.3')).toMatchObject({
      category: 'chat',
      contextWindow: 1_000_000,
      maxOutputTokens: 131_072,
      reasoning: true,
    })
    expect(inferModelCapabilities('MiniMax-M4')).toMatchObject({
      category: 'chat',
      contextWindow: 524_288,
      maxOutputTokens: 131_072,
      reasoning: true,
    })
    expect(inferModelCapabilities('deepseek/deepseek-r1')).toMatchObject({
      category: 'chat',
      contextWindow: 128_000,
      maxOutputTokens: 64_000,
      inputModalities: ['text'],
      reasoning: true,
    })
  })

  test('完全未知的模型 ID 返回 undefined（不误报已识别）', () => {
    expect(inferModelCapabilities('totally-unknown-model-xyz')).toBeUndefined()
    expect(inferModelCategory('totally-unknown-model-xyz')).toBe('chat')
  })
})
