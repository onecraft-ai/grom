# Spec 03 — GitHub ETag Transport, `shadow` Mode, `report` CLI, and Phase 2 `active`

## 1. Conditional-GET GitHub Transport (`src/queue-github-poller.ts`)

`InstallationGitHubRestApi.request` in `src/github-publication.ts` throws on `!response.ok` (breaking `304`) and discards response headers (`ETag`, `Link`, `Retry-After`, `X-Poll-Interval`, `X-RateLimit-*`). S3 adds a dedicated conditional-GET client without altering publication behavior.

### 1.1 Auth & Read-Only Enforcement
- Reuse `GitHubInstallationTokenProvider` (`src/github-app.ts`) with **GROM's single GitHub App**. The product shares one App, one webhook receiver, one `.grom/grom.yaml`, and one `grom serve`. Queue isolation comes from separate state: the `queue/grom-queue.sqlite` ledger and its writer lock, the rotating `grom-queue.jsonl` log, and the bare mirror.
- The standalone `grom queue serve` runs only the isolated pilot. It reads `GROM_QUEUE_GITHUB_APP_ID`, `GROM_QUEUE_GITHUB_INSTALLATION_ID`, and `GROM_QUEUE_GITHUB_APP_PRIVATE_KEY_PATH` when they are set, and otherwise falls back to `GROM_GITHUB_APP_ID`, `GROM_GITHUB_INSTALLATION_ID`, and `GROM_GITHUB_APP_PRIVATE_KEY_PATH`. Using the same App ID is allowed.
- In `shadow` mode, request narrowed read-only permissions:
  `{ metadata: "read", contents: "read", pull_requests: "read", checks: "read", statuses: "read" }` (plus `actions: "read"` when collecting workflow run-attempt durations).
- Fail closed at startup/token refresh if the returned token `permissions` contain any `"write"` entry.
- A narrowed token can only receive permissions the installation already holds. When Queue shares GROM's GitHub App, the App installation must grant `metadata: read`, `contents: read`, `pull_requests: read`, `checks: read`, **`statuses: read`**, and **`actions: read`**. Without the last two, Queue cannot observe commit statuses or workflow run attempts. Operators must add any missing grants to the shared App registration and accept the updated installation permissions.

### 1.2 Conditional-GET Cache & Pagination Rules
- **Response shape:** `{ status: number, headers: Headers, body: unknown }` (never throws on `304`).
- **In-memory ETag cache:** Keyed on `(installation_id, permission_scope_digest, method, full_url_with_query)`.
  - Never key on the hourly-rotating installation token string (would force a cold crawl every hour).
  - Never reuse cache across installations or permission changes.
  - On `304 Not Modified`: reuse the validated cached body **only** if a valid cached body exists; otherwise issue an unconditional `GET`.
  - `304` on page 1 implies nothing about page 2; each page URL has its own cache entry.
- **Pagination:** Use `per_page=100` with stable sort (`created` / `updated` as appropriate). Follow `Link: rel="next"` (verifying allowed API origin before sending credentials). If pagination spans multiple pages and items shift or a page fails, mark the `poll_cycles` row `partial = 1`.

### 1.3 Rate-Limit & Polling Cadence
- **Concurrency:** `1` in-flight REST request per installation, respecting `X-Poll-Interval` with jitter. The interval is reset at the start of every poll cycle (`resetPollInterval()`), so a value seen once never latches permanently.
- **Rate-limit handling:**
  - Read `X-RateLimit-Remaining` and `X-RateLimit-Reset` from responses; never poll `/rate_limit` before every request.
  - Distinguish primary exhaustion (`X-RateLimit-Remaining: 0`) from secondary rate limits (`403`/`429` with `Retry-After` or abuse message). Honor `Retry-After`, or default to `>= 60s` backoff when absent. Persist active pause deadlines across restarts.
  - Budget capacity for a **cold crawl** (assuming all pages return `200`).
- **Night 1 Cadence:**
  - Every `60s`: target branch tip (`GET /branches/<base>`, reading `commit.sha`). `<base>` is one URL-encoded path segment, so `release/stable` becomes `release%2Fstable`. This endpoint supports `ETag`, while `GET /git/ref/heads/<base>` answers with `X-Poll-Interval: 300`. Also: open PR list (`pulls?state=open&base=<base>&per_page=100`), per-PR detail for `mergeable_state`/reviews, and check-runs/statuses on active PR heads.
  - Every `10m`: full reconciliation crawl (including recent closed/merged PRs so PRs opened and merged between 60s ticks are not lost, and branch rulesets via `GET /rules/branches/<base>` when accessible).

---

## 2. Night 1 `shadow` Mode Lifecycle (`src/queue-shadow-runner.ts`)

1. **Zero mutations:** Never create/delete GitHub refs, PRs, comments, labels, or checks.
2. **Readiness evaluation:**
   - Classify each open PR as `eligible`, `blocked(reason)`, or `unknown(reason)`.
   - Because Night 1 has no `/grom queue` opt-in commands, evaluate readiness using repository branch rules + PR state (`!draft`, `mergeable`, required checks green or behind-base simulation).
   - Detect real-world landing from PR API `merged_at` and `merge_commit_sha` (never from `git merge-base --is-ancestor`, which fails on squash merges).
3. **Local ORT batching:**
   - Fetch exact `base_sha` and eligible `head_sha`s into the local bare mirror.
   - Run `B=1` and `B=3` (plus union-find lane diagnostics) using `git merge-tree --write-tree -z`.
   - Record why each PR landed in the global barrier lane. Every `poll_cycles.detail_json` carries `barrier_reason`: an array of `{ prNumber, reason, matchedPath }`, or `[]` when there are no barrier PRs. Barrier entries in `detail.lanes` (and in `grom queue plan` output) carry the same `barrier_reason`. Each `reason` is one of:
     - `paths_unavailable` (`matchedPath: null`)
     - `invalid_path`
     - `barrier_directory`
     - `lockfile`
     - `barrier_glob`

     The first offending path, in diff order, is reported.
   - Record `clean`, `conflict(paths)`, `technical_error`, and `ort_duration_ms` in `queue_batches` / `queue_batch_members`.
4. **Honest Counterfactual Methodology (`CONSTITUTION.md` § 7):**
   - **Never claim speculative CI outcomes as measured:** Night 1 never runs CI on unpublished `batch_sha`s, so speculative semantic CI failure rate is `N/A`.
   - **Measured vs. Scenario:**
     - **Observed:** actual CI attempts `(repo, workflow_run_id, run_attempt)`, rebase/sync-triggered reruns, CI wall-clock occupancy (union of `[started_at, completed_at]` intervals—never sum parallel jobs), and real local ORT conflict rate `conflicts / (clean + conflicts)` (with `technical_error` reported separately).
     - **Scenario (`B=1` vs `B=3`):** bounded band `[best_case, worst_case]` under a named `assumption_set` (e.g. `best_case`: `p_speculative_fail = 0`; `worst_case`: observed individual failure rate + bisection overhead), using only information available at `eligible_at` (no future-peeking).

---

## 3. `grom queue report --since <window>` (`src/storage/queue-report-storage.ts`)

- Reads SQLite in a single `BEGIN DEFERRED` read-only snapshot transaction at fixed `as_of` (`[as_of - W, as_of)` UTC).
- Reuses `parseReportDuration` and nearest-rank `percentile` from `src/storage/report-storage.ts`.
- Supports human-readable text and `--json` (with `schema_version`, UTC bounds, denominators, and `null` for unknown values).

### Output Contract
1. **Coverage:** complete vs. partial `poll_cycles`, longest poll gap, last full reconcile timestamp, attributable vs. unattributed CI attempts.
2. **Observed PRs & Queue Activity:** distinct PRs observed, eligible episodes, carry-in at left window boundary, real-world merges (squash vs. merge), and rebase-triggered CI reruns.
3. **Local ORT Assembly:** batches assembled (`B=1`, `B=3`, lane breakdown), `avg(member_count)`, ORT conflict rate `conflicts / (clean + conflicts)`, `technical_error` count, p50/p95 ORT step latency.
4. **Actual CI & Latency:** distinct `(workflow_run_id, run_attempt)` count, wall-clock occupancy (union of intervals, clipped to window), cohort latency `p50`/`p95` (`N/A` if 0 landed) with explicit `n`, cohort size, and right-censored count.
5. **Scenario Estimates (Named `assumption_set`):** `B=1` vs. `B=3` CI runs avoided band `[min, max]` and projected CI minutes saved band; speculative CI failure rate explicitly `N/A (shadow)`.

---

## 4. Phase 2 `active` Mode Requirements (Deferred from Night 1)

Phase 2 may only be enabled per repository via exact-base `.grom/grom.yaml` policy (`CONSTITUTION.md` §§ 2, 8) and requires all of the following gates:

1. **Equivalent CI Trigger on GitHub Team (No `merge_group`):**
   - Many workflows gate jobs on `github.event_name == 'pull_request'` or exclude `push` branches.
   - **Preferred:** Ephemeral `refs/heads/grom-queue/<lane>/batch-<id>` + a shared reusable integration workflow triggered on `push` to `grom-queue/**` that passes exact `base_sha`, `candidate_sha`, and computes the union of changed paths.
   - **Alternative (when workflows cannot be edited):** Draft tracking PR targeting `main` (must verify workflow runs on the exact candidate SHA rather than a mismatched synthetic `refs/pull/N/merge`, and must never elevate privileges for fork PRs).
2. **Check Integrity:**
   - Match `(check_name, app_id)` against repository rulesets (`integration_id`).
   - Reject `skipped` / `neutral` conclusions on required gates; enforce a missing-check deadline (`check_never_reported`) without bisecting.
3. **Command Authority:**
   - Verify `/grom queue` commenter has `write`, `maintain`, or `admin` permission and bind the command to an exact `head.sha`.
4. **Atomic Landing & Crash Recovery:**
   - Re-verify `main`, all member `head.sha`s, approvals, and policy immediately before mutation.
   - Write immutable `queue_outbox` intent before mutating GitHub.
   - Fast-forward `main` to tested `batch_sha` using true expected-old-SHA CAS (`git push --force-with-lease` or GraphQL `updateRefs` with `beforeOid`) with App ruleset bypass. If a repo mandates linear history with squash-only merges, `active` batching fails closed (`blocked(linear_history)`).
   - Separate `landed` and `receipt_pending` outcomes; on restart, reconcile unresolved intents before assembling new batches.
   - Implementation (`src/queue-landing.ts`): the only queue write token is repository-scoped `{ metadata: read, contents: write }`; every live read, including the ref reads that reconciliation relies on, uses the read-only poller token, so reconciliation keeps working after the write grant is revoked. Landing uses GraphQL `updateRefs` with `beforeOid` (never REST `PATCH /git/refs`). Speculative batch commits exist only in the local mirror until pushed, so ephemeral CI refs are created with `git push --force-with-lease=<ref>:` from the mirror (token via a temporary credential helper file), which uploads the objects; `updateRefs` alone cannot. A reported refusal or an unknown receipt is classified only from the live target ref: tip at `new_sha` (or containing it) is `landed`; tip still at `expected_old_sha` is `rejected` (refused) or `not_applied` (unknown receipt); any other tip is `preempted_by_external_merge`, which re-queues members without blaming them. An unreadable ref keeps the intent `receipt_pending`.
   - A speculative landing is bound to the immutable ledger batch before any mutation: the batch must be a non-simulated speculative attempt on the same target and base whose recorded `batch_sha` equals the candidate and whose ordered member heads equal the request; anything else is `invalid_candidate`. A required check passes only when its check run is green and any commit status of the same name is green too. Every member also needs, as the latest non-dismissed review of a human collaborator with `write`, `maintain`, or `admin` permission, an approval of its exact head; this holds even where the branch requires no reviews, so a label-only opt-in never lands on its own (`blocked(missing_approval)`).
   - Landings and reconciliations of one target branch never overlap in a process; a concurrent call reports `in_flight` instead of settling an intent whose compare-and-swap may still be in progress. Retrying a recorded landing reports its saved outcome after checking that the plan is identical.
   - Fast path: a single eligible PR whose head already contains the current `base_sha` and whose required `(name, app_id)` checks are green on that head lands at its own head, without publishing a speculative batch ref.
   - Wiring: only the runtime hosted by `grom serve` constructs a lander; standalone `grom queue serve` stays read-only. The hosted runtime reconciles unresolved intents at startup, and each cycle whose exact-base policy is `active` reconciles again and assembles or lands nothing until reconciliation is complete. It then lands at most one queued PR per cycle on the fast path; a `rejected` or `not_applied` fast-path landing allows at most two further attempts on the same base and head. A candidate out of attempts, or refused for reasons of its own (missing approval, superseded, checks, ancestry), is skipped so the next queued PR can still land in the same cycle; an outcome about the target itself ends the cycle.
5. **Bisection & Flake Guard:**
   - Prefix bisection (`H1 = [1..m]`, `H2 = [1..n]`) guarantees `ceil(log2 B)` runs only for a single monotonic defect. If `H1` and `H2` both pass individually while `H1+H2` fails, classify as `interaction` rather than blaming one PR.
   - Single-PR infra retry budget (`0..1` on `cancelled`/`timed_out`/`startup_failure`/`stale`). Quarantine flaky checks before enabling automated eviction.
