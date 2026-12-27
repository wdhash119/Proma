export type {
  WorkspaceBackend,
  BackendStat,
  BackendDirEntry,
  BackendReadOptions,
  BackendWriteOptions,
  BackendMkdirOptions,
  BackendReaddirOptions,
  BackendGrepRequest,
  BackendGrepMatch,
  BackendGrepResult,
  BackendFindRequest,
  BackendFindResult,
  ShellFlavor,
  ShellExecRequest,
  ShellExecResult,
} from './backend.ts'
export { FileMutationLock } from './file-mutation-lock.ts'
export {
  LocalWorkspaceBackend,
  DEFAULT_SHELL_TIMEOUT_MS,
  DEFAULT_MAX_SHELL_OUTPUT_BYTES,
  globToRegExp,
  truncateTailBytes,
} from './local-backend.ts'
export type {
  LocalShellKind,
  LocalShellConfig,
  LocalWorkspaceBackendOptions,
} from './local-backend.ts'
export { ToolRegistry } from './tool-registry.ts'
export type {
  ToolRegistryOptions,
  ToolSearchMatch,
  ToolSearchResult,
} from './tool-registry.ts'
export { ToolRuntime, EXCLUSIVE_TOOL_RULES } from './tool-runtime.ts'
export type {
  ToolArgumentValidator,
  ToolPermissionContext,
  ToolPermissionDecision,
  CanUseTool,
  ToolRuntimeOptions,
  ToolBeforeCallInfo,
  ToolBeforeCallResult,
  ToolAfterCallInfo,
  ToolExecutionObserver,
  ToolBatchContext,
  KernelToolCallOutcome,
} from './tool-runtime.ts'
export {
  createBuiltinTools,
  createReadTool,
  createWriteTool,
  createEditTool,
  createBashTool,
  createPowershellTool,
  createGrepTool,
  createFindTool,
  createLsTool,
  applyEditsToContent,
  generateUnifiedDiff,
  normalizeForFuzzyMatch,
  detectImageMimeType,
  READ_DEFAULT_LIMIT,
  READ_MAX_BYTES,
} from './builtin/index.ts'
export type { EditBlock, EditOutcome } from './builtin/index.ts'
