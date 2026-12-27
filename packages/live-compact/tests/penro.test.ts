import assert from "node:assert/strict";
import test from "node:test";

// Penro Loop v1.2.0 policy core (PORTING.md #69), ported from
// DSH 1.3.0 / carrot 0.22.0 upstream test cases.
import {
  POLICY_PRIORS,
  PolicyController,
  SessionEstimators,
  computeBashIngressThreshold,
  computeFixedCompactionCost,
  computeReworkCost,
  deletionBoundaryError,
  hybridSettings,
  inventoryContext,
  policySettings,
  resolveModelConservatism,
  resolvePriceRates,
  resolvePricingCliff,
  shouldOffloadMeasuredIngress,
  validateDeletionBoundary,
  type PenroNode,
} from "../src/index.ts";

const rates: [number, number, number] = [2.5, 0.25, 15];
const node = (id: string, kind: PenroNode["kind"], tokens: number): PenroNode => ({ id, kind, tokens, complete: true });
const history = [node("r1", "work", 80000), node("user", "user", 100), node("r2", "work", 1000)];

test("tariff priority, provider namespaces and cliff", () => {
  assert.deepEqual(resolvePriceRates("deepseek/deepseek-v4.1-flash"), [0.15, 0.003, 0.6]);
  assert.deepEqual(resolvePriceRates("zai/glm-5.3-flash"), [0.15, 0.03, 0.5]);
  assert.deepEqual(resolvePriceRates("claude-opus-4-6-20260101"), [5, 0.5, 25]);
  assert.deepEqual(resolvePriceRates("hy4-flash", undefined, { input: 2, cacheRead: 1, output: 4 }), [2, 1, 4]);
  assert.deepEqual(resolvePriceRates("step-5", rates, { input: 2, cacheRead: 1, output: 4 }), rates);
  assert.throws(() => resolvePriceRates("any", [1, 0, 4]));
  assert.equal(resolvePricingCliff("openai/gpt-5.4"), 272000);
  assert.equal(resolvePricingCliff("gemini-2.5-pro"), 200000);
  assert.equal(resolvePricingCliff("gpt-5.4-mini"), undefined);
});

test("cache-equivalent accounting and strict measured ingress inequalities", () => {
  assert.equal(computeFixedCompactionCost(rates, 1, 10000, 100, 1000), 25000);
  assert.equal(computeReworkCost(rates, 1, 10000, 500), 39600);
  assert.equal(computeBashIngressThreshold(rates, 1, 0, 10, 650), 1300);
  const ok = (total: number, q = 0, latest = 0) =>
    shouldOffloadMeasuredIngress(rates, 1, latest, 10, total, 1000, q, POLICY_PRIORS.DEFAULT_READ_HARD_CAP, 990);
  assert.equal(ok(2159), false);
  assert.equal(ok(2160), true);
  assert.equal(ok(10000, 0.8, 2000000), false);
  assert.equal(ok(10000, 0.1, 100000), true);
  assert.equal(shouldOffloadMeasuredIngress([1, 1, 1], 1, 0, 1, 700, 175, 1, POLICY_PRIORS.DEFAULT_READ_HARD_CAP), false);
});

test("latest estimators bound tau and separate mixed from pure folds", () => {
  const e = new SessionEstimators("latest");
  assert.equal(e.getOffloadPrior(), 0.1);
  e.observeOffload(true);
  assert.equal(e.getOffloadPrior(), 2 / 11);
  e.observeReuse(20, true);
  assert.ok(e.getTau() > 10);
  assert.equal(e.getDoneMissRate(), 1);
  const pure = e.expectedFoldOut(2000);
  e.observeCompaction({
    kind: "fold",
    pool: "done",
    removedTokens: 8000,
    removedSummaryTokens: 2000,
    summaryTokens: 600,
  });
  assert.equal(e.expectedFoldOut(2000), pure);
  assert.ok(e.expectedFoldOut(2000, true) < pure);
  for (let i = 0; i < 300; i++) {
    e.observeReuse(9999);
    e.observeOffload(true);
  }
  assert.ok(e.getTau() <= 40 && e.getOffloadPrior() <= 0.85);
  assert.equal(e.getBrakingMargin(10000, POLICY_PRIORS.DEFAULT_READ_HARD_CAP), 3500);
  // DSH 1.3.0: experimental carry steps are bounded by MAX_CARRY_STEPS.
  const x = new SessionEstimators("experimental");
  for (let i = 0; i < 20; i += 1) x.observeCompaction({ kind: "fold", pool: "done", removedTokens: 0, removedSummaryTokens: 0, summaryTokens: 0 });
  assert.ok(Number.isFinite(x.carrySteps) && x.carrySteps <= POLICY_PRIORS.MAX_CARRY_STEPS);
});

test("latest quiet work turn decays tau feedback and archiveMisses by 0.9", () => {
  const p = new PolicyController({ usableWindow: 200000, rates, preset: "latest" });
  p.decide(history, 40000);
  p.observeReread(20, true);
  const before = p.getStats();
  assert.ok(before.archiveMisses === 1);
  assert.ok(before.tau > before.baseTau);

  // Turn with the miss itself does NOT decay.
  p.onUserTurn();
  assert.equal(p.getStats().archiveMisses, 1);

  // Next work turn has stageCalls > 0 and zero misses → decays by 0.9 on user turn end.
  p.decide(history, 41000);
  p.onQuietTurnDecay();
  const after = p.getStats();
  assert.ok(Math.abs(after.archiveMisses - 0.9) < 1e-9);
  assert.ok(Math.abs(after.tau - (before.baseTau + (before.tau - before.baseTau) * 0.9)) < 1e-9);

  // Calling again without stageCalls does NOT decay further.
  p.onQuietTurnDecay();
  assert.ok(Math.abs(p.getStats().archiveMisses - 0.9) < 1e-9);
});

test("cliff and urgent decisions keep the active user out of authorized work", () => {
  const p = new PolicyController({ usableWindow: 1000000, rates, cliff: 272000, preset: "latest" });
  const decision = p.decide(history, 271000);
  assert.equal(decision.mode, "cliff");
  assert.deepEqual(decision.candidateIds, ["r1"]);
  assert.equal(inventoryContext(history).activeTotalTokens, 1000);
  assert.equal(p.decide(history, 999999).mode, "urgent");
  assert.ok(!decision.authorizedIds.includes("user"));
  const custom = new PolicyController({ usableWindow: 1000000, rates, rentCost: () => 1e7 });
  assert.equal(custom.decide(history, 90000).mode, "done");
});

test("Flash uses Penro lightModel without a second threshold", () => {
  for (const model of ["step-5", "hy4-flash", "glm-5.3-flash", "deepseek-v4.1-flash", "mini", "lite", "haiku", "nano", "small"]) {
    assert.deepEqual(resolveModelConservatism(model), { lambda: 2, activeWorkHysteresis: 2, fidelityContract: true });
    assert.deepEqual(resolveModelConservatism(model, "standard"), {
      lambda: 1, activeWorkHysteresis: 2, fidelityContract: false,
    });
    assert.equal(resolveModelConservatism(model, 1.65).fidelityContract, false);
  }
  assert.equal(resolveModelConservatism("pro", "light").lambda, 2);
  assert.equal(resolveModelConservatism("sonnet", 1.65).lambda, 1.65);
  assert.equal(resolveModelConservatism("pro", 2.2).fidelityContract, true);
  assert.equal(resolveModelConservatism("deepseek-v4-pro").lambda, 1);
});

test("presets: latest/vnext aliases, paper-v1 pins lambda and defaultLambda applies", () => {
  assert.equal(policySettings({ preset: "vnext" }).preset, "latest");
  assert.equal(policySettings({ preset: "vnext" }, 2).lambda, 2);
  assert.equal(policySettings({ preset: "paper-v1" }, 2).lambda, 1);
  assert.equal(policySettings({ preset: "latest", lambda: 1.5 }).lambda, 1.5);
  assert.throws(() => policySettings({ preset: "bogus" }));
  assert.throws(() => policySettings({ lambda: 2, conservatism: 1 }));
});

test("optional ingress floor accepts zero and respects config priority", () => {
  const env = { SPINE_INGRESS_MIN_TOKENS: "13500" };
  assert.equal(hybridSettings({}, env).ingressMinTokens, 13500);
  for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])
    assert.equal(hybridSettings({ ingressMinTokens: value }, env).ingressMinTokens, 0);
  assert.equal(hybridSettings({}, {}).ingressMinTokens, 0);
});

test("hybrid defaults are all-on and env switches parse like upstream", () => {
  assert.deepEqual(hybridSettings({}, {}), {
    localCut: true, ingressOffload: true, ingressMinTokens: 0, stageFold: true, foldConservatism: "auto",
  });
  assert.equal(hybridSettings({}, { SPINE_LOCAL_CUT: "0" }).localCut, false);
  assert.equal(hybridSettings({}, { SPINE_LOCAL_CUT: "off" }).localCut, false);
  assert.equal(hybridSettings({}, { SPINE_INGRESS_OFFLOAD: "no" }).ingressOffload, false);
  assert.equal(hybridSettings({}, { SPINE_STAGE_FOLD: "yes" }).stageFold, true);
  assert.equal(hybridSettings({ localCut: false }, { SPINE_LOCAL_CUT: "1" }).localCut, false);
  assert.equal(hybridSettings({ foldConservatism: "light" }, {}).foldConservatism, "light");
  assert.equal(hybridSettings({ foldConservatism: 1.5 }, {}).foldConservatism, 1.5);
  assert.equal(hybridSettings({ foldConservatism: "bogus" }, {}).foldConservatism, "auto");
});

test("ski rental accumulates exactly until done, active and summary decisions fire", () => {
  const user = node("u", "user", 100);
  const cases: [string, "rentDone" | "rentActive" | "rentSummary", PenroNode[], number, number][] = [
    ["done", "rentDone", [node("a", "work", 5500), user], 5060, 13],
    ["active", "rentActive", [user, ...Array.from({ length: 21 }, (_, i) => node("r" + i, "work", 2000))], 34960, 23],
    ["fold", "rentSummary", [node("x1", "summary", 6000), node("x2", "summary", 6000), user], 7500, 10],
  ];
  for (const [mode, key, nodes, rent, due] of cases) {
    const p = new PolicyController({ usableWindow: 200000, rates: [1, 1, 1], lambda: 2, preset: "latest" });
    for (let step = 1; step < due; step++) {
      assert.equal(p.decide(nodes, 30000).shouldNotify, false);
      assert.equal(p[key], step * rent);
    }
    const d = p.decide(nodes, 30000);
    assert.equal(d.mode, mode);
    assert.equal(d.shouldNotify, true);
    assert.equal(p[key], 0);
    assert.ok(validateDeletionBoundary(d, d.authorizedIds));
    assert.equal(validateDeletionBoundary(d, ["u"]), false);
    if (mode === "active") assert.equal(validateDeletionBoundary(d, ["r0", "r2"]), false);
  }
});

test("a surface delta moves the step baseline without observing a synthetic step", () => {
  const p = new PolicyController({ usableWindow: 200000, rates });
  p.onSurfaceDelta(-500);
  assert.equal(p.est.prevLatest, undefined);
  p.decide(history, 20000);
  const deltas = [...p.est.deltas];
  p.onSurfaceDelta(-11000);
  p.decide(history, 9300);
  assert.deepEqual(p.est.deltas, [...deltas, 300]);
  p.onSurfaceDelta(-30000);
  assert.equal(p.est.prevLatest, 0);
  p.resetStepBaseline();
  p.decide(history, 40000);
  assert.deepEqual(p.est.deltas, [...deltas, 300]);
});

test("deletionBoundaryError reports duplicate and non-contiguous work/summary segments (DSH 1.3.0)", () => {
  const decision = {
    mode: "done",
    foldOnlyAuthorized: false,
    authorizedIds: ["r1", "r2", "r3", "x1", "x2"],
    authorizedWorkIds: ["r1", "r2", "r3"],
    authorizedSummaryIds: ["x1", "x2"],
  } as unknown as Parameters<typeof deletionBoundaryError>[0];
  assert.equal(deletionBoundaryError(decision, ["r1", "r2"]), null);
  assert.match(deletionBoundaryError(decision, ["r1", "r3"]) ?? "", /non-contiguous/);
  assert.match(deletionBoundaryError(decision, ["r2", "r2"]) ?? "", /Duplicate/);
  assert.equal(deletionBoundaryError(decision, ["r1", "u"]), "Protected fold range");
  assert.equal(deletionBoundaryError(decision, ["r1", "x1"]), null);
  assert.equal(validateDeletionBoundary(decision, ["r1", "r2"]), true);
  assert.equal(validateDeletionBoundary(decision, []), false);
});
