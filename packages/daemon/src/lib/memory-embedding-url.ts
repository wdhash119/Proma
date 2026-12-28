/**
 * 本地 / 同局域网 Embedding 服务地址校验与端点解析（纯函数、无外部依赖）。
 *
 * 独立成模块以避免 settings-service 与 memory-local-embedding 之间出现循环依赖。
 * 隐私边界：仅允许本机回环（localhost / 127.0.0.1 / [::1]）或同局域网私有地址
 * （RFC 1918 10.x / 172.16-31.x / 192.168.x、Link-Local 169.254.x、IPv6 ULA/LLA、.local/.lan/.internal/.home.arpa
 * 或无点内网主机名），严格拦截公网域名与公网 IP。
 */

const DEFAULT_SCHEME = 'http:'
const DEFAULT_HOST = '127.0.0.1'
const DEFAULT_OPENAI_COMPAT_PORT = 8000

export const DEFAULT_LOCAL_EMBEDDING_BASE_URL = `${DEFAULT_SCHEME}//${DEFAULT_HOST}:${DEFAULT_OPENAI_COMPAT_PORT}/v1`
export const DEFAULT_LOCAL_EMBEDDING_MODEL = 'bge-m3'

const ALLOWED_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])
const LAN_HOSTNAME_SUFFIXES = ['.local', '.lan', '.internal', '.home.arpa']

function parseIpv4Octets(hostname: string): [number, number, number, number] | null {
  const parts = hostname.split('.')
  if (parts.length !== 4) return null
  const octets: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const value = Number(part)
    if (!Number.isInteger(value) || value < 0 || value > 255) return null
    octets.push(value)
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!]
}

function isPrivateOrLanHostname(rawHostname: string): boolean {
  const hostname = rawHostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!hostname) return false
  if (ALLOWED_LOOPBACK_HOSTS.has(rawHostname.toLowerCase()) || ALLOWED_LOOPBACK_HOSTS.has(hostname)) {
    return true
  }

  // IPv4 私有网段与链路本地网段：127.0.0.0/8, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 169.254.0.0/16
  const ipv4 = parseIpv4Octets(hostname)
  if (ipv4) {
    const [a, b] = ipv4
    if (a === 127 || a === 10) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 169 && b === 254) return true
    return false
  }

  // IPv6 回环、ULA（fc00::/7）与链路本地（fe80::/10）
  if (hostname.includes(':')) {
    return (
      hostname === '::1' ||
      hostname.startsWith('fc') ||
      hostname.startsWith('fd') ||
      hostname.startsWith('fe80:')
    )
  }

  // 局域网 mDNS / 内网后缀或无点单段主机名（如 ws-devguet）
  if (LAN_HOSTNAME_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) {
    return true
  }
  if (!hostname.includes('.') && /^[a-z0-9-]+$/i.test(hostname)) {
    return true
  }

  return false
}

/**
 * 校验并规范化本地 / 同局域网 Embedding 服务地址：
 * 仅允许本机回环或局域网私有地址，禁止公网地址。
 */
export function assertLocalEmbeddingUrl(rawUrl?: string): string {
  const trimmed = (rawUrl ?? '').trim()
  if (!trimmed) return DEFAULT_LOCAL_EMBEDDING_BASE_URL

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('本地/局域网 Embedding 服务地址格式无效，请提供合法的本机或局域网地址')
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Embedding 服务地址仅支持 http 或 https 协议')
  }

  if (!isPrivateOrLanHostname(parsed.hostname)) {
    throw new Error('Embedding 语义路仅允许本机回环或同局域网私有地址（如 localhost / 127.0.0.1 / 192.168.x.x / 10.x.x.x），禁止向公网发送记忆正文')
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, '')
  return `${parsed.origin}${normalizedPath}`
}

/** 根据用户配置的基地址解析 OpenAI 兼容 `/v1/embeddings` 完整端点（避免重复拼接 `/v1`）。 */
export function resolveOpenAiEmbeddingsEndpoint(normalizedBaseUrl: string): string {
  const lower = normalizedBaseUrl.toLowerCase()
  if (lower.endsWith('/embeddings')) return normalizedBaseUrl
  if (lower.endsWith('/v1')) return `${normalizedBaseUrl}/embeddings`
  return `${normalizedBaseUrl}/v1/embeddings`
}

/** 根据用户配置的基地址解析 Ollama `/api/embed` 回退端点。 */
export function resolveOllamaEmbedEndpoint(normalizedBaseUrl: string): string {
  const stripped = normalizedBaseUrl.replace(/\/v1(\/embeddings)?$/i, '')
  return `${stripped}/api/embed`
}
