# Ordered speculation across queue lanes

**Status** · Accepted

## Context

Path lanes use changed files to group candidates and guide failure attribution. Disjoint paths
can still interact through imports, shared configuration, build tooling, or runtime contracts.
More importantly, every lane aimed at the same target branch shares one commit history.

[Constitution Principle 8](../../CONSTITUTION.md#principles) permits only active mode to land
through a coordinator-verified compare-and-swap. For example, suppose lanes A and B independently
test `A(T)` and `B(T)` against target tip `T`. Once `A(T)` lands, the compare-and-swap from `T`
for `B(T)` must fail. `B(T)` descends from `T` along a sibling history. Rebasing or merging it
on top would change both the tree under test and the candidate SHA, requiring fresh CI.

## Decision

Use an ordered chain for throughput on one target branch.

```text
T ── A ── AB
     CI   CI
```

Both canary and active modes can publish up to two speculative refs per repository and target. The usual lane and
batch policy picks A on the live tip T. From the remaining eligible PRs it picks B and assembles
AB with A's exact candidate as the first-parent base. Both refs can run CI concurrently. The
coordinator accepts AB's result only while A's required checks pass and the same base, members,
and order are still current. Retry and bisection attempts run serially so their CI can isolate
failures. A sealed batch stays in order if new candidates only extend its tail.

The assembly event records T as the observed target tip and separately records the predecessor
batch ID and exact candidate SHA. `parentBatchId` and `depth` describe retry and bisection lineage.
A failed, replaced, or reordered predecessor invalidates its dependent, and an external target
move invalidates the entire chain. Checks on a superseded SHA cannot advance the chain. A failure
of AB after a green A belongs to the combined candidate. B remains eligible for standalone
speculation on T under the ordinary policy.

Dependency invalidation is recorded in the ledger before cleanup. Pending ref records let the
next cycle delete refs by exact SHA after a restart or a failed deletion. Replay derives the
dependency from the assembly event and verifies the state transitions without consulting GitHub.

## Consequences

Canary provides cumulative CI evidence through ephemeral refs. Principle 8 reserves target
writes for active mode. Active pipelining lands in order: once A lands via compare-and-swap
from T to A's candidate SHA, the state machine promotes AB by updating its `baseSha` to A's
landed SHA and clearing its predecessor dependency. AB then settles on the following cycle
against the live target with a fresh authority check (`QueueLander`) and compare-and-swap from
A's SHA to AB's exact tested commit. Any `receipt_pending`, `landing`, or `testing` state on A
blocks AB from settling or landing; failed, cancelled, superseded, or externally moved targets
invalidate AB as before.
