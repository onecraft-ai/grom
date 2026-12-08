import { statSync } from "node:fs";
import Database from "better-sqlite3";
import { shadowBatchScenarioIds, shadowBatchSizes } from "../queue-policy.js";
import type {
  QueueAssemblyStep,
  QueueBatchState,
  QueueEntityType,
  QueueEventKind,
  QueueItemState,
  QueueReason,
} from "../queue-state-machine.js";
import { queuePollScopes } from "./queue-repository.js";
import { parseReportDuration, percentile } from "./report-storage.js";

export const queueReportSchemaVersion = "grom-queue-report.v1" as const;
export const queueScenarioAssumptionSet = "shadow_bounded_v2" as const;

const [, scenarioBatchSize] = shadowBatchSizes;
// Prefix bisection needs ceil(log2 B) extra runs to isolate a single monotonic defect.
const bisectionExtraRuns = Math.ceil(Math.log2(scenarioBatchSize));
const minuteMs = 60_000;
const notAvailable = "N/A";

const eligibleItemStates: ReadonlySet<string> = new Set<QueueItemState>(["queued", "batched"]);
const landedItemState: QueueItemState = "landed";
const itemEntityType: QueueEntityType = "item";
const batchEntityType: QueueEntityType = "batch";
const prObservedKind: QueueEventKind = "pr_observed";
const prClosedKind: QueueEventKind = "pr_closed";
const behindBaseReason: QueueReason = "behind_base";
const flakeConfirmedKind: QueueEventKind = "batch_flake_confirmed";
const evictedItemState: QueueItemState = "evicted";
const confirmedFailureReason: QueueReason = "singleton_failure_confirmed";
const cleanOrtState: QueueBatchState = "built";
const conflictOrtState: QueueBatchState = "conflicted";
const technicalErrorOrtState: QueueBatchState = "technical_error";
// GitHub-owned values, compared exactly as GitHub reports them.
const githubBehindMergeableState = "behind";
const githubPassingConclusions: ReadonlySet<string | null> = new Set([
  "success",
  "neutral",
  "skipped",
]);

const requiredTables = [
  "ci_observations",
  "poll_cycles",
  "pr_snapshots",
  "queue_batch_members",
  "queue_batches",
  "queue_events",
  "queue_items",
  "queue_ownership",
  "queue_transitions",
];

export interface QueueReportCount {
  readonly key: string;
  readonly count: number;
}

export interface QueueReportDistribution {
  readonly n: number;
  readonly p50: number | null;
  readonly p95: number | null;
}

export interface QueueReportRatio {
  readonly numerator: number;
  readonly denominator: number;
  readonly value: number | null;
}

export interface QueueReport {
  readonly schema_version: typeof queueReportSchemaVersion;
  readonly as_of: string;
  // Half-open UTC window [since, until); `until` is the fixed as-of instant of the snapshot.
  readonly window: { readonly since: string; readonly until: string; readonly duration_ms: number };
  // Facts read from the ledger. Nothing in this section is projected or assumed.
  readonly observed: {
    readonly coverage: {
      readonly poll_cycles: {
        readonly total: number;
        readonly complete: number;
        readonly partial: number;
        readonly unfinished: number;
        readonly outcomes: readonly QueueReportCount[];
      };
      readonly longest_poll_gap_ms: number | null;
      readonly last_full_reconcile_at: string | null;
      readonly ci_attempts: { readonly attributable: number; readonly unattributed: number };
    };
    readonly pull_requests: {
      readonly observed: number;
      readonly eligible_episodes: number;
      readonly carry_in: number;
      readonly right_censored: number;
      // The ledger records no merge commit parentage, so the merge method stays unknown.
      readonly merges: {
        readonly total: number;
        readonly squash: null;
        readonly merge_commit: null;
      };
    };
    readonly assembly: {
      readonly batches: number;
      readonly by_member_count: readonly {
        readonly member_count: number;
        readonly batches: number;
        readonly clean: number;
        readonly conflicts: number;
        readonly technical_errors: number;
      }[];
      readonly by_scenario: readonly QueueReportCount[];
      readonly by_lane: readonly QueueReportCount[];
      readonly avg_member_count: number | null;
      readonly clean: number;
      readonly conflicts: number;
      readonly technical_errors: number;
      readonly pending: number;
      readonly conflict_rate: QueueReportRatio;
      readonly ort_duration_ms: QueueReportDistribution;
    };
    readonly ci: {
      readonly attempts: number;
      readonly completed: number;
      readonly running: number;
      readonly failed: number;
      readonly unkeyed_checks: number;
      readonly same_head_reruns: number;
      readonly rebase_triggered_reruns: number;
      readonly occupancy_ms: number;
      readonly attempt_duration_ms: QueueReportDistribution;
      readonly individual_failure_rate: QueueReportRatio;
      readonly speculative_ci_failure_rate: QueueReportRatio;
      // Singleton failures re-tested on a fresh candidate: green is a flake, red an eviction.
      readonly speculative_flakes: number;
      readonly speculative_confirmed_failures: number;
    };
    readonly latency: {
      readonly cohort_size: number;
      readonly landed: number;
      readonly exited_without_landing: number;
      readonly right_censored: number;
      readonly eligible_to_landed_ms: QueueReportDistribution;
    };
  };
  // Estimates under a named assumption set; never a measurement of speculative CI.
  readonly scenario: {
    readonly assumption_set: {
      readonly name: typeof queueScenarioAssumptionSet;
      readonly batch_sizes: readonly number[];
      readonly bisection_extra_runs: number;
      readonly best_case: {
        readonly packing: string;
        readonly p_speculative_fail: number;
        readonly ort_conflict_rate: number;
      };
      readonly worst_case: {
        readonly packing: string;
        readonly p_speculative_fail: number | null;
        readonly ort_conflict_rate: number | null;
      };
    };
    readonly eligible_episodes: number;
    readonly ci_minutes_per_run: number | null;
    readonly ci_runs: {
      readonly b1: number;
      readonly b3_best_case: number;
      readonly b3_worst_case: number | null;
    };
    readonly ci_runs_avoided: { readonly min: number | null; readonly max: number };
    readonly ci_minutes_saved: { readonly min: number | null; readonly max: number | null };
  };
}

interface PollCycleRow {
  readonly repositoryId: string;
  readonly targetRef: string;
  readonly startedAtMs: number;
  readonly finishedAtMs: number | null;
  readonly outcome: string;
  readonly partial: number;
}

interface PrObservationRow {
  readonly repositoryId: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly behind: number;
  readonly snapshot: number;
  readonly observedAtMs: number;
}

interface PrClosureRow {
  readonly repositoryId: string;
  readonly prNumber: number;
  readonly mergedAtMs: number | null;
  readonly observedAtMs: number;
}

interface ItemTransitionRow {
  readonly entityId: string;
  readonly repositoryId: string;
  readonly prNumber: number;
  readonly baseRef: string;
  readonly fromState: string | null;
  readonly toState: string;
  readonly atMs: number;
  readonly mergedAtMs: number | null;
}

interface BatchRow {
  readonly scenarioId: string;
  readonly laneKey: string;
  readonly memberCount: number;
  readonly createdAtMs: number;
  readonly ortDurationMs: number | null;
  readonly ortStepsJson: string | null;
  readonly ortOutcome: string | null;
  readonly ortOutcomeAtMs: number | null;
  readonly ciVerdict: "passed" | "failed" | null;
  readonly ciVerdictAtMs: number | null;
}

interface CiObservationRow {
  readonly repositoryId: string;
  readonly sha: string;
  readonly checkRunId: number | null;
  readonly workflowRunId: number | null;
  readonly runAttempt: number | null;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly headSha: string | null;
  readonly startedAtMs: number | null;
  readonly completedAtMs: number | null;
  readonly observedAtMs: number;
}

// Raw rows of one snapshot, every one of them recorded before the as-of instant.
interface QueueReportFacts {
  readonly pollCycles: readonly PollCycleRow[];
  readonly lastFullReconcileAtMs: number | null;
  readonly prObservations: readonly PrObservationRow[];
  readonly prClosures: readonly PrClosureRow[];
  readonly itemTransitions: readonly ItemTransitionRow[];
  readonly batches: readonly BatchRow[];
  readonly ciObservations: readonly CiObservationRow[];
  readonly speculativeFlakes: number;
  readonly confirmedFailures: number;
}

const emptyFacts: QueueReportFacts = {
  speculativeFlakes: 0,
  confirmedFailures: 0,
  pollCycles: [],
  lastFullReconcileAtMs: null,
  prObservations: [],
  prClosures: [],
  itemTransitions: [],
  batches: [],
  ciObservations: [],
};

function readFacts(
  database: Database.Database,
  repositoryId: string,
  sinceMs: number,
  untilMs: number,
): QueueReportFacts {
  const lastFullReconcile = database
    .prepare(`SELECT MAX(finished_at_ms) FROM poll_cycles
      WHERE repository_id = ? AND scope = ? AND partial = 0 AND finished_at_ms < ?`)
    .pluck()
    .get(repositoryId, queuePollScopes.reconcile, untilMs);
  return {
    pollCycles: database
      .prepare(`SELECT repository_id AS repositoryId, target_ref AS targetRef,
          started_at_ms AS startedAtMs, finished_at_ms AS finishedAtMs, outcome, partial
        FROM poll_cycles WHERE repository_id = ? AND started_at_ms >= ? AND started_at_ms < ?
        ORDER BY repository_id, target_ref, started_at_ms, id`)
      .all(repositoryId, sinceMs, untilMs) as PollCycleRow[],
    lastFullReconcileAtMs: typeof lastFullReconcile === "number" ? lastFullReconcile : null,
    prObservations: database
      .prepare(`SELECT repository_id AS repositoryId, pr_number AS prNumber,
          head_sha AS headSha, (readiness_reason IS ? OR mergeable_state IS ?) AS behind,
          observed_at_ms AS observedAtMs, 1 AS snapshot
        FROM pr_snapshots WHERE repository_id = ? AND observed_at_ms < ?
        UNION ALL
        SELECT repository_id, json_extract(payload_json, '$.prNumber'),
          json_extract(payload_json, '$.headSha'),
          json_extract(payload_json, '$.readinessReason') IS ?, observed_at_ms, 0
        FROM queue_events WHERE repository_id = ? AND kind = ? AND observed_at_ms < ?
        ORDER BY repositoryId, prNumber, observedAtMs, snapshot`)
      .all(
        behindBaseReason,
        githubBehindMergeableState,
        repositoryId,
        untilMs,
        behindBaseReason,
        repositoryId,
        prObservedKind,
        untilMs,
      ) as PrObservationRow[],
    prClosures: database
      .prepare(`SELECT repository_id AS repositoryId, pr_number AS prNumber,
          merged_at_ms AS mergedAtMs, observed_at_ms AS observedAtMs
        FROM pr_snapshots WHERE repository_id = ? AND observed_at_ms < ? AND merged_at_ms IS NOT NULL
        UNION ALL
        SELECT repository_id, json_extract(payload_json, '$.prNumber'),
          json_extract(payload_json, '$.mergedAtMs'), observed_at_ms
        FROM queue_events WHERE repository_id = ? AND kind = ? AND observed_at_ms < ?`)
      .all(repositoryId, untilMs, repositoryId, prClosedKind, untilMs) as PrClosureRow[],
    itemTransitions: database
      .prepare(`SELECT transition.entity_id AS entityId, item.repository_id AS repositoryId,
          item.pr_number AS prNumber, item.base_ref AS baseRef, transition.from_state AS fromState,
          transition.to_state AS toState, transition.at_ms AS atMs,
          json_extract(event.payload_json, '$.mergedAtMs') AS mergedAtMs
        FROM queue_transitions AS transition
        JOIN queue_items AS item ON item.id = transition.entity_id
        JOIN queue_events AS event ON event.seq = transition.event_seq
        WHERE item.repository_id = ? AND event.repository_id = item.repository_id
          AND transition.entity_type = ? AND transition.at_ms < ?
        ORDER BY transition.seq`)
      .all(repositoryId, itemEntityType, untilMs) as ItemTransitionRow[],
    // The ORT outcome is the first assembly result recorded before the as-of instant: the batch
    // row only holds the current state, which may postdate the window.
    batches: database
      .prepare(`SELECT batch.scenario_id AS scenarioId, batch.lane_key AS laneKey,
          batch.member_count AS memberCount, batch.created_at_ms AS createdAtMs,
          json_extract(event.payload_json, '$.ortDurationMs') AS ortDurationMs,
          json_extract(event.payload_json, '$.steps') AS ortStepsJson,
          result.to_state AS ortOutcome, result.at_ms AS ortOutcomeAtMs,
          CASE
            WHEN verdict.seq IS NULL THEN NULL
            WHEN verdict.to_state IN ('failed', 'cancelled') THEN 'failed'
            ELSE 'passed'
          END AS ciVerdict, verdict.at_ms AS ciVerdictAtMs
        FROM queue_batches AS batch
        LEFT JOIN queue_transitions AS result ON result.seq = (
          SELECT transition.seq FROM queue_transitions AS transition
          JOIN queue_events AS assembly ON assembly.seq = transition.event_seq
          WHERE transition.entity_type = ? AND transition.entity_id = batch.id
            AND assembly.repository_id = batch.repository_id
            AND transition.at_ms < ? AND transition.to_state IN (?, ?, ?)
          ORDER BY transition.seq LIMIT 1
        )
        LEFT JOIN queue_events AS event ON event.seq = result.event_seq
        LEFT JOIN queue_transitions AS verdict ON verdict.seq = (
          SELECT transition.seq FROM queue_transitions AS transition
          JOIN queue_events AS outcome ON outcome.seq = transition.event_seq
          WHERE batch.simulated = 0 AND batch.scenario_id IN ('canary', 'active')
            AND transition.entity_type = ? AND transition.entity_id = batch.id
            AND outcome.repository_id = batch.repository_id
            AND transition.at_ms < ? AND transition.from_state = 'testing'
            AND (outcome.kind IN ('batch_checks_passed', 'batch_canary_passed',
                'batch_interaction', 'batch_checks_failed')
              OR (outcome.kind = 'batch_cancelled' AND transition.reason = 'required_check_failed'))
          ORDER BY transition.seq LIMIT 1
        )
        WHERE batch.repository_id = ? AND batch.created_at_ms < ?
        ORDER BY batch.id`)
      .all(
        batchEntityType,
        untilMs,
        cleanOrtState,
        conflictOrtState,
        technicalErrorOrtState,
        batchEntityType,
        untilMs,
        repositoryId,
        untilMs,
      ) as BatchRow[],
    ciObservations: database
      .prepare(`SELECT repository_id AS repositoryId, sha, check_run_id AS checkRunId,
          workflow_run_id AS workflowRunId, run_attempt AS runAttempt, name, status, conclusion,
          head_sha AS headSha, started_at_ms AS startedAtMs, completed_at_ms AS completedAtMs,
          observed_at_ms AS observedAtMs
        FROM ci_observations WHERE repository_id = ? AND observed_at_ms < ?
        ORDER BY observed_at_ms, id`)
      .all(repositoryId, untilMs) as CiObservationRow[],
    speculativeFlakes: database
      .prepare(`SELECT COUNT(*) FROM queue_events
        WHERE repository_id = ? AND kind = ?
          AND observed_at_ms >= ? AND observed_at_ms < ?`)
      .pluck()
      .get(repositoryId, flakeConfirmedKind, sinceMs, untilMs) as number,
    confirmedFailures: database
      .prepare(`SELECT COUNT(*) FROM queue_transitions AS transition
        JOIN queue_items AS item ON item.id = transition.entity_id
        WHERE item.repository_id = ? AND transition.entity_type = ?
          AND transition.to_state = ? AND transition.reason = ?
          AND transition.at_ms >= ? AND transition.at_ms < ?`)
      .pluck()
      .get(
        repositoryId,
        itemEntityType,
        evictedItemState,
        confirmedFailureReason,
        sinceMs,
        untilMs,
      ) as number,
  };
}

function reportRepositoryIds(database: Database.Database): string[] {
  return database
    .prepare(`SELECT repository_id FROM poll_cycles
      UNION SELECT repository_id FROM pr_snapshots
      UNION SELECT repository_id FROM queue_events
      UNION SELECT repository_id FROM queue_items
      UNION SELECT repository_id FROM queue_batches
      UNION SELECT repository_id FROM ci_observations
      ORDER BY repository_id`)
    .pluck()
    .all() as string[];
}

function rounded(value: number, digits: number): number {
  return Number(value.toFixed(digits));
}

function distribution(values: readonly number[]): QueueReportDistribution {
  return { n: values.length, p50: percentile(values, 0.5), p95: percentile(values, 0.95) };
}

function ratio(numerator: number, denominator: number): QueueReportRatio {
  return {
    numerator,
    denominator,
    value: denominator === 0 ? null : rounded(numerator / denominator, 4),
  };
}

function tally(keys: Iterable<string>): QueueReportCount[] {
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return [...counts]
    .map(([key, count]) => ({ key, count }))
    .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
}

function joinKey(...parts: readonly (string | number)[]): string {
  return parts.map(String).join("\u0000");
}

function minimum(left: number | null, right: number | null): number | null {
  return left === null ? right : right === null ? left : Math.min(left, right);
}

function maximum(left: number | null, right: number | null): number | null {
  return left === null ? right : right === null ? left : Math.max(left, right);
}

// Wall-clock time covered by at least one interval: parallel jobs never add up.
function unionLengthMs(intervals: readonly (readonly [number, number])[]): number {
  const sorted = [...intervals].sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  let total = 0;
  let cursor = Number.NEGATIVE_INFINITY;
  for (const [start, end] of sorted) {
    const from = Math.max(start, cursor);
    if (end > from) total += end - from;
    cursor = Math.max(cursor, end);
  }
  return total;
}

// Longest stretch of one polled stream without a cycle start, bounded by the window edges.
function longestPollGapMs(
  cycles: readonly PollCycleRow[],
  sinceMs: number,
  untilMs: number,
): number | null {
  const streams = new Map<string, number[]>();
  for (const cycle of cycles) {
    const key = joinKey(cycle.repositoryId, cycle.targetRef);
    const starts = streams.get(key) ?? [];
    starts.push(cycle.startedAtMs);
    streams.set(key, starts);
  }
  if (streams.size === 0) return null;
  let longest = 0;
  for (const starts of streams.values()) {
    let previous = sinceMs;
    for (const start of [...starts].sort((left, right) => left - right)) {
      longest = Math.max(longest, start - previous);
      previous = start;
    }
    longest = Math.max(longest, untilMs - previous);
  }
  return longest;
}

interface EligibleEpisode {
  readonly stream: string;
  readonly startMs: number;
  readonly endMs: number | null;
  readonly mergedAtMs: number | null;
}

function landingTime(transition: ItemTransitionRow): number | null {
  // A verified queue landing can precede GitHub's PR closure and merge timestamp.
  return transition.toState === landedItemState ? (transition.mergedAtMs ?? transition.atMs) : null;
}

// An episode runs from the moment an item becomes eligible (queued, possibly batched) until it
// leaves both states. Moving between queued and batched stays inside one episode.
function eligibleEpisodes(transitions: readonly ItemTransitionRow[]): EligibleEpisode[] {
  const open = new Map<string, ItemTransitionRow>();
  const episodes: EligibleEpisode[] = [];
  for (const transition of transitions) {
    const wasEligible =
      transition.fromState !== null && eligibleItemStates.has(transition.fromState);
    const isEligible = eligibleItemStates.has(transition.toState);
    if (!wasEligible && isEligible) open.set(transition.entityId, transition);
    if (wasEligible && !isEligible) {
      const start = open.get(transition.entityId);
      open.delete(transition.entityId);
      if (start !== undefined) {
        episodes.push({
          stream: joinKey(start.repositoryId, start.baseRef),
          startMs: start.atMs,
          endMs: transition.atMs,
          mergedAtMs: landingTime(transition),
        });
      }
    }
  }
  for (const start of open.values()) {
    episodes.push({
      stream: joinKey(start.repositoryId, start.baseRef),
      startMs: start.atMs,
      endMs: null,
      mergedAtMs: null,
    });
  }
  return episodes;
}

interface CheckAggregate {
  readonly repositoryId: string;
  head: string | null;
  readonly attemptKey: string | null;
  readonly isCheckRun: boolean;
  readonly runAttempt: number | null;
  startedAtMs: number | null;
  completedAtMs: number | null;
  intervalEndAtMs: number | null;
  firstObservedAtMs: number;
  complete: boolean;
  failed: boolean;
}

interface AttemptAggregate {
  readonly repositoryId: string;
  readonly head: string | null;
  readonly runAttempt: number;
  readonly anchorMs: number;
  readonly startedAtMs: number | null;
  readonly completedAtMs: number | null;
  // True only once every check of the attempt has completed.
  readonly complete: boolean;
  readonly failed: boolean;
}

function newCheck(row: CiObservationRow, attemptKey: string | null): CheckAggregate {
  return {
    repositoryId: row.repositoryId,
    head: row.headSha,
    attemptKey,
    isCheckRun: row.checkRunId !== null,
    runAttempt: row.runAttempt,
    startedAtMs: null,
    completedAtMs: null,
    intervalEndAtMs: null,
    firstObservedAtMs: row.observedAtMs,
    complete: false,
    failed: false,
  };
}

// Folds repeated observations of the same check run (queued, in progress, completed) into one.
function aggregateChecks(rows: readonly CiObservationRow[], untilMs: number): CheckAggregate[] {
  const checks = new Map<string, CheckAggregate>();
  for (const row of rows) {
    const attemptKey =
      row.workflowRunId === null || row.runAttempt === null
        ? null
        : joinKey(row.repositoryId, row.workflowRunId, row.runAttempt);
    const key = joinKey(
      row.repositoryId,
      row.sha,
      row.checkRunId === null ? `name:${row.name}` : row.checkRunId,
      attemptKey ?? "",
    );
    const check = checks.get(key) ?? newCheck(row, attemptKey);
    check.head = row.headSha;
    check.startedAtMs = minimum(check.startedAtMs, row.startedAtMs);
    check.intervalEndAtMs = maximum(check.intervalEndAtMs, row.completedAtMs);
    if (row.completedAtMs !== null ? row.completedAtMs < untilMs : row.status === "completed") {
      check.complete = true;
      check.completedAtMs = maximum(check.completedAtMs, row.completedAtMs);
      check.failed ||= !githubPassingConclusions.has(row.conclusion);
    }
    check.firstObservedAtMs = Math.min(check.firstObservedAtMs, row.observedAtMs);
    checks.set(key, check);
  }
  return [...checks.values()];
}

function checkAnchorMs(check: CheckAggregate): number {
  return check.startedAtMs ?? check.firstObservedAtMs;
}

// A CI attempt is one `(repository, workflow_run_id, run_attempt)`, however many jobs it ran.
function aggregateAttempts(checks: readonly CheckAggregate[]): AttemptAggregate[] {
  const attempts = new Map<string, AttemptAggregate>();
  for (const check of checks) {
    if (check.attemptKey === null || check.runAttempt === null) continue;
    const previous = attempts.get(check.attemptKey);
    attempts.set(check.attemptKey, {
      repositoryId: check.repositoryId,
      head: check.head ?? previous?.head ?? null,
      runAttempt: check.runAttempt,
      anchorMs: Math.min(previous?.anchorMs ?? Number.POSITIVE_INFINITY, checkAnchorMs(check)),
      startedAtMs: minimum(previous?.startedAtMs ?? null, check.startedAtMs),
      completedAtMs: maximum(previous?.completedAtMs ?? null, check.completedAtMs),
      complete: check.complete && (previous?.complete ?? true),
      failed: check.failed || (previous?.failed ?? false),
    });
  }
  return [...attempts.values()];
}

// A head change after a behind-base observation is evidence consistent with a rebase or sync.
function syncedHeads(observations: readonly PrObservationRow[]): Map<string, string> {
  const synced = new Map<string, string>();
  let previous: PrObservationRow | undefined;
  for (const row of observations) {
    if (previous?.repositoryId === row.repositoryId && previous.prNumber === row.prNumber) {
      if (previous.headSha === row.headSha) {
        // The event can omit GitHub's mergeable state even when its companion snapshot has it.
        if (previous.snapshot === 1 && row.snapshot === 0) continue;
      } else if (previous.behind === 1) {
        synced.set(
          joinKey(row.repositoryId, row.headSha),
          joinKey(previous.repositoryId, previous.headSha),
        );
      }
    }
    previous = row;
  }
  return synced;
}

// Extra runs above a successful shared run: ORT conflicts fall back to singleton CI, and a built
// batch pays for bisection when any member would have failed individually.
function batchOverheadRuns(batchSize: number, failRate: number, conflictShare: number): number {
  const batchFailure = 1 - (1 - failRate) ** batchSize;
  return (
    conflictShare * (batchSize - 1) +
    (1 - conflictShare) * Math.ceil(Math.log2(batchSize)) * batchFailure
  );
}

function packedBatchSizes(cohort: readonly EligibleEpisode[]): number[] {
  const streams = new Map<string, { startMs: number; endMs: number }[]>();
  const sizes: number[] = [];
  for (const { stream, startMs, endMs, mergedAtMs } of cohort) {
    const end = minimum(endMs, mergedAtMs) ?? Infinity;
    if (end <= startMs) {
      sizes.push(1);
      continue;
    }
    const episodes = streams.get(stream) ?? [];
    episodes.push({ startMs, endMs: end });
    streams.set(stream, episodes);
  }
  for (const episodes of streams.values()) {
    episodes.sort((left, right) => left.startMs - right.startMs);
    const byEnd = [...episodes].sort((left, right) => left.endMs - right.endMs);
    const active = new Set<(typeof episodes)[number]>();
    const starts = episodes.values();
    let next = starts.next();
    for (const ending of byEnd) {
      // Pack immediately before the first unassigned episode ends. All active episodes
      // share that instant, and an episode starting at the deadline cannot join.
      while (!next.done && next.value.startMs < ending.endMs) {
        active.add(next.value);
        next = starts.next();
      }
      if (!active.delete(ending)) continue;
      let size = 1;
      for (const episode of active) {
        active.delete(episode);
        size += 1;
        if (size === scenarioBatchSize) break;
      }
      sizes.push(size);
    }
  }
  return sizes;
}

function minutesSaved(avoided: number | null, minutesPerRun: number | null): number | null {
  if (avoided === 0) return 0;
  if (avoided === null || minutesPerRun === null) return null;
  return rounded(avoided * minutesPerRun, 2);
}

interface MemberGroup {
  batches: number;
  clean: number;
  conflicts: number;
  technicalErrors: number;
}

function emptyMemberGroup(): MemberGroup {
  return { batches: 0, clean: 0, conflicts: 0, technicalErrors: 0 };
}

function isoOrNull(value: number | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

function knownHeads(observations: readonly PrObservationRow[]): Set<string> {
  return new Set(observations.map((row) => joinKey(row.repositoryId, row.headSha)));
}

function isAttributable(attempt: AttemptAggregate, heads: ReadonlySet<string>): boolean {
  return attempt.head !== null && heads.has(joinKey(attempt.repositoryId, attempt.head));
}

function attemptDurationMs(attempt: AttemptAggregate): number[] {
  if (!attempt.complete || attempt.startedAtMs === null || attempt.completedAtMs === null)
    return [];
  return attempt.completedAtMs >= attempt.startedAtMs
    ? [attempt.completedAtMs - attempt.startedAtMs]
    : [];
}

function summarizeScenario(
  facts: QueueReportFacts,
  cohort: readonly EligibleEpisode[],
  sinceMs: number,
): QueueReport["scenario"] {
  // Calibrate at the left boundary using only facts available before any episode in the cohort.
  const priorHeads = knownHeads(facts.prObservations.filter((row) => row.observedAtMs < sinceMs));
  const priorChecks = aggregateChecks(
    facts.ciObservations.filter((row) => row.observedAtMs < sinceMs),
    sinceMs,
  );
  const priorAttempts = aggregateAttempts(priorChecks).filter(
    (attempt) => attempt.complete && isAttributable(attempt, priorHeads),
  );
  const failed = priorAttempts.filter((attempt) => attempt.failed).length;
  const failRate = priorAttempts.length === 0 ? null : failed / priorAttempts.length;
  const durationMs = percentile(priorAttempts.flatMap(attemptDurationMs), 0.5);
  const minutesPerRun = durationMs === null ? null : durationMs / minuteMs;
  const priorBatches = facts.batches.filter(
    (batch) =>
      batch.scenarioId === shadowBatchScenarioIds[scenarioBatchSize] &&
      batch.memberCount > 1 &&
      batch.ortOutcomeAtMs !== null &&
      batch.ortOutcomeAtMs < sinceMs &&
      (batch.ortOutcome === cleanOrtState || batch.ortOutcome === conflictOrtState),
  );
  const conflicts = priorBatches.filter((batch) => batch.ortOutcome === conflictOrtState).length;
  const conflictShare = priorBatches.length === 0 ? null : conflicts / priorBatches.length;

  const packed = packedBatchSizes(cohort);
  const bestRuns = packed.length;
  let worstRuns: number | null = bestRuns;
  for (const size of packed) {
    if (size === 1) continue;
    if (failRate === null || conflictShare === null) {
      worstRuns = null;
      break;
    }
    worstRuns += batchOverheadRuns(size, failRate, conflictShare);
  }
  const avoidedMax = cohort.length - bestRuns;
  const avoidedMin = worstRuns === null ? null : rounded(cohort.length - worstRuns, 2);
  return {
    assumption_set: {
      name: queueScenarioAssumptionSet,
      batch_sizes: shadowBatchSizes,
      bisection_extra_runs: bisectionExtraRuns,
      best_case: {
        packing: "Greedy shared eligibility by repository and base, earliest end first",
        p_speculative_fail: 0,
        ort_conflict_rate: 0,
      },
      worst_case: {
        packing:
          "One run per singleton or shareable group, plus conflict and bisection overhead for shareable groups",
        p_speculative_fail: failRate === null ? null : rounded(failRate, 4),
        ort_conflict_rate: conflictShare === null ? null : rounded(conflictShare, 4),
      },
    },
    eligible_episodes: cohort.length,
    ci_minutes_per_run: minutesPerRun === null ? null : rounded(minutesPerRun, 2),
    ci_runs: {
      b1: cohort.length,
      b3_best_case: bestRuns,
      b3_worst_case: worstRuns === null ? null : rounded(worstRuns, 2),
    },
    ci_runs_avoided: { min: avoidedMin, max: avoidedMax },
    ci_minutes_saved: {
      min: minutesSaved(avoidedMin, minutesPerRun),
      max: minutesSaved(avoidedMax, minutesPerRun),
    },
  };
}

function summarizeQueueReport(
  facts: QueueReportFacts,
  sinceMs: number,
  untilMs: number,
): QueueReport {
  const inWindow = (valueMs: number): boolean => valueMs >= sinceMs && valueMs < untilMs;

  let completeCycles = 0;
  let partialCycles = 0;
  let unfinishedCycles = 0;
  const pollOutcomes: string[] = [];
  for (const cycle of facts.pollCycles) {
    // A cycle still running at the as-of instant is unfinished, whatever it recorded later.
    if (cycle.finishedAtMs === null || cycle.finishedAtMs >= untilMs) {
      unfinishedCycles += 1;
      pollOutcomes.push("in_progress");
    } else {
      pollOutcomes.push(cycle.outcome);
      if (cycle.partial === 1) partialCycles += 1;
      else completeCycles += 1;
    }
  }

  const observedPrs = new Set<string>();
  for (const row of [...facts.prObservations, ...facts.prClosures]) {
    if (inWindow(row.observedAtMs)) observedPrs.add(joinKey(row.repositoryId, row.prNumber));
  }
  const mergeTimes = new Map<string, number>();
  for (const transition of facts.itemTransitions) {
    const atMs = landingTime(transition);
    if (atMs !== null) mergeTimes.set(joinKey(transition.repositoryId, transition.prNumber), atMs);
  }
  // Prefer GitHub's merge timestamp when both the queue and GitHub observed the same landing.
  for (const row of facts.prClosures) {
    if (row.mergedAtMs !== null) {
      mergeTimes.set(joinKey(row.repositoryId, row.prNumber), row.mergedAtMs);
    }
  }
  const mergeCount = [...mergeTimes.values()].filter(inWindow).length;

  const episodes = eligibleEpisodes(facts.itemTransitions);
  const overlapsWindow = (episode: EligibleEpisode): boolean =>
    episode.endMs === null || episode.endMs > sinceMs || inWindow(episode.startMs);
  const windowEpisodes = episodes.filter(overlapsWindow);
  // The latency cohort starts inside the window, so episodes carried in never bias it.
  const cohort = episodes.filter((episode) => inWindow(episode.startMs));
  const landedLatencies: number[] = [];
  let landed = 0;
  for (const episode of cohort) {
    if (episode.mergedAtMs !== null && episode.mergedAtMs < untilMs) {
      landed += 1;
      if (episode.mergedAtMs >= episode.startMs) {
        landedLatencies.push(episode.mergedAtMs - episode.startMs);
      }
    }
  }

  const batches = facts.batches.filter((batch) => inWindow(batch.createdAtMs));
  const memberGroups = new Map<number, MemberGroup>();
  const ortDurations: number[] = [];
  let clean = 0;
  let conflicts = 0;
  let technicalErrors = 0;
  let memberTotal = 0;
  for (const batch of batches) {
    const group = memberGroups.get(batch.memberCount) ?? emptyMemberGroup();
    group.batches += 1;
    memberTotal += batch.memberCount;
    if (batch.ortOutcome === cleanOrtState) {
      clean += 1;
      group.clean += 1;
    } else if (batch.ortOutcome === conflictOrtState) {
      conflicts += 1;
      group.conflicts += 1;
    } else if (batch.ortOutcome === technicalErrorOrtState) {
      technicalErrors += 1;
      group.technicalErrors += 1;
    }
    memberGroups.set(batch.memberCount, group);
    if (batch.ortStepsJson !== null) {
      const steps = JSON.parse(batch.ortStepsJson) as readonly QueueAssemblyStep[];
      for (const step of steps) ortDurations.push(step.ortDurationMs);
    } else if (batch.ortDurationMs !== null) {
      ortDurations.push(batch.ortDurationMs);
    }
  }
  const conflictRate = ratio(conflicts, clean + conflicts);
  const avgMemberCount = batches.length === 0 ? null : rounded(memberTotal / batches.length, 2);

  const heads = knownHeads(facts.prObservations);
  const checks = aggregateChecks(facts.ciObservations, untilMs);
  const attempts = aggregateAttempts(checks);
  const firstAttemptAt = new Map<string, number>();
  for (const attempt of attempts) {
    if (!isAttributable(attempt, heads) || attempt.head === null) continue;
    const key = joinKey(attempt.repositoryId, attempt.head);
    firstAttemptAt.set(key, Math.min(firstAttemptAt.get(key) ?? Infinity, attempt.anchorMs));
  }
  const synced = syncedHeads(facts.prObservations);
  const windowAttempts = attempts.filter((attempt) => inWindow(attempt.anchorMs));
  const attributable = windowAttempts.filter((attempt) => isAttributable(attempt, heads));
  const completedAttempts = windowAttempts.filter((attempt) => attempt.complete);
  const attributableCompleted = attributable.filter((attempt) => attempt.complete);
  let rebaseTriggered = 0;
  for (const attempt of attributable) {
    if (attempt.head === null || attempt.runAttempt > 1) continue;
    const previousHead = synced.get(joinKey(attempt.repositoryId, attempt.head));
    if (
      previousHead !== undefined &&
      (firstAttemptAt.get(previousHead) ?? Infinity) < attempt.anchorMs
    )
      rebaseTriggered += 1;
  }
  let unkeyedChecks = 0;
  const occupancyIntervals: (readonly [number, number])[] = [];
  for (const check of checks) {
    if (check.attemptKey === null && inWindow(checkAnchorMs(check))) unkeyedChecks += 1;
    // Workflow summaries span gaps between jobs. Only completed check intervals measure occupancy.
    if (!check.isCheckRun || check.startedAtMs === null || check.intervalEndAtMs === null) continue;
    const start = Math.max(check.startedAtMs, sinceMs);
    const end = Math.min(check.intervalEndAtMs, untilMs);
    if (end > start) occupancyIntervals.push([start, end]);
  }
  const attemptDuration = distribution(completedAttempts.flatMap(attemptDurationMs));
  const failureRate = ratio(
    attributableCompleted.filter((attempt) => attempt.failed).length,
    attributableCompleted.length,
  );

  // Count completed gate verdicts in the window, including batches carried in. ORT errors,
  // incomplete checks, and infrastructure failures provide no pass/fail verdict.
  const speculativeVerdicts = facts.batches.filter(
    ({ ciVerdictAtMs }) => ciVerdictAtMs !== null && inWindow(ciVerdictAtMs),
  );

  return {
    schema_version: queueReportSchemaVersion,
    as_of: new Date(untilMs).toISOString(),
    window: {
      since: new Date(sinceMs).toISOString(),
      until: new Date(untilMs).toISOString(),
      duration_ms: untilMs - sinceMs,
    },
    observed: {
      coverage: {
        poll_cycles: {
          total: facts.pollCycles.length,
          complete: completeCycles,
          partial: partialCycles,
          unfinished: unfinishedCycles,
          outcomes: tally(pollOutcomes),
        },
        longest_poll_gap_ms: longestPollGapMs(facts.pollCycles, sinceMs, untilMs),
        last_full_reconcile_at: isoOrNull(facts.lastFullReconcileAtMs),
        ci_attempts: {
          attributable: attributable.length,
          unattributed: windowAttempts.length - attributable.length,
        },
      },
      pull_requests: {
        observed: observedPrs.size,
        eligible_episodes: windowEpisodes.length,
        carry_in: windowEpisodes.filter((episode) => episode.startMs < sinceMs).length,
        right_censored: windowEpisodes.filter((episode) => episode.endMs === null).length,
        merges: { total: mergeCount, squash: null, merge_commit: null },
      },
      assembly: {
        batches: batches.length,
        by_member_count: [...memberGroups]
          .sort(([left], [right]) => left - right)
          .map(([memberCount, group]) => ({
            member_count: memberCount,
            batches: group.batches,
            clean: group.clean,
            conflicts: group.conflicts,
            technical_errors: group.technicalErrors,
          })),
        by_scenario: tally(batches.map((batch) => batch.scenarioId)),
        by_lane: tally(batches.map((batch) => batch.laneKey)),
        avg_member_count: avgMemberCount,
        clean,
        conflicts,
        technical_errors: technicalErrors,
        pending: batches.length - clean - conflicts - technicalErrors,
        conflict_rate: conflictRate,
        ort_duration_ms: distribution(ortDurations),
      },
      ci: {
        attempts: windowAttempts.length,
        completed: completedAttempts.length,
        running: windowAttempts.length - completedAttempts.length,
        failed: completedAttempts.filter((attempt) => attempt.failed).length,
        unkeyed_checks: unkeyedChecks,
        same_head_reruns: windowAttempts.filter((attempt) => attempt.runAttempt > 1).length,
        rebase_triggered_reruns: rebaseTriggered,
        occupancy_ms: unionLengthMs(occupancyIntervals),
        attempt_duration_ms: attemptDuration,
        individual_failure_rate: failureRate,
        speculative_ci_failure_rate: ratio(
          speculativeVerdicts.filter(({ ciVerdict }) => ciVerdict === "failed").length,
          speculativeVerdicts.length,
        ),
        speculative_flakes: facts.speculativeFlakes,
        speculative_confirmed_failures: facts.confirmedFailures,
      },
      latency: {
        cohort_size: cohort.length,
        landed,
        exited_without_landing: cohort.filter(
          (episode) => episode.endMs !== null && episode.mergedAtMs === null,
        ).length,
        right_censored: cohort.filter((episode) => episode.endMs === null).length,
        eligible_to_landed_ms: distribution(landedLatencies),
      },
    },
    scenario: summarizeScenario(facts, cohort, sinceMs),
  };
}

interface QueueReportOptions {
  readonly databasePath: string;
  readonly since: string;
  readonly asOfMs?: number;
}

interface ScopedQueueReport {
  readonly repositoryId: string | null;
  readonly report: QueueReport;
}

export function buildQueueReport(options: QueueReportOptions): QueueReport {
  return buildQueueReports(options)[0].report;
}

// Scope discovery and every report in the window share one read-only WAL snapshot.
export function buildQueueReports(
  options: QueueReportOptions,
  repositoryIds: readonly string[] = [],
): [ScopedQueueReport, ...ScopedQueueReport[]] {
  const windowMs = parseReportDuration(options.since);
  const untilMs = options.asOfMs ?? Date.now();
  if (!Number.isSafeInteger(untilMs) || untilMs - windowMs < 0 || untilMs > 8.64e15) {
    throw new Error("queue report as-of time is invalid");
  }
  const sinceMs = untilMs - windowMs;
  const selected = [...new Set(repositoryIds)];
  const buildReports = (
    scopes: readonly string[],
    database?: Database.Database,
  ): [ScopedQueueReport, ...ScopedQueueReport[]] => {
    const build = (repositoryId: string | null): ScopedQueueReport => {
      const facts =
        repositoryId === null || database === undefined
          ? emptyFacts
          : readFacts(database, repositoryId, sinceMs, untilMs);
      return { repositoryId, report: summarizeQueueReport(facts, sinceMs, untilMs) };
    };
    const [first = null, ...rest] = scopes;
    return [build(first), ...rest.map(build)];
  };
  if (statSync(options.databasePath, { throwIfNoEntry: false }) === undefined) {
    return buildReports(selected);
  }
  const database = new Database(options.databasePath, { readonly: true, fileMustExist: true });
  try {
    database.pragma("temp_store = MEMORY");
    return database
      .transaction(() => {
        const tables = new Set(
          database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all(),
        );
        if (tables.size === 0) return buildReports(selected);
        if (requiredTables.some((table) => !tables.has(table))) {
          throw new Error("the database is not a GROM Queue ledger");
        }
        if (selected.length > 0) return buildReports(selected, database);
        const observed = reportRepositoryIds(database);
        if (observed.length > 1) {
          throw new Error(
            `The queue ledger contains multiple repositories; use --repo (IDs: ${observed.join(", ")})`,
          );
        }
        return buildReports(observed, database);
      })
      .deferred();
  } finally {
    database.close();
  }
}

export function formatQueueReportJson(report: QueueReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

function shown(value: number | null): string {
  return value === null ? notAvailable : String(value);
}

function shownMs(value: number | null): string {
  return value === null ? notAvailable : `${String(value)} ms`;
}

function shownDistribution(value: QueueReportDistribution): string {
  return `n=${String(value.n)}, p50 ${shownMs(value.p50)}, p95 ${shownMs(value.p95)}`;
}

function shownRatio(value: QueueReportRatio): string {
  return `${String(value.numerator)}/${String(value.denominator)} = ${shown(value.value)}`;
}

function shownCounts(counts: readonly QueueReportCount[]): string {
  if (counts.length === 0) return "none";
  return counts.map(({ key, count }) => `${key} ${String(count)}`).join(", ");
}

function shownBand(band: { readonly min: number | null; readonly max: number | null }): string {
  return `[${shown(band.min)}, ${shown(band.max)}]`;
}

export function formatQueueReportText(report: QueueReport): string {
  const { coverage, pull_requests: prs, assembly, ci, latency } = report.observed;
  const { assumption_set: assumptions, ...scenario } = report.scenario;
  const polls = coverage.poll_cycles;
  const lines = [
    `GROM Queue report (${report.schema_version})`,
    `Window: [${report.window.since}, ${report.window.until}) UTC, as of ${report.as_of}`,
    "",
    "Observed",
    "  Coverage",
    `    Poll cycles: ${String(polls.total)} (${String(polls.complete)} complete, ${String(polls.partial)} partial, ${String(polls.unfinished)} unfinished)`,
    `    Poll outcomes: ${shownCounts(polls.outcomes)}`,
    `    Longest poll gap: ${shownMs(coverage.longest_poll_gap_ms)}`,
    `    Last full reconcile: ${coverage.last_full_reconcile_at ?? "none"}`,
    `    CI attempts: ${String(coverage.ci_attempts.attributable)} attributable, ${String(coverage.ci_attempts.unattributed)} unattributed`,
    "  Pull requests",
    `    Observed: ${String(prs.observed)}`,
    `    Eligible episodes: ${String(prs.eligible_episodes)} (${String(prs.carry_in)} carry-in, ${String(prs.right_censored)} right-censored)`,
    `    Real merges: ${String(prs.merges.total)} (squash vs. merge commit: ${notAvailable}, parentage not recorded)`,
    "  Local ORT assembly",
    `    Batches: ${String(assembly.batches)}; scenarios: ${shownCounts(assembly.by_scenario)}; lanes: ${shownCounts(assembly.by_lane)}`,
    ...assembly.by_member_count.map(
      (group) =>
        `    ${String(group.member_count)} members: ${String(group.batches)} batches, ${String(group.clean)} clean, ${String(group.conflicts)} conflicts, ${String(group.technical_errors)} technical errors`,
    ),
    `    Average members: ${shown(assembly.avg_member_count)}`,
    `    Outcomes: ${String(assembly.clean)} clean, ${String(assembly.conflicts)} conflicts, ${String(assembly.technical_errors)} technical errors, ${String(assembly.pending)} pending`,
    `    Conflict rate (conflicts / (clean + conflicts)): ${shownRatio(assembly.conflict_rate)}`,
    `    ORT duration per batch attempt: ${shownDistribution(assembly.ort_duration_ms)}`,
    "  Actual CI",
    `    Attempts: ${String(ci.attempts)} (${String(ci.completed)} completed, ${String(ci.running)} running, ${String(ci.failed)} failed); unkeyed checks: ${String(ci.unkeyed_checks)}`,
    `    Reruns: ${String(ci.same_head_reruns)} same head, ${String(ci.rebase_triggered_reruns)} consistent with rebase or sync`,
    `    Wall-clock occupancy (union of intervals): ${shownMs(ci.occupancy_ms)}`,
    `    Attempt duration: ${shownDistribution(ci.attempt_duration_ms)}`,
    `    Individual failure rate: ${shownRatio(ci.individual_failure_rate)}`,
    `    Speculative CI failure rate: ${shownRatio(ci.speculative_ci_failure_rate)}`,
    `    Singleton confirmations: ${String(ci.speculative_flakes)} flakes, ${String(ci.speculative_confirmed_failures)} confirmed failures`,
    "  Eligible-to-landed latency",
    `    Cohort: ${String(latency.cohort_size)} (${String(latency.landed)} landed, ${String(latency.exited_without_landing)} exited, ${String(latency.right_censored)} right-censored)`,
    `    Latency: ${shownDistribution(latency.eligible_to_landed_ms)}`,
    "",
    `Scenario (assumption set ${assumptions.name}; calibrated before the window)`,
    `  Best-case packing: ${assumptions.best_case.packing}`,
    `  Worst-case packing: ${assumptions.worst_case.packing}`,
    `  Worst case: p_speculative_fail ${shown(assumptions.worst_case.p_speculative_fail)}, ORT conflict rate ${shown(assumptions.worst_case.ort_conflict_rate)}, ${String(assumptions.bisection_extra_runs)} bisection runs per failed batch`,
    `  Eligible episodes: ${String(scenario.eligible_episodes)}; minutes per CI run: ${shown(scenario.ci_minutes_per_run)}`,
    `  CI runs: B=1 ${String(scenario.ci_runs.b1)}; B=3 best ${String(scenario.ci_runs.b3_best_case)}, worst ${shown(scenario.ci_runs.b3_worst_case)}`,
    `  CI runs avoided: ${shownBand(scenario.ci_runs_avoided)}`,
    `  CI minutes saved: ${shownBand(scenario.ci_minutes_saved)}`,
  ];
  return `${lines.join("\n")}\n`;
}
