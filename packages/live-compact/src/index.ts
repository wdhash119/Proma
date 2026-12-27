// @proma/live-compact 统一出口。
//
// 本包托管 Proma 精简后的严格 TypeScript Live Compact 算法层：
// - text-utils.ts：安全截断、Latin-1/CJK token 估算、失败与退出码识别、工具参数提取
// - local-cut.ts：单 toolResult 就地裁剪与自适应当前用户任务护栏（L2）
// - read-targets.ts：工具调用真实文件/归档重读识别（支持 Windows/POSIX）
// - cooldown.ts：官方压缩冷却（身份规则 + 可选时间窗）
// - penro.ts：Penro Loop v1.2.0 统一策略核（定价、Ski-Rental、回读观测、安静轮衰减）
// - penro-fold.ts：阶段折叠纯规划/校验与目录生成（L3，支持 A..B 区间简写）
// - structure-view.ts：紧凑 JSON 与超长单行的无损可读排版视图（@@json-layout / @@continued）

export * from './text-utils.ts'
export * from './local-cut.ts'
export * from './read-targets.ts'
export * from './cooldown.ts'
export * from './penro.ts'
export * from './penro-fold.ts'
export * from './structure-view.ts'
