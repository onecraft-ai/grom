# Spec 02 — Git ORT Combiner, Bare Mirror, and Lane Partitioning

## 1. Bare Mirror Lifecycle (`src/queue-git-mirror.ts`)

- **Path:** `${GROM_HOST_STATE_PATH}/queue/mirrors/<repository_id>.git` (keyed by numeric GitHub repository ID so repository renames do not orphan mirrors).
- **Initialization (`chmod 0700`):**
  - `git init --bare`
  - `git config gc.auto 0`
  - `git config core.logAllRefUpdates false`
  - `git config core.hooksPath /dev/null`
  - `git config fetch.writeCommitGraph true`
  - `git config merge.renameLimit 4000` (pinned so rename detection does not vary across host defaults)
  - Never configure or honor custom `merge.*.driver` entries.
  - Assert `git --version >= 2.38` at startup and fail closed otherwise.
- **No Partial Clones:** Never pass `--filter=blob:none`. `merge-tree` requires full object availability locally.
- **Per-Cycle Fetch:**
  - Use a temporary `0600` credential file via `credential.helper=store --file=<tmp>` (deleted in `finally`), matching `src/git-review-source.ts`.
  - Fetch exact observed SHAs (`--no-tags --force --prune --no-recurse-submodules`) into isolated refs:
    `+<base_sha>:refs/grom-queue/base/<base_ref>` and `+<head_sha>:refs/grom-queue/pull/<pr_number>`.
  - Verify each fetched SHA with `git rev-parse --verify <sha>^{commit}`. If a pinned SHA is unavailable or moved, emit `stale_input` (never silently substitute a moving ref).
- **Serialization & GC:**
  - Serialize all `fetch`, `merge-tree`, and `maintenance` operations per mirror using an in-process async mutex (protected by the DB writer lock).
  - Keep live batch commits pinned under `refs/grom-queue/batch/<batch_id>` until terminal; delete refs once terminal.
  - Run `git maintenance run --task=gc` only off the hot path; never run `git gc --prune=now` while batches are active.

---

## 2. Exact `git merge-tree --write-tree` Contract

For each member $k \in [1..B]$ starting from $S_0 = \text{base\_sha}$:

```sh
git merge-tree --write-tree -z --name-only --no-messages <S_{k-1}> <H_k>
```

### Exit Code & Output Semantics (Verified against Git 2.47 `builtin/merge-tree.c`)
- **Exit `0` (Clean):** `stdout` is `<tree_oid>\0`. Proceed to `git commit-tree`.
- **Exit `1` (Conflict):** `stdout` starts with `<tree_oid>\0` followed by zero or more NUL-delimited conflicted paths (`<path>\0...`, with **no** extra trailing `\0`).
  - Even if the conflicted path list is empty, exit `1` **must** be treated as a conflict.
  - Never commit the fallback `<tree_oid>` (it may contain conflict markers or partial structural resolutions).
  - Never scan tree blobs for `<<<<<<<` markers (`modify/delete` and `dir/file` conflicts have no markers).
  - Optionally run a second pass without `--no-messages` for telemetry only; never branch control flow on message text.
- **Exit `>= 2` / Signal / Timeout:** `technical_error` (e.g. missing object, unrelated histories, corrupt repo). Never attribute `technical_error` as a PR conflict or culprit.
- **Forbidden flags on Night 1:** Never pass `--stdin` (always exits `0` at process level) or `--quiet` (historical edge-case bugs).

### Deterministic Commit Construction
```sh
git commit-tree <tree_oid> -p <S_{k-1}> -p <H_k> -F -
```
- Pin `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_AUTHOR_DATE`, `GIT_COMMITTER_NAME`, `GIT_COMMITTER_EMAIL`, `GIT_COMMITTER_DATE` using a fixed coordinator identity and `batches.author_date_ms`.
- Commit message is coordinator-authored only (e.g., `grom-queue: batch <id> (#101 #102)`). Never embed PR titles or bodies (`[skip ci]` injection guard).
- Record `ort_duration_ms` per step in `queue_batches` / `queue_events`.

### Submodule & LFS Coverage Note
- A clean `merge-tree` result does not prove submodule gitlinks or LFS pointers will check out cleanly in CI.
- On Night 1, flag PRs touching `.gitmodules` or `.gitattributes` / LFS patterns in snapshot metadata for report coverage transparency.

---

## 3. Path-Prefix Lane Partitioner & Barrier Globs (`src/queue-lanes.ts`)

### 3.1 Changed Path Extraction
For each eligible PR:
```sh
mb=$(git merge-base <base_sha> <head_sha>)
git diff-tree -r -z --name-only --no-renames "$mb" <head_sha>
```
- `--no-renames` emits both old and new paths on renames.
- If multiple merge bases exist (criss-cross) or `diff-tree` fails, fall back conservatively to the `"global"` barrier lane.

### 3.2 Lane Assignment & Conservative Barriers
1. **Path-to-key mapping:** Apply operator-configured prefix rules (longest segment-aligned prefix wins); otherwise take the first `depth` path segments (default `2`), mapping root-level files to `"/"`.
2. **Global barrier globs:** Any PR touching a barrier path is assigned to `"global"` and acts as a full serialization barrier across all lanes:
   - Lockfiles (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `Cargo.lock`, `go.sum`, `poetry.lock`, etc.)
   - CI & repo automation (`.github/**`, `.grom/**`)
   - Root build/workspace manifests (`package.json`, `tsconfig*.json`, `Dockerfile*`, `CODEOWNERS`, or any root-level config)
   - Invalid UTF-8 or unparseable paths (conservative fallback).
3. **Union-Find Connected Components:**
   - Each non-barrier PR unions all of its lane keys.
   - Connected components form independent lanes for **failure attribution and Night 1 diagnostics**.
   - **Night 1 vs. Phase 2:** Night 1 records both single-lane FIFO (`B=1`, `B=3`) and union-find lane diagnostics. In Phase 2 `active` mode, parallel lanes must land through a Zuul-style stacked speculation chain (`B` built on `A`'s speculative tip) unless the repository explicitly declares lanes commutative.

---

## 4. Ordering, Adaptive Batch Sizing, and Starvation Guard (`src/queue-policy.ts`)

- **Deterministic Order Key:** `(effective_priority DESC, enqueued_at_ms ASC, pr_number ASC)` where `effective_priority = priority + floor(wait_ms / aging_step_ms)`.
- **Night 1 Batch Scenarios:** Fixed `B=1` (serial baseline) and `B=3` (pilot batching) evaluated deterministically over observed eligible PRs.
- **Adaptive Batch Sizing `B*` (Phase 2 / Scenario Band):**
  - Track rolling per-lane failure probability `p_hat` over a sliding window (e.g. last 50 isolated culprit outcomes, excluding infra failures and confirmed flakes), using a Beta prior (`alpha=1, beta=19`, `p0=0.05`).
  - Dorfman two-stage bound: `B* = clamp(round(1 / sqrt(p_hat)), min_batch, max_batch)` (`1..6` pilot range). Force `B = 1` when `p_hat >= 0.3066`.
  - Note: Stacked bisection latency is `ceil(log2 B)` CI rounds for a single monotonic defect; cap `max_batch` by CI concurrency budget.
- **Hard Starvation Bound (`max_bypass`):**
  - Increment `bypass_count` whenever an eligible item is skipped while another batch forms in its queue/lane.
  - Once `bypass_count >= max_bypass` (default `3`), pin the item at the head of the next batch (running alone at `B = 1` if needed). If a pinned singleton hits a technical block, transition it to an explicit terminal/blocked state rather than stalling the queue forever.
