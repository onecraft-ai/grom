import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { QueueAdvisor } from "./queue-advisor.js";
import { SqliteQueueAdvisorStorage } from "./storage/queue-advisor-storage.js";

test("QueueAdvisor runs non-blocking diagnosis, caches by failing runs, and respects maxPerDay", async () => {
  const dir = mkdtempSync(join(tmpdir(), "grom-advisor-"));
  const storage = new SqliteQueueAdvisorStorage(join(dir, "grom-queue-advisor.sqlite"));
  let diagnoseCalls = 0;
  let readyCalls = 0;

  const advisor = new QueueAdvisor({
    storage,
    listFailingJobs: async () => [{ id: 501, name: "unit-tests" }],
    fetchJobLog: async () => ({ status: "ok", text: "Error: assertion failed at foo.test.ts:10" }),
    diagnose: async () => {
      diagnoseCalls += 1;
      return {
        diagnosis: {
          category: "test_failure",
          summary: "Assertion failed in foo.test.ts:10",
          evidence: [{ file: "foo.test.ts", line: 10, snippet: "Error: assertion failed" }],
          suggestedAction: "Inspect foo.test.ts:10",
          confidence: "high",
        },
        inputTokens: 400,
        outputTokens: 60,
        durationMs: 120,
      };
    },
    onDiagnosisReady: () => {
      readyCalls += 1;
    },
    now: () => 10_000,
  });

  try {
    const head1 = "a".repeat(40);
    advisor.scheduleDiagnosis({
      repository: "octo/repo",
      repositoryId: "100",
      prNumber: 7,
      headSha: head1,
      batchId: "batch-1",
      targetRef: "main",
      model: "claude-haiku-4-5",
      timeoutMs: 30_000,
      maxConcurrent: 1,
      maxPerDay: 1,
    });
    await advisor.waitForIdle();

    assert.equal(diagnoseCalls, 1);
    assert.equal(readyCalls, 1);
    assert.equal(advisor.getDiagnosis("100", 7, head1, "batch-1")?.category, "test_failure");

    // Same failing jobs are cached; different head hits maxPerDay=1.
    advisor.scheduleDiagnosis({
      repository: "octo/repo",
      repositoryId: "100",
      prNumber: 7,
      headSha: head1,
      batchId: "batch-1",
      targetRef: "main",
      model: "claude-haiku-4-5",
      timeoutMs: 30_000,
      maxConcurrent: 1,
      maxPerDay: 1,
    });
    advisor.scheduleDiagnosis({
      repository: "octo/repo",
      repositoryId: "100",
      prNumber: 8,
      headSha: "b".repeat(40),
      batchId: "batch-2",
      targetRef: "main",
      model: "claude-haiku-4-5",
      timeoutMs: 30_000,
      maxConcurrent: 1,
      maxPerDay: 1,
    });
    await advisor.waitForIdle();
    assert.equal(diagnoseCalls, 1);
  } finally {
    await advisor.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
