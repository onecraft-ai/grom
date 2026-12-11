import assert from "node:assert/strict";
import test from "node:test";
import {
  isLandableQueueStack,
  planQueueStacks,
  type QueueStackMemberInput,
  queueLandedOnMovedBase,
  queueStackIntentPayload,
} from "./queue-stack.js";
import { queueOutboxKinds } from "./storage/queue-repository.js";

const sha = (character: string) => character.repeat(40);
const eligible = { status: "eligible" } as const;

// A three-layer native stack `main <- 1 <- 2 <- 3`: only the bottom is based on the target.
function member(
  prNumber: number,
  position: number,
  overrides: Partial<QueueStackMemberInput> = {},
): QueueStackMemberInput {
  return {
    prNumber,
    headSha: sha(String(prNumber)),
    baseRef: position === 1 ? "main" : `layer-${position - 1}`,
    stack: { number: 5, position, size: 3, baseRef: "main" },
    optedIn: false,
    readiness: eligible,
    ...overrides,
  };
}

test("the top opted-in member defines the prefix; lower members need no opt-in of their own", () => {
  const [plan] = planQueueStacks([member(3, 3), member(2, 2, { optedIn: true }), member(1, 1)], {
    targetRef: "main",
    active: true,
  });
  assert.ok(plan);
  assert.deepEqual(
    plan.members.map(({ prNumber }) => prNumber),
    [1, 2, 3],
  );
  assert.deepEqual(
    plan.prefix.map(({ prNumber, position }) => [prNumber, position]),
    [
      [1, 1],
      [2, 2],
    ],
  );
  assert.equal(plan.blocking, null);
  assert.deepEqual(
    [...plan.readiness],
    [
      [1, eligible],
      [2, eligible],
    ],
  );
  assert.equal(isLandableQueueStack(plan), true);
});

test("a non-eligible middle member blocks the whole prefix with its own named reason", () => {
  const missing = { status: "blocked", reason: "missing_approval" } as const;
  const [plan] = planQueueStacks(
    [member(1, 1), member(2, 2, { readiness: missing }), member(3, 3, { optedIn: true })],
    { targetRef: "main", active: true },
  );
  assert.ok(plan);
  assert.deepEqual(plan.blocking, { prNumber: 2, readiness: missing });
  assert.deepEqual([...plan.readiness.values()], [missing, missing, missing]);
  assert.equal(isLandableQueueStack(plan), false);
});

test("an explicit remove on a lower member blocks the prefix until it is re-queued", () => {
  const optedOut = { status: "blocked", reason: "opted_out" } as const;
  const [removed] = planQueueStacks(
    [member(1, 1), member(2, 2, { optedOut: true }), member(3, 3, { optedIn: true })],
    { targetRef: "main", active: true },
  );
  assert.deepEqual(removed?.blocking, { prNumber: 2, readiness: optedOut });
  assert.deepEqual([...(removed?.readiness.values() ?? [])], [optedOut, optedOut, optedOut]);
  assert.equal(removed === undefined ? true : isLandableQueueStack(removed), false);

  // A removed member above the opted-in top is outside the prefix and blocks nothing.
  const [above] = planQueueStacks(
    [member(1, 1), member(2, 2, { optedIn: true }), member(3, 3, { optedOut: true })],
    { targetRef: "main", active: true },
  );
  assert.equal(above?.blocking, null);
  assert.equal(above === undefined ? false : isLandableQueueStack(above), true);

  // Re-queueing that member ends the removal.
  const [requeued] = planQueueStacks(
    [member(1, 1), member(2, 2, { optedIn: true }), member(3, 3, { optedIn: true })],
    { targetRef: "main", active: true },
  );
  assert.equal(requeued === undefined ? false : isLandableQueueStack(requeued), true);
});

test("a position gap or a bottom not based on the target leaves the stack incomplete", () => {
  const incomplete = { status: "blocked", reason: "stack_incomplete" } as const;
  const [gap] = planQueueStacks([member(1, 1), member(3, 3, { optedIn: true })], {
    targetRef: "main",
    active: true,
  });
  assert.deepEqual(gap?.blocking, { prNumber: 3, readiness: incomplete });
  assert.deepEqual([...(gap?.readiness.values() ?? [])], [incomplete, incomplete]);

  // The bottom open member is missing: the lowest open one is based on its parent's branch.
  const [missingBottom] = planQueueStacks([member(2, 2), member(3, 3, { optedIn: true })], {
    targetRef: "main",
    active: true,
  });
  assert.deepEqual(missingBottom?.blocking, { prNumber: 2, readiness: incomplete });
  assert.equal(missingBottom === undefined ? true : isLandableQueueStack(missingBottom), false);

  // Once the merged bottom is gone and GitHub rebases the stack onto the target, it is complete.
  const [rebased] = planQueueStacks(
    [member(2, 2, { baseRef: "main" }), member(3, 3, { optedIn: true })],
    { targetRef: "main", active: true },
  );
  assert.equal(rebased?.blocking, null);
  assert.equal(rebased === undefined ? false : isLandableQueueStack(rebased), true);
});

test("without an opt-in there is no prefix, and outside active mode stacks are not landable", () => {
  const [idle] = planQueueStacks([member(1, 1), member(2, 2)], { targetRef: "main", active: true });
  assert.deepEqual(idle?.prefix, []);
  assert.equal(idle?.readiness.size, 0);
  assert.equal(idle === undefined ? true : isLandableQueueStack(idle), false);

  const [canary] = planQueueStacks([member(1, 1), member(2, 2, { optedIn: true })], {
    targetRef: "main",
    active: false,
  });
  assert.deepEqual(
    [...(canary?.readiness.values() ?? [])],
    [
      { status: "blocked", reason: "stack_requires_active" },
      { status: "blocked", reason: "stack_requires_active" },
    ],
  );
  assert.equal(canary === undefined ? true : isLandableQueueStack(canary), false);

  // A stack whose trunk is another branch is not this queue's.
  const elsewhere = member(1, 1, {
    optedIn: true,
    stack: { number: 1, position: 1, size: 1, baseRef: "release" },
  });
  assert.deepEqual(planQueueStacks([elsewhere], { targetRef: "main", active: true }), []);
});

test("stack intents carry an exact plan, and a moved landing base is reported honestly", () => {
  const payloadJson = JSON.stringify({
    mode: "stack",
    stackNumber: 5,
    members: [{ prNumber: 1, headSha: sha("1") }],
    mergeMethod: "merge",
  });
  assert.deepEqual(queueStackIntentPayload({ id: "i", payloadJson }), {
    stackNumber: 5,
    members: [{ prNumber: 1, headSha: sha("1") }],
    mergeMethod: "merge",
  });
  for (const broken of [
    { mode: "fast_path", stackNumber: 5, members: [{ prNumber: 1, headSha: sha("1") }] },
    { mode: "stack", stackNumber: 5, members: [], mergeMethod: "merge" },
    { mode: "stack", stackNumber: 5, members: [{ prNumber: 1, headSha: sha("1") }] },
  ]) {
    assert.throws(() => queueStackIntentPayload({ id: "i", payloadJson: JSON.stringify(broken) }));
  }
  const landed = { kind: queueOutboxKinds.mergeStack, expectedOldSha: sha("a") };
  assert.equal(queueLandedOnMovedBase({ ...landed, landedBaseSha: sha("a") }), false);
  assert.equal(queueLandedOnMovedBase({ ...landed, landedBaseSha: sha("b") }), true);
  assert.equal(queueLandedOnMovedBase({ ...landed, landedBaseSha: null }), null);
  assert.equal(
    queueLandedOnMovedBase({ ...landed, kind: queueOutboxKinds.landRef, landedBaseSha: sha("b") }),
    null,
  );
});
