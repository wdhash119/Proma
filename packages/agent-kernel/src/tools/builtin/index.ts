import type { KernelToolDefinition } from '../../types/tool.ts'
import type { WorkspaceBackend } from '../backend.ts'
import { createEditTool } from './edit.ts'
import { createFindTool } from './find.ts'
import { createGrepTool } from './grep.ts'
import { createLsTool } from './ls.ts'
import { createReadTool } from './read.ts'
import { createBashTool, createPowershellTool } from './shell.ts'
import { createWriteTool } from './write.ts'

export { createReadTool, detectImageMimeType, READ_DEFAULT_LIMIT, READ_MAX_BYTES } from './read.ts'
export { createWriteTool } from './write.ts'
export { createEditTool } from './edit.ts'
export { applyEditsToContent, generateUnifiedDiff, normalizeForFuzzyMatch } from './edit-engine.ts'
export type { EditBlock, EditOutcome } from './edit-engine.ts'
export { createBashTool, createPowershellTool } from './shell.ts'
export { createGrepTool } from './grep.ts'
export { createFindTool } from './find.ts'
export { createLsTool } from './ls.ts'

/** 创建 7 个内置开发工具（read/write/edit/bash/powershell/grep/find/ls）。 */
export function createBuiltinTools(backend: WorkspaceBackend): KernelToolDefinition[] {
  return [
    createReadTool(backend),
    createWriteTool(backend),
    createEditTool(backend),
    createBashTool(backend),
    createPowershellTool(backend),
    createGrepTool(backend),
    createFindTool(backend),
    createLsTool(backend),
  ]
}
