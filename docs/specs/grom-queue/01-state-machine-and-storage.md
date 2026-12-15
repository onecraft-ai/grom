# State Machine and Storage

## Events and transitions

`src/queue-state-machine.ts` owns the event, state, and reason vocabularies. The reducer takes an exact snapshot and one event. Clock times and external results enter as recorded facts. It returns a transition plan and mechanical effect intents for mirror fetch, assembly, and scenario recording. The runner owns I/O.

- A PR observation creates or updates a queue item. Later head, base, or readiness changes can supersede an item generation or withdraw it from the queue. A member of a native GitHub stack is recorded against the stack's trunk, so its item looks like any other item for that target. Every member of a stack's landing prefix is recorded with the prefix's shared readiness, which is the readiness of its lowest blocking member.
- Eligible items move among `queued` and `batched` until a terminal outcome. A failed or superseded batch releases members that remain eligible. A confirmed merge or batch landing records `landed`. `batch_assembly_started` optionally records `bypassedItemIds` so `bypassCount` persists across reloads and deterministic replay.
- A confirmed singleton failure holds the exact head even when it appears as an unlabeled dependency in a stack. A later authorized enqueue can lift the hold. If it arrives before the next poll, the previous eligible observation can still match byte for byte. The runner checks the latest item generation before discarding duplicates so that this enqueue creates a fresh queued generation.
- A batch starts in `assembling`. ORT yields `built`, `conflicted`, or `technical_error`. Published speculative batches move to `testing`. Pass, failure, missing checks, or cancellation determine the next transition. A failed multi-member batch records a split reason and schedules a narrower probe.
- Active landing moves a green speculative batch through `landing`. An unknown mutation receipt moves it to `receipt_pending` until the live target determines the outcome. In both `canary` and `active` modes, a 2-deep dependent batch (`AB` after `A`) can test concurrently; when `A` records `batch_landed` in `active` mode, `AB` is promoted to `A`'s commit SHA and clears its predecessor link for fresh landing verification instead of being invalidated.

## SQLite ledger

`src/storage/queue-sqlite-repository.ts` owns the shared SQLite WAL database at `<GROM_HOST_STATE_PATH>/queue/grom-queue.sqlite`. Repository IDs scope queue history and projections within the ledger. The hosted process holds a dedicated writer lock and applies the append-only `migrations/queue/` stream at open. Each event append atomically verifies the planned versions, inserts the event and transition rows, and updates the item and batch projections. Repeated event IDs are accepted only when the recorded content agrees.

| Data | Tables |
| --- | --- |
| Replay inputs and decisions | `queue_events`, `queue_transitions` |
| Current item and batch projections | `queue_items`, `queue_batches`, `queue_batch_members` |
| Observations and coverage | `pr_snapshots`, `poll_cycles` |
| Webhook delivery receipts and command bindings | `queue_deliveries` |
| Open-list head evidence for command authorization | `queue_listed_heads` |
| PRs whose owned Check Runs may need withdrawal | `queue_tracked_checks` |
| Landing intent and receipt | `queue_outbox` |
| Ephemeral ref cleanup obligations | `queue_pending_refs` |

`queue_deliveries` hashes the raw HTTP body for deduplication and conflict detection, retains only the reduced typed payload needed for command recovery (both `issue_comment` and `check_run` `requested_action` `requeue`) and `push` ref checks, and persists `head_sha` when a queue command is authorized so exact-head bindings survive coordinator restarts.

Migration `0009` adds two projections outside replay. Each unambiguous entry in the open listing, even if a later page fails, supplies the first and last sightings of the current head and the last sighting of the previous different head. This lets the command ledger detect a push away and back without fetching every PR individually. Check Run tracking starts before publication and survives restarts. On upgrade the latest PR observations seed tracking for outstanding participants. Closing an unmerged PR or retargeting it pauses withdrawal until it reappears on this target. For an open PR still on the target, a failed withdrawal stays tracked until the owned Check Run is updated or confirmed absent.

Before publishing an ephemeral ref, the testing transition records the cleanup obligation. Before landing, the coordinator records the expected old SHA, candidate SHA, and request identity in the outbox. Recovery compares an unresolved landing intent to the live target. Ref cleanup clears an obligation after deletion is verified.

Outbox kinds live in one TypeScript registry. A `land_ref` intent is a compare-and-swap ref update. A `merge_stack` intent records GitHub's atomic stack merge. Its `expected_old_sha` is the verified target tip and its `new_sha` is the exact top head that guards the merge. Its immutable payload holds `{ mode, stackNumber, members: [{ prNumber, headSha }], mergeMethod }`. Migration `0008` adds two columns outside the immutable intent. `receipt_ref` stores GitHub's request identifier once, after GitHub accepts the merge. `landed_base_sha` stores the target tip a landed merge commit was built on, when its first parent proves it. A stack intent resolves from GitHub's stored result for its receipt. Without a readable receipt, or after GitHub drops it after 24 hours, the intent resolves from the live top pull request: merged means `landed`, and open after the grace period means `not_applied`. Outbox rows are not replay inputs, so `replay --verify` parity is unchanged. Members of a landed stack become `landed` through their `pr_closed` observations, the same path fast-path landings use.

## Replay and flight records

`grom queue replay --verify [--repo <owner/name|id>]` reads events, transitions, and materialized state from one read-only SQLite snapshot. With a selector it verifies one repository. Without a selector it verifies the entire ledger, including a ledger with several repositories. It folds events in sequence and compares transitions and projections without executing effects. It can run while `grom serve` holds the writer lock. With no ledger it reports zero events and creates no ledger or state directory.

The rotating `grom-queue.jsonl` flight recorder emits structured event and transition diagnostics through the shared log sink. The SQLite ledger supplies replay evidence.
