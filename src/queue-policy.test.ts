import assert from "node:assert/strict";
import test from "node:test";
import type { QueueReadinessInput } from "./queue-policy.js";
import {
  evaluateQueueEligibility,
  orderQueueCandidates,
  planQueueBatch,
  planSpeculativeQueueBatch,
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
    speculativeMember(7),
  ];
  const plan = (maxSize: number, extra: typeof members = []) =>
    planSpeculativeQueueBatch([...extra, ...members], {
      nowMs: 0,
      agingStepMs: 1,
      batch: { minSize: 1, maxSize },
    });
  const prs = (result: ReturnType<typeof plan>) => result.members.map(({ prNumber }) => prNumber);

  assert.deepEqual(prs(plan(3)), [1, 4, 5]);
  assert.deepEqual(plan(3).bypassed, [
    { prNumber: 6, bypassCount: 1 },
    { prNumber: 7, bypassCount: 1 },
  ]);
  assert.deepEqual(prs(plan(2)), [1, 4]);
  assert.deepEqual(prs(plan(8)), [1, 4, 5, 6, 7]);
  assert.deepEqual(plan(8).bypassed, []);

  const barrier = {
    ...speculativeMember(2),
    changedPaths: [".github/workflows/test.yml"],
    priority: 1,
  };
  assert.deepEqual(prs(plan(8, [barrier])), [2]);
  assert.deepEqual(plan(8, [barrier]).bypassed, []);

  // A barrier between ranked items prevents the batch from reaching later members of its lane.
  const afterHead = { ...barrier, priority: 0 };
  assert.deepEqual(prs(plan(8, [afterHead])), [1]);
});

test("speculation assembles batches larger than sixteen members when configured", () => {
  const items = Array.from({ length: 20 }, (_, index) => speculativeMember(index + 1));
  const plan = (minSize: number, maxSize: number) =>
    planSpeculativeQueueBatch(items, {
      nowMs: 0,
      agingStepMs: 1,
      batch: { minSize, maxSize },
    });

  assert.deepEqual(plan(16, 16).members, items.slice(0, 16));
  assert.deepEqual(
    plan(16, 16).bypassed,
    items.slice(16).map(({ prNumber }) => ({ prNumber, bypassCount: 1 })),
  );
  assert.deepEqual(plan(17, 18).members, items.slice(0, 18));
  assert.deepEqual(
    plan(17, 18).bypassed,
    items.slice(18).map(({ prNumber }) => ({ prNumber, bypassCount: 1 })),
  );
  assert.deepEqual(plan(20, 20).members, items);
  assert.deepEqual(plan(20, 20).bypassed, []);
});

test("a skipped item is pinned at the head once it hits the bypass limit", () => {
  const options = { nowMs: 0, agingStepMs: 1, batch: { minSize: 1, maxSize: 1 }, maxBypass: 2 };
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

test("speculation waits for the minimum in the leading lane without counting bypasses", () => {
  const options = { nowMs: 0, agingStepMs: 1, batch: { minSize: 2, maxSize: 3 } };
  const head = speculativeMember(1);
  const otherLane = speculativeMember(2, "src/ui");
  const peer = speculativeMember(3);
  assert.deepEqual(planSpeculativeQueueBatch([head, otherLane], options), {
    laneKey: null,
    members: [],
    bypassed: [],
    waitUntilMs: null,
  });
  assert.deepEqual(planSpeculativeQueueBatch([head, otherLane, peer], options).members, [
    head,
    peer,
  ]);
});

const eligibleAtMs = 1_000_000;
const waitDeadlineMs = eligibleAtMs + 300_000;
const waitingMember = (prNumber: number, directory = "src/api") => ({
  ...speculativeMember(prNumber, directory),
  enqueuedAtMs: eligibleAtMs - 50_000,
  eligibleAtMs: (eligibleAtMs + (prNumber - 1) * 10_000) as number | null,
});
const planWithWait = (
  items: readonly ReturnType<typeof waitingMember>[],
  nowMs: number,
  batch: { minSize: number; maxSize: number; minWaitSeconds?: number } = {
    minSize: 3,
    maxSize: 3,
    minWaitSeconds: 300,
  },
) => planSpeculativeQueueBatch(items, { nowMs, agingStepMs: 60_000, batch });

test("an undersized batch starts once the leading candidate's wait deadline elapses", () => {
  const head = waitingMember(1);
  const peer = waitingMember(2);
  const otherLane = waitingMember(3, "src/ui");
  const items = [head, peer, otherLane];
  const idle = { laneKey: null, members: [], bypassed: [], waitUntilMs: waitDeadlineMs };

  assert.deepEqual(planWithWait(items, eligibleAtMs), idle);
  assert.deepEqual(planWithWait(items, waitDeadlineMs - 1), idle);

  const started = planWithWait(items, waitDeadlineMs);
  assert.deepEqual(started.members, [head, peer]);
  assert.equal(started.waitUntilMs, null);
  assert.notEqual(started.laneKey, null);
  // The other lane was never part of this selection, so starting short costs it no bypass.
  assert.deepEqual(started.bypassed, []);

  // Silence long past the deadline changes nothing about the composition.
  assert.deepEqual(planWithWait(items, waitDeadlineMs + 86_400_000).members, [head, peer]);
});

test("a full batch starts immediately and never reports a wait", () => {
  const items = [waitingMember(1), waitingMember(2), waitingMember(3)];
  const full = planWithWait(items, eligibleAtMs);
  assert.deepEqual(full.members, items);
  assert.equal(full.waitUntilMs, null);

  // More candidates than the maximum still start at once and bypass the rest.
  const extra = waitingMember(4);
  const capped = planWithWait([...items, extra], eligibleAtMs);
  assert.deepEqual(capped.members, items);
  assert.deepEqual(capped.bypassed, [{ prNumber: 4, bypassCount: 1 }]);
});

test("the wait deadline starts a singleton that a leading global barrier cuts off", () => {
  const barrier = { ...waitingMember(1), changedPaths: ["package-lock.json"] };
  const items = [barrier, waitingMember(2), waitingMember(3), waitingMember(4)];
  assert.deepEqual(planWithWait(items, waitDeadlineMs - 1), {
    laneKey: null,
    members: [],
    bypassed: [],
    waitUntilMs: waitDeadlineMs,
  });
  const started = planWithWait(items, waitDeadlineMs);
  assert.deepEqual(started.members, [barrier]);
  assert.deepEqual(started.bypassed, []);

  // A barrier behind the head truncates the selection to the head alone.
  const blocked = { ...waitingMember(2), changedPaths: ["package-lock.json"] };
  const behind = [waitingMember(1), blocked, waitingMember(3)];
  assert.equal(planWithWait(behind, waitDeadlineMs - 1).waitUntilMs, waitDeadlineMs);
  assert.deepEqual(planWithWait(behind, waitDeadlineMs).members, [behind[0]]);
});

test("the wait deadline is anchored to the leading candidate and later arrivals cannot move it", () => {
  const head = waitingMember(1);
  // A candidate that became eligible later, in the lane or outside it, leaves the deadline alone.
  const late = { ...waitingMember(2), eligibleAtMs: waitDeadlineMs - 1 };
  const elsewhere = { ...waitingMember(3, "src/ui"), eligibleAtMs: waitDeadlineMs - 1 };
  for (const items of [[head], [head, late], [head, elsewhere], [elsewhere, late, head]]) {
    for (const nowMs of [eligibleAtMs, eligibleAtMs + 150_000, waitDeadlineMs - 1]) {
      assert.equal(planWithWait(items, nowMs).waitUntilMs, waitDeadlineMs);
    }
  }
  assert.deepEqual(planWithWait([head, late], waitDeadlineMs).members, [head, late]);
});

test("without a wait ceiling an undersized batch keeps waiting indefinitely", () => {
  const items = [waitingMember(1), waitingMember(2)];
  const idle = { laneKey: null, members: [], bypassed: [], waitUntilMs: null };
  const farFuture = waitDeadlineMs + 365 * 86_400_000;
  assert.deepEqual(planWithWait(items, farFuture, { minSize: 3, maxSize: 3 }), idle);
  assert.deepEqual(
    planWithWait(items, farFuture, { minSize: 3, maxSize: 3, minWaitSeconds: 0 }),
    idle,
  );
  // A candidate without a recorded eligibility time has no anchor and therefore no deadline.
  const unanchored = [{ ...waitingMember(1), eligibleAtMs: null }];
  assert.deepEqual(planWithWait(unanchored, farFuture), idle);
  // With a minimum of one there is nothing to wait for.
  const single = planWithWait([waitingMember(1)], eligibleAtMs, {
    minSize: 1,
    maxSize: 3,
    minWaitSeconds: 300,
  });
  assert.equal(single.members.length, 1);
  assert.equal(single.waitUntilMs, null);

  for (const minWaitSeconds of [-1, 1.5, Number.NaN]) {
    assert.throws(
      () => planWithWait(items, eligibleAtMs, { minSize: 2, maxSize: 3, minWaitSeconds }),
      RangeError,
    );
  }
});
