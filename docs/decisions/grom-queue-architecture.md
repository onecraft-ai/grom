# GROM Queue: Speculative Batching Merge Queue Architecture

- **Status:** Proposed (Evening Pilot Track)
- **Umbrella:** GROM (*GitHub Review & Operations Manager*)

## 1. Context & Problem

High-velocity repositories with parallel AI coding agents (50–150+ pull requests per day) hit two distinct bottlenecks:

1. **Rebase storms (`O(N^2)` CI waste):** Every merge onto the default branch invalidates open PRs. Serial update-and-retest loops burn ~50–60% of total CI wall-clock time on redundant runs.
2. **Cross-PR semantic regressions:** Two PRs touching disjoint files can each pass CI independently yet break the build or tests when combined on the trunk.

GitHub's native Merge Queue solves this only on GitHub Enterprise Cloud (a 5x per-seat jump over GitHub Team), and still runs a single-lane FIFO queue where one unrelated failure invalidates an entire batch. Commercial SaaS queues ($300–700/mo) require external access to source code and add another web dashboard.

**Goal:** Build **GROM Queue**, a self-hosted, zero-SaaS speculative batching merge queue under the GROM umbrella that runs on standard GitHub Team / Free repositories without requiring `merge_group` triggers.

---

## 2. Product & Security Boundary (`CONSTITUTION.md` § 8)

`GROM Queue` belongs under the GROM product family (the **Operations** half of *GitHub Review & Operations Manager*, sharing `.grom/grom.yaml` repository policy and GitHub-native `/grom queue` controls).

**Unified App and configuration.** In the product, Queue is not a second deployment. It shares:

- a **single GitHub App** registration (`GROM_GITHUB_APP_ID`, `GROM_GITHUB_INSTALLATION_ID`, `GROM_GITHUB_APP_PRIVATE_KEY_PATH`);
- a **single webhook receiver**;
- a **single `.grom/grom.yaml`** repository policy file;
- a **single `grom serve`** process.

Isolation lives at the state and failure-domain level instead of the credential level. Queue keeps:

- a **separate SQLite ledger** (`<state>/queue/grom-queue.sqlite`) with its own migration stream;
- a **separate writer lock** on that ledger;
- a **separate rotating JSONL log** (`grom-queue.jsonl`);
- a **separate bare mirror** directory (`<state>/queue/mirrors`).

Each Queue token is still narrowed per request: `shadow` mode asks for read-only permissions and fails closed if GitHub grants any `write`. Phase 2 merge authority is a per-token narrowing of the shared App, not a second registration.

The standalone `grom queue serve` process exists **only for the isolated pilot**. It reads `GROM_QUEUE_GITHUB_APP_ID`, `GROM_QUEUE_GITHUB_INSTALLATION_ID`, and `GROM_QUEUE_GITHUB_APP_PRIVATE_KEY_PATH` when set, and otherwise falls back to the matching `GROM_GITHUB_*` value. A pilot can therefore run under a dedicated App without changing the product layout.

The two workloads still differ in shape:

| Property | `GROM Review` (Existing) | `GROM Queue` (New) |
|---|---|---|
| **GitHub Permissions** | Read-only code (`contents: read`), comments/reviews | Merge authority (`contents: write`, `pull_requests: write`, `checks: write`) |
| **Workload Profile** | Multi-minute isolated LLM containers (`--network none`) | Sub-second deterministic state machine + `git` tree ops |
| **LLM Token Cost** | Per review / triage run | **Zero** on the happy path (optional sandboxed conflict helper later) |
| **Failure Domain** | Model/provider outages must never stall trunk landing | Queue availability must never depend on LLM providers |

Review tokens stay narrowed to what Review needs, while Queue tokens are narrowed to what the current Queue mode needs. Queue stays opt-in per repository through `.grom/grom.yaml` and never depends on LLM providers.

---

## 3. Core Technical Design

### 3.1 Zero-Checkout Tree Assembly (`git merge-tree --write-tree`)

Instead of maintaining slow working-tree clones or index locks, the coordinator keeps a single local bare mirror (`git fetch`) and assembles speculative batch commits in memory using Git 2.38+ ORT (`--write-tree`):

```sh
TREE_SHA=$(git merge-tree --write-tree --no-messages "$BASE_SHA" "$PR_HEAD_SHA")
COMMIT_SHA=$(git commit-tree "$TREE_SHA" -p "$BASE_SHA" -p "$PR_HEAD_SHA" -m "grom-queue: speculative batch")
```

- Takes **~5–20 ms** per merge step without touching the filesystem.
- Detects textual/tree conflicts immediately before pushing any CI branch.
- Supports chaining `S1 = main + PR1`, `S2 = S1 + PR2`, `S3 = S2 + PR3` in milliseconds.

### 3.2 Path-Lane DAG Partitioning & Optimal Batch Sizing

Rather than a blind single-lane FIFO:

1. **Path-lane partitioning:** Compute each queued PR's touched path prefixes (or workspace packages). Disjoint lanes (e.g., `docs/`, `apps/frontend/`, `apps/backend/`) form independent connected components and run parallel batches so a flake in one area never poisons unrelated PRs.
2. **Adaptive batch sizing:** Track rolling batch failure probability `p`. Optimal two-stage batch size follows Dorfman/Hwang group-testing bounds (`B* ≈ 1 / sqrt(p)`), clamped to configurable `[min_batch, max_batch]` (e.g., `1..6` for early pilot).

### 3.3 Speculative Branches on GitHub Team (No `merge_group` Required)

Because standard GitHub Team repositories lack `merge_group`, `GROM Queue` drives existing `pull_request` / `push` CI checks cleanly:

1. **Batch assembly:** Construct cumulative tree `B = main + PR_1 + ... + PR_k` and push to an ephemeral ref `refs/heads/grom-queue/<lane>/batch-<id>` (or a dedicated draft tracking PR if workflows trigger only on `pull_request`).
2. **Wait for required checks:** Observe `check_suite` / `check_run` / commit status outcomes anchored strictly to the exact batch `COMMIT_SHA`.
3. **Atomic landing:** Re-verify that target branch `main` has not moved and every member PR still matches its queued `head.sha` (`CONSTITUTION.md` § 1). Advance `main` cleanly (`fast-forward` when permitted, or ordered GitHub merges when branch rules require PR merge events) and close/mark member PRs merged with an immutable receipt.

### 3.4 Automated Binary Bisection (`O(log B)`) & Flake Guard

When a batch of size `B > 1` fails CI:

1. **Bisect:** Split `[1..B]` into `[1..mid]` and `[mid+1..B]` (or re-queue suffix behind prefix), running speculative checks on sub-batches.
2. **Isolate & Evict:** Once a single culprit PR (or minimal conflicting pair) is isolated, evict it with a structured receipt naming the failing check URL and exact batch SHA, and immediately re-batch the innocent survivors.
3. **Single-PR retry budget:** Configurable retry (`0..1`) on known-transient infrastructure failures before eviction.

### 3.5 Phase 2: Optional Agentic Conflict Resolution

On 95% of merges, `GROM Queue` spends **zero LLM tokens**. When two PRs collide on narrow mechanical boundaries (lockfiles, translation dictionaries, append-only registries), `GROM Queue` can optionally dispatch an isolated `--network none` GROM worker to propose a conflict-free rebase commit back to the PR author—never auto-landing unverified model prose.

---

## 4. Language & Stack Evaluation: Rust vs. TypeScript (Node 24)

| Criterion | Option A: TypeScript (Node 24 in GROM) | Option B: Standalone Rust (`crates/grom-queue`) |
|---|---|---|
| **Runtime & Memory** | Node 24 (~80–120 MB RSS) | Static binary (~15 MB RSS, <15 ms cold start) |
| **Coordinator Latency** | ~1–5 ms (negligible vs. 5-min CI) | <1 ms (negligible vs. 5-min CI) |
| **State-Machine Safety** | Strict TS + Zod + `node:test` | Algebraic `enum` + exhaustive `match` at compile time |
| **Reuse of Existing GROM Code** | ~60% (GitHub App JWT, HMAC, SQLite outbox, config) | 0% direct code reuse (re-implement webhook + JWT + SQLite) |
| **Time to Evening Pilot** | **3–4 hours** | **6–10 hours** (first compile/auth/HTTP wiring) |
| **OSS Positioning** | Seamless `npm` / Docker image in GROM | Strongest systems appeal for a standalone `bors`-successor |

### Concrete Stack Blueprints

- **Option A (Fastest Day-1 Pilot):** Node 24 + TypeScript + `better-sqlite3` + `git merge-tree --write-tree` subprocesses, sharing GROM's GitHub App JWT/webhook verification and SQLite outbox discipline.
- **Option B (Lean Rust Binary):**
  - `axum` + `tokio` (HTTP webhook receiver & graceful shutdown)
  - `rusqlite` (`bundled` SQLite with WAL mode — zero external DB)
  - `reqwest` (`rustls-tls`, no OpenSSL dependency) + `jsonwebtoken` + `hmac`/`sha2` (GitHub App auth & webhook HMAC; skip heavy SDK wrappers like `octocrab` and keep GitHub REST calls explicit and typed)
  - `serde` / `serde_json` / `toml` + `tracing` (structured JSONL telemetry)
  - **Shell out to `git` CLI (`git merge-tree --write-tree`)** rather than `libgit2` (`git2` crate), because `libgit2` lags behind Git's modern ORT `merge-tree` conflict/rename engine.

**Recommendation for Tonight's Pilot:** If the goal is live overnight telemetry *tonight* with minimal risk, **Option A (TS/Node 24)** or a **hybrid** (Option B Rust core compiled tonight if Rust crates are already cached, or Option A tonight to validate the state machine + telemetry schema on live traffic, then port the proven ~1.5k LOC state machine cleanly to Rust Option B).

---

## 5. Evening Pilot → Overnight Run → Morning Telemetry Plan

### 5.1 Operating Modes

1. **`shadow` (Zero-risk default for Night 1):**
   - Never pushes to `main` or closes PRs.
   - Subscribes to live PR events / polls open ready PRs, runs real `git merge-tree --write-tree` batching against a local bare mirror, partitions lanes, simulates batch windows, and records actual PR CI durations and outcomes.
   - Outputs exact **counterfactual telemetry**: how many CI runs would have been eliminated, which PRs conflicted, and projected p50/p95 wait times.
2. **`active` (Guarded batch landing):**
   - Takes PRs carrying an explicit opt-in label/command (e.g. `queue` or `/grom queue`), builds speculative batch branches, waits for green required checks, and lands atomically with instant `shadow` fallback on any anomaly.

### 5.2 Telemetry Schema (SQLite + JSONL Flight Recorder)

Four core tables in SQLite (`WAL` mode) plus append-only JSONL logs:

- `queue_events(id, ts, repo, event_type, pr_number, head_sha, lane, payload_json)`
- `queue_batches(id, repo, lane, base_sha, batch_sha, status, member_count, started_at, finished_at, failure_reason)`
- `batch_members(batch_id, pr_number, pr_head_sha, position, outcome)`
- `ci_observations(id, ts, repo, sha, pr_number, check_name, conclusion, duration_ms)`

**Morning Report (`grom-queue report --since 12h`):**
- Total PRs observed / queued
- Speculative batches formed (average batch size, lane breakdown)
- **Redundant CI runs avoided** (`individual_runs - batch_and_bisect_runs`) & CI wall-clock minutes saved
- Conflict rate (textual `merge-tree` conflicts vs. semantic CI failures)
- Bisections triggered & p50/p95 queue-to-land latency

### 5.3 Four Parallelizable Build Slices

1. **S1 — SQLite Ledger & State Machine:** Migrations, state transitions (`Queued -> Batching -> Testing -> Bisecting -> Landed | Evicted`), deterministic replay tests.
2. **S2 — Git ORT Combiner & Lane Partitioner:** Bare mirror manager, `git merge-tree --write-tree` wrapper, path-prefix connected-components lane splitter.
3. **S3 — GitHub Transport & Modes (`shadow` / `active`):** Webhook/polling adapter, App JWT + check observer, ref publisher, atomic landing & eviction receipts.
4. **S4 — Telemetry Recorder & `report` CLI:** JSONL sink + SQLite aggregator + counterfactual simulator for `shadow` mode.
