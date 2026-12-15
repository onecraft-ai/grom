import { createHash } from "node:crypto";
import { lstatSync, statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import Database from "better-sqlite3";
import {
  canonicalQueuePayloadJson,
  isQueueBatchState,
  isQueueItemState,
  isQueueReason,
  parseQueueBatchPredecessor,
  parseQueueEvent,
  planRecordedQueueStep,
  type QueueBatchMemberRecord,
  type QueueBatchRecord,
  type QueueEvent,
  type QueueItemRecord,
  type QueueReason,
  type QueueSnapshot,
  type QueueStepPlan,
  type QueueTransition,
  type StoredQueueEvent,
  type StoredQueueTransition,
  speculativeQueueAttemptKinds,
  validateQueueEvent,
  verifyQueueReplay,
} from "../queue-state-machine.js";
import { applyMigrations, loadMigrationStream, migrationStreamDirectory } from "./migrations.js";
import {
  isQueueOutboxKind,
  isQueueOutboxResolution,
  isQueueOutboxStatus,
  type QueueAppendResult,
  type QueueBatchComposition,
  type QueueBatchConflictContext,
  type QueueDeliveryDisposition,
  type QueueDeliveryRecord,
  type QueueDeliveryRecordResult,
  type QueueFailedSingletonContext,
  type QueueOutboxIntentResult,
  type QueueOutboxRecord,
  type QueueOutboxResolution,
  type QueuePendingRef,
  type QueuePollCycleRecord,
  type QueuePrHeadObservation,
  type QueuePrSnapshotRecord,
  type QueueRepository,
  type QueueStorageMaintenanceResult,
  type QueueWorkflowBarrierHold,
  queueDeliveryDispositions,
  queueOutboxKinds,
  queueOutboxStatuses,
  type RecordQueueDeliveryInput,
  type RecordQueueOutboxIntentInput,
} from "./queue-repository.js";
import { acquireWriterLock, canonicalDatabasePath, type WriterLock } from "./sqlite-repository.js";

export const queueMigrationStream = "queue";
const queueProduct = "grom-queue";

// The stored entity no longer has the version or state the plan was computed against.
export class QueueStateConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QueueStateConflictError";
  }
}

// One identity was offered with conflicting data. Silently keeping either version would corrupt
// the ledger.
export class QueueEventConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QueueEventConflictError";
  }
}

interface EventRow {
  readonly seq: number;
  readonly eventId: string;
  readonly repositoryId: string;
  readonly kind: string;
  readonly payloadJson: string;
  readonly payloadDigest: string;
  readonly observedAtMs: number;
  readonly simulated: number;
}

interface ItemRow {
  readonly id: string;
  readonly repositoryId: string;
  readonly prNumber: number;
  readonly generation: number;
  readonly headSha: string;
  readonly baseRef: string;
  readonly state: string;
  readonly laneKey: string;
  readonly priority: number;
  readonly eligibleAtMs: number | null;
  readonly enqueuedAtMs: number;
  readonly bypassCount: number;
  readonly stateVersion: number;
  readonly terminalReason: string | null;
  readonly terminalAtMs: number | null;
  readonly simulated: number;
}

interface BatchRow {
  readonly id: string;
  readonly repositoryId: string;
  readonly targetRef: string;
  readonly scenarioId: string;
  readonly attemptKind: string;
  readonly laneKey: string;
  readonly parentBatchId: string | null;
  readonly predecessor: string | null;
  readonly baseSha: string;
  readonly treeSha: string | null;
  readonly batchSha: string | null;
  readonly state: string;
  readonly stateVersion: number;
  readonly memberCount: number;
  readonly depth: number;
  readonly authorDateMs: number;
  readonly ortDurationMs: number | null;
  readonly createdAtMs: number;
  readonly finishedAtMs: number | null;
  readonly failureReason: string | null;
  readonly simulated: number;
}

interface MemberRow {
  readonly batchId: string;
  readonly itemId: string;
  readonly position: number;
  readonly prHeadSha: string;
  readonly stepOutcome: string;
}

// The immutable assembly event owns the dependency. Its creation transition links it
// to the batch through the existing entity index, including on ledgers from older builds.
const batchColumns = `id, repository_id AS repositoryId, target_ref AS targetRef,
  scenario_id AS scenarioId, attempt_kind AS attemptKind, lane_key AS laneKey,
  parent_batch_id AS parentBatchId, base_sha AS baseSha, tree_sha AS treeSha,
  batch_sha AS batchSha, state, state_version AS stateVersion,
  member_count AS memberCount, depth, author_date_ms AS authorDateMs,
  ort_duration_ms AS ortDurationMs, created_at_ms AS createdAtMs,
  finished_at_ms AS finishedAtMs, failure_reason AS failureReason, simulated,
  CASE WHEN attempt_kind = '${speculativeQueueAttemptKinds.dependent}' THEN (
    SELECT json_extract(e.payload_json, '$.predecessor')
    FROM queue_transitions t JOIN queue_events e ON e.seq = t.event_seq
    WHERE t.entity_type = 'batch' AND t.entity_id = queue_batches.id AND t.from_state IS NULL
      AND queue_batches.base_sha = json_extract(e.payload_json, '$.baseSha')
  ) END AS predecessor`;

// Qualified with the `m` alias so the columns can be joined against items.
const memberColumns = `m.batch_id AS batchId, m.item_id AS itemId, m.position,
  m.pr_head_sha AS prHeadSha, m.step_outcome AS stepOutcome`;

function memberFromRow(row: MemberRow): QueueBatchMemberRecord {
  return {
    itemId: row.itemId,
    position: row.position,
    prHeadSha: row.prHeadSha,
    stepOutcome: row.stepOutcome,
  };
}

interface TransitionRow {
  readonly eventSeq: number;
  readonly entityType: string;
  readonly entityId: string;
  readonly fromState: string | null;
  readonly toState: string;
  readonly reason: string | null;
  readonly atMs: number;
}

interface OutboxRow {
  readonly id: string;
  readonly repositoryId: string;
  readonly batchId: string;
  readonly kind: string;
  readonly targetRef: string;
  readonly expectedOldSha: string;
  readonly newSha: string;
  readonly payloadJson: string;
  readonly payloadDigest: string;
  readonly status: string;
  readonly observedSha: string | null;
  readonly receiptRef: string | null;
  readonly landedBaseSha: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly resolvedAtMs: number | null;
}

const outboxColumns = `id, repository_id AS repositoryId, batch_id AS batchId, kind,
  target_ref AS targetRef, expected_old_sha AS expectedOldSha, new_sha AS newSha,
  payload_json AS payloadJson, payload_digest AS payloadDigest, status,
  observed_sha AS observedSha, receipt_ref AS receiptRef, landed_base_sha AS landedBaseSha,
  created_at_ms AS createdAtMs, updated_at_ms AS updatedAtMs, resolved_at_ms AS resolvedAtMs`;

function outboxFromRow(row: OutboxRow): QueueOutboxRecord {
  if (!isQueueOutboxKind(row.kind)) {
    throw new Error(`queue outbox ${row.id} has unregistered kind ${row.kind}`);
  }
  if (!isQueueOutboxStatus(row.status)) {
    throw new Error(`queue outbox ${row.id} has unregistered status ${row.status}`);
  }
  if (payloadDigest(row.payloadJson) !== row.payloadDigest) {
    throw new Error(`queue outbox ${row.id} payload does not match its digest`);
  }
  // A resolved row always carries a final status, and an unresolved row never does.
  if ((row.resolvedAtMs !== null) !== isQueueOutboxResolution(row.status)) {
    throw new Error(`queue outbox ${row.id} status ${row.status} contradicts its resolution`);
  }
  return { ...row, kind: row.kind, status: row.status };
}

function payloadDigest(payloadJson: string): string {
  return `sha256:${createHash("sha256").update(payloadJson).digest("hex")}`;
}

function flag(value: boolean): number {
  return value ? 1 : 0;
}

function storedReason(value: string | null, label: string): QueueReason | null {
  if (value === null) return null;
  if (!isQueueReason(value)) throw new Error(`${label} ${value} is not a registered queue reason`);
  return value;
}

function itemFromRow(row: ItemRow): QueueItemRecord {
  if (!isQueueItemState(row.state)) {
    throw new Error(`queue item ${row.id} has unregistered state ${row.state}`);
  }
  return {
    id: row.id,
    repositoryId: row.repositoryId,
    prNumber: row.prNumber,
    generation: row.generation,
    headSha: row.headSha,
    baseRef: row.baseRef,
    state: row.state,
    laneKey: row.laneKey,
    priority: row.priority,
    eligibleAtMs: row.eligibleAtMs,
    enqueuedAtMs: row.enqueuedAtMs,
    bypassCount: row.bypassCount,
    stateVersion: row.stateVersion,
    terminalReason: storedReason(row.terminalReason, `queue item ${row.id} terminal reason`),
    terminalAtMs: row.terminalAtMs,
    simulated: row.simulated === 1,
  };
}

function batchFromRow(row: BatchRow, members: readonly QueueBatchMemberRecord[]): QueueBatchRecord {
  if (!isQueueBatchState(row.state)) {
    throw new Error(`queue batch ${row.id} has unregistered state ${row.state}`);
  }
  if (members.length !== row.memberCount) {
    throw new Error(`queue batch ${row.id} member count does not match its members`);
  }
  return {
    id: row.id,
    repositoryId: row.repositoryId,
    targetRef: row.targetRef,
    scenarioId: row.scenarioId,
    attemptKind: row.attemptKind,
    laneKey: row.laneKey,
    parentBatchId: row.parentBatchId,
    ...(row.predecessor === null
      ? {}
      : { predecessor: parseQueueBatchPredecessor(JSON.parse(row.predecessor)) }),
    baseSha: row.baseSha,
    treeSha: row.treeSha,
    batchSha: row.batchSha,
    state: row.state,
    stateVersion: row.stateVersion,
    members,
    depth: row.depth,
    authorDateMs: row.authorDateMs,
    ortDurationMs: row.ortDurationMs,
    createdAtMs: row.createdAtMs,
    finishedAtMs: row.finishedAtMs,
    failureReason: storedReason(row.failureReason, `queue batch ${row.id} failure reason`),
    simulated: row.simulated === 1,
  };
}

// A plan is only valid for the event it was planned from: replay re-plans every event with its
// observation time as the clock, so any other clock or entity identity would break parity.
function assertPlanBelongsToEvent(event: QueueEvent, plan: QueueStepPlan): void {
  for (const transition of plan.transitions) {
    const { next } = transition;
    if (
      transition.atMs !== event.observedAtMs ||
      next.id !== transition.entityId ||
      next.repositoryId !== event.repositoryId ||
      next.state !== transition.toState ||
      (transition.expectedVersion === null && next.simulated !== event.simulated) ||
      next.stateVersion !== (transition.expectedVersion ?? 0) + 1 ||
      (transition.expectedVersion === null) !== (transition.fromState === null)
    ) {
      throw new Error(`queue step plan does not belong to event ${event.eventId}`);
    }
  }
}

function releaseWriterLock(lock: WriterLock): void {
  if (!lock.holder.open) return;
  if (lock.holder.inTransaction) lock.holder.exec("ROLLBACK");
  lock.holder.close();
}

export class SqliteQueueRepository implements QueueRepository {
  readonly #database: Database.Database;
  readonly #writerLock: WriterLock | undefined;
  #closed = false;

  constructor(database: Database.Database, writerLock?: WriterLock) {
    this.#database = database;
    this.#writerLock = writerLock;
  }

  #assertWritable(): void {
    if (this.#closed) throw new Error("the queue repository is closed");
    if (!this.#writerLock?.holder.open || !this.#writerLock.holder.inTransaction) {
      throw new Error("queue writer lock is no longer held");
    }
  }

  recordDelivery(
    input: RecordQueueDeliveryInput,
    legacyDigest?: () => string,
  ): QueueDeliveryRecordResult {
    this.#assertWritable();
    return this.#database
      .transaction((): QueueDeliveryRecordResult => {
        const existing = this.#database
          .prepare(
            `SELECT id, disposition, payload_digest AS payloadDigest, digest_is_raw AS digestIsRaw
          FROM queue_deliveries WHERE github_delivery_id = ?`,
          )
          .get(input.githubDeliveryId) as
          | (Pick<QueueDeliveryRecord, "id" | "disposition" | "payloadDigest"> & {
              digestIsRaw: number;
            })
          | undefined;
        if (existing !== undefined) {
          if (
            existing.payloadDigest !== input.payloadDigest &&
            (existing.digestIsRaw === 1 || existing.payloadDigest !== legacyDigest?.())
          ) {
            throw new QueueEventConflictError(
              `GitHub delivery ${input.githubDeliveryId} was already recorded with a different payload`,
            );
          }
          return { status: "duplicate", id: existing.id, disposition: existing.disposition };
        }
        this.#database
          .prepare(
            `INSERT INTO queue_deliveries (
            id, github_delivery_id, installation_id, repository_id, event_name, action,
            subject_number, head_sha, payload_digest, payload_json, disposition, reason_code,
            received_at_ms, processed_at_ms, digest_is_raw
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
          )
          .run(
            input.id,
            input.githubDeliveryId,
            input.installationId,
            input.repositoryId,
            input.eventName,
            input.action ?? null,
            input.subjectNumber ?? null,
            input.headSha ?? null,
            input.payloadDigest,
            input.payloadJson,
            input.disposition,
            input.reasonCode ?? null,
            input.receivedAtMs,
            input.processedAtMs ?? null,
          );
        return { status: "recorded", id: input.id, disposition: input.disposition };
      })
      .immediate();
  }

  listPendingDeliveries(limit?: number): QueueDeliveryRecord[] {
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
      throw new RangeError("queue delivery limit must be a non-negative safe integer");
    }
    return this.#database
      .prepare(
        `SELECT id, github_delivery_id AS githubDeliveryId, installation_id AS installationId,
          repository_id AS repositoryId, event_name AS eventName, action,
          subject_number AS subjectNumber, head_sha AS headSha, payload_digest AS payloadDigest,
          payload_json AS payloadJson, disposition, reason_code AS reasonCode,
          received_at_ms AS receivedAtMs, processed_at_ms AS processedAtMs
        FROM queue_deliveries WHERE disposition = ?
        ORDER BY received_at_ms ASC, rowid ASC LIMIT ?`,
      )
      .all(queueDeliveryDispositions.pending, limit ?? -1) as QueueDeliveryRecord[];
  }

  listDeliveriesWithReason(repositoryId: string, reasonCode: string): QueueDeliveryRecord[] {
    return this.#database
      .prepare(
        `SELECT id, github_delivery_id AS githubDeliveryId, installation_id AS installationId,
          repository_id AS repositoryId, event_name AS eventName, action,
          subject_number AS subjectNumber, head_sha AS headSha, payload_digest AS payloadDigest,
          payload_json AS payloadJson, disposition, reason_code AS reasonCode,
          received_at_ms AS receivedAtMs, processed_at_ms AS processedAtMs
        FROM queue_deliveries WHERE repository_id = ? AND reason_code = ?
        ORDER BY received_at_ms ASC, rowid ASC`,
      )
      .all(repositoryId, reasonCode) as QueueDeliveryRecord[];
  }

  recordListedHeads(repositoryId: string, heads: ReadonlyMap<number, string>, atMs: number): void {
    this.#assertWritable();
    if (heads.size === 0) return;
    const record = this.#database.prepare(`
      INSERT INTO queue_listed_heads
        (repository_id, pr_number, head_sha, first_seen_at_ms, last_seen_at_ms)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (repository_id, pr_number) DO UPDATE SET
        previous_head_sha = CASE WHEN head_sha <> excluded.head_sha THEN head_sha ELSE previous_head_sha END,
        previous_seen_at_ms = CASE WHEN head_sha <> excluded.head_sha THEN last_seen_at_ms ELSE previous_seen_at_ms END,
        first_seen_at_ms = CASE WHEN head_sha <> excluded.head_sha THEN excluded.first_seen_at_ms ELSE first_seen_at_ms END,
        head_sha = excluded.head_sha,
        last_seen_at_ms = excluded.last_seen_at_ms
      WHERE excluded.last_seen_at_ms >= last_seen_at_ms`);
    this.#database
      .transaction(() => {
        for (const [number, head] of heads) record.run(repositoryId, number, head, atMs, atMs);
      })
      .immediate();
  }

  listTrackedChecks(repositoryId: string, targetRef: string): number[] {
    return this.#database
      .prepare(`SELECT pr_number FROM queue_tracked_checks
                WHERE repository_id = ? AND target_ref = ? ORDER BY pr_number`)
      .pluck()
      .all(repositoryId, targetRef) as number[];
  }

  trackCheck(repositoryId: string, targetRef: string, prNumber: number, active: boolean): void {
    this.#assertWritable();
    this.#database
      .prepare(
        active
          ? `INSERT INTO queue_tracked_checks (repository_id, target_ref, pr_number)
           VALUES (?, ?, ?) ON CONFLICT DO NOTHING`
          : `DELETE FROM queue_tracked_checks
           WHERE repository_id = ? AND target_ref = ? AND pr_number = ?`,
      )
      .run(repositoryId, targetRef, prNumber);
  }

  listPrHeadObservations(repositoryId: string, prNumber: number): QueuePrHeadObservation[] {
    // A snapshot proves its head at its first and at its last sighting, not in between: the
    // head may have moved away and back.
    const rows = this.#database
      .prepare(
        `WITH listed AS (
          SELECT * FROM queue_listed_heads WHERE repository_id = @repositoryId AND pr_number = @prNumber
        )
        SELECT head_sha AS headSha, observed_at_ms AS atMs, 0 AS synchronize, 0 AS opened,
          NULL AS senderId
          FROM pr_snapshots WHERE repository_id = @repositoryId AND pr_number = @prNumber
        UNION ALL
        SELECT head_sha, last_seen_at_ms, 0, 0, NULL
          FROM pr_snapshots
          WHERE repository_id = @repositoryId AND pr_number = @prNumber AND last_seen_at_ms IS NOT NULL
        UNION ALL
        SELECT previous_head_sha, previous_seen_at_ms, 0, 0, NULL
          FROM listed WHERE previous_head_sha IS NOT NULL
        UNION ALL
        SELECT head_sha, first_seen_at_ms, 0, 0, NULL FROM listed
        UNION ALL
        SELECT head_sha, last_seen_at_ms, 0, 0, NULL
          FROM listed WHERE last_seen_at_ms > first_seen_at_ms
        UNION ALL
        SELECT head_sha, received_at_ms, action = 'synchronize', action = 'opened',
          CASE
            WHEN action = 'synchronize' AND json_valid(payload_json)
            THEN CAST(json_extract(payload_json, '$.sender.id') AS TEXT)
            ELSE NULL
          END
          FROM queue_deliveries
          WHERE repository_id = @repositoryId AND subject_number = @prNumber AND event_name = 'pull_request'
            AND head_sha IS NOT NULL
        ORDER BY atMs ASC`,
      )
      .all({ repositoryId, prNumber }) as {
      headSha: string;
      atMs: number;
      synchronize: number;
      opened: number;
      senderId: string | null;
    }[];
    return rows.map((row) => ({
      headSha: row.headSha,
      atMs: row.atMs,
      synchronize: row.synchronize === 1,
      opened: row.opened === 1,
      senderId: row.senderId === null || row.senderId === "" ? null : row.senderId,
    }));
  }

  markDeliveryProcessed(
    id: string,
    disposition: QueueDeliveryDisposition,
    processedAtMs: number,
    reasonCode: string | null = null,
    headSha: string | null = null,
  ): boolean {
    this.#assertWritable();
    if (disposition === queueDeliveryDispositions.pending) {
      throw new Error("a processed queue delivery cannot remain pending");
    }
    if (headSha !== null && !/^[0-9a-f]{40}$/u.test(headSha)) {
      throw new RangeError("Invalid queue delivery head SHA");
    }
    const result = this.#database
      .prepare(
        `UPDATE queue_deliveries
          SET disposition = ?, processed_at_ms = ?, reason_code = ?, head_sha = COALESCE(?, head_sha)
        WHERE id = ? AND disposition = ?`,
      )
      .run(disposition, processedAtMs, reasonCode, headSha, id, queueDeliveryDispositions.pending);
    return result.changes === 1;
  }

  appendEvent(event: QueueEvent, expectedPlan?: QueueStepPlan): QueueAppendResult {
    this.#assertWritable();
    const checked = validateQueueEvent(event);
    const payloadJson = canonicalQueuePayloadJson(checked);
    const digest = payloadDigest(payloadJson);
    // `immediate` takes the write lock at BEGIN, so the duplicate check, every compare-and-set, and
    // the transition rows commit or roll back as one unit.
    const append = this.#database.transaction((): QueueAppendResult => {
      const inserted = this.#database
        .prepare(
          `INSERT INTO queue_events (
            event_id, repository_id, kind, payload_json, payload_digest, observed_at_ms, simulated
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (event_id) DO NOTHING`,
        )
        .run(
          checked.eventId,
          checked.repositoryId,
          checked.kind,
          payloadJson,
          digest,
          checked.observedAtMs,
          flag(checked.simulated),
        );
      if (inserted.changes === 0) return this.#duplicate(checked, digest);
      if (expectedPlan) assertPlanBelongsToEvent(checked, expectedPlan);
      const plan = planRecordedQueueStep(this.loadSnapshot(checked.repositoryId), checked);
      // Row-level CAS cannot detect rows a stale plan omitted altogether.
      if (expectedPlan && !isDeepStrictEqual(expectedPlan, plan)) {
        throw new QueueStateConflictError(
          `queue step plan for event ${checked.eventId} is stale or invalid`,
        );
      }
      const seq = Number(inserted.lastInsertRowid);
      for (const transition of plan.transitions) this.#applyTransition(seq, transition);
      if (
        checked.kind === "batch_testing_started" &&
        !checked.simulated &&
        plan.ignoredReason === null
      ) {
        this.#database
          .prepare("INSERT INTO queue_pending_refs (batch_id) VALUES (?)")
          .run(checked.payload.batchId);
      }
      return { status: "appended", seq, plan };
    });
    return append.immediate();
  }

  #duplicate(event: QueueEvent, digest: string): QueueAppendResult {
    const existing = this.#database
      .prepare(
        `SELECT seq, repository_id AS repositoryId, kind, payload_digest AS payloadDigest,
          observed_at_ms AS observedAtMs, simulated
        FROM queue_events WHERE event_id = ?`,
      )
      .get(event.eventId) as Omit<EventRow, "eventId" | "payloadJson"> | undefined;
    if (
      existing === undefined ||
      existing.repositoryId !== event.repositoryId ||
      existing.kind !== event.kind ||
      existing.payloadDigest !== digest ||
      existing.observedAtMs !== event.observedAtMs ||
      existing.simulated !== flag(event.simulated)
    ) {
      throw new QueueEventConflictError(
        `queue event ${event.eventId} was already recorded with a different observation`,
      );
    }
    return { status: "duplicate", seq: existing.seq };
  }

  #applyTransition(eventSeq: number, transition: QueueTransition): void {
    if (transition.entityType === "item") this.#writeItem(transition.next, transition);
    else this.#writeBatch(transition.next, transition);
    this.#database
      .prepare(
        `INSERT INTO queue_transitions (
          event_seq, entity_type, entity_id, from_state, to_state, reason, at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        eventSeq,
        transition.entityType,
        transition.entityId,
        transition.fromState,
        transition.toState,
        transition.reason,
        transition.atMs,
      );
  }

  #writeItem(item: QueueItemRecord, transition: QueueTransition): void {
    if (transition.expectedVersion === null) {
      const inserted = this.#database
        .prepare(
          `INSERT INTO queue_items (
            id, repository_id, pr_number, generation, head_sha, base_ref, state, lane_key,
            priority, eligible_at_ms, enqueued_at_ms, bypass_count, state_version,
            terminal_reason, terminal_at_ms, simulated
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT DO NOTHING`,
        )
        .run(
          item.id,
          item.repositoryId,
          item.prNumber,
          item.generation,
          item.headSha,
          item.baseRef,
          item.state,
          item.laneKey,
          item.priority,
          item.eligibleAtMs,
          item.enqueuedAtMs,
          item.bypassCount,
          item.stateVersion,
          item.terminalReason,
          item.terminalAtMs,
          flag(item.simulated),
        );
      if (inserted.changes !== 1) {
        throw new QueueStateConflictError(`queue item ${item.id} or its active generation exists`);
      }
      return;
    }
    const updated = this.#database
      .prepare(
        `UPDATE queue_items SET
          state = ?,
          state_version = state_version + 1,
          eligible_at_ms = ?,
          bypass_count = ?,
          terminal_reason = ?,
          terminal_at_ms = ?
        WHERE repository_id = ? AND id = ? AND state = ? AND state_version = ?`,
      )
      .run(
        item.state,
        item.eligibleAtMs,
        item.bypassCount,
        item.terminalReason,
        item.terminalAtMs,
        item.repositoryId,
        item.id,
        transition.fromState,
        transition.expectedVersion,
      );
    if (updated.changes !== 1) {
      throw new QueueStateConflictError(
        `queue item ${item.id} is no longer at version ${String(transition.expectedVersion)}`,
      );
    }
  }

  #writeBatch(batch: QueueBatchRecord, transition: QueueTransition): void {
    if (transition.expectedVersion === null) {
      const inserted = this.#database
        .prepare(
          `INSERT INTO queue_batches (
            id, repository_id, target_ref, scenario_id, attempt_kind, lane_key, parent_batch_id,
            base_sha, tree_sha, batch_sha, state, state_version, member_count, depth,
            author_date_ms, ort_duration_ms, created_at_ms, finished_at_ms, failure_reason,
            simulated
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT DO NOTHING`,
        )
        .run(
          batch.id,
          batch.repositoryId,
          batch.targetRef,
          batch.scenarioId,
          batch.attemptKind,
          batch.laneKey,
          batch.parentBatchId,
          batch.baseSha,
          batch.treeSha,
          batch.batchSha,
          batch.state,
          batch.stateVersion,
          batch.members.length,
          batch.depth,
          batch.authorDateMs,
          batch.ortDurationMs,
          batch.createdAtMs,
          batch.finishedAtMs,
          batch.failureReason,
          flag(batch.simulated),
        );
      if (inserted.changes !== 1) {
        throw new QueueStateConflictError(`queue batch ${batch.id} already exists`);
      }
      const member = this.#database.prepare(
        `INSERT INTO queue_batch_members (batch_id, item_id, position, pr_head_sha, step_outcome)
        VALUES (?, ?, ?, ?, ?)`,
      );
      for (const entry of batch.members) {
        member.run(batch.id, entry.itemId, entry.position, entry.prHeadSha, entry.stepOutcome);
      }
      return;
    }
    const updated = this.#database
      .prepare(
        `UPDATE queue_batches SET
          state = ?,
          state_version = state_version + 1,
          base_sha = ?,
          tree_sha = ?,
          batch_sha = ?,
          ort_duration_ms = ?,
          finished_at_ms = ?,
          failure_reason = ?
        WHERE repository_id = ? AND id = ? AND state = ? AND state_version = ?`,
      )
      .run(
        batch.state,
        batch.baseSha,
        batch.treeSha,
        batch.batchSha,
        batch.ortDurationMs,
        batch.finishedAtMs,
        batch.failureReason,
        batch.repositoryId,
        batch.id,
        transition.fromState,
        transition.expectedVersion,
      );
    if (updated.changes !== 1) {
      throw new QueueStateConflictError(
        `queue batch ${batch.id} is no longer at version ${String(transition.expectedVersion)}`,
      );
    }
    const outcome = this.#database.prepare(
      `UPDATE queue_batch_members SET step_outcome = ?
      WHERE batch_id = ? AND position = ? AND item_id = ?`,
    );
    for (const entry of batch.members) {
      if (outcome.run(entry.stepOutcome, batch.id, entry.position, entry.itemId).changes !== 1) {
        throw new QueueStateConflictError(`queue batch ${batch.id} members changed`);
      }
    }
  }

  loadSnapshot(repositoryId: string): QueueSnapshot {
    return this.#loadSnapshot(repositoryId);
  }

  #loadSnapshot(repositoryId: string | null): QueueSnapshot {
    const scope = repositoryId === null ? "" : "WHERE repository_id = ?";
    const args = repositoryId === null ? [] : [repositoryId];
    const read = this.#database.transaction((): QueueSnapshot => {
      const itemRows = this.#database
        .prepare(
          `SELECT id, repository_id AS repositoryId, pr_number AS prNumber, generation,
            head_sha AS headSha, base_ref AS baseRef, state, lane_key AS laneKey, priority,
            eligible_at_ms AS eligibleAtMs, enqueued_at_ms AS enqueuedAtMs,
            bypass_count AS bypassCount, state_version AS stateVersion,
            terminal_reason AS terminalReason, terminal_at_ms AS terminalAtMs, simulated
          FROM queue_items ${scope} ORDER BY id`,
        )
        .all(...args) as ItemRow[];
      const batchRows = this.#database
        .prepare(`SELECT ${batchColumns} FROM queue_batches ${scope} ORDER BY id`)
        .all(...args) as BatchRow[];
      const memberRows = this.#database
        .prepare(
          `SELECT ${memberColumns} FROM queue_batches b
          JOIN queue_batch_members m ON m.batch_id = b.id
          WHERE EXISTS (
            SELECT 1 FROM queue_items i WHERE i.id = m.item_id AND i.repository_id = b.repository_id
          )
          ${repositoryId === null ? "" : "AND b.repository_id = ?"} ORDER BY m.batch_id, m.position`,
        )
        .all(...args) as MemberRow[];
      const members = new Map<string, QueueBatchMemberRecord[]>();
      for (const row of memberRows) {
        const group = members.get(row.batchId) ?? [];
        group.push(memberFromRow(row));
        members.set(row.batchId, group);
      }
      return {
        items: new Map(itemRows.map((row) => [row.id, itemFromRow(row)])),
        batches: new Map(
          batchRows.map((row) => [row.id, batchFromRow(row, members.get(row.id) ?? [])]),
        ),
      };
    });
    return read.deferred();
  }

  listEvents(repositoryId: string): readonly StoredQueueEvent[] {
    return this.#listEvents(repositoryId);
  }

  #listEvents(repositoryId: string | null): readonly StoredQueueEvent[] {
    const scope = repositoryId === null ? "" : "WHERE repository_id = ?";
    const rows = this.#database
      .prepare(
        `SELECT seq, event_id AS eventId, repository_id AS repositoryId, kind,
          payload_json AS payloadJson, payload_digest AS payloadDigest,
          observed_at_ms AS observedAtMs, simulated
        FROM queue_events ${scope} ORDER BY seq`,
      )
      .all(...(repositoryId === null ? [] : [repositoryId])) as EventRow[];
    return rows.map((row) => {
      if (payloadDigest(row.payloadJson) !== row.payloadDigest) {
        throw new Error(`queue event ${row.eventId} payload does not match its digest`);
      }
      return {
        seq: row.seq,
        event: parseQueueEvent({
          eventId: row.eventId,
          repositoryId: row.repositoryId,
          kind: row.kind,
          payloadJson: row.payloadJson,
          observedAtMs: row.observedAtMs,
          simulated: row.simulated === 1,
        }),
      };
    });
  }

  listTransitions(repositoryId: string): readonly StoredQueueTransition[] {
    return this.#listTransitions(repositoryId);
  }

  #listTransitions(repositoryId: string | null): readonly StoredQueueTransition[] {
    const scope =
      repositoryId === null
        ? ""
        : "WHERE event_seq IN (SELECT seq FROM queue_events WHERE repository_id = ?)";
    const rows = this.#database
      .prepare(
        `SELECT event_seq AS eventSeq, entity_type AS entityType, entity_id AS entityId,
          from_state AS fromState, to_state AS toState, reason, at_ms AS atMs
        FROM queue_transitions ${scope} ORDER BY seq`,
      )
      .all(...(repositoryId === null ? [] : [repositoryId])) as TransitionRow[];
    return rows.map((row) => ({
      eventSeq: row.eventSeq,
      entityType: row.entityType,
      entityId: row.entityId,
      fromState: row.fromState,
      toState: row.toState,
      reason: row.reason,
      atMs: row.atMs,
    }));
  }

  // The local operator diagnostic can explicitly replay the entire ledger.
  verifyReplay(
    repositoryId: string | null,
    onStep?: Parameters<typeof verifyQueueReplay>[1],
  ): ReturnType<typeof verifyQueueReplay> {
    // Keep events, transitions, and materialized rows on the same ledger revision.
    return this.#database
      .transaction(() =>
        verifyQueueReplay(
          {
            listEvents: () => this.#listEvents(repositoryId),
            listTransitions: () => this.#listTransitions(repositoryId),
            loadSnapshot: () => this.#loadSnapshot(repositoryId),
          },
          onStep,
        ),
      )
      .deferred();
  }

  lastCompletedPollStart(repositoryId: string, targetRef: string): number | null {
    // A partial poll may have landed a batch but failed to publish its checks. On a new
    // installation with no successful poll yet, the latest finished cycle is the only anchor.
    return this.#database
      .prepare(`SELECT coalesce(
        (SELECT started_at_ms FROM poll_cycles
          WHERE repository_id = @repositoryId AND target_ref = @targetRef
            AND finished_at_ms IS NOT NULL AND outcome = 'ok' AND partial = 0
          ORDER BY started_at_ms DESC LIMIT 1),
        (SELECT started_at_ms FROM poll_cycles
          WHERE repository_id = @repositoryId AND target_ref = @targetRef
            AND finished_at_ms IS NOT NULL
          ORDER BY started_at_ms DESC LIMIT 1)
      )`)
      .pluck()
      .get({ repositoryId, targetRef }) as number | null;
  }

  recordPollCycle(cycle: QueuePollCycleRecord): boolean {
    this.#assertWritable();
    return (
      this.#database
        .prepare(
          `INSERT INTO poll_cycles (
            id, repository_id, target_ref, scope, started_at_ms, finished_at_ms, outcome,
            http_200, http_304, http_err, partial, detail_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (id) DO NOTHING`,
        )
        .run(
          cycle.id,
          cycle.repositoryId,
          cycle.targetRef,
          cycle.scope,
          cycle.startedAtMs,
          cycle.finishedAtMs,
          cycle.outcome,
          cycle.http200,
          cycle.http304,
          cycle.httpErr,
          flag(cycle.partial),
          cycle.detail === null ? null : JSON.stringify(cycle.detail),
        ).changes === 1
    );
  }

  latestPrObservation(
    repositoryId: string,
    prNumber: number,
  ): { seq: number; eventId: string; latestItemState: string | null } | undefined {
    return this.#database
      .prepare(
        `SELECT seq, event_id AS eventId,
           (SELECT state FROM queue_items WHERE repository_id = ? AND pr_number = ?
            ORDER BY generation DESC LIMIT 1) AS latestItemState
         FROM queue_events
         WHERE simulated = 1 AND kind IN ('pr_observed', 'pr_closed')
           AND repository_id = ? AND json_extract(payload_json, '$.prNumber') = ?
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(repositoryId, prNumber, repositoryId, prNumber) as
      | { seq: number; eventId: string; latestItemState: string | null }
      | undefined;
  }

  recordPrSnapshot(snapshot: QueuePrSnapshotRecord): boolean {
    this.#assertWritable();
    const inserted =
      this.#database
        .prepare(
          `INSERT INTO pr_snapshots (
            id, repository_id, pr_number, head_sha, base_ref, draft, mergeable_state, readiness,
            readiness_reason, merged_at_ms, merge_commit_sha, observed_at_ms, last_seen_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (id) DO NOTHING`,
        )
        .run(
          snapshot.id,
          snapshot.repositoryId,
          snapshot.prNumber,
          snapshot.headSha,
          snapshot.baseRef,
          flag(snapshot.draft),
          snapshot.mergeableState,
          snapshot.readiness,
          snapshot.readinessReason,
          snapshot.mergedAtMs,
          snapshot.mergeCommitSha,
          snapshot.observedAtMs,
          snapshot.observedAtMs,
        ).changes === 1;
    if (!inserted) {
      this.#database
        .prepare(
          `UPDATE pr_snapshots SET last_seen_at_ms = ?
           WHERE repository_id = ? AND id = ? AND COALESCE(last_seen_at_ms, observed_at_ms) < ?`,
        )
        .run(snapshot.observedAtMs, snapshot.repositoryId, snapshot.id, snapshot.observedAtMs);
    }
    return inserted;
  }

  listWorkflowBarrierHolds(input: {
    readonly repositoryId: string;
    readonly targetRef: string;
    readonly baseSha: string;
    readonly sinceMs: number;
  }): {
    readonly lastEvaluatedAtMs: number | null;
    readonly holds: readonly QueueWorkflowBarrierHold[];
  } {
    const evaluated = this.#database
      .prepare(
        `SELECT max(started_at_ms) AS startedAtMs FROM poll_cycles
         WHERE repository_id = ? AND target_ref = ? AND started_at_ms >= ?
           AND json_extract(detail_json, '$.workflowBarrier.baseSha') = ?`,
      )
      .get(input.repositoryId, input.targetRef, input.sinceMs, input.baseSha) as {
      startedAtMs: number | null;
    };
    const rows = this.#database
      .prepare(
        `SELECT json_extract(held.value, '$.prNumber') AS prNumber,
           json_extract(held.value, '$.headSha') AS headSha,
           min(cycle.started_at_ms) AS firstHeldAtMs, max(cycle.started_at_ms) AS lastHeldAtMs
         FROM poll_cycles AS cycle, json_each(cycle.detail_json, '$.workflowBarrier.held') AS held
         WHERE cycle.repository_id = ? AND cycle.target_ref = ? AND cycle.started_at_ms >= ?
           AND json_extract(cycle.detail_json, '$.workflowBarrier.baseSha') = ?
         GROUP BY 1, 2`,
      )
      .all(input.repositoryId, input.targetRef, input.sinceMs, input.baseSha) as {
      prNumber: unknown;
      headSha: unknown;
      firstHeldAtMs: number;
      lastHeldAtMs: number;
    }[];
    // The coordinator wrote these details itself; anything malformed simply held nothing.
    const holds = rows.flatMap(({ prNumber, headSha, firstHeldAtMs, lastHeldAtMs }) =>
      Number.isSafeInteger(prNumber) && typeof headSha === "string"
        ? [{ prNumber: prNumber as number, headSha, firstHeldAtMs, lastHeldAtMs }]
        : [],
    );
    return { lastEvaluatedAtMs: evaluated.startedAtMs, holds };
  }

  loadGitHubPause(installationId: string): number {
    const row = this.#database
      .prepare("SELECT until_ms AS untilMs FROM queue_github_pause WHERE installation_id = ?")
      .get(installationId) as { untilMs: number } | undefined;
    return row?.untilMs ?? 0;
  }

  recordGitHubPause(installationId: string, untilMs: number): void {
    this.#assertWritable();
    this.#database
      .prepare(
        `INSERT INTO queue_github_pause VALUES (?, ?)
         ON CONFLICT(installation_id) DO UPDATE SET until_ms = max(until_ms, excluded.until_ms)`,
      )
      .run(installationId, untilMs);
  }

  recordOutboxIntent(input: RecordQueueOutboxIntentInput): QueueOutboxIntentResult {
    this.#assertWritable();
    const digest = payloadDigest(input.payloadJson);
    return this.#database
      .transaction((): QueueOutboxIntentResult => {
        const existing = this.#database
          .prepare(
            `SELECT ${outboxColumns} FROM queue_outbox
            WHERE id = ? OR (repository_id = ? AND batch_id = ? AND kind = ?)`,
          )
          .all(input.id, input.repositoryId, input.batchId, input.kind) as OutboxRow[];
        const [first] = existing;
        if (first !== undefined) {
          if (
            existing.length !== 1 ||
            first.repositoryId !== input.repositoryId ||
            first.id !== input.id ||
            first.batchId !== input.batchId ||
            first.kind !== input.kind ||
            first.targetRef !== input.targetRef ||
            first.expectedOldSha !== input.expectedOldSha ||
            first.newSha !== input.newSha ||
            first.payloadDigest !== digest
          ) {
            throw new QueueEventConflictError(
              `queue outbox intent ${input.id} was already recorded with a different intent`,
            );
          }
          return { status: "duplicate", record: outboxFromRow(first) };
        }
        // Fast-path landings have no batch row. A batch that exists must belong to this repository.
        const foreignBatch = this.#database
          .prepare("SELECT 1 FROM queue_batches WHERE id = ? AND repository_id <> ?")
          .get(input.batchId, input.repositoryId);
        if (foreignBatch !== undefined) {
          throw new QueueStateConflictError(
            `queue batch ${input.batchId} belongs to another repository`,
          );
        }
        const blocking = this.#database
          .prepare(
            `SELECT id FROM queue_outbox
            WHERE repository_id = ? AND target_ref = ? AND resolved_at_ms IS NULL`,
          )
          .pluck()
          .get(input.repositoryId, input.targetRef) as string | undefined;
        if (blocking !== undefined) {
          throw new QueueStateConflictError(
            `queue outbox intent ${blocking} for ${input.targetRef} is still unresolved`,
          );
        }
        this.#database
          .prepare(
            `INSERT INTO queue_outbox (
              id, repository_id, batch_id, kind, target_ref, expected_old_sha, new_sha,
              payload_json, payload_digest, status, observed_sha, created_at_ms, updated_at_ms,
              resolved_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL)`,
          )
          .run(
            input.id,
            input.repositoryId,
            input.batchId,
            input.kind,
            input.targetRef,
            input.expectedOldSha,
            input.newSha,
            input.payloadJson,
            digest,
            queueOutboxStatuses.pending,
            input.createdAtMs,
            input.createdAtMs,
          );
        return {
          status: "recorded",
          record: {
            ...input,
            payloadDigest: digest,
            status: queueOutboxStatuses.pending,
            observedSha: null,
            receiptRef: null,
            landedBaseSha: null,
            updatedAtMs: input.createdAtMs,
            resolvedAtMs: null,
          },
        };
      })
      .immediate();
  }

  getOutboxIntent(repositoryId: string, id: string): QueueOutboxRecord | undefined {
    const row = this.#database
      .prepare(`SELECT ${outboxColumns} FROM queue_outbox WHERE repository_id = ? AND id = ?`)
      .get(repositoryId, id) as OutboxRow | undefined;
    return row === undefined ? undefined : outboxFromRow(row);
  }

  getPendingRef(repositoryId: string, batchId: string): QueuePendingRef | undefined {
    return this.#database
      .prepare(`SELECT b.id, b.lane_key AS laneKey, b.batch_sha AS batchSha
        FROM queue_pending_refs AS r JOIN queue_batches AS b ON b.id = r.batch_id
        WHERE b.repository_id = ? AND b.id = ? AND b.batch_sha IS NOT NULL`)
      .get(repositoryId, batchId) as QueuePendingRef | undefined;
  }

  listFinishedPendingRefs(repositoryId: string, targetRef: string): QueuePendingRef[] {
    return this.#database
      .prepare(`SELECT b.id, b.lane_key AS laneKey, b.batch_sha AS batchSha
        FROM queue_pending_refs AS r JOIN queue_batches AS b ON b.id = r.batch_id
        WHERE b.repository_id = ? AND b.target_ref = ?
          AND b.batch_sha IS NOT NULL AND b.finished_at_ms IS NOT NULL
        ORDER BY b.created_at_ms, b.id`)
      .all(repositoryId, targetRef) as QueuePendingRef[];
  }

  clearPendingRef(repositoryId: string, batchId: string): void {
    this.#assertWritable();
    this.#database
      .prepare(`DELETE FROM queue_pending_refs WHERE batch_id IN (
        SELECT id FROM queue_batches WHERE repository_id = ? AND id = ?
      )`)
      .run(repositoryId, batchId);
  }

  getBatch(repositoryId: string, id: string): QueueBatchComposition | undefined {
    const read = this.#database.transaction((): QueueBatchComposition | undefined => {
      const row = this.#database
        .prepare(`SELECT ${batchColumns} FROM queue_batches WHERE repository_id = ? AND id = ?`)
        .get(repositoryId, id) as BatchRow | undefined;
      if (row === undefined) return undefined;
      const memberRows = this.#database
        .prepare(
          `SELECT ${memberColumns}, i.pr_number AS prNumber
          FROM queue_batch_members m JOIN queue_items i ON i.id = m.item_id
          WHERE m.batch_id = ? AND i.repository_id = ? ORDER BY m.position`,
        )
        .all(id, repositoryId) as (MemberRow & { readonly prNumber: number })[];
      const batch = batchFromRow(row, memberRows.map(memberFromRow));
      return {
        batch,
        members: memberRows.map(({ itemId, prNumber, prHeadSha }) => ({
          itemId,
          prNumber,
          headSha: prHeadSha,
        })),
      };
    });
    return read.deferred();
  }

  getLatestBatchConflict(
    repositoryId: string,
    targetRef: string,
    baseSha: string,
    scenarioId: string,
    prNumber: number,
    headSha: string,
  ): QueueBatchConflictContext | undefined {
    const read = this.#database.transaction((): QueueBatchConflictContext | undefined => {
      const hit = this.#database
        .prepare(
          `SELECT b.id AS batchId, b.base_sha AS baseSha, b.state AS batchState,
            b.attempt_kind AS attemptKind,
            m.position AS conflictPosition, m.step_outcome AS stepOutcome
          FROM queue_items i
          JOIN queue_batch_members m ON m.item_id = i.id
          JOIN queue_batches b ON b.id = m.batch_id
          WHERE i.repository_id = ? AND i.pr_number = ?
            AND b.repository_id = ? AND b.target_ref = ? AND b.base_sha = ?
            AND b.scenario_id = ? AND b.simulated = 0 AND m.pr_head_sha = ?
          ORDER BY b.created_at_ms DESC, b.id DESC
          LIMIT 1`,
        )
        .get(repositoryId, prNumber, repositoryId, targetRef, baseSha, scenarioId, headSha) as
        | {
            readonly batchId: string;
            readonly baseSha: string;
            readonly batchState: string;
            readonly attemptKind: string;
            readonly conflictPosition: number;
            readonly stepOutcome: string | null;
          }
        | undefined;
      if (hit === undefined || hit.batchState !== "conflicted" || hit.stepOutcome !== "conflict") {
        return undefined;
      }
      const eventRow = this.#database
        .prepare(
          `SELECT e.payload_json AS payloadJson
          FROM queue_transitions t
          JOIN queue_events e ON e.seq = t.event_seq
          WHERE t.entity_type = 'batch' AND t.entity_id = ? AND t.to_state = 'conflicted'
          ORDER BY t.seq DESC LIMIT 1`,
        )
        .get(hit.batchId) as { readonly payloadJson: string } | undefined;
      let conflictPaths: readonly string[] = [];
      if (eventRow !== undefined) {
        const parsed = JSON.parse(eventRow.payloadJson) as Record<string, unknown>;
        const steps = Array.isArray(parsed.steps) ? parsed.steps : [];
        const step = steps[hit.conflictPosition];
        if (step !== null && typeof step === "object" && !Array.isArray(step)) {
          const rawPaths = Reflect.get(step, "conflictPaths");
          if (Array.isArray(rawPaths)) {
            conflictPaths = rawPaths.filter((p): p is string => typeof p === "string");
          }
        }
      }
      const prefixMembers: { readonly prNumber: number; readonly headSha: string }[] = [];
      if (hit.attemptKind === speculativeQueueAttemptKinds.dependent) {
        const predRow = this.#database
          .prepare(
            `SELECT json_extract(e.payload_json, '$.predecessor.batchId') AS predecessorBatchId
            FROM queue_transitions t
            JOIN queue_events e ON e.seq = t.event_seq
            WHERE t.entity_type = 'batch' AND t.entity_id = ? AND t.from_state IS NULL
            ORDER BY t.seq ASC LIMIT 1`,
          )
          .get(hit.batchId) as { readonly predecessorBatchId: string | null } | undefined;
        if (
          predRow?.predecessorBatchId !== null &&
          predRow?.predecessorBatchId !== undefined &&
          predRow.predecessorBatchId !== hit.batchId
        ) {
          const predMembers = this.#database
            .prepare(
              `SELECT i.pr_number AS prNumber, m.pr_head_sha AS headSha
              FROM queue_batch_members m
              JOIN queue_items i ON i.id = m.item_id
              JOIN queue_batches b ON b.id = m.batch_id
              WHERE m.batch_id = ? AND b.repository_id = ? AND b.base_sha = ?
                AND b.simulated = 0 AND m.step_outcome != 'conflict'
              ORDER BY m.position ASC`,
            )
            .all(predRow.predecessorBatchId, repositoryId, baseSha) as {
            readonly prNumber: number;
            readonly headSha: string;
          }[];
          prefixMembers.push(...predMembers);
        }
      }
      const currentPrefix = this.#database
        .prepare(
          `SELECT i.pr_number AS prNumber, m.pr_head_sha AS headSha
          FROM queue_batch_members m
          JOIN queue_items i ON i.id = m.item_id
          WHERE m.batch_id = ? AND i.repository_id = ? AND m.position < ?
          ORDER BY m.position ASC`,
        )
        .all(hit.batchId, repositoryId, hit.conflictPosition) as {
        readonly prNumber: number;
        readonly headSha: string;
      }[];
      prefixMembers.push(...currentPrefix);
      return {
        batchId: hit.batchId,
        baseSha: hit.baseSha,
        conflictPaths,
        prefixMembers,
      };
    });
    return read.deferred();
  }

  getLatestFailedSingletonContext(
    repositoryId: string,
    targetRef: string,
    prNumber: number,
    headSha: string,
  ): QueueFailedSingletonContext | undefined {
    const rows = this.#database
      .prepare(
        `SELECT b.id AS batchId, b.batch_sha AS batchSha
        FROM queue_items i
        JOIN queue_batch_members m ON m.item_id = i.id
        JOIN queue_batches b ON b.id = m.batch_id
        WHERE i.repository_id = ? AND i.pr_number = ?
          AND b.repository_id = ? AND b.target_ref = ?
          AND b.state = 'failed' AND b.simulated = 0
          AND b.batch_sha IS NOT NULL AND m.pr_head_sha = ?
        ORDER BY b.created_at_ms DESC, b.id DESC
        LIMIT 2`,
      )
      .all(repositoryId, prNumber, repositoryId, targetRef, headSha) as {
      readonly batchId: string;
      readonly batchSha: string;
    }[];
    const first = rows[0];
    if (first === undefined) return undefined;
    return {
      batchId: first.batchId,
      candidateShas: [...new Set(rows.map((r) => r.batchSha))],
    };
  }

  listUnresolvedOutbox(repositoryId: string): QueueOutboxRecord[] {
    const rows = this.#database
      .prepare(
        `SELECT ${outboxColumns} FROM queue_outbox
        WHERE repository_id = ? AND resolved_at_ms IS NULL
        ORDER BY created_at_ms ASC, rowid ASC`,
      )
      .all(repositoryId) as OutboxRow[];
    return rows.map(outboxFromRow);
  }

  listLandedOutbox(repositoryId: string, targetRef: string): QueueOutboxRecord[] {
    const rows = this.#database
      .prepare(
        `SELECT ${outboxColumns} FROM queue_outbox
        WHERE repository_id = ? AND target_ref = ? AND kind IN (?, ?) AND status = ?
        ORDER BY resolved_at_ms ASC, rowid ASC`,
      )
      .all(
        repositoryId,
        targetRef,
        queueOutboxKinds.landRef,
        queueOutboxKinds.mergeStack,
        queueOutboxStatuses.landed,
      ) as OutboxRow[];
    return rows.map(outboxFromRow);
  }

  markOutboxReceiptPending(repositoryId: string, id: string, atMs: number): boolean {
    this.#assertWritable();
    // The timestamp never moves backwards, so a skewed clock cannot violate the row checks.
    const result = this.#database
      .prepare(
        `UPDATE queue_outbox SET status = ?, updated_at_ms = max(updated_at_ms, ?)
        WHERE repository_id = ? AND id = ? AND resolved_at_ms IS NULL`,
      )
      .run(queueOutboxStatuses.receiptPending, atMs, repositoryId, id);
    return result.changes === 1;
  }

  recordOutboxReceiptRef(
    repositoryId: string,
    id: string,
    receiptRef: string,
    atMs: number,
  ): boolean {
    this.#assertWritable();
    const result = this.#database
      .prepare(
        `UPDATE queue_outbox SET receipt_ref = ?, updated_at_ms = max(updated_at_ms, ?)
        WHERE repository_id = ? AND id = ? AND resolved_at_ms IS NULL AND receipt_ref IS NULL`,
      )
      .run(receiptRef, atMs, repositoryId, id);
    return result.changes === 1;
  }

  resolveOutbox(
    repositoryId: string,
    id: string,
    status: QueueOutboxResolution,
    atMs: number,
    observedSha: string | null,
    landedBaseSha: string | null = null,
  ): boolean {
    this.#assertWritable();
    if (!isQueueOutboxResolution(status)) {
      throw new Error(`queue outbox status ${String(status)} is not a final resolution`);
    }
    // Both timestamps read the pre-update value, so they stay equal as the schema requires.
    const result = this.#database
      .prepare(
        `UPDATE queue_outbox SET
          status = ?,
          observed_sha = ?,
          landed_base_sha = ?,
          updated_at_ms = max(updated_at_ms, ?),
          resolved_at_ms = max(updated_at_ms, ?)
        WHERE repository_id = ? AND id = ? AND resolved_at_ms IS NULL`,
      )
      .run(status, observedSha, landedBaseSha, atMs, atMs, repositoryId, id);
    return result.changes === 1;
  }

  maintain(options?: { readonly incrementalVacuumPages?: number }): QueueStorageMaintenanceResult {
    this.#assertWritable();
    const pages = options?.incrementalVacuumPages ?? 2000;
    if (!Number.isSafeInteger(pages) || pages <= 0) {
      throw new RangeError("incrementalVacuumPages must be a positive integer");
    }
    const autoVacuumMode = Number(this.#database.pragma("auto_vacuum", { simple: true }));
    const freelistBefore = Number(this.#database.pragma("freelist_count", { simple: true }));
    if (autoVacuumMode === 2 && freelistBefore > 0) {
      this.#database.pragma(`incremental_vacuum(${String(pages)})`);
    }
    const freelistAfter = Number(this.#database.pragma("freelist_count", { simple: true }));
    const checkpointRows = this.#database.pragma("wal_checkpoint(TRUNCATE)") as Array<{
      readonly busy: number;
      readonly log: number;
      readonly checkpointed: number;
    }>;
    const wal = checkpointRows[0];
    return {
      autoVacuumMode,
      freelistBefore,
      freelistAfter,
      walBusy: (wal?.busy ?? 0) !== 0,
      walLogPages: wal?.log ?? 0,
      walCheckpointedPages: wal?.checkpointed ?? 0,
    };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#writerLock === undefined) {
      this.#database.close();
      return;
    }
    try {
      try {
        this.#database
          .prepare("DELETE FROM queue_ownership WHERE singleton_id = 1 AND owner_token = ?")
          .run(this.#writerLock.ownerToken);
        try {
          this.#database.pragma("wal_checkpoint(TRUNCATE)");
        } catch {
          // Best-effort checkpoint on shutdown.
        }
      } finally {
        this.#database.close();
      }
    } finally {
      releaseWriterLock(this.#writerLock);
    }
  }
}

export function verifyStoredQueueReplay(
  databasePath: string,
  repositoryId: string | null = null,
  onStep?: Parameters<typeof verifyQueueReplay>[1],
): ReturnType<typeof verifyQueueReplay> {
  if (statSync(databasePath, { throwIfNoEntry: false }) === undefined) {
    return { eventCount: 0, transitionCount: 0, mismatches: [] };
  }
  const database = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    database.pragma("temp_store = MEMORY");
    return new SqliteQueueRepository(database).verifyReplay(repositoryId, onStep);
  } finally {
    database.close();
  }
}

function assertSingleLink(path: string): void {
  if (lstatSync(path, { throwIfNoEntry: false }) !== undefined && statSync(path).nlink !== 1) {
    throw new Error("the queue database must not have filesystem hard links");
  }
}

// The queue ledger lives in its own database file with its own writer lock and migration stream,
// so the Review coordinator and GROM Queue never share a failure domain.
export async function openQueueRepository(databasePath: string): Promise<SqliteQueueRepository> {
  if (databasePath === ":memory:") {
    throw new Error("the queue repository requires a durable database path");
  }
  const writerPath = canonicalDatabasePath(databasePath);
  assertSingleLink(writerPath);
  let writerLock: WriterLock | undefined;
  let database: Database.Database | undefined;
  try {
    writerLock = await acquireWriterLock(writerPath);
    database = new Database(writerPath);
    assertSingleLink(writerPath);
    database.pragma("foreign_keys = ON");
    database.pragma("busy_timeout = 5000");
    if (database.pragma("page_count", { simple: true }) === 0) {
      database.pragma("auto_vacuum = INCREMENTAL");
    }
    applyMigrations(database, loadMigrationStream(migrationStreamDirectory(queueMigrationStream)));
    const journalMode = database.pragma("journal_mode = WAL", { simple: true });
    if (journalMode !== "wal") throw new Error(`SQLite WAL mode is required, got ${journalMode}`);
    database
      .prepare(
        `INSERT INTO queue_ownership (singleton_id, product, owner_token, acquired_at_ms)
        VALUES (1, ?, ?, ?)
        ON CONFLICT (singleton_id) DO UPDATE SET
          owner_token = excluded.owner_token,
          acquired_at_ms = excluded.acquired_at_ms`,
      )
      .run(queueProduct, writerLock.ownerToken, Date.now());
    const claimedToken = database
      .prepare("SELECT owner_token FROM queue_ownership WHERE singleton_id = 1")
      .pluck()
      .get();
    if (claimedToken !== writerLock.ownerToken) {
      throw new Error("queue writer ownership changed during startup");
    }
    return new SqliteQueueRepository(database, writerLock);
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    if (database !== undefined) {
      try {
        database.close();
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
    }
    if (writerLock !== undefined) {
      try {
        releaseWriterLock(writerLock);
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError([error, ...cleanupErrors], "queue repository startup failed");
    }
    throw error;
  }
}
