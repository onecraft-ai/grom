# Spec 04 — Failure Modes, Invariants, and Test Matrix

## 1. Production Failure Modes Mapped to Invariants

| # | Failure Mode | Invariant / Guard | Phase |
|---|---|---|---|
| 1 | **Flaky test poisoning** | Distinguish reproducible test failure vs. infra conclusion (`cancelled`, `timed_out`, `startup_failure`, `stale`) vs. `unstable`. Retry exact candidate at most `0..1` time on infra failure; never auto-evict on ambiguous/flaky gate. | Phase 2 |
| 2 | **Force-push / PR edit mid-batch** | Fetch by exact `head_sha`; any head change, draft conversion, close, or base retarget emits `PrHeadChanged` / `Withdrawn`, superseding non-terminal batches immediately. | Night 1+ |
| 3 | **Branch protection / ruleset deadlock** | Check rulesets (`GET /rules/branches/{b}`) when readable; otherwise `unknown(required_checks_unreadable)`. Active mode requires explicit App ruleset bypass + FF-only CAS; linear-history-only repos fail closed (`blocked(linear_history)`). | Night 1+ |
| 4 | **`pull_request` vs. `push` check divergence & `skipped`/`neutral`** | Never treat missing, `skipped`, or `neutral` required checks as passing; never bisect on `checks_missing` / `check_never_reported`. Verify `(check_name, app_id)` provenance. | Phase 2 |
| 5 | **Large-diff starvation** | Order by `(effective_priority DESC, enqueued_at_ms ASC, pr_number ASC)` with aging; `bypass_count >= max_bypass` pins item to head of next batch (alone if needed, or explicit blocked outcome if technically invalid). | Night 1+ |
| 6 | **Out-of-order / dropped poll events & pagination shift** | Use `per_page=100`, stable sort, and `10m` full reconcile (including recent closed PRs). Mark `poll_cycles.partial = 1` on multi-page overflow or page error; re-evaluate state from latest observations. | Night 1+ |
| 7 | **Crash mid-landing** | Persist `queue_outbox` intent before mutation; separate `landed` vs. `receipt_pending`; on restart, reconcile live `main` and PRs before assembling new batches. | Phase 2 |
| 8 | **Parallel lanes breaking Not Rocket Science** | Lanes isolate attribution/bisection only. Active landing uses Zuul-style stacked speculation (`B` on `A`'s tip) or explicit repo-declared commutativity. | Phase 2 |
| 9 | **Root / shared-file false disjointness** | Lockfiles, `.github/**`, `.grom/**`, root `package.json`, `tsconfig*.json`, `Dockerfile*`, `CODEOWNERS`, and unparseable paths map to `"global"` barrier lane. | Night 1+ |
| 10 | **Git ORT non-content conflicts & flag traps** | Parse `git merge-tree --write-tree -z` exit code (`0` clean, `1` conflict even with empty path list, `>=2` `technical_error`). Never use `--stdin` or `--quiet` on Night 1; never scan blobs for markers. | Night 1+ |
| 11 | **Squash-merge ancestry break** | Detect real-world PR landing via PR API `merged_at` / `merge_commit_sha`, never `git merge-base --is-ancestor`. | Night 1+ |
| 12 | **ETag / 304 & rate-limit traps** | Key ETag cache on `(installation_id, scope_digest, method, full_url)` (never rotating token). Fallback to unconditional GET if `304` lacks cached body. Persist `Retry-After` / secondary rate-limit pauses. | Night 1+ |
| 13 | **Untrusted `[skip ci]` or command spoofing** | Batch commit messages are coordinator-authored only (never PR titles/bodies). `/grom queue` checks commenter repo permission (`write`+) and binds to exact `head.sha`. | Night 1+ |
| 14 | **ABA race on `PATCH /git/refs`** | `force: false` checks fast-forward only, not expected old SHA. Phase 2 landing requires `--force-with-lease` or GraphQL `updateRefs` `beforeOid`. | Phase 2 |

---

## 2. Verification Matrix (`node:test`)

All tests run via `npm test` (compiled `dist/**/*.test.js`) plus `npm run agent:check && npm run lint && npm run format:check`.

| Suite | File | What It Proves |
|---|---|---|
| **Architecture & Hygiene** | `src/architecture.test.ts` | Reachability from `src/cli.ts`, `better-sqlite3` confined to `src/storage/`, `writeSync`/`renameSync` confined to `src/log-sink.ts`, no `any`/`@ts-ignore`/`biome-ignore`, no SQL `CHECK IN` on mutable vocabularies, zero private/Cyrillic leaks. |
| **S1 State Machine & Replay** | `src/queue-state-machine.test.ts`, `src/storage/queue-sqlite-repository.test.ts` | Idempotent event insertion, CAS rejection on stale `state_version`, `queue_events` append-only triggers, `BEGIN IMMEDIATE` writer lock, deterministic replay (`fold(events) === materialized_tables`), JSONL flight-recorder serialization. |
| **S2 Real Git ORT & Lanes** | `src/queue-git-mirror.test.ts`, `src/queue-lanes.test.ts`, `src/queue-policy.test.ts` | Real local bare-repo `git merge-tree --write-tree -z` tests covering clean merge, content conflict, `modify/delete`, `dir/file`, rename/rename, unrelated histories (`technical_error`), deterministic `commit-tree` SHA, union-find lanes + barrier globs, `max_bypass` starvation pinning. |
| **S3 Poller & Shadow Runner** | `src/queue-github-poller.test.ts`, `src/queue-shadow-runner.test.ts` | Mocked HTTP transport: `200 -> 304` ETag reuse, `304` with empty cache fallback, `Link: next` pagination & `partial = 1`, `403`/`429` `Retry-After` backoff, read-only permission enforcement (fail-closed on `write`), `merged_at` squash detection, zero external mutations. |
| **S4 Report CLI** | `src/storage/queue-report-storage.test.ts` | Fixed `as_of` `[lo, hi)` windowing, carry-in at left boundary, right-censored episodes, `N/A` on zero landed, union-of-intervals CI occupancy (clipped to window), `--json` schema stability, Observed vs. Scenario separation. |
