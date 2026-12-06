import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { planSpeculativeQueueBatch, testSpeculativeQueueBatch } from "./queue-bisection.js";
import { evaluateQueueCiGate, type QueueCiObservation } from "./queue-ci-gate.js";
import { queueInfraFailureReasons } from "./queue-state-machine.js";

const baseSha = "a".repeat(40);
const check = { name: "test", appId: 7 };

function member(prNumber: number, directory = "src/api", bypassCount = 0) {
  return {
    prNumber,
    headSha: prNumber.toString(16).padStart(40, "0"),
    changedPaths: [`${directory}/${prNumber}.ts`],
    priority: 0,
    enqueuedAtMs: 0,
    bypassCount,
  };
}

test("speculation obeys batch configuration, lane boundaries and global barrier order", () => {
  const members = [member(1), member(3, "src/ui"), member(4), member(5), member(6)];
  const plan = (maxSize: number, extra: typeof members = []) =>
    planSpeculativeQueueBatch([...extra, ...members], {
      nowMs: 0,
      agingStepMs: 1,
      batch: { maxSize },
    });
  const prs = (result: ReturnType<typeof plan>) => result.members.map(({ prNumber }) => prNumber);

  assert.deepEqual(prs(plan(3)), [1, 4, 5]);
  assert.deepEqual(plan(3).bypassed, [{ prNumber: 6, bypassCount: 1 }]);
  assert.deepEqual(prs(plan(2)), [1, 4]);

  const barrier = { ...member(2), changedPaths: [".github/workflows/test.yml"], priority: 1 };
  assert.deepEqual(prs(plan(3, [barrier])), [2]);
  assert.deepEqual(plan(3, [barrier]).bypassed, []);

  // A barrier between ranked items prevents the batch from reaching later members of its lane.
  const afterHead = { ...barrier, priority: 0 };
  assert.deepEqual(prs(plan(3, [afterHead])), [1]);
});

test("a skipped item is pinned at the head once it hits the bypass limit", () => {
  const options = { nowMs: 0, agingStepMs: 1, batch: { maxSize: 1 }, maxBypass: 2 };
  const skipped = member(2, "src/api", 1);
  const first = planSpeculativeQueueBatch([member(1), skipped], options);
  assert.deepEqual(first.bypassed, [{ prNumber: 2, bypassCount: 2 }]);
  const pinned = { ...skipped, ...first.bypassed[0] };
  const next = planSpeculativeQueueBatch([member(1), pinned, member(3, "src/ui")], options);
  assert.deepEqual(next.members, [pinned]);
});

type Member = ReturnType<typeof member>;
type Conclusion = QueueCiObservation["checks"][number]["conclusion"];

function candidateSha(members: readonly Member[]) {
  return createHash("sha1")
    .update(members.map(({ headSha }) => headSha).join(""))
    .digest("hex");
}

async function diagnose(
  size: number,
  conclusion: (members: readonly number[], attempt: 0 | 1) => Conclusion | undefined,
  budget: 0 | 1 = 0,
) {
  const members = Array.from({ length: size }, (_, index) => member(index + 1));
  const root = { baseSha, members, candidateSha: candidateSha(members) };
  const assemblies: number[][] = [];
  const checks: { sha: string; members: number[]; attempt: 0 | 1 }[] = [];
  const result = await testSpeculativeQueueBatch(
    root,
    {
      async assemble(selection) {
        assert.equal(selection.baseSha, baseSha);
        assemblies.push(selection.members.map(({ prNumber }) => prNumber));
        return candidateSha(selection.members);
      },
      async check(candidate, attempt) {
        assert.equal(candidate.baseSha, baseSha);
        assert.equal(candidate.candidateSha, candidateSha(candidate.members));
        const prs = candidate.members.map(({ prNumber }) => prNumber);
        checks.push({ sha: candidate.candidateSha, members: prs, attempt });
        const outcome = conclusion(prs, attempt);
        const gate = evaluateQueueCiGate({
          candidateSha: candidate.candidateSha,
          requiredChecks: [check],
          observation: {
            sha: candidate.candidateSha,
            complete: true,
            checks: outcome === undefined ? [] : [{ ...check, conclusion: outcome }],
          },
          nowMs: 100,
          missingDeadlineMs: 100,
        });
        assert.notEqual(gate.status, "pending");
        if (gate.status === "pending") throw new Error("Expected a terminal CI result");
        return gate;
      },
    },
    budget,
  );
  return { root, assemblies, checks, result };
}

test("passing batches and failing singletons need no additional candidates", async () => {
  const green = await diagnose(3, () => "success");
  assert.deepEqual(green.result, { status: "passed", candidate: green.root });
  assert.deepEqual(green.assemblies, []);

  const red = await diagnose(1, () => "failure");
  assert.deepEqual(red.result, {
    status: "culprit",
    member: member(1),
    candidateSha: red.root.candidateSha,
  });
  assert.deepEqual(red.assemblies, []);
});

test("each monotonic culprit is isolated in at most ceil(log2 B) two-probe rounds", async () => {
  for (const size of [2, 3, 4, 5, 8, 9]) {
    for (let culprit = 1; culprit <= size; culprit++) {
      const { result, assemblies } = await diagnose(size, (prs) =>
        prs.includes(culprit) ? "failure" : "success",
      );
      assert.deepEqual(result, {
        status: "culprit",
        member: member(culprit),
        candidateSha: candidateSha([member(culprit)]),
      });
      assert.equal(assemblies.length % 2, 0);
      assert.ok(assemblies.length / 2 <= Math.ceil(Math.log2(size)));
    }
  }
});

test("passing halves classify a combined failure as an interaction", async () => {
  const crossHalf = await diagnose(3, (prs) =>
    prs.includes(1) && prs.includes(3) ? "failure" : "success",
  );
  assert.deepEqual(crossHalf.result, { status: "interaction", candidate: crossHalf.root });
  assert.deepEqual(crossHalf.assemblies, [[1], [2, 3]]);

  const sameHalf = await diagnose(3, (prs) =>
    prs.includes(2) && prs.includes(3) ? "failure" : "success",
  );
  assert.equal(sameHalf.result.status, "interaction");
  assert.deepEqual(sameHalf.assemblies, [[1], [2, 3], [2], [3]]);
  if (sameHalf.result.status === "interaction") {
    assert.deepEqual(sameHalf.result.candidate.members, [member(2), member(3)]);
  }
});

test("two failed halves identify a culprit when one half is a singleton", async () => {
  for (const size of [2, 3]) {
    const { result, assemblies } = await diagnose(size, () => "failure");
    assert.deepEqual(result, {
      status: "culprit",
      member: member(1),
      candidateSha: candidateSha([member(1)]),
    });
    assert.equal(assemblies.length, 2);
  }
});

test("two failed halves are inconclusive when neither is a singleton", async () => {
  const multiple = await diagnose(4, () => "failure");
  assert.deepEqual(multiple.result, {
    status: "inconclusive",
    reason: "multiple_failing_halves",
    candidate: multiple.root,
  });
});

test("retry budget applies only to transient infrastructure failures on the exact candidate", async () => {
  for (const reason of queueInfraFailureReasons) {
    for (const budget of [0, 1] as const) {
      const { checks, assemblies, result, root } = await diagnose(3, () => reason, budget);
      assert.deepEqual(result, { status: "infra_failure", reason, candidate: root });
      assert.deepEqual(assemblies, []);
      assert.deepEqual(
        checks.map(({ attempt }) => attempt),
        budget === 0 ? [0] : [0, 1],
      );
      assert.ok(checks.every(({ sha }) => sha === root.candidateSha));
    }
  }

  const recoveredHalf = await diagnose(
    3,
    (prs, attempt) =>
      prs.length === 3 ? "failure" : prs[0] === 1 && attempt === 0 ? "timed_out" : "success",
    1,
  );
  assert.equal(recoveredHalf.result.status, "interaction");
  assert.deepEqual(recoveredHalf.assemblies, [[1], [2, 3]]);
  const retried = recoveredHalf.checks.filter(
    ({ members }) => members[0] === 1 && members.length === 1,
  );
  assert.deepEqual(
    retried.map(({ attempt }) => attempt),
    [0, 1],
  );
  assert.equal(retried[0]?.sha, retried[1]?.sha);
});

test("missing and ambiguous checks stop diagnosis without retry or further bisection", async () => {
  const missing = await diagnose(3, () => undefined, 1);
  assert.deepEqual(missing.result, {
    status: "checks_missing",
    reason: "check_never_reported",
    candidate: missing.root,
  });
  assert.equal(missing.checks.length, 1);
  assert.deepEqual(missing.assemblies, []);

  const missingHalf = await diagnose(3, (prs) => (prs[0] === 1 ? "failure" : undefined), 1);
  assert.equal(missingHalf.result.status, "checks_missing");
  assert.deepEqual(missingHalf.assemblies, [[1], [2, 3]]);

  const ambiguous = await diagnose(3, () => "unstable", 1);
  assert.equal(ambiguous.result.status, "inconclusive");
  assert.deepEqual(ambiguous.assemblies, []);
  assert.equal(ambiguous.checks.length, 1);
});
