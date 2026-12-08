# State Machine and Storage

## Events and transitions

`src/queue-state-machine.ts` owns the event, state, and reason vocabularies. The reducer takes an exact snapshot and one event. Clock times and external results enter as recorded facts. It returns a transition plan and mechanical effect intents for mirror fetch, assembly, and scenario recording. The runner owns I/O.

- A PR observation creates or updates a queue item. Later head, base, or readiness changes can supersede an item generation or withdraw it from the queue.
- Eligible items move among `queued` and `batched` until a terminal outcome. A failed or superseded batch releases members that remain eligible. A confirmed merge or batch landing records `landed`. `batch_assembly_started` optionally records `bypassedItemIds` so `bypassCount` persists across reloads and deterministic replay.
- A batch starts in `assembling`. ORT yields `built`, `conflicted`, or `technical_error`. Published speculative batches move to `testing`. Pass, failure, missing checks, or cancellation determine the next transition. A failed multi-member batch records a split reason and schedules a narrower probe.
- Active landing moves a green speculative batch through `landing`. An unknown mutation receipt moves it to `receipt_pending` until the live target determines the outcome. In both `canary` and `active` modes, a 2-deep dependent batch (`AB` after `A`) can test concurrently; when `A` records `batch_landed` in `active` mode, `AB` is promoted to `A`'s commit SHA and clears its predecessor link for fresh landing verification instead of being invalidated.

## SQLite ledger

`src/storage/queue-sqlite-repository.ts` owns the shared SQLite WAL database at `<GROM_HOST_STATE_PATH>/queue/grom-queue.sqlite`. Repository IDs scope queue history and projections within the ledger. The hosted process holds a dedicated writer lock and applies the append-only `migrations/queue/` stream at open. Each event append atomically verifies the planned versions, inserts the event and transition rows, and updates the item and batch projections. Repeated event IDs are accepted only when the recorded content agrees.

| Data | Tables |
| --- | --- |
| Replay inputs and decisions | `queue_events`, `queue_transitions` |
| Current item and batch projections | `queue_items`, `queue_batches`, `queue_batch_members` |
| Observations and coverage | `pr_snapshots`, `ci_observations`, `poll_cycles` |
| Webhook delivery receipts and command bindings | `queue_deliveries` |
| Landing intent and receipt | `queue_outbox` |
| Ephemeral ref cleanup obligations | `queue_pending_refs` |

`queue_deliveries` hashes the raw HTTP body for deduplication and conflict detection, retains only the reduced typed payload needed for command recovery (both `issue_comment` and `check_run` `requested_action` `requeue`) and `push` ref checks, and persists `head_sha` when a queue command is authorized so exact-head bindings survive coordinator restarts.

Before publishing an ephemeral ref, the testing transition records the cleanup obligation. Before landing, the coordinator records the expected old SHA, candidate SHA, and request identity in the outbox. Recovery compares an unresolved landing intent to the live target. Ref cleanup clears an obligation after deletion is verified.

## Replay and flight records

`grom queue replay --verify [--repo <owner/name|id>]` reads events, transitions, and materialized state from one read-only SQLite snapshot. With a selector it verifies one repository. Without a selector it verifies the entire ledger, including a ledger with several repositories. It folds events in sequence and compares transitions and projections without executing effects. It can run while `grom serve` holds the writer lock. With no ledger it reports zero events and creates no ledger or state directory.

The rotating `grom-queue.jsonl` flight recorder emits structured event and transition diagnostics through the shared log sink. The SQLite ledger supplies replay evidence.
