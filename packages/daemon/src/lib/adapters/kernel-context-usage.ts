/** Live Compact 适配层入口：上下文占用解析已下沉到 @proma/agent-kernel 统一实现。 */
export {
  estimateContextMessageTokens as estimateKernelMessageTokens,
  estimateProjectedContextTokens as estimateKernelContextUsageTokens,
} from '@proma/agent-kernel'
