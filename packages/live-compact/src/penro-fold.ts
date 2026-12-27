// Stage-fold pure planning helpers for @proma/live-compact (PORTING #70).
// Derived from MerkyorLynn/pi-live-compact 0.3.0 src/penro-fold.js +
// penro-directory.js (MIT + Apache-2.0 portions; see NOTICE/LICENSE-PENRO),
// adapted to Proma's [原文存档: ...] pointer grammar and single spine_recall tool.
import { randomUUID } from "node:crypto";
import { estimateTokens, safeSliceStart } from "./text-utils.ts";

export const FOLD_HEADER = "[Live Compact · 阶段折叠]";
export const FOLD_REF_PREFIX = "fold:";
export const FOLD_DIRECTORY_OPEN = "<penro_directory>";
export const FOLD_DIRECTORY_CLOSE = "</penro_directory>";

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

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    const view = asRecord(block);
    if (!view) continue;
    if (view.type === "text" && typeof view.text === "string") parts.push(view.text);
    else if (view.type === "thinking" && typeof view.thinking === "string") parts.push(view.thinking);
    else if (view.type === "toolCall") {
      parts.push(String(view.name ?? ""));
      try {
        if (view.arguments !== undefined) parts.push(JSON.stringify(view.arguments));
      } catch {
        // 不可序列化参数不计入文本
      }
    }
  }
  return parts.join("\n");
}

function messageTokens(message: FoldMessage): number {
  return estimateTokens(textOf(message.content));
}

function calls(message: FoldMessage | undefined): Array<{ id?: string; name?: string; arguments?: unknown }> {
  if (!message || message.role !== "assistant" || !Array.isArray(message.content)) return [];
  const out: Array<{ id?: string; name?: string; arguments?: unknown }> = [];
  for (const block of message.content) {
    const view = asRecord(block);
    if (view?.type === "toolCall") {
      out.push({
        id: typeof view.id === "string" ? view.id : undefined,
        name: typeof view.name === "string" ? view.name : undefined,
        arguments: view.arguments,
      });
    }
  }
  return out;
}

export function checkpointId(message: FoldMessage): string | undefined {
  if (message.role !== "assistant") return undefined;
  const text = textOf(message.content);
  const match = /\[原文存档: fold:([A-Za-z0-9_-]+)\]/.exec(text);
  return match?.[1];
}

export function fingerprint(group: FoldGroup): string {
  return JSON.stringify([group.ids, group.messages]);
}

export function groupsOf(items: FoldItem[]): FoldGroup[] {
  const groups: FoldGroup[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item) continue;
    const { message, sourceId } = item;
    const ids = [sourceId];
    const messages = [message];
    const pending = new Map<string, string | undefined>(calls(message).map((call) => [call.id ?? "", call.name]));
    let complete = message.role === "assistant" && Array.isArray(message.content)
      && pending.size === calls(message).length && !["aborted", "error", "length"].includes(message.stopReason ?? "");
    if (message.role === "assistant") {
      while (items[i + 1]?.message.role === "toolResult") {
        const result = items[++i];
        if (!result) break;
        const { toolCallId, toolName } = result.message;
        if (!toolCallId || pending.get(toolCallId) !== toolName || !pending.delete(toolCallId)) complete = false;
        ids.push(result.sourceId);
        messages.push(result.message);
      }
    }
    complete = complete && pending.size === 0 && ids.every(Boolean)
      && messages.every((m) => Array.isArray(m.content) && !m.content.some((b: unknown) => asRecord(b)?.type === "image"));
    const kind: FoldGroupKind = message.role === "user" ? "user" : checkpointId(message) ? "summary" : "work";
    const tokens = messages.reduce((sum, m) => sum + messageTokens(m), 0);
    groups.push({ id: (kind === "summary" ? "x" : "r") + sourceId, kind, ids, messages, complete, tokens });
  }
  return groups;
}

export function activeUser(groups: FoldGroup[]): string | undefined {
  for (let i = groups.length - 1; i >= 0; i -= 1) {
    const group = groups[i];
    if (group?.kind === "user") return group.id;
  }
  return undefined;
}

export function groupsToNodes(groups: FoldGroup[]): Array<{ id: string; kind: "user" | "summary" | "work"; tokens: number; complete: boolean }> {
  return groups.map((g) => ({ id: g.id, kind: g.kind, tokens: g.tokens, complete: g.complete }));
}

export function soloCall(groups: FoldGroup[], callId: string, completed = false, toolName = "spine_recall"): void {
  const group = groups.at(-1);
  const outer = calls(group?.messages[0]);
  const firstOuter = outer[0];
  if (!callId || outer.length !== 1 || !firstOuter || firstOuter.id !== callId || firstOuter.name !== toolName
    || !group || group.messages.length !== (completed ? 2 : 1)
    || (completed && (!group.complete || group.messages[1]?.isError))
    || groups.slice(0, -1).some((g) => !g.complete && calls(g.messages[0]).length > 0)) {
    throw Error("Fold must be called alone");
  }
}

const minimumSaving = (tokens: number): number => Math.max(256, Math.ceil(tokens * 0.01));
const cue = (text: string): string => safeSliceStart(text.replace(/[<>]/g, "").replace(/\s+/g, " "), 64);

export function makeGrant(
  groups: FoldGroup[],
  decision: FoldDecisionLike,
  tier: { preset: string; fidelityContract: boolean },
  prior?: FoldGrant,
  toolName = "spine_recall",
): FoldGrant | undefined {
  const allowed = new Set(decision.authorizedIds);
  const user = activeUser(groups);
  if (!user) return undefined;
  const shown: FoldGroup[] = [];
  let run: FoldGroup[] = [];
  let tokens = 0;
  for (const g of groups) {
    if (shown.length >= 8) break;
    if (!g.complete || !allowed.has(g.id) || (prior && new Map(prior.spans).get(g.id) !== fingerprint(g))) {
      run = [];
      tokens = 0;
      continue;
    }
    if (run.length > 0 && g.kind !== run[0]?.kind) {
      run = [];
      tokens = 0;
    }
    run.push(g);
    tokens += g.tokens;
    if (run.length + shown.length > 8) tokens -= run.shift()?.tokens ?? 0;
    if (g.kind === "summary" || tokens >= minimumSaving(tokens) + 90) {
      shown.push(...run);
      run = [];
      tokens = 0;
    }
  }
  const render = (): string => [
    "<live_compact_notice>",
    decision.revisionOnly && decision.authorizedIds.length === decision.authorizedSummaryIds.length
      ? "Only revise a summary if a factual correction is needed."
      : decision.urgent ? "Low headroom. Fold completed work now." : "Fold obsolete work if useful. Skip if finishing soon.",
    `Call ${toolName} alone with action=fold, changes=[{start_id,end_id?,text,correction?,override?}].`,
    "Use listed IDs in order. Each range must be adjacent, of one type and within one user turn.",
    "Use text:null to delete. To merge disjoint summaries, delete earlier ones and write merged state on the last.",
    ...(tier.preset === "experimental" ? ["For one summary use correction:true to append a fact, or override:true to rewrite without shrinking."] : []),
    ...(tier.fidelityContract ? [
      "Preserve the latest request and all binding constraints.",
      "Keep exact names, numbers, units and source references.",
      "Distinguish observations from assumptions and proposals.",
      "Record unresolved questions, failures and next actions.",
      "Check original evidence before correcting a fact.",
    ] : ["Keep constraints, decisions, evidence, failures and next actions."]),
    ...(decision.revisionOnly ? ["Listed summaries allow only correction or override."] : []),
    ...shown.map((g) => `${g.id} (${g.tokens} tokens, ${g.kind}) ${cue(calls(g.messages[0])[0]?.name ?? textOf(g.messages[0]?.content))}`),
    "</live_compact_notice>",
  ].join("\n");
  while (shown.length > 0 && estimateTokens(render()) > 800) shown.pop();
  if (shown.length === 0) return undefined;
  const spans: Array<[string, string]> = shown.map((g) => [g.id, fingerprint(g)]);
  const visible = (id: string): boolean => spans.some(([gid]) => gid === id);
  return {
    user,
    spans,
    revisionOnly: decision.revisionOnly === true,
    preset: tier.preset,
    fidelityContract: tier.fidelityContract,
    notice: render(),
    retry: prior !== undefined,
    decision: {
      ...(decision.mode !== undefined ? { mode: decision.mode } : {}),
      foldOnlyAuthorized: decision.foldOnlyAuthorized === true,
      authorizedIds: decision.authorizedIds.filter(visible),
      authorizedWorkIds: decision.authorizedWorkIds.filter(visible),
      authorizedSummaryIds: decision.authorizedSummaryIds.filter(visible),
    },
  };
}

export function grantBoundaryError(grant: FoldGrant, requestedIds: string[]): string | null {
  if (!requestedIds.length || !grant.decision.authorizedIds.length) return "No authorized fold range";
  const summaries = grant.decision.authorizedSummaryIds;
  const work = grant.decision.mode === "fold" || grant.decision.foldOnlyAuthorized ? [] : grant.decision.authorizedWorkIds;
  const summarySet = new Set(summaries);
  const workSet = new Set(work);
  const reqSum: string[] = [];
  const reqWork: string[] = [];
  for (const id of requestedIds) {
    if (summarySet.has(id)) reqSum.push(id);
    else if (workSet.has(id)) reqWork.push(id);
    else return "Protected fold range";
  }
  const seqError = (allowed: string[], requested: string[], kind: string): string | null => {
    if (requested.length < 2) return null;
    const order = new Map(allowed.map((id, i) => [id, i]));
    const indices = requested.map((id) => order.get(id) ?? -1).sort((a, b) => a - b);
    for (let i = 1; i < indices.length; i += 1) {
      const prev = indices[i - 1] ?? 0;
      const cur = indices[i] ?? 0;
      if (cur === prev) return `Duplicate ${kind} group`;
      if (cur !== prev + 1) return `Invalid non-contiguous fold boundary in ${kind}`;
    }
    return null;
  };
  return seqError(summaries, reqSum, "summary") ?? seqError(work, reqWork, "work");
}

// groupsOf prefixes Pi entry IDs (eight hex digits, UUID, or synthetic alphanumeric test IDs) with r or x.
const RANGE_ENDPOINT = /^[rx](?:[A-Za-z0-9_-]+)$/;

function normalizeFoldRange(change: FoldChange): FoldChange {
  if (typeof change?.start_id !== "string" || !change.start_id.includes("..")) return change;
  if (Object.hasOwn(change, "end_id") && change.end_id !== undefined) {
    throw Error('Use a single start_id when end_id is provided. For A..B use {start_id: "A", end_id: "B"}.');
  }
  const ids = change.start_id.split("..");
  if (ids.length !== 2 || !ids.every((id) => RANGE_ENDPOINT.test(id))) {
    throw Error("Invalid start_id range. Use two listed IDs as start_id and end_id, or omit end_id for one group.");
  }
  return { ...change, start_id: ids[0]!, end_id: ids[1]! };
}

export function planFold(
  groups: FoldGroup[],
  grant: FoldGrant | undefined,
  changes: FoldChange[],
  options: { foldId?: string; toolName?: string } = {},
): FoldPlan[] {
  if (!grant || grant.user !== activeUser(groups)) throw Error("No current fold notice");
  if (!Array.isArray(changes) || changes.length === 0 || changes.length > 8) throw Error("Expected 1–8 changes");
  const normalizedChanges = changes.map(normalizeFoldRange);
  const work: string[] = [];
  const summaries: string[] = [];
  let previous = -1;
  const experimental = grant.preset === "experimental";
  const plans = normalizedChanges.map((change) => {
    if (!change || Object.keys(change).some((k) => !["start_id", "end_id", "text", "correction", "override"].includes(k))) {
      throw Error("Invalid change");
    }
    for (const flag of ["correction", "override"] as const) {
      if (Object.hasOwn(change, flag) && (!experimental || typeof change[flag] !== "boolean")) {
        throw Error("Expected boolean correction or override in experimental only");
      }
    }
    const { start_id, end_id = start_id, text, correction, override } = change;
    const start = groups.findIndex((g) => g.id === start_id);
    const end = groups.findIndex((g) => g.id === end_id);
    if (start <= previous || end < start || end >= groups.length - 1
      || (text !== null && (typeof text !== "string" || text.trim().length === 0 || text.length > 32000
        || /<\/?penro_directory\b|\[原文存档: fold:/i.test(text)))) {
      throw Error("Invalid fold range or summary");
    }
    previous = end;
    const span = groups.slice(start, end + 1);
    const firstSpan = span[0];
    if (!firstSpan) throw Error("Protected or stale range");
    for (const g of span) {
      if (!g.complete || g.kind !== firstSpan.kind || new Map(grant.spans).get(g.id) !== fingerprint(g)) {
        throw Error("Protected or stale range");
      }
    }
    // An intervening unselected summary is not part of either deletion boundary.
    const error = grantBoundaryError(grant, span.map((g) => g.id));
    if (error) throw Error(error);
    const fold = firstSpan.kind === "summary";
    (fold ? summaries : work).push(...span.map((g) => g.id));
    if (grant.revisionOnly && fold && !correction && !override) throw Error("Revision only");
    if ((correction || override) && (!fold || span.length !== 1 || text === null || (correction && override))) {
      throw Error("Choose one correction mode for one summary");
    }
    if (correction && changes.length !== 1) throw Error("Append one correction at a time");
    const removedTokens = span.reduce((sum, g) => sum + g.tokens, 0);
    let lastUser = -1;
    for (let i = groups.length - 1; i >= 0; i -= 1) {
      if (groups[i]?.kind === "user") {
        lastUser = i;
        break;
      }
    }
    return {
      target: FOLD_REF_PREFIX + (options.foldId ?? randomUUID()),
      ids: span.flatMap((g) => g.ids),
      messages: span.flatMap((g) => g.messages),
      summary: text,
      ...(correction ? { correction: true } : {}),
      ...(override ? { override: true } : {}),
      cardText: "",
      catalog: "",
      observation: {
        kind: text === null ? "delete" : fold ? "fold" : "append",
        removedTokens,
        summaryTokens: 0,
        removedSummaryCount: fold ? span.length : 0,
        removedSummaryTokens: fold ? removedTokens : 0,
        pool: fold ? "fold" : start > lastUser ? "active" : "done",
      } as FoldObservation,
    };
  });
  const deleted = plans.filter((p) => p.summary === null);
  const primary = plans.find((p) => p.summary !== null);
  // An explicit null + retained state may bridge unselected, intact groups
  // of the same kind. Ordinary rewrites still obey the full sequence check.
  const merge = deleted.some((p) => p.observation.pool === primary?.observation.pool);
  const ordered = !merge ? [...work, ...summaries] : primary?.observation.pool === "fold" ? work : summaries;
  const mergeError = ordered.length > 0 ? grantBoundaryError(grant, ordered) : null;
  if (mergeError) throw Error(mergeError);
  for (const plan of plans) {
    if (plan.summary === null) continue;
    const dir = directory(plan.messages, plan.target);
    const links = plan === primary ? deleted.map((p) => `- Merged stage → ${p.target}:catalog`) : [];
    const prefix = plan.correction && normalizedChanges[0]?.start_id ? `Factual correction to ${normalizedChanges[0].start_id}: ` : "";
    plan.cardText = `${FOLD_HEADER}\n${prefix}${plan.summary.trim()}\n[原文存档: ${plan.target}]\n${links.length > 0 ? dir.text.replace(FOLD_DIRECTORY_CLOSE, [...links, FOLD_DIRECTORY_CLOSE].join("\n")) : dir.text}`;
    plan.catalog = links.length > 0 ? [dir.catalog, ...links].filter(Boolean).join("\n") : dir.catalog;
    plan.observation.summaryTokens = estimateTokens(plan.cardText);
    const transferred = plan === primary ? deleted.reduce((sum, p) => sum + p.observation.removedTokens, 0) : 0;
    const minimum = plan.observation.kind === "fold" ? 1 : minimumSaving(plan.observation.removedTokens);
    if (!plan.override && !plan.correction && plan.observation.removedTokens + transferred - plan.observation.summaryTokens < minimum) {
      throw Error("Insufficient net saving");
    }
  }
  return plans;
}

export function foldDrafts(plans: FoldPlan[]): Array<{ type: "context_edit"; targetId: string; replacement: { content: Array<{ type: "text"; text: string }> } | null }> {
  return plans.flatMap((plan) => plan.ids.map((targetId, index) => ({
    type: "context_edit" as const,
    targetId,
    replacement: index === 0 && plan.summary !== null ? { content: [{ type: "text" as const, text: plan.cardText }] } : null,
  })));
}

/** 目录：列出相邻旧摘要/存档指针与可分行定位的消息正文（与上游 readable 目录同形）。 */
export function directory(messages: FoldMessage[], target: string): { text: string; catalog: string } {
  const links = new Set<string>();
  for (const message of messages) {
    const text = textOf(message.content);
    for (const match of text.matchAll(/\[原文存档: ([A-Za-z0-9_.:-]+)/g)) {
      const ref = match[1];
      if (ref && ref !== target) links.add(`- [原文存档: ${ref}]`);
    }
    const child = checkpointId(message);
    if (child && `fold:${child}` !== target) links.add(`- Earlier stage → fold:${child}`);
  }
  const lines: string[] = [];
  let first = 1;
  let tokens = 0;
  let label = "";
  const spans: string[] = [];
  const flush = (): void => {
    if (tokens === 0) return;
    spans.push(`- ${label} [~${tokens} tok] → ${target}#L${first}-L${lines.length}`);
    first = lines.length + 1;
    tokens = 0;
  };
  for (const message of messages) {
    const body = textOf(message.content);
    for (const rawLine of [message.role ?? "message", ...body.split("\n")]) {
      const part = safeSliceStart(rawLine, 6000);
      const cost = estimateTokens(part) + 1;
      if (tokens + cost > 2000) flush();
      if (tokens === 0) label = message.role ?? "message";
      tokens += cost;
      lines.push(part);
    }
  }
  flush();
  const entries = [...links, ...spans];
  const inline = [`- ${target}:catalog`];
  for (const entry of entries) {
    if (estimateTokens([...inline, entry].join("\n")) > 760) break;
    inline.push(entry);
  }
  return {
    text: `${FOLD_DIRECTORY_OPEN}\n${inline.join("\n")}\n${FOLD_DIRECTORY_CLOSE}`,
    catalog: entries.join("\n"),
  };
}
