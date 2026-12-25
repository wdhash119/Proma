// 由 vendored 算法经 tsc 宽松模式生成，算法层变更后再生；实现文件禁止手改
export declare const FOLD_HEADER = "[Live Compact \u00B7 \u9636\u6BB5\u6298\u53E0]";
export declare const FOLD_REF_PREFIX = "fold:";
export declare const FOLD_DIRECTORY_OPEN = "<penro_directory>";
export declare const FOLD_DIRECTORY_CLOSE = "</penro_directory>";
export interface FoldMessage {
    role?: string;
    content?: unknown;
    toolCallId?: string;
    toolName?: string;
    isError?: boolean;
    stopReason?: string;
}
export interface FoldItem {
    sourceId: string;
    message: FoldMessage;
}
export type FoldGroupKind = "user" | "summary" | "work";
export interface FoldGroup {
    id: string;
    kind: FoldGroupKind;
    ids: string[];
    messages: FoldMessage[];
    complete: boolean;
    tokens: number;
}
export interface FoldChange {
    start_id: string;
    end_id?: string;
    text: string | null;
    correction?: boolean;
    override?: boolean;
}
export interface FoldDecisionLike {
    authorizedIds: string[];
    authorizedWorkIds: string[];
    authorizedSummaryIds: string[];
    foldOnlyAuthorized?: boolean;
    revisionOnly?: boolean;
    urgent?: boolean;
    mode?: string;
}
export interface FoldGrant {
    user?: string;
    spans: Array<[string, string]>;
    revisionOnly: boolean;
    preset: string;
    fidelityContract: boolean;
    notice: string;
    retry: boolean;
    decision: {
        mode?: string;
        foldOnlyAuthorized?: boolean;
        authorizedIds: string[];
        authorizedWorkIds: string[];
        authorizedSummaryIds: string[];
    };
}
export interface FoldObservation {
    kind: "fold" | "append" | "delete";
    removedTokens: number;
    summaryTokens: number;
    removedSummaryCount: number;
    removedSummaryTokens: number;
    pool: "fold" | "active" | "done";
}
export interface FoldPlan {
    target: string;
    ids: string[];
    messages: FoldMessage[];
    summary: string | null;
    correction?: boolean;
    override?: boolean;
    cardText: string;
    observation: FoldObservation;
    catalog: string;
}
export declare function textOf(content: unknown): string;
export declare function checkpointId(message: FoldMessage): string | undefined;
export declare function fingerprint(group: FoldGroup): string;
export declare function groupsOf(items: FoldItem[]): FoldGroup[];
export declare function activeUser(groups: FoldGroup[]): string | undefined;
export declare function groupsToNodes(groups: FoldGroup[]): Array<{
    id: string;
    kind: "user" | "summary" | "work";
    tokens: number;
    complete: boolean;
}>;
export declare function soloCall(groups: FoldGroup[], callId: string, completed?: boolean, toolName?: string): void;
export declare function makeGrant(groups: FoldGroup[], decision: FoldDecisionLike, tier: {
    preset: string;
    fidelityContract: boolean;
}, prior?: FoldGrant, toolName?: string): FoldGrant | undefined;
export declare function grantBoundaryError(grant: FoldGrant, requestedIds: string[]): string | null;
export declare function planFold(groups: FoldGroup[], grant: FoldGrant | undefined, changes: FoldChange[], options?: {
    foldId?: string;
    toolName?: string;
}): FoldPlan[];
export declare function foldDrafts(plans: FoldPlan[]): Array<{
    type: "context_edit";
    targetId: string;
    replacement: {
        content: Array<{
            type: "text";
            text: string;
        }>;
    } | null;
}>;
/** 目录：列出相邻旧摘要/存档指针与可分行定位的消息正文（与上游 readable 目录同形）。 */
export declare function directory(messages: FoldMessage[], target: string): {
    text: string;
    catalog: string;
};
