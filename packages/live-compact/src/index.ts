// @proma/live-compact 统一出口。
//
// 本包托管上游 pi-live-compact 的算法层（plan / select / cooldown / recall），供
// Proma 自有胶层（apps/electron 内的 live compact 扩展工厂）调用。基线是上游
// 0.12.0（commit 6da2d086f111171446e0eda610527732b1800f4a）加上已在
// UPSTREAM.json / PORTING.md 登记的 Proma 补丁（当前只有 #43：plan.ts 与 select.ts）。
// 包自身版本（@proma/live-compact）是 Proma 的补丁版本，与上游基线版本不必对齐。
//
// 约束：
// 1. 上游算法四件不得**未登记**手改：确有需要改动时，必须同步更新 UPSTREAM.json
//    的 integrity 条目与 PORTING.md 台账，并跑 `bun run check:live-compact-upstream`。
//    这是设置页“同步上游”能力的前提（同步只替换算法四件，胶层随 App 发版）。
// 2. 能在胶层解决的问题优先改胶层，不要改 vendored 文件。
// 3. 本文件是 Proma 自有文件，允许维护；但只做再导出，不写业务逻辑。
// 4. 四件之间无同名导出（select 从 plan 只 import、不 re-export），因此用
//    `export *` 即可；未来上游同步若引入重名，这里会直接报错，需改成显式命名
//    再导出并在 UPSTREAM.json 记录。
// 5. 上游的宿主胶层（extensions/live-compact.ts）不在本包内，由 Proma 用类型安全
//    的方式重写，因此不导出任何 Pi 扩展入口。

export * from "./plan.ts";
export * from "./select.ts";
export * from "./cooldown.ts";
export * from "./recall.ts";
