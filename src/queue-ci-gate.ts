import type { QueueReadinessInput } from "./queue-policy.js";

export interface QueueCiObservation {
  readonly sha: string;
  readonly complete: boolean;
  // Latest check runs on this SHA, with App IDs verified by the observer.
  readonly checks: QueueReadinessInput["checks"];
}

export type QueueCiGateResult =
  | { readonly status: "passed" }
  | {
      readonly status: "pending";
      readonly reason: "check_never_reported" | "required_check_pending" | "coverage_partial";
    }
  | { readonly status: "checks_missing"; readonly reason: "check_never_reported" }
  | { readonly status: "failed"; readonly reason: "required_check_failed" }
  | {
      readonly status: "inconclusive";
      readonly reason:
        | "required_checks_unreadable"
        | "no_required_checks"
        | "coverage_partial"
        | "candidate_sha_mismatch";
    };

export function evaluateQueueCiGate(input: {
  readonly candidateSha: string;
  // The target branch policy maps ruleset context and integration_id to name and appId.
  readonly requiredChecks: QueueReadinessInput["requiredChecks"];
  readonly observation: QueueCiObservation;
  readonly nowMs: number;
  readonly missingDeadlineMs: number;
}): QueueCiGateResult {
  const { candidateSha, requiredChecks, observation, nowMs, missingDeadlineMs } = input;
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

  const conclusions = new Map<string, Set<QueueReadinessInput["checks"][number]["conclusion"]>>();
  for (const { name, appId, conclusion } of observation.checks) {
    const key = JSON.stringify([name, appId]);
    const seen = conclusions.get(key) ?? new Set();
    seen.add(conclusion);
    conclusions.set(key, seen);
  }

  let pending = false;
  let failed = false;
  for (const { name, appId } of requiredChecks) {
    const seen = conclusions.get(JSON.stringify([name, appId]));
    // An absent gate takes precedence over failures. CI equivalence must be established
    // before a reported failure can be attributed to the candidate.
    if (!seen) {
      return {
        status: deadlineReached ? "checks_missing" : "pending",
        reason: "check_never_reported",
      };
    }
    pending ||= seen.has("pending");
    failed ||= [...seen].some((conclusion) => conclusion !== "success" && conclusion !== "pending");
  }
  if (failed) return { status: "failed", reason: "required_check_failed" };
  if (pending) return { status: "pending", reason: "required_check_pending" };
  return { status: "passed" };
}
