# GROM Queue Specifications — Executive Synthesis & Implementation Plan

- **Status:** Specification Ready (Night 1 `shadow` MVP + Phase 2 `active` Roadmap)
- **Runtime:** TypeScript on Node 24 (`grom` toolchain, `node:test`, Biome, strict ESM `.js` imports)
- **Transport (Night 1):** GitHub REST API conditional polling (`ETag` / `If-None-Match`)
- **Related Docs:** [`grom-queue-architecture.md`](../../decisions/grom-queue-architecture.md) · [`merge-queue-corpus.md`](../../research/merge-queue-corpus.md) · [`CONSTITUTION.md`](../../../CONSTITUTION.md)

---

## 1. Best Practices (What to Do)

Distilled from inspecting `rust-lang/bors`, `bors-ng`, `kodiak`, `bulldozer`, Uber SubmitQueue/BLRD, Zuul, and GROM's own architectural invariants:

1. **Separate policy evaluation from external mutation (`bulldozer` pattern):** Keep eligibility, ordering, lane partitioning, and state transitions in pure TypeScript modules (`queue-policy.ts`, `queue-lanes.ts`, `queue-state-machine.ts`) with zero I/O. Isolate GitHub mutations in `queue-landing.ts` (Phase 2 only).
2. **Treat GitHub as the source of live state (`CONSTITUTION.md` § 1):** Stored SQLite state is a durable cache/ledger, never higher authority than live GitHub refs and PR revisions. Re-verify `base_sha`, `head.sha`, and permissions before any mutation.
3. **Share GROM's App and configuration; isolate Queue state and failure domains (`CONSTITUTION.md` § 8):**
   - In the product, Queue shares Review's **single GitHub App**, **single webhook receiver**, **single `.grom/grom.yaml`**, and **single `grom serve`** process. Queue tokens are narrowed per request to what the current mode needs.
   - Queue keeps a **separate SQLite ledger** (`queue/grom-queue.sqlite`), **separate writer lock**, **separate rotating JSONL log** (`grom-queue.jsonl`), and **separate bare mirror** directory. A Queue fault therefore never corrupts Review state.
   - The standalone `grom queue serve` exists **only for the isolated pilot**. It falls back from `GROM_QUEUE_GITHUB_APP_ID`, `GROM_QUEUE_GITHUB_INSTALLATION_ID`, and `GROM_QUEUE_GITHUB_APP_PRIVATE_KEY_PATH` to the matching `GROM_GITHUB_*` values. The `GROM_QUEUE_*` overrides remain available so a pilot can run under a dedicated App.
   - In Night 1 `shadow` mode, `GROM Queue` requests read-only installation permissions (`metadata`, `contents`, `pull_requests`, `checks`, `statuses`, and optionally `actions` for run-attempt durations) and fails closed if any `write` permission is returned.
4. **Assemble speculative trees locally with `git merge-tree --write-tree -z`:** Pin `merge.renameLimit`, `core.hooksPath=/dev/null`, `gc.auto=0`, and disable custom `merge.*.driver`s. Parse exit codes (`0` clean, `1` conflict, `>=2` technical error) and NUL-delimited paths—never human prose.
5. **Preserve the Not Rocket Science Rule across parallel lanes:** Path-disjoint lanes separate *failure attribution* and *bisection*, not trunk state. In `active` mode, either land via a Zuul-style stacked speculation chain (`B` built on `A`'s speculative tip) or require explicit repository-declared commutativity.
6. **Separate Observed facts from Scenario estimates (`CONSTITUTION.md` § 7):** Night 1 `shadow` reports observed CI runs, rebase-triggered reruns, real ORT conflict rates, CI wall-clock occupancy (union of intervals), and poll coverage separately from bounded scenario estimates (`B=1` vs `B=3` under a named `assumption_set`).
7. **Store append-only raw facts on Night 1; compute projections in memory:** Keep SQLite focused on immutable events, PR snapshots, CI observations, poll cycles, and batch attempts. Compute report aggregations in a single `BEGIN DEFERRED` read-only snapshot transaction (reusing `parseReportDuration` and `percentile` from `src/storage/report-storage.ts`).

---

## 2. Hard Anti-Patterns (What NEVER to Do)

1. **NEVER land a tree that was not tested:** Do not land lane `B` on `main@X+A` if `B` was only tested on `main@X`, and do not use GitHub's squash/rebase merge API after batch testing (it creates an untested commit SHA).
2. **NEVER trust `git merge-tree` exit code alone or parse conflict markers from blobs:**
   - Do not use `--stdin` (exits `0` even on conflicts) or `--quiet` (historical edge-case bugs) in Night 1.
   - Non-content conflicts (`modify/delete`, `dir/file`, rename/rename) may have no `<<<<<<<` markers. Always inspect exit code + `-z` conflicted path output.
   - Do not claim `merge-tree` "never touches the filesystem"—it writes loose objects into the bare mirror; serialize `fetch` and `merge-tree` and avoid `gc --prune=now` on the hot path.
3. **NEVER treat missing, pending, `skipped`, or `neutral` checks as green:** Missing checks must hit a deadline (`checks_missing` / `check_never_reported`) without triggering bisection or blaming PRs.
4. **NEVER match required checks by name alone:** Verify `(check_name, app_id)` against branch rulesets so untrusted apps cannot spoof required contexts.
5. **NEVER trust GitHub's `mergeable` / `mergeable_state` for mergeability or `is-ancestor` for squash-landed detection:** `mergeable` is lazy (`null`/`unknown`); use `merge-tree` locally. Squash merges break commit ancestry; detect real-world landing from PR API `merged_at` / `merge_commit_sha`.
6. **NEVER trust `PATCH /git/refs` `{ force: false }` as full CAS:** `force: false` checks fast-forward only, not expected old SHA (vulnerable to ABA if `main` is force-rewound). Phase 2 requires `git push --force-with-lease` or GraphQL `updateRefs` with `beforeOid`.
7. **NEVER put untrusted PR titles/bodies into batch commit messages:** A `[skip ci]` token in a PR title would suppress CI. Use coordinator-authored commit messages only.
8. **NEVER treat `304 Not Modified` without a valid cached body as empty, or key the ETag cache on the rotating installation token:** Key on `(installation_id, scope_digest, method, full_url)`.
9. **NEVER violate `src/architecture.test.ts` boundaries:**
   - No subdirectories under `src/` besides `src/engines/` and `src/storage/`.
   - No `better-sqlite3` outside `src/storage/`.
   - No `writeSync` / `renameSync` outside `src/log-sink.ts`.
   - No `any`, `@ts-ignore`, `biome-ignore`, `export default`, barrel files, or `error.name` as a machine reason code.
   - No SQL `CHECK (... IN (...))` on mutable reason/event vocabularies (`CONSTITUTION.md` § 15).
   - No top-level `merge` or `push` CLI verbs (`src/cli.ts` reserves them to exit `3`).
   - No `queue:` key in `.grom/grom.yaml` on Night 1 (`schemas/grom-config.v1.schema.json` has `additionalProperties: false`); use `GROM_QUEUE_*` env vars.

---

## 3. Module Layout & Boundary Compliance

All GROM Queue source modules live flat in `src/` and `src/storage/`, dispatched via `grom queue <serve|report|replay>` in `src/cli.ts` so every module is reachable from existing test/executable roots:

```text
src/cli.ts                              + `grom queue <serve|report|replay>` -> import("./queue-command.js")
src/queue-command.ts                    CLI parsing, env config loading, wiring
src/queue-config.ts                     Typed GROM_QUEUE_* env config (Night 1: mode=shadow only)
src/queue-state-machine.ts              Pure reducer + TS vocab registries (states, events, reasons)
src/queue-policy.ts                     Pure eligibility, ordering, aging, B* scenario sizing
src/queue-lanes.ts                      Pure union-find path-prefix partitioner + barrier globs
src/git-process.ts                      Shared git(), gitEnvironment(), splitNul(), credential helper
src/queue-git-mirror.ts                 Bare mirror lifecycle + git merge-tree / commit-tree wrapper
src/queue-github-poller.ts              Conditional-GET ETag poller + rate-limit budgeter
src/queue-flight-recorder.ts            grom-queue-flight.v1 JSONL serializer -> src/log-sink.ts
src/queue-shadow-runner.ts              Night 1 shadow coordinator loop (read-only, no mutations)
src/storage/queue-repository.ts         Types-only storage interface (no better-sqlite3)
src/storage/queue-sqlite-repository.ts  SQLite WAL ledger + writer lock (better-sqlite3 lives here)
src/storage/queue-report-storage.ts     Read-only BEGIN DEFERRED snapshot + in-memory report math
migrations/queue/0001_initial.sql       Separate migration stream (applied via applyMigrations)
```

Shared helper updates required in existing `grom` files:
- `src/storage/migrations.ts`: generalize `loadMigration(stream, version, name)` (or directory parameter) so `migrations/queue/` loads cleanly alongside `migrations/`.
- `src/log-sink.ts`: add optional `fileStem` (default `"grom"`) to `createRotatingFileSink` so queue logs write `grom-queue.jsonl` without colliding with Review rotation.
- `src/storage/sqlite-repository.ts`: export `acquireWriterLock` and `canonicalDatabasePath` (keeping `BEGIN IMMEDIATE` inside `sqlite-repository.ts` per `architecture.test.ts`).
- `src/storage/report-storage.ts`: export `parseReportDuration` and `percentile` for reuse in `queue-report-storage.ts`.
- `src/git-review-source.ts`: extract `git()` / `gitEnvironment()` / `splitNul()` / temp credential helper into `src/git-process.ts`.

---

## 4. Ordered Implementation Plan (Night 1 `shadow` MVP)

Slices **S1** and **S2** have zero external network dependencies and can be built in parallel after the shared-helper prep; **S3** and **S4** depend on S1/S2 contracts and can be built in parallel once S1 types stabilize.

| Slice | Scope & Owned Files | Key Deliverables & Acceptance Criteria |
|---|---|---|
| **Prep** | `src/cli.ts`, `src/log-sink.ts`, `src/storage/migrations.ts`, `src/storage/sqlite-repository.ts`, `src/storage/report-storage.ts`, `src/git-process.ts` | Generalize migration stream, `fileStem`, exported lock/percentile helpers, and shared `git-process.ts`. Existing `npm test` + `architecture.test.ts` remain green. |
| **S1** | `src/queue-state-machine.ts`, `src/queue-flight-recorder.ts`, `src/storage/queue-repository.ts`, `src/storage/queue-sqlite-repository.ts`, `migrations/queue/0001_initial.sql` | Pure `planQueueStep` reducer, TS registries, `STRICT` SQLite WAL schema, idempotent `BEGIN IMMEDIATE` event append + CAS, JSONL flight recorder, deterministic replay test (`grom queue replay --verify`). |
| **S2** | `src/queue-git-mirror.ts`, `src/queue-lanes.ts`, `src/queue-policy.ts` | Bare mirror manager (`gc.auto=0`, `core.hooksPath=/dev/null`, `merge.renameLimit`), `merge-tree --write-tree -z` parser, deterministic `commit-tree`, union-find lane partitioner + barrier globs, real local bare-repo `node:test` suite. |
| **S3** | `src/queue-github-poller.ts`, `src/queue-shadow-runner.ts`, `src/queue-config.ts`, `src/queue-command.ts` | Conditional-GET HTTP client (`ETag`, `304`, `Link`, `Retry-After`, `X-Poll-Interval`), read-only token guard, 60s poll + 10m reconcile loop, `shadow` batch assembly (`B=1`, `B=3`, lane diagnostics), poll coverage logging. |
| **S4** | `src/storage/queue-report-storage.ts`, `grom queue report` | Single-snapshot `BEGIN DEFERRED` reader, `--since` UTC window `[as_of - W, as_of)`, Observed vs Scenario sections, coverage + carry-in + right-censored counts, nearest-rank `p50`/`p95`, `--json` output. |

### Phase 2 (`active` Mode) Roadmap
1. Deliberate `architecture.test.ts` amendment for `src/queue-landing.ts` (`contents: "write"`).
2. Explicit opt-in policy in `.grom/grom.yaml` (`grom-config.v2.schema.json` or backwards-compatible `v1` extension) + commenter permission verification (`write`/`maintain`/`admin`) bound to `head.sha`.
3. CI equivalence gate on ephemeral `grom-queue/*` refs (or draft tracking PRs) with `(name, app_id)` ruleset matching, `skipped`/`neutral` rejection, and missing-check deadlines.
4. Ruleset bypass + CAS landing (`--force-with-lease` or `updateRefs` `beforeOid`), `queue_outbox` (`landed` vs `receipt_pending`), `O(log B)` monotonic bisection + `interaction` classification, and `0..1` infra retry budget.

---

## 5. Specification Index

1. [`01-state-machine-and-storage.md`](01-state-machine-and-storage.md) — Reducer contract, lifecycle states, SQLite WAL schema, and JSONL flight recorder.
2. [`02-git-ort-and-lanes.md`](02-git-ort-and-lanes.md) — Bare mirror, `git merge-tree --write-tree -z` contract, union-find lanes, barrier globs, and starvation bounds.
3. [`03-github-transport-and-shadow.md`](03-github-transport-and-shadow.md) — Conditional-GET ETag poller, `shadow` lifecycle, counterfactual methodology, `report` CLI, and Phase 2 `active` requirements.
4. [`04-failure-modes-and-test-matrix.md`](04-failure-modes-and-test-matrix.md) — Production failure modes mapped to invariants and executable tests.
