# GROM Merge Queue Specifications

GROM Queue runs in `grom serve` with a runner for each registered repository and its default branch. It shares the GitHub App, webhook receiver, and exact-base repository configuration used by the rest of GROM. Its SQLite ledger, writer lock, flight recorder, and bare mirror are independent of the analysis workflows.

| Mode | Work | GitHub writes |
| --- | --- | --- |
| Disabled policy | Watch the base for policy changes and reconcile outstanding work | None |
| Shadow | Assemble local singleton and size-three scenarios | None |
| Canary | Publish exact speculative commits and evaluate required CI | Ephemeral refs, optional Check Runs, and `confused` reactions + PR comments on rejected commands |
| Active | Try an already-green head or native stack on the live base, then fall back to speculative CI | Canary writes and verified target-branch landing |

Each enabled cycle lists open PRs, then reads queue participants and their native stacks in detail. It keeps tracking pending work even when a PR disappears from the list.

The instance and repository both enable the queue. The safer of their modes wins. An unresolved landing receipt blocks new speculative work until the live target resolves it. On a downgrade the queue reconciles receipts, supersedes other open speculative batches, and defers ref cleanup until canary or active mode allows writes.

`src/serve.ts` hosts `queue-runtime.ts` and forwards verified webhook wakeups. `queue-runner.ts` reads live state and selects the mode runner. `queue-policy.ts`, `queue-lanes.ts`, and `queue-state-machine.ts` own deterministic decisions. The I/O modules own the GitHub transport, Git mirror, SQLite ledger, and logging. The CLI dispatches `grom queue report`, `replay --verify`, and `plan` through `src/queue-command.ts`.

1. [State machine and storage](01-state-machine-and-storage.md)
2. [Git ORT and lanes](02-git-ort-and-lanes.md)
3. [GitHub transport, shadow, and speculative CI](03-github-transport-and-shadow.md)
4. [Failure modes and test matrix](04-failure-modes-and-test-matrix.md)

See the [accepted ADR](../../decisions/grom-queue-architecture.md), [configuration reference](../../configuration.md#merge-queue-participation), and [research corpus](../../research/merge-queue-corpus.md).
