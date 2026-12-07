import assert from "node:assert/strict";
import test from "node:test";
import type { QueueReadinessInput } from "./queue-policy.js";
import {
  evaluateQueueEligibility,
  orderQueueCandidates,
  planQueueBatch,
  planSpeculativeQueueBatch,
  shadowBatchSizes,
  sizeQueueBatchScenario,
} from "./queue-policy.js";

test("readiness requires exact check provenance, complete evidence and repository approvals", () => {
  const check = { name: "build", appId: 7 };
  const valid = {
    open: true,
    draft: false,
    mergeability: "clean",
    coverageComplete: true,
    approvalsSatisfied: true,
    requiredChecks: [check],
    checks: [{ ...check, conclusion: "success" }],
  } satisfies QueueReadinessInput;
  assert.deepEqual(evaluateQueueEligibility(valid), { status: "eligible" });
  assert.deepEqual(
    evaluateQueueEligibility({
      ...valid,
      checks: [{ ...check, appId: 8, conclusion: "success" }],
    }),
    { status: "unknown", reason: "check_never_reported" },
  );
  for (const conclusion of ["skipped", "neutral", "failure"] as const) {
    assert.deepEqual(evaluateQueueEligibility({ ...valid, checks: [{ ...check, conclusion }] }), {
      status: "blocked",
      reason: "required_check_failed",
    });
  }
  assert.deepEqual(
    evaluateQueueEligibility({ ...valid, checks: [{ ...check, conclusion: "pending" }] }),
    { status: "blocked", reason: "required_check_pending" },
  );
  const cases = [
    [{ open: false }, { status: "blocked", reason: "closed" }],
    [{ draft: true }, { status: "blocked", reason: "draft" }],
    [{ mergeability: "conflict" }, { status: "blocked", reason: "merge_conflict" }],
    [{ mergeability: "pending" }, { status: "unknown", reason: "mergeability_pending" }],
    [{ mergeability: "behind" }, { status: "blocked", reason: "behind_base" }],
    [{ mergeability: "behind", simulateBehindBase: true }, { status: "eligible" }],
    [{ coverageComplete: false }, { status: "unknown", reason: "coverage_partial" }],
    [{ requiredChecks: null }, { status: "unknown", reason: "required_checks_unreadable" }],
    [{ approvalsSatisfied: false }, { status: "blocked", reason: "missing_approval" }],
  ] satisfies [Partial<QueueReadinessInput>, { status: string; reason?: string }][];
  for (const [overrides, outcome] of cases) {
    assert.deepEqual(evaluateQueueEligibility({ ...valid, ...overrides }), outcome);
  }
});

test("aging promotes older work and numeric IDs break exact ties", () => {
  const items = [
    { prNumber: 10, enqueuedAtMs: 1_000, priority: 2, bypassCount: 0 },
    { prNumber: 2, enqueuedAtMs: 1_000, priority: 2, bypassCount: 0 },
    { prNumber: 1, enqueuedAtMs: 0, priority: 0, bypassCount: 0 },
  ];
  assert.deepEqual(
    orderQueueCandidates(items, 1_000, 500).map(({ prNumber }) => prNumber),
    [1, 2, 10],
  );
  assert.deepEqual(
    orderQueueCandidates(items, 1_000, 600).map(({ prNumber }) => prNumber),
    [2, 10, 1],
  );
  assert.deepEqual(
    items.map(({ prNumber }) => prNumber),
    [10, 2, 1],
  );
});

test("bypassed eligible items are pinned after three skipped batches", () => {
  const options = { nowMs: 10, agingStepMs: 10, size: 1 };
  let waiting = { prNumber: 1, enqueuedAtMs: 0, priority: 0, bypassCount: 0 };
  const newcomer = { enqueuedAtMs: 1, priority: 20, bypassCount: 0 };
  for (const prNumber of [2, 3, 4]) {
    const plan = planQueueBatch([waiting, { ...newcomer, prNumber }], options);
    assert.equal(plan.members[0]?.prNumber, prNumber);
    assert.deepEqual(plan.bypassed, [{ prNumber: 1, bypassCount: prNumber - 1 }]);
    waiting = { ...waiting, bypassCount: prNumber - 1 };
  }
  const pinned = planQueueBatch([waiting, { ...newcomer, prNumber: 5 }], options);
  assert.deepEqual(pinned.members, [waiting]);
  assert.deepEqual(pinned.bypassed, [{ prNumber: 5, bypassCount: 1 }]);
  assert.deepEqual(planQueueBatch([], options), { members: [], bypassed: [] });
});

test("a barrier ends the preceding batch and runs alone at the head", () => {
  const item = { enqueuedAtMs: 0, priority: 0, bypassCount: 0 };
  const first = { ...item, prNumber: 1 };
  const barrier = { ...item, prNumber: 2, barrier: true };
  const third = { ...item, prNumber: 3 };
  const options = { nowMs: 0, agingStepMs: 10, size: 3 };
  assert.deepEqual(planQueueBatch([first, barrier, third], options).members, [first]);
  assert.deepEqual(planQueueBatch([barrier, third], options).members, [barrier]);
});

test("all pinned items precede higher-priority work and the barrier is applied afterwards", () => {
  const item = { enqueuedAtMs: 0, priority: 0, bypassCount: 0 };
  const first = { ...item, prNumber: 1, bypassCount: 4 };
  const second = { ...item, prNumber: 2, bypassCount: 3 };
  const barrier = { ...item, prNumber: 3, priority: 10, barrier: true };
  assert.deepEqual(
    planQueueBatch([barrier, second, first], { nowMs: 0, agingStepMs: 10, size: 3 }).members,
    [first, second],
  );
});

test("scenario sizing uses the rolling attributable sample, Beta prior and pilot bounds", () => {
  assert.deepEqual(shadowBatchSizes, [1, 3]);
  assert.deepEqual(sizeQueueBatchScenario([]), {
    size: 4,
    failureProbability: 0.05,
    sampleSize: 0,
  });
  assert.deepEqual(
    sizeQueueBatchScenario(["culprit", "passed", "flake", "passed", "infra_failure"], {
      window: 2,
    }),
    { size: 5, failureProbability: 1 / 22, sampleSize: 2 },
  );
  assert.equal(sizeQueueBatchScenario(Array<"passed">(60).fill("passed")).size, 6);
  assert.equal(sizeQueueBatchScenario([], { ciConcurrency: 2 }).size, 2);
  assert.equal(
    sizeQueueBatchScenario(Array<"culprit">(10).fill("culprit"), { minBatch: 2 }).size,
    1,
  );
  assert.throws(() => sizeQueueBatchScenario([], { window: 0 }), RangeError);
});

function speculativeMember(prNumber: number, directory = "src/api", bypassCount = 0) {
  return {
    prNumber,
    headSha: prNumber.toString(16).padStart(40, "0"),
    changedPaths: [`${directory}/${prNumber}.ts`],
    priority: 0,
    enqueuedAtMs: 0,
    bypassCount,
  };
}

test("speculation obeys batch configuration, lane boundaries and global barrier order", () => {
  const members = [
    speculativeMember(1),
    speculativeMember(3, "src/ui"),
    speculativeMember(4),
    speculativeMember(5),
    speculativeMember(6),
  ];
  const plan = (maxSize: number, extra: typeof members = []) =>
    planSpeculativeQueueBatch([...extra, ...members], {
      nowMs: 0,
      agingStepMs: 1,
      batch: { maxSize },
    });
  const prs = (result: ReturnType<typeof plan>) => result.members.map(({ prNumber }) => prNumber);

  assert.deepEqual(prs(plan(3)), [1, 4, 5]);
  assert.deepEqual(plan(3).bypassed, [{ prNumber: 6, bypassCount: 1 }]);
  assert.deepEqual(prs(plan(2)), [1, 4]);

  const barrier = {
    ...speculativeMember(2),
    changedPaths: [".github/workflows/test.yml"],
    priority: 1,
  };
  assert.deepEqual(prs(plan(3, [barrier])), [2]);
  assert.deepEqual(plan(3, [barrier]).bypassed, []);

  // A barrier between ranked items prevents the batch from reaching later members of its lane.
  const afterHead = { ...barrier, priority: 0 };
  assert.deepEqual(prs(plan(3, [afterHead])), [1]);
});

test("a skipped item is pinned at the head once it hits the bypass limit", () => {
  const options = { nowMs: 0, agingStepMs: 1, batch: { maxSize: 1 }, maxBypass: 2 };
  const skipped = speculativeMember(2, "src/api", 1);
  const first = planSpeculativeQueueBatch([speculativeMember(1), skipped], options);
  assert.deepEqual(first.bypassed, [{ prNumber: 2, bypassCount: 2 }]);
  const pinned = { ...skipped, ...first.bypassed[0] };
  const next = planSpeculativeQueueBatch(
    [speculativeMember(1), pinned, speculativeMember(3, "src/ui")],
    options,
  );
  assert.deepEqual(next.members, [pinned]);
});
