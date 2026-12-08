import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { PrObservedPayload, QueueEvent, QueueEventBody } from "../queue-state-machine.js";
import {
  planRecordedQueueStep,
  queueItemId,
  speculativeQueueAttemptKinds,
} from "../queue-state-machine.js";
import type { QueueReport } from "./queue-report-storage.js";
import {
  buildQueueReport,
  buildQueueReports,
  formatQueueReportJson,
  formatQueueReportText,
} from "./queue-report-storage.js";
import type {
  QueueCiObservationRecord,
  QueuePollCycleRecord,
  QueuePrSnapshotRecord,
} from "./queue-repository.js";
import type { SqliteQueueRepository } from "./queue-sqlite-repository.js";
import { openQueueRepository } from "./queue-sqlite-repository.js";

const cli = fileURLToPath(new URL("../cli.js", import.meta.url));
const minute = 60_000;
const asOfMs = Date.UTC(2026, 0, 2, 12, 0, 0);
const sinceMs = asOfMs - 60 * minute;
// Minutes from the left window boundary of a one-hour report at `asOfMs`.
const at = (minutes: number): number => sinceMs + minutes * minute;
const sha = (character: string): string => character.repeat(40);
const noDistribution = { n: 0, p50: null, p95: null };
const noRatio = { numerator: 0, denominator: 0, value: null };

function temporaryDirectory(t: TestContext): string {
  const path = mkdtempSync(join(tmpdir(), "grom-queue-report-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

async function ledger(
  t: TestContext,
  populate: (repository: SqliteQueueRepository) => void,
): Promise<string> {
  const path = join(temporaryDirectory(t), "grom-queue.sqlite");
  const repository = await openQueueRepository(path);
  try {
    populate(repository);
  } finally {
    await repository.close();
  }
  return path;
}

function hourReport(path: string): QueueReport {
  return buildQueueReport({ databasePath: path, since: "1h", asOfMs });
}

function commit(repository: SqliteQueueRepository, event: QueueEvent): void {
  const plan = planRecordedQueueStep(repository.loadSnapshot(event.repositoryId), event);
  assert.equal(plan.ignoredReason, null, event.eventId);
  assert.equal(repository.appendEvent(event, plan).status, "appended", event.eventId);
}

function queueEvent(repositoryId: string, observedAtMs: number, body: QueueEventBody): QueueEvent {
  return {
    eventId: `${repositoryId}:${body.kind}:${String(observedAtMs)}`,
    repositoryId,
    observedAtMs,
    simulated: true,
    ...body,
  };
}

function prObserved(
  repositoryId: string,
  observedAtMs: number,
  prNumber: number,
  readiness: Pick<PrObservedPayload, "readiness" | "readinessReason"> = {
    readiness: "eligible",
    readinessReason: null,
  },
): QueueEvent {
  return queueEvent(repositoryId, observedAtMs, {
    kind: "pr_observed",
    payload: {
      prNumber,
      headSha: sha(String(prNumber)),
      baseRef: "main",
      draft: false,
      ...readiness,
      laneKey: "global",
      priority: 0,
    },
  });
}

function prClosed(
  repositoryId: string,
  observedAtMs: number,
  prNumber: number,
  merged: boolean,
  mergedAtMs = observedAtMs,
): QueueEvent {
  return queueEvent(repositoryId, observedAtMs, {
    kind: "pr_closed",
    payload: {
      prNumber,
      mergedAtMs: merged ? mergedAtMs : null,
      mergeCommitSha: merged ? sha("f") : null,
    },
  });
}

function batchStarted(
  repositoryId: string,
  observedAtMs: number,
  batchId: string,
  scenarioId: string,
  prNumbers: readonly number[],
): QueueEvent {
  return queueEvent(repositoryId, observedAtMs, {
    kind: "batch_assembly_started",
    payload: {
      batchId,
      targetRef: "main",
      scenarioId,
      attemptKind: "shadow",
      laneKey: "global",
      parentBatchId: null,
      baseSha: sha("0"),
      memberItemIds: prNumbers.map((prNumber) => queueItemId(repositoryId, prNumber, 1)),
      depth: 0,
      authorDateMs: observedAtMs,
    },
  });
}

function batchBuilt(
  repositoryId: string,
  observedAtMs: number,
  batchId: string,
  ortDurationMs: number,
): QueueEvent {
  return queueEvent(repositoryId, observedAtMs, {
    kind: "batch_built",
    payload: { batchId, treeSha: sha("e"), batchSha: sha("d"), ortDurationMs },
  });
}

function batchEnded(
  repositoryId: string,
  observedAtMs: number,
  kind: "batch_conflicted" | "batch_assembly_failed",
  batchId: string,
  ortDurationMs: number | null,
): QueueEvent {
  return queueEvent(repositoryId, observedAtMs, { kind, payload: { batchId, ortDurationMs } });
}

function pollCycle(
  id: string,
  scope: string,
  startedAtMs: number,
  finishedAtMs: number | null,
  outcome: string,
  partial = false,
): QueuePollCycleRecord {
  return {
    id,
    repositoryId: "30003",
    targetRef: "main",
    scope,
    startedAtMs,
    finishedAtMs,
    outcome,
    http200: 3,
    http304: 1,
    httpErr: partial ? 1 : 0,
    partial,
    detail: null,
  };
}

interface CheckFields {
  readonly checkRunId: number | null;
  readonly workflowRunId: number | null;
  readonly runAttempt: number | null;
  readonly head: string;
  readonly startedAtMs: number | null;
  readonly completedAtMs: number | null;
  readonly conclusion: string | null;
  readonly observedAtMs: number;
}

function ciObservation(
  repositoryId: string,
  id: string,
  fields: CheckFields,
): QueueCiObservationRecord {
  return {
    id,
    repositoryId,
    sha: sha(fields.head),
    checkRunId: fields.checkRunId,
    workflowRunId: fields.workflowRunId,
    runAttempt: fields.runAttempt,
    name: `check-${String(fields.checkRunId)}`,
    appId: 15368,
    eventName: "pull_request",
    status: fields.completedAtMs === null ? "in_progress" : "completed",
    conclusion: fields.conclusion,
    headSha: sha(fields.head),
    mergeSha: null,
    startedAtMs: fields.startedAtMs,
    completedAtMs: fields.completedAtMs,
    observedAtMs: fields.observedAtMs,
  };
}

function prSnapshot(
  repositoryId: string,
  id: string,
  prNumber: number,
  head: string,
  observedAtMs: number,
  behind: boolean,
): QueuePrSnapshotRecord {
  return {
    id,
    repositoryId,
    prNumber,
    headSha: sha(head),
    baseRef: "main",
    draft: false,
    mergeableState: behind ? "behind" : "clean",
    readiness: behind ? "blocked" : "eligible",
    readinessReason: behind ? "behind_base" : null,
    mergedAtMs: null,
    mergeCommitSha: null,
    observedAtMs,
  };
}

test("a missing ledger and a new empty ledger produce the same valid zero report", async (t) => {
  const path = join(temporaryDirectory(t), "grom-queue.sqlite");
  const missing = buildQueueReport({ databasePath: path, since: "24h", asOfMs });
  assert.equal(existsSync(path), false);
  const repository = await openQueueRepository(path);
  await repository.close();
  const empty = buildQueueReport({ databasePath: path, since: "24h", asOfMs });
  assert.deepEqual(empty, missing);
  const expected: QueueReport = {
    schema_version: "grom-queue-report.v1",
    as_of: "2026-01-02T12:00:00.000Z",
    window: {
      since: "2026-01-01T12:00:00.000Z",
      until: "2026-01-02T12:00:00.000Z",
      duration_ms: 24 * 60 * minute,
    },
    observed: {
      coverage: {
        poll_cycles: { total: 0, complete: 0, partial: 0, unfinished: 0, outcomes: [] },
        longest_poll_gap_ms: null,
        last_full_reconcile_at: null,
        ci_attempts: { attributable: 0, unattributed: 0 },
      },
      pull_requests: {
        observed: 0,
        eligible_episodes: 0,
        carry_in: 0,
        right_censored: 0,
        merges: { total: 0, squash: null, merge_commit: null },
      },
      assembly: {
        batches: 0,
        by_member_count: [],
        by_scenario: [],
        by_lane: [],
        avg_member_count: null,
        clean: 0,
        conflicts: 0,
        technical_errors: 0,
        pending: 0,
        conflict_rate: noRatio,
        ort_duration_ms: noDistribution,
      },
      ci: {
        attempts: 0,
        completed: 0,
        running: 0,
        failed: 0,
        unkeyed_checks: 0,
        same_head_reruns: 0,
        rebase_triggered_reruns: 0,
        occupancy_ms: 0,
        attempt_duration_ms: noDistribution,
        individual_failure_rate: noRatio,
        speculative_ci_failure_rate: noRatio,
        speculative_flakes: 0,
        speculative_confirmed_failures: 0,
      },
      latency: {
        cohort_size: 0,
        landed: 0,
        exited_without_landing: 0,
        right_censored: 0,
        eligible_to_landed_ms: noDistribution,
      },
    },
    scenario: {
      assumption_set: {
        name: "shadow_bounded_v2",
        batch_sizes: [1, 3],
        bisection_extra_runs: 2,
        best_case: {
          packing: "Greedy shared eligibility by repository and base, earliest end first",
          p_speculative_fail: 0,
          ort_conflict_rate: 0,
        },
        worst_case: {
          packing:
            "One run per singleton or shareable group, plus conflict and bisection overhead for shareable groups",
          p_speculative_fail: null,
          ort_conflict_rate: null,
        },
      },
      eligible_episodes: 0,
      ci_minutes_per_run: null,
      ci_runs: { b1: 0, b3_best_case: 0, b3_worst_case: 0 },
      ci_runs_avoided: { min: 0, max: 0 },
      ci_minutes_saved: { min: 0, max: 0 },
    },
  };
  assert.deepEqual(empty, expected);
  // The JSON contract is the report itself: unknown values stay null rather than disappearing.
  assert.deepEqual(JSON.parse(formatQueueReportJson(empty)), expected);
  const text = formatQueueReportText(empty);
  assert.match(text, /^Window: \[2026-01-01T12:00:00\.000Z, 2026-01-02T12:00:00\.000Z\) UTC/mu);
  assert.match(text, /Latency: n=0, p50 N\/A, p95 N\/A/u);
  assert.match(text, /Speculative CI failure rate: 0\/0 = N\/A/u);
});

test("the report reads a live ledger without taking its writer lock or writing to it", async (t) => {
  const path = join(temporaryDirectory(t), "grom-queue.sqlite");
  const repository = await openQueueRepository(path);
  try {
    assert.equal(repository.recordPollCycle(pollCycle("live-1", "tick", at(1), at(2), "ok")), true);
    assert.equal(hourReport(path).observed.coverage.poll_cycles.total, 1);
    // The writer still holds its lock afterwards, and the next snapshot sees its new rows.
    assert.equal(repository.recordPollCycle(pollCycle("live-2", "tick", at(3), at(4), "ok")), true);
    assert.equal(hourReport(path).observed.coverage.poll_cycles.total, 2);
  } finally {
    await repository.close();
  }
  const digest = (): string => createHash("sha256").update(readFileSync(path)).digest("hex");
  const before = digest();
  assert.equal(hourReport(path).observed.coverage.poll_cycles.total, 2);
  assert.equal(digest(), before);
  const reopened = await openQueueRepository(path);
  await reopened.close();
});

test("coverage, episodes, merges, and ORT assembly respect the half-open as-of window", async (t) => {
  const repositoryId = "30003";
  const path = await ledger(t, (repository) => {
    const cycles = [
      pollCycle("before-window", "poll", at(-1), at(-1) + 5_000, "ok"),
      pollCycle("left-edge", "poll", at(0), at(0) + 5_000, "ok"),
      pollCycle("partial", "reconcile", at(10), at(10) + 5_000, "partial", true),
      pollCycle("reconcile", "reconcile", at(40), at(41), "ok"),
      pollCycle("running", "poll", at(59), null, "in_progress"),
      // Started inside the window but finished after the as-of instant.
      pollCycle("late-reconcile", "reconcile", at(59.5), at(61), "ok"),
      pollCycle("right-edge", "reconcile", at(60), at(60) + 5_000, "ok"),
    ];
    for (const cycle of cycles) assert.equal(repository.recordPollCycle(cycle), true);
    commit(repository, prObserved(repositoryId, at(-120), 6));
    commit(repository, prClosed(repositoryId, at(-60), 6, false));
    commit(repository, prObserved(repositoryId, at(-30), 1));
    commit(repository, prObserved(repositoryId, at(-15), 7));
    commit(repository, prClosed(repositoryId, at(0), 7, false));
    commit(repository, prObserved(repositoryId, at(5), 2));
    commit(repository, batchStarted(repositoryId, at(6), "batch-1", "b1", [2]));
    commit(repository, batchBuilt(repositoryId, at(7), "batch-1", 120));
    commit(repository, prObserved(repositoryId, at(10), 3));
    commit(repository, batchStarted(repositoryId, at(11), "batch-2", "b3", [2, 3]));
    commit(repository, batchEnded(repositoryId, at(12), "batch_conflicted", "batch-2", 300));
    commit(repository, batchStarted(repositoryId, at(13), "batch-3", "b1", [3]));
    commit(repository, batchEnded(repositoryId, at(14), "batch_assembly_failed", "batch-3", null));
    const blocked = { readiness: "blocked", readinessReason: "missing_approval" } as const;
    commit(repository, prObserved(repositoryId, at(15), 4, blocked));
    commit(repository, prClosed(repositoryId, at(20), 1, true));
    commit(repository, prClosed(repositoryId, at(35), 2, true));
    commit(repository, prObserved(repositoryId, at(50), 5));
    commit(repository, batchStarted(repositoryId, at(59), "batch-4", "b3", [5]));
    // Facts recorded at or after the as-of instant never enter the snapshot.
    commit(repository, batchBuilt(repositoryId, at(61), "batch-4", 80));
    commit(repository, prClosed(repositoryId, at(65), 5, true));
  });
  const report = hourReport(path);

  assert.deepEqual(report.observed.coverage, {
    poll_cycles: {
      total: 5,
      complete: 2,
      partial: 1,
      unfinished: 2,
      outcomes: [
        { key: "in_progress", count: 2 },
        { key: "ok", count: 2 },
        { key: "partial", count: 1 },
      ],
    },
    longest_poll_gap_ms: 30 * minute,
    last_full_reconcile_at: new Date(at(41)).toISOString(),
    ci_attempts: { attributable: 0, unattributed: 0 },
  });
  // PR 1 is carried in; PRs 3 and 5 are still eligible at the as-of instant; PR 4 never was.
  assert.deepEqual(report.observed.pull_requests, {
    observed: 6,
    eligible_episodes: 4,
    carry_in: 1,
    right_censored: 2,
    merges: { total: 2, squash: null, merge_commit: null },
  });
  assert.deepEqual(report.observed.assembly, {
    batches: 4,
    by_member_count: [
      { member_count: 1, batches: 3, clean: 1, conflicts: 0, technical_errors: 1 },
      { member_count: 2, batches: 1, clean: 0, conflicts: 1, technical_errors: 0 },
    ],
    by_scenario: [
      { key: "b1", count: 2 },
      { key: "b3", count: 2 },
    ],
    by_lane: [{ key: "global", count: 4 }],
    avg_member_count: 1.25,
    clean: 1,
    conflicts: 1,
    technical_errors: 1,
    pending: 1,
    conflict_rate: { numerator: 1, denominator: 2, value: 0.5 },
    ort_duration_ms: { n: 2, p50: 120, p95: 300 },
  });
  // Only episodes that start inside the window form the cohort; the carried-in PR 1 does not.
  assert.deepEqual(report.observed.latency, {
    cohort_size: 3,
    landed: 1,
    exited_without_landing: 0,
    right_censored: 2,
    eligible_to_landed_ms: { n: 1, p50: 30 * minute, p95: 30 * minute },
  });
  assert.equal(report.observed.ci.attempts, 0);
  assert.equal(report.observed.ci.occupancy_ms, 0);
  // Without CI evidence the worst case is unknown, not optimistic.
  assert.equal(report.scenario.eligible_episodes, 3);
  assert.deepEqual(report.scenario.assumption_set.worst_case, {
    packing:
      "One run per singleton or shareable group, plus conflict and bisection overhead for shareable groups",
    p_speculative_fail: null,
    ort_conflict_rate: null,
  });
  assert.deepEqual(report.scenario.ci_runs, { b1: 3, b3_best_case: 2, b3_worst_case: null });
  assert.deepEqual(report.scenario.ci_runs_avoided, { min: null, max: 1 });
  assert.deepEqual(report.scenario.ci_minutes_saved, { min: null, max: null });

  const text = formatQueueReportText(report);
  assert.match(text, /\nObserved\n[\s\S]*\nScenario \(/u);
  assert.match(text, /Eligible episodes: 4 \(1 carry-in, 2 right-censored\)/u);
  assert.match(text, /Conflict rate \(conflicts \/ \(clean \+ conflicts\)\): 1\/2 = 0\.5/u);
  assert.match(text, /Best-case packing: Greedy shared eligibility/u);
  assert.match(text, /CI runs: B=1 3; B=3 best 2, worst N\/A/u);
});

test("ORT latency samples each recorded step and ignores totals when steps are present", async (t) => {
  const repositoryId = "30003";
  const path = await ledger(t, (repository) => {
    commit(repository, prObserved(repositoryId, at(1), 1));
    commit(repository, prObserved(repositoryId, at(2), 2));
    const results: readonly Extract<
      QueueEventBody,
      { kind: "batch_built" | "batch_conflicted" | "batch_assembly_failed" }
    >[] = [
      {
        kind: "batch_built",
        payload: {
          batchId: "built",
          treeSha: sha("e"),
          batchSha: sha("d"),
          ortDurationMs: 120,
          steps: [
            { outcome: "clean", ortDurationMs: 40 },
            { outcome: "clean", ortDurationMs: 80 },
          ],
        },
      },
      {
        kind: "batch_conflicted",
        payload: {
          batchId: "conflicted",
          ortDurationMs: 170,
          steps: [
            { outcome: "clean", ortDurationMs: 70 },
            { outcome: "conflict", ortDurationMs: 100, conflictPaths: ["file.txt"] },
          ],
        },
      },
      {
        kind: "batch_assembly_failed",
        payload: {
          batchId: "failed",
          ortDurationMs: 140,
          steps: [
            { outcome: "clean", ortDurationMs: 90 },
            { outcome: "technical_error", ortDurationMs: 50 },
          ],
        },
      },
      {
        kind: "batch_assembly_failed",
        payload: { batchId: "no-steps-recorded", ortDurationMs: 200, steps: [] },
      },
    ];
    for (const [index, result] of results.entries()) {
      const start = 3 + 2 * index;
      commit(
        repository,
        batchStarted(repositoryId, at(start), result.payload.batchId, "b3", [1, 2]),
      );
      commit(repository, queueEvent(repositoryId, at(start + 1), result));
    }
  });
  assert.deepEqual(hourReport(path).observed.assembly.ort_duration_ms, { n: 6, p50: 70, p95: 100 });
});

test("sequential eligibility yields three singleton runs even when a landing is observed late", async (t) => {
  const repositoryId = "30003";
  const path = await ledger(t, (repository) => {
    commit(repository, prObserved(repositoryId, at(1), 1));
    commit(repository, prObserved(repositoryId, at(10), 2));
    commit(repository, prClosed(repositoryId, at(20), 2, false));
    commit(repository, prObserved(repositoryId, at(20), 3));
    commit(repository, prClosed(repositoryId, at(25), 1, true, at(10)));
  });
  const { scenario } = hourReport(path);
  assert.deepEqual(scenario.ci_runs, { b1: 3, b3_best_case: 3, b3_worst_case: 3 });
  assert.deepEqual(scenario.ci_runs_avoided, { min: 0, max: 0 });
});

test("CI occupancy uses check intervals and scenarios calibrate against earlier observations", async (t) => {
  const repositoryId = "40004";
  const path = await ledger(t, (repository) => {
    commit(repository, prObserved(repositoryId, at(-55), 1));
    commit(repository, prObserved(repositoryId, at(-54), 4));
    commit(repository, batchStarted(repositoryId, at(-50), "prior-batch", "b3", [1, 4]));
    commit(repository, batchBuilt(repositoryId, at(-49), "prior-batch", 100));
    commit(repository, prClosed(repositoryId, at(-3), 1, false));
    commit(repository, prClosed(repositoryId, at(-2), 4, false));
    commit(repository, prObserved(repositoryId, at(1), 2));
    commit(repository, prObserved(repositoryId, at(2), 3));
    commit(repository, prObserved(repositoryId, at(3), 9));
    commit(repository, batchStarted(repositoryId, at(4), "batch-9", "b1", [9]));
    commit(repository, batchBuilt(repositoryId, at(5), "batch-9", 100));
    commit(repository, prClosed(repositoryId, at(50), 2, true));
    commit(repository, prClosed(repositoryId, at(55), 3, true));
    commit(repository, prClosed(repositoryId, at(56), 9, true));
    const observations: ReadonlyArray<readonly [string, CheckFields]> = [
      [
        "prior-failed-attempt",
        {
          checkRunId: null,
          workflowRunId: 10,
          runAttempt: 1,
          head: "1",
          startedAtMs: at(-45),
          completedAtMs: at(-35),
          conclusion: "timed_out",
          observedAtMs: at(-34),
        },
      ],
      [
        "prior-successful-attempt",
        {
          checkRunId: null,
          workflowRunId: 20,
          runAttempt: 1,
          head: "4",
          startedAtMs: at(-30),
          completedAtMs: at(-20),
          conclusion: "success",
          observedAtMs: at(-19),
        },
      ],
      // This historical run first appeared inside the window and cannot calibrate the scenario.
      [
        "late-historical-attempt",
        {
          checkRunId: null,
          workflowRunId: 30,
          runAttempt: 1,
          head: "1",
          startedAtMs: at(-15),
          completedAtMs: at(-5),
          conclusion: "failure",
          observedAtMs: at(1),
        },
      ],
      // The workflow summary spans two disjoint jobs and must not fill the gap between them.
      [
        "workflow-summary",
        {
          checkRunId: null,
          workflowRunId: 100,
          runAttempt: 1,
          head: "2",
          startedAtMs: at(5),
          completedAtMs: at(24),
          conclusion: "failure",
          observedAtMs: at(24),
        },
      ],
      // Attempt 100/1 on PR 2: two parallel jobs, one of them failed.
      [
        "running-1",
        {
          checkRunId: 1,
          workflowRunId: 100,
          runAttempt: 1,
          head: "2",
          startedAtMs: at(5),
          completedAtMs: null,
          conclusion: null,
          observedAtMs: at(6),
        },
      ],
      [
        "done-1",
        {
          checkRunId: 1,
          workflowRunId: 100,
          runAttempt: 1,
          head: "2",
          startedAtMs: at(5),
          completedAtMs: at(15),
          conclusion: "success",
          observedAtMs: at(15),
        },
      ],
      [
        "done-2",
        {
          checkRunId: 2,
          workflowRunId: 100,
          runAttempt: 1,
          head: "2",
          startedAtMs: at(10),
          completedAtMs: at(20),
          conclusion: "failure",
          observedAtMs: at(20),
        },
      ],
      [
        "done-disjoint",
        {
          checkRunId: 10,
          workflowRunId: 100,
          runAttempt: 1,
          head: "2",
          startedAtMs: at(22),
          completedAtMs: at(24),
          conclusion: "success",
          observedAtMs: at(24),
        },
      ],
      // Attempt 100/2: a rerun on the same head.
      [
        "done-3",
        {
          checkRunId: 3,
          workflowRunId: 100,
          runAttempt: 2,
          head: "2",
          startedAtMs: at(30),
          completedAtMs: at(40),
          conclusion: "success",
          observedAtMs: at(40),
        },
      ],
      // Started before the window: occupancy is clipped, the attempt is not counted.
      [
        "carried-4",
        {
          checkRunId: 4,
          workflowRunId: 200,
          runAttempt: 1,
          head: "c",
          startedAtMs: at(-10),
          completedAtMs: at(2),
          conclusion: "success",
          observedAtMs: at(2),
        },
      ],
      // Still running at the as-of instant: its later completion is outside the snapshot.
      [
        "running-5",
        {
          checkRunId: 5,
          workflowRunId: 300,
          runAttempt: 1,
          head: "3",
          startedAtMs: at(55),
          completedAtMs: null,
          conclusion: null,
          observedAtMs: at(59),
        },
      ],
      [
        "late-5",
        {
          checkRunId: 5,
          workflowRunId: 300,
          runAttempt: 1,
          head: "3",
          startedAtMs: at(55),
          completedAtMs: at(63),
          conclusion: "success",
          observedAtMs: at(63),
        },
      ],
      // A status without a workflow run cannot be keyed as an attempt.
      [
        "unkeyed-6",
        {
          checkRunId: 6,
          workflowRunId: null,
          runAttempt: null,
          head: "a",
          startedAtMs: at(50),
          completedAtMs: at(52),
          conclusion: "success",
          observedAtMs: at(52),
        },
      ],
      // A head no observed pull request carries.
      [
        "foreign-7",
        {
          checkRunId: 7,
          workflowRunId: 500,
          runAttempt: 1,
          head: "e",
          startedAtMs: at(45),
          completedAtMs: at(46),
          conclusion: "success",
          observedAtMs: at(46),
        },
      ],
      [
        "after-8",
        {
          checkRunId: 8,
          workflowRunId: 400,
          runAttempt: 1,
          head: "3",
          startedAtMs: at(61),
          completedAtMs: null,
          conclusion: null,
          observedAtMs: at(62),
        },
      ],
    ];
    for (const [id, fields] of observations) {
      assert.equal(repository.recordCiObservation(ciObservation(repositoryId, id, fields)), true);
    }
  });
  const report = hourReport(path);

  assert.deepEqual(report.observed.coverage.ci_attempts, { attributable: 3, unattributed: 1 });
  assert.deepEqual(report.observed.ci, {
    attempts: 4,
    completed: 3,
    running: 1,
    failed: 1,
    unkeyed_checks: 1,
    same_head_reruns: 1,
    rebase_triggered_reruns: 0,
    // [0,2] + [5,20] + [22,24] + [30,40] + [45,46] + [50,52] minutes.
    occupancy_ms: 32 * minute,
    attempt_duration_ms: { n: 3, p50: 10 * minute, p95: 19 * minute },
    individual_failure_rate: { numerator: 1, denominator: 2, value: 0.5 },
    speculative_ci_failure_rate: noRatio,
    speculative_flakes: 0,
    speculative_confirmed_failures: 0,
  });
  assert.deepEqual(report.observed.latency, {
    cohort_size: 3,
    landed: 3,
    exited_without_landing: 0,
    right_censored: 0,
    eligible_to_landed_ms: { n: 3, p50: 53 * minute, p95: 53 * minute },
  });
  assert.deepEqual(report.observed.assembly.conflict_rate, {
    numerator: 0,
    denominator: 1,
    value: 0,
  });
  assert.deepEqual(report.scenario, {
    assumption_set: {
      name: "shadow_bounded_v2",
      batch_sizes: [1, 3],
      bisection_extra_runs: 2,
      best_case: {
        packing: "Greedy shared eligibility by repository and base, earliest end first",
        p_speculative_fail: 0,
        ort_conflict_rate: 0,
      },
      worst_case: {
        packing:
          "One run per singleton or shareable group, plus conflict and bisection overhead for shareable groups",
        p_speculative_fail: 0.5,
        ort_conflict_rate: 0,
      },
    },
    eligible_episodes: 3,
    ci_minutes_per_run: 10,
    // One shared run plus 2 * (1 - 0.5^3) expected bisection runs.
    ci_runs: { b1: 3, b3_best_case: 1, b3_worst_case: 2.75 },
    ci_runs_avoided: { min: 0.25, max: 2 },
    ci_minutes_saved: { min: 2.5, max: 20 },
  });
  const text = formatQueueReportText(report);
  assert.match(text, /Wall-clock occupancy \(union of intervals\): 1920000 ms/u);
  assert.match(text, /CI runs avoided: \[0\.25, 2\]/u);
});

test("completed CI checks fail for every conclusion outside the passing set", async (t) => {
  const repositoryId = "40004";
  const path = await ledger(t, (repository) => {
    commit(repository, prObserved(repositoryId, at(1), 1));
    const conclusions = [
      "success",
      "neutral",
      "skipped",
      "failure",
      "timed_out",
      "cancelled",
      "startup_failure",
      "action_required",
      "stale",
      null,
    ];
    for (const [index, conclusion] of conclusions.entries()) {
      const runId = index + 1;
      const observation = ciObservation(repositoryId, `conclusion-${String(runId)}`, {
        checkRunId: runId,
        workflowRunId: runId,
        runAttempt: 1,
        head: "1",
        startedAtMs: at(2),
        completedAtMs: at(3),
        conclusion,
        observedAtMs: at(3),
      });
      assert.equal(repository.recordCiObservation(observation), true);
    }
  });
  const { ci } = hourReport(path).observed;
  assert.equal(ci.completed, 10);
  assert.equal(ci.failed, 7);
  assert.deepEqual(ci.individual_failure_rate, { numerator: 7, denominator: 10, value: 0.7 });
});

test("a rerun counts as rebase-triggered only when it follows a head seen behind its base", async (t) => {
  const repositoryId = "50005";
  const path = await ledger(t, (repository) => {
    const snapshots = [
      prSnapshot(repositoryId, "rebased-before", 7, "7", at(1), true),
      prSnapshot(repositoryId, "rebased-after", 7, "8", at(25), false),
      prSnapshot(repositoryId, "pushed-before", 4, "a", at(1), false),
      prSnapshot(repositoryId, "pushed-after", 4, "b", at(25), false),
    ];
    for (const snapshot of snapshots) assert.equal(repository.recordPrSnapshot(snapshot), true);
    // The shadow runner emits a readiness event after the snapshot, without the mergeable state.
    commit(repository, prObserved(repositoryId, at(2), 7));
    // One attempt per head: PR 7 was rebased from behind its base, PR 4 only received a push.
    const attempts = [
      [11, "7", 1],
      [12, "8", 26],
      [13, "a", 1],
      [14, "b", 26],
    ] as const;
    for (const [checkRunId, head, startMinute] of attempts) {
      const observation = ciObservation(repositoryId, `check-${String(checkRunId)}`, {
        checkRunId,
        workflowRunId: checkRunId * 100,
        runAttempt: 1,
        head,
        startedAtMs: at(startMinute),
        completedAtMs: at(startMinute + 2),
        conclusion: "success",
        observedAtMs: at(startMinute + 2),
      });
      assert.equal(repository.recordCiObservation(observation), true);
    }
  });
  const report = hourReport(path);
  assert.equal(report.observed.pull_requests.observed, 2);
  assert.equal(report.observed.ci.attempts, 4);
  assert.equal(report.observed.ci.same_head_reruns, 0);
  assert.equal(report.observed.ci.rebase_triggered_reruns, 1);
  assert.deepEqual(report.observed.coverage.ci_attempts, { attributable: 4, unattributed: 0 });
});

test("scoped reports match standalone ledgers including carry-in and calibration facts", async (t) => {
  const first = "30003";
  const second = "40004";
  const populate = (repository: SqliteQueueRepository, id: string, offset: number) => {
    repository.recordPollCycle({
      ...pollCycle(`reconcile-${id}`, "reconcile", at(-15 + offset), at(-14 + offset), "ok"),
      repositoryId: id,
    });
    repository.recordPollCycle({
      ...pollCycle(`tick-${id}`, "tick", at(15 + offset), at(16 + offset), "ok"),
      repositoryId: id,
    });
    commit(repository, prObserved(id, at(-40), 1));
    commit(repository, batchStarted(id, at(-39), `prior-batch-${id}`, "b1", [1]));
    commit(repository, batchBuilt(id, at(-38), `prior-batch-${id}`, 100));
    repository.recordCiObservation(
      ciObservation(id, `prior-ci-${id}`, {
        checkRunId: 1,
        workflowRunId: 1,
        runAttempt: 1,
        head: "1",
        startedAtMs: at(-37),
        completedAtMs: at(-30 + offset),
        conclusion: "success",
        observedAtMs: at(-20),
      }),
    );
    const snapshot = prSnapshot(id, `closed-${id}`, 3, "3", at(12), false);
    repository.recordPrSnapshot({ ...snapshot, mergedAtMs: at(11), mergeCommitSha: sha("f") });
    repository.recordPrSnapshot(prSnapshot(id, `head-${id}`, 2, "2", at(-1), false));
    commit(repository, prObserved(id, at(1), 2));
    commit(repository, batchStarted(id, at(2), `batch-${id}`, "b1", [2]));
    commit(repository, batchBuilt(id, at(3), `batch-${id}`, 100 + offset));
    commit(repository, prClosed(id, at(8 + offset), 2, true));
  };
  const firstPath = await ledger(t, (repository) => populate(repository, first, 0));
  const secondPath = await ledger(t, (repository) => populate(repository, second, 3));
  const databasePath = await ledger(t, (repository) => {
    populate(repository, first, 0);
    populate(repository, second, 3);
  });
  const firstReport = hourReport(firstPath);
  const secondReport = hourReport(secondPath);
  assert.equal(firstReport.observed.pull_requests.carry_in, 1);
  assert.notEqual(
    firstReport.scenario.ci_minutes_per_run,
    secondReport.scenario.ci_minutes_per_run,
  );
  assert.deepEqual(buildQueueReports({ databasePath, since: "1h", asOfMs }, [first, second]), [
    { repositoryId: first, report: firstReport },
    { repositoryId: second, report: secondReport },
  ]);
});

test("grom queue report reads the ledger under the state path and validates its arguments", async (t) => {
  const state = join(temporaryDirectory(t), "state");
  const registry = join(state, "repositories.json");
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [cli, "queue", "report", ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        GROM_HOST_STATE_PATH: state,
        GROM_GITHUB_REPOSITORIES_PATH: registry,
      },
    });
    assert.ifError(result.error);
    return result;
  };
  const json = run("--since", "7d", "--json");
  assert.equal(json.status, 0, json.stderr);
  const parsed = JSON.parse(json.stdout) as QueueReport;
  assert.equal(parsed.schema_version, "grom-queue-report.v1");
  assert.equal(parsed.window.duration_ms, 7 * 24 * 60 * minute);
  assert.equal(parsed.observed.pull_requests.observed, 0);
  assert.deepEqual(parsed.observed.ci.speculative_ci_failure_rate, noRatio);
  const text = run("--since", "12h");
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^GROM Queue report \(grom-queue-report\.v1\)$/mu);
  assert.match(text.stdout, /Speculative CI failure rate: 0\/0 = N\/A/u);
  assert.equal(run().status, 2);
  assert.equal(run("--since").status, 2);
  assert.equal(run("--since", "--json").status, 2);
  assert.equal(run("--json").status, 2);
  assert.equal(run("--since", "1h", "--json", "--json").status, 2);
  assert.equal(run("--since", "1h", "--since", "2h").status, 2);
  assert.equal(run("--since", "1h", "--repo").status, 2);
  assert.equal(run("--since", "1h", "--repo", "0").status, 2);
  const invalid = run("--since", "30m");
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /report duration must use/u);
  // Reporting never creates the state directory or the ledger.
  assert.equal(existsSync(state), false);

  mkdirSync(join(state, "queue"), { recursive: true });
  const repository = await openQueueRepository(join(state, "queue", "grom-queue.sqlite"));
  const startedAtMs = Date.now() - minute;
  try {
    repository.recordPollCycle(pollCycle("cli", "tick", startedAtMs, startedAtMs + 1_000, "ok"));
  } finally {
    await repository.close();
  }
  const populated = run("--json", "--since", "12h");
  assert.equal(populated.status, 0, populated.stderr);
  const report = JSON.parse(populated.stdout) as QueueReport;
  assert.equal(report.window.duration_ms, 12 * 60 * minute);
  assert.equal(report.observed.coverage.poll_cycles.total, 1);

  writeFileSync(
    registry,
    JSON.stringify({
      version: 1,
      repositories: [
        { owner: "octocat", name: "current", repositoryId: "30003", installationId: "9" },
      ],
    }),
    { mode: 0o600 },
  );
  const current = run("--json", "--since", "12h", "--repo", "Octocat/Current");
  assert.equal(current.status, 0, current.stderr);
  assert.deepEqual(
    (JSON.parse(current.stdout) as QueueReport).observed.coverage.poll_cycles,
    report.observed.coverage.poll_cycles,
  );

  const writer = await openQueueRepository(join(state, "queue", "grom-queue.sqlite"));
  try {
    writer.recordPollCycle({
      ...pollCycle("historical", "reconcile", startedAtMs - 24 * 60 * minute, startedAtMs, "ok"),
      repositoryId: "40004",
    });
    const ambiguous = run("--json", "--since", "12h");
    assert.equal(ambiguous.status, 1);
    assert.match(ambiguous.stderr, /use --repo \(IDs: 30003, 40004\)/u);
    const absent = run("--since", "12h", "--repo", "octocat/historical");
    assert.equal(absent.status, 1);
    assert.match(absent.stderr, /use its numeric ID/u);
    const grouped = run(
      "--json",
      "--since",
      "12h",
      "--repo",
      "octocat/current",
      "--repo",
      "40004",
      "--repo",
      "30003",
    );
    assert.equal(grouped.status, 0, grouped.stderr);
    const groups = (
      JSON.parse(grouped.stdout) as {
        repositories: { repositoryId: string; report: QueueReport }[];
      }
    ).repositories;
    assert.deepEqual(
      groups.map(({ repositoryId }) => repositoryId),
      ["30003", "40004"],
    );
    assert.deepEqual(
      groups[0]?.report.observed.coverage.poll_cycles,
      report.observed.coverage.poll_cycles,
    );
    assert.equal(groups[0]?.report.observed.coverage.last_full_reconcile_at, null);
    assert.equal(groups[1]?.report.observed.coverage.poll_cycles.total, 0);
    assert.equal(
      groups[1]?.report.observed.coverage.last_full_reconcile_at,
      new Date(startedAtMs).toISOString(),
    );
    assert.equal(groups[0]?.report.as_of, groups[1]?.report.as_of);
    const groupedText = run("--since", "12h", "--repo", "30003", "--repo", "40004");
    assert.equal(groupedText.status, 0, groupedText.stderr);
    assert.match(groupedText.stdout, /^Repository 30003\nGROM Queue report/mu);
    assert.match(groupedText.stdout, /^Repository 40004\nGROM Queue report/mu);
  } finally {
    await writer.close();
  }
});

test("the report counts recorded speculative gate verdicts and verified landings", async (t) => {
  const repositoryId = "41001";
  const path = await ledger(t, (repository) => {
    for (const [pr, mode] of [
      [1, "active"],
      [2, "canary"],
      [3, "canary"],
      [4, "canary"],
    ] as const) {
      const time = pr * 10;
      const batchId = `batch-${String(pr)}`;
      const payload = { batchId };
      const record = (offset: number, body: QueueEventBody) =>
        commit(repository, {
          ...queueEvent(repositoryId, at(time + offset), body),
          simulated: false,
        });
      record(0, prObserved(repositoryId, at(time), pr));
      record(1, {
        kind: "batch_assembly_started",
        payload: {
          ...payload,
          targetRef: "main",
          scenarioId: mode,
          attemptKind: speculativeQueueAttemptKinds.initial,
          laneKey: "global",
          parentBatchId: null,
          baseSha: sha("0"),
          memberItemIds: [queueItemId(repositoryId, pr, 1)],
          depth: 0,
          authorDateMs: at(time + 1),
        },
      });
      record(2, {
        kind: "batch_built",
        payload: {
          ...payload,
          treeSha: sha("e"),
          batchSha: sha("d"),
          ortDurationMs: 1,
        },
      });
      record(3, { kind: "batch_testing_started", payload });
      if (pr === 1) {
        record(4, { kind: "batch_checks_passed", payload });
        record(5, { kind: "batch_landing_started", payload });
        record(6, { kind: "batch_landed", payload });
      } else if (pr === 2) {
        record(4, { kind: "batch_canary_passed", payload });
      } else if (pr === 3) {
        record(4, {
          kind: "batch_cancelled",
          payload: { ...payload, reason: "required_check_failed" },
        });
      } else {
        record(4, {
          kind: "batch_checks_missing",
          payload: { ...payload, reason: "check_never_reported" },
        });
      }
    }
  });
  const report = hourReport(path);
  assert.deepEqual(report.observed.ci.speculative_ci_failure_rate, {
    numerator: 1,
    denominator: 3,
    value: 0.3333,
  });
  assert.equal(report.observed.pull_requests.merges.total, 1);
  assert.equal(report.observed.latency.landed, 1);
  assert.equal(report.observed.latency.exited_without_landing, 0);
  assert.deepEqual(report.observed.latency.eligible_to_landed_ms, {
    n: 1,
    p50: 6 * minute,
    p95: 6 * minute,
  });
  assert.match(formatQueueReportText(report), /Speculative CI failure rate: 1\/3 = 0\.3333/u);
  assert.match(
    formatQueueReportText(report),
    /Singleton confirmations: 0 flakes, 0 confirmed failures/u,
  );
});

test("the report counts confirmed singleton flakes and confirmed failures", async (t) => {
  const repositoryId = "41002";
  const path = await ledger(t, (repository) => {
    for (const pr of [1, 2]) {
      const time = pr * 20;
      const itemId = queueItemId(repositoryId, pr, 1);
      const record = (offset: number, body: QueueEventBody) =>
        commit(repository, {
          ...queueEvent(repositoryId, at(time + offset), body),
          simulated: false,
        });
      const startTesting = (offset: number, batchId: string, parentBatchId: string | null) => {
        record(offset, {
          kind: "batch_assembly_started",
          payload: {
            batchId,
            targetRef: "main",
            scenarioId: "canary",
            attemptKind:
              parentBatchId === null
                ? speculativeQueueAttemptKinds.initial
                : speculativeQueueAttemptKinds.confirm,
            laneKey: "global",
            parentBatchId,
            baseSha: sha("0"),
            memberItemIds: [itemId],
            depth: parentBatchId === null ? 0 : 1,
            authorDateMs: at(time + offset),
          },
        });
        record(offset + 1, {
          kind: "batch_built",
          payload: { batchId, treeSha: sha("e"), batchSha: sha("d"), ortDurationMs: 1 },
        });
        record(offset + 2, { kind: "batch_testing_started", payload: { batchId } });
      };
      const failed = `failed-${String(pr)}`;
      const confirmation = `confirmation-${String(pr)}`;
      const red = (offset: number, batchId: string) =>
        record(offset, {
          kind: "batch_cancelled",
          payload: { batchId, reason: "required_check_failed" },
        });
      record(0, prObserved(repositoryId, at(time), pr));
      startTesting(1, failed, null);
      red(4, failed);
      startTesting(5, confirmation, failed);
      if (pr === 1) {
        record(8, {
          kind: "batch_flake_confirmed",
          payload: { batchId: confirmation, failedBatchId: failed },
        });
        record(9, { kind: "batch_canary_passed", payload: { batchId: confirmation } });
      } else {
        red(8, confirmation);
        record(9, {
          kind: "item_evicted",
          payload: { itemId, reason: "singleton_failure_confirmed" },
        });
      }
    }
  });
  const report = hourReport(path);
  assert.equal(report.observed.ci.speculative_flakes, 1);
  assert.equal(report.observed.ci.speculative_confirmed_failures, 1);
  assert.deepEqual(report.observed.ci.speculative_ci_failure_rate, {
    numerator: 3,
    denominator: 4,
    value: 0.75,
  });
  assert.match(
    formatQueueReportText(report),
    /Singleton confirmations: 1 flakes, 1 confirmed failures/u,
  );
  // Facts recorded before the window are not counted in it.
  const later = buildQueueReport({ databasePath: path, since: "1h", asOfMs: at(180) });
  assert.equal(later.observed.ci.speculative_flakes, 0);
  assert.equal(later.observed.ci.speculative_confirmed_failures, 0);
});
