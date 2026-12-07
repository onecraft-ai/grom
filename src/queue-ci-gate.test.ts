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

test("canary CI separates test failures from ambiguous gates", () => {
  for (const conclusion of ["skipped", "neutral", "unstable", "action_required"] as const) {
    const rejected = { ...build, conclusion };
    const expected = { status: "inconclusive", reason: "ambiguous_check_result" };
    assert.deepEqual(evaluate([rejected]), expected);
  }
  const failure = { ...build, conclusion: "failure" } as const;
  assert.deepEqual(evaluate([failure]), { status: "failed", reason: "required_check_failed" });
  assert.deepEqual(evaluate([success, failure]), {
    status: "inconclusive",
    reason: "ambiguous_check_result",
  });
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

test("pending observations keep mixed conclusions for the same check pending", () => {
  const pending = { ...build, conclusion: "pending" } as const;
  for (const conclusion of ["success", "failure"] as const) {
    assert.deepEqual(evaluate([{ ...build, conclusion }, pending]), {
      status: "pending",
      reason: "required_check_pending",
    });
  }
});

test("a definite failure takes precedence over a cancelled fail-fast sibling", () => {
  const cancelled = { ...lint, conclusion: "cancelled" } as const;
  assert.deepEqual(evaluate([cancelled], { requiredChecks: [lint] }), {
    status: "infra_failure",
    reason: "cancelled",
  });
  const failure = { ...build, conclusion: "failure" } as const;
  assert.deepEqual(evaluate([failure, cancelled], { requiredChecks: [build, lint] }), {
    status: "failed",
    reason: "required_check_failed",
  });
});

test("a skipped or neutral sibling does not mask a definite build failure", () => {
  const failure = { ...build, conclusion: "failure" } as const;
  for (const conclusion of ["skipped", "neutral"] as const) {
    const sibling = { ...lint, conclusion };
    const policy = { requiredChecks: [build, lint] };
    assert.deepEqual(evaluate([failure, sibling], policy), {
      status: "failed",
      reason: "required_check_failed",
    });
    assert.deepEqual(evaluate([success, failure, sibling], policy), {
      status: "inconclusive",
      reason: "ambiguous_check_result",
    });
  }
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

test("running checks time out after the batch's finite CI budget", () => {
  const pending = { ...build, conclusion: "pending" } as const;
  const startedAtMs = 100;
  const maxWaitMs = 60 * 60_000;
  assert.deepEqual(evaluate([pending], { startedAtMs, nowMs: startedAtMs + maxWaitMs - 1 }), {
    status: "pending",
    reason: "required_check_pending",
  });
  assert.deepEqual(evaluate([pending], { startedAtMs, nowMs: startedAtMs + maxWaitMs }), {
    status: "infra_failure",
    reason: "timed_out",
  });
  assert.deepEqual(evaluate([pending], { startedAtMs, maxWaitMs: 200, nowMs: 300 }), {
    status: "infra_failure",
    reason: "timed_out",
  });
});

test("missing aggregator gate stays pending while sibling check from the same app is pending", () => {
  const gate = { name: "CI passed", appId: 15368 };
  const siblingPending = { name: "Application", appId: 15368, conclusion: "pending" } as const;
  const startedAtMs = 0;
  const missingDeadlineMs = 10 * 60_000;
  const maxWaitMs = 60 * 60_000;

  assert.deepEqual(
    evaluate([siblingPending], {
      requiredChecks: [gate],
      startedAtMs,
      missingDeadlineMs,
      maxWaitMs,
      nowMs: 11 * 60_000,
    }),
    { status: "pending", reason: "required_check_pending" },
  );
  assert.deepEqual(
    evaluate([siblingPending], {
      requiredChecks: [gate],
      startedAtMs,
      missingDeadlineMs,
      maxWaitMs,
      nowMs: maxWaitMs,
    }),
    { status: "infra_failure", reason: "timed_out" },
  );
  assert.deepEqual(
    evaluate([{ name: "Other App", appId: 999, conclusion: "pending" }], {
      requiredChecks: [gate],
      startedAtMs,
      missingDeadlineMs,
      maxWaitMs,
      nowMs: 11 * 60_000,
    }),
    { status: "checks_missing", reason: "check_never_reported" },
  );
});

test("missing aggregator gate gets siblingGraceMs after the last sibling completes", () => {
  const gate = { name: "CI passed", appId: 15368 };
  const startedAtMs = 0;
  const missingDeadlineMs = 10 * 60_000;
  const siblingGraceMs = 2 * 60_000;
  const maxWaitMs = 60 * 60_000;
  const completedAtMs = 10 * 60_000 + 20_000;
  const siblingDone = {
    name: "Core suites",
    appId: 15368,
    conclusion: "success",
    completedAtMs,
  } as const;

  assert.deepEqual(
    evaluate([siblingDone], {
      requiredChecks: [gate],
      startedAtMs,
      missingDeadlineMs,
      siblingGraceMs,
      maxWaitMs,
      nowMs: completedAtMs + 6_000,
    }),
    { status: "pending", reason: "check_never_reported" },
  );
  assert.deepEqual(
    evaluate([siblingDone], {
      requiredChecks: [gate],
      startedAtMs,
      missingDeadlineMs,
      siblingGraceMs,
      maxWaitMs,
      nowMs: completedAtMs + siblingGraceMs,
    }),
    { status: "checks_missing", reason: "check_never_reported" },
  );
  assert.deepEqual(
    evaluate([{ ...siblingDone, completedAtMs: maxWaitMs - 10_000 }], {
      requiredChecks: [gate],
      startedAtMs,
      missingDeadlineMs,
      siblingGraceMs,
      maxWaitMs,
      nowMs: maxWaitMs,
    }),
    { status: "checks_missing", reason: "check_never_reported" },
  );
  assert.throws(
    () =>
      evaluate([siblingDone], {
        requiredChecks: [gate],
        siblingGraceMs: -1,
      }),
    RangeError,
  );
});
