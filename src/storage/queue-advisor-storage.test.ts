import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { diagnosisCacheKey, SqliteQueueAdvisorStorage } from "./queue-advisor-storage.js";

test("SqliteQueueAdvisorStorage stores, deduplicates, and summarizes diagnoses", () => {
  const dir = mkdtempSync(join(tmpdir(), "grom-advisor-storage-"));
  const dbPath = join(dir, "grom-queue-advisor.sqlite");
  const storage = new SqliteQueueAdvisorStorage(dbPath);
  try {
    const head = "a".repeat(40);
    const start1 = storage.tryStart({
      repositoryId: "100",
      prNumber: 12,
      headSha: head,
      batchId: "batch-1",
      failingRunIds: [20, 10],
      model: "claude-haiku-4-5",
      nowMs: 1_000,
    });
    assert.equal(start1.started, true);
    assert.equal(start1.cacheKey, diagnosisCacheKey("100", 12, head, "batch-1", [10, 20]));

    const duplicate = storage.tryStart({
      repositoryId: "100",
      prNumber: 12,
      headSha: head,
      batchId: "batch-1",
      failingRunIds: [10, 20],
      model: "claude-haiku-4-5",
      nowMs: 1_050,
    });
    assert.equal(duplicate.started, false);
    assert.equal(storage.countSince(500), 1);

    storage.recordCompleted({
      id: start1.id,
      diagnosis: {
        category: "test_failure",
        summary: "Unit test queue-runner failed on assertion",
        evidence: [{ file: "src/queue-runner.test.ts", line: 42, snippet: "AssertionError" }],
        suggestedAction: "Run npm test and inspect queue-runner.test.ts:42",
        confidence: "high",
      },
      inputTokens: 1200,
      outputTokens: 180,
      durationMs: 2500,
      completedAtMs: 3_500,
    });

    const latest = storage.getLatestCompletedForBatch("100", 12, head, "batch-1");
    assert.equal(latest?.status, "completed");
    assert.equal(latest?.diagnosis?.category, "test_failure");

    const start2 = storage.tryStart({
      repositoryId: "100",
      prNumber: 13,
      headSha: "b".repeat(40),
      batchId: "batch-2",
      failingRunIds: [30],
      model: "claude-haiku-4-5",
      nowMs: 4_000,
    });
    assert.equal(start2.started, true);
    storage.recordFailed({
      id: start2.id,
      status: "failed",
      errorCode: "timeout",
      durationMs: 90_000,
      completedAtMs: 94_000,
    });

    assert.deepEqual(storage.summarizeSince(0, "100"), {
      total: 2,
      completed: 1,
      failed: 1,
      budget_exhausted: 0,
      pending: 0,
      input_tokens: 1200,
      output_tokens: 180,
    });
  } finally {
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
