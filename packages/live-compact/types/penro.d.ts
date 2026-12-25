// 由 vendored 算法经 tsc 宽松模式生成，算法层变更后再生；实现文件禁止手改
export declare const DEFAULT_ACTIVE_WORK_HYSTERESIS = 2;
export declare const lightModel: {
    preset: string;
    lambda: number;
    fidelityContract: boolean;
};
export declare const fidelityContract: string;
export type PenroPreset = "latest" | "paper-v1" | "experimental";
export declare function resolvePreset(value?: string | undefined): PenroPreset;
export interface PolicySettings {
    preset: PenroPreset;
    lambda: number;
    activeWorkHysteresis: number;
    rentCost?: RentCostFn;
}
export type RentCostFn = (input: {
    pool: string;
    inputTokens: number;
    savedTokens: number;
    usableWindow: number;
}) => number;
export declare function policySettings(options?: {
    preset?: string;
    lambda?: number;
    conservatism?: number;
    rentCost?: RentCostFn;
    activeWorkHysteresis?: number;
}, defaultLambda?: number): PolicySettings;
export declare function normalizeModelId(model: string | undefined | null): string;
export declare function resolvePricingCliff(model: string | undefined | null): number | undefined;
export interface HostCost {
    input?: number;
    cacheRead?: number;
    output?: number;
    cacheWrite?: number;
}
export declare function resolvePriceRates(model: string | undefined | null, explicit?: number[] | null, cost?: HostCost | null): [number, number, number];
export declare const HYBRID_DEFAULTS: Readonly<{
    localCut: true;
    ingressOffload: true;
    ingressMinTokens: 0;
    stageFold: true;
    foldConservatism: string | number;
}>;
export interface HybridSettings {
    localCut: boolean;
    ingressOffload: boolean;
    ingressMinTokens: number;
    stageFold: boolean;
    foldConservatism: string | number;
}
export declare function hybridSettings(config?: Record<string, unknown>, env?: Record<string, string | undefined>): HybridSettings;
export declare function piHybridSettings(env?: Record<string, string | undefined>): HybridSettings;
export declare const POLICY_PRIORS: {
    INIT_REUSE_TAU: number;
    TAU_MIN: number;
    TAU_MAX: number;
    TAU_MAX_STEP_DELTA: number;
    EWMA_TAU_ALPHA: number;
    ARCHIVE_FEEDBACK_DECAY: number;
    ARCHIVE_MISS_BOOST: number;
    INIT_STEP_DELTAS: number[];
    DELTA_WINDOW_LEN: number;
    INIT_OFFLOAD_ALPHA: number;
    INIT_OFFLOAD_BETA: number;
    OFFLOAD_MAX_EFFECTIVE_N: number;
    DEFAULT_PREVIEW_TOKENS: number;
    PREVIEW_METADATA_FLOOR_TOKENS: number;
    DEFAULT_RELOAD_SLICE_TOKENS: number;
    MIN_PAYBACK_CALLS: number;
    PAYBACK_TAU_MULT: number;
    ERROR_INGRESS_FLOOR_TOKENS: number;
    OFFLOAD_Q_MAX: number;
    MAX_CARRY_STEPS: number;
    INIT_COMPACT_OUT: number;
    COMPACT_OUT_MIN: number;
    COMPACT_OUT_MAX: number;
    INIT_SUMMARY_RATIO: number;
    SUMMARY_RATIO_MIN: number;
    SUMMARY_RATIO_MAX: number;
    INIT_FOLD_RATIO: number;
    FOLD_RATIO_MIN: number;
    FOLD_RATIO_MAX: number;
    EWMA_RATIO_ALPHA: number;
    ACTIVE_SKI_RENTAL_MULT: number;
    DEFAULT_CLIFF_MULT: number;
    ROUNDTRIP_IN_TOKENS: number;
    ROUNDTRIP_OUT_TOKENS: number;
    SUFFIX_TEXT_TOKENS: number;
    USER_TURN_PADDING: number;
    DEFAULT_READ_HARD_CAP: number;
    MAX_BRAKING_READS: number;
    MAX_BRAKING_FRACTION: number;
    BRAKING_P90_MULT: number;
    FOLD_OUTPUT_CAP: number;
};
export interface CompactionObservation {
    kind?: string;
    pool?: string;
    removedTokens: number;
    summaryTokens: number;
    compactionOutputTokens?: number;
    removedSummaryTokens?: number;
}
/**
 * Self-contained online estimator bank with strict [min, max] bounds and Winsorization.
 * Zero knowledge of policy rules or deletion guards.
 */
export declare class SessionEstimators {
    tau: number;
    baseTau: number;
    deltas: number[];
    offloadAlpha: number;
    offloadBeta: number;
    ewmaCompactOut: number;
    ewmaSummaryRatio: number;
    ewmaFoldRatio: number;
    prevLatest: number | undefined;
    stageCalls: number;
    doneCompactions: number;
    archiveMisses: number;
    paper: boolean;
    experimental: boolean;
    missedThisTurn: boolean;
    mixedRatio: number;
    carrySteps: number;
    intervalSteps: number;
    offloadDiscounts: number;
    constructor(preset?: string);
    getCarrySteps(): number;
    registerOffload(): number | undefined;
    registerReread(registeredAt?: number): void;
    getTau(): number;
    getDonePaybackTau(): number;
    getCompactOut(): number;
    getSummaryRatio(): number;
    getFoldRatio(): number;
    getDoneMissRate(): number;
    getOffloadPrior(): number;
    onUserTurn(): void;
    decayFeedback(): void;
    resetStepBaseline(): void;
    onSurfaceDelta(deltaTokens: number): void;
    observeStep(latestTokens: number, readHardCap: number): void;
    /** Online adaptation of reuse horizon tau with Winsorization, rate damping, and [TAU_MIN, TAU_MAX] clamp. */
    observeReuse(distanceSteps: number, isArchiveMiss?: boolean): void;
    /** Beta-Binomial update with strict effective sample cap <= OFFLOAD_MAX_EFFECTIVE_N (20). */
    observeOffload(reread: boolean): void;
    /** Updates compaction output & ratios; ignores pure-delete (summaryTokens=0) so ratios never collapse to 0. */
    observeCompaction(obs: CompactionObservation): void;
    getStepStats(): {
        gMean: number;
        gP90: number;
        gMax: number;
    };
    /** Strictly bounded braking margin: [min(readHardCap, 0.35*W), min(2*readHardCap, 0.35*W)]. */
    getBrakingMargin(usableWindow: number, readHardCap: number): number;
    expectedSummaryOut(removedTokens: number): number;
    expectedFoldOut(summaryTokens: number, mixed?: boolean): number;
}
/** [Exact Price Accounting] Cache-equivalent cost of 1 compaction turn + suffix KV cache rewrite. */
export declare function computeFixedCompactionCost(rates: number[], cacheWriteMultiplier: number, inputAfter: number, compactOutputTokens: number, suffixRewriteTokens: number): number;
/** [Exact Price Accounting] Cache-equivalent cost of 1 re-read round trip (plus reloading itemTokens). */
export declare function computeReworkCost(rates: number[], cacheWriteMultiplier: number, latestTokens: number, itemTokens?: number): number;
export declare function measuredPreviewFloorBase(actualPreviewTokens: number, contentPreviewTokens?: number): number;
/** [Exact Price Accounting] Optimal bash ingress offload threshold with exact carryFactor = rIn*cw/rC + carryCalls. */
export declare function shouldOffloadMeasuredIngress(rates: number[], cacheWriteMultiplier: number, latestTokens: number, carryCalls: number, totalTokens: number, actualPreviewTokens: number, qOffload: number, readHardCap: number, contentPreviewTokens?: number): boolean;
export declare function computeBashIngressThreshold(rates: number[], cacheWriteMultiplier: number, latestTokens: number, carryCalls: number, previewTokens: number, qOffload?: number, readHardCap?: number): number;
export interface PenroNode {
    id: string;
    kind: "user" | "work" | "summary";
    complete: boolean;
    tokens: number;
}
export interface Inventory {
    completedNodes: PenroNode[];
    activeWorkNodes: PenroNode[];
    summaryNodes: PenroNode[];
    completedTokens: number;
    activeTotalTokens: number;
    summaryTokens: number;
    summaryCount: number;
    postDoneNonWorkTokens: number;
    postSummarySuffixTokens: number;
}
export declare function inventoryContext(nodes: PenroNode[]): Inventory;
export interface PolicyConfig {
    usableWindow: number;
    rates: number[];
    cliff?: number;
    cliffMultiplier?: number;
    readHardCapTokens?: number;
    cacheWriteMultiplier?: number;
    preset?: string;
    lambda?: number;
    conservatism?: number;
    rentCost?: RentCostFn;
    activeWorkHysteresis?: number;
}
export interface CompactedEvent extends CompactionObservation {
    kind: string;
    removedSummaryCount?: number;
}
export interface Decision {
    shouldNotify: boolean;
    mode: string;
    urgent: boolean;
    piggybackFold: boolean;
    emergencyTailRelaxed: boolean;
    tauSteps: number;
    brakingMargin: number;
    protectedCount: number;
    protectedTokens: number;
    activeOlderTokens: number;
    inventory: Inventory;
    removableTokens: number;
    candidateIds: string[];
    authorizedIds: string[];
    authorizedWorkIds: string[];
    authorizedSummaryIds: string[];
    foldOnlyAuthorized: boolean;
    allowedUpToId?: string;
    protectedTailStartId?: string;
    notice: string;
}
export declare class PolicyController {
    cfg: PolicyConfig;
    est: SessionEstimators;
    settings: PolicySettings;
    rentDone: number;
    rentActive: number;
    rentSummary: number;
    rentMixed: number;
    justCompacted: boolean;
    lastUrgentHeadroom: number | undefined;
    lastCliffHeadroom: number | undefined;
    activeSplitUnlocked: boolean;
    foldAuthorized: boolean;
    foldOnlyLatch: boolean;
    emergencyTailStartId: string | undefined;
    constructor(cfg: PolicyConfig);
    getCarrySteps(): number;
    registerOffload(): number | undefined;
    registerReread(registeredAt?: number): void;
    updateConfig(cfg: PolicyConfig): void;
    updateRates(rates: number[]): void;
    getCompactOut(): number;
    getActiveRent(): number;
    getReuseTau(): number;
    getOffloadPrior(): number;
    getSummaryRatio(): number;
    onUserTurn(): void;
    onReuseObserved(distanceSteps: number, isArchiveMiss?: boolean): void;
    onOffloadOutcome(reread: boolean): void;
    resetStepBaseline(): void;
    onSurfaceDelta(deltaTokens: number): void;
    onLocalWorkPruned(pool: string, remainingTokens: number, removedTokens: number): void;
    onCompacted(ev: CompactedEvent): void;
    decide(nodes: PenroNode[], latestTokens: number): Decision;
}
export declare function renderDecisionNotice(decision: Decision): string;
/** Work and summary IDs each follow surface order, not their numeric suffixes. */
export declare function deletionBoundaryError(decision: Decision, requestedIds: string[]): string | null;
/** Validates contiguous work slice, contiguous summary slice, or valid piggyback (summary slice + work slice). */
export declare function validateDeletionBoundary(decision: Decision, requestedIds: string[]): boolean;
export declare function resolveModelConservatism(model: string | undefined | null, override?: string | number): {
    lambda: number;
    activeWorkHysteresis: number;
    fidelityContract: boolean;
};
