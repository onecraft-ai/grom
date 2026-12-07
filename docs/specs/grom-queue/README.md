# GROM Queue Specifications

- **Runtime:** TypeScript on Node 24 (`grom` toolchain, `node:test`, Biome, strict ESM `.js` imports)
- **Transport:** Conditional GitHub REST polling and hosted webhook wakeups
- **Related Docs:** [`grom-queue-architecture.md`](../../decisions/grom-queue-architecture.md) · [`merge-queue-corpus.md`](../../research/merge-queue-corpus.md) · [`CONSTITUTION.md`](../../../CONSTITUTION.md)

---

## 1. Best Practices (What to Do)

Distilled from inspecting `rust-lang/bors`, `bors-ng`, `kodiak`, `bulldozer`, Uber SubmitQueue/BLRD, Zuul, and GROM's own architectural invariants:

1. **Separate policy evaluation from external mutation (`bulldozer` pattern):** Keep eligibility, ordering, lane partitioning, and state transitions in pure TypeScript modules (`queue-policy.ts`, `queue-lanes.ts`, `queue-state-machine.ts`) with zero I/O. Keep ref operations in `queue-landing.ts` and Check Run publication in `queue-check-run.ts`.
2. **Treat GitHub as the source of live state (`CONSTITUTION.md` § 1):** Stored SQLite state is a durable cache/ledger, never higher authority than live GitHub refs and PR revisions. Re-verify `base_sha`, `head.sha`, and permissions before any mutation.
3. **Share GROM's App and configuration; isolate Queue state and failure domains (`CONSTITUTION.md` § 8):**
   - In the product, Queue shares Review's **single GitHub App**, **single webhook receiver**, **single `.grom/grom.yaml`**, and **single `grom serve`** process. Queue tokens are narrowed per request to what the current mode needs.
   - Queue keeps a **separate SQLite ledger** (`queue/grom-queue.sqlite`), **separate writer lock**, **separate rotating JSONL log** (`grom-queue.jsonl`), and **separate bare mirror** directory. A Queue fault therefore never corrupts Review state.
   - The standalone `grom queue serve` exists **only for the isolated pilot**. It falls back from `GROM_QUEUE_GITHUB_APP_ID`, `GROM_QUEUE_GITHUB_INSTALLATION_ID`, and `GROM_QUEUE_GITHUB_APP_PRIVATE_KEY_PATH` to the matching `GROM_GITHUB_*` values. The `GROM_QUEUE_*` overrides remain available so a pilot can run under a dedicated App.
   - In `shadow` mode, `GROM Queue` requests read-only installation permissions (`metadata`, `contents`, `pull_requests`, `checks`, `statuses`, and optionally `actions` for run-attempt durations) and fails closed if any `write` permission is returned.
4. **Assemble speculative trees locally with `git merge-tree --write-tree -z`:** Pin `merge.renameLimit`, `core.hooksPath=/dev/null`, `gc.auto=0`, and disable custom `merge.*.driver`s. Parse exit codes (`0` clean, `1` conflict, `>=2` technical error) and NUL-delimited paths—never human prose.
5. **Bind every batch to one target tip:** Lanes guide batch selection and failure attribution. One speculative batch at a time tests against the live target tip, and a newer base invalidates previous results.
6. **Separate Observed facts from Scenario estimates (`CONSTITUTION.md` § 7):** `shadow` reports observed CI runs, rebase-triggered reruns, real ORT conflict rates, CI wall-clock occupancy (union of intervals), and poll coverage separately from bounded scenario estimates (`B=1` vs `B=3` under a named `assumption_set`).
7. **Store append-only raw facts; compute projections in memory:** Keep SQLite focused on immutable events, PR snapshots, CI observations, poll cycles, and batch attempts. Compute report aggregations in a single `BEGIN DEFERRED` read-only snapshot transaction (reusing `parseReportDuration` and `percentile` from `src/storage/report-storage.ts`).

---

## 2. Hard Anti-Patterns (What NEVER to Do)

1. **NEVER land a tree that was not tested:** Do not land lane `B` on `main@X+A` if `B` was only tested on `main@X`, and do not use GitHub's squash/rebase merge API after batch testing (it creates an untested commit SHA).
2. **NEVER trust `git merge-tree` exit code alone or parse conflict markers from blobs:**
   - Do not use `--stdin` (exits `0` even on conflicts) or `--quiet` (historical edge-case bugs).
   - Non-content conflicts (`modify/delete`, `dir/file`, rename/rename) may have no `<<<<<<<` markers. Always inspect exit code + `-z` conflicted path output.
   - Do not claim `merge-tree` "never touches the filesystem"—it writes loose objects into the bare mirror; serialize `fetch` and `merge-tree` and avoid `gc --prune=now` on the hot path.
3. **NEVER treat missing, pending, `skipped`, or `neutral` checks as green:** Missing checks must hit a deadline (`checks_missing` / `check_never_reported`) without triggering bisection or blaming PRs.
4. **NEVER match required checks by name alone:** Verify `(check_name, app_id)` against branch rulesets so untrusted apps cannot spoof required contexts.
5. **NEVER trust GitHub's `mergeable` / `mergeable_state` for mergeability or `is-ancestor` for squash-landed detection:** `mergeable` is lazy (`null`/`unknown`); use `merge-tree` locally. Squash merges break commit ancestry; detect real-world landing from PR API `merged_at` / `merge_commit_sha`.
6. **NEVER trust `PATCH /git/refs` `{ force: false }` as full CAS:** `force: false` checks fast-forward only, not expected old SHA (vulnerable to ABA if `main` is force-rewound). CAS requires `git push --force-with-lease` or GraphQL `updateRefs` with `beforeOid`.
7. **NEVER put untrusted PR titles/bodies into batch commit messages:** A `[skip ci]` token in a PR title would suppress CI. Use coordinator-authored commit messages only.
8. **NEVER treat `304 Not Modified` without a valid cached body as empty, or key the ETag cache on the rotating installation token:** Key on `(installation_id, scope_digest, method, full_url)`.
9. **NEVER violate `src/architecture.test.ts` boundaries:**
   - No subdirectories under `src/` besides `src/engines/` and `src/storage/`.
   - No `better-sqlite3` outside `src/storage/`.
   - No `writeSync` / `renameSync` outside `src/log-sink.ts`.
   - No `any`, `@ts-ignore`, `biome-ignore`, `export default`, barrel files, or `error.name` as a machine reason code.
   - No SQL `CHECK (... IN (...))` on mutable reason/event vocabularies (`CONSTITUTION.md` § 15).
   - No top-level `merge` or `push` CLI verbs (`src/cli.ts` reserves them to exit `3`).
   - Hosted queue policy comes from the instance and the repository configuration at the exact base SHA. Repository environment variables select the repository.

---

## 3. Module Layout & Boundary Compliance

All GROM Queue source modules live flat in `src/` and `src/storage/`, dispatched via `grom queue <serve|report|replay>` in `src/cli.ts` so every module is reachable from existing test/executable roots:

```text
src/cli.ts                              + `grom queue <serve|report|replay>` -> import("./queue-command.js")
src/queue-command.ts                  Queue CLI parsing and dispatch
src/queue-config.ts                   Repository, App, state path, and timing environment settings
src/queue-runtime.ts                  Hosted or standalone startup and poll/webhook loop
src/queue-runner.ts                   Exact-base policy, observation, reconciliation, and dispatch
src/queue-shadow-runner.ts            Read-only local B=1 and B=3 scenarios
src/queue-canary-runner.ts            Canary verdict and suffix interaction probe
src/queue-active-runner.ts            Fast-path landing and speculative landing verdict
src/queue-speculation.ts              Durable batching, CI, retry, bisection, and ref cleanup
src/queue-ephemeral-ref.ts            Reserved ref name encoding and publisher contract
src/queue-landing.ts                  Ref transport, landing verification, and CAS
src/queue-state-machine.ts            Pure reducer and event and state vocabulary
src/queue-policy.ts                   Eligibility, ordering, aging, and batch selection
src/queue-lanes.ts                    Path lanes and global barriers
src/queue-git-mirror.ts               Bare mirror and local ORT assembly
src/queue-github-poller.ts            Conditional GETs, pagination, and rate-limit pauses
src/queue-flight-recorder.ts          Queue event diagnostics through the shared log sink
src/storage/queue-repository.ts       Storage interface and landing intent identities
src/storage/queue-sqlite-repository.ts  SQLite WAL ledger, writer lock, and pending refs
src/storage/queue-report-storage.ts   Read-only SQLite snapshot and queue metrics
migrations/queue/                     Separate append-only SQLite migration stream
```

The hosted runtime starts when either repository environment variable is present and validates both. It uses exact-base repository policy to select a runner. A disabled queue observes without assembly. Shadow only simulates locally. Canary and active share speculative execution, and only the active runner can request a target-branch update. When a downgrade happens during a landing, the coordinator resolves the receipt before starting new work and defers ref deletion until it next has write authority.

## 4. Specification Index

1. [`01-state-machine-and-storage.md`](01-state-machine-and-storage.md) — Reducer contract, lifecycle states, SQLite WAL schema, and JSONL flight recorder.
2. [`02-git-ort-and-lanes.md`](02-git-ort-and-lanes.md) — Bare mirror, `git merge-tree --write-tree -z` contract, union-find lanes, barrier globs, and starvation bounds.
3. [`03-github-transport-and-shadow.md`](03-github-transport-and-shadow.md) — Conditional-GET ETag poller, `shadow` lifecycle, counterfactual methodology, `report` CLI, and hosted speculative execution.
4. [`04-failure-modes-and-test-matrix.md`](04-failure-modes-and-test-matrix.md) — Production failure modes mapped to invariants and executable tests.
