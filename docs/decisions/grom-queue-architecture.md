# GROM Merge Queue Architecture

**Status** · Accepted

GROM hosts issue triage, specification, pull request review, and merge queue in one GitHub App and one `grom serve` process. The queue handles the default branch of one configured repository per instance. It uses the instance configuration and the repository's exact-base `.grom/grom.yaml` to determine participation and mode.

## Decision

- Give the queue its own SQLite WAL ledger, writer lock, migration stream, flight recorder, and bare mirror. Signed webhooks wake the queue, while conditional GitHub reads and periodic full reconciliation establish live state.
- Keep ordering, lanes, and state transitions deterministic. Build candidate commits with Git ORT from exact base and member SHAs. Path lanes guide selection and failure attribution. One speculative batch at a time targets the live default branch tip.
- Use three opt-in modes. Shadow assembles locally. Canary publishes ephemeral refs for required CI. Active can also land the exact tested commit or an already-green PR head on the current base. Disabled policy leaves observation running without assembly.
- Keep target-branch writes in the coordinator. Before a landing it rechecks the base, member heads, approvals, required checks, and branch policy. The ledger records a durable intent before the exact-old-SHA compare-and-swap. Reconciliation resolves unknown outcomes against the live target.
- Keep operator diagnostics local. Report and replay use read-only snapshots, while plan inspects a local bare mirror. Reports distinguish measured CI and landings from batching estimates.

## Consequences

The queue shares the App identity and webhook receiver with the other workflows while keeping its state and failures separate. Canary and active require CI on `grom-queue/**` and repository-scoped authority to publish refs. Active also requires repository policy that permits GROM to advance the target through compare-and-swap.

See the [queue specifications](../specs/grom-queue/README.md), [configuration reference](../configuration.md#merge-queue-participation), and [merge queue research corpus](../research/merge-queue-corpus.md).
