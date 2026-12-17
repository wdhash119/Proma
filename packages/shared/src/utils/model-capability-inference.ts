/**
 * 模型能力自动推断（基于模型 ID 家族与模态特征）。
 *
 * Pi 内置目录只收录部分官方模型，面对新发布模型、第三方网关前缀（如 `openai/gpt-5`）、
 * 国内新系列（Qwen4 / GLM-5.x / MiniMax-M4 / MiMo-V2.6 / DeepSeek-V4 / Doubao-Seed）
 * 以及图像、视频、音频专用模型时容易漏检。本模块提供统一的静态推断规则，
 * 供主进程能力摘要与渲染层分类筛选共用；未知模型返回 undefined，保持保守回落语义。
 */

import type { ModelCategory, ModelModality } from '../types/channel'
import { inferCodexAlignedGPT5ContextWindow } from './context-window'
import { getGeminiModelCapability } from './gemini-model-capabilities'

export interface InferredModelCapabilities {
  category: ModelCategory
  contextWindow?: number
  maxOutputTokens?: number
  inputModalities: ModelModality[]
  outputModalities: ModelModality[]
  reasoning?: boolean
}

const KNOWN_NAMESPACE_PREFIXES = /^(?:models|openai|anthropic|google|deepseek|qwen|dashscope|z-ai|zhipu|moonshotai|moonshot|minimax|xiaomi|x-ai|xai|meta-llama|meta|mistralai|mistral|bytedance|volcengine|doubao|tencent|hunyuan|stepfun|black-forest-labs|stabilityai|runwayml|klingai|luma|suno|elevenlabs|pro|free)\//i

/** 剥离常见网关命名空间前缀与旧版 [1m] 后缀，返回小写模型核心 ID。 */
export function normalizeModelIdForInference(modelId: string | undefined): string {
  if (!modelId) return ''
  let normalized = modelId.trim().toLowerCase()
  // 兼容多层前缀，例如 `pro/openai/gpt-5`
  for (let i = 0; i < 3; i++) {
    const stripped = normalized.replace(KNOWN_NAMESPACE_PREFIXES, '')
    if (stripped === normalized) break
    normalized = stripped
  }
  return normalized.replace(/\[1m\]$/i, '').trim()
}

/** 将 token 数格式化为紧凑展示（如 1M、512K、200K、64K、8K）。 */
export function formatCompactTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0'
  if (tokens >= 1_000_000) {
    // 常见二进制边界（1_048_576 → 1M, 2_097_152 → 2M）
    const binaryM = tokens / 1_048_576
    if (Number.isInteger(binaryM)) return `${binaryM}M`
    const m = tokens / 1_000_000
    const rounded = Math.round(m * 10) / 10
    if (Math.abs(rounded - Math.round(rounded)) < 0.06) return `${Math.round(rounded)}M`
    return `${rounded}M`
  }
  if (tokens >= 1_000) {
    // 常见二进制边界（8192→8K, 16384→16K, 32768→32K, 65536→64K, 131072→128K, 262144→256K, 524288→512K）
    const binaryK = tokens / 1024
    if (Number.isInteger(binaryK) && [4, 8, 16, 32, 64, 128, 256, 512].includes(binaryK)) {
      return `${binaryK}K`
    }
    const decimalK = Math.round(tokens / 1000)
    return `${decimalK}K`
  }
  return String(Math.floor(tokens))
}

function matchMediaModel(m: string): InferredModelCapabilities | undefined {
  // ===== 1. 图像生成模型 =====
  if (/^gemini-[\w.-]*image/.test(m)) {
    return {
      category: 'image',
      contextWindow: 32_768,
      maxOutputTokens: 8_192,
      inputModalities: ['text', 'image'],
      outputModalities: ['text', 'image'],
      reasoning: false,
    }
  }
  if (
    /(?:^|[-_])(dall-e|gpt-image|imagen|flux|sdxl|stable-diffusion|sd3(?:\.5)?|midjourney|kolors|recraft|ideogram|seedream|cogview|qwen-image|z-image|grok-2-image|grok-imagine|jimeng-image|hunyuan-image)(?:$|[-_.\d])/.test(m)
    || /wanx[\w.-]*(?:t2i|image|v1)/.test(m)
  ) {
    const textOnlyInput = /(?:^|[-_])(dall-e-3|imagen)(?:$|[-_.\d])/.test(m)
    return {
      category: 'image',
      contextWindow: 4_096,
      maxOutputTokens: 4_096,
      inputModalities: textOnlyInput ? ['text'] : ['text', 'image'],
      outputModalities: ['image'],
      reasoning: false,
    }
  }

  // ===== 2. 视频生成模型 =====
  if (
    /(?:^|[-_])(sora|veo|kling|runway|gen-3|gen-4|pika|luma|ray-2|hailuo|minimax-video|video-01|seedance|cogvideo|vidu|pixverse|hunyuan-video|jimeng-video|skyreels|mochi)(?:$|[-_.\d])/.test(m)
    || /wanx?[\w.-]*(?:t2v|i2v)/.test(m)
    || /^wan2\./.test(m)
  ) {
    return {
      category: 'video',
      contextWindow: 4_096,
      maxOutputTokens: 4_096,
      inputModalities: ['text', 'image'],
      outputModalities: ['video'],
      reasoning: false,
    }
  }

  // ===== 3. 音频模型（ASR / TTS / 音乐 / 实时语音） =====
  // 语音转写（ASR / STT）
  if (
    /(?:^|[-_])(whisper|distil-whisper|paraformer|sensevoice|fun-asr|canary)(?:$|[-_.\d])/.test(m)
    || /transcribe/.test(m)
    || /qwen[\w.-]*asr/.test(m)
  ) {
    return {
      category: 'audio',
      contextWindow: 32_768,
      maxOutputTokens: 8_192,
      inputModalities: ['audio'],
      outputModalities: ['text'],
      reasoning: false,
    }
  }

  // 语音合成（TTS）
  if (
    /(?:^|[-_])(tts-1|cosyvoice|fish-speech|minimax-speech|speech-0[12]|speech-2|bark|eleven|f5-tts|kokoro|sambert|qwen-tts)(?:$|[-_.\d])/.test(m)
    || /(?:^|[-_])tts(?:$|[-_.\d])/.test(m)
  ) {
    return {
      category: 'audio',
      contextWindow: 8_192,
      maxOutputTokens: 8_192,
      inputModalities: ['text'],
      outputModalities: ['audio'],
      reasoning: false,
    }
  }

  // 音乐生成
  if (/(?:^|[-_])(suno|udio|lyria|music-01|music-1|musicgen)(?:$|[-_.\d])/.test(m)) {
    return {
      category: 'audio',
      contextWindow: 4_096,
      maxOutputTokens: 4_096,
      inputModalities: ['text'],
      outputModalities: ['audio'],
      reasoning: false,
    }
  }

  // 端到端语音 / 实时语音模型
  if (
    /gpt-4o[\w.-]*(?:audio|realtime)/.test(m)
    || /^gpt-realtime/.test(m)
    || /gemini-[\w.-]*(?:native-audio|live)/.test(m)
    || /(?:^|[-_])(glm-4-voice|step-audio|qwen2?-audio)(?:$|[-_.\d])/.test(m)
  ) {
    return {
      category: 'audio',
      contextWindow: 128_000,
      maxOutputTokens: 16_384,
      inputModalities: ['text', 'audio'],
      outputModalities: ['text', 'audio'],
      reasoning: false,
    }
  }

  return undefined
}

function matchChatModel(m: string): InferredModelCapabilities | undefined {
  // ===== Google Gemini 文本/多模态系列 =====
  const geminiCap = getGeminiModelCapability(m)
  if (geminiCap) {
    return {
      category: 'chat',
      contextWindow: geminiCap.contextWindow,
      maxOutputTokens: geminiCap.maxOutputTokens,
      inputModalities: ['text', 'image', 'video', 'audio'],
      outputModalities: ['text'],
      reasoning: true,
    }
  }
  if (/^gemini-3/.test(m) || /^gemini-2\.5/.test(m)) {
    return {
      category: 'chat',
      contextWindow: 1_000_000,
      maxOutputTokens: 65_536,
      inputModalities: ['text', 'image', 'video', 'audio'],
      outputModalities: ['text'],
      reasoning: true,
    }
  }
  if (/^gemini-2\.0/.test(m)) {
    return {
      category: 'chat',
      contextWindow: 1_048_576,
      maxOutputTokens: 8_192,
      inputModalities: ['text', 'image', 'video', 'audio'],
      outputModalities: ['text'],
      reasoning: /thinking/.test(m),
    }
  }
  if (/^gemini-1\.5/.test(m)) {
    return {
      category: 'chat',
      contextWindow: m.includes('pro') ? 2_097_152 : 1_048_576,
      maxOutputTokens: 8_192,
      inputModalities: ['text', 'image', 'video', 'audio'],
      outputModalities: ['text'],
      reasoning: false,
    }
  }

  // ===== Anthropic Claude 系列 =====
  if (/claude/.test(m)) {
    const is1MClaude = /claude-(?:opus-(?:4-[678]|5)|sonnet-(?:4-6|5)|fable-5)/.test(m)
    const isOpus46Plus = /claude-opus-(?:4-[678]|5)/.test(m)
    const isClaude4Plus = /claude-(?:opus|sonnet|haiku|fable)-(?:4|5)/.test(m)
    const isClaude37 = /claude-3[.-]7/.test(m)
    const isClaude35 = /claude-3[.-]5/.test(m)
    return {
      category: 'chat',
      contextWindow: is1MClaude ? 1_000_000 : 200_000,
      maxOutputTokens: isOpus46Plus
        ? 128_000
        : isClaude4Plus || isClaude37
          ? 64_000
          : isClaude35
            ? 8_192
            : 4_096,
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      reasoning: isClaude4Plus || isClaude37,
    }
  }

  // ===== OpenAI GPT / o 系列 =====
  const codexCtx = inferCodexAlignedGPT5ContextWindow(m)
  if (codexCtx !== undefined) {
    return {
      category: 'chat',
      contextWindow: codexCtx,
      maxOutputTokens: 128_000,
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      reasoning: true,
    }
  }
  if (/^gpt-6(?:$|[-_.])/.test(m)) {
    return {
      category: 'chat',
      contextWindow: 372_000,
      maxOutputTokens: 128_000,
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      reasoning: true,
    }
  }
  if (/^gpt-5(?:$|[-_.])/.test(m)) {
    return {
      category: 'chat',
      contextWindow: 400_000,
      maxOutputTokens: 128_000,
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      reasoning: true,
    }
  }
  if (/^o[34](?:$|[-_])/.test(m)) {
    return {
      category: 'chat',
      contextWindow: 200_000,
      maxOutputTokens: 100_000,
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      reasoning: true,
    }
  }
  if (/^o1(?:$|[-_])/.test(m)) {
    const isMini = m.includes('mini')
    return {
      category: 'chat',
      contextWindow: isMini ? 128_000 : 200_000,
      maxOutputTokens: isMini ? 65_536 : 100_000,
      inputModalities: isMini ? ['text'] : ['text', 'image'],
      outputModalities: ['text'],
      reasoning: true,
    }
  }
  if (/^gpt-4\.1(?:$|[-_])/.test(m)) {
    return {
      category: 'chat',
      contextWindow: 1_047_576,
      maxOutputTokens: 32_768,
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      reasoning: false,
    }
  }
  if (/^gpt-4o(?:$|[-_])/.test(m)) {
    return {
      category: 'chat',
      contextWindow: 128_000,
      maxOutputTokens: 16_384,
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      reasoning: false,
    }
  }
  if (/^gpt-4(?:$|[-_])/.test(m)) {
    return {
      category: 'chat',
      contextWindow: m.includes('turbo') || m.includes('vision') ? 128_000 : 8_192,
      maxOutputTokens: 4_096,
      inputModalities: m.includes('turbo') || m.includes('vision') ? ['text', 'image'] : ['text'],
      outputModalities: ['text'],
      reasoning: false,
    }
  }

  // ===== DeepSeek 系列 =====
  if (/^deepseek/.test(m)) {
    if (/deepseek-(?:v4|flash)/.test(m)) {
      const hasVision = /vision|flash/.test(m)
      return {
        category: 'chat',
        contextWindow: 1_000_000,
        maxOutputTokens: 65_536,
        inputModalities: hasVision ? ['text', 'image'] : ['text'],
        outputModalities: ['text'],
        reasoning: true,
      }
    }
    if (/deepseek-(?:r1|reasoner)/.test(m)) {
      return {
        category: 'chat',
        contextWindow: 128_000,
        maxOutputTokens: 64_000,
        inputModalities: ['text'],
        outputModalities: ['text'],
        reasoning: true,
      }
    }
    if (/deepseek-v3\.[12]/.test(m)) {
      return {
        category: 'chat',
        contextWindow: 128_000,
        maxOutputTokens: 64_000,
        inputModalities: ['text'],
        outputModalities: ['text'],
        reasoning: true,
      }
    }
    return {
      category: 'chat',
      contextWindow: 128_000,
      maxOutputTokens: 8_192,
      inputModalities: /vl|vision/.test(m) ? ['text', 'image'] : ['text'],
      outputModalities: ['text'],
      reasoning: /reason|think/.test(m),
    }
  }

  // ===== 通义千问 / Qwen / QwQ / QVQ 系列 =====
  if (/^(?:qwen|qwq|qvq)/.test(m)) {
    if (/omni/.test(m)) {
      return {
        category: 'chat',
        contextWindow: 128_000,
        maxOutputTokens: 16_384,
        inputModalities: ['text', 'image', 'video', 'audio'],
        outputModalities: ['text', 'audio'],
        reasoning: /qwen[34]|thinking/.test(m),
      }
    }
    if (/(?:^|[-_])vl(?:$|[-_])|^qvq/.test(m)) {
      return {
        category: 'chat',
        contextWindow: 128_000,
        maxOutputTokens: 32_768,
        inputModalities: ['text', 'image', 'video'],
        outputModalities: ['text'],
        reasoning: /^qvq|qwen[34]|thinking/.test(m),
      }
    }
    if (/qwen(?:4|3\.[5678]|3-coder-plus)/.test(m)) {
      const isCoder = /coder/.test(m)
      return {
        category: 'chat',
        contextWindow: 1_000_000,
        maxOutputTokens: 65_536,
        inputModalities: isCoder ? ['text'] : ['text', 'image'],
        outputModalities: ['text'],
        reasoning: !isCoder || /thinking/.test(m),
      }
    }
    if (/^(?:qwen3|qwq)/.test(m)) {
      return {
        category: 'chat',
        contextWindow: 131_072,
        maxOutputTokens: 32_768,
        inputModalities: ['text'],
        outputModalities: ['text'],
        reasoning: true,
      }
    }
    return {
      category: 'chat',
      contextWindow: 131_072,
      maxOutputTokens: 8_192,
      inputModalities: ['text'],
      outputModalities: ['text'],
      reasoning: /thinking/.test(m),
    }
  }

  // ===== 智谱 GLM 系列 =====
  if (/^glm-/.test(m)) {
    if (/^glm-5\.[234]/.test(m)) {
      return {
        category: 'chat',
        contextWindow: 1_000_000,
        maxOutputTokens: 131_072,
        inputModalities: ['text', 'image'],
        outputModalities: ['text'],
        reasoning: true,
      }
    }
    if (/^glm-5/.test(m)) {
      return {
        category: 'chat',
        contextWindow: 200_000,
        maxOutputTokens: 128_000,
        inputModalities: ['text', 'image'],
        outputModalities: ['text'],
        reasoning: true,
      }
    }
    const isVision = /v(?:$|[-_])|4v/.test(m)
    const is45Plus = /^glm-4\.[567]/.test(m)
    return {
      category: 'chat',
      contextWindow: 128_000,
      maxOutputTokens: is45Plus ? 96_000 : 16_384,
      inputModalities: isVision ? ['text', 'image', 'video'] : ['text'],
      outputModalities: ['text'],
      reasoning: is45Plus || /z1|thinking/.test(m),
    }
  }

  // ===== Kimi / Moonshot 系列 =====
  if (/^(?:kimi|k3$|k3-|moonshot)/.test(m)) {
    if (/^(?:kimi-)?k3(?:$|[-_.])/.test(m)) {
      return {
        category: 'chat',
        contextWindow: 1_000_000,
        maxOutputTokens: 65_536,
        inputModalities: ['text', 'image'],
        outputModalities: ['text'],
        reasoning: true,
      }
    }
    if (/kimi-k2\.[56]|kimi-for-coding/.test(m)) {
      return {
        category: 'chat',
        contextWindow: 262_144,
        maxOutputTokens: 65_536,
        inputModalities: ['text', 'image'],
        outputModalities: ['text'],
        reasoning: true,
      }
    }
    return {
      category: 'chat',
      contextWindow: 131_072,
      maxOutputTokens: 32_768,
      inputModalities: /vision/.test(m) ? ['text', 'image'] : ['text'],
      outputModalities: ['text'],
      reasoning: /thinking|k1\.5/.test(m),
    }
  }

  // ===== MiniMax 系列 =====
  if (/^minimax-/.test(m)) {
    if (/minimax-m4/.test(m)) {
      return {
        category: 'chat',
        contextWindow: 524_288,
        maxOutputTokens: 131_072,
        inputModalities: ['text', 'image'],
        outputModalities: ['text'],
        reasoning: true,
      }
    }
    if (/minimax-m[13]/.test(m)) {
      return {
        category: 'chat',
        contextWindow: 1_000_000,
        maxOutputTokens: 65_536,
        inputModalities: ['text'],
        outputModalities: ['text'],
        reasoning: true,
      }
    }
    return {
      category: 'chat',
      contextWindow: 204_800,
      maxOutputTokens: 65_536,
      inputModalities: ['text'],
      outputModalities: ['text'],
      reasoning: /m2|think/.test(m),
    }
  }

  // ===== 小米 MiMo 系列 =====
  if (/^mimo-/.test(m)) {
    const is1M = /^mimo-v2\.[56]/.test(m)
    return {
      category: 'chat',
      contextWindow: is1M ? 1_000_000 : 262_144,
      maxOutputTokens: is1M ? 128_000 : 65_536,
      inputModalities: is1M ? ['text', 'image'] : ['text'],
      outputModalities: ['text'],
      reasoning: true,
    }
  }

  // ===== 豆包 / Doubao Seed 系列 =====
  if (/^doubao/.test(m)) {
    const isSeed = /seed|1[.-][56]|2[.-]0/.test(m)
    return {
      category: 'chat',
      contextWindow: isSeed ? 256_000 : 128_000,
      maxOutputTokens: isSeed ? 32_768 : 16_384,
      inputModalities: isSeed || /vision/.test(m) ? ['text', 'image'] : ['text'],
      outputModalities: ['text'],
      reasoning: /seed|thinking/.test(m),
    }
  }

  // ===== xAI Grok 系列 =====
  if (/^grok-/.test(m)) {
    if (/^grok-4/.test(m)) {
      return {
        category: 'chat',
        contextWindow: 256_000,
        maxOutputTokens: 65_536,
        inputModalities: ['text', 'image'],
        outputModalities: ['text'],
        reasoning: true,
      }
    }
    return {
      category: 'chat',
      contextWindow: 131_072,
      maxOutputTokens: 32_768,
      inputModalities: /vision|grok-3/.test(m) ? ['text', 'image'] : ['text'],
      outputModalities: ['text'],
      reasoning: /mini|reason|think/.test(m),
    }
  }

  // ===== Meta Llama 系列 =====
  if (/^llama-?4/.test(m)) {
    return {
      category: 'chat',
      contextWindow: 1_000_000,
      maxOutputTokens: 65_536,
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      reasoning: false,
    }
  }
  if (/^llama-?3/.test(m)) {
    return {
      category: 'chat',
      contextWindow: 131_072,
      maxOutputTokens: 16_384,
      inputModalities: /vision/.test(m) ? ['text', 'image'] : ['text'],
      outputModalities: ['text'],
      reasoning: false,
    }
  }

  // ===== Mistral / Pixtral / Magistral 系列 =====
  if (/^(?:mistral|pixtral|magistral|codestral|devstral)/.test(m)) {
    return {
      category: 'chat',
      contextWindow: 131_072,
      maxOutputTokens: 32_768,
      inputModalities: /pixtral|small-3|medium-3/.test(m) ? ['text', 'image'] : ['text'],
      outputModalities: ['text'],
      reasoning: /magistral/.test(m),
    }
  }

  return undefined
}

/**
 * 基于模型 ID 自动推断模型类型与能力（上下文、最大输出、输入/输出模态、推理）。
 * 无法识别的自定义模型 ID 返回 undefined，由调用方决定保守回落。
 */
export function inferModelCapabilities(modelId: string | undefined): InferredModelCapabilities | undefined {
  const normalized = normalizeModelIdForInference(modelId)
  if (!normalized) return undefined
  return matchMediaModel(normalized) ?? matchChatModel(normalized)
}

/** 快速推断模型类型（未知模型默认归为 chat）。 */
export function inferModelCategory(modelId: string | undefined): ModelCategory {
  return inferModelCapabilities(modelId)?.category ?? 'chat'
}
