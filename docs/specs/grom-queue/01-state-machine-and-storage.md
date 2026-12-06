# Spec 01 — State Machine, SQLite WAL Ledger, and JSONL Flight Recorder

## 1. Pure Reducer Contract (`src/queue-state-machine.ts`)

Modelled on `planRunTransition` in `src/state-machines.ts`, the queue coordinator separates deterministic state planning from side effects:

```ts
planQueueStep(
  snapshot: QueueSnapshot,
  event: QueueEvent,
  nowMs: number,
): {
  readonly transitions: readonly QueueTransition[];
  readonly effects: readonly QueueEffect[];
}
```

- **Pure & Deterministic:** All external non-determinism (wall clock, GitHub API responses, `git` SHAs, exit codes, and `author_date_ms`) enters strictly as recorded `QueueEvent` payloads.
- **Effects as Intents:** The reducer emits intents (`FetchMirror`, `AssembleBatch`, `RecordScenario`, and in Phase 2 `PublishRef`, `LandRef`, `EvictPr`, `EmitReceipt`). The runner executes intents and appends outcomes as new events.
- **Deterministic Replay:** Folding `queue_events` in `seq` order from an empty state (without executing effects) must reconstruct the exact materialized item/batch states. Verified by `node:test` property tests and `grom queue replay --verify`.

---

## 2. Lifecycle States & Vocabularies (`CONSTITUTION.md` § 15)

Closed lifecycle states may use SQL structural/enum checks, while **mutable vocabularies** (event kinds, readiness/blocking reasons, failure reasons) live in a single TypeScript `as const` registry in `src/queue-state-machine.ts` with structural-only SQLite checks:
`CHECK(length(x) BETWEEN 1 AND 64 AND x NOT GLOB '*[^a-z0-9_]*')`.

### 2.1 Queue Item States
- `observed` -> `queued` -> `batched` -> `landed | evicted | withdrawn | superseded`
- `superseded`: triggered by `head_sha` change or base branch retarget. A new `generation` row is created for the new head.
- `withdrawn`: PR closed, converted to draft, or opt-in removed.
- In `shadow` mode, all item/batch rows carry `simulated = 1`.

### 2.2 Readiness Classification
Every observed PR evaluates to one of:
- `eligible`
- `blocked(reason)`: e.g. `draft`, `behind_base`, `merge_conflict`, `missing_approval`, `required_check_failed`, `required_check_pending`, `not_opted_in`, `linear_history_unsupported`
- `unknown(reason)`: e.g. `mergeability_pending`, `required_checks_unreadable`, `check_never_reported`, `coverage_partial`, `command_ambiguous`

### 2.3 Batch Attempt States
- `assembling` -> `conflicted` (terminal) | `technical_error` (terminal) | `built`
- `built` -> `testing` -> `passed` -> `landing` -> `landed` (terminal) | `receipt_pending` (Phase 2)
- Failure / invalidation paths:
  - `testing` -> `failed` -> `bisecting` -> `split` (terminal)
  - `testing` -> `checks_missing` (terminal; never triggers bisection)
  - `*` (except `landing`/`landed`) -> `superseded` (terminal; base moved or member head changed)
  - `*` -> `cancelled` (terminal)

---

## 3. Event Idempotency & Transaction Discipline

**Observation vs. State Identity:**
- Never use global keys like `base:<sha>` (breaks on `X -> Y -> X` revert) or `check:<sha>:<id>:<status>` (collides across `completed` updates).
- Key observations by `(repository_id, target_ref, observed_at_ms, source_cursor)` or `(repository_id, sha, check_run_id, status, conclusion)` and compute state transitions from the ordered observation sequence.

**Atomic Write Transaction (`BEGIN IMMEDIATE`):**
1. `INSERT INTO queue_events (...) ON CONFLICT(event_id) DO NOTHING`. If `changes === 0`, return immediately as a duplicate (no transitions, no effects).
2. Compare-and-set entity version: `UPDATE ... SET state = ?, state_version = state_version + 1 WHERE id = ? AND state_version = ?`. If CAS fails, abort/roll back so no orphan `queue_transitions` are written.
3. Insert `queue_transitions` rows (and `queue_outbox` rows in Phase 2).
4. Commit, then emit the JSONL flight-recorder line.

---

## 4. SQLite WAL Schema (`migrations/queue/0001_initial.sql`)

Stored in a **separate database file** `${GROM_HOST_STATE_PATH}/queue/grom-queue.sqlite` with:
- `PRAGMA foreign_keys = ON`
- `PRAGMA busy_timeout = 5000`
- `PRAGMA journal_mode = WAL` (fail closed if not `wal`)
- Exclusive writer lock at `<db>.writer.lock` using `acquireWriterLock` (`BEGIN IMMEDIATE` with `busy_timeout = 0`) and hard-link rejection.

### Tables (all `STRICT`)
1. `schema_migrations`: identical structure to `migrations/0001_initial.sql` so `applyMigrations(db, queueMigrations)` works unchanged.
2. `queue_ownership`: singleton row locking this DB to `grom-queue`. The Queue ledger stays separate from Review's database even though both share one GitHub App.
3. `queue_events`:
   - `(seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, repository_id TEXT NOT NULL, kind TEXT NOT NULL, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), payload_digest TEXT NOT NULL, observed_at_ms INTEGER NOT NULL, simulated INTEGER NOT NULL CHECK(simulated IN (0, 1)))`
   - Protected by `BEFORE UPDATE` and `BEFORE DELETE` triggers (`RAISE(ABORT, 'queue_events is append-only')`).
4. `poll_cycles`:
   - `(id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, target_ref TEXT NOT NULL, scope TEXT NOT NULL, started_at_ms INTEGER NOT NULL, finished_at_ms INTEGER, outcome TEXT NOT NULL, http_200 INTEGER NOT NULL DEFAULT 0, http_304 INTEGER NOT NULL DEFAULT 0, http_err INTEGER NOT NULL DEFAULT 0, partial INTEGER NOT NULL CHECK(partial IN (0, 1)), detail_json TEXT CHECK(detail_json IS NULL OR json_valid(detail_json)))`
5. `pr_snapshots`:
   - `(id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, pr_number INTEGER NOT NULL CHECK(pr_number > 0), head_sha TEXT NOT NULL, base_ref TEXT NOT NULL, draft INTEGER NOT NULL CHECK(draft IN (0, 1)), mergeable_state TEXT, readiness TEXT NOT NULL, readiness_reason TEXT, merged_at_ms INTEGER, merge_commit_sha TEXT, observed_at_ms INTEGER NOT NULL)`
   - Index `(repository_id, pr_number, observed_at_ms)`.
6. `queue_items`:
   - `(id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, pr_number INTEGER NOT NULL CHECK(pr_number > 0), generation INTEGER NOT NULL CHECK(generation > 0), head_sha TEXT NOT NULL CHECK(length(head_sha) = 40 AND head_sha NOT GLOB '*[^0-9a-f]*'), base_ref TEXT NOT NULL, state TEXT NOT NULL, lane_key TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0, eligible_at_ms INTEGER, enqueued_at_ms INTEGER NOT NULL, bypass_count INTEGER NOT NULL DEFAULT 0, state_version INTEGER NOT NULL DEFAULT 1, terminal_reason TEXT, terminal_at_ms INTEGER, simulated INTEGER NOT NULL CHECK(simulated IN (0, 1)))`
   - `UNIQUE(repository_id, pr_number, generation)`
   - Partial unique index `ON queue_items(repository_id, pr_number) WHERE terminal_at_ms IS NULL` (at most one active generation per PR).
7. `queue_batches`:
   - `(id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, target_ref TEXT NOT NULL, scenario_id TEXT NOT NULL, attempt_kind TEXT NOT NULL, lane_key TEXT NOT NULL, parent_batch_id TEXT REFERENCES queue_batches(id), base_sha TEXT NOT NULL, tree_sha TEXT, batch_sha TEXT, state TEXT NOT NULL, state_version INTEGER NOT NULL DEFAULT 1, member_count INTEGER NOT NULL CHECK(member_count > 0), depth INTEGER NOT NULL DEFAULT 0, author_date_ms INTEGER NOT NULL, ort_duration_ms INTEGER, created_at_ms INTEGER NOT NULL, finished_at_ms INTEGER, failure_reason TEXT, simulated INTEGER NOT NULL CHECK(simulated IN (0, 1)))`
   - Index `(repository_id, scenario_id, created_at_ms)` and `(repository_id, lane_key, state)`.
8. `queue_batch_members`:
   - `(batch_id TEXT NOT NULL REFERENCES queue_batches(id), item_id TEXT NOT NULL REFERENCES queue_items(id), position INTEGER NOT NULL CHECK(position >= 0), pr_head_sha TEXT NOT NULL, step_outcome TEXT NOT NULL, PRIMARY KEY(batch_id, position), UNIQUE(batch_id, item_id))`
9. `queue_transitions`:
   - `(seq INTEGER PRIMARY KEY AUTOINCREMENT, event_seq INTEGER NOT NULL REFERENCES queue_events(seq), entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, from_state TEXT, to_state TEXT NOT NULL, reason TEXT, at_ms INTEGER NOT NULL)`
10. `ci_observations`:
    - `(id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, sha TEXT NOT NULL, check_run_id INTEGER, workflow_run_id INTEGER, run_attempt INTEGER, name TEXT NOT NULL, app_id INTEGER, event_name TEXT, status TEXT NOT NULL, conclusion TEXT, head_sha TEXT, merge_sha TEXT, started_at_ms INTEGER, completed_at_ms INTEGER, observed_at_ms INTEGER NOT NULL)`
    - Index `(repository_id, sha, observed_at_ms)` and `(repository_id, workflow_run_id, run_attempt)`.
11. `queue_outbox` (`migrations/queue/0005_queue_outbox.sql`, Phase 2 `active` landing):
    - `(id TEXT PRIMARY KEY, repository_id, batch_id, kind, target_ref, expected_old_sha, new_sha, payload_json, payload_digest, status, observed_sha, created_at_ms, updated_at_ms, resolved_at_ms)` with `UNIQUE(repository_id, batch_id, kind)`.
    - Structural checks only: `kind` and `status` are token-shaped; their vocabularies (`queueOutboxKinds`, `queueOutboxStatuses`) live in `src/storage/queue-repository.ts`.
    - Partial unique index on `(repository_id, target_ref) WHERE resolved_at_ms IS NULL`: at most one unresolved mutation per target branch.
    - Triggers keep intent columns immutable, resolutions final, rows undeletable, and conflicting `INSERT OR REPLACE` aborted.

---

## 5. JSONL Flight Recorder (`src/queue-flight-recorder.ts`)

- **Purpose:** Diagnostic observability only; SQLite remains the sole source of truth for `report`.
- **Sink:** Uses `createRotatingFileSink({ fileStem: "grom-queue", ... })` in `src/log-sink.ts` inside `${GROM_HOST_STATE_PATH}/queue/logs/`.
- **Record Format (`grom-queue-flight.v1`):**
  ```json
  {
    "schema_version": "grom-queue-flight.v1",
    "seq": 42,
    "event_id": "...",
    "kind": "batch_assembled",
    "observed_at_ms": 1733500000000,
    "simulated": true,
    "transitions": [],
    "effects": []
  }
  ```
- Operational errors/warnings use `createLogger` (`src/logger.ts`) with new `queue.*` event types.
- Never log tokens, private keys, raw PR bodies, or source code snippets.
