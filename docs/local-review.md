# Local Review & Plan Review (`grom review-local` and `grom review-plan`)

GROM ships two operator-invoked local commands that run without a GitHub App, webhook, or SQLite database:

- **`grom review-local`** reviews a local Git checkout against a base revision using the exact same repository tools, exact-base instructions, citation validation, and verdict rules as a hosted pull request review.
- **`grom review-plan`** evaluates a proposed implementation plan against a single committed base revision before code is written.

Both commands make **zero GitHub API requests**, supply **no GitHub credentials**, retain **no durable run state**, and publish **nowhere** ([`CONSTITUTION.md`](../CONSTITUTION.md) §12, [Review Invariants 27–28](product/review-invariants.md)).

---

## `grom review-local`

### Head Selection Modes

```sh
grom review-local <base> <head> [options]
grom review-local <base> --head <rev> [options]
grom review-local <base> --staged [options]
grom review-local <base> --working-tree [--include-untracked] [options]
```

| Mode | What is reviewed | Notes |
| :--- | :--- | :--- |
| `<head>` or `--head <rev>` | Committed revision (`merge-base(base, head)..head`) | Excludes unstaged and untracked files; positional `<head>` and `--head` are mutually exclusive |
| `--staged` | Synthetic snapshot of the Git index parented to `HEAD` | Fails when the index tree equals `HEAD`; leaves checkout, index, `HEAD`, and refs untouched |
| `--working-tree` | Synthetic snapshot of tracked working-tree changes over the index, parented to `HEAD` | Captures on-disk edits/deletions to tracked files (including edits to staged additions); preserves index gitlinks for submodules |
| `--working-tree --include-untracked` | Same as `--working-tree` plus non-ignored untracked regular files | `--include-untracked` requires `--working-tree` |

In `--staged` and `--working-tree` modes, JSON reports `headKind: "staged" | "working_tree"` and `syntheticSnapshot: { parentSha, treeSha }`, and the Markdown footer states that the snapshot sits outside repository history.

### Operator Context, Delta Rounds, and Multimodal Artifacts

- **`--task-file <path>`**: UTF-8 task brief (goal, scope boundaries, specification pointers). Sets `intent` to `operator_task` as untrusted `operator_input`; never overrides exact-base instructions. Without `--task-file`, intent is `missing` and conclusions that depend on intent return `INSUFFICIENT_EVIDENCE`.
- **`--author-notes-file <path>`**: UTF-8 author notes (claims to verify). Untrusted `operator_input`; never sets intent and never counts as observed evidence.
- **`--prior-review <path>`**: Previous successful `--format json` (`local-review.v1`) output for the same `--repository` label. Increments `round` (`round + 1`), performs a full merge-base diff review (Invariant 2 and 19), and renders *What changed since the previous run* with model-supplied `prior_finding_statuses` and coordinator-computed *Previously missed* markers. If the base commit moved (e.g. after a rebase or `merge main`), GROM logs the base shift to stderr, records `delta.priorBaseSha` and `delta.baseChanged: true`, and still reviews the full current merge-base diff. If the prior `headSha` cannot be compared locally, *Previously missed* stays empty, `delta.degraded` is logged to stderr, and JSON records `delta.degradedReason: "prior_head_unreachable"`.
- **`--artifact <path>`** (repeatable, up to 20 PNGs): Attaches PNG screenshots for the model's read-only `artifact_view` tool (`operator_artifact` provenance). Limits enforced before inference: `3,750,000` raw bytes per file, `16 MiB` total raw bytes, and `8,000 × 8,000` pixels per side. Screenshots remain operator claims about appearance with no verified link to exact head, so findings citing them remain subject to Invariant 7. Base64 image data is never written to tool traces or diagnostics.

### Effort, Language, Credentials, and Resource Limits

- **`--effort low|medium|high|xhigh`**: Overrides `engine.providers.<provider>.effort.review` (`low` is useful for fast local iterations).
- **`--language en|ru`**: Overrides `output.language`. With `output.language: auto` and no `--language`, output follows the script of `--task-file` / `--author-notes-file` (defaulting to `en`).
- **Codex `--credential subscription`**: Uses a dedicated auth-only profile directory (`--codex-profile <dir>` or `GROM_LOCAL_CODEX_PROFILE`, mode `0700`, containing `auth.json` and no `config.toml`). GROM acquires an exclusive `.grom-profile.lock` for the lifetime of the provider container so concurrent local runs do not race on single-use refresh tokens (`--lock-wait <sec>` waits instead of failing fast).
- **Container resource overrides**: `--memory-mb <int>`, `--cpus <num>`, `--pids-limit <int>` override `sandbox.*` defaults for the provider and compute containers. If a container is killed by the kernel OOM killer, GROM includes `oom_killed=true` in the container failure diagnostic.

### Running from the Coordinator Container

When running `grom:0.28.1` via `docker run`, mount any host files passed to `--task-file`, `--author-notes-file`, `--prior-review`, `--artifact`, or `--config` into the container (for example `-v "$PWD/brief.md:/work/brief.md:ro"`) and pass the container paths to `grom`. Linked `git worktree` checkouts are supported when running natively from Node.js 26; when running inside Docker, mount the primary checkout (`.git` directory) because linked worktrees point outside `/repo`.

### Output Schema

With `--format json`, stdout emits a single JSON document validated against [`schemas/local-review.v1.schema.json`](../schemas/local-review.v1.schema.json). Exit codes: `0` review produced, `1` technical failure (`review-local failed: <reason>` on stderr, plus the `local-review.v1` `status: "failed"` JSON object on stdout when `--format json` is set), `2` usage error.

---

## `grom review-plan`

```sh
grom review-plan --plan-file <path> [--repo <path>] [--base <ref>] [options]
```

Evaluates a proposed implementation plan before code is written:

- Resolves `--base <ref>` (defaulting to locally stored `origin/HEAD`, `main`, `master`, or `HEAD`), materializes a read-only exact-base snapshot, and loads exact-base `.grom/grom.yaml` and instruction files (`AGENTS.md`, `CLAUDE.md`, `.grom/sources.md`).
- Exposes `repo_tree`, `repo_read`, and `repo_search` at the base revision with **hosted web disabled** (`disableHostedWeb: true`), keeping assessments strictly bound to exact-base repository evidence and operator inputs.
- Accepts simple line-coordinate citations (`path`, `start_line`, `end_line` for repository files; `start_line`, `end_line` for line-numbered `plan`/`task` inputs) from the model, resolves them against delivered tool observations to attach verbatim quotes, `evidence_id`, and `content_digest` deterministically, and marks unresolved citations `verified: false` per item instead of discarding the run.
- Trusts the model's `revise` judgment when confirmed findings or `missing_prerequisites` are present even alongside non-empty `unverified_claims` or `instructionManifest.omissions`, while forcing `insufficient_evidence` on authoritative `structural_conflicts` and blocking `approve` whenever any coverage gap or unverified citation exists.
- Supports `--credential api_key|subscription|gateway` (inheriting non-subscription credentials from `--config` when `--engine` is specified).
- Strips ASCII/C1 terminal control sequences when rendering Markdown; supports `--json` conforming to [`schemas/plan-review.v1.schema.json`](../schemas/plan-review.v1.schema.json).

---

## Troubleshooting

- **Codex profile lock busy:** Increase `--lock-wait <seconds>` or point `--codex-profile` at a separate auth-only directory.
- **`OOMKilled` (`oom_killed=true`):** Raise `--memory-mb <int>` (or `sandbox.memoryBytes` in `--config`).
- **Empty `--staged` or `--working-tree` snapshot:** Synthetic modes fail when the resulting tree equals `HEAD`. Stage or modify files, or review a committed range `<base> <head>`.
- **Container cannot read `--task-file` / `--artifact`:** Bind-mount the file or directory into the coordinator container and pass the in-container path.
