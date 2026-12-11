# Spec 04 — Failure Modes, Invariants, and Test Matrix

## 1. Production Failure Modes Mapped to Invariants

| # | Failure Mode | Invariant / Guard | Applies to |
|---|---|---|---|
| 1 | **Flaky test poisoning** | Distinguish reproducible test failure vs. infra conclusion (`cancelled`, `timed_out`, `startup_failure`, `stale`) vs. `unstable`. Retry exact candidate at most `0..1` time on infra failure; never auto-evict on ambiguous/flaky gate. With `queue.speculation.confirmFailedSingleton`, a singleton's reported failure is tested once more on a fresh commit of the same tree: green records `batch_flake_confirmed` and proceeds, red evicts the head with `singleton_failure_confirmed` until a new head or an explicit `/grom queue`. | Hosted speculation |
| 2 | **Force-push / PR edit mid-batch** | Fetch by exact `head_sha`; live verification stops stale batches when a member changes head, becomes a draft, closes, or changes base. | Queue |
| 3 | **Branch protection / ruleset deadlock** | Active landing checks live rulesets and fails closed on unreadable policy. With required linear history, only an already-green singleton can land through CAS at its exact head, after verifying the entire base-to-head range has no merge commits and the merge-method policy permits the update. Squash-only policies block CAS landing. | Queue |
| 4 | **`pull_request` vs. `push` check divergence & `skipped`/`neutral`** | Never treat missing, `skipped`, or `neutral` required checks as passing; never bisect on `checks_missing` / `check_never_reported`. Verify `(check_name, app_id)` provenance. | Hosted speculation |
| 5 | **Large-diff starvation** | Order by `(effective_priority DESC, enqueued_at_ms ASC, pr_number ASC)` with aging. The selection helper also gives precedence to items at the bypass threshold. | Queue |
| 6 | **Out-of-order / dropped poll events & pagination shift** | Use `per_page=100`, stable sort, and `10m` full reconcile (including recent closed PRs). Mark `poll_cycles.partial = 1` on multi-page overflow or page error; re-evaluate state from latest observations. | Queue |
| 7 | **Crash mid-landing** | Persist `queue_outbox` intent before mutation; separate `landed` vs. `receipt_pending`; Reconcile against the live target before new work, including after a downgrade with an open landing batch. | Hosted speculation |
| 8 | **Parallel lanes breaking Not Rocket Science** | Lanes isolate attribution and bisection. Each batch builds against one verified base tip and the active runner lands through compare-and-swap. | Hosted speculation |
| 9 | **Root / shared-file false disjointness** | Lockfiles, `.github/**`, `.grom/**`, root `package.json`, `tsconfig*.json`, `Dockerfile*`, `CODEOWNERS`, and unparseable paths map to `"global"` barrier lane. | Queue |
| 10 | **Git ORT non-content conflicts & flag traps** | Parse `git merge-tree --write-tree -z` exit code (`0` clean, `1` conflict even with empty path list, `>=2` `technical_error`). Never use `--stdin` or `--quiet`; never scan blobs for markers. When a multi-PR batch hits `batch_conflicted`, isolate and drop only the conflicting member and fall back to the clean prefix immediately. | Queue |
| 11 | **Squash-merge ancestry break** | Detect real-world PR landing via PR API `merged_at` / `merge_commit_sha`, never `git merge-base --is-ancestor`. | Queue |
| 12 | **ETag / 304 & rate-limit traps** | Key ETag cache on `(installation_id, scope_digest, method, full_url)` (never rotating token). Fallback to unconditional GET if `304` lacks cached body. Persist `Retry-After` / secondary rate-limit pauses. | Queue |
| 13 | **Untrusted `[skip ci]` or command spoofing** | Batch commit messages are coordinator-authored only (never PR titles/bodies). `/grom queue` checks commenter repo permission (`write`+) and binds to exact `head.sha`. | Queue |
| 14 | **ABA race on `PATCH /git/refs`** | `force: false` checks fast-forward only, not expected old SHA. Active landing uses GraphQL `updateRefs` with `beforeOid`. | Hosted speculation |
| 15 | **Workflow changes without a workflow grant** | GitHub refuses ref updates that bring in `.github/workflows/` changes without `workflows` permission. `block` (default) refuses them with `workflow_permission_required` in canary and active. `isolated` (instance and repository) lands each alone in active mode on the fast path at its exact head, never in a speculative batch or on a `grom-queue/*` ref, with a per-landing token that must carry exactly `metadata: read`, `contents: write`, `workflows: write`; any other grant fails closed before the intent. While it is current, otherwise landable, approved on its exact head by a write holder, and waits only for its checks or its fast path, a `workflow_barrier` holds speculative landings, new batches, and other fast-path landings so it cannot starve behind them. It gets one `queue.speculation.maxWaitMs` window per PR and target tip, and only a refusal proving its head cannot land on that tip releases it. | Queue |
| 16 | **Ref cleanup failure or restart** | Record the cleanup obligation before ref publication and clear it after verified deletion. Writable cycles retry pending cleanup for finished batches. Shadow and disabled cycles perform no GitHub writes. | Hosted speculation |

### Workflow barrier cycle matrix

Applies only in active mode with `queue.workflowChanges: isolated`. "Held" means: green speculative batches wait in `passed`, no batch starts, and the fast path is offered only to barrier members. Scenarios run through `speculativeQueueScenario` in `src/queue-active-runner.test.ts`.

| Cycle state | Barrier | Others may land | Scenario |
|---|---|---|---|
| First hold: current tip, pending checks, readable positive admission | held | no | `workflow_barrier`, `workflow_barrier_batch` |
| First hold with unreadable reviews, `block`, failed checks, behind, no write approval, mergeability pending | none | yes | `workflow_barrier_unreadable_first`, `_block`, `_failed`, `_behind`, `_unapproved`, `workflow_isolated_mixed` |
| Unbroken hold; this cycle cannot read reviews, permissions, CI, or the pull request itself | held (`unreadable`) | no | `workflow_barrier_sticky_*`, `workflow_barrier_matrix_pull_unreadable` |
| Unbroken hold; mirror or candidate preparation unavailable | held from the ledger | no | `workflow_barrier_matrix_mirror_unavailable` |
| Unbroken hold; targeted wake without the barrier pull request | held (cached observation) | no | `workflow_barrier_matrix_targeted_wake` |
| Unbroken hold; process restart | held (window and continuity from the ledger) | no | `workflow_barrier_matrix_restart`, `workflow_barrier_bound` |
| Barrier pull request closed, retargeted, unlabeled, or approval revoked | released, never revived on unreadable facts on that tip | yes | `workflow_barrier_matrix_closed`, `_retargeted`, `_unlabeled`, `workflow_barrier_no_revival` |
| Target tip moved externally | none on the new tip (pull request behind) | the stale batch is superseded | `workflow_barrier_matrix_tip_moved` |
| New head of the same pull request | held in the same window | no | `workflow_barrier_moved` |
| Window closed | expired | yes | `workflow_barrier_bound`, `workflow_barrier_moved` |
| Own fast path refused definitely (missing approval, conflict, failed check, behind, exhausted attempts) | released | yes | `workflow_barrier_refused_*`, `workflow_barrier_exhausted` |
| Own fast path refused transiently (unreadable approvals or ancestry, token unavailable, mergeability pending) | held | no | `workflow_barrier_transient_*` |
| Barrier pull request green on the current tip | held until it lands on its own fast path | no | `workflow_barrier`, `workflow_barrier_batch` |
| Landing receipt pending or another landing in flight | unchanged; the cycle lands nothing until reconciliation | no | existing receipt scenarios |

---

## 2. Verification Matrix (`node:test`)

All tests run via `npm test` (compiled `dist/**/*.test.js`) plus `npm run agent:check && npm run lint && npm run format:check`.

| Suite | File | What It Proves |
|---|---|---|
| **Architecture & Hygiene** | `src/architecture.test.ts` | Reachability from `src/cli.ts`, `better-sqlite3` confined to `src/storage/`, `writeSync`/`renameSync` confined to `src/log-sink.ts`, no `any`/`@ts-ignore`/`biome-ignore`, no SQL `CHECK IN` on mutable vocabularies, zero private/Cyrillic leaks. |
| **State machine and replay** | `src/queue-state-machine.test.ts`, `src/storage/queue-sqlite-repository.test.ts`, `src/queue-command.test.ts` | Idempotent event insertion, CAS rejection on stale `state_version`, `queue_events` append-only triggers, `BEGIN IMMEDIATE` writer lock, deterministic replay (`fold(events) === materialized_tables`), read-only CLI replay while the hosted writer holds the lock. |
| **Git ORT and lanes** | `src/queue-git-mirror.test.ts`, `src/queue-lanes.test.ts`, `src/queue-policy.test.ts` | Real local bare-repo `git merge-tree --write-tree -z` tests covering clean merge, content conflict, `modify/delete`, `dir/file`, rename/rename, unrelated histories (`technical_error`), deterministic `commit-tree` SHA, union-find lanes + barrier globs, batch minimum and maximum, bypass ordering. |
| **Poller and shadow runner** | `src/queue-github-poller.test.ts`, `src/queue-shadow-runner.test.ts` | Mocked HTTP transport: `200 -> 304` ETag reuse, `304` with empty cache fallback, `Link: next` pagination & `partial = 1`, `403`/`429` `Retry-After` backoff, read-only permission enforcement (fail-closed on `write`), `merged_at` squash detection, zero external mutations. |
| **Canary runner** | `src/queue-canary-runner.test.ts`, `src/queue-speculation.test.ts` | Exact candidate refs, ordered-prefix bisection, suffix interaction probe, ORT conflict isolation & clean-prefix fallback, depth-2 pipelined canary speculation, missing-check and infrastructure retry bounds, ref cleanup before terminal outcomes. |
| **Active runner** | `src/queue-active-runner.test.ts`, `src/queue-landing.test.ts` | Fast-path refusal and attempt limits, immutable batch binding, speculative and prefix CAS landing, receipt reconciliation, failed-singleton confirmation (flake landing, confirmed eviction across a base advance, no confirmation for missing checks or infrastructure failures), isolated workflow landings (exact-head fast path only, `behind_base`, canary still blocked, never batched, exact per-landing workflow token, reconciled log path), and the workflow barrier (engages on pending checks; holds a green batch; releases on landing, failure, falling behind, the window across a restart, a missing approval, a merge conflict, a failed check, a definite `behind_base`, and exhausted attempts; holds through unreadable approvals or ancestry, an unavailable workflow token, and pending mergeability; keeps an admitted hold through unreadable reviews, reviewer permissions, or checks, but needs readable facts for the first hold; repeated pushes stay in one window; never with `block`, without a write holder's approval, or while mergeability is pending). |
| **Coordinator and runtime** | `src/queue-runner.test.ts`, `src/queue-runtime.test.ts`, `src/queue-config.test.ts`, `src/queue-ephemeral-ref.test.ts` | Exact-base policy, downgrade and receipt safety, disabled assembly suppression, restart cleanup, Check Run sync, hosted bootstrap, in-flight request abortion and writer-lock release, ref encoding. |
| **Report CLI** | `src/storage/queue-report-storage.test.ts` | Fixed `as_of` `[lo, hi)` windowing, carry-in at left boundary, right-censored episodes, `N/A` on zero landed, union-of-intervals CI occupancy (clipped to window), `--json` schema stability, measured speculative CI verdicts, verified landings, and separation of observed facts from estimates. |
| **Queue Advisor** | `src/engines/queue-diagnosis-engine.test.ts`, `src/queue-advisor.test.ts`, `src/storage/queue-advisor-storage.test.ts` | Read-only log-only tool boundary (`log_search`/`log_read`), closed schema validation, secret redaction, non-blocking deduplication by failing run IDs, daily/concurrency budget caps, and separate advisor SQLite store. |
