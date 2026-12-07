import { statSync } from "node:fs";
import Database from "better-sqlite3";
import type { GitHubRestApi } from "../github-publication.js";
import { cacheHitRatio } from "../engines/contract.js";
import type { RepositoryRegistration } from "../repository-registry.js";

export const reportSchemaVersion = "grom-report.v1" as const;

export function parseReportDuration(value: string): number {
  const match = /^([1-9][0-9]*)(h|d)$/.exec(value);
  if (match === null) throw new Error("report duration must use <number>h or <number>d");
  const amount = Number(match[1]);
  const durationMs = amount * (match[2] === "h" ? 60 * 60_000 : 24 * 60 * 60_000);
  if (
    !Number.isSafeInteger(durationMs) ||
    durationMs < 60 * 60_000 ||
    durationMs > 90 * 24 * 60 * 60_000
  ) {
    throw new Error("report duration must be from 1h to 90d");
  }
  return durationMs;
}

type Count = { readonly key: string; readonly count: number };
type Latency = {
  readonly count: number;
  readonly p50: number | null;
  readonly p95: number | null;
  readonly max: number | null;
};

export interface GromReport {
  readonly schema_version: typeof reportSchemaVersion;
  readonly generated_at: string;
  readonly window: { readonly since: string; readonly until: string; readonly duration_ms: number };
  readonly deliveries: {
    readonly total: number;
    readonly dispositions: readonly Count[];
    readonly ignored_reasons: readonly Count[];
    readonly github_actions: readonly Count[];
  };
  readonly runs: {
    readonly total: number;
    readonly active: number;
    readonly outcomes: readonly {
      readonly workflow: string;
      readonly state: string;
      readonly outcome: string;
      readonly count: number;
    }[];
  };
  readonly latency_ms: { readonly delivery_to_completion: Latency; readonly model: Latency };
  readonly usage: {
    readonly invocations: number;
    readonly total_weighted_tokens: number;
    readonly average_weighted_tokens: number | null;
    readonly p95_weighted_tokens: number | null;
    readonly total_tool_calls: number;
  };
  readonly provider_usage: readonly {
    readonly provider: "codex" | "claude";
    readonly invocations: number;
    readonly fallback_invocations: number;
    readonly model_effort: readonly Count[];
    readonly routing_weights: { readonly codex: number | null; readonly claude: number | null };
    readonly weighted_tokens: number;
    readonly uncached_input_tokens: number | null;
    readonly cache_read_input_tokens: number | null;
    readonly cache_write_input_tokens: number | null;
    readonly output_tokens: number | null;
    readonly reasoning_tokens: number | null;
    readonly cache_ratio: number | null;
    readonly ttft_ms: Latency;
    readonly provider_duration_ms: Latency;
    readonly wall_duration_ms: Latency;
    readonly quota_before_percent: number | null;
    readonly quota_after_percent: number | null;
    readonly quota_delta_percent: number | null;
  }[];
  readonly findings: {
    readonly total: number;
    readonly inline: number;
    readonly severity: readonly Count[];
    readonly category: readonly Count[];
    readonly evidence: readonly Count[];
    readonly lifecycle: readonly Count[];
  };
  readonly publications: {
    readonly total: number;
    readonly success: number;
    readonly failure: number;
    readonly attempts: number;
    readonly authority_failures: number;
    readonly artifacts: readonly {
      readonly kind: string;
      readonly github_artifact_id: string | null;
      readonly run_id: string;
      readonly subject_number: number;
      readonly exact_head: string;
      readonly state: string;
    }[];
  };
  readonly feedback: {
    readonly status: "not_refreshed" | "available" | "unavailable";
    readonly useful: number;
    readonly false_positive: number;
    readonly unclear: number;
    readonly unclassified: number;
    readonly reason?: string;
  };
  readonly warnings: readonly {
    readonly code: string;
    readonly count?: number;
    readonly bytes?: number;
  }[];
  readonly efficiency: {
    readonly instance: string;
    readonly deliveries: number;
    readonly batches: number;
    readonly invocations: number;
    readonly deliveries_per_invocation: number | null;
    readonly avoided_invocations: readonly Count[];
  };
  readonly phase_latency_ms: {
    readonly debounce: Latency;
    readonly queue: Latency;
    readonly context: Latency;
    readonly model: Latency;
    readonly validation: Latency;
    readonly publication: Latency;
    readonly total: Latency;
  };
  readonly quota: {
    readonly observations: number;
    readonly visibility: readonly Count[];
    readonly provider_limit_reached: number;
    readonly fallback_reasons: readonly Count[];
  };
  readonly failure_notices: {
    readonly events: {
      readonly planned: number;
      readonly fresh_plans: number;
      readonly activated: number;
      readonly resolved: number;
      readonly publish_failed: number;
    };
    readonly current: {
      readonly planned: number;
      readonly open: number;
      readonly resolved: number;
      readonly publish_failed: number;
      readonly subjects: number;
      readonly mutation_attempts: number;
      readonly as_of: string;
    };
  };
  readonly usage_accounting: {
    readonly productive_weighted_tokens: number;
    readonly measured_unpublished_weighted_tokens: number;
    readonly measured_cancelled_weighted_tokens: number;
    readonly cancelled_unknown: number;
  };
  readonly lifecycle: readonly {
    readonly event: string;
    readonly action: string;
    readonly reason: string;
    readonly count: number;
  }[];
  readonly breakdown: readonly {
    readonly instance: string;
    readonly repository_id: string;
    readonly workflow: string;
    readonly runs: number;
    readonly invocations: number;
    readonly weighted_tokens: number;
  }[];
}

type SqlCount = { readonly key: string | null; readonly count: number };

function counts(database: Database.Database, sql: string, ...parameters: unknown[]): Count[] {
  return (database.prepare(sql).all(...parameters) as SqlCount[]).map(({ key, count }) => ({
    key: key ?? "none",
    count,
  }));
}

export function percentile(values: readonly number[], percentage: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.ceil(percentage * sorted.length) - 1] ?? null;
}

function latency(values: readonly number[]): Latency {
  return {
    count: values.length,
    p50: percentile(values, 0.5),
    p95: percentile(values, 0.95),
    max: values.length === 0 ? null : Math.max(...values),
  };
}

function nonNegativeInteger(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function usage(value: string | null): { weightedTokens: number; toolCalls: number } {
  if (value === null) return { weightedTokens: 0, toolCalls: 0 };
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    return {
      weightedTokens: nonNegativeInteger(parsed.weightedTokens),
      toolCalls: nonNegativeInteger(parsed.toolCalls),
    };
  } catch {
    return { weightedTokens: 0, toolCalls: 0 };
  }
}

function optionalUsageValue(value: string | null, key: string): number | null {
  if (value === null) return null;
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    const candidate = parsed[key];
    return typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate >= 0
      ? candidate
      : null;
  } catch {
    return null;
  }
}

function sanitizedReason(error: unknown): string {
  const name =
    error instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(error.name) ? error.name : "Error";
  return name;
}

function pathSegment(value: string): string {
  return encodeURIComponent(value);
}

async function refreshFeedback(options: {
  readonly database: Database.Database;
  readonly sinceMs: number;
  readonly api: GitHubRestApi;
  readonly repositories: readonly RepositoryRegistration[];
}): Promise<GromReport["feedback"]> {
  const registrations = new Map(options.repositories.map((item) => [item.repositoryId, item]));
  const artifacts = options.database
    .prepare(`SELECT artifact.repository_id AS repositoryId, artifact.comment_id AS commentId
      FROM finding_inline_artifacts AS artifact
      WHERE artifact.state = 'active' AND artifact.updated_at_ms >= ?
      ORDER BY artifact.repository_id, artifact.comment_id`)
    .all(options.sinceMs) as Array<{ repositoryId: string; commentId: string }>;
  const totals = { useful: 0, false_positive: 0, unclear: 0, unclassified: 0 };
  for (const artifact of artifacts) {
    const repository = registrations.get(artifact.repositoryId);
    if (repository === undefined) throw new Error("FeedbackRepositoryUnavailable");
    const response = (await options.api.request(
      "GET",
      `/repos/${pathSegment(repository.owner)}/${pathSegment(repository.name)}/pulls/comments/${pathSegment(artifact.commentId)}`,
    )) as { reactions?: Record<string, unknown> };
    const reactions = response.reactions ?? {};
    totals.useful += nonNegativeInteger(reactions["+1"]);
    totals.false_positive += nonNegativeInteger(reactions["-1"]);
    totals.unclear += nonNegativeInteger(reactions.confused);
    for (const [name, value] of Object.entries(reactions)) {
      if (!["+1", "-1", "confused", "url", "total_count"].includes(name)) {
        totals.unclassified += nonNegativeInteger(value);
      }
    }
  }
  return { status: "available", ...totals };
}

function ratio4(value: number | null): number | null {
  return value === null ? null : Number(value.toFixed(4));
}

export async function buildReport(options: {
  readonly databasePath: string;
  readonly sinceMs: number;
  readonly nowMs?: number;
  readonly feedbackApi?: GitHubRestApi;
  readonly repositories?: readonly RepositoryRegistration[];
  readonly instanceId?: string;
}): Promise<GromReport> {
  const nowMs = options.nowMs ?? Date.now();
  if (!Number.isSafeInteger(options.sinceMs) || options.sinceMs < 0 || options.sinceMs >= nowMs) {
    throw new Error("report since timestamp is invalid");
  }
  const database = new Database(options.databasePath, { readonly: true, fileMustExist: true });
  try {
    // Every block below must describe one instant: separate reads let a concurrent write land in
    // some aggregates and not others, producing an internally impossible report.
    database.exec("BEGIN DEFERRED");
    const deliveryToCompletion = (
      database
        .prepare(`SELECT run.completed_at_ms - delivery.received_at_ms AS value
          FROM runs AS run JOIN deliveries AS delivery ON delivery.id = run.delivery_id
          WHERE run.created_at_ms >= ? AND run.completed_at_ms IS NOT NULL`)
        .all(options.sinceMs) as Array<{ value: number }>
    ).map(({ value }) => value);
    const modelDurations = (
      database
        .prepare(`SELECT finished_at_ms - reserved_at_ms AS value FROM model_invocations
          WHERE reserved_at_ms >= ? AND finished_at_ms IS NOT NULL`)
        .all(options.sinceMs) as Array<{ value: number }>
    ).map(({ value }) => value);
    const usageRows = database
      .prepare(`SELECT usage_json AS usageJson FROM model_invocations
        WHERE reserved_at_ms >= ? AND state = 'completed' ORDER BY reserved_at_ms`)
      .all(options.sinceMs) as Array<{ usageJson: string | null }>;
    const usageValues = usageRows.map(({ usageJson }) => usage(usageJson));
    const tokens = usageValues.map(({ weightedTokens }) => weightedTokens);
    const providerRows = database
      .prepare(`SELECT provider, model, effort, invocation_role AS invocationRole,
        usage_json AS usageJson, ttft_ms AS ttftMs,
        provider_duration_ms AS providerDurationMs, wall_duration_ms AS wallDurationMs
        FROM model_invocations WHERE reserved_at_ms >= ? ORDER BY reserved_at_ms`)
      .all(options.sinceMs) as Array<{
      provider: "codex" | "claude";
      model: string | null;
      effort: string | null;
      invocationRole: "primary" | "fallback";
      usageJson: string | null;
      ttftMs: number | null;
      providerDurationMs: number | null;
      wallDurationMs: number | null;
    }>;
    const quotaRows = database
      .prepare(`SELECT provider, phase, used_percent AS usedPercent
        FROM quota_observations WHERE observed_at_ms >= ?
          AND visibility = 'readable' AND used_percent IS NOT NULL
        ORDER BY observed_at_ms`)
      .all(options.sinceMs) as Array<{
      provider: "codex" | "claude";
      phase: "before" | "after";
      usedPercent: number;
    }>;
    const assignmentWeights = database
      .prepare(`SELECT provider, codex_weight AS codexWeight, claude_weight AS claudeWeight
        FROM engine_provider_assignments WHERE assigned_at_ms >= ? ORDER BY assigned_at_ms`)
      .all(options.sinceMs) as Array<{
      provider: "codex" | "claude";
      codexWeight: number | null;
      claudeWeight: number | null;
    }>;
    const providerUsage = (["codex", "claude"] as const)
      .map((provider) => {
        const rows = providerRows.filter((row) => row.provider === provider);
        if (rows.length === 0) return null;
        const sumOptional = (key: string): number | null => {
          const values = rows.map((row) => optionalUsageValue(row.usageJson, key));
          return values.some((value) => value === null)
            ? null
            : (values as number[]).reduce((sum, value) => sum + value, 0);
        };
        const uncached = sumOptional("uncachedInputTokens");
        const cacheWrite = sumOptional("cacheWriteInputTokens");
        const cacheRead = sumOptional("cacheReadInputTokens");
        const before =
          quotaRows.filter((row) => row.provider === provider && row.phase === "before").at(-1)
            ?.usedPercent ?? null;
        const after =
          quotaRows.filter((row) => row.provider === provider && row.phase === "after").at(-1)
            ?.usedPercent ?? null;
        const modelEffort = new Map<string, number>();
        for (const row of rows) {
          const key = `${row.model ?? "unavailable"}/${row.effort ?? "unavailable"}`;
          modelEffort.set(key, (modelEffort.get(key) ?? 0) + 1);
        }
        const weights = assignmentWeights.filter((row) => row.provider === provider).at(-1);
        return {
          provider,
          invocations: rows.length,
          fallback_invocations: rows.filter((row) => row.invocationRole === "fallback").length,
          model_effort: [...modelEffort.entries()]
            .map(([key, count]) => ({ key, count }))
            .sort((left, right) => left.key.localeCompare(right.key)),
          routing_weights: {
            codex: weights?.codexWeight ?? null,
            claude: weights?.claudeWeight ?? null,
          },
          weighted_tokens: rows.reduce((sum, row) => sum + usage(row.usageJson).weightedTokens, 0),
          uncached_input_tokens: uncached,
          cache_read_input_tokens: cacheRead,
          cache_write_input_tokens: cacheWrite,
          output_tokens: sumOptional("outputTokens"),
          reasoning_tokens: sumOptional("reasoningTokens"),
          cache_ratio: ratio4(cacheHitRatio(provider, uncached, cacheRead, cacheWrite)),
          ttft_ms: latency(rows.flatMap((row) => (row.ttftMs === null ? [] : [row.ttftMs]))),
          provider_duration_ms: latency(
            rows.flatMap((row) =>
              row.providerDurationMs === null ? [] : [row.providerDurationMs],
            ),
          ),
          wall_duration_ms: latency(
            rows.flatMap((row) => (row.wallDurationMs === null ? [] : [row.wallDurationMs])),
          ),
          quota_before_percent: before,
          quota_after_percent: after,
          quota_delta_percent:
            before === null || after === null ? null : Number((after - before).toFixed(4)),
        };
      })
      .filter((row): row is NonNullable<typeof row> => row !== null);
    const instanceId = options.instanceId ?? "default";
    const batchCount = Number(
      database
        .prepare("SELECT COUNT(*) FROM admission_batches WHERE first_receipt_at_ms >= ?")
        .pluck()
        .get(options.sinceMs),
    );
    const invocationCount = Number(
      database
        .prepare("SELECT COUNT(*) FROM model_invocations WHERE reserved_at_ms >= ?")
        .pluck()
        .get(options.sinceMs),
    );
    const debounceDurations = (
      database
        .prepare(`SELECT min(quiet_deadline_at_ms, hard_deadline_at_ms) - first_receipt_at_ms AS value
          FROM admission_batches WHERE first_receipt_at_ms >= ?`)
        .all(options.sinceMs) as Array<{ value: number }>
    ).map(({ value }) => Math.max(0, value));
    const queueDurations = (
      database
        .prepare(`SELECT run.created_at_ms - delivery.received_at_ms AS value
          FROM runs AS run JOIN deliveries AS delivery ON delivery.id = run.delivery_id
          WHERE run.created_at_ms >= ?`)
        .all(options.sinceMs) as Array<{ value: number }>
    ).map(({ value }) => Math.max(0, value));
    const phaseDurations = (phase: string): number[] =>
      (
        database
          .prepare(`SELECT duration_ms AS value FROM admission_events
            WHERE occurred_at_ms >= ? AND phase = ? AND duration_ms IS NOT NULL`)
          .all(options.sinceMs, phase) as Array<{ value: number }>
      ).map(({ value }) => value);
    const invocationUsage = database
      .prepare(`SELECT invocation.state, invocation.usage_status AS usageStatus,
        invocation.usage_json AS usageJson, run.state AS runState,
        EXISTS (
          SELECT 1 FROM publication_outbox AS outbox
          WHERE outbox.run_id = invocation.run_id AND outbox.state = 'delivered'
        ) AS published
        FROM model_invocations AS invocation
        LEFT JOIN runs AS run ON run.id = invocation.run_id
        WHERE invocation.reserved_at_ms >= ?`)
      .all(options.sinceMs) as Array<{
      state: string;
      usageStatus: string;
      usageJson: string | null;
      runState: string | null;
      published: number;
    }>;
    const usageAccounting = invocationUsage.reduce(
      (result, row) => {
        const weightedTokens = usage(row.usageJson).weightedTokens;
        if (row.state === "cancelled" && row.usageStatus !== "measured") {
          result.cancelledUnknown += 1;
        } else if (row.state === "cancelled") {
          result.measuredCancelled += weightedTokens;
        } else if (row.published === 1 && row.runState === "completed") {
          result.productive += weightedTokens;
        } else if (row.usageStatus === "measured") {
          result.measuredUnpublished += weightedTokens;
        }
        return result;
      },
      { productive: 0, measuredUnpublished: 0, measuredCancelled: 0, cancelledUnknown: 0 },
    );
    const avoidedInvocations = counts(
      database,
      `SELECT key, SUM(count) AS count FROM (
        SELECT CASE
          WHEN disposition = 'duplicate' THEN 'duplicate'
          WHEN disposition = 'coalesced' THEN 'coalesced'
          WHEN disposition = 'ignored' AND reason_code LIKE '%quota%' THEN 'quota_blocked'
          WHEN disposition = 'ignored' AND reason_code LIKE 'filter:%' THEN 'filtered'
          WHEN disposition = 'ignored' THEN 'ineligible'
          ELSE NULL END AS key, COUNT(*) AS count
        FROM deliveries WHERE received_at_ms >= ? GROUP BY key
        UNION ALL
        SELECT 'manual_joined' AS key, COUNT(*) AS count FROM admission_events
        WHERE occurred_at_ms >= ? AND event = 'manual.joined_active'
      ) WHERE key IS NOT NULL GROUP BY key ORDER BY key`,
      options.sinceMs,
      options.sinceMs,
    );
    const active = Number(
      database
        .prepare(`SELECT COUNT(*) FROM runs WHERE created_at_ms >= ? AND completed_at_ms IS NULL`)
        .pluck()
        .get(options.sinceMs),
    );
    const unreadableQuota = Number(
      database
        .prepare(`SELECT COUNT(*) FROM quota_observations
          WHERE observed_at_ms >= ? AND visibility = 'unreadable'`)
        .pluck()
        .get(options.sinceMs),
    );
    const completedTriage = Number(
      database
        .prepare(`SELECT COUNT(*) FROM runs WHERE created_at_ms >= ?
          AND workflow = 'issue_triage' AND state = 'completed'`)
        .pluck()
        .get(options.sinceMs),
    );
    // One statement bounded by the declared window: a concurrent write must not land in some
    // counters and not others, nor after window.until.
    const noticeEvents = database
      .prepare(`SELECT
        COALESCE(SUM(event = 'planned'), 0) AS planned,
        COALESCE(SUM(CASE WHEN event = 'planned' THEN mutation_attempts ELSE 0 END), 0) AS fresh_plans,
        COALESCE(SUM(event = 'active'), 0) AS activated,
        COALESCE(SUM(event = 'resolved'), 0) AS resolved,
        COALESCE(SUM(event = 'publish_failed'), 0) AS publish_failed
        FROM run_status_comment_events
        WHERE occurred_at_ms >= ? AND occurred_at_ms <= ?`)
      .get(options.sinceMs, nowMs) as GromReport["failure_notices"]["events"];
    // One statement: separate counts could observe a row twice or not at all mid-transition.
    const noticeSnapshot = database
      .prepare(`SELECT
        COALESCE(SUM(state = 'planned'), 0) AS planned,
        COALESCE(SUM(state = 'active'), 0) AS open,
        COALESCE(SUM(state = 'resolved'), 0) AS resolved,
        COALESCE(SUM(state = 'publish_failed'), 0) AS publish_failed,
        COUNT(*) AS subjects,
        COALESCE(SUM(mutation_attempts), 0) AS mutation_attempts
        FROM run_status_comments WHERE status_key = 'subject'`)
      .get() as Omit<GromReport["failure_notices"]["current"], "as_of">;
    const report: GromReport = {
      schema_version: reportSchemaVersion,
      generated_at: new Date(nowMs).toISOString(),
      window: {
        since: new Date(options.sinceMs).toISOString(),
        until: new Date(nowMs).toISOString(),
        duration_ms: nowMs - options.sinceMs,
      },
      deliveries: {
        total: Number(
          database
            .prepare("SELECT COUNT(*) FROM deliveries WHERE received_at_ms >= ?")
            .pluck()
            .get(options.sinceMs),
        ),
        dispositions: counts(
          database,
          `SELECT COALESCE(disposition, admission_state) AS key, COUNT(*) AS count
          FROM deliveries WHERE received_at_ms >= ? GROUP BY key ORDER BY key`,
          options.sinceMs,
        ),
        ignored_reasons: counts(
          database,
          `SELECT reason_code AS key, COUNT(*) AS count FROM deliveries
          WHERE received_at_ms >= ? AND disposition = 'ignored' GROUP BY reason_code ORDER BY key`,
          options.sinceMs,
        ),
        github_actions: counts(
          database,
          `SELECT event_name || ':' || COALESCE(action, 'none') AS key, COUNT(*) AS count
          FROM deliveries WHERE received_at_ms >= ? GROUP BY key ORDER BY key`,
          options.sinceMs,
        ),
      },
      runs: {
        total: Number(
          database
            .prepare("SELECT COUNT(*) FROM runs WHERE created_at_ms >= ?")
            .pluck()
            .get(options.sinceMs),
        ),
        active,
        outcomes: database
          .prepare(`SELECT run.workflow, run.state,
          COALESCE(run.verdict, analysis.disposition, run.reason_code, 'none') AS outcome, COUNT(*) AS count
          FROM runs AS run LEFT JOIN issue_analysis_results AS analysis
            ON analysis.delivery_id = run.delivery_id AND analysis.run_id = run.id
          WHERE run.created_at_ms >= ?
          GROUP BY run.workflow, run.state, outcome ORDER BY run.workflow, run.state, outcome`)
          .all(options.sinceMs) as GromReport["runs"]["outcomes"],
      },
      latency_ms: {
        delivery_to_completion: latency(deliveryToCompletion),
        model: latency(modelDurations),
      },
      usage: {
        invocations: usageRows.length,
        total_weighted_tokens: tokens.reduce((sum, value) => sum + value, 0),
        average_weighted_tokens:
          tokens.length === 0
            ? null
            : Math.round(tokens.reduce((sum, value) => sum + value, 0) / tokens.length),
        p95_weighted_tokens: percentile(tokens, 0.95),
        total_tool_calls: usageValues.reduce((sum, value) => sum + value.toolCalls, 0),
      },
      provider_usage: providerUsage,
      // A finding withdrawn by its policy citation stays in findings so its location counts as seen,
      // but the reader sees it in the withdrawn-comments block: report counters count only actual findings.
      findings: {
        total: Number(
          database
            .prepare(`SELECT COUNT(*) FROM findings AS finding JOIN runs AS run ON run.id = finding.run_id
          WHERE run.created_at_ms >= ? AND finding.finding_id IS NOT NULL`)
            .pluck()
            .get(options.sinceMs),
        ),
        inline: Number(
          database
            .prepare(`SELECT COUNT(*) FROM finding_inline_artifacts AS artifact
          WHERE artifact.updated_at_ms >= ?`)
            .pluck()
            .get(options.sinceMs),
        ),
        severity: counts(
          database,
          `SELECT finding.severity AS key, COUNT(*) AS count FROM findings AS finding
          JOIN runs AS run ON run.id = finding.run_id WHERE run.created_at_ms >= ?
          AND finding.finding_id IS NOT NULL GROUP BY finding.severity ORDER BY key`,
          options.sinceMs,
        ),
        category: counts(
          database,
          `SELECT finding.category AS key, COUNT(*) AS count FROM findings AS finding
          JOIN runs AS run ON run.id = finding.run_id WHERE run.created_at_ms >= ?
          AND finding.finding_id IS NOT NULL GROUP BY finding.category ORDER BY key`,
          options.sinceMs,
        ),
        evidence: counts(
          database,
          `SELECT finding.evidence_status AS key, COUNT(*) AS count FROM findings AS finding
          JOIN runs AS run ON run.id = finding.run_id WHERE run.created_at_ms >= ?
          AND finding.finding_id IS NOT NULL GROUP BY finding.evidence_status ORDER BY key`,
          options.sinceMs,
        ),
        lifecycle: counts(
          database,
          `SELECT finding.lifecycle_status AS key, COUNT(*) AS count FROM findings AS finding
          JOIN runs AS run ON run.id = finding.run_id WHERE run.created_at_ms >= ?
          AND finding.finding_id IS NOT NULL GROUP BY finding.lifecycle_status ORDER BY key`,
          options.sinceMs,
        ),
      },
      publications: {
        total: Number(
          database
            .prepare(`SELECT COUNT(*) FROM publications AS publication JOIN runs AS run ON run.id = publication.run_id
          WHERE run.created_at_ms >= ?`)
            .pluck()
            .get(options.sinceMs),
        ),
        success: Number(
          database
            .prepare(`SELECT COUNT(*) FROM publication_outbox AS outbox JOIN runs AS run ON run.id = outbox.run_id
          WHERE run.created_at_ms >= ? AND outbox.state = 'delivered'`)
            .pluck()
            .get(options.sinceMs),
        ),
        failure: Number(
          database
            .prepare(`SELECT COUNT(*) FROM publication_outbox AS outbox JOIN runs AS run ON run.id = outbox.run_id
          WHERE run.created_at_ms >= ? AND outbox.state IN ('retryable_failed', 'terminal_failed')`)
            .pluck()
            .get(options.sinceMs),
        ),
        attempts: Number(
          database
            .prepare(`SELECT COALESCE(SUM(outbox.attempt_count), 0) FROM publication_outbox AS outbox
          JOIN runs AS run ON run.id = outbox.run_id WHERE run.created_at_ms >= ?`)
            .pluck()
            .get(options.sinceMs),
        ),
        authority_failures: Number(
          database
            .prepare(`SELECT COALESCE(SUM(outbox.authority_failure_count), 0) FROM publication_outbox AS outbox
          JOIN runs AS run ON run.id = outbox.run_id WHERE run.created_at_ms >= ?`)
            .pluck()
            .get(options.sinceMs),
        ),
        artifacts: database
          .prepare(`SELECT publication.kind, publication.github_artifact_id,
            publication.run_id, publication.subject_number,
            publication.head_sha AS exact_head, publication.state
            FROM publications AS publication JOIN runs AS run ON run.id = publication.run_id
            WHERE run.created_at_ms >= ? ORDER BY publication.run_id, publication.kind`)
          .all(options.sinceMs) as GromReport["publications"]["artifacts"],
      },
      feedback: {
        status: "not_refreshed",
        useful: 0,
        false_positive: 0,
        unclear: 0,
        unclassified: 0,
      },
      efficiency: {
        instance: instanceId,
        deliveries: Number(
          database
            .prepare("SELECT COUNT(*) FROM deliveries WHERE received_at_ms >= ?")
            .pluck()
            .get(options.sinceMs),
        ),
        batches: batchCount,
        invocations: invocationCount,
        deliveries_per_invocation:
          invocationCount === 0
            ? null
            : Number(
                (
                  Number(
                    database
                      .prepare("SELECT COUNT(*) FROM deliveries WHERE received_at_ms >= ?")
                      .pluck()
                      .get(options.sinceMs),
                  ) / invocationCount
                ).toFixed(2),
              ),
        avoided_invocations: avoidedInvocations,
      },
      phase_latency_ms: {
        debounce: latency(debounceDurations),
        queue: latency(queueDurations),
        context: latency(phaseDurations("context")),
        model: latency(modelDurations),
        validation: latency(phaseDurations("validation")),
        publication: latency(phaseDurations("publication")),
        total: latency(deliveryToCompletion),
      },
      quota: {
        observations: Number(
          database
            .prepare("SELECT COUNT(*) FROM quota_observations WHERE observed_at_ms >= ?")
            .pluck()
            .get(options.sinceMs),
        ),
        visibility: counts(
          database,
          `SELECT visibility AS key, COUNT(*) AS count FROM quota_observations
          WHERE observed_at_ms >= ? GROUP BY visibility ORDER BY visibility`,
          options.sinceMs,
        ),
        provider_limit_reached: Number(
          database
            .prepare(`SELECT COUNT(*) FROM quota_observations
              WHERE observed_at_ms >= ? AND limit_reached = 1`)
            .pluck()
            .get(options.sinceMs),
        ),
        fallback_reasons: counts(
          database,
          `SELECT reason_code AS key, COUNT(*) AS count FROM quota_observations
          WHERE observed_at_ms >= ? AND visibility = 'unreadable' AND reason_code IS NOT NULL
          GROUP BY reason_code ORDER BY reason_code`,
          options.sinceMs,
        ),
      },
      failure_notices: {
        events: noticeEvents,
        current: { ...noticeSnapshot, as_of: new Date(nowMs).toISOString() },
      },
      usage_accounting: {
        productive_weighted_tokens: usageAccounting.productive,
        measured_unpublished_weighted_tokens: usageAccounting.measuredUnpublished,
        measured_cancelled_weighted_tokens: usageAccounting.measuredCancelled,
        cancelled_unknown: usageAccounting.cancelledUnknown,
      },
      lifecycle: database
        .prepare(`SELECT event, action, COALESCE(reason_code, 'none') AS reason, COUNT(*) AS count
          FROM admission_events WHERE occurred_at_ms >= ?
          GROUP BY event, action, reason ORDER BY event, action, reason`)
        .all(options.sinceMs) as GromReport["lifecycle"],
      breakdown: (
        database
          .prepare(`SELECT run.repository_id AS repositoryId, run.workflow,
            COUNT(DISTINCT run.id) AS runs, COUNT(invocation.id) AS invocations,
            COALESCE(SUM(CASE WHEN invocation.usage_status = 'measured'
              THEN json_extract(invocation.usage_json, '$.weightedTokens') ELSE 0 END), 0) AS weightedTokens
          FROM runs AS run LEFT JOIN model_invocations AS invocation ON invocation.run_id = run.id
          WHERE run.created_at_ms >= ? GROUP BY run.repository_id, run.workflow
          ORDER BY run.repository_id, run.workflow`)
          .all(options.sinceMs) as Array<{
          repositoryId: string;
          workflow: string;
          runs: number;
          invocations: number;
          weightedTokens: number;
        }>
      ).map((row) => ({
        instance: instanceId,
        repository_id: row.repositoryId,
        workflow: row.workflow,
        runs: row.runs,
        invocations: row.invocations,
        weighted_tokens: row.weightedTokens,
      })),
      warnings: [
        ...(unreadableQuota === 0 ? [] : [{ code: "unreadable_quota", count: unreadableQuota }]),
        ...(completedTriage > 0 ? [] : [{ code: "no_live_triage_sample", count: 0 }]),
        ...(active === 0 ? [] : [{ code: "active_censored_runs", count: active }]),
        { code: "sqlite_size", bytes: statSync(options.databasePath).size },
      ],
    };
    database.exec("COMMIT");
    if (options.feedbackApi !== undefined) {
      try {
        return {
          ...report,
          feedback: await refreshFeedback({
            database,
            sinceMs: options.sinceMs,
            api: options.feedbackApi,
            repositories: options.repositories ?? [],
          }),
        };
      } catch (error) {
        return {
          ...report,
          feedback: {
            status: "unavailable",
            useful: 0,
            false_positive: 0,
            unclear: 0,
            unclassified: 0,
            reason: sanitizedReason(error),
          },
        };
      }
    }
    return report;
  } finally {
    database.close();
  }
}

function metric(value: Latency): string {
  return value.count === 0
    ? "no data"
    : `${value.count}: p50 ${String(value.p50)} ms, p95 ${String(value.p95)} ms, max ${String(value.max)} ms`;
}

export function renderReportMarkdown(report: GromReport): string {
  return [
    "# GROM report",
    "",
    `Window: ${report.window.since} - ${report.window.until}`,
    "",
    `- Deliveries: ${String(report.deliveries.total)}`,
    `- Runs: ${String(report.runs.total)} (${String(report.runs.active)} active/censored)`,
    `- Delivery-to-completion: ${metric(report.latency_ms.delivery_to_completion)}`,
    `- Model latency: ${metric(report.latency_ms.model)}`,
    `- Phase latency: debounce ${metric(report.phase_latency_ms.debounce)}; queue ${metric(report.phase_latency_ms.queue)}; context ${metric(report.phase_latency_ms.context)}; validation ${metric(report.phase_latency_ms.validation)}; publication ${metric(report.phase_latency_ms.publication)}`,
    `- Usage: ${String(report.usage.total_weighted_tokens)} weighted tokens, ${String(report.usage.total_tool_calls)} tool calls`,
    ...report.provider_usage.map(
      (provider) =>
        `- Provider ${provider.provider}: ${String(provider.invocations)} invocations, ${String(provider.weighted_tokens)} provider-weighted tokens, cache ${provider.cache_ratio === null ? "unavailable" : String(provider.cache_ratio)}, quota delta ${provider.quota_delta_percent === null ? "unavailable" : String(provider.quota_delta_percent)}`,
    ),
    `- Compression: ${String(report.efficiency.deliveries)} deliveries / ${String(report.efficiency.batches)} batches / ${String(report.efficiency.invocations)} invocations`,
    `- Productive/waste: ${String(report.usage_accounting.productive_weighted_tokens)} productive, ${String(report.usage_accounting.measured_unpublished_weighted_tokens + report.usage_accounting.measured_cancelled_weighted_tokens)} measured unpublished/cancelled`,
    `- Findings: ${String(report.findings.total)} total, ${String(report.findings.inline)} inline`,
    `- Publications: ${String(report.publications.success)} success, ${String(report.publications.failure)} failure, ${String(report.publications.authority_failures)} authority failures`,
    ...report.publications.artifacts.map(
      (artifact) =>
        `  - ${artifact.kind}: ${artifact.github_artifact_id ?? "not published"} (${artifact.state}, ${artifact.run_id})`,
    ),
    `- Feedback: ${report.feedback.status}; 👍 ${String(report.feedback.useful)}, 👎 ${String(report.feedback.false_positive)}, 😕 ${String(report.feedback.unclear)}`,
    `- Quota: ${String(report.quota.observations)} observations, ${String(report.quota.provider_limit_reached)} provider limits; visibility ${report.quota.visibility.map(({ key, count }) => `${key}:${String(count)}`).join(", ") || "none"}`,
    `- Failure notice events: ${String(report.failure_notices.events.planned)} planned, ${String(report.failure_notices.events.activated)} activated, ${String(report.failure_notices.events.resolved)} resolved, ${String(report.failure_notices.events.publish_failed)} publish failed, ${String(report.failure_notices.events.fresh_plans)} fresh plans`,
    `- Failure notices on ${report.failure_notices.current.as_of}: ${String(report.failure_notices.current.open)} open, ${String(report.failure_notices.current.planned)} planned, ${String(report.failure_notices.current.resolved)} resolved, ${String(report.failure_notices.current.publish_failed)} publish failed of ${String(report.failure_notices.current.subjects)} subjects, ${String(report.failure_notices.current.mutation_attempts)} mutation attempts`,
    "",
    "## Data quality",
    "",
    ...(report.warnings.length === 0
      ? ["- No warnings"]
      : report.warnings.map(
          (warning) =>
            `- ${warning.code}${warning.count === undefined ? "" : `: ${String(warning.count)}`}${warning.bytes === undefined ? "" : `: ${String(warning.bytes)} bytes`}`,
        )),
  ].join("\n");
}
