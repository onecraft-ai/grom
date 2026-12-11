import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createQueueFlightRecorder,
  queueFlightLogDirectory,
  queueFlightSchemaVersion,
  serializeQueueFlightRecord,
  serializeQueueFlightStackLanding,
} from "./queue-flight-recorder.js";
import {
  applyQueueStep,
  emptyQueueSnapshot,
  planRecordedQueueStep,
  type QueueEvent,
} from "./queue-state-machine.js";

const headSha = "b".repeat(40);

const observed: QueueEvent = {
  eventId: "pr:20002:7:1000",
  repositoryId: "20002",
  observedAtMs: 1_000,
  simulated: true,
  kind: "pr_observed",
  payload: {
    prNumber: 7,
    headSha,
    baseRef: "main",
    draft: false,
    readiness: "eligible",
    readinessReason: null,
    laneKey: "global",
    priority: 0,
  },
};

const baseAdvanced: QueueEvent = {
  eventId: "base:20002:main:2000",
  repositoryId: "20002",
  observedAtMs: 2_000,
  simulated: true,
  kind: "base_advanced",
  payload: { targetRef: "main", sha: "d".repeat(40) },
};

test("stack landings carry the stack number and its members in the flight log", () => {
  const line = serializeQueueFlightStackLanding({
    repositoryId: "20002",
    targetRef: "main",
    stackNumber: 4,
    members: [
      { prNumber: 11, headSha: "1".repeat(40) },
      { prNumber: 12, headSha },
    ],
    baseSha: "a".repeat(40),
    status: "landed",
    intentId: "land:20002:stack-x-1",
    landedSha: "4".repeat(40),
    landedOnMovedBase: true,
  });
  assert.equal(line.includes("\n"), false);
  assert.deepEqual(JSON.parse(line), {
    schema_version: queueFlightSchemaVersion,
    kind: "stack_landing",
    repository_id: "20002",
    target_ref: "main",
    stack_number: 4,
    members: [
      { pr_number: 11, head_sha: "1".repeat(40) },
      { pr_number: 12, head_sha: headSha },
    ],
    base_sha: "a".repeat(40),
    status: "landed",
    intent_id: "land:20002:stack-x-1",
    landed_sha: "4".repeat(40),
    landed_on_moved_base: true,
  });
});

test("flight records follow the grom-queue-flight.v1 line shape", () => {
  const plan = planRecordedQueueStep(emptyQueueSnapshot(), observed);
  const line = serializeQueueFlightRecord({ seq: 42, event: observed, plan });
  assert.equal(line.includes("\n"), false);
  assert.deepEqual(JSON.parse(line), {
    schema_version: queueFlightSchemaVersion,
    seq: 42,
    event_id: "pr:20002:7:1000",
    kind: "pr_observed",
    observed_at_ms: 1_000,
    simulated: true,
    transitions: [
      {
        entity_type: "item",
        entity_id: "20002:7:1",
        from_state: null,
        to_state: "observed",
        reason: null,
        at_ms: 1_000,
      },
      {
        entity_type: "item",
        entity_id: "20002:7:1",
        from_state: "observed",
        to_state: "queued",
        reason: null,
        at_ms: 1_000,
      },
    ],
    effects: [
      { kind: "assemble_batch", repository_id: "20002", target_ref: "main", lane_key: "global" },
    ],
  });
  // The payload is the ledger's business: the flight record never copies it.
  assert.equal(line.includes(headSha), false);
});

test("the flight recorder writes its own rotating stream beside other logs", () => {
  const hostState = mkdtempSync(join(tmpdir(), "grom-queue-flight-"));
  try {
    const directory = queueFlightLogDirectory(hostState);
    assert.equal(directory, join(hostState, "queue", "logs"));
    const recorder = createQueueFlightRecorder({
      directory,
      maxFileBytes: 1024 * 1024,
      maxFiles: 2,
      maxTotalBytes: 2 * 1024 * 1024,
    });
    const first = planRecordedQueueStep(emptyQueueSnapshot(), observed);
    const second = planRecordedQueueStep(applyQueueStep(emptyQueueSnapshot(), first), baseAdvanced);
    recorder.record({ seq: 1, event: observed, plan: first });
    recorder.record({ seq: 2, event: baseAdvanced, plan: second });
    recorder.close();
    assert.deepEqual(readdirSync(directory), ["grom-queue.jsonl"]);
    const lines = readFileSync(join(directory, "grom-queue.jsonl"), "utf8").trimEnd().split("\n");
    assert.deepEqual(
      lines.map((line) => {
        const record = JSON.parse(line) as { seq: number; kind: string; effects: unknown[] };
        return [record.seq, record.kind, record.effects.length];
      }),
      [
        [1, "pr_observed", 1],
        [2, "base_advanced", 1],
      ],
    );
  } finally {
    rmSync(hostState, { recursive: true, force: true });
  }
});
