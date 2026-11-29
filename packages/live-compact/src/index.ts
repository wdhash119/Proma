// @proma/live-compact 统一出口。
//
// 本包托管 Proma 第一方维护的 Live Compact 算法层（plan / select / cooldown / recall），
// 供 apps/electron 内的胶层调用。基线是 carrotciallo/pi-live-compact 0.13.0
// （commit b3474033086f08684aadf46be474463f2126ab79，port 自 dsh-live-compact 1.1.14），
// 加上 PORTING.md 登记的 Proma 补丁（#43 卡片落点、#49 CJK 估算字符类）。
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