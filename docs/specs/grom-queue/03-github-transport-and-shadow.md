# GitHub Transport, Shadow, and Speculative CI

## Reads and webhook wakeups

The queue shares the hosted GitHub App. With the instance queue enabled, each registered repository has its own runner. Initial lookup uses metadata read access. After resolving a registered repository and its default branch, its poller scopes installation credentials to that repository and requests read permissions for contents, pull requests, checks, statuses, and Actions. It rejects unexpected write grants.

`src/queue-github-poller.ts` caches conditional GET results by installation, scope, method, and URL. It reuses cached bodies on `304`, retries a cacheless `304` unconditionally, marks incomplete pages as partial coverage, and respects GitHub polling and rate-limit headers. A recorded pause survives a process restart.

The signed webhook receiver records queue deliveries by GitHub delivery ID. Delivery debounce and webhook silence can bring a read or reconciliation cycle forward. On unambiguous webhook wakes when the base SHA and exact-base policy are unchanged, the runner caches the latest complete open-PR snapshot and re-fetches only affected PRs and active batch members while keeping an independent full-poll schedule. Periodic full reconciliation includes recently closed PRs so missed events do not turn into evidence that work is absent. Live reads determine state even when webhooks arrive out of order.

When exact-base policy leaves a repository disabled, its runner stays dormant. It polls the default-branch head conditionally and reuses policy from the exact-base `.grom/grom.yaml` while the head is unchanged. A default-branch push wakes the runner to recheck policy. When policy enables participation, the runner performs a full reconciliation.

## Participation and feedback

Queue policy is resolved from the instance and the repository's `.grom/grom.yaml` at the live base SHA. The label opts a PR in, while `/grom queue` (or the `Re-queue` check-run action button on an evicted `singleton_failure_confirmed` run) binds to the head that received the command. An authorized remove or cancel overrides the label until re-enqueue. Status requests a fresh `grom/queue` Check Run sync when publication is enabled in canary or active. It leaves membership unchanged and posts no reply. In `canary` and `active` modes, rejected `/grom queue*` commands receive a `confused` reaction on the command comment (when a comment exists) and an explanatory PR comment; `dormant` and `shadow` queues perform zero GitHub writes.

GitHub provides check and approval provenance. Required candidate checks use the exact SHA and the name and App ID specified by branch policy. Readiness remains unknown when required evidence is incomplete; under non-strict branch policies without legacy protection or advanced review rules, an explicit `mergeable: null` while GitHub recomputes after a base advance still allows speculative planning (with local ORT proving mergeability and `QueueLander` vetoing `merge_conflict` / `github_merge_blocked` before landing). Canary and active block workflow changes with `workflow_permission_required` because the repository-scoped ref write token lacks workflow write permission.

## Speculation and landing

1. Shadow assembles local `B=1` and `B=3` scenarios. Disabled policy only observes.
2. Canary and active publish a candidate on an ephemeral `grom-queue/*` branch after verifying exact-base policy and member heads. Required CI must run on these refs and report success on the exact candidate SHA. Missing checks end the attempt without bisection. A failed multi-member attempt narrows to an ordered prefix. Canary can probe the suffix for an interaction. An infrastructure failure gets at most one retry per batch lineage.
3. Active first tries an eligible PR head that already contains the current base and passes its required checks. For either landing path, GROM verifies live target tip, members, approvals, required checks, and branch history policy. It records an intent and advances the ref through GraphQL `updateRefs` with `beforeOid`. A reported refusal or lost response is classified against the live target. When that read is unavailable, the receipt stays pending.
4. The ledger tracks ephemeral refs from before publication through verified cleanup. A failed deletion remains pending for a later writable cycle. When `queue.speculation.cancelSupersededRuns` is enabled on both instance and repository, cleanup also mints a repository-scoped `actions: write` token to cancel active Actions runs on superseded or cancelled `grom-queue/**` branches. Shadow and disabled policy can reconcile landing receipts through read-only credentials.

## Reports

`grom queue report --since <duration> [--json] [--repo <owner/name|id>]...` reads a single SQLite snapshot and produces a separate report for each selected repository. If the ledger has data for several repositories, at least one selector is required. The report's `[since, as_of)` window covers poll coverage, real ORT outcomes, workflow attempts, CI occupancy, and eligibility-to-landing latency. A verified batch landing provides a landing timestamp when the GitHub PR merge timestamp is absent. The observed `ci.speculative_ci_failure_rate` uses failed versus passed exact-candidate gate verdicts recorded in the window. Missing checks and infrastructure failures provide no verdict for that ratio. `ci.speculative_flakes` counts singleton failures whose confirmation candidate passed in the window, and `ci.speculative_confirmed_failures` counts pull requests evicted after the confirmation failed too.

The `shadow_bounded_v2` scenario estimates the difference between singleton CI and size-three grouping from eligible episodes, prior individual CI outcomes, prior simulated assembly outcomes, and explicit packing and bisection assumptions. These estimates are independent of the observed speculative CI rate.
