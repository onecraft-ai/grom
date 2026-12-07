# Merge Queue Systems & Speculative Batching Corpus

Reference material behind GROM Queue. It covers group testing, speculative integration systems, and failure modes. The [accepted ADR](../decisions/grom-queue-architecture.md) and [queue specifications](../specs/grom-queue/README.md) describe GROM’s implementation.

---

## 1. Foundational Principle

- **The Not Rocket Science Rule of Software Engineering** — coined by Graydon Hoare (creator of Rust and original `bors`):
  > *"Automatically maintain a repository of code that always passes all the tests."*
- Rather than testing a PR against a stale base commit and hoping concurrent merges do not collide, every integration candidate must pass the full verification suite **on top of the exact future trunk state** before the trunk pointer moves.

---

## 2. Essential Papers & Systems Architecture Docs

| Topic | Source | Mechanism |
|---|---|---|
| **Speculation Trees & ML Sizing** | Sundaram Ananthanarayanan et al., *"Keeping Master Green at Scale"*, **EuroSys 2019** (Uber SubmitQueue) | Models parallel speculation as a tree of candidate states (`A`, `A+B`, `A+B+C`), uses rolling failure probability to size batches, and isolates faults via automated bisection. |
| **Out-of-Order Bypassing** | Uber Engineering follow-up on **Bypassing Large Diffs (BLRD)** | Small non-conflicting PRs with disjoint file sets can safely bypass stalled heavy diffs using commutativity checks rather than strict FIFO head-of-line blocking. |
| **Optimal Batch Size & Bisection** | **Combinatorial Group Testing** — Dorfman (1943) two-stage pooling; Hwang (1972) Generalized Binary Splitting | Given per-PR failure probability `p`, optimal batch size is approximately `B* ≈ 1 / sqrt(p)`. When a batch of `B` fails with `k` defects, binary splitting isolates culprits in `O(k log(B/k))` runs. |
| **Dependent Speculative Pipelines** | OpenDev **Zuul** — *Project Gating* (`zuul-ci.org/docs/zuul/latest/project-gating.html`) | Canonical model for parallel speculative pipelines (`A`, `A+B`, `A+B+C` tested simultaneously) and nearest-failing-item reset when an earlier item breaks. |
| **In-Memory Server-Side Merges** | Elijah Newren, **Git 2.38+ `git merge-tree --write-tree`** (`git-scm.com/docs/git-merge-tree`) | Performs full ORT 3-way merges directly in Git's object database without a working tree or index lock—enabling millisecond speculative tree assembly. |

---

## 3. Open-Source Implementations

The [system inventory](merge-queue-systems.v1.json) records upstream references. The modules below illustrate different approaches to staging, verification, and integration.

1. **`rust-lang/bors`** *(Rust)* — Modern rewrite of Rust's merge queue (`axum` + SQLite/Postgres):
   - **Relevant code** · Repository state machine, priority (`p=N`), `try` builds, and **rollup** batching (bundling trivial PRs into a single staging test).
   - **Relevance** · A self-hosted queue with a durable repository state machine.
2. **`bors-ng/bors-ng`** *(Elixir)* — Classic open-source Bors implementation:
   - **Relevant code** · `lib/worker/batcher.ex` — clean separation of `waiting`, `running`, `staging`, and binary bisection on batch failure.
   - **Relevance** · A state machine for batch staging and bisection.
3. **`zuul/zuul`** *(Python)* — OpenDev's gating engine:
   - **Relevant code** · `zuul/manager/dependent.py` — dependent queue management, speculative tree construction, and resetting downstream items on upstream failure.
4. **`chdsbd/kodiak`** *(Rust)* — High-adoption open-source GitHub auto-update/automerge bot:
   - **Relevant code** · Rust GitHub App authentication, webhook handling, branch-protection edge cases, and `.kodiak.toml` declarative configuration.
5. **`palantir/bulldozer` & `palantir/policy-bot`** *(Go)* — Production self-hosted GitHub App pair demonstrating clean separation between policy evaluation and merge execution.

---

## 4. Other Merge Queue Designs

- **GitHub Native Merge Queue (`merge_group`):** Built-in UI, requires GitHub Enterprise Cloud, single-lane FIFO (no path-based parallel lanes).
- **GitLab Merge Trains:** Speculative parallel pipeline per target branch (`N` concurrent train items), rebuilds downstream items on failure.
- **Mergify:** Speculative checks + batching + bisection + priority rules on top of GitHub.
- **Aviator:** Parallel Mode (path-based disjoint queues / affected-target DAG) + fast-forward / batching.
- **Graphite:** Stack-aware merge queue optimized for dependent PR chains.

---

## 5. Production Failure Modes

The [failure and test matrix](../specs/grom-queue/04-failure-modes-and-test-matrix.md) maps these risks to GROM’s guards.

1. **Flaky test poisoning:** Intermittent checks make attribution unreliable. Flaky or infrastructure outcomes need different treatment from a confirmed required-check failure.
2. **Force-push mid-batch:** Author pushes a new commit while `batch-N` is running CI; landing must verify exact `head.sha` match and drop stale batches immediately.
3. **Branch-protection deadlock:** Repository rules require PR reviews or status checks on `main` that refuse direct bot `fast-forward` pushes unless the queue App is explicitly in the ruleset bypass list or merges via exact-head PR updates.
4. **Status-check name mismatch:** Ephemeral `grom-queue/*` branches must trigger the *exact* required check contexts configured on `main` (e.g., workflows gated on `if: github.event_name == 'pull_request'` will not run on `push`-only batch branches).
5. **Large-diff starvation:** Continuous arrival of small high-priority PRs starves a large PR indefinitely unless aging/priority-boost or BLRD bypass limits are enforced.
6. **Out-of-order / dropped webhooks:** GitHub `check_suite` or `pull_request` webhooks can arrive out of order or be dropped during transient restarts; coordinator state transitions must be idempotent and backed by periodic reconciliation polling.
7. **Crash mid-landing:** Process restarts after fast-forwarding `main` for PRs `1..3` but before posting receipts or closing PRs; durable SQLite outbox + live `main` ancestor check recovers cleanly without re-running the batch.
