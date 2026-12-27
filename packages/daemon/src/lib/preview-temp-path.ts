import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 应用管理的临时预览目录：剪贴板长文本草稿、Office/PDF 临时页面都写在这里。
 * 该目录由主进程写入，不在会话 cwd 下，但需要通过常规内联预览接口读取。
 */
export function getPreviewTempDir(): string {
  return join(tmpdir(), 'proma-preview')
}
