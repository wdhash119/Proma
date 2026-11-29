/**
 * Pi 模型配置诊断。
 *
 * Proma 为每个会话创建受管 ModelRuntime；直接读取其 getError() 即可获得
 * createAgentSessionServices().diagnostics 使用的 models.json 错误来源，
 * 无需为了 warning 再触发一次完整 provider refresh。
 */

export interface PiModelConfigDiagnosticsSource {
  getError: () => string | undefined
}

/** 提取配置/组合错误，排除临时可用性探测失败，避免把离线误报成配置错误。 */
export function extractModelConfigWarning(error: string | undefined): string | undefined {
  if (!error) return undefined
  const segments = error
    .split(/\r?\n\r?\n/)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0 && !segment.startsWith('Availability refresh:'))
  return segments.length > 0 ? segments.join('\n\n') : undefined
}

/**
 * 创建跨 query 复用的去重报告器。Pi 每个用户轮次都会重建 runtime，
 * 同一条全局配置错误不应在每轮重复刷屏。
 */
export function createPiModelConfigWarningReporter(
  onWarning: (message: string) => void = (message) => {
    console.warn(`[Pi SDK] 模型配置诊断: ${message}`)
  },
): (source: PiModelConfigDiagnosticsSource) => void {
  const reported = new Set<string>()

  return (source) => {
    let warning: string | undefined
    try {
      warning = extractModelConfigWarning(source.getError())
    } catch {
      // 诊断是观测路径，读取失败不能阻断真实会话。
      return
    }
    if (!warning) return
    // Proma 自注册 provider id 含 sessionId；去重时归一化，展示仍保留原始文案。
    const dedupeKey = warning.replace(/Provider "proma-[^"]+"/g, 'Provider "proma-<session>"')
    if (reported.has(dedupeKey)) return
    // 防止长期运行中不同错误文案无限积累；超出上限后重新报告当前有效集合。
    if (reported.size >= 8) reported.clear()
    reported.add(dedupeKey)
    onWarning(warning)
  }
}
