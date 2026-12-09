/**
 * 按 1024 进制格式化字节数（B / KB / MB / GB）。
 *
 * 仓库中 WorkspaceMemoryTab、WorkspaceMemoryWindowApp、EnvironmentCheckCard
 * 各有一份简化实现（无 GB 档、无非法值守卫）；本函数是唯一的完整版本，
 * `settings/data-management.ts` 亦从本文件复用。
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}