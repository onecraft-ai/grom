import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { AgenticTurnDriver } from "./agentic-review-runner.js";
import { EngineExecutionError } from "./contract.js";
import {
  QueueDiagnosisEngine,
  queueDiagnosisToolSpecs,
  validateQueueDiagnosisOutput,
} from "./queue-diagnosis-engine.js";

test("queue-diagnosis schema accepts valid fixture and rejects extra properties", () => {
  const valid = JSON.parse(readFileSync("fixtures/queue-diagnosis/valid/sample.json", "utf8"));
  const invalid = JSON.parse(
    readFileSync("fixtures/queue-diagnosis/invalid/extra-field.json", "utf8"),
  );
  assert.equal(validateQueueDiagnosisOutput(valid).valid, true);
  assert.equal(validateQueueDiagnosisOutput(invalid).valid, false);
});

test("QueueDiagnosisEngine exposes only log_search and log_read and redacts secrets", async () => {
  let capturedTools: readonly string[] = [];
  let searchResult = "";
  let readResult = "";

  const fakeDriver: AgenticTurnDriver = {
    cacheSemantics: "claude",
    async runTurn(input) {
      capturedTools = input.tools.map((t) => t.name);
      const s = await input.executeTool({
        callId: "c1",
        tool: "log_search",
        arguments: { query: "AssertionError" },
      });
      searchResult = s.content;
      const r = await input.executeTool({
        callId: "c2",
        tool: "log_read",
        arguments: { startLine: 1, lineCount: 5 },
      });
      readResult = r.content;
      return {
        rawOutput: {
          category: "test_failure",
          summary: "Assertion failed with token ghs_supersecret123",
          evidence: [
            {
              file: "src/queue.test.ts",
              line: 2,
              snippet: "AssertionError: expected 1 to equal 2",
            },
          ],
          suggestedAction: "Inspect src/queue.test.ts:2",
          confidence: "high",
        },
        toolTrace: [],
        usage: {
          inputTokens: 500,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 80,
        },
      };
    },
  };

  const engine = new QueueDiagnosisEngine({
    providerImage: "unused",
    model: "claude-haiku-4-5",
    forbiddenCredentialValues: ["ghs_supersecret123"],
    turnDriver: fakeDriver,
  });

  const result = await engine.diagnose({
    repository: "octo/repo",
    prNumber: 42,
    headSha: "a".repeat(40),
    targetRef: "main",
    timeoutMs: 10_000,
    logs: [
      {
        runId: 101,
        jobName: "test",
        text: "running tests\nAssertionError: expected 1 to equal 2\ndone",
      },
    ],
  });

  assert.deepEqual(
    capturedTools,
    queueDiagnosisToolSpecs.map((t) => t.name),
  );
  assert.deepEqual(capturedTools, ["log_search", "log_read"]);
  assert.match(searchResult, /\[test:2\] AssertionError/u);
  assert.match(readResult, /1: running tests/u);
  assert.equal(result.diagnosis.summary, "Assertion failed with token [REDACTED]");
  assert.equal(result.inputTokens, 500);
  assert.equal(result.outputTokens, 80);
});

test("QueueDiagnosisEngine fails with invalid_output when structured output violates schema", async () => {
  const badDriver: AgenticTurnDriver = {
    cacheSemantics: "claude",
    async runTurn() {
      return {
        rawOutput: { category: "unknown", summary: "ok" },
        toolTrace: [],
        usage: {
          inputTokens: 10,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 10,
        },
      };
    },
  };
  const engine = new QueueDiagnosisEngine({
    providerImage: "unused",
    model: "claude-haiku-4-5",
    forbiddenCredentialValues: [],
    turnDriver: badDriver,
  });
  await assert.rejects(
    () =>
      engine.diagnose({
        repository: "octo/repo",
        prNumber: 42,
        headSha: "a".repeat(40),
        targetRef: "main",
        timeoutMs: 10_000,
        logs: [{ runId: 1, jobName: "test", text: "error" }],
      }),
    (error: unknown) => error instanceof EngineExecutionError && error.code === "invalid_output",
  );
});
