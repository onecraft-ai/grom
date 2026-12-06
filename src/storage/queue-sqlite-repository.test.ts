import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import {
  type PrObservedPayload,
  planQueueStep,
  planRecordedQueueStep,
  type QueueEvent,
  type QueueEventBody,
  queueBatchStates,
  queueEventKinds,
  queueItemId,
  queueItemStates,
  queueReasons,
  replayQueueEvents,
  verifyQueueReplay,
} from "../queue-state-machine.js";
import { applyMigrations } from "./migrations.js";
import type { QueueAppendResult } from "./queue-repository.js";
import {
  openQueueRepository,
  QueueEventConflictError,
  QueueStateConflictError,
  type SqliteQueueRepository,
} from "./queue-sqlite-repository.js";

const repositoryId = "20002";
const sha = (character: string): string => character.repeat(40);
const item = (prNumber: number, generation = 1): string =>
  queueItemId(repositoryId, prNumber, generation);

function queueEvent(observedAtMs: number, body: QueueEventBody): QueueEvent {
  return {
    eventId: `event-${String(observedAtMs)}`,
    repositoryId,
    observedAtMs,
    simulated: true,
    ...body,
  };
}

function prObserved(
  observedAtMs: number,
  prNumber: number,
  head: string,
  overrides: Partial<PrObservedPayload> = {},
): QueueEvent {
  return queueEvent(observedAtMs, {
    kind: "pr_observed",
    payload: {
      prNumber,
      headSha: sha(head),
      baseRef: "main",
      draft: false,
      readiness: "eligible",
      readinessReason: null,
      laneKey: "global",
      priority: 0,
      ...overrides,
    },
  });
}

function commit(repository: SqliteQueueRepository, event: QueueEvent): QueueAppendResult {
  return repository.appendEvent(event, planRecordedQueueStep(repository.loadSnapshot(), event));
}

function temporaryDatabase(): { readonly directory: string; readonly path: string } {
  const directory = mkdtempSync(join(tmpdir(), "grom-queue-ledger-"));
  return { directory, path: join(directory, "grom-queue.sqlite") };
}

async function withRepository(
  run: (repository: SqliteQueueRepository, path: string) => Promise<void> | void,
): Promise<void> {
  const { directory, path } = temporaryDatabase();
  try {
    const repository = await openQueueRepository(path);
    try {
      await run(repository, path);
    } finally {
      await repository.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function withRawDatabase(path: string, run: (database: Database.Database) => void): void {
  const database = new Database(path);
  try {
    run(database);
  } finally {
    database.close();
  }
}

test("the queue ledger opens its own WAL database behind an exclusive writer lock", async () => {
  await withRepository(async (_repository, path) => {
    await assert.rejects(openQueueRepository(path), /already has a coordinator writer process/u);
    await assert.rejects(openQueueRepository(":memory:"), /durable database path/u);
  });
  const { directory, path } = temporaryDatabase();
  try {
    const repository = await openQueueRepository(path);
    await repository.close();
    withRawDatabase(path, (database) => {
      assert.equal(database.pragma("journal_mode", { simple: true }), "wal");
      assert.equal(database.pragma("user_version", { simple: true }), 3);
      const tables = (
        database
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
          )
          .all() as Array<{ name: string }>
      ).map(({ name }) => name);
      assert.deepEqual(tables, [
        "ci_observations",
        "poll_cycles",
        "pr_snapshots",
        "queue_batch_members",
        "queue_batches",
        "queue_events",
        "queue_github_pause",
        "queue_items",
        "queue_ownership",
        "queue_transitions",
        "schema_migrations",
      ]);
      // A clean shutdown releases ownership so the next process claims it from scratch.
      assert.equal(database.prepare("SELECT COUNT(*) FROM queue_ownership").pluck().get(), 0);
    });
    const reopened = await openQueueRepository(path);
    await reopened.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("GitHub rate-limit deadlines survive closing and are isolated by installation", async () => {
  await withRepository(async (repository, path) => {
    repository.recordGitHubPause("21", 42_000);
    repository.recordGitHubPause("21", 40_000);
    assert.equal(repository.loadGitHubPause("22"), 0);
    await repository.close();
    const restarted = await openQueueRepository(path);
    try {
      assert.equal(restarted.loadGitHubPause("21"), 42_000);
    } finally {
      await restarted.close();
    }
  });
});

test("events with different provenance preserve the original item and batch flags", async () => {
  await withRepository((repository) => {
    commit(repository, { ...prObserved(1_000, 1, "b"), simulated: false });
    commit(
      repository,
      queueEvent(2_000, {
        kind: "batch_assembly_started",
        payload: {
          batchId: "mixed-provenance",
          targetRef: "main",
          scenarioId: "b1",
          attemptKind: "speculative",
          laneKey: "global",
          parentBatchId: null,
          baseSha: sha("a"),
          memberItemIds: [item(1)],
          depth: 0,
          authorDateMs: 2_000,
        },
      }),
    );
    commit(repository, {
      ...queueEvent(3_000, {
        kind: "pr_closed",
        payload: { prNumber: 1, mergedAtMs: 2_900, mergeCommitSha: sha("c") },
      }),
      simulated: false,
    });
    const snapshot = repository.loadSnapshot();
    assert.equal(snapshot.items.get(item(1))?.state, "landed");
    assert.equal(snapshot.items.get(item(1))?.simulated, false);
    assert.equal(snapshot.batches.get("mixed-provenance")?.state, "superseded");
    assert.equal(snapshot.batches.get("mixed-provenance")?.simulated, true);
    assert.deepEqual(verifyQueueReplay(repository).mismatches, []);
  });
});

test("the queue ledger refuses a Review coordinator database", async () => {
  const { directory, path } = temporaryDatabase();
  try {
    withRawDatabase(path, (database) => {
      applyMigrations(database);
    });
    await assert.rejects(openQueueRepository(path), /does not match this build/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("event append is idempotent by event id and rejects a reused id", async () => {
  await withRepository((repository) => {
    const event = prObserved(1_000, 7, "b");
    const plan = planRecordedQueueStep(repository.loadSnapshot(), event);
    assert.deepEqual(repository.appendEvent(event), { status: "appended", seq: 1, plan });
    assert.deepEqual(commit(repository, event), { status: "duplicate", seq: 1 });
    assert.equal(repository.listEvents().length, 1);
    assert.equal(repository.listTransitions().length, 2);
    assert.throws(() => commit(repository, prObserved(1_000, 7, "c")), QueueEventConflictError);
    assert.equal(repository.listEvents().length, 1);
    assert.equal(repository.listTransitions().length, 2);
    const stored = repository.loadSnapshot().items.get(item(7));
    assert.equal(stored?.state, "queued");
    assert.equal(stored?.stateVersion, 2);
  });
});

test("a plan computed against a stale version rolls back the whole event", async () => {
  await withRepository((repository) => {
    commit(repository, prObserved(1_000, 7, "b"));
    const stale = repository.loadSnapshot();
    commit(
      repository,
      prObserved(2_000, 7, "b", { readiness: "blocked", readinessReason: "missing_approval" }),
    );
    const event = prObserved(3_000, 7, "c");
    assert.throws(
      () => repository.appendEvent(event, planRecordedQueueStep(stale, event)),
      QueueStateConflictError,
    );
    assert.equal(repository.listEvents().length, 2);
    assert.equal(repository.listTransitions().length, 3);
    assert.equal(repository.loadSnapshot().items.size, 1);
    // The same event planned against the current state is accepted afterwards.
    assert.equal(commit(repository, event).status, "appended");
    assert.equal(repository.loadSnapshot().items.get(item(7, 2))?.state, "queued");
  });
});

test("a plan must use the event observation time as its clock", async () => {
  await withRepository((repository) => {
    const event = prObserved(1_000, 7, "b");
    const plan = planQueueStep(repository.loadSnapshot(), event, 1_001);
    assert.throws(() => repository.appendEvent(event, plan), /does not belong to event/u);
    assert.equal(repository.listEvents().length, 0);
  });
});

test("base advancement rejects a plan missing newly created batches and replays in stable order", async () => {
  await withRepository((repository) => {
    commit(repository, prObserved(1_000, 7, "b"));
    const advance = queueEvent(4_000, {
      kind: "base_advanced",
      payload: { targetRef: "main", sha: sha("c") },
    });
    const stale = planRecordedQueueStep(repository.loadSnapshot(), advance);
    for (const [index, batchId] of ["batch-z", "batch-a"].entries()) {
      const observedAtMs = 2_000 + index;
      commit(
        repository,
        queueEvent(observedAtMs, {
          kind: "batch_assembly_started",
          payload: {
            batchId,
            targetRef: "main",
            scenarioId: "b1",
            attemptKind: "speculative",
            laneKey: "global",
            parentBatchId: null,
            baseSha: sha("a"),
            memberItemIds: [item(7)],
            depth: 0,
            authorDateMs: observedAtMs,
          },
        }),
      );
    }
    assert.throws(() => repository.appendEvent(advance, stale), QueueStateConflictError);
    assert.equal(repository.listEvents().length, 3);
    assert.equal(commit(repository, advance).status, "appended");
    assert.deepEqual(verifyQueueReplay(repository).mismatches, []);
  });
});

test("stored events replay to the materialized state, and drift is reported", async () => {
  const { directory, path } = temporaryDatabase();
  try {
    const repository = await openQueueRepository(path);
    try {
      for (const event of [
        prObserved(1_000, 1, "b"),
        prObserved(1_001, 2, "c"),
        prObserved(1_002, 3, "e", { readiness: "unknown", readinessReason: "coverage_partial" }),
        queueEvent(2_000, {
          kind: "batch_assembly_started",
          payload: {
            batchId: "batch-b3",
            targetRef: "main",
            scenarioId: "b3",
            attemptKind: "speculative",
            laneKey: "global",
            parentBatchId: null,
            baseSha: sha("a"),
            memberItemIds: [item(1), item(2)],
            depth: 0,
            authorDateMs: 2_000,
          },
        }),
        queueEvent(2_001, {
          kind: "batch_assembly_started",
          payload: {
            batchId: "batch-b1",
            targetRef: "main",
            scenarioId: "b1",
            attemptKind: "speculative",
            laneKey: "global",
            parentBatchId: "batch-b3",
            baseSha: sha("a"),
            memberItemIds: [item(1)],
            depth: 1,
            authorDateMs: 2_001,
          },
        }),
        queueEvent(3_000, {
          kind: "batch_built",
          payload: { batchId: "batch-b1", treeSha: sha("e"), batchSha: sha("f"), ortDurationMs: 9 },
        }),
        prObserved(4_000, 2, "d"),
        queueEvent(5_000, { kind: "batch_testing_started", payload: { batchId: "batch-b1" } }),
        queueEvent(6_000, { kind: "base_advanced", payload: { targetRef: "main", sha: sha("d") } }),
        queueEvent(7_000, {
          kind: "pr_closed",
          payload: { prNumber: 1, mergedAtMs: 6_900, mergeCommitSha: sha("9") },
        }),
      ]) {
        assert.equal(commit(repository, event).status, "appended");
      }
      assert.deepEqual(verifyQueueReplay(repository).mismatches, []);
      assert.deepEqual(
        replayQueueEvents(repository.listEvents().map(({ event }) => event)),
        repository.loadSnapshot(),
      );
      const snapshot = repository.loadSnapshot();
      assert.equal(snapshot.items.get(item(1))?.state, "landed");
      assert.equal(snapshot.batches.get("batch-b1")?.state, "superseded");
      assert.equal(snapshot.batches.get("batch-b1")?.parentBatchId, "batch-b3");
      assert.deepEqual(
        snapshot.batches
          .get("batch-b3")
          ?.members.map(({ itemId, stepOutcome }) => [itemId, stepOutcome]),
        [
          [item(1), "superseded"],
          [item(2), "superseded"],
        ],
      );
    } finally {
      await repository.close();
    }

    withRawDatabase(path, (database) => {
      database.prepare("UPDATE queue_items SET priority = 9 WHERE id = ?").run(item(3));
    });
    const reopened = await openQueueRepository(path);
    try {
      assert.deepEqual(verifyQueueReplay(reopened).mismatches, [
        { scope: "item", id: item(3), detail: "differs" },
      ]);
    } finally {
      await reopened.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("queue events and transitions are append-only in the database itself", async () => {
  const { directory, path } = temporaryDatabase();
  try {
    const repository = await openQueueRepository(path);
    commit(repository, prObserved(1_000, 7, "b"));
    await repository.close();
    withRawDatabase(path, (database) => {
      database.pragma("recursive_triggers = OFF");
      for (const statement of [
        "UPDATE queue_events SET kind = 'pr_closed'",
        "DELETE FROM queue_events",
        `INSERT OR REPLACE INTO queue_events
         SELECT seq, event_id, repository_id, kind, payload_json, payload_digest, 5000, simulated
         FROM queue_events`,
        "UPDATE queue_transitions SET reason = 'shutdown'",
        "DELETE FROM queue_transitions",
        `INSERT OR REPLACE INTO queue_transitions
         SELECT seq, event_seq, entity_type, entity_id, from_state, to_state, 'shutdown', at_ms
         FROM queue_transitions LIMIT 1`,
      ]) {
        assert.throws(() => database.prepare(statement).run(), /is append-only/u, statement);
      }
      const replaceEventId = database.prepare(
        `INSERT OR REPLACE INTO queue_events
         (event_id, repository_id, kind, payload_json, payload_digest, observed_at_ms, simulated)
         SELECT event_id, repository_id, kind, payload_json, payload_digest, 5000, simulated
         FROM queue_events`,
      );
      assert.equal(replaceEventId.run().changes, 0);
      assert.equal(
        database.prepare("SELECT observed_at_ms FROM queue_events").pluck().get(),
        1_000,
      );
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("raw observations are recorded once by id", async () => {
  await withRepository((repository) => {
    const cycle = {
      id: "poll-1",
      repositoryId,
      targetRef: "main",
      scope: "pulls",
      startedAtMs: 1_000,
      finishedAtMs: 1_500,
      outcome: "ok",
      http200: 1,
      http304: 2,
      httpErr: 0,
      partial: false,
      detail: { pages: 1 },
    };
    assert.equal(repository.recordPollCycle(cycle), true);
    assert.equal(repository.recordPollCycle(cycle), false);
    const snapshot = {
      id: "snapshot-1",
      repositoryId,
      prNumber: 7,
      headSha: sha("b"),
      baseRef: "main",
      draft: false,
      mergeableState: "clean",
      readiness: "eligible" as const,
      readinessReason: null,
      mergedAtMs: null,
      mergeCommitSha: null,
      observedAtMs: 1_000,
    };
    assert.equal(repository.recordPrSnapshot(snapshot), true);
    assert.equal(repository.recordPrSnapshot(snapshot), false);
    const observation = {
      id: "check-1",
      repositoryId,
      sha: sha("b"),
      checkRunId: 11,
      workflowRunId: 12,
      runAttempt: 1,
      name: "test",
      appId: 15368,
      eventName: "pull_request",
      status: "completed",
      conclusion: "success",
      headSha: sha("b"),
      mergeSha: null,
      startedAtMs: 900,
      completedAtMs: 990,
      observedAtMs: 1_000,
    };
    assert.equal(repository.recordCiObservation(observation), true);
    assert.equal(repository.recordCiObservation(observation), false);
  });
});

test("the queue schema checks structure, never a closed copy of a runtime vocabulary", () => {
  const sql = readFileSync("migrations/queue/0001_initial.sql", "utf8");
  const lists = [...sql.matchAll(/\bIN\s*\(([^)]*)\)/giu)].map((match) => match[1]);
  assert.ok(lists.length > 0);
  for (const list of lists) assert.equal(list, "0, 1");
  for (const value of [
    ...queueItemStates,
    ...queueBatchStates,
    ...queueReasons,
    ...queueEventKinds,
  ]) {
    assert.equal(sql.includes(`'${value}'`), false, value);
  }
  const tables = [...sql.matchAll(/^CREATE TABLE /gmu)].length;
  assert.equal([...sql.matchAll(/^\) STRICT;$/gmu)].length, tables);
});
