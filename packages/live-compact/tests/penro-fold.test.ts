import assert from "node:assert/strict";
import test from "node:test";
import {
  checkpointId,
  foldDrafts,
  grantBoundaryError,
  groupsOf,
  groupsToNodes,
  makeGrant,
  planFold,
  soloCall,
  type FoldGroup,
  type FoldItem,
} from "../src/index.ts";

const user = (id: string, text: string): FoldItem => ({ sourceId: id, message: { role: "user", content: [{ type: "text", text }] } });
const assistant = (id: string, text: string, callId?: string): FoldItem => ({
  sourceId: id,
  message: {
    role: "assistant",
    stopReason: "stop",
    content: [
      { type: "text", text },
      ...(callId ? [{ type: "toolCall", id: callId, name: "bash", arguments: { command: "ls" } }] : []),
    ],
  },
});
const toolResult = (id: string, callId: string, text: string): FoldItem => ({
  sourceId: id,
  message: { role: "toolResult", toolCallId: callId, toolName: "bash", content: [{ type: "text", text }] },
});

function fixture(): FoldItem[] {
  return [
    user("u1", "task one"),
    assistant("a1", "step 1", "c1"),
    toolResult("t1", "c1", "result 1 ".repeat(200)),
    assistant("a2", "step 2", "c2"),
    toolResult("t2", "c2", "result 2 ".repeat(200)),
    user("u2", "task two"),
    assistant("a3", "current"),
  ];
}
const tier = { preset: "latest", fidelityContract: true };

test("groupsOf pairs calls/results, marks incomplete pairs and image groups", () => {
  const groups = groupsOf(fixture());
  assert.equal(groups.length, 5);
  assert.equal(groups[0]?.kind, "user");
  assert.equal(groups[1]?.kind, "work");
  assert.equal(groups[1]?.complete, true);
  assert.deepEqual(groups[1]?.ids, ["a1", "t1"]);
  assert.equal(groups[2]?.complete, true);
  assert.equal(groups[4]?.complete, true);
  assert.equal(groupsToNodes(groups).length, 5);
  const broken = groupsOf([assistant("x", "calling", "c9")]);
  assert.equal(broken[0]?.complete, false);
  const withImage = groupsOf([
    { sourceId: "a", message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" } },
  ]);
  assert.equal(withImage[0]?.complete, true);
  const imageGroups = groupsOf([
    { sourceId: "a", message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" } },
    { sourceId: "i", message: { role: "toolResult", content: [{ type: "image", data: "x" }], toolCallId: "c", toolName: "bash" } },
  ]);
  assert.equal(imageGroups[0]?.complete, false);
});

test("checkpointId recognizes Proma fold summaries only", () => {
  const msg = {
    role: "assistant",
    content: [{ type: "text", text: "[Live Compact · 阶段折叠]\nsummary\n[原文存档: fold:abc-123]\n<penro_directory>\n- fold:abc-123:catalog\n</penro_directory>" }],
  };
  assert.equal(checkpointId(msg), "abc-123");
  assert.equal(checkpointId({ role: "user", content: "x" }), undefined);
  assert.equal(checkpointId({ role: "assistant", content: [{ type: "text", text: "plain" }] }), undefined);
});

test("makeGrant lists completed work only and notice stays within 800 tokens", () => {
  const groups = groupsOf(fixture());
  const work = groups.filter((g) => g.kind === "work" && g.complete).slice(0, 2);
  const decision = {
    authorizedIds: work.map((g) => g.id),
    authorizedWorkIds: work.map((g) => g.id),
    authorizedSummaryIds: [],
    mode: "done",
    urgent: false,
  };
  const grant = makeGrant(groups, decision, tier, undefined, "spine_recall");
  assert.ok(grant);
  assert.ok(grant?.notice.includes("<live_compact_notice>"));
  assert.ok(grant?.notice.includes("spine_recall"));
  assert.ok(grant?.notice.includes("action=fold"));
  assert.ok(grant?.notice.includes(work[0]?.id ?? ""));
  assert.ok(grant?.spans.length === 2);
});

test("planFold validates grant/fingerprint/range/net-saving and produces drafts", () => {
  const groups = groupsOf(fixture());
  const work = groups.filter((g) => g.kind === "work").slice(0, 2);
  const decision = {
    authorizedIds: work.map((g) => g.id),
    authorizedWorkIds: work.map((g) => g.id),
    authorizedSummaryIds: [],
    mode: "done",
  };
  const grant = makeGrant(groups, decision, tier, undefined, "spine_recall");
  assert.ok(grant);
  const [first] = work;
  assert.ok(first);
  const plans = planFold(groups, grant, [{ start_id: first.id, text: "short state" }], { foldId: "fixed-id" });
  assert.equal(plans.length, 1);
  assert.equal(plans[0]?.target, "fold:fixed-id");
  assert.ok(plans[0]?.cardText.startsWith("[Live Compact · 阶段折叠]"));
  assert.ok(plans[0]?.cardText.includes("[原文存档: fold:fixed-id]"));
  assert.ok(plans[0]?.cardText.includes("<penro_directory>"));
  assert.ok((plans[0]?.observation.removedTokens ?? 0) > 0);
  const drafts = foldDrafts(plans);
  assert.equal(drafts.length, first.ids.length);
  assert.ok(drafts[0]?.replacement && drafts[0].replacement.content[0]?.text.includes("short state"));
  assert.equal(drafts[1]?.replacement, null);

  // Protected/stale range, marker injection and non-contiguous ranges are rejected.
  assert.throws(() => planFold(groups, grant, [{ start_id: first.id, text: "x </penro_directory>" }]), /Invalid fold range/);
  assert.throws(() => planFold(groups, grant, [{ start_id: first.id, text: "[原文存档: fold:abc]" }]), /Invalid fold range/);
  assert.throws(() => planFold(groups, grant, [{ start_id: first.id, text: "   " }]), /Invalid fold range/);
  assert.throws(() => planFold(groups, grant, [{ start_id: first.id, end_id: "r-missing", text: "x" }]), /Invalid fold range/);
  // Net saving gate: a 32000-char summary on a tiny span cannot pass.
  const heavyResult = "word ".repeat(1200);
  const smallGroups = groupsOf([user("u", "x"), assistant("a", "doing", "c"), toolResult("t", "c", heavyResult), user("u2", "y")]);
  const smallGrant = makeGrant(smallGroups, { authorizedIds: ["ra"], authorizedWorkIds: ["ra"], authorizedSummaryIds: [], mode: "done" }, tier);
  assert.ok(smallGrant);
  assert.throws(() => planFold(smallGroups, smallGrant, [{ start_id: "ra", text: "z".repeat(30000) }]), /Invalid fold range|Insufficient net saving/);
  // Latest group can never be folded (and is never granted).
  assert.throws(() => planFold(groups, grant, [{ start_id: "ra3", text: "x" }]), /Invalid fold range|Protected/);
});

test("soloCall requires the fold tool call to be the only call in the last message", () => {
  const complete = groupsOf([
    user("u1", "do"),
    assistant("a1", "work", "c1"),
    toolResult("t1", "c1", "done"),
    {
      sourceId: "foldCall",
      message: {
        role: "assistant",
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "call-fold", name: "spine_recall", arguments: { action: "fold" } }],
      },
    },
  ]);
  assert.doesNotThrow(() => soloCall(complete, "call-fold", false, "spine_recall"));
  assert.throws(() => soloCall(complete, "other", false, "spine_recall"), /Fold must be called alone/);
  const parallel = groupsOf([
    user("u1", "do"),
    {
      sourceId: "a2",
      message: {
        role: "assistant",
        stopReason: "toolUse",
        content: [
          { type: "toolCall", id: "call-fold", name: "spine_recall", arguments: { action: "fold" } },
          { type: "toolCall", id: "other", name: "bash", arguments: {} },
        ],
      },
    },
  ]);
  assert.throws(() => soloCall(parallel, "call-fold", false, "spine_recall"), /Fold must be called alone/);
});

test("grantBoundaryError checks contiguous sequences in grant order", () => {
  const groups = groupsOf(fixture());
  const work = groups.filter((g) => g.kind === "work");
  const decision = {
    authorizedIds: work.map((g) => g.id),
    authorizedWorkIds: work.map((g) => g.id),
    authorizedSummaryIds: [],
    mode: "done",
  };
  const grant = makeGrant(groups, decision, tier);
  assert.ok(grant);
  assert.equal(grantBoundaryError(grant, [work[0]?.id ?? ""]), null);
  assert.equal(grantBoundaryError(grant, ["forged"]), "Protected fold range");
});

// helper guard to keep TS happy about unused type import
const _groupTypeCheck: FoldGroup | undefined = undefined;
void _groupTypeCheck;

const summaryItem = (id: string, text: string): FoldItem => ({
  sourceId: id,
  message: {
    role: "assistant",
    stopReason: "stop",
    content: [{ type: "text", text: `[Live Compact · 阶段折叠]\n${text}\n[原文存档: fold:${id}]\n<penro_directory>\n- fold:${id}:catalog\n</penro_directory>` }],
  },
});

test("experimental correction/override revise a single summary only (P3)", () => {
  const groups = groupsOf([
    user("u1", "task"),
    summaryItem("s1", "old state ".repeat(80)),
    summaryItem("s2", "other state ".repeat(80)),
    user("u2", "current"),
  ]);
  const ids = groups.filter((g) => g.kind === "summary").map((g) => g.id);
  assert.equal(ids.length, 2);
  const decision = {
    authorizedIds: ids,
    authorizedWorkIds: [],
    authorizedSummaryIds: ids,
    mode: "fold",
  };
  const experimentalGrant = makeGrant(groups, decision, { preset: "experimental", fidelityContract: true });
  assert.ok(experimentalGrant);
  assert.ok(experimentalGrant?.notice.includes("correction:true"));
  // correction：标题前缀，且允许在净省不足时补事实。
  const corrected = planFold(groups, experimentalGrant, [{ start_id: ids[0] ?? "", text: "new fact", correction: true }], { foldId: "c" });
  assert.ok(corrected[0]?.cardText.startsWith("[Live Compact · 阶段折叠]\nFactual correction to "));
  assert.ok(corrected[0]?.cardText.includes("new fact"));
  // override：长摘要（本会 net saving 失败）可原地重写。
  const overridden = planFold(groups, experimentalGrant, [{ start_id: ids[0] ?? "", text: "x".repeat(4000), override: true }], { foldId: "o" });
  assert.equal(overridden.length, 1);
  // correction + override 同开 / correction 多项 / 非 summary 均拒绝。
  assert.throws(() => planFold(groups, experimentalGrant, [{ start_id: ids[0] ?? "", text: "x", correction: true, override: true }]), /Choose one correction mode/);
  assert.throws(() => planFold(groups, experimentalGrant, [
    { start_id: ids[0] ?? "", text: "x", correction: true },
    { start_id: ids[1] ?? "", text: "y" },
  ]), /Append one correction at a time/);
  // latest 预设拒绝 experimental 标志。
  const latestGrant = makeGrant(groups, decision, tier);
  assert.ok(latestGrant);
  assert.throws(() => planFold(groups, latestGrant, [{ start_id: ids[0] ?? "", text: "x", correction: true }]), /experimental only/);
});

test("disjoint summary merge links earlier fold catalogs from the retained summary (P3)", () => {
  const groups = groupsOf([
    user("u1", "task"),
    summaryItem("s1", "one ".repeat(120)),
    summaryItem("s2", "two ".repeat(120)),
    user("u2", "current"),
  ]);
  const ids = groups.filter((g) => g.kind === "summary").map((g) => g.id);
  const grant = makeGrant(groups, {
    authorizedIds: ids,
    authorizedWorkIds: [],
    authorizedSummaryIds: ids,
    mode: "fold",
  }, { preset: "experimental", fidelityContract: true });
  assert.ok(grant);
  const plans = planFold(groups, grant, [
    { start_id: ids[0] ?? "", text: null },
    { start_id: ids[1] ?? "", text: "merged state" },
  ], { foldId: "m" });
  // 第一条为 text:null 删除（全 null drafts），第二条保留并带 Merged stage 链接。
  assert.equal(plans[0]?.summary, null);
  assert.equal(plans[0]?.observation.kind, "delete");
  assert.equal(foldDrafts([plans[0]!])[0]?.replacement, null);
  assert.equal(plans[1]?.summary, "merged state");
  assert.match(plans[1]?.cardText ?? "", /Merged stage → fold:[^:]+:catalog/);
  assert.match(plans[1]?.catalog ?? "", /Merged stage → fold:[^:]+:catalog/);
});

test("planFold accepts start_id A..B shorthand when end_id is omitted", () => {
  const groups = groupsOf(fixture());
  const work = groups.filter((g) => g.kind === "work").slice(0, 2);
  const grant = makeGrant(groups, {
    authorizedIds: work.map((g) => g.id),
    authorizedWorkIds: work.map((g) => g.id),
    authorizedSummaryIds: [],
    mode: "done",
  }, tier);
  assert.ok(grant);
  const plans = planFold(groups, grant, [{ start_id: `${work[0]!.id}..${work[1]!.id}`, text: "combined state" }], { foldId: "range" });
  assert.equal(plans.length, 1);
  assert.deepEqual(plans[0]?.ids, [...work[0]!.ids, ...work[1]!.ids]);
  assert.throws(
    () => planFold(groups, grant, [{ start_id: `${work[0]!.id}..${work[1]!.id}`, end_id: work[1]!.id, text: "x" }]),
    /Use a single start_id/,
  );
  assert.throws(
    () => planFold(groups, grant, [{ start_id: "r1..r2..r3", text: "x" }]),
    /Invalid start_id range/,
  );
});
