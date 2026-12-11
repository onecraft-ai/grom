# GROM Merge Queue Architecture

**Status** · Accepted

GROM hosts issue triage, specification, pull request review, and merge queue in one GitHub App and one `grom serve` process. The hosting model for Queue is the same as for Review and Triage. Every repository registered in `config/repositories.json` is eligible on its default branch. The instance configuration and the repository's `.grom/grom.yaml` at the exact base SHA must both set `queue.enabled: true`. The less permissive configured mode wins.

## Decision

- Use one shared `grom-queue.sqlite` WAL ledger per instance, with one writer lock and one migration stream. Keep the queue flight recorder and give each repository its own bare mirror. Signed webhooks wake the queue, while conditional GitHub reads and periodic full reconciliation establish live state.
- Keep ordering, lanes, and state transitions deterministic. Build candidate commits with Git ORT from exact base and member SHAs. Path lanes guide selection and failure attribution. Speculation is ordered per target branch. Canary can overlap CI for two [dependent candidates](grom-queue-lane-pipelining.md).
- Use three opt-in modes. Shadow assembles locally. Canary publishes ephemeral refs for required CI. Active can also land the exact tested commit or an already-green PR head on the current base. Disabled policy leaves observation running without assembly.
- Scope runner snapshots, entity lookups and updates, pending refs, and landing intents to the GitHub repository ID. Repositories can use the same PR numbers, branches, and commit SHAs independently.
- Keep target-branch writes in the coordinator. Before a landing it rechecks the base, member heads, approvals, required checks, and branch policy. The ledger records a durable intent before the exact-old-SHA compare-and-swap. Reconciliation resolves unknown outcomes against the live target.
- Land native GitHub stacks only through GitHub's atomic stack merge. A compare-and-swap of the trunk marks only the bottom of a stack merged and leaves the upper layers open, GitHub refuses to retarget a stacked pull request, and its asynchronous merge API is the only operation that merges a stack. A pull request's queue base is its stack's trunk when it belongs to a stack. The landing prefix runs from the lowest open member through the highest opted-in member, and every prefix member must be eligible on its own. Stacks never enter speculation: active mode lands each one as a unit in the fast-path phase, while shadow and canary report `stack_requires_active`. The same live verification and durable intent precede the submission, the exact top head guards it, and the target stays exclusive while GitHub executes it. Because the API takes no expected base, a landing on a moved tip is recorded as `landed_on_moved_base`.
- Keep operator diagnostics local. Report and replay use read-only snapshots, while plan inspects a local bare mirror. Operators can replay the shared ledger. Reports distinguish measured CI and landings from batching estimates.

## Consequences

Existing v0.19.0 ledgers open in place. The existing schema already stores repository identity for queue state and its supporting records, preserving event history, unresolved landing intents, and pending refs without a migration.

The queue shares the App identity and webhook receiver with the other workflows while keeping its state and failures separate. Canary and active require CI on `grom-queue/**` and repository-scoped authority to publish refs. Active also requires repository policy that permits GROM to advance the target through compare-and-swap. Stack landings use the same repository-scoped `contents: write` token. Their receipts persist through append-only migration `0008`. GROM never creates, links, retargets, or edits stacks or pull requests, and it trusts no prose dependency markers.

See the [queue specifications](../specs/grom-queue/README.md), [configuration reference](../configuration.md#merge-queue-participation), and [merge queue research corpus](../research/merge-queue-corpus.md).
