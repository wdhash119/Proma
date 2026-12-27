/**
 * 内核 JSON 基础值类型。
 *
 * 结构与 `@earendil-works/pi-ai` 的 `JsonValue` / `JsonObject` 兼容，
 * 方便网关在不做深拷贝转换的前提下把内核消息适配到 pi-ai 请求上下文。
 */
export type KernelJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly KernelJsonValue[]
  | KernelJsonObject

export interface KernelJsonObject {
  [key: string]: KernelJsonValue
}
