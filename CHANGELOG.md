# Changelog

All notable changes to GROM will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed
- **Reruns after a runner shutdown:** With `queue.speculation.detectRunnerShutdown`, a batch that failed only because its runner was shut down now waits up to `queue.speculation.siblingTransitionGraceMs` for CI's own rerun before it is retried on a fresh commit. Such a rerun starts seconds after the failure, so a check made right after it missed the rerun, published a second batch and discarded the rerun's green result. Genuine failures are settled at once, as before.

## [0.30.0] - 2026-12-15

### Added
- **Isolated speculative integration for behind-base workflow PRs:** Under `queue.mode: active` and `queue.workflowChanges: isolated`, local-repo PRs touching `.github/workflows/` that fall behind the target tip are automatically assembled and tested as isolated singletons on `grom-queue/workflow_isolated/*` (holding other fast-path/stack landings while in flight) and landed via compare-and-swap with a per-operation `workflows: write` token.
- **Queue Check Run hints:** Added `reasonHints` for `behind_base`, `stale_head_sha` (with `neutral` conclusion instead of generic `not_opted_in` when `/grom queue` was bound to an earlier head), and active `workflow_isolated` testing.

### Fixed
- **Runner-shutdown diagnostics & active suite retry coordination (#237):** `fetchQueueJobLog` now surfaces safe `stage` (`token`, `api`, `log_download`) and bounded `errorCode` (recorded in `runnerShutdownSkipDetail`) instead of collapsing proxy/TLS or redirect download errors into opaque `network_error`; `#classifyRunnerShutdown` records explicit skip reasons for status-check conflicts and missing check-run facts; and `#observeGate` keeps a failing batch `pending` (bounded by `maxWaitMs`) when an active rerun sibling is already running in the same check suite, preventing duplicate `speculative_confirm` commits.

## [0.29.0] - 2026-12-15

### Changed
- Queue cycles discover members from the paginated open PR list. Scheduled and webhook cycles refresh the same set of queue members, stack dependencies and outstanding checks. External merges are observed directly. Idle cycles skip mirror fetches.
- Queue eligibility reads checks on the PR head. Landing still verifies current approvals, checks and branch policy. The poller no longer requests Actions access for historical runs and jobs.
- **Breaking for report consumers.** `grom-queue-report.v2` removes historical CI metrics, scenario projections and closed-list coverage. Back up the stopped queue ledger before migration 0009.

### Fixed
- An explicit requeue after confirmed CI failure starts a new generation even when the head and readiness are unchanged. A higher stack member cannot bypass a lower member's confirmed failure.
- Pending queue check withdrawals survive a restart. Head sightings from the open list preserve exact-head validation for comment commands.

## [0.28.3] - 2026-12-15

### Fixed
- **Queue closed-PR reconciliation (#231, fixes #230):** One closed pull request listed by GitHub out of `updated_at` order no longer marks the closed listing incomplete. Such a gap froze the reconcile cutoff, so every following cycle was a reconcile over an ever larger window: on a busy repository a cycle grew to about 16 minutes and the queue landed or started a batch only once per cycle. The listing now tolerates an inversion of up to 10 minutes and ends the crawl only once a page is older than the cutoff by as much. A closed pull request that a complete listing names but that cannot be read no longer holds the window either: the cutoff advances and the next reconcile reads that pull request again, while the ledger still reports `closed_prs` as incomplete. An incomplete reconcile records why in the cycle detail (`closedPrs`: whether the listing was complete, how many pull requests it listed, and which ones stayed unobserved).

## [0.28.2] - 2026-12-11

### Changed
- **Dependencies (#224):** Bumped the transitive dev dependency `@hono/node-server` from 1.19.17 to 2.1.11 (lockfile only; security fixes GHSA-qhm2-7mpr-ghjp and GHSA-8wcc-wqxr-28qp).

### Fixed
- **Workflow barrier admission (#228):** Admission now uses the target branch's approval rule (the same as landing) instead of requiring a human write-holder approval, so a branch whose approvals come from a GitHub App code owner, or that requires no reviews, gets the barrier. Branches with classic protection or an advanced pull request review rule (code-owner review, last-push approval, required review-thread resolution, or required reviewers) still report approvals as unreadable while checks are pending, so the barrier does not engage there.

## [0.28.1] - 2026-12-11

### Fixed
- **Runner-shutdown detection works behind an aggregator required check (#225):** With `queue.speculation.detectRunnerShutdown`, a batch whose only required check is an aggregator job (such as `CI passed`, which depends on lane jobs) was bisected after a lane runner was preempted, because the aggregator's log never shows the shutdown. A failed required check that shows the shutdown itself still counts as before, whatever else failed. A failed required check now also counts when it is an aggregator: its only error lines are `Process completed with exit code N.`, it started only after every other failed job of its check suite had completed (from the check runs' `started_at` and `completed_at`, which the classifier already reads), and those jobs include at least one and all show the runner shutdown. A real test failure that ran alongside a preempted job leaves the same log but started earlier, so it is still bisected; missing timestamps also keep the batch `failed`, and a job of the suite that is still running is recorded as `runnerShutdownSkip: sibling_incomplete`. The batch is retried as `infra_failure` (`runner_shutdown`) only when every failed required check counts. One 5 s budget covers every inspected log, fetched in a fixed order (required checks first, then the aggregators' sibling jobs) and stopping at the first log that is unreadable or does not match. `docs/configuration.md` now also explains that a speculative batch stacked on the preempted one is superseded with `predecessor_invalidated`, so one preemption appears as two batches.

## [0.28.0] - 2026-12-11

### Upgrade Notes
- The queue ledger gains append-only migration `0008_queue_outbox_receipts` (applied at open). Back up `grom-queue.sqlite` before the rollout: an older image cannot open the migrated ledger.
- The new `queue.workflowChanges: isolated` mode needs the GitHub App installation's optional **Workflows: write** permission. With the default `block`, no permission change is needed.
- Landing native stacks needs nothing new: `merge-async` uses the existing `contents: write` landing token.

### Added
- **GROM Queue lands native GitHub stacked pull requests (#218):**
  - A pull request's queue base is its native stack's trunk (`stack.base.ref`), so stacked members based on a parent branch are observed, opted in, approved under the trunk's policy, and tracked like other pull requests. Open pull requests are listed without a base filter so upper layers are found.
  - Opting in a stack's top lands the whole prefix below it in `active` mode, as one unit and through GitHub's atomic stack merge (`PUT /pulls/{top}/merge-async` with the exact top head as `sha`). Every member must be eligible on its own, and the top must contain the current target tip.
  - A reported merge that live state definitely contradicts resolves terminally: a closed unmerged member or a merge commit without the top head becomes `contradicted` (`stack_merge_contradicted` on the members' check runs), and a target that no longer contains the landed commit becomes `preempted_by_external_merge`. Only unreadable evidence keeps the receipt pending.
  - A new `merge_stack` outbox kind records the intent before submission. Append-only migration `0008` stores GitHub's merge receipt and the tip a landed merge commit was built on. Pending results reconcile through the receipt, and after it expires through the live top pull request.
  - Stacks never enter speculation, lanes, or canary refs. `shadow` and `canary` report them as `stack_requires_active`. `grom/queue` check runs show each member's stack position, the landing prefix, and the blocking member. The flight log records stack landings with their members.
  - A stack whose prefix changes `.github/workflows/` follows `queue.workflowChanges` through the shared `queueLandingWriteAuthority`. With `block` it is refused with `workflow_permission_required`. With `isolated` it lands through the same stack merge, and the `merge-async` submission and bounded wait use a freshly minted workflow landing token. The token is minted before the intent, and a narrower grant ends the attempt as `not_ready: workflow_permission_unavailable` with nothing recorded. The outbox payload, flight log, `queue.landing` log, and landed check runs name the `workflow_isolated` path. A stack never holds a `workflow_barrier`, and no stack lands while one holds.
- **Constitution §8 and review invariant 13:** Native stacks land only through GitHub's atomic stack merge, with the same live re-verification and durable intent, the exact top-head guard, and target exclusivity until the result is known. A landing on a moved target tip is recorded as `landed_on_moved_base`, never hidden.
- **Opt-in isolated landing for pull requests that change `.github/workflows/` (#219):**
  - Added `queue.workflowChanges: block | isolated` (default `block`, which keeps today's `workflow_permission_required` refusal unchanged). `isolated` applies only when both the instance and the repository's exact-base `.grom/grom.yaml` set it.
  - With `isolated`, active mode keeps workflow changes out of lanes, speculative batches, and `grom-queue/*` refs, and lands each one alone on the existing single-PR fast path at its exact head (live re-verification, durable outbox intent, one non-force compare-and-swap). A workflow change that is behind the target is blocked with `behind_base` until the author updates the branch. Canary mode still blocks workflow changes.
  - An isolated workflow change holds the target as a `workflow_barrier` while it waits only for its required checks or its own fast path. It must contain the current tip, meet every other landing precondition, and have a human write holder's approval of its exact head. While it holds, no speculative batch lands (a green batch waits in `passed`), no new batch starts, and no other fast-path candidate lands, so batch landings cannot starve it. It is released when it lands, fails, is blocked, falls behind, or its own fast path is refused definitely (missing approval, merge conflict, failed check, behind the tip, exhausted attempts). Unreadable or transient refusals keep the hold within its window, as do later cycles that cannot read an admitted PR's approvals, permissions, checks, or mirror (the first hold still needs readable facts, and a released, closed, retargeted, or unlabeled PR is never revived on unreadable facts), and the fast path now reports unreadable ancestry as `ancestry_unreadable` instead of `behind_base`. It gets one `queue.speculation.maxWaitMs` window per target tip, opened by the first ledger-recorded cycle in which it held; new heads and restarts do not extend it. Held pull requests show `workflow_barrier` on their `grom/queue` Check Run, and the poll cycle detail records `workflowBarrier`.
  - The one landing ref update uses a new `QueueWorkflowLandingTokenProvider`. Each landing mints a fresh repository-scoped token with exactly `metadata: read`, `contents: write`, and `workflows: write`, and the token is never cached. Any other grant ends the landing as `not_ready: workflow_permission_unavailable` before an intent is recorded. The regular landing token and the App manifest still carry no workflow grant.
  - `grom doctor` requires the installation's `workflows: write` permission only when the instance sets `queue.workflowChanges: isolated`. The outbox payload, the `queue.landing` log event (`landingPath`, `exactHead`, including landings resolved by reconciliation), and the landed `grom/queue` Check Run name the `workflow_isolated` path with the landed head.

### Fixed
- **Stacked PR layers read review policy from the stack trunk, not from the unmerged layer below:**
  - For a GitHub native stacked PR whose live `stack.base.ref` differs from its base branch, `.grom/grom.yaml`, `AGENTS.md`/`CLAUDE.md` and other instruction roots, `.grom/sources.md`, and CODEOWNERS/dependency context now come from the merge base of the live trunk tip and the PR head (resolved through the GitHub refs and compare APIs, then verified as part of the fetched head history). Previously a lower layer could rewrite or disable review policy for every layer above it before anyone approved that change.
  - The reviewed diff stays the layer's own merge-base diff, and repository tools still read the exact head. Ordinary PRs and the bottom PR of a stack are unchanged.
  - The policy revision is bound into the run's configuration hash and the target revision digest, so canonical-review reuse, the pre-inference recheck, and publication fencing treat a moved trunk merge base like a moved base. The review context records it in `context-manifest.v4` (`stack`, `policy_revision` and `pull_request_stack` sources) and gives the model typed stack facts (`pull_request_stack`: position, size, trunk, base branch, policy revision).
  - An unresolvable policy revision fails closed with `stack_policy_base_unresolved` instead of falling back to the lower layer's head.

## [0.27.1] - 2026-12-10

### Fixed
- **Allow `grom review-local --prior-review` across base movement (rebase / `merge main`) (#216):**
  - `readPriorReview` now validates `--repository` with explicit `expected`/`got` diagnostics and permits `baseSha` shifts across rounds instead of failing with a generic mismatch error.
  - Logs base movement to stderr, records `delta.priorBaseSha` and `delta.baseChanged: true` in `local-review.v1`, notifies the model that prior line numbers may have shifted, and suppresses `previouslyMissed` attribution when the base moved.
- **Model-friendly `prior_finding_statuses` resolution and per-item graceful degradation (#216):**
  - Added short `P1..Pn` handles on `prompt.prior_findings` and replaced per-run `withPriorFindingFingerprintEnum` schema rewriting with a native OpenAI-strict and Claude-compatible `prior_finding_statuses` turn schema accepting `P1..Pn` handles and exact-head `path` / `source` coordinates.
  - Added `normalizePriorFindingStatuses` in `agentic-review-runner.ts` to resolve `P1..Pn` handles and attach verified `content_digest` evidence from `deliveredRanges` / `observations` when the cited file or line range was observed on the exact head.
  - Replaced full-run `invalid_model_output` crashes on unsupported `fixed` or `withdrawn` entries with per-item degradation to `not_examined` via `sanitizePriorFindingStatuses` and `withSanitizedPriorFindingStatuses` across single-pass, multi-pass, and local review.

## [0.27.0] - 2026-12-10

### Changed
- **Redesigned `grom review-plan` around model freedom and coordinator-owned citation binding (#214):**
  - Added the in-process `repo_tree` tool to `AGENTIC_TOOL_REGISTRY` and exposed `repo_tree`, `repo_read`, and `repo_search` to `plan_review` runs.
  - Replaced manual transcription of `evidence_id`, `content_digest`, verbatim quotes, and `coverage.verified_claims` with simple line-coordinate citations (`{ kind: "repository", path, start_line, end_line }` and line-numbered `{ kind: "plan" | "task", start_line, end_line }`), backed by `RepositoryToolBroker.deliveredRanges()` (preserving line indices across multiline secret redactions).
  - Replaced field-subtracted turn schemas and `codexPlanReviewOutputSchema` with a native OpenAI-strict and Claude-compatible `planReviewTurnOutputSchema` whose enums derive directly from `schemas/plan-review.v1.schema.json`.
  - Switched `validatePlanReviewResult` to per-item citation degradation (`verified: false` without discarding the review) and model-verdict guardrails: `revise` is trusted when confirmed findings or `missing_prerequisites` are present even alongside `unverified_claims` or `instructionManifest.omissions`, while `structural_conflicts` force `insufficient_evidence` and coverage gaps/omissions/unverified citations block `approve`.
  - Aligned `grom review-plan` credential handling with `grom review-local` (`--credential gateway` and instance config inheritance) and recorded `engine`, `model`, and `effort` in `diagnostics`.

## [0.26.3] - 2026-12-09

### Fixed
- **Constrained `prior_finding_statuses[*].fingerprint` enum for Codex and Claude `agent_sdk`:** When `prior_findings` are supplied (hosted PR reviews and `grom review-local --prior-review`), `CodexSubscriptionEngine` and `ClaudeSubscriptionEngine` (`agent_sdk` runtime) dynamically narrow `prior_finding_statuses[*].fingerprint` to an `enum` of the supplied SHA-256 digests (up to 100 entries to stay well within OpenAI strict-mode limits), preventing model hex typos that triggered `unknown_fingerprint` rejections (#212). Claude `messages_api` keeps the canonical schema so coordinator `unknown_fingerprint` diagnostics remain intact under Review Invariant 26.

### Changed
- **`grom review-local --format json` failure output on `stdout`:** On exit code `1` with `--format json`, `grom review-local` now prints the `local-review.v1` `status: "failed"` JSON envelope to `stdout` (matching `review-plan --json`) with non-empty `code`/`message` fallbacks, instead of emitting `review-local failure-json:` to `stderr` (#211). `review-local failed: <reason>` continues to be printed to `stderr`, and `--format markdown` continues to leave `stdout` empty.

## [0.26.2] - 2026-12-09

### Fixed
- **Codex strict JSON Schema for `grom review-plan` (`plan_review`):** Exported `codexPlanReviewOutputSchema` in `src/engines/codex-subscription-engine.ts` normalized via `withCodexReviewUnionKeyword(withoutUnsupportedRegexLookaround(withoutUnsupportedUniqueItems(planReviewTurnOutputSchema)))` (adding `"type": "string"` to `"const"` nodes such as `repositoryEvidence.properties.kind`) and passed it in `execute()` for `workflow: "plan_review"`, resolving OpenAI's `codex_output_schema` rejection on `grom review-plan --engine codex`. Added strict-subset, Ajv equivalence, and `executeEngine` routing regression tests (#209).

## [0.26.1] - 2026-12-09

### Fixed
- **Legacy pre-0.16 database compatibility for migration `0002_effort_low.sql`:** Normalized `model_invocations` inside the migration 2 transaction before executing the immutable `migrations/0002_effort_low.sql` script—dropping the retired `correction_pass` column, verifying exact positional column alignment against `0001_initial.sql` (failing closed otherwise), and removing unreferenced retired `workflow = 'issue_implementation'` rows (rolling back via `PRAGMA foreign_key_check` if referenced). Added a legacy schema fixture (`fixtures/migrations/legacy-pre-0.16/schema.sql`) and an architecture gate banning `SELECT *` in migrations except the pinned `0002_effort_low.sql`.

### Changed
- **Linux `/usr/bin/docker` support:** On Linux, `trustedDockerExecutable()` now probes `["/usr/local/bin/docker", "/usr/bin/docker"]` in fixed order (never `PATH`), falling back only on `ENOENT` and failing closed immediately on any untrusted existing candidate; macOS continues to require the signed OrbStack entry at `/usr/local/bin/docker`.
- **Higher PNG attachment count limit:** Raised `grom review-local --artifact` from 8 to 20 PNGs per run while preserving the 3,750,000 bytes/file, 16 MiB total raw bytes, and 8,000 × 8,000 px per-side limits.

## [0.26.0] - 2026-12-09

### Added
- **Pre-code plan review (`grom review-plan`):** Added an operator-local command that evaluates a proposed implementation plan (`--plan-file`) and optional task brief (`--task-file`) against one committed base revision using read-only `repo_read`/`repo_search` tools with hosted web disabled, exact-base repository citation binding, terminal control-character sanitization, and `schemas/plan-review.v1.schema.json` output (`CONSTITUTION.md` §12, Review Invariant 28).
- **Local review context, stateless delta rounds, and `effort: low`:** Added `--task-file`, `--author-notes-file`, `output.language: auto` detection from operator briefs, `--prior-review <path>` for stateless multi-round delta reviews (`round`, *What changed since the previous run*, `delta.degraded` / `delta.degradedReason`), and `low` reasoning effort across configuration, CLI, Codex, and Claude (`migrations/0002_effort_low.sql`).
- **Staged and working-tree local review modes:** Added `--head <rev>`, `--staged`, `--working-tree`, and `--include-untracked` synthetic snapshot modes to `grom review-local` using temporary Git storage without modifying the checkout, index, `HEAD`, or refs.
- **Multimodal PNG attachments (`--artifact`):** Added repeatable `--artifact <path>` (up to 8 PNGs, 3,750,000 bytes/file, 16 MiB total, 8,000 × 8,000 px) with `artifact_view` (`operator_artifact` provenance) for Codex (`inputImage`) and Claude (`image` blocks) while preserving Review Invariant 7 provenance checks.
- **Hardened `grom review-local` operations and `local-review.v1` schema:** Added `schemas/local-review.v1.schema.json`, dedicated auth-only Codex profile locking (`--codex-profile`, `--lock-wait`), `--memory-mb` / `--cpus` / `--pids-limit` container overrides, `OOMKilled` diagnostics, orphan container/temp directory sweeps, symlink hardening, and streaming workspace/diff/tool-broker indexing.

### Upgrade Notes
- **SQLite migration `0002_effort_low.sql`:** Upgrading an existing `grom serve` instance applies `migrations/0002_effort_low.sql` (`PRAGMA user_version = 2`), which adds `'low'` to the effort CHECK constraints. Back up `state/grom.sqlite` before upgrading.

## [0.25.0] - 2026-12-08

### Added
- **GitHub Actions runner-shutdown detection & retry (`queue.speculation.detectRunnerShutdown`):** Added dual opt-in inspection of failed GitHub Actions job logs via single-hop allowlisted HTTPS redirects within a 5 s budget; pure runner-shutdown failures are classified as retryable `infra_failure` instead of penalizing PRs as `singleton_failure_confirmed`.
- **Conflict context in `grom/queue` Check Runs:** Surfaced conflicting file paths from local ORT `git merge-tree` for `merge_conflict` blocks and batch ID, conflicting paths, and prefix PRs (including predecessor members for `speculative_dependent` batches) for `batch_composition` blocks, safely within GitHub's 65,535-character summary limit.
- **Read-only Queue Failure Advisor (`queue.advisor`):** Added dual opt-in (`enabled`, `publish`), non-blocking, budget-capped (`maxConcurrent`, `maxPerDay`, `timeoutMs`) AI log diagnosis for `singleton_failure_confirmed` failures. Runs inside the isolated Claude container with `disableHostedWeb: true` and only `log_search`/`log_read` tools over secret-scrubbed CI job logs, validates structured output against `schemas/queue-diagnosis.v1.schema.json`, stores diagnoses in a separate SQLite database (`grom-queue-advisor.sqlite`) to preserve instant rollback to `v0.24.1`, and surfaces summaries in `grom/queue` and `grom queue report`.

## [0.24.1] - 2026-12-08

### Fixed
- **Fresh `started_at` on `grom/queue` across batch restarts:** Included `batchId` and `startedAt` in `QueueCheckRunSync` / `buildQueueCheckRun()` for `testing` state and matched `started_at` in `publishQueueCheckRun()`, so restarting a batch on a new `main` updates `started_at` and the batch summary instead of retaining the previous batch's timestamp.
- **Retryable transient pre-landing veto and interrupted assembly outcomes:** Added `mergeability_pending`, `approvals_unreadable`, and `technical_error` (from `batch_assembly_failed`) to retryable batch outcomes in `QueueSpeculation.#select()`, bounded by `speculativeAttempts`.
- **Repository `queue.poller.maxPages` propagation and `partial` cycle diagnostics:** Propagated resolved repository `policy.poller.maxPages` into `QueueGitHubPoller.setMaxPages()`, and recorded compact grouped `detail.httpErrors` (`endpoint`, `status`, `code`, `count`) in `poll_cycles.detail_json` when `httpErr > 0`.
- **Incremental SQLite `auto_vacuum` and periodic storage maintenance:** Enabled `PRAGMA auto_vacuum = INCREMENTAL` on newly created queue ledgers, added `QueueRepository.maintain()` (`incremental_vacuum` + `wal_checkpoint(TRUNCATE)`) on a 60-minute schedule in `runQueueHost()` and best-effort checkpoint on `close()`, and documented the one-time offline `VACUUM` transition for pre-0.24.1 ledgers.

## [0.24.0] - 2026-12-08

### Added
- **2-deep speculative pipelining in `active` mode (#180):** Enabled 2-deep `T -> A -> AB` speculative batching in `active` mode alongside `canary`: once predecessor `A` lands cleanly via compare-and-swap, dependent batch `AB` is promoted to `A`'s commit SHA and lands with a fresh live verification and CAS instead of being invalidated, while external target advances or predecessor failures still invalidate the chain.
- **`Re-queue` check-run action button (#178):** Evicted `grom/queue` check runs (`singleton_failure_confirmed`) expose an interactive `Re-queue` action button (`check_run.requested_action`) when `queue.optIn.commands` is enabled, routed through the same `QueueCommandLedger` authorization, exact-head verification, and restart-persistence pipeline as `/grom queue`.
- **Persistent `bypassCount` tracking (#175):** Recorded `bypassedItemIds` on `batch_assembly_started` events so `bypassCount` persists across ledger reloads and deterministic `grom queue replay --verify`, ensuring `queue.batch.maxBypass` reliably pins bypassed pull requests.
- **Opt-in cancellation of superseded Actions runs (#176):** Added `queue.speculation.cancelSupersededRuns` (default `false`, requires `true` on both instance and repository) to lazily mint a repository-scoped `actions: write` token and cancel active GitHub Actions runs on superseded or cancelled `grom-queue/**` ephemeral branches.
- **Explicit head binding `/grom queue <sha>` (#183):** Added `/grom queue <40-hex-sha>` to explicitly bind enqueue commands to a target commit SHA and bypass the 5-second clock-skew margin when it matches the live head.

### Changed
- **Cached per-PR observations on targeted webhook wakes (#179):** `QueueRunner.cycle()` caches the latest complete open-PR observation snapshot per `(baseSha, policyDigest)` and re-fetches only affected PRs and active batch members on unambiguous webhook wakes while maintaining an independent `nextFullPoll` timer.
- **Dependencies (#148, #185):** Bumped `actions/setup-node` to `7.2.0` in `.github/workflows/ci.yml` and applied green Dependabot lockfile updates (`fast-uri`, `proxy-addr`, `cross-spawn`, `ip-address`, `@modelcontextprotocol/sdk`, `hono`, `qs`, `body-parser`) in `package-lock.json` and `docker/claude/package-lock.json`.

### Fixed
- **Reopening completed `grom/queue` check runs (#174):** When a PR re-enters `queued` or `in_progress` on the same head SHA after a `completed` check run (such as `neutral` or `failure`), `publishQueueCheckRun()` now creates a new check run via `POST` instead of `PATCH`ing the completed run, and `findOwnedCheckRun()` selects the owned run with the highest numeric ID across all pages.
- **`mergeable: null` starvation & pre-landing veto (#177):** Under non-strict branch policies without legacy protection or advanced review rules, pull requests with `mergeable: null` (while GitHub recomputes after a base advance) remain eligible for speculative planning and local ORT conflict checking instead of being hidden as `mergeability_pending`. `QueueLander` now explicitly vetoes `merge_conflict` (`mergeable: false` / `dirty`) and `github_merge_blocked` (`mergeableState: "blocked"`) before creating an outbox landing intent.
- **Same-actor push-then-enqueue provenance (#183):** Recorded `sender.id` in `queue_deliveries.payload_json` on `pull_request.synchronize` (zero SQLite migration) and narrowed `QueueDeliveryConsumer` / `commandSawHead()` so bare `/grom queue` posted within 5 seconds of the commenter's own `synchronize` to the same head succeeds while cross-actor or different-SHA races remain rejected.
- **Rejection fallback on `grom/queue` & multi-installation `grom doctor` (#184):** When `issues: write` reaction/comment notification fails (e.g., `403`), GROM surfaces the rejection reason in the existing owned `grom/queue` check run summary (without altering status/conclusion or creating a new run), and `grom doctor` verifies `issues: write` across every distinct registered queue installation ID.

## [0.23.0] - 2026-12-08

### Added
- **Operator sovereignty & explicit `"unlimited"` opt-out (#151, #153):** Removed opinionated `maximum` and `maxItems` ceilings from `schemas/grom-config.v1.schema.json` and added explicit `"unlimited"` support for `quota.unreadable.maxInvocationsPerInstance`, `quota.unreadable.maxInvocationsPerRepository`, `review.budgets.maxWeightedTokens`, and `triage.budgets.deep.maxWeightedTokens`.
- **Configurable sandbox resources (#157):** Added instance-only `sandbox.*` settings (`memoryBytes`, `cpus`, `pidsLimit`, `tmpBytes`, `workspaceBytes`, `maxStdoutBufferBytes`), removed silent `repo_shell` clamps, and made Codex input/IPC limits configurable.
- **Context & tool pagination (#158):** Removed 64 KiB caps on `.grom/*` files, replaced silent supplemental context drops with explicit `contextOmissions`, and added cursor pagination to `repo_search`.
- **Configurable queue policies (#159):** Removed the runtime `16` batch cap in `src/queue-policy.ts` and exposed queue timing, attempt, poller, and default barrier settings in `grom-config.v1`.
- **Registry scaling & operational limits (#155, #160):** Removed the 100-repository registry/discovery cap, switched to per-repository scoped installation tokens, raised default webhook payload limit to 25 MiB (`GROM_WEBHOOK_MAX_BODY_BYTES`), uncapped log rotation (shared with queue flight recorder), lifted the 90-day report window cap, and removed the 100-command sweep cap.

### Fixed
- **Instance vs repository quota & concurrency isolation (#152):** Separated instance-wide quota windows/limits and global concurrency gates from per-repository overrides.
- **Review pass & retry backoff clamps (#156):** Removed hardcoded `maxReviewPasses = 4` and `1_000` ms publication retry backoff clamps.
- **Paginated GitHub reads & draft preservation (#154):** Paginated labels, assignees, reactions, linked closing issues, and Projects v2 fields/items/values; measured GitHub comment limits in characters (`65_536`); and preserved full specification drafts before overflow failure.
- **Documentation & upgrade notes (#161):** Documented the four-layer limit model and `0.23.0` upgrade notes in `docs/configuration.md`, `docs/self-hosting.md`, and `deploy/reference/grom.example.yaml`.

## [0.22.1] - 2026-12-08

### Changed
- **Parallel CI jobs & pinned runner (#113):** Removed the `needs: agent-contract` gate in `.github/workflows/ci.yml` so `agent-contract`, `smoke` shards, and `security-container` start in parallel on `ubuntu-24.04`, with `package-manager-cache: false` on `agent-contract`.
- **Split container isolation from path-triggered Claude SDK acceptance (#114):** Separated the fast 13-test container isolation suite (`--mode=isolation`) in `ci.yml` from the host-built `grom-claude` Agent SDK `safeInit` test (`--mode=claude-sdk`) in `.github/workflows/claude-sdk-acceptance.yml` triggered on Claude/dependency path changes, allowing `security-container` to be restored as a required check without slowing down regular PRs.
- **Dockerfile layer caching (#115):** Split a `deps` stage before `COPY src` so TypeScript edits preserve `npm prune` cache, moved OCI labels after `apt-get install`, added an npm cache mount for local/server builds, and ran compiled tests directly in `Dockerfile:test` without re-invoking `tsc`.
- **Native multi-arch GHCR releases without QEMU (#116):** Replaced the single emulated QEMU job in `.github/workflows/release-images.yml` with a `preflight` job, native `ubuntu-24.04` (`linux/amd64`) and `ubuntu-24.04-arm` (`linux/arm64`) builds with `--help` smoke, `docker buildx imagetools create` index merging, and `actions/attest-build-provenance` on the merged multi-arch digests.
- **Dependabot automation (#117):** Added `.github/dependabot.yml` for weekly updates across GitHub Actions, npm (root and provider Dockerfiles), and Docker base images.

## [0.22.0] - 2026-12-08

### Added
- **Bounded wait for undersized speculative batches (#103):** New `queue.batch.minWaitSeconds` (default `0`, range 0–86400, the longer of the instance and repository values wins) puts a ceiling on how long a speculative batch below `queue.batch.minSize` waits for more pull requests. The deadline is the leading candidate's recorded eligibility time plus the ceiling, so restarts and unrelated webhook activity neither reset nor extend it; once it passes, the available smaller batch starts, including a singleton cut off by a global barrier. Batches that reach `minSize` still start immediately, and the runner wakes at the deadline without waiting for the next poll. With `0` or no value the wait stays unbounded as before.
- **Linear fast-forward landing under `required_linear_history` (#104):** When a repository requires linear history without enforcing merge commits, GROM Queue now lands ready pull requests via fast-forward (`mergeMethod: "fast-forward"`) using Git's `--ff-only` update, preserving linear commit history without synthetic merge commits.
- **Opt-in singleton confirmation on batch failure (#105):** Added `queue.speculation.confirmFailedSingleton` (`boolean`, default `false`) so teams can opt into a single-PR confirmation run when a multi-PR speculative batch fails CI, isolating the culprit without slowing down normal fast-path batches.
- **Higher batch size limit (#106):** Raised the `queue.batch.maxSize` ceiling from `3` to `16` across instance and repository configs, allowing larger speculative batches on high-throughput repositories.
- **Depth-2 canary lane pipelining (#107):** Added `docs/decisions/grom-queue-lane-pipelining.md` and depth-2 canary pipelining support (`queue.lanes.depth: 2`) so a second speculative lane can prepare and run CI concurrently behind the active head lane.

### Changed
- **Compact `queue_deliveries` payloads (#102):** Added append-only migration `migrations/queue/0007_reduce_delivery_payloads.sql` and compacted stored webhook delivery payloads in `queue_deliveries` to retain only fields needed for replay and policy evaluation, curbing SQLite growth.

### Fixed
- **Persist `/grom queue` `head_sha` across restarts (#121):** `markDeliveryProcessed()` now persists the bound `head_sha` for authorized `issue_comment` queue commands and `QueueCommandLedger.restore()` restores it, preventing coordinator restarts or deployments from evicting queued PRs as `not_opted_in`.
- **ORT batch conflict fallback (#124):** When speculative Git ORT assembly hits a merge conflict inside a multi-PR batch, GROM Queue now isolates the conflicting PR and falls back to the clean prefix instead of stalling or failing the entire batch.
- **v0.22 queue specs & lint cleanup (#108):** Updated `docs/specs/grom-queue/01-state-machine-and-storage.md` and `04-failure-modes-and-test-matrix.md` for v0.22 behavior and resolved remaining Biome lint warnings.

## [0.21.2] - 2026-12-08

### Fixed
- **Immediate `/grom queue` on PR open (#100):** Preserve `pull_request.opened` provenance in `listPrHeadObservations()` and accept it in `commandSawHead()` when no subsequent `synchronize` or mismatched `headSha` occurred, preventing `/grom queue` posted right after PR creation from being rejected as `command_stale_head` when the `pull_request.opened` webhook arrives a few seconds after `comment.created_at`.
- **Waiting `grom/queue` check run while CI runs (#100):** `queueCheckRunStateFor()` now maps `check_never_reported`, `required_check_pending`, and `mergeability_pending` to `queued` with `reasonCode`, so opted-in PRs show a `grom/queue` check run immediately and automatically advance to batching/landing once required CI turns green.
- **Loud rejection feedback for all `/grom queue*` commands (#100):** Every `ignored` queue command now logs `queue.command_rejected` and, in `canary` and `active` modes, adds a `confused` reaction and posts an explanatory PR comment via `formatQueueCommandRejectionComment()` (`dormant` and `shadow` modes continue to perform zero GitHub writes).

## [0.21.1] - 2026-12-08

### Fixed
- **Slow-cycle queue delivery starvation (#98):** Fixed a microtask race in `runQueueHost` / `startRepositoryQueue` where repositories whose poll cycle exceeded `pollIntervalMs` reset `wakes.readyAt` to `Infinity` before `dispatch()` could run `consumer.takeDue()`, leaving pending `queue_deliveries` (including `/grom queue` commands) unclaimed indefinitely. Due deliveries are now claimed synchronously via `dispatchDue()` before each scheduled cycle.
- **Unauthorized queue command feedback (#98):** Unauthorized `/grom queue*` commands (`command_unauthorized`) now log `queue.command_rejected` and, in `canary` and `active` modes only (after `consumer.settleSome` commits the settlement), add a `confused` reaction to the command comment with a bounded timeout and `queue.command_rejection_notify_failed` warning on error. `dormant` and `shadow` modes continue to perform zero GitHub writes.
- **Sibling CI check wait before `checks_missing` (#85):** Keep `evaluateQueueCiGate` pending as `required_check_pending` past `missingDeadlineMs` whenever a sibling check run from the same GitHub App `appId` is still pending (bounded by `maxWaitMs`), and allow a 2-minute `siblingGraceMs` transition window after the latest completed sibling check before declaring `checks_missing` (`check_never_reported`) on GitHub Actions aggregator jobs.

## [0.21.0] - 2026-12-07

### Added
- **Multi-repository GROM Queue (#75-#81):** One `grom serve` instance with `queue.enabled: true` in `config/grom.yaml` now hosts GROM Queue across every repository in `config/repositories.json` whose exact-base `.grom/grom.yaml` sets `queue.enabled: true`, sharing a single `grom-queue.sqlite` ledger (zero schema migration from `v0.19.0`/`v0.20.x`) with `repository_id`-scoped snapshot reads and mutation guards.
- **Process host, isolated runners, and dormant mode:** Split the queue runtime into a shared process host (single writer lock, single `QueueDeliveryConsumer`, single `QueueFlightRecorder`, one-time startup `sweepCredentials()`, shared per-installation GitHub rate-limit pause gate) and isolated per-repository runners with startup jitter. Repositories with `queue.enabled: false` or no `.grom/grom.yaml` stay in low-cost dormant mode (conditional `304` default-branch head/config check only, waking live on default-branch `push`, while still authorizing `remove`/`cancel` opt-outs).
- **Multi-repository CLI & operator tooling:** Added repository-aware `grom validate`, `grom doctor` (`queue.repositories[]` + single Git >= 2.38 + read-only ledger quick check), `grom queue report --since <duration> [--json] [--repo <owner/name|id>]`, and `grom queue replay --verify [--repo <owner/name|id>]`.

### Changed & Deprecated
- **Deprecated `GROM_QUEUE_REPO_OWNER` / `GROM_QUEUE_REPO_NAME`:** Removed single-repo queue variables from `grom init` and `deploy/reference/` templates and updated guides with the multi-repo migration checklist. When set, `GROM_QUEUE_REPO_*` acts as an optional transition allow-list filter and logs `queue.config_deprecated`.

## [0.20.1] - 2026-12-07

### Fixed
- **Claude OAuth `system/init` regression (`unsafe_init`):** Fixed `unsafeInitReason()` in `src/engines/claude-review-runner.ts` so Claude reviews using `CLAUDE_CODE_OAUTH_TOKEN` (where `@anthropic-ai/claude-agent-sdk@0.3.337` omits `WebFetch` from `system/init.tools` while keeping `WebSearch`) pass initialization and emit explicit secret-free `diagnostic` details on real `unsafe_init` rejections.
- **Container acceptance coverage:** Added a `CI/security-container` regression test in `src/security-acceptance.test.ts` that builds `docker/claude.Dockerfile` and verifies `claude-review-entry.js` initialization under `CLAUDE_CODE_OAUTH_TOKEN` in an offline container.

## [0.20.0] - 2026-12-07

### Changed
- **Node 26 LTS & container runtime upgrade:** Upgraded the coordinator and provider images to `node:26-trixie-slim` (OpenSSL 3.5.9 with native hybrid PQC `X25519MLKEM768` support) and `docker:29.10.1-cli`, updated `engines.node` to `>=26 <27`, and refreshed direct and dev dependencies (`better-sqlite3` `13.2.0`, `yaml` `2.9.1`, `zod` `4.6.7`, `@biomejs/biome` `2.6.10`, `@types/node` `26.6.11`).
- **Provider SDK & CLI upgrades:** Updated `@anthropic-ai/claude-agent-sdk` to `0.3.337` and `@openai/codex` to `0.174.0`.

### Security & Documentation
- **GitHub App RSA key validation & report scope:** Added `doctor` validation for GitHub App RSA private key modulus length (`>= 2048` bits) and fixed report window scoping.
- **Anthropic HTTPS & credential header scrubbing:** Restricted `ANTHROPIC_BASE_URL` handling and expanded `credential_headers` log scrubbing coverage.
- **Committed key material guardrails:** Extended `.gitignore` and `src/architecture.test.ts` to block accidental commits of PEM/key/auth material.
- **PQC / TLS baseline & secret rotation runbook:** Documented Caddy `v2.11.4` / Go `X25519MLKEM768` proxy posture, measured Node 26 container TLS baselines, and zero-downtime key/secret rotation procedures in `docs/self-hosting.md`.

## [0.19.0] - 2026-12-07

### Added
- **GROM Queue** joins issue triage, specification drafting, and PR review in the same self-hosted GitHub App. Set `GROM_QUEUE_REPO_OWNER` and `GROM_QUEUE_REPO_NAME` to host the queue for one repository and its default branch under `grom serve`. The instance and the repository's exact-base policy both opt in. PRs join by label or an authorized exact-head `/grom queue` command.
  - **Shadow** simulates local Git ORT assembly and estimates batching savings. **Canary** runs required CI on exact speculative commits for batches of up to three PRs. **Active** can also land verified commits by compare-and-swap or use an already-green PR head on the live base. Canary and active support optional `grom/queue` Check Runs.
  - The queue keeps a separate SQLite WAL ledger, bare mirror, and JSONL flight recorder. `grom queue report --since <duration> [--json]` reports observed landings and speculative CI verdicts alongside separate scenario estimates. `grom queue replay --verify` verifies ledger parity. Both commands read a snapshot while the hosted queue is running. `grom queue plan` inspects candidate lanes in a local bare mirror.

### Changed
- **GitHub App upgrade for existing installations.** Add repository permissions `statuses: read` and `actions: read`, then approve the permission update for the installation. Subscribe to `pull_request_review`, `check_run`, `check_suite`, `status`, and `push` in the App settings. New App manifests include these permissions and events. See [GitHub App setup](docs/self-hosting.md#1-create-the-github-app).
- `src/log-sink.ts` accepts an optional `fileStem` (default `"grom"`) and orders same-millisecond log archives numerically so pruning never deletes the newest archive.
- `src/storage/migrations.ts` supports separate named migration streams (`migrationStreamDirectory("queue")`), and `src/git-process.ts` extracts shared git process and temporary credential helpers from `src/git-review-source.ts`.

## [0.18.0] - 2026-12-04

### Added
- **Claude Messages API runtime:** `engine.providers.claude.runtime: messages_api` runs the Claude provider on the Apache-2.0 `@anthropic-ai/sdk` (`1.16.0`) Messages API instead of `@anthropic-ai/claude-agent-sdk`; the default `agent_sdk` runtime is unchanged. `runtime` is instance-only like `credential`. The runtime supports `credential: api_key` and `credential: gateway`; together with `credential: subscription` it is rejected when the configuration is loaded. A gateway needs `ANTHROPIC_BASE_URL` plus `ANTHROPIC_AUTH_TOKEN` or an `x-api-key` / `authorization` header in `ANTHROPIC_CUSTOM_HEADERS`; `CLAUDE_CODE_OAUTH_TOKEN` does not authenticate it. Hosted web uses Anthropic's `web_search_20250305` and `web_fetch_20250910` server tools, and unrecognized or unpaired results are journaled as `web_unsupported`. The model ends a turn only through the typed `StructuredOutput` tool, whose input the coordinator validates against the canonical schema. The SDK client runs with `maxRetries: 0`; a failure before the first request reports zero usage, while a failure after a request was sent leaves usage unmeasured, so neither failover nor the durable retry re-runs started inference. Context exhaustion ends `budget_exhausted`, and `costMicrounits` stays `0`.
- **Published Claude Messages provider image:** the `release-images` workflow also publishes `ghcr.io/onecraft-ai/grom-claude-messages`, built from `docker/claude-messages.Dockerfile` with the label `org.onecraft-ai.grom.claude-runtime="messages_api"`, for `linux/amd64` and `linux/arm64` with an SBOM, provenance, and a GitHub artifact attestation, and lists its pinned digest in the Release notes. It contains only `@anthropic-ai/sdk`, its dependencies, and the Messages runtime modules; `NOTICE` lists every package with its license. The `agent_sdk` image `grom-claude` stays local-build-only.
- **Claude runtime checks:** `grom doctor` reads the runtime label of `GROM_CLAUDE_IMAGE` and reports `claude_image_missing`, `claude_image_inspect_failed`, `claude_runtime_mismatch`, or `claude_auth_unavailable`; for both `messages_api` credentials it reports `verification: "local_configuration"`. `grom review-local` takes the runtime from `--config`, defaults to `ghcr.io/onecraft-ai/grom-claude-messages:<version>` for `messages_api`, and applies the same label check. The local stand selects the runtime with `GROM_STAND_CLAUDE_RUNTIME=agent_sdk|messages_api`.
- **Compliance policy and contribution scope (`docs/compliance.md`):** documents recommended credential modes, outbound egress paths (host-level vs. provider-side web search), project boundaries and contribution scope (`CONTRIBUTING.md`), project independence, and published vs. local-only image licensing, alongside neutral provider framing across `README.md`, `docs/providers.md`, and `docs/self-hosting.md`.
- **`review-local` JSON output reference:** `docs/local-stand.md` documents the `--format json` output fields (`usage`, `toolCalls`, and an example payload).

### Changed
- **An omitted provider `credential` resolves to `api_key`:** when `engine.providers.codex.credential` or `engine.providers.claude.credential` is omitted from the instance configuration, GROM uses `api_key` (`OPENAI_API_KEY` / `ANTHROPIC_API_KEY`) instead of `subscription`. Explicit `credential: subscription`, and for Claude `credential: gateway`, behave as before. **Migration:** an instance that relied on the omitted value with `GROM_CODEX_HOME` or `GROM_CLAUDE_HOME` must set `credential: subscription` for that provider in its instance configuration as part of the upgrade: write the updated file to a staged copy (for example `config/grom.yaml.next`), validate it against the new coordinator image, then swap it in together with the image change. Do not add the key under the old image first, because `0.16.0` rejects `engine.providers.codex.credential` as an unknown key. An instance that ran on built-in defaults with `GROM_CONFIG_PATH` unset reads no instance YAML at all, not even an existing `config/grom.yaml`: it must also create one (`version: 1` with `engine.providers.<provider>.credential: subscription`) and point `GROM_CONFIG_PATH` to that file inside the coordinator container, otherwise the new image stays on `api_key`. Without the explicit value `grom validate` fails for a missing API key and `grom serve` leaves the provider out of routing, or, when the API key is already set in `.env`, the provider switches to billed API-key calls. A repository `.grom/grom.yaml` that repeats `credential: subscription` without a matching instance value is now rejected as a repository override. See [Upgrading from `0.17.0` or Earlier](docs/self-hosting.md#upgrading-from-0170-or-earlier-credential-default-change).

## [0.17.0] - 2026-12-03

### Added
- **Direct API-key credentials for both providers:** `engine.providers.codex.credential: api_key` reads `OPENAI_API_KEY` and `engine.providers.claude.credential: api_key` reads `ANTHROPIC_API_KEY` from the coordinator environment, with no provider home (`GROM_CODEX_HOME` / `GROM_CLAUDE_HOME`) or gateway URL. The key reaches only the networked provider control-plane container, together with the optional `HTTPS_PROXY`, `HTTP_PROXY`, `https_proxy`, `http_proxy`, and `NODE_USE_ENV_PROXY` variables. Codex logs in from the variable into an in-memory Codex home, starts the app-server without the variable, disables the provider shell tool, and denies the model access to that home; its ChatGPT quota is not readable in this mode, so `quota.unreadable` limits apply.
- **Doctor API-key checks:** `grom doctor` checks inside the Codex and Claude provider images that the provider CLI loaded the API key, without calling the provider API, and reports `verification: "local_configuration"` with `authenticated: null`. It does not prove that a key is valid, has credit, or has model access.
- **Local stand credential selection:** `GROM_STAND_CODEX_CREDENTIAL=api_key|subscription` and `GROM_STAND_CLAUDE_CREDENTIAL=api_key|gateway` (defaults unchanged).
- **Release images on GHCR:** the tag-triggered `release-images` workflow publishes the coordinator `ghcr.io/onecraft-ai/grom` and the Codex provider `ghcr.io/onecraft-ai/grom-codex` for `linux/amd64` and `linux/arm64`, each with an SBOM, provenance, and a GitHub artifact attestation, and lists the pinned digests in the GitHub Release notes. The workflow rejects unsupported tags (such as `+build` metadata) before building, pins its SBOM generator by digest, publishes the digests only after both resolve anonymously, and marks a Release it creates for a SemVer prerelease tag as a prerelease. It never builds the Claude provider image.
- **Container-first `grom init`:** `init` runs from the released coordinator image with no Node.js on the host; `--host-state-path <host-path>` sets `GROM_HOST_STATE_PATH` and the derived database, log, and provider-home paths to the host location of the bind-mounted `data/`. `init` refuses a state path that Compose would reinterpret (whitespace, control characters, or any of `$ : , ' " \ #`) before creating anything, and also generates `compose.claude.yaml`.
- **Local-only Claude provider build:** `compose.claude.yaml` (generated by `grom init` and shipped in `deploy/reference/`) builds `grom-claude:<version>` through the `claude` profile from `GROM_CLAUDE_CONTEXT`, a local checkout path or a pinned Git URL.
- **Local test-drive `grom review-local <base> <head>`:** runs one real exact-head agentic review of `merge-base(base, head)..head` in a local Git checkout (`--repo-root`, default the current directory) and prints it to stdout; uncommitted work is not reviewed. GROM itself makes no GitHub API request or mutation and supplies no GitHub credential (the provider's hosted web capability stays available, unauthenticated), and it keeps no database: snapshots and the isolated credential copy live under `GROM_HOST_STATE_PATH` or the OS temp directory and are removed when the run ends. Credentials: `--credential api_key` (default) with `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`, where an omitted `--engine` selects the provider whose key alone is set and fails when neither or both are; Codex `subscription` (`auth.json`), Claude `subscription` (`GROM_CLAUDE_HOME`), and Claude `gateway` require `--engine`. `--model` and `--effort` default to the resolved configuration (`--config` or built-in defaults); the repository's exact-base `.grom/grom.yaml` and instructions apply as in production. `--image` and `--compute-image` accept a tag, `<repo>@sha256:<digest>`, or an image ID and resolve it to the local image ID, so containers still start digest-pinned with `--pull never`; an absent image is pulled only with `--pull`. `--format markdown` prints the Review body GROM would post, inline findings, and a local run footer (verdict, reasons, revision, engine, images, tool-call breakdown, duration, tokens, unmeasured cost, context); `--format json` prints one JSON document with progress on stderr, where `usage.costMicrounits` is `null` with `costMeasured: false` and a finding the coordinator rejected appears under `suppressedFindings`, not `findings`. A known credential value in the prepared review input (for example in an exact-base instruction file) stops the run before inference, and Git reads of the checkout allow only the `file` transport with lazy fetches disabled, so a partial clone never contacts its promisor remote. The context manifest declares the missing pull request context honestly: empty body, `intent: missing`, and a non-material `github_pull_request_context` omission, so a conclusion that depends on intent comes back as `INSUFFICIENT_EVIDENCE`. A run executes exactly one pass and discloses a configured `review.passes` above one. Exit codes: `0` review produced, `1` technical failure, `2` usage error.
- **GitHub App creation from a manifest (`grom init --github-app`):** registers the GitHub App through GitHub's App Manifest flow instead of the manual App form. After scaffolding the instance directory exactly like plain `init`, it serves a start URL `http://127.0.0.1:<port>/start/<token>` (printed to stderr, valid until the callback completes or the listener closes) from a short-lived loopback server; the operator confirms the App on GitHub, which redirects to `/callback`, and GROM exchanges the temporary code and exits. The manifest creates a private App with exactly `issues`, `pull_requests`, `checks`, and `contents` write and `metadata` read, subscribed to `pull_request`, `issue_comment`, `issues`, `sub_issues`, and `issue_dependencies`. It writes `secrets/github-app.pem` and `secrets/github-webhook-secret` (mode `0600`) and a mode-`0600` `.env` from `.env.example` with `GROM_GITHUB_APP_ID` filled in, leaves an existing `.env` untouched, and prints one secret-free JSON line (`directory`, `appId`, `slug`, `htmlUrl`, `webhookConfigured`, `secretFiles`, `envFile`, `nextSteps`). It refuses to start when either secret file exists or when the directory, `secrets/`, or `.env` is a symlink, and has no `--force`; the directories are checked again right before each exclusive mode-`0600` write, and a write that fails midway removes the files of that run or names the partial file it could not remove. Only the holder of the start token gets the form, the callback `state` is single-use, any `Host` other than `127.0.0.1:<public-port>` (plain `127.0.0.1` for port `80`) is rejected, and secrets never reach stdout or stderr. Options: `--org`, `--name` (default `grom-reviewer`), `--url`, `--webhook-url` (without it the App gets an inactive placeholder webhook), `--bind-host 127.0.0.1|0.0.0.0`, `--port`, `--public-port` for container runs behind `-p 127.0.0.1:<port>:<port>`, and `--timeout-ms` (default ten minutes; GitHub allows one hour). Exit codes: `0` success, `1` runtime failure, `2` usage error.
- **`grom discover-repos`:** generates `config/repositories.json` from the App's actual installation using only the App ID and private key, taken from `--app-id` / `--private-key-path`, from `<dir>/.env` (Compose syntax: quoted values and `#` comments) and `<dir>/secrets/github-app.pem` with `--directory` (the Compose key path in `.env` is mapped to the host file), or from `GROM_GITHUB_APP_ID` / `GROM_GITHUB_APP_PRIVATE_KEY_PATH`; the key must be a mode-`0600` regular file, not a symlink. It uses the App's only installation, fails with the list of `installationId (account)` pairs when there are several until `--installation-id` selects one, and asks for an installation when there is none; only `User` and `Organization` installations are accepted, and repositories are listed with an installation token restricted to `metadata: read` that is refused when GitHub grants anything else. `--repo owner/name` (repeatable or comma-separated) narrows the result to the registry's 1–100 repositories. The registry goes to stdout, or with `--output` to a mode-`0600` file that is never a symlink or inside a symlinked directory and is replaced only with `--force`, atomically through a sibling temporary file. Any GitHub API or pagination failure, including an unparseable `Link` header, aborts without partial output, and the result passes the same validation the coordinator applies at start. Exit codes: `0` success, `1` runtime failure, `2` usage error.
- **Live showcase and reproducible local benchmarks in `README.md`:** a *See GROM in Action* section links to public GROM pull request reviews and issue triage runs on `onecraft-ai/grom`, and a *Reproducible Local Benchmarks* table lists every result of eight sequential single-pass `grom review-local` runs over this repository's history (verdict, tool calls, duration, token usage, unmeasured cost), including the run that missed a bug the live review caught and the two runs that ended without a review.
- **Roadmap and provider contribution guide:** `ROADMAP.md` states GROM's directional priorities (permissively licensed provider adapters, GitHub Enterprise Server and self-hosted deployment, richer verification and reproducible benchmarks) and its constitutional non-goals, with no dates or version promises. `docs/contributing-providers.md` documents what a new provider adapter touches, the invariants it must keep, and the checks its pull request must pass.

### Changed
- `grom init` and `deploy/reference/` set `credential: api_key` for both providers and lead `.env.example` with `OPENAI_API_KEY` and `ANTHROPIC_API_KEY`; subscription homes and the Claude gateway remain supported alternatives.
- Generated `compose.yaml` requires an explicit `GROM_IMAGE` and `.env.example` leaves it empty: set the pinned `ghcr.io/onecraft-ai/grom@sha256:<digest>` reference from the GitHub Release notes, or a local tag when built from source. Published images ship `LICENSE` and `NOTICE` under `/opt/grom/`, and `NOTICE` documents which images are distributed.
- **Separate forbidden-value lists:** provider control-plane containers forbid only GitHub/controller secrets, since provider keys and tokens are passed to them deliberately, while offline compute containers and tool arguments additionally forbid every provider key and token (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`).
- The Constitution and review invariants name the operator-invoked `grom review-local` as the single non-GitHub entry point for inference; every other run still starts from a genuine GitHub event or command.

### Fixed
- **Codex thread start under Docker's default seccomp profile:** the Codex provider control plane starts the app-server with `project_doc_max_bytes=0`. Codex CLI 0.156.1 otherwise reads `AGENTS.md` at thread start through its filesystem sandbox helper, whose bundled bubblewrap needs an unprivileged user namespace that the default profile denies to the capability-less container, so every Codex run ended before inference with `thread/start result must be an object`. The control-plane workspace is empty and GROM supplies instructions itself; container isolation is unchanged.

## [0.16.0] - 2026-12-01

First public open-source release of **GROM (GitHub Review & Operations Manager)** under the Apache-2.0 license.

### Highlights
- **Repo-wide agentic PR review:** Investigates the complete exact-head repository using read-only `repo_read`, `repo_search`, `repo_diff`, and air-gapped `repo_shell` tools (`--network none`, ephemeral writable tmpfs scratch, zero credentials) plus an adversarial completion challenge before finalizing `review.v5`.
- **Two-stage Issue triage & specification:** Runs typed `issue-analysis.v1` and, when `ready_for_specification`, an independent `issue-specification.v2` verified against exact-base code.
- **Trust separation & exact provenance:** Enforces strict separation between authoritative exact-base policy (`.grom/grom.yaml` + instruction manifest) and untrusted exact-head code, discussion, and tool outputs; validates evidence `content_digest`s and quarantines uncited policy findings.
- **Multi-pass review & round-over-round delta:** Supports `review.passes` (1–4) with deterministic mechanical union, `Round #N` tracking, *What changed since the previous run* deltas, automatic GROM thread resolution on proven fixes, and `shadow` (`COMMENT`) vs `enforce` (`APPROVE`/`REQUEST_CHANGES`) publication modes.
- **Provider-neutral engine routing:** First-class support for both **Codex** (`gpt-6.2-sol` default) and **Claude** (`claude-opus-5-5` default), weighted routing, sticky subjects, and zero-usage pre-inference failover. Neither provider is mandatory when the other is configured alone.
- **Durable SQLite coordinator:** Idempotent webhook admission, coalescing debouncer, lease-fenced GitHub publication outbox, restart recovery, and operator CLI (`init`, `serve`, `validate`, `explain-config`, `doctor`, `report`, `support-bundle`, `backup`, `restore`).

### Breaking / Clean-Slate OSS Changes
- **Clean-slate baseline (no automatic upgrade path from pre-OSS builds):** `0.16.0` is the first public open-source baseline. Earlier pre-OSS SQLite databases using the pre-release migration chain and legacy `.grom/grom.yaml` `version: 2` configurations are not migrated automatically—initialize a fresh SQLite database and use `version: 1` configs.
- Consolidated database schema into a clean `migrations/0001_initial.sql` baseline.
- Unified configuration schema to `schemas/grom-config.v1.schema.json` (`version: 1`; dropped legacy `v1`→`v2` migration shims and deprecated fields).
- Standardized report schema to `schemas/grom-report.v1.schema.json` (`grom-report.v1`).
- Replaced internal reference deployment with `deploy/reference/` and added self-contained multi-stage `docker/claude.Dockerfile`.
