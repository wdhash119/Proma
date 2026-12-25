// @proma/live-compact 统一出口。
//
// 本包托管 Proma 第一方维护的 Live Compact 算法层（plan / select / cooldown / recall），
// 供 apps/electron 内的胶层调用。基线是 carrotciallo/pi-live-compact 0.21.0
// （commit dfbfe70，port 自 dsh-live-compact 1.1.20–1.1.23），加上 PORTING.md 登记的
// Proma 补丁（#43/#53 卡片落点与识别、#54 单调地板、#55 callFilePath 与 CallInfo.filePath
// 字段保留、#56 卡片尺寸门的估算器注入、#59 截断窗口的全量 prefix 基数、#60 截断窗口的
// 左侧未压缩量基数、#62 复用 toolCallId 配对、#64/#65 轮中小切与阈值锚点、
// #66 代理对安全截断与 Latin-1 估算快路、#68 轮中待办保护与系统地板、
// #69 Penro Loop v1.2.0 策略核源码引入（Apache-2.0 衍生部分见 NOTICE/LICENSE-PENRO））。
// #59 与 #60 是两种口径、不能互相替代：#59 是左侧全部 token（卡片用量与 1% 门），
// #60 是左侧最新 checkpoint 之后的非 checkpoint token（单调地板）。#49 的 CJK 估算
// 字符类在 0.17.0 上游已一致，只剩本包测试台账，不再算代码差异。
//
// 约束：
// 1. 运行时不再在线同步上游；UPSTREAM.json 与漂移脚本已删除。算法改动仍须在
//    PORTING.md 登记、重跑包测试，并执行 `bun run types:generate`。
// 2. 能在胶层解决的问题优先改胶层，不要改 vendored 文件。
// 3. 本文件是 Proma 自有文件，允许维护；但只做再导出，不写业务逻辑。
// 4. 四件之间无同名导出（select 从 plan 只 import、不 re-export），因此用
//    `export *` 即可；未来若引入重名，这里会直接报错，需改成显式命名再导出。
// 5. 上游的宿主胶层（extensions/live-compact.ts）不在本包内，由 Proma 用类型安全
//    的方式重写，因此不导出任何 Pi 扩展入口。

export * from "./plan.ts";
export * from "./select.ts";
export * from "./cooldown.ts";
export * from "./recall.ts";
export * from "./penro.ts";
export * from "./penro-fold.ts";