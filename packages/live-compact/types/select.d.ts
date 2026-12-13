// 由 vendored 算法经 tsc 宽松模式生成，算法层变更后再生；实现文件禁止手改
import { type Card, type Engine } from "./plan";
export declare const CHUNK_MAX: number;
export declare const CHUNK_MIN: number;
export declare const POINTER_TOKENS: number;
export declare const URGENT_TOKENS = 48000;
export declare const KEEP_ROUNDS: number;
export declare const KEEP_ROUND_TOKENS: number;
export interface CallInfo {
    id: string;
    name: string;
    command: string;
    filePath: string;
}
export interface SpanEntry {
    id: string;
    role: string;
    text: string;
    tokens: number;
    toolCalls: string[];
    toolResultFor: string | null;
    isError?: boolean;
    turn?: number | null;
    call?: CallInfo | null;
    backgroundStart?: boolean;
    seq: number;
}
export interface Chunk {
    start: number;
    end: number;
    tokens: number;
    after: number;
    keptTokens: number;
    card: Card;
    prefix: number;
    pointerOnly?: boolean;
}
export declare function isCardEntry(entry: SpanEntry): boolean;
export declare function isCheckpointEntry(entry: SpanEntry): boolean;
export interface SelectOptions {
    engine?: Engine;
    totalTokens?: number;
    drain?: boolean;
    /** Proma #54：禁止先切更靠后的长读轮，让左侧大段未压缩历史永远留在卡片地板左边。 */
    monotonicFloor?: boolean;
    /**
     * Proma #56：卡片尺寸门（estimateFramed）可选的估算器注入。
     *
     * 上游用 plan.estimateTokens（CJK 只认 U+4E00..U+9FFF）；Proma 胶层有自己校准过的
     * 估算器（live-compact-token-estimator），逐条目 tokens 走的就是它，卡片尺寸门不
     * 应换回默认函数。不传时保持上游行为。
     */
    estimate?: (text: string) => number;
    /**
     * Proma #59：窗口左侧已有历史的全量 token 基数。
     *
     * 宿主在截断过的窗口上调用本函数时（Proma 胶层为了跳过未信任边界会 `work.slice(windowStart)`），
     * `prefixOf` 只能看到窗口内的左侧 tokens；当候选起点正好是窗口首条时 prefix 会被算成 0，
     * 于是 `cardSavesEnough` 的 drain 1% 门与 `Chunk.prefix` 都会被放宽成「左侧无历史」。
     * 传入本基数后，`prefixOf` 从它起算，算法内部所有 prefix 门与返回的 `Chunk.prefix`
     * 都是全量口径。缺省 0，保持上游逐值行为。
     */
    prefixBase?: number;
    /**
     * Proma #60：窗口左侧「未压缩普通历史」的 token 基数（单调地板用）。
     *
     * 与 `prefixBase` 不同：只算窗口左侧**最新 checkpoint 之后**的非 checkpoint tokens，
     * 且与算法 `first` 一致地跳过数组首条的 system 条目。宿主在截断窗口上调用时必须传它，
     * 否则 `hasLargeLeftUncompacted` 只能看到窗口，数万 token 的陈旧历史会被判成「左侧没有
     * 未压缩历史」，#54 的单调地板在右移窗口里失效。
     *
     * 窗口内存在 checkpoint（`floorCard >= 0`）时本基数被忽略：那段历史窗口里已经看得见，
     * 再从左侧叠加就会双计，算法改为从窗口内那张卡之后重新累加。
     *
     * 缺省 0，保持上游/旧行为。
     */
    leftUncompactedBase?: number;
}
export declare function selectNewestChunk(entries: SpanEntry[], opts?: SelectOptions): Chunk | null;
