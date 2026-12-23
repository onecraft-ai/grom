# Configuration Reference

GROM resolves configuration by merging three layers in order of authority:

1. **Built-in defaults** (`src/grom-config.ts`)
2. **Instance configuration** (`GROM_CONFIG_PATH`, owned by the self-hosting operator)
3. **Repository configuration** (`.grom/grom.yaml` read strictly from the **exact base SHA** of the PR or default branch for issues; for a GitHub stacked PR above the bottom layer, from the merge base of the stack trunk and the PR head)

## Four-Layer Limit Model

GROM separates built-in safety defaults from operator policy, repository policy, and hard platform boundaries:

1. **Safe built-in defaults** (`defaultGromConfig` in [`src/grom-config.ts`](../src/grom-config.ts)) — every run, container, quota, and queue setting starts with a conservative default so an unconfigured instance cannot exhaust host memory, disk, or provider spend.
2. **Operator sovereignty** — [`schemas/grom-config.v1.schema.json`](../schemas/grom-config.v1.schema.json) imposes no arbitrary `maximum` or `maxItems` ceilings on operator settings (`review.passes`, `admission.maxConcurrentRuns*`, `admission.maxModelAttempts`, `instructions.roots`, `sandbox.*`, `queue.*`). Operators can also opt out of quota and token ceilings explicitly by setting `"unlimited"` on `quota.unreadable.maxInvocationsPerInstance`, `quota.unreadable.maxInvocationsPerRepository`, `review.budgets.maxWeightedTokens`, and `triage.budgets.deep.maxWeightedTokens`.
3. **Strict instance-vs-repository trust boundaries** — instance and repository limits are enforced separately (`quota.unreadable.maxInvocationsPerInstance` vs `maxInvocationsPerRepository`, `admission.maxConcurrentRuns` vs `maxConcurrentRunsPerRepository`). Repository configuration can only narrow limits (for example `min(instance, repository)` on `queue.lanes.depth`, `review.passes`, `review.budgets.*`, and `triage.budgets.deep.*`), cannot widen a finite instance limit to `"unlimited"`, and cannot override instance-only settings such as `sandbox.*`.
4. **Real platform and protocol boundaries only** — schema and runtime caps exist only where an external platform or protocol imposes a hard limit:
   - **Node.js 32-bit signed timer limit:** `2147483647` ms on timer fields (`review.budgets.timeoutMs`, `triage.budgets.deep.timeoutMs`, `admission.*DebounceMs`, `admission.manualSettleMs`, `admission.maxRetryBackoffMs`).
   - **GitHub platform limits:** `65,536`-character comment bodies, `25 MiB` default webhook payload size (`GROM_WEBHOOK_MAX_BODY_BYTES`), and `500` `repository_ids` per installation token scoping request.
   - **POSIX `PATH_MAX`:** `4096` bytes per entry in `instructions.roots`.

## Precedence & Security Rules

Repository config **can only narrow** operator limits—it can never expand compute, grant actor privileges, change model IDs/effort, or re-enable a disabled provider or workflow.

| Setting | Default | Repository Override Rule |
| --- | --- | --- |
| `engine.routing.mode` | `fixed` | Can narrow `weighted` → `fixed`; cannot expand `fixed` → `weighted` |
| `engine.routing.provider` | `codex` | Cannot override `fixed` instance provider |
| `engine.routing.weights` | `{ codex: 100, claude: 0 }` | `min(instance, repository)` per provider |
| `engine.routing.sticky.*` | `enabled: true`, `rebindWhenUnavailable: true` | Repository can disable (`false`), never re-enable |
| `engine.fallback.enabled` | `false` | Repository can disable (`false`), never enable |
| `engine.providers.*.enabled` | `codex: true`, `claude: false` | Repository can disable (`false`), never enable |
| `engine.providers.*.models/effort` | `gpt-6.2-sol` / `claude-opus-5-6`, `high` | Instance-only (cannot be overridden by repository) |
| `engine.providers.codex.credential` | `api_key` when omitted (see [`compliance.md`](compliance.md)) | Instance-only (`api_key` or `subscription`); a different repository value is rejected |
| `engine.providers.claude.credential` | `api_key` when omitted (see [`compliance.md`](compliance.md)) | Instance-only (`api_key`, `subscription`, or `gateway`); a different repository value is rejected |
| `engine.providers.claude.runtime` | `agent_sdk` | Instance-only (`agent_sdk` or `messages_api`); a different repository value is rejected |
| `output.language` | `en` | `en`, `ru`, or `auto` (per-subject Cyrillic/Latin detection) |
| `output.visualStyle` | `expressive` | `plain`, `restrained`, or `expressive` |
| `output.acknowledgementReaction` | `eyes` | Instance or repository can set `none` |
| `review.enabled` / `triage.enabled` | `true` | Either side setting `false` disables the workflow |
| `review.publicationMode` | `shadow` | `shadow` (`COMMENT`) or `enforce` (`APPROVE` / `REQUEST_CHANGES`) |
| `review.failureCheckConclusion` | `neutral` | Instance-only (`neutral`, `failure`, `action_required`) |
| `review.sections.*` | `status: true`, `context: true`, `delta: true` | Either side setting `false` hides the section |
| `review.passes` | `1` | `min(instance, repository)` |
| `review.budgets.*` | `1800000ms`, `1000000` tokens, `262144` B | `min(instance, repository)`; `maxWeightedTokens` accepts `"unlimited"` (repository cannot widen a finite instance limit) |
| `triage.budgets.deep.*` | `1800000ms`, `512000` tokens, `131072` B | `min(instance, repository)`; `maxWeightedTokens` accepts `"unlimited"` (repository cannot widen a finite instance limit) |
| `instructions.roots` | `[]` | Union of instance and repository lists (entries up to `4096` bytes) |
| `admission.debounceMs` / `*DebounceMs` | `30000ms` review, `15000ms` triage | `max(instance, repository)` |
| `admission.maxConcurrentRuns*` | `2` instance, `2` per repo | `min(instance, repository)` (`>= 1`) |
| `admission.maxModelAttempts` | `1` | `min(instance, repository)` (`>= 1`) |
| `admission.commandActors` | `[]` | Instance-only (`login[bot]#id`) |
| `admission.filters` | `[]` | Concatenation of instance + repository filters |
| `quota.unreadable.*` | `86400000ms`, `12` repo / `12` instance | Window `max`, caps `min`; caps accept `"unlimited"` (repository cannot widen a finite instance limit) |
| `sandbox.*` | `512 MiB` RAM, `1` CPU, `512` PIDs, `64 MiB` tmpfs, `320 MiB` workspace, `64 MiB` stdout | Instance-only (a different repository value is rejected) |
| `queue.enabled` | `false` | Enabled only when **both** instance and repository set `true` |
| `queue.mode` | `shadow` | The safer mode wins (`shadow` < `canary` < `active`). An omission on either side resolves to `shadow`. |
| `queue.optIn.commands` | `true` | Either side setting `false` disables `/grom queue` command opt-in |
| `queue.optIn.label` | `queue` | Repository value replaces the instance value (1–100 characters) |
| `queue.batch.minSize` / `maxSize` | `1` / `3` | `max(instance, repository)` / `min(instance, repository)`; a resolved `minSize` above `maxSize` is rejected |
| `queue.batch.minWaitSeconds` | `0` | `max(instance, repository)`; `0` or an omission places no ceiling from that side |
| `queue.batch.maxBypass` | `3` | `min(instance, repository)`; maximum bypasses before a PR is pinned at the front |
| `queue.batch.agingStepMs` | `60000` | Repository value replaces the instance value; age interval per priority step |
| `queue.lanes.depth` | `2` | `min(instance, repository)` |
| `queue.lanes.barrierGlobs` | `[]` | Union of instance and repository lists |
| `queue.lanes.includeDefaultBarriers` | `true` | Repository value replaces the instance value; `false` disables built-in lockfile, barrier directory, and default glob barriers |
| `queue.checkRun.enabled` | `false` | `true` only when **both** instance and repository set `true`; publication additionally requires `canary` or `active` mode |
| `queue.speculation.confirmFailedSingleton` | `false` | `true` only when **both** instance and repository set `true`; a failed single-PR batch is tested once more on a fresh commit before the PR is removed |
| `queue.speculation.cancelSupersededRuns` | `false` | `true` only when **both** instance and repository set `true`; lazily mints a repository-scoped `actions: write` token to cancel active GitHub Actions runs on superseded or cancelled `grom-queue/**` branches |
| `queue.speculation.detectRunnerShutdown` | `false` | `true` only when **both** instance and repository set `true`; lazily mints a repository-scoped `actions: read` token to fetch failed GitHub Actions job logs via a single-hop allowlisted HTTPS redirect (`pipelines*.actions.githubusercontent.com`, `productionresultssa*.blob.core.windows.net`, `objects.githubusercontent.com`, `github-production-run-log-*.s3.amazonaws.com`) and treats pure runner-shutdown failures as a retryable `infra_failure` (recorded in the ledger as `cancelled` for rollback compatibility); one 5 s budget covers every inspected log, fetched one at a time in a fixed order (see [runner shutdowns](#runner-shutdowns)) |
| `queue.speculation.maxWaitMs` | `3600000` | `min(instance, repository)`; maximum CI wait for a speculative batch, and the bound of a [workflow barrier](#workflow-changes) |
| `queue.speculation.missingCheckWaitMs` | `600000` | `min(instance, repository)`; wait before unreported required checks are treated as missing |
| `queue.speculation.siblingTransitionGraceMs` | `120000` | `min(instance, repository)`; grace period after a sibling check completes, and the wait for CI to rerun a batch whose [runner was shut down](#runner-shutdowns) |
| `queue.speculation.speculativeAttempts` | `3` | `min(instance, repository)`; maximum speculative batch attempts for the same composition |
| `queue.landing.fastPathAttempts` | `3` | `min(instance, repository)`; maximum fast-path landing attempts for the same candidate |
| `queue.workflowChanges` | `block` | `isolated` only when **both** instance and repository set `isolated`; see [workflow changes](#workflow-changes) |
| `queue.poller.maxPages` | `100` | Repository value replaces the instance value; `0` disables the GitHub pagination page limit |
| `queue.advisor.enabled` | `false` | `true` only when **both** instance and repository set `true`; schedules a non-blocking, read-only AI log diagnosis when a PR reaches `singleton_failure_confirmed` |
| `queue.advisor.publish` | `false` | `true` only when **both** instance and repository set `true`; renders the coordinator-validated `Failure diagnosis` section inside the `grom/queue` Check Run summary |
| `queue.advisor.model` | `"claude-haiku-4-5"` | Model identifier for queue failure diagnosis (instance setting takes precedence) |
| `queue.advisor.timeoutMs` | `90000` | `min(instance, repository)`; maximum duration in milliseconds for a single diagnosis run |
| `queue.advisor.maxConcurrent` | `1` | `min(instance, repository)`; maximum concurrent diagnosis runs across the queue runtime |
| `queue.advisor.maxPerDay` | `30` | `min(instance, repository)`; maximum diagnosis runs started in a rolling 24-hour window |

An omitted `credential` resolves to the built-in `api_key` default for both providers, the same value that `grom init` and `deploy/reference/grom.example.yaml` write. `subscription`, and for Claude `gateway`, apply only when the instance configuration sets `credential: subscription` or `credential: gateway` explicitly; an instance upgraded from `0.17.0` or earlier that relied on the omitted value for `subscription` must add it (see [Upgrading from `0.17.0` or Earlier](self-hosting.md#upgrading-from-0170-or-earlier-credential-default-change)). Because a repository value that differs from the instance value is rejected, a repository `.grom/grom.yaml` should leave `credential` to the instance configuration. For a shared GitHub App deployment (`grom serve`), use `api_key` or, for Claude, an operator-controlled Anthropic-compatible `gateway`; read [`compliance.md`](compliance.md) before configuring `subscription`. The API key itself (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`) comes from the coordinator environment, never from YAML. `quota.unreadable.*` limits apply to Claude in every mode and to Codex in `api_key` mode. See [`providers.md`](providers.md) for each mode's environment variables.

`engine.providers.claude.runtime` selects how the Claude provider runs: `agent_sdk` (the default when omitted) uses `@anthropic-ai/claude-agent-sdk` in the locally built `grom-claude` image, and `messages_api` uses the Apache-2.0 `@anthropic-ai/sdk` Messages API in the published `ghcr.io/onecraft-ai/grom-claude-messages` image. `GROM_CLAUDE_IMAGE` must point to the image of the configured runtime. `messages_api` supports only `credential: api_key` and `credential: gateway`; a configuration that combines it with `credential: subscription` is rejected when it is loaded. Like `credential`, `runtime` belongs to the instance configuration, and a repository `.grom/grom.yaml` should leave it out. See [`providers.md`](providers.md) for the differences between the runtimes.

## Analysis Container Resources (`sandbox`)

The `sandbox` block controls the resource limits of ephemeral provider and compute analysis containers. Every field is instance-only (a repository `.grom/grom.yaml` cannot override it) and has no arbitrary upper cap:

| Field | Default | Minimum | Description |
| --- | --- | --- | --- |
| `sandbox.memoryBytes` | `536870912` (512 MiB) | `134217728` (128 MiB) | Container memory cgroup limit in bytes |
| `sandbox.cpus` | `1` | `> 0` | CPU quota for the analysis container |
| `sandbox.pidsLimit` | `512` | `1` | Maximum process/thread count inside the container |
| `sandbox.tmpBytes` | `67108864` (64 MiB) | `1048576` (1 MiB) | Size of the `/tmp` tmpfs mount in bytes |
| `sandbox.workspaceBytes` | `335544320` (320 MiB) | `1048576` (1 MiB) | Size of the workspace tmpfs mount in bytes |
| `sandbox.maxStdoutBufferBytes` | `67108864` (64 MiB) | `4096` (4 KiB) | Maximum stdout buffer collected from the container |

Both tmpfs mounts (`tmpBytes` and `workspaceBytes`) are charged against the container's memory cgroup, so configuration validation enforces `sandbox.workspaceBytes + sandbox.tmpBytes + 134217728 <= sandbox.memoryBytes` (reserving a 128 MiB process floor).

## Operational Environment Variables

| Variable | Default | Constraints | Effect |
| --- | --- | --- | --- |
| `GROM_WEBHOOK_MAX_BODY_BYTES` | `26214400` (25 MiB) | Positive integer (`>= 1`) | Maximum accepted GitHub webhook HTTP request body in bytes |
| `GROM_LOG_MAX_FILE_MIB` | `32` | Integer `>= 1`, uncapped | Maximum size of a single rotated JSONL log file in MiB |
| `GROM_LOG_MAX_FILES` | `16` | Integer `>= 2`, uncapped | Maximum number of rotated JSONL log files retained |
| `GROM_LOG_MAX_TOTAL_MIB` | `512` | Integer `>= 2` and `>= 2 * GROM_LOG_MAX_FILE_MIB`, uncapped | Maximum combined size of retained JSONL log files in MiB |

The `GROM_LOG_MAX_*` rotation settings apply both to the coordinator log (`<GROM_HOST_STATE_PATH>/logs/grom.jsonl`) and to the queue flight recorder (`<GROM_HOST_STATE_PATH>/queue/logs/grom-queue.jsonl`).

## Repository `.grom/grom.yaml` Examples

### Minimal Enablement & `enforce` Mode

```yaml
version: 1

review:
  publicationMode: enforce

instructions:
  roots:
    - ARCHITECTURE.md
    - docs/security-policy.md
```

### Disable Only Issue Triage or Only PR Review

```yaml
version: 1

triage:
  enabled: false # Keep PR review enabled while disabling issue triage
```

### Custom Admission Filters (Skip Dependabot or WIP Drafts)

```yaml
version: 1

admission:
  filters:
    - id: skip-bots
      reason: Automated dependency bumps are reviewed separately
      authorTypes: ["Bot"]
      headRefs: ["dependabot/**"]
```

### Merge Queue Participation

Set `queue.enabled: true` in the instance configuration to host queues for repositories in `repositories.json`. Each repository participates only when its `.grom/grom.yaml` at the exact default-branch head also sets `queue.enabled: true`. The less permissive configured mode wins independently for each repository.

During migration, set both deprecated variables `GROM_QUEUE_REPO_OWNER` and `GROM_QUEUE_REPO_NAME` to restrict the hosted queue to one repository. When the instance queue is enabled, `grom serve` logs `queue.config_deprecated` if either variable is present. Remove both after following the [migration steps](self-hosting.md#migrating-from-the-single-repository-filter).

To allow batches larger than three, raise `queue.batch.maxSize` in the instance configuration. A repository can accept that maximum by omitting the setting or set a lower maximum.

```yaml
version: 1

queue:
  enabled: true # The instance configuration must also set queue.enabled: true
  mode: shadow # Use canary for ephemeral CI or active for landing when supported
  optIn:
    commands: true # Accept /grom queue from collaborators with write, maintain, or admin
    label: merge-queue # A pull request carrying this label opts in
  batch:
    minSize: 1
    maxSize: 3
    minWaitSeconds: 0 # With minSize above 1, start a smaller batch after this many seconds
  lanes:
    depth: 2
    barrierGlobs: ["package-lock.json", "migrations/**"]
  checkRun:
    enabled: true # Needs the instance to agree and canary or active mode
  speculation:
    confirmFailedSingleton: true # Needs the instance to agree; spends one extra CI run per failure
  workflowChanges: block # isolated lands .github/workflows/ changes alone; needs the instance to agree
```

With the instance queue enabled, a registered repository whose exact-base policy leaves the queue disabled stays dormant. Regular polling checks the default-branch head conditionally. On `304 Not Modified`, GROM reuses the cached head and its `.grom/grom.yaml` policy. A push to the default branch wakes the runner to resolve policy at the live head. The runner skips PR and CI polling while dormant.

`shadow` observes the base, PRs, and CI and assembles local `B=1` and `B=3` scenarios. Dormant and shadow queues perform zero GitHub writes. `canary` tests candidate commits on ephemeral `grom-queue/*` branches and reports the result. `active` can also land verified candidates. New speculative batches wait until the leading lane has at least `minSize` eligible PRs before the next global barrier and select at most `maxSize`. A global barrier can only form a singleton, so a minimum above one prevents a speculative batch while the barrier leads. `queue.batch.minWaitSeconds` bounds that wait: once the leading PR has been eligible on its current head for that many seconds, the available smaller batch starts, including a barrier singleton. A batch that reaches `minSize` starts at once. The deadline derives from the eligibility time recorded in the queue ledger, so a restart or unrelated webhook activity neither resets nor extends it, and the runner wakes at the deadline instead of waiting for the next poll. The default `0` keeps the wait unbounded. The active single-PR fast path and diagnostic CI probes can run below the minimum. The fixed shadow scenarios use their own sizes.

The repository must run its required checks on the ephemeral branches. Each required check must complete successfully on the exact candidate SHA with the name and GitHub App ID pinned by the target branch ruleset. A required check that never reports ends the attempt without bisection.

#### Runner shutdowns

With `queue.speculation.detectRunnerShutdown`, a failed batch whose failure came only from a preempted or stopped runner (the job log shows `##[error]The runner has received a shutdown signal`) ends as `infra_failure` and is retried on a fresh commit instead of being bisected or blamed on a member. Every failed required check must pass one of two tests:

- Its own log shows the shutdown line. Other failed jobs do not matter then, so a non-required job that is allowed to fail does not cancel the retry.
- It is an aggregator: a job that started only after every other failed job of its check suite (the same workflow run) had completed, as a job with `needs:` does, and whose only error lines are the runner's generic `Process completed with exit code N.`. Then those other failed jobs, including cancelled ones, explain it: there must be at least one, and every one must show the shutdown line. A job that ran alongside them, such as a real test failure, is not an aggregator even though its log looks the same, and a check run without the start or completion times keeps the batch `failed`. An aggregator that prints its own error, such as a list of failed jobs, keeps the batch `failed` too.

The failed required checks' logs are fetched first, then, only for aggregators, the other failed jobs of their suite in check-run order. The first log that cannot be read, does not match, or would exceed the shared 5 s budget keeps the batch `failed`, and the cycle detail records why in `runnerShutdownSkip`: the log fetch result (such as `timeout` or `forbidden`), `not_matched`, or `sibling_incomplete` when another job of an aggregator's suite has not completed yet.

CI may rerun a preempted job by itself, and such a rerun starts only seconds after the workflow run ends. A batch recognized as a runner shutdown therefore stays `pending` for `queue.speculation.siblingTransitionGraceMs` after its failed required checks completed, within `queue.speculation.maxWaitMs`; the cycle detail names the deadline in `suiteRerunWait`. The logs are not read again meanwhile. A rerun that starts by then is waited for, and its result settles the batch. The same grace runs from the last cycle that saw the rerun active, so one unreadable answer does not end the wait as long as the grace is longer than the queue poll interval. Without a rerun, the batch is retried on a fresh commit. A genuine failure is settled at once. The wait is counted from the required checks, so it covers the rerun only when they finish last in their workflow run, as an aggregator does.

Only a standalone batch gets the single `infra_failure` retry. A speculative batch stacked on top of it is superseded with `predecessor_invalidated` as soon as its predecessor finishes in any state other than `passed`, including the cancelled attempt that is retried, so one preemption appears in the ledger as two batches.

When a hosted repository downgrades to shadow or disables the queue, GROM reconciles pending landing receipts against the live target and records any resolved outcome. Other open speculative batches are superseded locally. GROM defers ref cleanup until canary or active mode is available again. A missing repository node ID falls back to local shadow assembly and records `queueModeDegraded: runner_unavailable`.

Push-triggered workflows on `grom-queue/*` run candidate code. Keep secrets out of these workflows and use `permissions: read-all` for their GitHub Actions token. Publishing canary refs requires the GitHub App's `contents: write` permission.

#### Workflow changes

GitHub refuses a ref update that brings in changes under `.github/workflows/` unless the token has the `workflows` permission. The queue's landing and ephemeral-ref token never has it. With the default `queue.workflowChanges: block`, canary and active mode block such PRs with `workflow_permission_required`; land them through the repository's normal human merge process.

With `queue.workflowChanges: isolated` set in **both** the instance configuration and the repository's exact-base `.grom/grom.yaml`, active mode lands such a PR through the queue, alone:

- When the PR already contains the current target tip, it lands on the single-PR fast path at its own exact head, without speculative CI.
- When a local-repo PR is behind the target tip (and the branch allows merge commits without required linear history, strict required checks, legacy protection, or advanced review rules), GROM automatically assembles an isolated singleton speculative candidate on `grom-queue/workflow_isolated/*` after verifying live approvals and opt-in, runs required CI on it while holding other landings/batches, and lands the tested commit via compare-and-swap. It is never batched or pipelined with other PRs, and fork workflow PRs behind base remain blocked with `behind_base`.
- Ephemeral ref publication, optional cleanup fallback, and compare-and-swap landing each mint a fresh per-operation repository-scoped token with `metadata: read`, `contents: write`, and `workflows: write` (never cached or reused); standard batches and landings never receive `workflows: write`.
- Such a PR can hold the target as a barrier while it waits only for its required checks (pending, not failed) or for its own fast path. To hold, it must contain the current target tip and meet every other landing precondition: it is opted in, GitHub reports it mergeable, and the target branch's approval rule (the same one the landing enforces) is satisfied on its exact head. A label alone therefore never holds the target, and on a branch that requires no reviews no human approval is needed. On a branch with classic protection or an advanced pull request review rule (code-owner review, last-push approval, required review-thread resolution, or required reviewers), GROM reads approvals only once the PR is `clean`, so approvals read as unreadable while checks are pending and the barrier does not engage there. While it holds, active mode lands no speculative batch: a green batch waits in `passed`. It also starts no new batch and lands no other fast-path candidate, but it keeps observing CI. Otherwise batch landings on a busy target would keep pushing the PR behind the base.
- The hold ends when the PR lands, its checks fail or it is otherwise blocked, it falls behind, or its window closes. It also ends at once when its own fast path is refused in a way that proves the head cannot land on this tip: a missing approval, a merge conflict, a moved head, a failed required check, a head behind the tip, exhausted attempts, or a branch policy that forbids the landing. An unreadable or transient refusal keeps the hold, which the window still bounds. This covers unreadable approvals or ancestry, an unavailable workflow token, and pending mergeability. The same goes for admission. The first hold on a tip needs readable, positive facts. After that, a PR that held on this tip keeps holding with the same head while a cycle cannot read its approvals, reviewer permissions, checks, or mergeability, and only a definite negative releases it. Such entries are marked `unreadable` in the cycle detail. An unbroken hold is one that held in the latest cycle that evaluated the barrier on this tip. It also survives a cycle whose candidates cannot be prepared, for example when the mirror is unavailable. A closed, retargeted, or unlabeled PR is a definite negative. Once released, a PR needs readable, positive facts to hold on that tip again. After a restart, only exhausted attempts are remembered, so another refusal can hold again until the fast path refuses it once more.
- Each PR gets one window of `queue.speculation.maxWaitMs` (default one hour) per target tip. The window opens at the first poll cycle in which the PR held the barrier on that tip, as recorded in the queue ledger. Neither new heads of the same PR nor a restart extend it, and the runner wakes when it closes. A new window opens only when the target tip moves, or once the PR has held nothing on that tip for twice the bound.
- Held pull requests show `workflow_barrier` on their `grom/queue` Check Run. The poll cycle detail lists `workflowBarrier` with the target tip, each held head and the time its window closes, expired windows, and released members with the refusal reason.
- The outbox payload, the `queue.landing` log event (`landingPath`, `exactHead`), and the landed `grom/queue` Check Run name the path `workflow_isolated` together with the landed head. This includes a landing whose lost response is resolved later by reconciliation.
- A native stack whose landing prefix changes `.github/workflows/` lands the same way through GitHub's atomic stack merge (see stacks below). It is planned on the `workflow_isolated` path, and its `merge-async` submission and bounded wait use the fresh workflow token under the same rules. Under `block` its members are blocked with `workflow_permission_required`. A stack never holds the barrier, and no stack lands while one holds. For a stack, the `queue.landing` log names the guarded top head as `exactHead` and GitHub's merge commit as `landedSha`. Its landed Check Runs keep the base fact (`landed_on_moved_base` or `landing_base_unverified`) as the reason and name the `workflow_isolated` path on a separate line.

Canary mode keeps blocking workflow changes, and shadow mode is unchanged. Detection covers `.github/workflows/` only; changes under `.github/actions/` are treated like any other path. The GitHub App needs the optional `workflows: write` installation permission, which the default App manifest does not request. Grant it on the App and accept it on the installation; when the instance sets `isolated`, `grom doctor` fails until the installation grants it.

| Hosted queue environment variable | Default | Effect |
| --- | --- | --- |
| `GROM_QUEUE_POLL_INTERVAL_SECONDS` | `60` | Interval for periodic GitHub reads, subject to GitHub's poll interval and jitter |
| `GROM_QUEUE_RECONCILE_INTERVAL_SECONDS` | `600` | Branch policy refresh interval and startup lookback for landed check publications |
| `GROM_QUEUE_WEBHOOK_DEBOUNCE_SECONDS` | `5` | Quiet period before a webhook-triggered read |
| `GROM_QUEUE_WEBHOOK_MAX_DEBOUNCE_SECONDS` | `30` | Upper debounce bound during bursts, at least the quiet period |
| `GROM_QUEUE_WEBHOOK_GAP_SECONDS` | `900` | Webhook silence threshold for requesting reconciliation |
| `GROM_QUEUE_MIRROR_DIR` | `<GROM_HOST_STATE_PATH>/queue/mirrors` | Absolute directory for bare mirrors, outside review snapshots |

Timer settings take positive whole seconds within the runtime timer range.

See [Queue CLI Commands](../README.md#queue-cli-commands) for report and replay syntax and repository selection.

A pull request joins the queue when it carries the `queue.optIn.label` label or when an authorized actor comments `/grom queue`. The comment must consist of exactly one supported command line; surrounding whitespace is ignored, while any other text makes the comment an ordinary comment:

| Command | Effect |
| --- | --- |
| `/grom queue` / `/grom queue <sha>` | Opt the pull request in at the head SHA it had when the command was posted (or explicitly bind to the 40-hex commit SHA `<sha>`) |
| `/grom queue remove` / `/grom queue cancel` | Opt the pull request out; this overrides the label until a new `/grom queue` |
| `/grom queue status` | Request a fresh `grom/queue` Check Run sync when publication is enabled in canary or active mode. Normal publication rules still apply. The command leaves membership unchanged and posts no reply. |

To queue a native GitHub stack (for example one created with `gh stack`), opt in its top pull request with the label or `/grom queue`. In `active` mode the queue then lands that pull request together with every open pull request below it, through GitHub's atomic stack merge. Lower pull requests need no opt-in of their own. An explicit `/grom queue remove` or `/grom queue cancel` on any member of the prefix blocks the stack with `opted_out` until that member is re-queued with `/grom queue`, and the landing re-checks this live. Each member must also be eligible on its own: open, not a draft, mergeable, approved under the target branch's review policy, and green on its own head. The lowest open pull request must be based on the target branch. The top must contain the current target tip, so rebase the stack (`gh stack rebase`) when the target moves. The prefix lands or waits as one unit, and each member's `grom/queue` check run shows its stack position, the landing prefix, and the member that blocks it. Stacks are never batched with other pull requests, and `shadow` and `canary` report them as `stack_requires_active`. A stack that changes `.github/workflows/` follows [`queue.workflowChanges`](#workflow-changes): `block` refuses it with `workflow_permission_required`, and `isolated` lands it through the same stack merge with the workflow landing token. While a workflow barrier holds, no stack lands. GitHub's stack merge cannot compare-and-swap the target tip; a stack it merges onto a newer tip lands with `landed_on_moved_base` on its check runs. The queue never creates, retargets, or edits stacks.

A `/grom queue` command is bound to the head SHA it was posted for: after a new push, the command no longer opts the pull request in (`stale_head_sha`) and must be repeated. Bare `/grom queue` accepts a `pull_request.synchronize` within 5 seconds when sent by the same actor to the same head, while `/grom queue <sha>` (40-hex commit SHA) binds explicitly without the 5-second clock margin. Human actors need `write`, `maintain`, or `admin` repository permission; bot actors must be listed in the instance `admission.commandActors` and pass the same live identity check as review commands. In `canary` and `active` modes, rejected `/grom queue*` commands receive a `confused` reaction on the command comment and an explanatory PR comment (falling back to updating an existing `grom/queue` check run summary if comment/reaction writes fail); `dormant` and `shadow` queues perform zero GitHub writes.

With `queue.speculation.confirmFailedSingleton` enabled, a single-PR speculative batch whose required check reports a failure is not blamed at once. GROM assembles one fresh commit of the same tree on a new ephemeral branch, so CI runs from scratch on a new candidate SHA; it never calls the GitHub Actions rerun API. The outcome is final either way:

- **Passes:** the first failure is recorded as a flake (`batch_flake_confirmed` in the ledger, `flake_confirmed` on the `grom/queue` check run, and `ci.speculative_flakes` in `grom queue report`). In `active` mode the confirmed commit itself lands.
- **Fails again:** the pull request is evicted with `singleton_failure_confirmed` and counted in `ci.speculative_confirmed_failures`. The eviction belongs to the head SHA, so a base advance does not re-admit it. It re-enters on a new head SHA or, with `queue.optIn.commands` enabled, on a new `/grom queue` comment or `Re-queue` check-run action button click written after the eviction.

Only a reported failure is confirmed. A required check that never reports and an infrastructure conclusion (`cancelled`, `timed_out`, `startup_failure`, `stale`) keep their own bounded handling and never evict. Batches of two or three PRs are bisected as before; the confirmation applies to the singletons that bisection isolates.

The `grom/queue` check run is published only when `queue.enabled` is `true`, `queue.mode` resolves to `canary` or `active`, and `queue.checkRun.enabled` resolves to `true`. When published, there is one logical `grom/queue` check run per pull request head SHA (`queued`, `testing`, `landed`, `evicted`, or `blocked`), updated in place while active; if a `completed` run re-enters `queued` or `testing` on the same head SHA, GROM creates a fresh `grom/queue` check run via `POST` and tracks the latest owned run by numeric ID. GROM only updates check runs created by its own GitHub App, verifies the repository ID before every write, and uses the `checks: write` installation permission only.

## Publication Mode & GitHub Check Conclusion Matrix

| Finding State / Run Outcome | `publicationMode: shadow` (default) | `publicationMode: enforce` | Check `grom/review` Conclusion |
| --- | --- | --- | --- |
| `CLEAN` (0 findings) | `COMMENT` | `APPROVE` | `success` |
| `NO_BLOCKERS` (informational only) | `COMMENT` | `APPROVE` | `success` |
| `CHANGES_SUGGESTED` (suggested fixes) | `COMMENT` | `APPROVE` | `neutral` |
| `CHANGES_REQUIRED` (required fixes) | `COMMENT` | `REQUEST_CHANGES` | `action_required` |
| `INSUFFICIENT_EVIDENCE` | `COMMENT` | `REQUEST_CHANGES` | `failure` |
| Technical failure / degraded | Status comment | Status comment | `failureCheckConclusion` (default `neutral`) |

When using `enforce` mode, enable GitHub's `dismiss_stale_reviews_on_push` branch ruleset setting and require `grom/review` so outdated approvals never linger after new commits.

## Authoritative Instruction Manifest

In addition to `instructions.roots`, GROM automatically loads the following exact-base files if present:
- Root `AGENTS.md`, `CLAUDE.md`, `README.md`, `CONTRIBUTING.md`
- Any scoped nested `AGENTS.md` along directories touched by changed files in the PR

All instruction paths must resolve inside the exact-base snapshot; URLs and `..` path traversal are rejected.

## Schema Compatibility Policy

- Configuration files are validated strictly against [`schemas/grom-config.v1.schema.json`](../schemas/grom-config.v1.schema.json) (`additionalProperties: false`).
- Adding an optional key happens only in a new release; **never** add new config keys to `.grom/grom.yaml` before upgrading the coordinator image, or startup `validate` / exact-base parsing will reject the unknown key.
- Breaking changes increment `version` and introduce a new schema file (`grom-config.v<N>.schema.json`).
