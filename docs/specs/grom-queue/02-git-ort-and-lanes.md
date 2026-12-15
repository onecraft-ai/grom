# Git ORT and Lanes

## Bare mirror

`src/queue-git-mirror.ts` keys bare mirrors by GitHub repository ID under `<GROM_HOST_STATE_PATH>/queue/mirrors` or `GROM_QUEUE_MIRROR_DIR`. The mirror pins Git settings including disabled automatic GC and hooks, a fixed rename limit, and no custom merge drivers. Candidate preparation skips the fetch when there are no queued candidates, landable stacks, or pending workflow changes to inspect. Otherwise it fetches exact observed base and head SHAs into isolated refs, verifies their identities, and reports unavailable revisions as stale input. Temporary credentials are removed after the Git operation and swept on startup.

## Candidate assembly

For each ordered member, GROM uses `git merge-tree --write-tree -z --name-only --no-messages` to combine the current candidate and that member's exact head. Exit zero yields a tree, exit one indicates a conflict even when the path list is empty, and a higher exit code or execution failure is a technical error. GROM parses NUL-delimited paths, including structural conflicts without conflict markers.

`git commit-tree` builds deterministic candidate commits from each clean tree and its two parents using a fixed identity, recorded author time, and coordinator-authored message. PR titles and bodies never enter those messages. The mirror retains the candidate under a local queue ref. The ledger records ORT timing for assembly steps.

Submodule and LFS configuration changes are visible in cycle diagnostics. A clean local ORT result establishes tree assembly. Required CI determines whether the exact candidate passes the repository's checks.

## Lane selection

GROM diffs each head against its unique merge base. With renames disabled in path extraction, both sides of a rename contribute to lane selection. Paths map to directory keys up to `queue.lanes.depth` (default two), with root-level files using `/`. Union-find groups PRs whose paths connect those keys, including file/directory overlaps.

Lockfiles, built-in infrastructure paths, configured `queue.lanes.barrierGlobs`, and unreadable paths are global barriers during lane partitioning. The coordinator excludes unreadable paths and workflow changes from writable speculation. A global barrier truncates selection before itself. When it leads, the only possible speculative composition is a singleton.

The planner orders candidates by effective priority, enqueue time, and PR number. Effective priority grows with waiting time. The selection helper ranks candidates at its bypass threshold first. Hosted speculation selects from the leading lane before the next barrier and waits for `queue.batch.minSize` (one to three), bounded above by `queue.batch.maxSize` (one to three). A positive `queue.batch.minWaitSeconds` ends that wait at the leading candidate's recorded eligibility time plus the ceiling and starts the selection below the minimum, including a singleton cut off by a barrier. Active fast-path landings and diagnostic probes can use fewer members. Shadow assembles its fixed singleton and size-three scenarios.

Native GitHub stacks bypass lanes, barriers, batch sizes, and speculation. Their members are never batched with other pull requests or published to `grom-queue/*`, so bisection and suffix probes never see them. Active mode ranks each landable stack among fast-path candidates by its top member's effective priority and lands the whole prefix as one unit. A workflow change anywhere in the prefix blocks every member with `workflow_permission_required`; that decision lives in one runner function shared by every landing path.

`grom queue plan` takes a bare mirror, base SHA, and `PR=SHA` pairs. It shows path availability, lanes, barrier reasons, and both shadow sizes using equal priority and enqueue time.
