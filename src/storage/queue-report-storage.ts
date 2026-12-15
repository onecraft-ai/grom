import { statSync } from "node:fs";
import Database from "better-sqlite3";
import type {
  QueueAssemblyStep,
  QueueBatchState,
  QueueEntityType,
  QueueEventKind,
  QueueItemState,
  QueueReason,
} from "../queue-state-machine.js";
import { parseReportDuration, percentile } from "./report-storage.js";

export const queueReportSchemaVersion = "grom-queue-report.v2" as const;
const notAvailable = "N/A";

const eligibleItemStates: ReadonlySet<string> = new Set<QueueItemState>(["queued", "batched"]);
const landedItemState: QueueItemState = "landed";
const itemEntityType: QueueEntityType = "item";
const batchEntityType: QueueEntityType = "batch";
const prObservedKind: QueueEventKind = "pr_observed";
const prClosedKind: QueueEventKind = "pr_closed";
const flakeConfirmedKind: QueueEventKind = "batch_flake_confirmed";
const evictedItemState: QueueItemState = "evicted";
const confirmedFailureReason: QueueReason = "singleton_failure_confirmed";
const cleanOrtState: QueueBatchState = "built";
const conflictOrtState: QueueBatchState = "conflicted";
const technicalErrorOrtState: QueueBatchState = "technical_error";
const requiredTables = [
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
  readonly mergedAtMs: number | null;
  readonly observedAtMs: number;
}

interface ItemTransitionRow {
  readonly entityId: string;
  readonly repositoryId: string;
  readonly prNumber: number;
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

// Raw rows of one snapshot, every one of them recorded before the as-of instant.
interface QueueReportFacts {
  readonly pollCycles: readonly PollCycleRow[];
  readonly prObservations: readonly PrObservationRow[];
  readonly itemTransitions: readonly ItemTransitionRow[];
  readonly batches: readonly BatchRow[];
  readonly speculativeFlakes: number;
  readonly confirmedFailures: number;
}

const emptyFacts: QueueReportFacts = {
  speculativeFlakes: 0,
  confirmedFailures: 0,
  pollCycles: [],
  prObservations: [],
  itemTransitions: [],
  batches: [],
};

function readFacts(
  database: Database.Database,
  repositoryId: string,
  sinceMs: number,
  untilMs: number,
): QueueReportFacts {
  return {
    pollCycles: database
      .prepare(`SELECT repository_id AS repositoryId, target_ref AS targetRef,
          started_at_ms AS startedAtMs, finished_at_ms AS finishedAtMs, outcome, partial
        FROM poll_cycles WHERE repository_id = ? AND started_at_ms >= ? AND started_at_ms < ?
        ORDER BY repository_id, target_ref, started_at_ms, id`)
      .all(repositoryId, sinceMs, untilMs) as PollCycleRow[],
    prObservations: database
      .prepare(`SELECT repository_id AS repositoryId, pr_number AS prNumber,
          merged_at_ms AS mergedAtMs, observed_at_ms AS observedAtMs
        FROM pr_snapshots WHERE repository_id = ? AND observed_at_ms < ?
          AND (observed_at_ms >= ? OR merged_at_ms IS NOT NULL)
        UNION ALL
        SELECT repository_id, json_extract(payload_json, '$.prNumber'),
          json_extract(payload_json, '$.mergedAtMs'), observed_at_ms
        FROM queue_events WHERE repository_id = ? AND observed_at_ms < ?
          AND (kind = ? OR (kind = ? AND observed_at_ms >= ?))`)
      .all(
        repositoryId,
        untilMs,
        sinceMs,
        repositoryId,
        untilMs,
        prClosedKind,
        prObservedKind,
        sinceMs,
      ) as PrObservationRow[],
    itemTransitions: database
      .prepare(`SELECT transition.entity_id AS entityId, item.repository_id AS repositoryId,
          item.pr_number AS prNumber, transition.from_state AS fromState,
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
          startMs: start.atMs,
          endMs: transition.atMs,
          mergedAtMs: landingTime(transition),
        });
      }
    }
  }
  for (const start of open.values()) {
    episodes.push({
      startMs: start.atMs,
      endMs: null,
      mergedAtMs: null,
    });
  }
  return episodes;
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

  const mergeTimes = new Map<string, number>();
  for (const transition of facts.itemTransitions) {
    const atMs = landingTime(transition);
    if (atMs !== null) mergeTimes.set(joinKey(transition.repositoryId, transition.prNumber), atMs);
  }
  // Prefer GitHub's merge timestamp when both the queue and GitHub observed the same landing.
  const observedPrs = new Set<string>();
  for (const row of facts.prObservations) {
    if (inWindow(row.observedAtMs)) observedPrs.add(joinKey(row.repositoryId, row.prNumber));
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

export function formatQueueReportText(report: QueueReport): string {
  const { coverage, pull_requests: prs, assembly, ci, latency } = report.observed;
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
    "  Pull requests",
    `    Observed: ${String(prs.observed)}`,
    `    Eligible episodes: ${String(prs.eligible_episodes)} (${String(prs.carry_in)} carry-in, ${String(prs.right_censored)} right-censored)`,
    `    Observed merges: ${String(prs.merges.total)} (squash vs. merge commit: ${notAvailable}, parentage not recorded)`,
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
    "  Queue CI",
    `    Speculative CI failure rate: ${shownRatio(ci.speculative_ci_failure_rate)}`,
    `    Singleton confirmations: ${String(ci.speculative_flakes)} flakes, ${String(ci.speculative_confirmed_failures)} confirmed failures`,
    "  Eligible-to-landed latency",
    `    Cohort: ${String(latency.cohort_size)} (${String(latency.landed)} landed, ${String(latency.exited_without_landing)} exited, ${String(latency.right_censored)} right-censored)`,
    `    Latency: ${shownDistribution(latency.eligible_to_landed_ms)}`,
  ];
  return `${lines.join("\n")}\n`;
}
