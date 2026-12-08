import assert from "node:assert/strict";
import test from "node:test";
import {
  applyQueueStep,
  type BatchAssemblyStartedPayload,
  type BatchSignalKind,
  canonicalQueuePayloadJson,
  emptyQueueSnapshot,
  type PrObservedPayload,
  parseQueueEvent,
  planQueueStep,
  planRecordedQueueStep,
  type QueueEvent,
  type QueueEventBody,
  type QueueSnapshot,
  type QueueStepPlan,
  queueBatchStates,
  queueEffectKinds,
  queueEntityTypes,
  queueEventKinds,
  queueItemId,
  queueItemStates,
  queueReadinessClasses,
  queueReasons,
  replayQueueEvents,
  type StoredQueueEvent,
  type StoredQueueTransition,
  speculativeQueueAttemptKinds,
  storedQueueTransition,
  terminalQueueBatchStates,
  terminalQueueItemStates,
  validateQueueEvent,
  verifyQueueReplay,
} from "./queue-state-machine.js";

const repositoryId = "20002";
const sha = (character: string): string => character.repeat(40);

type SignalKind = Exclude<BatchSignalKind, "batch_split">;

function queueEvent(observedAtMs: number, body: QueueEventBody, eventId?: string): QueueEvent {
  return {
    eventId: eventId ?? `event-${String(observedAtMs)}`,
    repositoryId,
    observedAtMs,
    simulated: true,
    ...body,
  };
}

function prObserved(
  observedAtMs: number,
  prNumber: number,
  head: string,
  overrides: Partial<PrObservedPayload> = {},
): QueueEvent {
  return queueEvent(observedAtMs, {
    kind: "pr_observed",
    payload: {
      prNumber,
      headSha: sha(head),
      baseRef: "main",
      draft: false,
      readiness: "eligible",
      readinessReason: null,
      laneKey: "global",
      priority: 0,
      ...overrides,
    },
  });
}

function batchStarted(
  observedAtMs: number,
  batchId: string,
  memberItemIds: readonly string[],
  overrides: Partial<BatchAssemblyStartedPayload> = {},
): QueueEvent {
  return queueEvent(observedAtMs, {
    kind: "batch_assembly_started",
    payload: {
      batchId,
      targetRef: "main",
      scenarioId: "b3",
      attemptKind: "speculative",
      laneKey: "global",
      parentBatchId: null,
      baseSha: sha("a"),
      memberItemIds,
      depth: 0,
      authorDateMs: observedAtMs,
      ...overrides,
    },
  });
}

function signal(observedAtMs: number, kind: SignalKind, batchId: string): QueueEvent {
  return queueEvent(observedAtMs, { kind, payload: { batchId } });
}

function fold(events: readonly QueueEvent[]): {
  readonly snapshot: QueueSnapshot;
  readonly plans: readonly QueueStepPlan[];
} {
  let snapshot = emptyQueueSnapshot();
  const plans: QueueStepPlan[] = [];
  for (const event of events) {
    const plan = planRecordedQueueStep(snapshot, event);
    plans.push(plan);
    snapshot = applyQueueStep(snapshot, plan);
  }
  return { snapshot, plans };
}

function brief(plan: QueueStepPlan | undefined): unknown[] {
  return (plan?.transitions ?? []).map((transition) => [
    transition.entityType,
    transition.entityId,
    transition.fromState,
    transition.toState,
    transition.reason,
  ]);
}

const item = (prNumber: number, generation = 1): string =>
  queueItemId(repositoryId, prNumber, generation);

test("queue vocabularies are unique structural tokens owned by one registry", () => {
  for (const registry of [
    queueItemStates,
    queueBatchStates,
    queueEntityTypes,
    queueReadinessClasses,
    queueReasons,
    queueEventKinds,
    queueEffectKinds,
  ]) {
    assert.equal(new Set<string>(registry).size, registry.length);
    for (const value of registry) assert.match(value, /^[a-z0-9_]{1,64}$/u);
  }
  for (const state of terminalQueueItemStates) assert.ok(queueItemStates.includes(state));
  for (const state of terminalQueueBatchStates) assert.ok(queueBatchStates.includes(state));
});

test("an eligible pull request is observed and queued in one step", () => {
  const { snapshot, plans } = fold([prObserved(1_000, 7, "b")]);
  assert.deepEqual(brief(plans[0]), [
    ["item", item(7), null, "observed", null],
    ["item", item(7), "observed", "queued", null],
  ]);
  assert.deepEqual(plans[0]?.effects, [
    { kind: "assemble_batch", repositoryId, targetRef: "main", laneKey: "global" },
  ]);
  assert.equal(plans[0]?.ignoredReason, null);
  const record = snapshot.items.get(item(7));
  assert.equal(record?.state, "queued");
  assert.equal(record?.stateVersion, 2);
  assert.equal(record?.enqueuedAtMs, 1_000);
  assert.equal(record?.eligibleAtMs, 1_000);
  assert.equal(record?.simulated, true);
});

test("readiness changes move an item between waiting and queued without a new generation", () => {
  const { snapshot, plans } = fold([
    prObserved(1_000, 7, "b", { readiness: "blocked", readinessReason: "required_check_pending" }),
    prObserved(2_000, 7, "b"),
    prObserved(3_000, 7, "b", { readiness: "unknown", readinessReason: "mergeability_pending" }),
    prObserved(4_000, 7, "b"),
    prObserved(5_000, 7, "b"),
  ]);
  assert.deepEqual(brief(plans[0]), [["item", item(7), null, "observed", null]]);
  assert.deepEqual(brief(plans[1]), [["item", item(7), "observed", "queued", null]]);
  assert.deepEqual(brief(plans[2]), [
    ["item", item(7), "queued", "observed", "mergeability_pending"],
  ]);
  assert.deepEqual(brief(plans[3]), [["item", item(7), "observed", "queued", null]]);
  assert.deepEqual(brief(plans[4]), []);
  assert.equal(snapshot.items.size, 1);
  assert.equal(snapshot.items.get(item(7))?.eligibleAtMs, 2_000);
});

test("a head change supersedes the generation and its batches and releases other members", () => {
  const { snapshot, plans } = fold([
    prObserved(1_000, 1, "b"),
    prObserved(1_001, 2, "c"),
    batchStarted(2_000, "batch-b3", [item(1), item(2)]),
    batchStarted(2_001, "batch-b1", [item(1)], { scenarioId: "b1" }),
    prObserved(3_000, 2, "d"),
    queueEvent(4_000, {
      kind: "batch_conflicted",
      payload: { batchId: "batch-b1", ortDurationMs: 12 },
    }),
  ]);
  assert.deepEqual(brief(plans[2]), [
    ["batch", "batch-b3", null, "assembling", null],
    ["item", item(1), "queued", "batched", null],
    ["item", item(2), "queued", "batched", null],
  ]);
  assert.deepEqual(brief(plans[3]), [["batch", "batch-b1", null, "assembling", null]]);
  assert.deepEqual(brief(plans[4]), [
    ["item", item(2), "batched", "superseded", "head_changed"],
    ["batch", "batch-b3", "assembling", "superseded", "member_head_changed"],
    ["item", item(2, 2), null, "observed", null],
    ["item", item(2, 2), "observed", "queued", null],
  ]);
  assert.deepEqual(plans[4]?.effects, [
    {
      kind: "record_scenario",
      repositoryId,
      batchId: "batch-b3",
      scenarioId: "b3",
      outcome: "superseded",
    },
    { kind: "assemble_batch", repositoryId, targetRef: "main", laneKey: "global" },
  ]);
  assert.deepEqual(brief(plans[5]), [
    ["batch", "batch-b1", "assembling", "conflicted", null],
    ["item", item(1), "batched", "queued", "batch_released"],
  ]);
  const batch = snapshot.batches.get("batch-b1");
  assert.equal(batch?.ortDurationMs, 12);
  assert.equal(batch?.finishedAtMs, 4_000);
  assert.deepEqual(
    batch?.members.map((member) => member.stepOutcome),
    ["conflicted"],
  );
  assert.equal(snapshot.items.get(item(2))?.terminalAtMs, 3_000);
  assert.equal(snapshot.items.get(item(2, 2))?.generation, 2);
});

test("a landing batch survives a moved base and lands its members", () => {
  const { snapshot, plans } = fold([
    prObserved(1_000, 1, "b"),
    batchStarted(2_000, "batch-b1", [item(1)], { scenarioId: "b1" }),
    batchStarted(2_001, "batch-b3", [item(1)]),
    queueEvent(3_000, {
      kind: "batch_built",
      payload: { batchId: "batch-b1", treeSha: sha("e"), batchSha: sha("f"), ortDurationMs: 40 },
    }),
    signal(4_000, "batch_testing_started", "batch-b1"),
    signal(5_000, "batch_checks_passed", "batch-b1"),
    signal(6_000, "batch_landing_started", "batch-b1"),
    queueEvent(7_000, { kind: "base_advanced", payload: { targetRef: "main", sha: sha("d") } }),
    signal(8_000, "batch_landed", "batch-b1"),
  ]);
  assert.deepEqual(brief(plans[7]), [
    ["batch", "batch-b3", "assembling", "superseded", "base_moved"],
  ]);
  assert.deepEqual(plans[7]?.effects[0], {
    kind: "fetch_mirror",
    repositoryId,
    targetRef: "main",
    sha: sha("d"),
  });
  assert.deepEqual(brief(plans[8]), [
    ["batch", "batch-b1", "landing", "landed", null],
    ["item", item(1), "batched", "landed", "batch_landed"],
  ]);
  const landed = snapshot.batches.get("batch-b1");
  assert.equal(landed?.treeSha, sha("e"));
  assert.equal(landed?.batchSha, sha("f"));
  assert.equal(snapshot.items.get(item(1))?.terminalReason, "batch_landed");
});

test("missing checks end the attempt without bisection and release members", () => {
  const { plans } = fold([
    prObserved(1_000, 1, "b"),
    batchStarted(2_000, "batch-1", [item(1)]),
    queueEvent(3_000, {
      kind: "batch_built",
      payload: { batchId: "batch-1", treeSha: sha("e"), batchSha: sha("f"), ortDurationMs: 3 },
    }),
    signal(4_000, "batch_testing_started", "batch-1"),
    signal(5_000, "batch_checks_missing", "batch-1"),
    signal(6_000, "batch_bisection_started", "batch-1"),
    signal(7_000, "batch_checks_passed", "batch-1"),
  ]);
  assert.deepEqual(brief(plans[4]), [
    ["batch", "batch-1", "testing", "checks_missing", null],
    ["item", item(1), "batched", "queued", "batch_released"],
  ]);
  assert.equal(plans[5]?.ignoredReason, "invalid_transition");
  assert.deepEqual(brief(plans[5]), []);
  assert.equal(plans[6]?.ignoredReason, "invalid_transition");
});

test("the ledger replays an interaction and releases both members without eviction", () => {
  const split = queueEvent(7_000, {
    kind: "batch_split",
    payload: { batchId: "batch-1", reason: "interaction" },
  });
  const events = [
    prObserved(1_000, 1, "b"),
    prObserved(1_001, 2, "c"),
    batchStarted(2_000, "batch-1", [item(1), item(2)]),
    queueEvent(3_000, {
      kind: "batch_built",
      payload: { batchId: "batch-1", treeSha: sha("e"), batchSha: sha("f"), ortDurationMs: 3 },
    }),
    signal(4_000, "batch_testing_started", "batch-1"),
    signal(5_000, "batch_checks_failed", "batch-1"),
    signal(6_000, "batch_bisection_started", "batch-1"),
    split,
  ];
  assert.deepEqual(validateQueueEvent(split), split);
  const { snapshot, plans } = fold(events);
  assert.deepEqual(replayQueueEvents(events.map(validateQueueEvent)), snapshot);
  assert.deepEqual(brief(plans.at(-1)), [
    ["batch", "batch-1", "bisecting", "split", "interaction"],
    ["item", item(1), "batched", "queued", "batch_released"],
    ["item", item(2), "batched", "queued", "batch_released"],
  ]);
  assert.equal(snapshot.batches.get("batch-1")?.failureReason, "interaction");
});

test("a confirmed singleton failure evicts the head and a flake changes no state", () => {
  const built = (at: number, batchId: string): QueueEvent =>
    queueEvent(at, {
      kind: "batch_built",
      payload: { batchId, treeSha: sha("e"), batchSha: sha("f"), ortDurationMs: 3 },
    });
  const red = (at: number, batchId: string): QueueEvent =>
    queueEvent(at, {
      kind: "batch_cancelled",
      payload: { batchId, reason: "required_check_failed" },
    });
  const flake = queueEvent(8_000, {
    kind: "batch_flake_confirmed",
    payload: { batchId: "confirm-1", failedBatchId: "batch-1" },
  });
  const events = [
    prObserved(1_000, 1, "b"),
    batchStarted(2_000, "batch-1", [item(1)]),
    built(3_000, "batch-1"),
    signal(4_000, "batch_testing_started", "batch-1"),
    red(5_000, "batch-1"),
    batchStarted(6_000, "confirm-1", [item(1)], {
      attemptKind: "speculative_confirm",
      parentBatchId: "batch-1",
      depth: 1,
    }),
    built(6_500, "confirm-1"),
    signal(7_000, "batch_testing_started", "confirm-1"),
    flake,
    queueEvent(8_500, {
      kind: "batch_flake_confirmed",
      payload: { batchId: "confirm-1", failedBatchId: "batch-9" },
    }),
    red(9_000, "confirm-1"),
    queueEvent(9_500, {
      kind: "item_evicted",
      payload: { itemId: item(1), reason: "singleton_failure_confirmed" },
    }),
    // The same head observed again on a moved base is a new generation, never the evicted one.
    prObserved(10_000, 1, "b", {
      readiness: "blocked",
      readinessReason: "singleton_failure_confirmed",
    }),
    queueEvent(11_000, { kind: "base_advanced", payload: { targetRef: "main", sha: sha("d") } }),
  ];
  assert.deepEqual(validateQueueEvent(flake), flake);
  const { snapshot, plans } = fold(events);
  assert.deepEqual(replayQueueEvents(events.map(validateQueueEvent)), snapshot);
  // The first red run only releases the member: nothing is blamed before the confirmation.
  assert.deepEqual(brief(plans[4]), [
    ["batch", "batch-1", "testing", "cancelled", "required_check_failed"],
    ["item", item(1), "batched", "queued", "batch_released"],
  ]);
  assert.equal(plans[8]?.ignoredReason, null);
  assert.deepEqual(brief(plans[8]), []);
  assert.deepEqual(plans[8]?.effects, []);
  assert.equal(plans[9]?.ignoredReason, "unknown_batch");
  assert.deepEqual(brief(plans[11]), [
    ["item", item(1), "queued", "evicted", "singleton_failure_confirmed"],
  ]);
  assert.deepEqual(brief(plans[12]), [["item", item(1, 2), null, "observed", null]]);
  assert.deepEqual(brief(plans[13]), []);
  assert.equal(snapshot.items.get(item(1))?.terminalReason, "singleton_failure_confirmed");
  assert.equal(snapshot.items.get(item(1, 2))?.state, "observed");
  assert.equal(snapshot.batches.get("confirm-1")?.attemptKind, "speculative_confirm");
  for (const payload of [
    { batchId: "confirm-1" },
    { batchId: "confirm-1", failedBatchId: "" },
    { batchId: "confirm-1", failedBatchId: "batch-1", extra: true },
  ]) {
    assert.throws(
      () =>
        parseQueueEvent({
          eventId: "event-8000",
          repositoryId,
          kind: "batch_flake_confirmed",
          observedAtMs: 8_000,
          simulated: true,
          payloadJson: JSON.stringify(payload),
        }),
      /queue event payload batch_flake_confirmed is invalid/u,
    );
  }
});

test("recorded batch splits require a registered reason", () => {
  for (const reason of [undefined, null, "bogus"]) {
    assert.throws(
      () =>
        parseQueueEvent({
          eventId: "event-7000",
          repositoryId,
          kind: "batch_split",
          observedAtMs: 7_000,
          simulated: true,
          payloadJson: JSON.stringify({ batchId: "batch-1", reason }),
        }),
      /queue event payload batch_split is invalid/u,
    );
  }
});

test("events that cannot move any entity are recorded as ignored facts", () => {
  const { plans } = fold([
    prObserved(1_000, 1, "b"),
    prObserved(1_001, 2, "c", { readiness: "blocked", readinessReason: "missing_approval" }),
    batchStarted(2_000, "batch-1", [item(9)]),
    batchStarted(2_001, "batch-1", [item(2)]),
    batchStarted(2_002, "batch-1", [item(1), item(1)]),
    batchStarted(2_003, "batch-1", [item(1)], { targetRef: "release" }),
    batchStarted(2_004, "batch-1", [item(1)], { parentBatchId: "batch-0" }),
    batchStarted(2_005, "batch-1", [item(1)]),
    batchStarted(2_006, "batch-1", [item(1)]),
    signal(2_007, "batch_testing_started", "batch-9"),
    queueEvent(2_008, {
      kind: "pr_closed",
      payload: { prNumber: 9, mergedAtMs: null, mergeCommitSha: null },
    }),
    queueEvent(2_009, {
      kind: "item_evicted",
      payload: { itemId: item(9), reason: "merge_conflict" },
    }),
  ]);
  assert.deepEqual(
    plans.slice(2).map((plan) => plan.ignoredReason),
    [
      "unknown_item",
      "member_not_queued",
      "duplicate_member",
      "member_base_mismatch",
      "unknown_batch",
      null,
      "batch_exists",
      "unknown_batch",
      "unknown_item",
      "unknown_item",
    ],
  );
  for (const plan of plans) {
    if (plan.ignoredReason !== null) assert.deepEqual(plan.transitions, []);
  }
});

test("draft conversion, closing, and merging end the active generation", () => {
  const { snapshot, plans } = fold([
    prObserved(1_000, 1, "b"),
    prObserved(2_000, 1, "b", { draft: true, readiness: "blocked", readinessReason: "draft" }),
    prObserved(3_000, 1, "b", { draft: true, readiness: "blocked", readinessReason: "draft" }),
    prObserved(4_000, 1, "b"),
    queueEvent(5_000, {
      kind: "pr_closed",
      payload: { prNumber: 1, mergedAtMs: 4_900, mergeCommitSha: sha("9") },
    }),
    prObserved(6_000, 2, "c"),
    batchStarted(6_500, "batch-2", [item(2)]),
    queueEvent(7_000, {
      kind: "pr_closed",
      payload: { prNumber: 2, mergedAtMs: null, mergeCommitSha: null },
    }),
  ]);
  assert.deepEqual(brief(plans[1]), [["item", item(1), "queued", "withdrawn", "draft"]]);
  // A draft that is not in the queue waits in a fresh generation instead of churning.
  assert.deepEqual(brief(plans[2]), [["item", item(1, 2), null, "observed", null]]);
  assert.deepEqual(brief(plans[3]), [["item", item(1, 2), "observed", "queued", null]]);
  assert.deepEqual(brief(plans[4]), [["item", item(1, 2), "queued", "landed", "pr_merged"]]);
  assert.deepEqual(brief(plans[7]), [
    ["item", item(2), "batched", "withdrawn", "pr_closed"],
    ["batch", "batch-2", "assembling", "superseded", "member_withdrawn"],
  ]);
  assert.equal(snapshot.batches.get("batch-2")?.failureReason, "member_withdrawn");
});

test("an eligible readiness on a draft never queues the item", () => {
  const { plans } = fold([prObserved(1_000, 1, "b", { draft: true })]);
  assert.deepEqual(brief(plans[0]), [["item", item(1), null, "observed", null]]);
});

test("planning is pure and deterministic", () => {
  const { snapshot } = fold([
    prObserved(1_000, 1, "b"),
    prObserved(1_001, 2, "c"),
    batchStarted(2_000, "batch-1", [item(1), item(2)]),
  ]);
  const before = structuredClone(snapshot);
  const event = prObserved(3_000, 1, "d");
  const first = planQueueStep(snapshot, event, 3_000);
  const second = planQueueStep(snapshot, event, 3_000);
  assert.deepEqual(first, second);
  assert.deepEqual(snapshot, before);
  assert.deepEqual(planRecordedQueueStep(snapshot, event), first);
});

test("event payloads are closed, canonical, and checked against the registries", () => {
  const event = prObserved(1_000, 7, "b");
  assert.deepEqual(validateQueueEvent(event), event);
  assert.equal(
    canonicalQueuePayloadJson(event),
    `{"baseRef":"main","draft":false,"headSha":"${sha("b")}","laneKey":"global","prNumber":7,` +
      `"priority":0,"readiness":"eligible","readinessReason":null}`,
  );
  const row = {
    eventId: "event-1",
    repositoryId,
    kind: "pr_observed",
    observedAtMs: 1_000,
    simulated: true,
  };
  const payload = JSON.parse(canonicalQueuePayloadJson(event)) as Record<string, unknown>;
  const invalid: Array<Record<string, unknown>> = [
    { ...payload, extra: 1 },
    { ...payload, readiness: "blocked", readinessReason: "mergeability_pending" },
    { ...payload, readiness: "unknown", readinessReason: "draft" },
    { ...payload, readinessReason: "draft" },
    { ...payload, readiness: "blocked", readinessReason: "not_a_reason" },
    { ...payload, headSha: "B".repeat(40) },
    { ...payload, prNumber: 0 },
  ];
  for (const candidate of invalid) {
    assert.throws(() => parseQueueEvent({ ...row, payloadJson: JSON.stringify(candidate) }));
  }
  assert.throws(
    () => parseQueueEvent({ ...row, kind: "pr_teleported", payloadJson: "{}" }),
    /not registered/u,
  );
  assert.throws(() =>
    parseQueueEvent({
      ...row,
      kind: "batch_assembly_started",
      payloadJson: JSON.stringify({
        batchId: "batch-1",
        targetRef: "main",
        scenarioId: "B3",
        attemptKind: "speculative",
        laneKey: "global",
        parentBatchId: null,
        baseSha: sha("a"),
        memberItemIds: [item(1)],
        depth: 0,
        authorDateMs: 0,
      }),
    }),
  );
});

// A small deterministic generator keeps the property test reproducible without a dependency.
function generator(seed: number): (bound: number) => number {
  let state = seed >>> 0;
  return (bound) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state % bound;
  };
}

const signalKinds: readonly SignalKind[] = [
  "batch_testing_started",
  "batch_checks_passed",
  "batch_checks_failed",
  "batch_checks_missing",
  "batch_bisection_started",
  "batch_landing_started",
  "batch_landed",
  "batch_receipt_pending",
];

function randomEvent(next: (bound: number) => number, snapshot: QueueSnapshot, at: number) {
  const heads = ["b", "c", "e"];
  const itemIds = [...snapshot.items.keys(), item(42)];
  const batchIds = [...snapshot.batches.keys(), "batch-missing"];
  const pick = <T>(values: readonly T[]): T => values[next(values.length)] as T;
  const eventId = `event-${String(at)}`;
  switch (next(9)) {
    case 0:
    case 1:
    case 2: {
      const readiness = pick(["eligible", "eligible", "blocked", "unknown"] as const);
      return prObserved(at, 1 + next(4), pick(heads), {
        baseRef: next(8) === 0 ? "release" : "main",
        draft: next(10) === 0,
        readiness,
        readinessReason:
          readiness === "eligible"
            ? null
            : readiness === "blocked"
              ? "required_check_pending"
              : "mergeability_pending",
      });
    }
    case 3:
      return queueEvent(
        at,
        {
          kind: "pr_closed",
          payload: {
            prNumber: 1 + next(4),
            mergedAtMs: next(2) === 0 ? null : at,
            mergeCommitSha: null,
          },
        },
        eventId,
      );
    case 4:
      return queueEvent(
        at,
        { kind: "base_advanced", payload: { targetRef: "main", sha: sha(pick(["a", "d"])) } },
        eventId,
      );
    case 5:
      return queueEvent(
        at,
        { kind: "item_evicted", payload: { itemId: pick(itemIds), reason: "max_bypass_invalid" } },
        eventId,
      );
    case 6: {
      const members = [...new Set([pick(itemIds), pick(itemIds), pick(itemIds)])].slice(
        0,
        1 + next(3),
      );
      return batchStarted(at, `batch-${String(at)}`, members, {
        scenarioId: pick(["b1", "b3"]),
        baseSha: sha(pick(["a", "d"])),
      });
    }
    case 7:
      return queueEvent(
        at,
        {
          kind: pick(["batch_conflicted", "batch_assembly_failed"] as const),
          payload: { batchId: pick(batchIds), ortDurationMs: next(2) === 0 ? null : 5 },
        },
        eventId,
      );
    default:
      return next(5) === 0
        ? queueEvent(
            at,
            { kind: "batch_cancelled", payload: { batchId: pick(batchIds), reason: "shutdown" } },
            eventId,
          )
        : next(4) === 0
          ? queueEvent(
              at,
              {
                kind: "batch_built",
                payload: {
                  batchId: pick(batchIds),
                  treeSha: sha("e"),
                  batchSha: sha("f"),
                  ortDurationMs: 7,
                },
              },
              eventId,
            )
          : signal(at, pick(signalKinds), pick(batchIds));
  }
}

function assertInvariants(snapshot: QueueSnapshot): void {
  const activeByPr = new Map<number, number>();
  for (const record of snapshot.items.values()) {
    if (terminalQueueItemStates.has(record.state)) continue;
    activeByPr.set(record.prNumber, (activeByPr.get(record.prNumber) ?? 0) + 1);
  }
  for (const count of activeByPr.values()) assert.equal(count, 1);
  const held = new Set<string>();
  for (const batch of snapshot.batches.values()) {
    if (terminalQueueBatchStates.has(batch.state)) continue;
    for (const member of batch.members) {
      held.add(member.itemId);
      const state = snapshot.items.get(member.itemId)?.state;
      assert.ok(state === "batched" || (state !== undefined && terminalQueueItemStates.has(state)));
    }
  }
  for (const record of snapshot.items.values()) {
    if (record.state === "batched") assert.ok(held.has(record.id), record.id);
  }
}

test("folding the event log from empty state reproduces every step exactly", () => {
  for (let seed = 1; seed <= 40; seed += 1) {
    const next = generator(seed);
    let snapshot = emptyQueueSnapshot();
    const events: QueueEvent[] = [];
    const stored: StoredQueueEvent[] = [];
    const transitions: StoredQueueTransition[] = [];
    for (let index = 0; index < 80; index += 1) {
      const event = validateQueueEvent(randomEvent(next, snapshot, 1_000 + index));
      const plan = planRecordedQueueStep(snapshot, event);
      events.push(event);
      stored.push({ seq: index + 1, event });
      for (const transition of plan.transitions) {
        transitions.push(storedQueueTransition(index + 1, transition));
      }
      snapshot = applyQueueStep(snapshot, plan);
      assertInvariants(snapshot);
    }
    assert.deepEqual(replayQueueEvents(events), snapshot, `seed ${String(seed)}`);
    const materialized = snapshot;
    const report = verifyQueueReplay({
      listEvents: () => stored,
      listTransitions: () => transitions,
      loadSnapshot: () => materialized,
    });
    assert.deepEqual(report.mismatches, [], `seed ${String(seed)}`);
    assert.equal(report.eventCount, 80);
    assert.equal(report.transitionCount, transitions.length);
  }
});

test("replay verification reports drift between the ledger and its materialization", () => {
  const events = [prObserved(1_000, 1, "b"), prObserved(2_000, 2, "c")];
  const { snapshot, plans } = fold(events);
  const stored = events.map((event, index) => ({ seq: index + 1, event }));
  const transitions = plans.flatMap((plan, index) =>
    plan.transitions.map((transition) => storedQueueTransition(index + 1, transition)),
  );
  const drifted = new Map(snapshot.items);
  const first = drifted.get(item(1));
  assert.ok(first);
  drifted.set(item(1), { ...first, priority: 5 });
  drifted.delete(item(2));
  drifted.set("stray", { ...first, id: "stray" });
  const report = verifyQueueReplay({
    listEvents: () => stored,
    listTransitions: () => transitions.slice(1),
    loadSnapshot: () => ({ items: drifted, batches: snapshot.batches }),
  });
  assert.deepEqual(report.mismatches, [
    { scope: "transitions", id: "event-1000", detail: "differs" },
    { scope: "item", id: item(1), detail: "differs" },
    { scope: "item", id: item(2), detail: "missing_in_ledger" },
    { scope: "item", id: "stray", detail: "missing_in_replay" },
  ]);
});

test("a canary dependent binds the exact testing predecessor and settles in order", () => {
  const live = (event: QueueEvent): QueueEvent => ({ ...event, simulated: false });
  const built = (at: number, batchId: string, candidate: string) =>
    live(
      queueEvent(at, {
        kind: "batch_built",
        payload: { batchId, batchSha: sha(candidate), treeSha: sha("f"), ortDurationMs: 1 },
      }),
    );
  const common = { scenarioId: "canary" };
  const predecessor = { batchId: "prefix", candidateSha: sha("d") };
  const suffix = (at: number, overrides: Partial<BatchAssemblyStartedPayload> = {}) =>
    live(
      batchStarted(at, "suffix", [item(2)], {
        ...common,
        attemptKind: speculativeQueueAttemptKinds.dependent,
        predecessor,
        ...overrides,
      }),
    );

  const { snapshot, plans } = fold([
    prObserved(1, 1, "b"),
    prObserved(2, 2, "c"),
    live(batchStarted(3, "prefix", [item(1)], common)),
    built(4, "prefix", "d"),
    live(signal(5, "batch_testing_started", "prefix")),
    suffix(6, { predecessor: { ...predecessor, candidateSha: sha("e") } }),
    suffix(7, { scenarioId: "active" }),
    suffix(8, { parentBatchId: "prefix" }),
    suffix(9, { memberItemIds: [item(1)] }),
    suffix(10),
    built(11, "suffix", "e"),
    live(signal(12, "batch_testing_started", "suffix")),
    live(signal(13, "batch_canary_passed", "suffix")),
  ]);
  assert.deepEqual(
    plans.slice(5, 9).map(({ ignoredReason }) => ignoredReason),
    ["invalid_transition", "invalid_transition", "invalid_transition", "invalid_transition"],
  );
  assert.equal(plans.at(-1)?.ignoredReason, "invalid_transition");
  assert.deepEqual(snapshot.batches.get("suffix")?.predecessor, predecessor);

  const failed = live(signal(14, "batch_checks_failed", "prefix"));
  const failurePlan = planRecordedQueueStep(snapshot, failed);
  assert.deepEqual(brief(failurePlan), [
    ["batch", "prefix", "testing", "failed", null],
    ["batch", "suffix", "testing", "superseded", "predecessor_invalidated"],
    ["item", item(2), "batched", "queued", "batch_released"],
  ]);

  const passed = live(signal(14, "batch_canary_passed", "prefix"));
  const greenPrefix = applyQueueStep(snapshot, planRecordedQueueStep(snapshot, passed));
  const dependentPass = live(signal(15, "batch_canary_passed", "suffix"));
  const dependentPlan = planRecordedQueueStep(greenPrefix, dependentPass);
  assert.equal(dependentPlan.ignoredReason, null);
  assert.equal(applyQueueStep(greenPrefix, dependentPlan).batches.get("suffix")?.finishedAtMs, 15);
});

test("an active dependent promotes on batch_landed and invalidates on external base move or failed predecessor", () => {
  const live = (event: QueueEvent): QueueEvent => ({ ...event, simulated: false });
  const built = (at: number, batchId: string, candidate: string) =>
    live(
      queueEvent(at, {
        kind: "batch_built",
        payload: { batchId, batchSha: sha(candidate), treeSha: sha("f"), ortDurationMs: 1 },
      }),
    );
  const common = { scenarioId: "active" };
  const predecessor = { batchId: "prefix", candidateSha: sha("d") };
  const suffix = (at: number, overrides: Partial<BatchAssemblyStartedPayload> = {}) =>
    live(
      batchStarted(at, "suffix", [item(2)], {
        ...common,
        attemptKind: speculativeQueueAttemptKinds.dependent,
        predecessor,
        ...overrides,
      }),
    );

  const { snapshot, plans } = fold([
    prObserved(1, 1, "b"),
    prObserved(2, 2, "c"),
    live(batchStarted(3, "prefix", [item(1)], common)),
    built(4, "prefix", "d"),
    live(signal(5, "batch_testing_started", "prefix")),
    suffix(6),
    built(7, "suffix", "e"),
    live(signal(8, "batch_testing_started", "suffix")),
    live(signal(9, "batch_checks_passed", "suffix")),
    live(signal(10, "batch_landing_started", "suffix")),
  ]);
  assert.equal(plans[8]?.ignoredReason, "invalid_transition");
  assert.equal(plans[9]?.ignoredReason, "invalid_transition");
  assert.deepEqual(snapshot.batches.get("suffix")?.predecessor, predecessor);

  // External base_advanced (not matching prefix.batchSha) invalidates both.
  const externalMove = planRecordedQueueStep(
    snapshot,
    live(queueEvent(11, { kind: "base_advanced", payload: { targetRef: "main", sha: sha("9") } })),
  );
  assert.deepEqual(brief(externalMove), [
    ["batch", "prefix", "testing", "superseded", "base_moved"],
    ["item", item(1), "batched", "queued", "batch_released"],
    ["batch", "suffix", "testing", "superseded", "base_moved"],
    ["item", item(2), "batched", "queued", "batch_released"],
  ]);

  // Failed predecessor invalidates dependent.
  const failedPrefix = planRecordedQueueStep(
    snapshot,
    live(signal(11, "batch_checks_failed", "prefix")),
  );
  assert.deepEqual(brief(failedPrefix), [
    ["batch", "prefix", "testing", "failed", null],
    ["batch", "suffix", "testing", "superseded", "predecessor_invalidated"],
    ["item", item(2), "batched", "queued", "batch_released"],
  ]);

  // Landing prefix promotes dependent (updates baseSha, clears predecessor) and blocks while receipt_pending.
  const landingEvents: QueueEvent[] = [
    live(signal(11, "batch_checks_passed", "prefix")),
    live(signal(12, "batch_landing_started", "prefix")),
    live(signal(13, "batch_receipt_pending", "prefix")),
  ];
  let current = snapshot;
  for (const event of landingEvents) {
    current = applyQueueStep(current, planRecordedQueueStep(current, event));
  }
  assert.equal(
    planRecordedQueueStep(current, live(signal(14, "batch_checks_passed", "suffix"))).ignoredReason,
    "invalid_transition",
  );
  // A push webhook matching prefix.batchSha while receipt_pending does not invalidate suffix.
  const matchingMove = planRecordedQueueStep(
    current,
    live(queueEvent(14, { kind: "base_advanced", payload: { targetRef: "main", sha: sha("d") } })),
  );
  assert.equal(matchingMove.transitions.length, 0);

  const landedPlan = planRecordedQueueStep(current, live(signal(15, "batch_landed", "prefix")));
  assert.deepEqual(brief(landedPlan), [
    ["batch", "prefix", "receipt_pending", "landed", null],
    ["batch", "suffix", "testing", "testing", "batch_landed"],
    ["item", item(1), "batched", "landed", "batch_landed"],
  ]);
  current = applyQueueStep(current, landedPlan);
  const promoted = current.batches.get("suffix");
  assert.equal(promoted?.baseSha, sha("d"));
  assert.equal(promoted?.predecessor, undefined);

  // Promoted suffix can now pass and land, and full history replays deterministically.
  const suffixLanding: QueueEvent[] = [
    live(signal(16, "batch_checks_passed", "suffix")),
    live(signal(17, "batch_landing_started", "suffix")),
    live(signal(18, "batch_landed", "suffix")),
  ];
  for (const event of suffixLanding) {
    current = applyQueueStep(current, planRecordedQueueStep(current, event));
  }
  assert.equal(current.batches.get("suffix")?.state, "landed");
  assert.equal(current.items.get(item(2))?.state, "landed");
});

test("batch_assembly_started increments bypassCount on matching non-terminal items and replays", () => {
  const events: QueueEvent[] = [
    prObserved(1, 1, "b"),
    prObserved(2, 2, "c"),
    prObserved(3, 3, "d"),
    queueEvent(4, { kind: "item_evicted", payload: { itemId: item(3), reason: "draft" } }),
    batchStarted(5, "batch-1", [item(1)], {
      bypassedItemIds: [item(2), item(3), "missing-item"],
    }),
  ];
  const batchEvent = events[4];
  assert.ok(batchEvent);
  const parsed = parseQueueEvent({
    ...batchEvent,
    payloadJson: canonicalQueuePayloadJson(batchEvent),
  });
  assert.deepEqual(parsed.payload, batchEvent.payload);

  const { snapshot, plans } = fold(events);
  assert.equal(snapshot.items.get(item(1))?.bypassCount, 0);
  assert.equal(snapshot.items.get(item(2))?.bypassCount, 1);
  assert.equal(snapshot.items.get(item(3))?.bypassCount, 0);

  const storedEvents: StoredQueueEvent[] = events.map((event, index) => ({
    seq: index + 1,
    event,
  }));
  const storedTransitions: StoredQueueTransition[] = plans.flatMap((plan, index) =>
    plan.transitions.map((transition) => storedQueueTransition(index + 1, transition)),
  );
  const report = verifyQueueReplay({
    listEvents: () => storedEvents,
    listTransitions: () => storedTransitions,
    loadSnapshot: () => snapshot,
  });
  assert.deepEqual(report.mismatches, []);
});
