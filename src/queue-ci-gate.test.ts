import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateQueueCiGate, type QueueCiObservation } from "./queue-ci-gate.js";

const sha = "a".repeat(40);
const build = { name: "build", appId: 7 };
const lint = { name: "lint", appId: 7 };
const success = { ...build, conclusion: "success" } as const;

function evaluate(
  checks: QueueCiObservation["checks"],
  overrides: Partial<Parameters<typeof evaluateQueueCiGate>[0]> = {},
) {
  return evaluateQueueCiGate({
    candidateSha: sha,
    observation: { sha, complete: true, checks },
    requiredChecks: [build],
    nowMs: 99,
    missingDeadlineMs: 100,
    ...overrides,
  });
}

test("canary CI requires success from each exact check identity on the candidate SHA", () => {
  const unrelatedFailure = { ...build, appId: 8, conclusion: "failure" } as const;
  assert.deepEqual(evaluate([success, unrelatedFailure]), { status: "passed" });
  assert.deepEqual(
    evaluate([success, { ...lint, conclusion: "success" }], { requiredChecks: [build, lint] }),
    { status: "passed" },
  );
  for (const impostor of [
    { ...success, name: "Build" },
    { ...success, appId: 8 },
  ]) {
    assert.deepEqual(evaluate([impostor]), {
      status: "pending",
      reason: "check_never_reported",
    });
  }
  assert.deepEqual(
    evaluate([], { observation: { sha: "b".repeat(40), complete: true, checks: [success] } }),
    { status: "inconclusive", reason: "candidate_sha_mismatch" },
  );
});

test("canary CI rejects skipped, neutral, failed and pending gates", () => {
  for (const conclusion of ["skipped", "neutral", "failure"] as const) {
    const rejected = { ...build, conclusion };
    const expected = { status: "failed", reason: "required_check_failed" };
    assert.deepEqual(evaluate([rejected]), expected);
    assert.deepEqual(evaluate([success, rejected]), expected);
  }
  assert.deepEqual(evaluate([{ ...build, conclusion: "pending" }], { nowMs: 100 }), {
    status: "pending",
    reason: "required_check_pending",
  });
});

test("missing gates wait until the deadline and then end as checks_missing even with a failure", () => {
  const partial = [{ ...build, conclusion: "failure" }] as const;
  assert.deepEqual(evaluate(partial, { requiredChecks: [build, lint] }), {
    status: "pending",
    reason: "check_never_reported",
  });
  assert.deepEqual(evaluate(partial, { requiredChecks: [build, lint], nowMs: 100 }), {
    status: "checks_missing",
    reason: "check_never_reported",
  });
});

test("unreadable policy, no required checks and incomplete coverage cannot prove equivalence", () => {
  assert.deepEqual(evaluate([success], { requiredChecks: null }), {
    status: "inconclusive",
    reason: "required_checks_unreadable",
  });
  assert.deepEqual(evaluate([success], { requiredChecks: [] }), {
    status: "inconclusive",
    reason: "no_required_checks",
  });
  const observation = { sha, complete: false, checks: [success] };
  assert.deepEqual(evaluate([], { observation }), {
    status: "pending",
    reason: "coverage_partial",
  });
  assert.deepEqual(evaluate([], { observation, nowMs: 100 }), {
    status: "inconclusive",
    reason: "coverage_partial",
  });
});
