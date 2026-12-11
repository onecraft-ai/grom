# GROM Merge Queue Architecture

**Status** · Accepted

GROM hosts issue triage, specification, pull request review, and merge queue in one GitHub App and one `grom serve` process. The hosting model for Queue is the same as for Review and Triage. Every repository registered in `config/repositories.json` is eligible on its default branch. The instance configuration and the repository's `.grom/grom.yaml` at the exact base SHA must both set `queue.enabled: true`. The less permissive configured mode wins.

## Decision

- Use one shared `grom-queue.sqlite` WAL ledger per instance, with one writer lock and one migration stream. Keep the queue flight recorder and give each repository its own bare mirror. Signed webhooks wake the queue, while conditional GitHub reads and periodic full reconciliation establish live state.
- Keep ordering, lanes, and state transitions deterministic. Build candidate commits with Git ORT from exact base and member SHAs. Path lanes guide selection and failure attribution. Speculation is ordered per target branch. Canary can overlap CI for two [dependent candidates](grom-queue-lane-pipelining.md).
- Use three opt-in modes. Shadow assembles locally. Canary publishes ephemeral refs for required CI. Active can also land the exact tested commit or an already-green PR head on the current base. Disabled policy leaves observation running without assembly.
- Scope runner snapshots, entity lookups and updates, pending refs, and landing intents to the GitHub repository ID. Repositories can use the same PR numbers, branches, and commit SHAs independently.
- Keep target-branch writes in the coordinator. Before a landing it rechecks the base, member heads, approvals, required checks, and branch policy. The ledger records a durable intent before the exact-old-SHA compare-and-swap. Reconciliation resolves unknown outcomes against the live target.
- Land changes to `.github/workflows/` only when the instance and the repository both opt in with `queue.workflowChanges: isolated`, and only through the existing single-PR fast path at the PR's exact head (`workflow_isolated`). Such a PR is never batched and never published to `grom-queue/*`. Its one compare-and-swap uses a separate per-landing token with exactly `metadata: read`, `contents: write`, and `workflows: write`. The regular landing token never gets a workflow grant, and the App manifest does not request one. The merge API is not used: it cannot compare-and-swap the target tip that Constitution §8 requires. Because a landed batch would push the PR behind again, an isolated workflow PR can hold the target as a `workflow_barrier`. It must contain the current tip, meet every other landing precondition, and have a human write holder's approval of its exact head, and it must be waiting only for its required checks or its own fast path. While it holds, no speculative batch lands or starts and no other fast-path candidate lands. A refusal of its own fast path that proves the head cannot land on that tip releases it at once; unreadable or transient refusals do not. Each PR gets one `queue.speculation.maxWaitMs` window per target tip, opened by the first ledger-recorded cycle in which it held. Neither new heads nor restarts extend that window, and it reopens only after the tip moves or after twice the bound without holding. A workflow PR can therefore delay other landings on one tip by at most that window, and only while it can still land. Detection does not cover `.github/actions/`.
- Keep operator diagnostics local. Report and replay use read-only snapshots, while plan inspects a local bare mirror. Operators can replay the shared ledger. Reports distinguish measured CI and landings from batching estimates.

## Consequences

Existing v0.19.0 ledgers open in place. The existing schema already stores repository identity for queue state and its supporting records, preserving event history, unresolved landing intents, and pending refs without a migration.

The queue shares the App identity and webhook receiver with the other workflows while keeping its state and failures separate. Canary and active require CI on `grom-queue/**` and repository-scoped authority to publish refs. Active also requires repository policy that permits GROM to advance the target through compare-and-swap.

See the [queue specifications](../specs/grom-queue/README.md), [configuration reference](../configuration.md#merge-queue-participation), and [merge queue research corpus](../research/merge-queue-corpus.md).
