import type { QueueReadinessInput } from "./queue-policy.js";
import { isQueueInfraFailureReason, type QueueInfraFailureReason } from "./queue-state-machine.js";

type QueueCiConclusion =
  | QueueReadinessInput["checks"][number]["conclusion"]
  | QueueInfraFailureReason
  | "unstable"
  | "action_required";

export interface QueueCiObservation {
  readonly sha: string;
  readonly complete: boolean;
  // Latest check runs on this SHA, with App IDs verified by the observer.
  readonly checks: readonly {
    readonly name: string;
    readonly appId: number;
    readonly conclusion: QueueCiConclusion;
    readonly completedAtMs?: number | null;
  }[];
}

export type QueueCiGateResult =
  | { readonly status: "passed" }
  | {
      readonly status: "pending";
      readonly reason: "check_never_reported" | "required_check_pending" | "coverage_partial";
    }
  | { readonly status: "checks_missing"; readonly reason: "check_never_reported" }
  | { readonly status: "failed"; readonly reason: "required_check_failed" }
  | { readonly status: "infra_failure"; readonly reason: QueueInfraFailureReason }
  | {
      readonly status: "inconclusive";
      readonly reason:
        | "required_checks_unreadable"
        | "no_required_checks"
        | "coverage_partial"
        | "ambiguous_check_result"
        | "candidate_sha_mismatch";
    };

const defaultMaxWaitMs = 60 * 60_000;

export function evaluateQueueCiGate(input: {
  readonly candidateSha: string;
  // The target branch policy maps ruleset context and integration_id to name and appId.
  readonly requiredChecks: QueueReadinessInput["requiredChecks"];
  readonly observation: QueueCiObservation;
  readonly nowMs: number;
  readonly missingDeadlineMs: number;
  readonly siblingGraceMs?: number;
  readonly startedAtMs?: number;
  readonly maxWaitMs?: number;
}): QueueCiGateResult {
  const { candidateSha, requiredChecks, observation, nowMs, missingDeadlineMs } = input;
  const maxWaitMs = input.maxWaitMs ?? defaultMaxWaitMs;
  if (!Number.isSafeInteger(maxWaitMs) || maxWaitMs < 0) {
    throw new RangeError("Queue CI wait must be a non-negative finite duration");
  }
  const siblingGraceMs = input.siblingGraceMs ?? 0;
  if (!Number.isSafeInteger(siblingGraceMs) || siblingGraceMs < 0) {
    throw new RangeError("Queue CI sibling grace must be a non-negative finite duration");
  }
  const startedAtMs = input.startedAtMs ?? missingDeadlineMs;
  if (observation.sha !== candidateSha) {
    return { status: "inconclusive", reason: "candidate_sha_mismatch" };
  }
  if (requiredChecks === null) {
    return { status: "inconclusive", reason: "required_checks_unreadable" };
  }
  if (requiredChecks.length === 0) {
    return { status: "inconclusive", reason: "no_required_checks" };
  }
  const deadlineReached = nowMs >= missingDeadlineMs;
  if (!observation.complete) {
    return { status: deadlineReached ? "inconclusive" : "pending", reason: "coverage_partial" };
  }

  const conclusions = new Map<string, Set<QueueCiConclusion>>();
  const pendingApps = new Set<number>();
  const latestCompletedAtByApp = new Map<number, number>();
  for (const { name, appId, conclusion, completedAtMs } of observation.checks) {
    const key = JSON.stringify([name, appId]);
    const seen = conclusions.get(key) ?? new Set();
    seen.add(conclusion);
    conclusions.set(key, seen);
    if (conclusion === "pending") {
      pendingApps.add(appId);
    } else if (typeof completedAtMs === "number" && Number.isFinite(completedAtMs)) {
      const previous = latestCompletedAtByApp.get(appId);
      if (previous === undefined || completedAtMs > previous) {
        latestCompletedAtByApp.set(appId, completedAtMs);
      }
    }
  }

  let pending = false;
  let failed = false;
  let ambiguous = false;
  let infra: QueueInfraFailureReason | undefined;
  for (const { name, appId } of requiredChecks) {
    const seen = conclusions.get(JSON.stringify([name, appId]));
    // An absent gate takes precedence over failures. CI equivalence must be established
    // before a reported failure can be attributed to the candidate.
    if (!seen) {
      if (pendingApps.has(appId)) {
        return nowMs - startedAtMs >= maxWaitMs
          ? { status: "infra_failure", reason: "timed_out" }
          : { status: "pending", reason: "required_check_pending" };
      }
      const lastSiblingCompletedAt = latestCompletedAtByApp.get(appId);
      const effectiveMissingDeadlineMs =
        lastSiblingCompletedAt !== undefined && siblingGraceMs > 0
          ? Math.max(
              missingDeadlineMs,
              Math.min(lastSiblingCompletedAt + siblingGraceMs, startedAtMs + maxWaitMs),
            )
          : missingDeadlineMs;
      return {
        status: nowMs >= effectiveMissingDeadlineMs ? "checks_missing" : "pending",
        reason: "check_never_reported",
      };
    }
    if (seen.has("pending")) {
      pending = true;
      continue;
    }
    if (seen.size > 1) {
      ambiguous = true;
      continue;
    }
    for (const conclusion of seen) {
      if (isQueueInfraFailureReason(conclusion)) infra ??= conclusion;
      else if (conclusion === "failure") failed = true;
      else if (conclusion !== "success") ambiguous = true;
    }
  }
  if (pending) {
    return nowMs - startedAtMs >= maxWaitMs
      ? { status: "infra_failure", reason: "timed_out" }
      : { status: "pending", reason: "required_check_pending" };
  }
  // A required failure can cause sibling jobs to be skipped or cancelled.
  if (failed) return { status: "failed", reason: "required_check_failed" };
  if (ambiguous) return { status: "inconclusive", reason: "ambiguous_check_result" };
  if (infra) return { status: "infra_failure", reason: infra };
  return { status: "passed" };
}
