import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { digestJson } from "../engines/contract.js";
import { QueueDeliveryConsumer, queueDeliveryReasonCodes } from "../queue-delivery-consumer.js";
import { QueueCommandLedger } from "../queue-runtime-policy.js";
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
} from "../queue-state-machine.js";
import { type QueueWebhookEventName, recordQueueWebhookDelivery } from "../queue-webhook.js";
import { applyMigrations, loadMigrationStream, migrationStreamDirectory } from "./migrations.js";
import {
  type QueueAppendResult,
  queueDeliveryDispositions,
  queueOutboxKinds,
  queueOutboxStatuses,
  type RecordQueueDeliveryInput,
  type RecordQueueOutboxIntentInput,
} from "./queue-repository.js";
import {
  openQueueRepository,
  QueueEventConflictError,
  QueueStateConflictError,
  type SqliteQueueRepository,
  verifyStoredQueueReplay,
} from "./queue-sqlite-repository.js";
import type { JsonObject } from "./repository.js";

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
  return repository.appendEvent(
    event,
    planRecordedQueueStep(repository.loadSnapshot(event.repositoryId), event),
  );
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
      assert.equal(database.pragma("user_version", { simple: true }), 9);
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
        "queue_deliveries",
        "queue_events",
        "queue_github_pause",
        "queue_items",
        "queue_listed_heads",
        "queue_outbox",
        "queue_ownership",
        "queue_pending_refs",
        "queue_tracked_checks",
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

function delivery(id: string, receivedAtMs = 100): RecordQueueDeliveryInput {
  return {
    id,
    githubDeliveryId: `github-${id}`,
    installationId: "10001",
    repositoryId,
    eventName: "pull_request",
    action: "opened",
    subjectNumber: 42,
    headSha: sha("a"),
    payloadDigest: `sha256:${"b".repeat(64)}`,
    payloadJson: "{}",
    disposition: queueDeliveryDispositions.pending,
    receivedAtMs,
  };
}

test("migration 0004 upgrades a v3 ledger and uses structural delivery checks", async () => {
  const { directory, path } = temporaryDatabase();
  try {
    const migrations = loadMigrationStream(migrationStreamDirectory("queue"));
    withRawDatabase(path, (database) => applyMigrations(database, migrations.slice(0, 3)));
    const repository = await openQueueRepository(path);
    try {
      withRawDatabase(path, (database) => {
        assert.equal(database.pragma("user_version", { simple: true }), 9);
        assert.equal(
          database
            .prepare("SELECT strict FROM pragma_table_list WHERE name = 'queue_deliveries'")
            .pluck()
            .get(),
          1,
        );
        const indexColumns = database
          .prepare("SELECT name FROM pragma_index_info(?) ORDER BY seqno")
          .pluck();
        assert.deepEqual(indexColumns.all("queue_deliveries_repository_disposition_received"), [
          "repository_id",
          "disposition",
          "received_at_ms",
        ]);
        assert.deepEqual(indexColumns.all("queue_deliveries_disposition_received"), [
          "disposition",
          "received_at_ms",
        ]);
        database.exec(`INSERT INTO queue_deliveries (
          id, github_delivery_id, installation_id, repository_id, event_name, payload_digest,
          payload_json, disposition, reason_code, received_at_ms
        ) VALUES (
          'new', 'github-new', '1', '2', 'future_event', 'sha256:${"b".repeat(64)}',
          '{}', 'future_disposition', 'future_reason', 0
        )`);
      });
      for (const invalid of [
        { id: "" },
        { githubDeliveryId: "" },
        { installationId: "" },
        { repositoryId: "" },
        { eventName: "invalid-name" },
        { action: "" },
        { subjectNumber: 0 },
        { headSha: sha("G") },
        { payloadDigest: `sha256:${"b".repeat(63)}G` },
        { payloadJson: "broken" },
        { reasonCode: "Invalid" },
        { receivedAtMs: -1 },
        { processedAtMs: 99 },
      ]) {
        assert.throws(() => repository.recordDelivery({ ...delivery("invalid"), ...invalid }), {
          code: "SQLITE_CONSTRAINT_CHECK",
        });
      }
    } finally {
      await repository.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("queue deliveries deduplicate by GitHub delivery ID and detect digest conflicts", async () => {
  await withRepository((repository) => {
    const original = delivery("first");
    const duplicate = { ...original, id: "redelivery", receivedAtMs: 200 };
    assert.deepEqual(repository.recordDelivery(original), {
      status: "recorded",
      id: original.id,
      disposition: "pending",
    });
    assert.deepEqual(repository.recordDelivery(duplicate), {
      status: "duplicate",
      id: original.id,
      disposition: "pending",
    });
    assert.throws(
      () =>
        repository.recordDelivery({
          ...duplicate,
          payloadDigest: `sha256:${"c".repeat(64)}`,
        }),
      QueueEventConflictError,
    );
    assert.deepEqual(repository.listPendingDeliveries(), [
      { ...original, reasonCode: null, processedAtMs: null },
    ]);
  });
});

test("pending queue deliveries are ordered and only decided once", async () => {
  await withRepository((repository, path) => {
    repository.recordDelivery(delivery("later", 200));
    repository.recordDelivery(delivery("first"));
    repository.recordDelivery(delivery("second"));
    repository.recordDelivery({ ...delivery("ignored", 0), disposition: "ignored" });
    const pendingIds = (limit?: number) =>
      repository.listPendingDeliveries(limit).map(({ id }) => id);
    assert.deepEqual(pendingIds(), ["first", "second", "later"]);
    assert.deepEqual(pendingIds(2), ["first", "second"]);
    assert.deepEqual(pendingIds(0), []);
    assert.throws(() => pendingIds(-1), RangeError);
    assert.throws(() => repository.markDeliveryProcessed("first", "processed", 99), {
      code: "SQLITE_CONSTRAINT_CHECK",
    });
    const shaB = "b".repeat(40);
    assert.equal(repository.markDeliveryProcessed("first", "processed", 110), true);
    assert.equal(repository.markDeliveryProcessed("first", "ignored", 120), false);
    assert.throws(
      () => repository.markDeliveryProcessed("second", "ignored", 120, "out_of_scope", "bad-sha"),
      RangeError,
    );
    assert.equal(
      repository.markDeliveryProcessed("second", "ignored", 120, "out_of_scope", shaB),
      true,
    );
    assert.equal(repository.markDeliveryProcessed("missing", "processed", 120), false);
    assert.deepEqual(pendingIds(), ["later"]);
    assert.deepEqual(repository.recordDelivery(delivery("first")), {
      status: "duplicate",
      id: "first",
      disposition: "processed",
    });
    withRawDatabase(path, (database) => {
      assert.deepEqual(
        database
          .prepare(
            "SELECT id, disposition, reason_code, processed_at_ms, head_sha FROM queue_deliveries WHERE processed_at_ms IS NOT NULL ORDER BY rowid",
          )
          .all(),
        [
          {
            id: "first",
            disposition: "processed",
            reason_code: null,
            processed_at_ms: 110,
            head_sha: "a".repeat(40),
          },
          {
            id: "second",
            disposition: "ignored",
            reason_code: "out_of_scope",
            processed_at_ms: 120,
            head_sha: shaB,
          },
        ],
      );
    });
  });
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

test("head observations merge poll sightings with pull request webhooks in time order", async () => {
  await withRepository((repository) => {
    const snapshot = {
      id: "snapshot-a",
      repositoryId,
      prNumber: 42,
      headSha: sha("a"),
      baseRef: "main",
      draft: false,
      mergeableState: "clean",
      readiness: "eligible" as const,
      readinessReason: null,
      mergedAtMs: null,
      mergeCommitSha: null,
      observedAtMs: 100,
    };
    repository.recordDelivery({
      ...delivery("opened", 50),
      action: "opened",
      headSha: sha("a"),
    });
    repository.recordPrSnapshot(snapshot);
    repository.recordPrSnapshot({ ...snapshot, observedAtMs: 400 });
    repository.recordDelivery({
      ...delivery("push", 300),
      action: "synchronize",
      headSha: sha("b"),
      payloadJson: JSON.stringify({ sender: { id: 30003 } }),
    });
    repository.recordDelivery({
      ...delivery("legacy-push", 350),
      action: "synchronize",
      headSha: sha("b"),
    });
    repository.recordDelivery({ ...delivery("other-pull", 200), subjectNumber: 43 });
    repository.recordDelivery({
      ...delivery("comment", 250),
      eventName: "issue_comment",
      action: "created",
      headSha: null,
    });
    assert.deepEqual(repository.listPrHeadObservations(repositoryId, 42), [
      { headSha: sha("a"), atMs: 50, synchronize: false, opened: true, senderId: null },
      { headSha: sha("a"), atMs: 100, synchronize: false, opened: false, senderId: null },
      { headSha: sha("b"), atMs: 300, synchronize: true, opened: false, senderId: "30003" },
      { headSha: sha("b"), atMs: 350, synchronize: true, opened: false, senderId: null },
      { headSha: sha("a"), atMs: 400, synchronize: false, opened: false, senderId: null },
    ]);
    assert.deepEqual(repository.listPrHeadObservations("99999", 42), []);
  });
});

test("listed heads retain the current run and the last conflicting sighting across restarts", async () => {
  const { directory, path } = temporaryDatabase();
  try {
    let repository = await openQueueRepository(path);
    try {
      const record = (head: string, at: number) =>
        repository.recordListedHeads(repositoryId, new Map([[42, sha(head)]]), at);
      record("a", 100);
      record("b", 200);
      record("b", 250);
      record("a", 300);
      record("a", 400);
      record("a", 500);
      repository.recordListedHeads("99999", new Map([[42, sha("b")]]), 600);
      assert.throws(() =>
        repository.recordListedHeads(
          repositoryId,
          new Map([
            [42, sha("c")],
            [43, "bad"],
          ]),
          700,
        ),
      );
    } finally {
      await repository.close();
    }
    repository = await openQueueRepository(path);
    try {
      const listed = (head: string, atMs: number) => ({
        headSha: sha(head),
        atMs,
        synchronize: false,
        opened: false,
        senderId: null,
      });
      assert.deepEqual(repository.listPrHeadObservations(repositoryId, 42), [
        listed("b", 250),
        listed("a", 300),
        listed("a", 500),
      ]);
      assert.deepEqual(repository.listPrHeadObservations("99999", 42), [listed("b", 600)]);
      assert.deepEqual(repository.listPrHeadObservations(repositoryId, 43), []);
    } finally {
      await repository.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function dropPollingTables(database: Database.Database): void {
  database.exec("DROP TABLE queue_listed_heads; DROP TABLE queue_tracked_checks");
}

test("migration 0009 tracks only open queue checks, including waiting and evicted heads", async () => {
  const { directory, path } = temporaryDatabase();
  try {
    let repository = await openQueueRepository(path);
    try {
      commit(repository, prObserved(100, 1, "a"));
      commit(
        repository,
        prObserved(101, 2, "b", {
          readiness: "blocked",
          readinessReason: "required_check_pending",
        }),
      );
      commit(repository, prObserved(102, 3, "c"));
      commit(
        repository,
        queueEvent(103, {
          kind: "item_evicted",
          payload: { itemId: item(3), reason: "singleton_failure_confirmed" },
        }),
      );
      // The old writer could fail withdrawing this check after recording the opt-out.
      commit(repository, prObserved(104, 4, "d"));
      commit(
        repository,
        prObserved(105, 4, "d", { readiness: "blocked", readinessReason: "not_opted_in" }),
      );
      commit(repository, prObserved(106, 5, "e"));
      commit(
        repository,
        queueEvent(107, {
          kind: "pr_closed",
          payload: { prNumber: 5, mergedAtMs: null, mergeCommitSha: null },
        }),
      );
      commit(
        repository,
        prObserved(108, 6, "f", { readiness: "blocked", readinessReason: "not_opted_in" }),
      );
      commit(repository, prObserved(109, 7, "a", { baseRef: "release" }));
      commit(repository, prObserved(110, 8, "a"));
      commit(
        repository,
        prObserved(111, 8, "b", { readiness: "blocked", readinessReason: "not_opted_in" }),
      );
    } finally {
      await repository.close();
    }
    withRawDatabase(path, (database) => {
      dropPollingTables(database);
      database.exec("DELETE FROM schema_migrations WHERE version = 9; PRAGMA user_version = 8");
    });
    repository = await openQueueRepository(path);
    try {
      assert.deepEqual(repository.listTrackedChecks(repositoryId, "main"), [1, 2, 3, 4]);
      assert.deepEqual(repository.listTrackedChecks(repositoryId, "release"), [7]);
      repository.trackCheck(repositoryId, "main", 1, false);
      repository.trackCheck(repositoryId, "main", 1, false);
      repository.trackCheck(repositoryId, "main", 9, true);
      repository.trackCheck(repositoryId, "main", 9, true);
      repository.trackCheck(repositoryId, "main", 4, false);
      repository.trackCheck("99999", "main", 1, true);
    } finally {
      await repository.close();
    }
    repository = await openQueueRepository(path);
    try {
      assert.deepEqual(repository.listTrackedChecks(repositoryId, "main"), [2, 3, 9]);
      assert.deepEqual(repository.listTrackedChecks("99999", "main"), [1]);
      assert.deepEqual(repository.listTrackedChecks(repositoryId, "release"), [7]);
    } finally {
      await repository.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("deliveries are listed by settlement reason in receipt order", async () => {
  await withRepository((repository) => {
    repository.recordDelivery(delivery("late", 300));
    repository.recordDelivery(delivery("early", 100));
    repository.recordDelivery(delivery("unrelated", 200));
    repository.markDeliveryProcessed("late", "processed", 400, "command_authorized");
    repository.markDeliveryProcessed("early", "processed", 400, "command_authorized");
    repository.markDeliveryProcessed("unrelated", "ignored", 400, "command_unauthorized");
    const authorized = repository.listDeliveriesWithReason(repositoryId, "command_authorized");
    assert.deepEqual(
      authorized.map(({ id }) => id),
      ["early", "late"],
    );
    assert.deepEqual(repository.listDeliveriesWithReason("99999", "command_authorized"), []);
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
    const snapshot = repository.loadSnapshot(repositoryId);
    assert.equal(snapshot.items.get(item(1))?.state, "landed");
    assert.equal(snapshot.items.get(item(1))?.simulated, false);
    assert.equal(snapshot.batches.get("mixed-provenance")?.state, "superseded");
    assert.equal(snapshot.batches.get("mixed-provenance")?.simulated, true);
    assert.deepEqual(repository.verifyReplay(repositoryId).mismatches, []);
  });
});

test("a batch composition resolves members to pull requests in batch order", async () => {
  await withRepository((repository) => {
    commit(repository, prObserved(1_000, 2, "b"));
    commit(repository, prObserved(1_001, 1, "c"));
    commit(
      repository,
      queueEvent(2_000, {
        kind: "batch_assembly_started",
        payload: {
          batchId: "composed",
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
    );
    const composition = repository.getBatch(repositoryId, "composed");
    assert.deepEqual(
      composition?.batch,
      repository.loadSnapshot(repositoryId).batches.get("composed"),
    );
    assert.deepEqual(composition?.members, [
      { itemId: item(1), prNumber: 1, headSha: sha("c") },
      { itemId: item(2), prNumber: 2, headSha: sha("b") },
    ]);
    assert.equal(repository.getBatch(repositoryId, "absent"), undefined);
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
    const plan = planRecordedQueueStep(repository.loadSnapshot(repositoryId), event);
    assert.deepEqual(repository.appendEvent(event), { status: "appended", seq: 1, plan });
    assert.deepEqual(commit(repository, event), { status: "duplicate", seq: 1 });
    assert.equal(repository.listEvents(repositoryId).length, 1);
    assert.equal(repository.listTransitions(repositoryId).length, 2);
    assert.throws(() => commit(repository, prObserved(1_000, 7, "c")), QueueEventConflictError);
    assert.equal(repository.listEvents(repositoryId).length, 1);
    assert.equal(repository.listTransitions(repositoryId).length, 2);
    const stored = repository.loadSnapshot(repositoryId).items.get(item(7));
    assert.equal(stored?.state, "queued");
    assert.equal(stored?.stateVersion, 2);
  });
});

test("a plan computed against a stale version rolls back the whole event", async () => {
  await withRepository((repository) => {
    commit(repository, prObserved(1_000, 7, "b"));
    const stale = repository.loadSnapshot(repositoryId);
    commit(
      repository,
      prObserved(2_000, 7, "b", { readiness: "blocked", readinessReason: "missing_approval" }),
    );
    const event = prObserved(3_000, 7, "c");
    assert.throws(
      () => repository.appendEvent(event, planRecordedQueueStep(stale, event)),
      QueueStateConflictError,
    );
    assert.equal(repository.listEvents(repositoryId).length, 2);
    assert.equal(repository.listTransitions(repositoryId).length, 3);
    assert.equal(repository.loadSnapshot(repositoryId).items.size, 1);
    // The same event planned against the current state is accepted afterwards.
    assert.equal(commit(repository, event).status, "appended");
    assert.equal(repository.loadSnapshot(repositoryId).items.get(item(7, 2))?.state, "queued");
  });
});

test("a plan must use the event observation time as its clock", async () => {
  await withRepository((repository) => {
    const event = prObserved(1_000, 7, "b");
    const plan = planQueueStep(repository.loadSnapshot(repositoryId), event, 1_001);
    assert.throws(() => repository.appendEvent(event, plan), /does not belong to event/u);
    assert.equal(repository.listEvents(repositoryId).length, 0);
  });
});

test("base advancement rejects a plan missing newly created batches and replays in stable order", async () => {
  await withRepository((repository) => {
    commit(repository, prObserved(1_000, 7, "b"));
    const advance = queueEvent(4_000, {
      kind: "base_advanced",
      payload: { targetRef: "main", sha: sha("c") },
    });
    const stale = planRecordedQueueStep(repository.loadSnapshot(repositoryId), advance);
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
    assert.equal(repository.listEvents(repositoryId).length, 3);
    assert.equal(commit(repository, advance).status, "appended");
    assert.deepEqual(repository.verifyReplay(repositoryId).mismatches, []);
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
      assert.deepEqual(repository.verifyReplay(repositoryId).mismatches, []);
      assert.deepEqual(
        replayQueueEvents(repository.listEvents(repositoryId).map(({ event }) => event)),
        repository.loadSnapshot(repositoryId),
      );
      const snapshot = repository.loadSnapshot(repositoryId);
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
      assert.deepEqual(reopened.verifyReplay(repositoryId).mismatches, [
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

test("landing check recovery uses the last complete poll on the same repository and branch", async () => {
  await withRepository((repository) => {
    const anchor = () => repository.lastCompletedPollStart(repositoryId, "main");
    const cycle = {
      id: "partial",
      repositoryId,
      targetRef: "main",
      scope: "poll",
      startedAtMs: 2_000,
      finishedAtMs: 2_500,
      outcome: "partial",
      http200: 1,
      http304: 0,
      httpErr: 1,
      partial: true,
      detail: null,
    };
    assert.equal(anchor(), null);
    repository.recordPollCycle(cycle);
    assert.equal(anchor(), 2_000);
    const complete = { ...cycle, outcome: "ok", partial: false, httpErr: 0 };
    repository.recordPollCycle({ ...complete, id: "other", repositoryId: "99999" });
    repository.recordPollCycle({ ...complete, id: "branch", targetRef: "release" });
    repository.recordPollCycle({ ...complete, id: "running", finishedAtMs: null });
    repository.recordPollCycle({
      ...complete,
      id: "before",
      startedAtMs: 1_000,
      finishedAtMs: 1_200,
    });
    assert.equal(anchor(), 1_000);
    repository.recordPollCycle({
      ...complete,
      id: "after",
      startedAtMs: 3_000,
      finishedAtMs: 3_500,
    });
    assert.equal(anchor(), 3_000);
  });
});

test("raw observations are recorded once by id and only their owner can refresh them", async () => {
  await withRepository((repository, path) => {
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
    const foreign = { repositoryId: "30003", observedAtMs: 2_000 };
    assert.equal(repository.recordPrSnapshot({ ...snapshot, ...foreign }), false);
    withRawDatabase(path, (database) => {
      assert.equal(
        database.prepare("SELECT last_seen_at_ms FROM pr_snapshots").pluck().get(),
        1_000,
      );
    });
  });
});

function intent(
  id: string,
  overrides: Partial<RecordQueueOutboxIntentInput> = {},
): RecordQueueOutboxIntentInput {
  return {
    id,
    repositoryId,
    batchId: `batch-${id}`,
    kind: queueOutboxKinds.landRef,
    targetRef: "refs/heads/main",
    expectedOldSha: sha("a"),
    newSha: sha("b"),
    payloadJson: '{"members":[7]}',
    createdAtMs: 1_000,
    ...overrides,
  };
}

test("repositories sharing a ledger isolate identical pull requests, candidates, and landings", async () => {
  await withRepository((repository, path) => {
    const other = "30003";
    const batch = "batch-a";
    const otherBatch = "batch-b";
    const append = (repo: string, at: number, body: QueueEventBody) => {
      const result = commit(repository, {
        ...queueEvent(at, body),
        repositoryId: repo,
        eventId: `${repo}:${at}`,
        simulated: false,
      });
      assert.equal(result.status, "appended");
      return result.plan.ignoredReason;
    };
    const observe = prObserved(1_000, 7, "b");
    const assembly = (batchId: string, member: string, parentBatchId: string | null = null) =>
      ({
        kind: "batch_assembly_started",
        payload: {
          batchId,
          targetRef: "main",
          scenarioId: "active",
          attemptKind: "speculative",
          laneKey: "global",
          parentBatchId,
          baseSha: sha("a"),
          memberItemIds: [member],
          depth: 0,
          authorDateMs: 2_000,
        },
      }) satisfies QueueEventBody;
    for (const [repo, batchId] of [
      [repositoryId, batch],
      [other, otherBatch],
    ] as const) {
      commit(repository, { ...observe, repositoryId: repo, eventId: `pr:${repo}` });
      assert.equal(append(repo, 2_000, assembly(batchId, queueItemId(repo, 7, 1))), null);
      assert.equal(
        append(repo, 2_100, {
          kind: "batch_built",
          payload: { batchId, treeSha: sha("d"), batchSha: sha("c"), ortDurationMs: 42 },
        }),
        null,
      );
      assert.equal(
        append(repo, 2_200, { kind: "batch_testing_started", payload: { batchId } }),
        null,
      );
    }

    const otherItem = queueItemId(other, 7, 1);
    const before = repository.loadSnapshot(other);
    assert.deepEqual([...before.items.keys()], [otherItem]);
    assert.deepEqual([...before.batches.keys()], [otherBatch]);
    const own = repository.loadSnapshot(repositoryId);
    assert.deepEqual([...own.items.keys()], [item(7)]);
    assert.deepEqual([...own.batches.keys()], [batch]);
    assert.deepEqual(repository.getBatch(other, otherBatch)?.members, [
      { itemId: otherItem, prNumber: 7, headSha: sha("b") },
    ]);

    assert.equal(repository.getBatch(repositoryId, otherBatch), undefined);
    assert.equal(repository.getPendingRef(repositoryId, otherBatch), undefined);
    assert.equal(
      append(repositoryId, 2_300, {
        kind: "item_evicted",
        payload: { itemId: otherItem, reason: "member_withdrawn" },
      }),
      "unknown_item",
    );
    assert.equal(
      append(repositoryId, 2_400, {
        kind: "batch_checks_passed",
        payload: { batchId: otherBatch },
      }),
      "unknown_batch",
    );
    assert.equal(
      append(repositoryId, 2_500, assembly("foreign-member", otherItem)),
      "unknown_item",
    );
    assert.equal(
      append(repositoryId, 2_600, assembly("foreign-parent", item(7), otherBatch)),
      "unknown_batch",
    );
    assert.throws(
      () => append(repositoryId, 2_700, assembly(otherBatch, item(7))),
      QueueStateConflictError,
    );
    assert.deepEqual(repository.loadSnapshot(repositoryId), own);
    assert.deepEqual(repository.loadSnapshot(other), before);

    const intentA = intent("land-a", { batchId: batch, newSha: sha("c") });
    const intentB = intent("land-b", {
      repositoryId: other,
      batchId: otherBatch,
      newSha: sha("c"),
    });
    assert.equal(repository.recordOutboxIntent(intentA).status, "recorded");
    const recordedB = repository.recordOutboxIntent(intentB).record;
    assert.deepEqual(
      repository.listUnresolvedOutbox(repositoryId).map(({ id }) => id),
      [intentA.id],
    );
    assert.deepEqual(repository.listUnresolvedOutbox(other), [recordedB]);
    assert.equal(repository.getOutboxIntent(repositoryId, intentB.id), undefined);
    assert.equal(repository.markOutboxReceiptPending(repositoryId, intentB.id, 3_000), false);
    assert.equal(
      repository.resolveOutbox(repositoryId, intentB.id, "landed", 3_000, sha("c")),
      false,
    );
    assert.throws(
      () => repository.recordOutboxIntent({ ...intentB, repositoryId }),
      QueueEventConflictError,
    );
    assert.throws(
      () => repository.recordOutboxIntent(intent("foreign-batch", { batchId: otherBatch })),
      /belongs to another repository/u,
    );
    assert.equal(
      repository.resolveOutbox(repositoryId, intentA.id, "landed", 3_000, sha("c")),
      true,
    );
    assert.deepEqual(
      repository.listLandedOutbox(repositoryId, "refs/heads/main").map(({ id }) => id),
      [intentA.id],
    );
    assert.deepEqual(repository.listLandedOutbox(other, "refs/heads/main"), []);
    assert.deepEqual(repository.listUnresolvedOutbox(other), [recordedB]);

    repository.clearPendingRef(repositoryId, otherBatch);
    repository.clearPendingRef(repositoryId, batch);
    assert.equal(repository.getPendingRef(repositoryId, batch), undefined);
    assert.deepEqual(repository.getPendingRef(other, otherBatch), {
      id: otherBatch,
      laneKey: "global",
      batchSha: sha("c"),
    });
    assert.equal(
      append(repositoryId, 3_100, {
        kind: "batch_superseded",
        payload: { batchId: batch, reason: "queue_mode_changed" },
      }),
      null,
    );
    assert.equal(repository.loadSnapshot(repositoryId).batches.get(batch)?.state, "superseded");
    assert.deepEqual(repository.loadSnapshot(other), before);

    assert.deepEqual(repository.verifyReplay(repositoryId), {
      eventCount: 9,
      transitionCount: 8,
      mismatches: [],
    });
    assert.deepEqual(repository.verifyReplay(other), {
      eventCount: 4,
      transitionCount: 6,
      mismatches: [],
    });
    assert.deepEqual(verifyStoredQueueReplay(path), {
      eventCount: 13,
      transitionCount: 14,
      mismatches: [],
    });
  });
});

test("migration 0007 compacts a populated v0.19.0 ledger and preserves delivery and replay behavior", async (t) => {
  const { directory, path } = temporaryDatabase();
  const originalPath = join(directory, "before.sqlite");
  const ledgerBytes = (file: string): number =>
    statSync(file).size + (statSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0);
  const extra = "webhook data".repeat(5_000);
  const scope = { installation: { id: 10001 }, repository: { id: 20002 } };
  const push = { ...scope, ref: "refs/heads/main", after: sha("b"), extra };
  const comment = (body: string, id: number) => ({
    ...scope,
    action: "created",
    issue: { number: 42, pull_request: {} },
    comment: {
      id,
      body,
      created_at: new Date(id * 1_000).toISOString(),
      user: { id: "30003", login: "maintainer", type: "User", extra },
      extra,
    },
  });
  const receive = (
    repository: SqliteQueueRepository,
    id: string,
    eventName: QueueWebhookEventName,
    payload: JsonObject,
  ) =>
    recordQueueWebhookDelivery({
      repository,
      deliveryId: `github-${id}`,
      eventName,
      payload,
      rawBody: Buffer.from(JSON.stringify(payload, null, 2)),
      receivedAtMs: 200,
      nextId: () => `new-${id}`,
    });
  try {
    const migrationHistory = (database: Database.Database): unknown[] =>
      database.prepare("SELECT * FROM schema_migrations ORDER BY version").all();
    const deliveryMetadata = (database: Database.Database): unknown[] =>
      database
        .prepare(`SELECT id, github_delivery_id, installation_id, repository_id, event_name,
        action, subject_number, head_sha, payload_digest, disposition, reason_code,
        received_at_ms, processed_at_ms FROM queue_deliveries ORDER BY rowid`)
        .all();
    const before = new Database(originalPath);
    let history: unknown[];
    let metadata: unknown[];
    try {
      before.pragma("foreign_keys = ON");
      const migrations = loadMigrationStream(migrationStreamDirectory("queue"));
      for (const { sql } of migrations.filter(({ version }) => version <= 6)) before.exec(sql);
      before.exec(
        readFileSync(new URL("../../fixtures/queue-ledger/v0.19.0.sql", import.meta.url), "utf8"),
      );
      history = migrationHistory(before);
      assert.equal(history.length, 6);
      before.pragma("journal_mode = WAL");
      const insert = before.prepare(`INSERT INTO queue_deliveries (
        id, github_delivery_id, installation_id, repository_id, event_name, action,
        subject_number, head_sha, payload_digest, payload_json, disposition, reason_code,
        received_at_ms, processed_at_ms
      ) VALUES (?, ?, '10001', '20002', ?, ?, ?, ?, ?, ?, ?, ?, 100, ?)`);
      const settle = (
        id: string,
        event: QueueWebhookEventName,
        payload: JsonObject,
        disposition: "pending" | "processed" | "ignored",
        reason: string | null,
        head: string | null = null,
      ) =>
        insert.run(
          id,
          `github-${id}`,
          event,
          payload.action ?? null,
          event === "push" ? null : 42,
          head,
          digestJson(payload),
          JSON.stringify(payload),
          disposition,
          reason,
          disposition === "pending" ? null : 101,
        );
      before.transaction(() => {
        settle(
          "enqueue",
          "issue_comment",
          comment("/grom queue", 1),
          "processed",
          "command_authorized",
        );
        settle(
          "dequeue",
          "issue_comment",
          comment("/grom dequeue\n", 2),
          "processed",
          "command_authorized",
        );
        settle(
          "pending-command",
          "issue_comment",
          comment("/grom queue status", 3),
          "pending",
          null,
        );
        settle("pending-push", "push", push, "pending", null, push.after);
        for (let index = 0; index < 32; index += 1) {
          settle(
            `ignored-${index}`,
            "issue_comment",
            comment(extra, index + 10),
            "ignored",
            "not_queue_command",
          );
          settle(
            `processed-${index}`,
            "pull_request",
            { ...scope, action: "opened", extra },
            "processed",
            "wake_triggered",
            sha("b"),
          );
        }
      })();
      metadata = deliveryMetadata(before);
      before.pragma("wal_checkpoint(TRUNCATE)");
    } finally {
      before.close();
    }
    copyFileSync(originalPath, path);
    const beforeBytes = ledgerBytes(path);
    assert.ok(beforeBytes > 4_000_000);

    assert.deepEqual(verifyStoredQueueReplay(path, repositoryId), {
      eventCount: 6,
      transitionCount: 8,
      mismatches: [],
    });
    const repository = await openQueueRepository(path);
    try {
      assert.deepEqual(repository.verifyReplay(repositoryId), {
        eventCount: 6,
        transitionCount: 8,
        mismatches: [],
      });
      assert.equal(repository.loadSnapshot(repositoryId).items.get(item(7))?.state, "batched");
      assert.equal(repository.getBatch(repositoryId, "release-batch")?.batch.state, "landing");
      const unresolved = repository.listUnresolvedOutbox(repositoryId);
      assert.deepEqual(
        unresolved.map(({ id, status, expectedOldSha, newSha, updatedAtMs }) => ({
          id,
          status,
          expectedOldSha,
          newSha,
          updatedAtMs,
        })),
        [
          {
            id: "land:20002:release-batch",
            status: "receipt_pending",
            expectedOldSha: sha("a"),
            newSha: sha("c"),
            updatedAtMs: 2_600,
          },
        ],
      );
      assert.deepEqual(repository.getPendingRef(repositoryId, "release-batch"), {
        id: "release-batch",
        laneKey: "global",
        batchSha: sha("c"),
      });
      assert.deepEqual(
        repository.listPrHeadObservations(repositoryId, 42),
        Array.from({ length: 32 }, () => ({
          headSha: sha("b"),
          atMs: 100,
          synchronize: false,
          opened: true,
          senderId: null,
        })),
      );
      for (const [id, event, payload] of [
        ["ignored-0", "issue_comment", comment(extra, 10)],
        ["pending-push", "push", push],
      ] as const) {
        assert.deepEqual(receive(repository, id, event, payload), {
          status: "duplicate",
          id,
          disposition: id === "ignored-0" ? "ignored" : "pending",
        });
        assert.throws(
          () => receive(repository, id, event, { ...payload, extra: "different" }),
          QueueEventConflictError,
        );
      }
      assert.deepEqual(receive(repository, "fresh-push", "push", push), {
        status: "recorded",
        id: "new-fresh-push",
        disposition: "pending",
      });
    } finally {
      await repository.close();
    }
    withRawDatabase(path, (database) => {
      assert.equal(database.pragma("user_version", { simple: true }), 9);
      assert.deepEqual(migrationHistory(database).slice(0, 6), history);
      assert.deepEqual(deliveryMetadata(database).slice(0, metadata.length), metadata);
      assert.equal(
        database
          .prepare(`SELECT count(*) FROM queue_deliveries
        WHERE (id LIKE 'ignored-%' OR id LIKE 'processed-%') AND payload_json = '{}'`)
          .pluck()
          .get(),
        64,
      );
      assert.deepEqual(database.pragma("foreign_key_check"), []);
      database.exec("VACUUM");
      database.pragma("wal_checkpoint(TRUNCATE)");
    });
    const afterBytes = ledgerBytes(path);
    t.diagnostic(`Compacted fixture DB + WAL: ${beforeBytes} -> ${afterBytes} bytes`);
    assert.ok(beforeBytes > 10 * afterBytes);
    assert.deepEqual(verifyStoredQueueReplay(path, repositoryId).mismatches, []);

    const reopened = await openQueueRepository(path);
    try {
      const commands = new QueueCommandLedger();
      commands.restore(
        reopened.listDeliveriesWithReason(repositoryId, queueDeliveryReasonCodes.commandAuthorized),
      );
      assert.deepEqual(commands.facts(42), [
        { command: "enqueue", boundHeadSha: "" },
        { command: "remove", boundHeadSha: "" },
      ]);
      assert.deepEqual(
        reopened.listPendingDeliveries().map(({ id }) => id),
        ["pending-command", "pending-push", "new-fresh-push"],
      );
      for (const push of reopened
        .listPendingDeliveries()
        .filter(({ eventName }) => eventName === "push")) {
        assert.deepEqual(JSON.parse(push.payloadJson), { ref: "refs/heads/main" });
      }
      const consumer = new QueueDeliveryConsumer({
        repository: reopened,
        repositoryIds: [repositoryId],
        debounceMs: 0,
        maxDebounceMs: 0,
        webhookGapMs: 1_000,
        now: () => 200,
      });
      assert.deepEqual(consumer.poll(), { claimed: 3, ignored: 0 });
      const [wake] = consumer.takeDue();
      assert.ok(wake);
      assert.deepEqual(
        wake.commands.map(({ command, commentId, actorId }) => ({
          command,
          commentId,
          actorId,
        })),
        [{ command: "status", commentId: "3", actorId: "30003" }],
      );
    } finally {
      await reopened.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("migration 0005 adds a strict outbox with structural checks on a v4 ledger", async () => {
  const { directory, path } = temporaryDatabase();
  try {
    const migrations = loadMigrationStream(migrationStreamDirectory("queue"));
    withRawDatabase(path, (database) => applyMigrations(database, migrations.slice(0, 4)));
    const repository = await openQueueRepository(path);
    try {
      withRawDatabase(path, (database) => {
        assert.equal(database.pragma("user_version", { simple: true }), 9);
        assert.equal(
          database
            .prepare("SELECT strict FROM pragma_table_list WHERE name = 'queue_outbox'")
            .pluck()
            .get(),
          1,
        );
        // Future vocabulary entries need no migration.
        database.exec(`INSERT INTO queue_outbox (
          id, repository_id, batch_id, kind, target_ref, expected_old_sha, new_sha,
          payload_json, payload_digest, status, created_at_ms, updated_at_ms
        ) VALUES (
          'future', '2', 'b', 'future_kind', 'refs/heads/main', '${sha("a")}', '${sha("b")}',
          '{}', 'sha256:${"c".repeat(64)}', 'future_status', 0, 0
        )`);
      });
      for (const invalid of [
        { id: "" },
        { repositoryId: "" },
        { batchId: "" },
        { targetRef: "main" },
        { expectedOldSha: sha("G") },
        { newSha: "b".repeat(39) },
        { newSha: sha("a") },
        { payloadJson: "broken" },
        { createdAtMs: -1 },
      ]) {
        const input = intent(`invalid-${Object.keys(invalid).join()}`, invalid);
        assert.throws(() => repository.recordOutboxIntent(input), {
          code: "SQLITE_CONSTRAINT_CHECK",
        });
      }
    } finally {
      await repository.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("migration 0006 seeds cleanup for older batches that reached testing", async () => {
  const { directory, path } = temporaryDatabase();
  try {
    const repository = await openQueueRepository(path);
    try {
      commit(repository, prObserved(1_000, 1, "b"));
      commit(repository, prObserved(1_001, 2, "c"));
      for (const [index, batchId] of ["tested", "built-only"].entries()) {
        const at = 2_000 + index * 10;
        const batch = (atMs: number, body: QueueEventBody) =>
          commit(repository, { ...queueEvent(atMs, body), simulated: false });
        batch(at, {
          kind: "batch_assembly_started",
          payload: {
            batchId,
            targetRef: "main",
            scenarioId: "canary",
            attemptKind: "speculative",
            laneKey: "global",
            parentBatchId: null,
            baseSha: sha("a"),
            memberItemIds: [item(index + 1)],
            depth: 0,
            authorDateMs: at,
          },
        });
        batch(at + 1, {
          kind: "batch_built",
          payload: { batchId, treeSha: sha("e"), batchSha: sha("f"), ortDurationMs: 1 },
        });
        if (batchId === "tested")
          batch(at + 2, { kind: "batch_testing_started", payload: { batchId } });
        batch(at + 3, {
          kind: "batch_superseded",
          payload: { batchId, reason: "queue_mode_changed" },
        });
      }
    } finally {
      await repository.close();
    }

    // Re-create the v5 layout while keeping its event and batch history.
    withRawDatabase(path, (database) => {
      database.exec("DROP TABLE queue_pending_refs");
      database.exec("ALTER TABLE queue_deliveries DROP COLUMN digest_is_raw");
      dropPollingTables(database);
      database.exec("DROP TRIGGER queue_outbox_receipt_once");
      database.exec("ALTER TABLE queue_outbox DROP COLUMN receipt_ref");
      database.exec("ALTER TABLE queue_outbox DROP COLUMN landed_base_sha");
      database.prepare("DELETE FROM schema_migrations WHERE version > 5").run();
      database.pragma("user_version = 5");
    });
    const upgraded = await openQueueRepository(path);
    try {
      assert.deepEqual(upgraded.listFinishedPendingRefs(repositoryId, "main"), [
        { id: "tested", laneKey: "global", batchSha: sha("f") },
      ]);
      upgraded.clearPendingRef(repositoryId, "tested");
    } finally {
      await upgraded.close();
    }
    const reopened = await openQueueRepository(path);
    try {
      assert.deepEqual(reopened.listFinishedPendingRefs(repositoryId, "main"), []);
    } finally {
      await reopened.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("outbox intents are durable, idempotent, and serialize landings per target", async () => {
  const { directory, path } = temporaryDatabase();
  try {
    let repository = await openQueueRepository(path);
    try {
      const first = repository.recordOutboxIntent(intent("land-1"));
      assert.equal(first.status, "recorded");
      assert.equal(first.record.status, queueOutboxStatuses.pending);
      assert.deepEqual(repository.recordOutboxIntent(intent("land-1")), {
        status: "duplicate",
        record: first.record,
      });
      for (const changed of [
        { newSha: sha("c") },
        { payloadJson: '{"members":[8]}' },
        { targetRef: "refs/heads/release" },
      ]) {
        assert.throws(
          () => repository.recordOutboxIntent(intent("land-1", changed)),
          QueueEventConflictError,
        );
      }
      // The same batch cannot carry a second landing intent under another id.
      assert.throws(
        () => repository.recordOutboxIntent(intent("land-x", { batchId: "batch-land-1" })),
        QueueEventConflictError,
      );
      assert.throws(() => repository.recordOutboxIntent(intent("land-2")), QueueStateConflictError);
      // Other target branches stay independent.
      repository.recordOutboxIntent(intent("release", { targetRef: "refs/heads/release" }));
    } finally {
      await repository.close();
    }

    // A restart still sees the unresolved intent and its exact plan.
    repository = await openQueueRepository(path);
    try {
      assert.deepEqual(
        repository.listUnresolvedOutbox(repositoryId).map(({ id }) => id),
        ["land-1", "release"],
      );
      assert.deepEqual(repository.listUnresolvedOutbox("other"), []);
      assert.equal(repository.markOutboxReceiptPending(repositoryId, "land-1", 900), true);
      const pending = repository.getOutboxIntent(repositoryId, "land-1");
      assert.equal(pending?.status, queueOutboxStatuses.receiptPending);
      assert.equal(pending?.updatedAtMs, 1_000);
      assert.equal(pending?.resolvedAtMs, null);
      assert.throws(() =>
        repository.resolveOutbox(
          repositoryId,
          "land-1",
          queueOutboxStatuses.receiptPending as never,
          2_000,
          null,
        ),
      );
      assert.equal(
        repository.resolveOutbox(
          repositoryId,
          "land-1",
          queueOutboxStatuses.landed,
          2_000,
          sha("b"),
        ),
        true,
      );
      assert.equal(
        repository.resolveOutbox(repositoryId, "land-1", queueOutboxStatuses.rejected, 3_000, null),
        false,
      );
      assert.equal(repository.markOutboxReceiptPending(repositoryId, "land-1", 3_000), false);
      assert.equal(
        repository.resolveOutbox(repositoryId, "missing", queueOutboxStatuses.landed, 1, null),
        false,
      );
      assert.deepEqual(repository.getOutboxIntent(repositoryId, "land-1"), {
        ...intent("land-1"),
        payloadDigest: pending?.payloadDigest,
        status: queueOutboxStatuses.landed,
        observedSha: sha("b"),
        receiptRef: null,
        landedBaseSha: null,
        updatedAtMs: 2_000,
        resolvedAtMs: 2_000,
      });
      // A resolved target accepts the next landing.
      assert.equal(repository.recordOutboxIntent(intent("land-2")).status, "recorded");
      assert.deepEqual(
        repository.listUnresolvedOutbox(repositoryId).map(({ id }) => id),
        ["release", "land-2"],
      );
    } finally {
      await repository.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("migration 0008 stores one stack merge receipt and the landed base, with replay parity", async () => {
  const { directory, path } = temporaryDatabase();
  try {
    // A v7 ledger with history and an unresolved landing intent upgrades in place.
    const migrations = loadMigrationStream(migrationStreamDirectory("queue"));
    withRawDatabase(path, (database) =>
      applyMigrations(
        database,
        migrations.filter(({ version }) => version <= 7),
      ),
    );
    let repository = await openQueueRepository(path);
    try {
      commit(repository, prObserved(1_000, 1, "b"));
      commit(repository, prObserved(1_001, 2, "c"));
    } finally {
      await repository.close();
    }
    withRawDatabase(path, (database) => {
      dropPollingTables(database);
      database.exec("DROP TRIGGER queue_outbox_receipt_once");
      database.exec("ALTER TABLE queue_outbox DROP COLUMN receipt_ref");
      database.exec("ALTER TABLE queue_outbox DROP COLUMN landed_base_sha");
      database.prepare("DELETE FROM schema_migrations WHERE version > 7").run();
      database.pragma("user_version = 7");
      database.exec(`INSERT INTO queue_outbox (
        id, repository_id, batch_id, kind, target_ref, expected_old_sha, new_sha,
        payload_json, payload_digest, status, created_at_ms, updated_at_ms
      ) VALUES (
        'legacy', '${repositoryId}', 'legacy-batch', 'land_ref', 'refs/heads/main',
        '${sha("a")}', '${sha("b")}', '{"members":[7]}',
        'sha256:3810dd937128495542c6f6e105bdc4f06f5bd8ff7bad2d17126740a0f3a4fce3',
        'receipt_pending', 900, 900
      )`);
    });
    repository = await openQueueRepository(path);
    try {
      withRawDatabase(path, (database) => {
        assert.equal(database.pragma("user_version", { simple: true }), 9);
      });
      const legacy = repository.getOutboxIntent(repositoryId, "legacy");
      assert.equal(legacy?.receiptRef, null);
      assert.equal(legacy?.landedBaseSha, null);
      assert.ok(
        repository.resolveOutbox(repositoryId, "legacy", queueOutboxStatuses.landed, 950, sha("b")),
      );

      const stack = intent("stack-1", {
        kind: queueOutboxKinds.mergeStack,
        newSha: sha("d"),
        payloadJson: JSON.stringify({
          mode: "stack",
          stackNumber: 3,
          members: [
            { prNumber: 1, headSha: sha("b") },
            { prNumber: 2, headSha: sha("d") },
          ],
          mergeMethod: "merge",
        }),
      });
      assert.equal(repository.recordOutboxIntent(stack).status, "recorded");
      assert.equal(
        repository.recordOutboxReceiptRef(repositoryId, "stack-1", "uuid-1", 1_100),
        true,
      );
      // The receipt is recorded once; a second or different receipt changes nothing.
      assert.equal(
        repository.recordOutboxReceiptRef(repositoryId, "stack-1", "uuid-2", 1_200),
        false,
      );
      const recorded = repository.getOutboxIntent(repositoryId, "stack-1");
      assert.equal(recorded?.kind, queueOutboxKinds.mergeStack);
      assert.equal(recorded?.receiptRef, "uuid-1");
      assert.equal(recorded?.updatedAtMs, 1_100);
      for (const invalid of ["bad/receipt", "", "x".repeat(129)]) {
        withRawDatabase(path, (database) => {
          assert.throws(
            () =>
              database
                .prepare("UPDATE queue_outbox SET receipt_ref = ? WHERE id = 'legacy'")
                .run(invalid),
            /queue_outbox|CHECK/u,
          );
        });
      }
      withRawDatabase(path, (database) => {
        assert.throws(
          () => database.exec("UPDATE queue_outbox SET receipt_ref = 'other' WHERE id = 'stack-1'"),
          /queue_outbox receipts are recorded once/u,
        );
      });
      assert.equal(
        repository.resolveOutbox(
          repositoryId,
          "stack-1",
          queueOutboxStatuses.landed,
          1_300,
          sha("e"),
          sha("f"),
        ),
        true,
      );
      const landed = repository.getOutboxIntent(repositoryId, "stack-1");
      assert.equal(landed?.observedSha, sha("e"));
      assert.equal(landed?.landedBaseSha, sha("f"));
      assert.deepEqual(
        repository.listLandedOutbox(repositoryId, "refs/heads/main").map(({ id }) => id),
        ["legacy", "stack-1"],
      );
      withRawDatabase(path, (database) => {
        assert.throws(
          () =>
            database.exec(
              `UPDATE queue_outbox SET landed_base_sha = '${sha("a")}' WHERE id = 'stack-1'`,
            ),
          /queue_outbox resolutions are final/u,
        );
      });
    } finally {
      await repository.close();
    }
    // Outbox receipts are not replay inputs: event replay still matches the projections.
    assert.deepEqual(verifyStoredQueueReplay(path, repositoryId), {
      eventCount: 2,
      transitionCount: 4,
      mismatches: [],
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("outbox intents and resolutions are immutable in the database itself", async () => {
  await withRepository((repository, path) => {
    repository.recordOutboxIntent(intent("land-1"));
    repository.resolveOutbox(
      repositoryId,
      "land-1",
      queueOutboxStatuses.notApplied,
      1_500,
      sha("a"),
    );
    repository.recordOutboxIntent(intent("land-2"));
    withRawDatabase(path, (database) => {
      for (const statement of [
        `UPDATE queue_outbox SET new_sha = '${sha("c")}' WHERE id = 'land-2'`,
        "UPDATE queue_outbox SET payload_json = '{}' WHERE id = 'land-2'",
        "UPDATE queue_outbox SET status = 'landed' WHERE id = 'land-1'",
        "DELETE FROM queue_outbox WHERE id = 'land-2'",
        `INSERT OR REPLACE INTO queue_outbox (
          id, repository_id, batch_id, kind, target_ref, expected_old_sha, new_sha,
          payload_json, payload_digest, status, created_at_ms, updated_at_ms
        ) SELECT id, repository_id, batch_id, kind, target_ref, expected_old_sha,
          '${sha("c")}', payload_json, payload_digest, status, created_at_ms, updated_at_ms
        FROM queue_outbox WHERE id = 'land-2'`,
      ]) {
        assert.throws(() => database.exec(statement), /queue_outbox/u, statement);
      }
      assert.throws(
        () =>
          database.exec(
            "UPDATE queue_outbox SET resolved_at_ms = updated_at_ms + 1 WHERE id = 'land-2'",
          ),
        { code: "SQLITE_CONSTRAINT_CHECK" },
      );
    });
    assert.equal(repository.getOutboxIntent(repositoryId, "land-2")?.newSha, sha("b"));
  });
});

test("the queue schema checks structure, never a closed copy of a runtime vocabulary", () => {
  for (const file of [
    "0001_initial.sql",
    "0005_queue_outbox.sql",
    "0008_queue_outbox_receipts.sql",
    "0009_queue_polling.sql",
  ]) {
    const sql = readFileSync(`migrations/queue/${file}`, "utf8");
    for (const value of Object.values<string>(queueOutboxStatuses)) {
      assert.equal(sql.includes(`'${value}'`), false, value);
    }
    for (const kind of Object.values<string>(queueOutboxKinds)) {
      assert.equal(sql.includes(`'${kind}'`), false, kind);
    }
    const tables = [...sql.matchAll(/^CREATE TABLE /gmu)].length;
    assert.equal([...sql.matchAll(/^\) STRICT;$/gmu)].length, tables);
  }
  const outboxSql = readFileSync("migrations/queue/0005_queue_outbox.sql", "utf8");
  assert.doesNotMatch(outboxSql, /\bIN\s*\(/iu);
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

test("new queue databases use incremental auto_vacuum and maintain() reclaims freelist and WAL", async () => {
  await withRepository((repository, path) => {
    // Seed and prune a large batch of deliveries so freelist pages and WAL frames accumulate.
    for (let i = 0; i < 64; i += 1) {
      const payloadJson = JSON.stringify({ ref: "refs/heads/main", extra: "x".repeat(4096) });
      repository.recordDelivery({
        id: `new-maint-${i}`,
        githubDeliveryId: `maint-${i}`,
        installationId: "1",
        repositoryId,
        eventName: "push",
        payloadDigest: `sha256:${"0".repeat(64)}`,
        payloadJson,
        disposition: queueDeliveryDispositions.pending,
        receivedAtMs: 1_000 + i,
      });
      repository.markDeliveryProcessed(
        `new-maint-${i}`,
        queueDeliveryDispositions.processed,
        1_000 + i,
      );
    }
    withRawDatabase(path, (database) => {
      assert.equal(database.pragma("auto_vacuum", { simple: true }), 2);
      database.prepare("DELETE FROM queue_deliveries").run();
    });

    const result = repository.maintain({ incrementalVacuumPages: 10_000 });
    assert.equal(result.autoVacuumMode, 2);
    assert.ok(result.freelistBefore > 0);
    assert.equal(result.freelistAfter, 0);
    assert.equal(result.walBusy, false);
    assert.equal(statSync(`${path}-wal`).size, 0);
  });

  // Legacy auto_vacuum = 0 database still checkpoints WAL safely during maintain().
  const directory = mkdtempSync(join(tmpdir(), "grom-queue-legacy-av-"));
  const legacyPath = join(directory, "legacy.sqlite");
  try {
    const raw = new Database(legacyPath);
    raw.pragma("auto_vacuum = NONE");
    raw.exec("CREATE TABLE seed (id INTEGER PRIMARY KEY); INSERT INTO seed VALUES (1);");
    raw.close();
    const legacyRepo = await openQueueRepository(legacyPath);
    try {
      const result = legacyRepo.maintain();
      assert.equal(result.autoVacuumMode, 0);
      assert.equal(result.walBusy, false);
    } finally {
      await legacyRepo.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("getLatestBatchConflict returns conflictPaths and prefixMembers for the latest conflicted batch", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "grom-queue-conflict-ctx-"));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  const repository = await openQueueRepository(join(directory, "queue.sqlite"));
  t.after(() => repository.close());
  const baseSha = "a".repeat(40);
  const head1 = "b".repeat(40);
  const head2 = "c".repeat(40);
  let ts = 1_700_000_000_000;
  const { QueueEventRecorder } = await import("../queue-flight-recorder.js");
  const recorder = new QueueEventRecorder(
    {
      repository,
      repositoryId: 200,
      flight: { record() {}, async close() {} } as never,
      now: () => (ts += 100),
    },
    false,
  );
  recorder.record({ kind: "base_advanced", payload: { targetRef: "main", sha: baseSha } });
  recorder.record({
    kind: "pr_observed",
    payload: {
      prNumber: 10,
      headSha: head1,
      baseRef: "main",
      draft: false,
      readiness: "eligible",
      readinessReason: null,
      laneKey: "root",
      priority: 0,
    },
  });
  recorder.record({
    kind: "pr_observed",
    payload: {
      prNumber: 11,
      headSha: head2,
      baseRef: "main",
      draft: false,
      readiness: "eligible",
      readinessReason: null,
      laneKey: "root",
      priority: 0,
    },
  });
  const snap = repository.loadSnapshot("200");
  const item1 = [...snap.items.values()].find((i) => i.prNumber === 10);
  const item2 = [...snap.items.values()].find((i) => i.prNumber === 11);
  assert.ok(item1 !== undefined && item2 !== undefined);
  recorder.record({
    kind: "batch_assembly_started",
    payload: {
      batchId: "batch-c1",
      scenarioId: "active",
      targetRef: "main",
      baseSha,
      laneKey: "root",
      attemptKind: "initial",
      parentBatchId: null,
      memberItemIds: [item1.id, item2.id],
      depth: 2,
      authorDateMs: 1_700_000_000_000,
    },
  });
  recorder.record({
    kind: "batch_conflicted",
    payload: {
      batchId: "batch-c1",
      ortDurationMs: 12,
      steps: [
        { outcome: "clean", ortDurationMs: 5 },
        { outcome: "conflict", ortDurationMs: 7, conflictPaths: ["src/a.ts", "src/b.ts"] },
      ],
    },
  });

  const ctx = repository.getLatestBatchConflict("200", "main", baseSha, "active", 11, head2);
  assert.deepEqual(ctx, {
    batchId: "batch-c1",
    baseSha,
    conflictPaths: ["src/a.ts", "src/b.ts"],
    prefixMembers: [{ prNumber: 10, headSha: head1 }],
  });
  assert.equal(
    repository.getLatestBatchConflict("200", "main", baseSha, "active", 10, head1),
    undefined,
  );
  assert.equal(
    repository.getLatestBatchConflict("200", "main", baseSha, "shadow", 11, head2),
    undefined,
  );

  // Dependent batch inherits clean predecessor members and supersedes when a newer clean batch runs.
  recorder.record({
    kind: "pr_observed",
    payload: {
      prNumber: 12,
      headSha: "d".repeat(40),
      baseRef: "main",
      draft: false,
      readiness: "eligible",
      readinessReason: null,
      laneKey: "root",
      priority: 0,
    },
  });
  const snap2 = repository.loadSnapshot("200");
  const item3 = [...snap2.items.values()].find((i) => i.prNumber === 12);
  assert.ok(item3 !== undefined);
  recorder.record({
    kind: "batch_assembly_started",
    payload: {
      batchId: "batch-parent",
      scenarioId: "active",
      targetRef: "main",
      baseSha,
      laneKey: "root",
      attemptKind: "speculative",
      parentBatchId: null,
      memberItemIds: [item1.id],
      depth: 0,
      authorDateMs: 1_700_000_000_020,
    },
  });
  recorder.record({
    kind: "batch_built",
    payload: {
      batchId: "batch-parent",
      treeSha: "e".repeat(40),
      batchSha: "f".repeat(40),
      ortDurationMs: 4,
      steps: [{ outcome: "clean", ortDurationMs: 4 }],
    },
  });
  recorder.record({
    kind: "batch_testing_started",
    payload: { batchId: "batch-parent" },
  });
  recorder.record({
    kind: "batch_assembly_started",
    payload: {
      batchId: "batch-child",
      scenarioId: "active",
      targetRef: "main",
      baseSha,
      laneKey: "root",
      attemptKind: "speculative_dependent",
      parentBatchId: null,
      predecessor: { batchId: "batch-parent", candidateSha: "f".repeat(40) },
      memberItemIds: [item3.id],
      depth: 0,
      authorDateMs: 1_700_000_000_030,
    },
  });
  recorder.record({
    kind: "batch_conflicted",
    payload: {
      batchId: "batch-child",
      ortDurationMs: 5,
      steps: [{ outcome: "conflict", ortDurationMs: 5, conflictPaths: ["src/dep.ts"] }],
    },
  });
  const childCtx = repository.getLatestBatchConflict(
    "200",
    "main",
    baseSha,
    "active",
    12,
    "d".repeat(40),
  );
  assert.deepEqual(childCtx, {
    batchId: "batch-child",
    baseSha,
    conflictPaths: ["src/dep.ts"],
    prefixMembers: [{ prNumber: 10, headSha: head1 }],
  });

  recorder.record({
    kind: "batch_assembly_started",
    payload: {
      batchId: "batch-clean-later",
      scenarioId: "active",
      targetRef: "main",
      baseSha,
      laneKey: "root",
      attemptKind: "initial",
      parentBatchId: null,
      memberItemIds: [item3.id],
      depth: 1,
      authorDateMs: 1_700_000_000_040,
    },
  });
  assert.equal(
    repository.getLatestBatchConflict("200", "main", baseSha, "active", 12, "d".repeat(40)),
    undefined,
  );
});
