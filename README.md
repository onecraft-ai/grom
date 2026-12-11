<div align="center">
  <img src="docs/assets/logo.svg" alt="GROM logo" width="84" height="84" />
  <h1>GROM</h1>
  <p><strong>GitHub Review &amp; Operations Manager</strong> — An independent, self-hosted GitHub App for issue triage, specification, code review, and speculative merge queuing.</p>

  <p>
    <a href="https://github.com/onecraft-ai/grom/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/onecraft-ai/grom/ci.yml?branch=main&amp;style=flat-square&amp;label=CI" alt="CI status" /></a>
    <a href="https://github.com/onecraft-ai/grom/releases"><img src="https://img.shields.io/badge/version-0.28.1-0969DA?style=flat-square" alt="Version 0.28.1" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-2DA44E?style=flat-square" alt="Apache-2.0 License" /></a>
    <img src="https://img.shields.io/badge/node-26-339933?style=flat-square&amp;logo=node.js&amp;logoColor=white" alt="Node.js 26" />
    <img src="https://img.shields.io/badge/containers-Docker%20hardened-2496ED?style=flat-square&amp;logo=docker&amp;logoColor=white" alt="Docker hardened" />
    <a href="CONTRIBUTING.md"><img src="https://img.shields.io/badge/DCO-required-6E40C9?style=flat-square" alt="DCO sign-off required" /></a>
  </p>

  <p>
    <a href="#see-grom-in-action">Live Examples</a> •
    <a href="#5-minute-local-test-drive">Local Test-Drive</a> •
    <a href="#reproducible-local-benchmarks-grom-review-local">Benchmarks</a> •
    <a href="#quick-start">Quick Start</a> •
    <a href="#why-grom">Why GROM</a> •
    <a href="#grom-queue-speculative-merge-queue">GROM Queue</a> •
    <a href="#architecture">Architecture</a> •
    <a href="#configuration">Configuration</a> •
    <a href="#documentation">Documentation</a> •
    <a href="SECURITY.md">Security</a>
  </p>
</div>

---

**GROM** is a self-hosted GitHub App that runs **issue triage**, **specification drafting**, **agentic pull request review**, and **a speculative merge queue (GROM Queue)** on your own infrastructure.

GitHub is the entire user interface — no external SaaS dashboard and no proprietary web portal. GROM runs on your own infrastructure and has no external SaaS control plane of its own. For inference, the analysis context is sent to the AI provider or gateway you configure (**Claude** and/or **Codex**); GROM itself runs no model inference.

Two outbound paths are separate, and only one of them is yours to restrict (see [`SECURITY.md`](SECURITY.md)):

- **Egress from your host.** The provider control-plane container runs on a Docker `bridge` network, and GROM does not confine its outbound connections to the provider's address. Host firewall rules and an outbound proxy allowlist (`HTTPS_PROXY`) govern the connections that leave your host, and you configure them. With the default Claude `agent_sdk` runtime, Claude's `WebFetch` belongs here: the Claude CLI retrieves the page from inside the provider container.
- **Provider-side web search.** Codex's `web_search: "live"` and Claude's `WebSearch` are executed by the AI provider on the provider's side, and so are both server tools of the Claude `messages_api` runtime, `web_search_20250305` and `web_fetch_20250910`. Those requests originate from the provider's infrastructure, not from your host, so your firewall and proxy rules do not constrain which sites the provider reaches.

> **Independence and trademarks.** GROM is an independent open-source project by OneCraft AI and GROM Contributors. It is not affiliated with, sponsored by, or endorsed by Anthropic PBC, OpenAI, or GitHub, Inc. Claude, Codex, ChatGPT, and GitHub are names or trademarks of their respective owners and appear here only to describe compatibility. Provider credential modes and the maintainers' good-faith understanding of provider terms are summarized in [`docs/compliance.md`](docs/compliance.md); it is not legal advice, and the providers' own terms govern.

## See GROM in Action

Every link below opens a real, public GROM run on its own repository, [`onecraft-ai/grom`](https://github.com/onecraft-ai/grom): two-pass pull request reviews (`claude-opus-5-5`, `high` effort) and issue triage, published by the GitHub App exactly as shown.

- **[PR #5: web-verified finding and a three-round delta (`grom review-local`)](https://github.com/onecraft-ai/grom/pull/5).** Round #1 used hosted web search to confirm an upstream report (`openai/codex-security#2243`) and flagged that discarding the copied Codex `auth.json` after a mid-run token refresh would sign the operator out of their host Codex login. Round #2 confirmed that fix and found that a failed write-back of the rotated token was swallowed silently. Round #3 ended with `✅ Everything looks good`, and GROM resolved all three of its inline threads.
- **[PR #6: timeout race reproduced on the exact head (`init --github-app`, `discover-repos`)](https://github.com/onecraft-ai/grom/pull/6).** GROM ran the exact-head code in its offline compute container and reproduced a race in which the `--timeout-ms` deadline cancelled the manifest code exchange after GitHub had already created the App. Round #2 verified the fix and resolved the thread.
- **[PR #7: documentation checked against the code (`ROADMAP.md`, provider guide)](https://github.com/onecraft-ai/grom/pull/7).** Over four rounds GROM compared the documented symbols and journal fields with the source (the usage fields behind `isZeroMeasuredUsage`, the `web_unsupported` journal payload, the scope of `durableRetryAllowed`) and resolved all five of its threads as the corrections landed.
- **[PR #4: multi-arch GHCR release workflow and a Round #2 auto-resolve](https://github.com/onecraft-ai/grom/pull/4).** Round #1 noted that `README.md` and `docs/self-hosting.md` hardcoded the `grom-claude` version tag with no version-sync test. Round #2 resolved the thread after the follow-up push.
- **[Issue #8: issue → triage → specification (`@anthropic-ai/sdk` adapter)](https://github.com/onecraft-ai/grom/issues/8#issuecomment-7383425505).** `/grom triage` explored the exact-base repository and the upstream Anthropic documentation and returned `needs_human` with its open design questions. Once the maintainer answered them, the next run moved to `ready_for_specification` and published a complete implementation specification that cites six Anthropic API documentation pages and the SDK repository as evidence. [Issue #13](https://github.com/onecraft-ai/grom/issues/13) shows a `needs_human` triage that audits every hardcoded `github.com` origin for GitHub Enterprise Server support.
- **[PR #55 (`chore(release): prepare 0.19.0`)](https://github.com/onecraft-ai/grom/pull/55) & [PR #56 (`docs: add queue report and replay commands`)](https://github.com/onecraft-ai/grom/pull/56) — landed by GROM Queue.** Both PRs opted in with `grom:queue`; GROM Queue assembled exact-base speculative commits on ephemeral `grom-queue/*` branches (`global` and `docs` lanes), verified all required CI checks on each candidate SHA, updated the [`grom/queue` Check Run](https://github.com/onecraft-ai/grom/pull/55/checks?check_run_id=146649743872) to `Landed by the merge queue`, and fast-forwarded `main` via compare-and-swap.

For single-pass local runs over the same history, including the ones that missed or failed, see [Reproducible Local Benchmarks](#reproducible-local-benchmarks-grom-review-local).

## Why GROM

Most automated review bots either run single-shot diff prompts with high false-positive rates or require sending your repository and credentials to a hosted third-party SaaS.

GROM is designed around strict engineering and security invariants codified in [`CONSTITUTION.md`](CONSTITUTION.md):

- **Your repository owns the policy.** Review rules, acceptance criteria, and conventions come from your repository's `AGENTS.md`, `CLAUDE.md`, `.grom/sources.md`, and `.grom/grom.yaml` — not hardcoded prompt opinions in GROM.
- **Evidence-first, agentic exploration.** Reviewers read the exact PR commit in a detached snapshot worktree with full codebase navigation — never raw diff guesswork, arbitrary candidate caps, or controller-paraphrased summaries.
- **Neutral multi-provider engine contract.** Configure **Claude** (`claude-opus-5-5`), **Codex** (`gpt-6.2-sol`), or both with fixed or weighted routing (`triage`, `specification`, `review`). Codex is enabled by default; for Claude-only setups set `engine.routing.provider: claude` and `engine.providers.codex.enabled: false` in `config/grom.yaml`. Claude runs either on the default `agent_sdk` runtime or on the `messages_api` runtime built on the Apache-2.0 `@anthropic-ai/sdk` (`engine.providers.claude.runtime`).
- **Exact-head & delta-aware re-reviews.** Findings stay anchored to the exact commit SHA. When a PR updates, `/grom review` tracks resolved vs. remaining findings and prevents duplicate inline spam.
- **Container-isolated execution.** `repo_shell` compute runs in `--network none` containers with a read-only exact-head checkout, `--cap-drop=ALL`, `no-new-privileges`, `pids-limit`, bounded ephemeral tmpfs, and zero secrets. Provider control planes run on Docker `bridge` networks (supporting operator-configured `HTTPS_PROXY` allowlists) with secrets scrubbed from snapshots and outputs.
- **Crash-safe GitHub publication.** SQLite-backed durable outbox (`migrations/0001_initial.sql`) guarantees exactly-once delivery and honest terminal states without shadow schedulers.

## Visual Tour

### Pull Request Review Overview & Delta Tracking

Structured PR summary comment anchored to the exact commit SHA, with concise findings, severity assessment, and automatic delta tracking across follow-up pushes.

<p align="center">
  <img src="docs/assets/screenshots/pr-review-overview.png" alt="GROM PR review overview comment" width="880" />
</p>

<p align="center">
  <img src="docs/assets/screenshots/pr-rerun-delta.png" alt="GROM PR re-review delta tracking resolved vs remaining findings" width="880" />
</p>

### Inline Line-Anchored Findings

Actionable, codebase-verified inline review threads anchored to exact changed hunks with clear reproduction context and suggested remediation.

<p align="center">
  <img src="docs/assets/screenshots/pr-inline-finding.png" alt="GROM inline code review finding anchored to exact diff line" width="880" />
</p>

### Issue Triage & Specification Lifecycle

Label-driven or `/grom`-triggered issue triage and specification synthesis that checks repository context before drafting structured implementation specs.

<p align="center">
  <img src="docs/assets/screenshots/issue-triage-spec.png" alt="GROM issue triage and specification comment" width="880" />
</p>

## GROM Queue (Speculative Merge Queue)

**GROM Queue** tests and lands exact candidate commits on standard GitHub repositories. It runs without a model or GitHub’s native `merge_group` event. It shares GROM's GitHub App, webhook receiver, and `.grom/grom.yaml` policy while isolating its state in a separate SQLite WAL ledger (`<state>/queue/grom-queue.sqlite`), rotating flight log (`grom-queue.jsonl`), and bare-mirror cache.

### Progressive Rollout Modes

Set `queue.enabled: true` in the instance configuration to host queues for repositories in `repositories.json`. Each repository opts in by setting `queue.enabled: true` in its `.grom/grom.yaml` at the exact default-branch head. The less permissive configured mode wins. Existing deployments can temporarily keep the [deprecated repository filter](docs/configuration.md#merge-queue-participation) while [migrating to multiple repositories](docs/self-hosting.md#migrating-from-the-single-repository-filter).

| Mode | What It Does | GitHub Writes |
| :--- | :--- | :--- |
| Dormant | Conditionally polls the default-branch head. A `304` reuses cached policy from `.grom/grom.yaml`. A push to the default branch wakes the runner to check for updated policy. | None |
| **`shadow`** | Simulates `B=1` and `B=3` batches with local Git ORT assembly and estimates batching savings. | None |
| **`canary`** | Tests exact-base batches of up to three PRs on ephemeral `grom-queue/*` branches, with required checks matched by name and App ID. | Ephemeral refs, optional `grom/queue` Check Runs, and `confused` reactions + explanatory PR comments on rejected commands |
| **`active`** | Tries the single-PR fast path first and lands opted-in native GitHub stacks through GitHub's atomic stack merge. Otherwise, tests speculative batches and lands the exact green commit by compare-and-swap after live verification. | Canary writes plus target-branch landing |

The hosted queue polls CI across cycles and resumes in-flight batches from SQLite. Required checks must run on `grom-queue/**` and report on the exact candidate SHA. Speculative refs are built from opted-in PRs with branches in the target repository. Monotonic failures take up to `ceil(log2 B)` prefix probes. Canary can test the remaining suffix separately to confirm an interaction. An infrastructure failure gets at most one retry per batch lineage, and a required check that never reports expires after ten minutes.

### Key Guarantees

- **Local ORT assembly** uses bare-mirror `git merge-tree --write-tree -z` with pinned `gc.auto=0`, `core.hooksPath=/dev/null`, and `merge.renameLimit`, parsing NUL-delimited conflict paths rather than human prose.
- **Path-disjoint lanes + barrier globs:** Union-find path-prefix lanes (`apps/core`, `packages/api`, etc.) separate failure attribution while conservative barrier globs (`.github/workflows/**`, lockfiles, root configs) route cross-cutting changes to `global`.
- **Exact-head authority & check integrity:** Enqueue via `queue.optIn.label` or `/grom queue` (bound to the exact `head.sha`; a new push dequeues as `stale_head_sha`). Required checks are matched strictly by `(name, app_id)`; `skipped`, `neutral`, and missing checks never count as green. Pure GitHub Actions runner-shutdown failures can be retried as infrastructure failures when `queue.speculation.detectRunnerShutdown` is enabled.
- **Actionable `grom/queue` diagnostics:** When `grom/queue` Check Runs are enabled, `merge_conflict` and `batch_composition` blocks surface conflicting paths and prefix PRs; when `queue.advisor` is enabled, confirmed singleton failures (`singleton_failure_confirmed`) receive a non-blocking, read-only AI failure diagnosis over CI logs without any queue mutation or automatic retry authority.
- **Honest telemetry & deterministic replay:** Queue reports keep **Observed** facts separate from bounded **Scenario** estimates, and replay verifies event and materialized state parity from a read-only snapshot of the live ledger.

<p align="center">
  <img src="docs/assets/screenshots/queue-check-run.png" alt="Live grom/queue Check Run on PR #55 showing Landed by the merge queue" width="880" />
</p>
<p align="center"><em>Live <code>grom/queue</code> Check Run on <a href="https://github.com/onecraft-ai/grom/pull/55/checks?check_run_id=146649743872">PR #55</a> after GROM Queue verified the speculative commit and landed it into <code>main</code>.</em></p>

<p align="center">
  <img src="docs/assets/screenshots/queue-report.png" alt="Real grom queue report --since 12h output from active mode on onecraft-ai/grom" width="880" />
</p>
<p align="center"><em>Live <code>grom queue report --since 12h</code> output from <code>onecraft-ai/grom</code> after landing PR #55 and PR #56 in active mode.</em></p>

### Queue CLI Commands

```bash
grom queue report --since <duration> [--json] [--repo <owner/name|id>]...
grom queue replay --verify [--repo <owner/name|id>]
grom queue plan <mirror-path> <base-sha> <pr>=<sha>...  # Dry-run lane partitioning and B=1/B=3 plan
```

Without `--repo`, `report` uses the only repository in a single-repository ledger and requires a selector when it finds data for multiple repositories, including dormant repositories with recorded polls. Repeat `--repo` to get separate reports from one snapshot. With `--json`, multiple reports are returned in a `repositories` array.

Without `--repo`, `replay` verifies the whole ledger, whether it contains one repository or several. Supply one selector to verify a single repository. For either command, names resolve through `GROM_GITHUB_REPOSITORIES_PATH`. Numeric GitHub repository IDs also work for historical repositories outside the current registry.

## How GROM Compares

| Capability | GROM (Self-Hosted) | SaaS AI Review Bots | Raw CI Prompt Scripts |
| :--- | :---: | :---: | :---: |
| **Self-hosted on your infra (no external SaaS control plane)** | Yes | No | Yes |
| **GitHub as the sole UI (`/grom`, checks, inline reviews)** | Yes | Partial (web portal) | No |
| **Repo-owned review policy (`AGENTS.md`, `CLAUDE.md`)** | Yes | Limited | Manual |
| **Full codebase agentic exploration on exact commit** | Yes | Varies | Diff-only |
| **Provider neutral (Claude & Codex optional/configurable)** | Yes | Vendor-locked | Custom |
| **Hardened compute isolation (`--network none`) + proxy support** | Yes | Black-box | Host CI runner |
| **Durable SQLite outbox + exact-head SHA anchoring** | Yes | Managed | None |
| **Merge queue with exact-candidate CI and verified landing** | Yes | Varies | Custom |
| **Zero telemetry / Apache-2.0 open source** | Yes | Commercial | DIY |

## Architecture

```mermaid
flowchart LR
  GH["GitHub Webhooks\n(Issues, PRs, /grom comments)"] -->|HMAC-SHA256 verified| Core["GROM Coordinator\n(Node.js 26 + SQLite)"]
  Core -->|Triage, specification, and PR review| Work["Analysis workflows"]
  Work -->|Exact-head detached snapshot| Snap["Ephemeral Workspace\n(Secrets scrubbed)"]
  Work -->|Stage & lease run| Engine["Neutral Engine Adapter"]
  Engine -->|Optional| Claude["Claude Container\n(Bridge net / optional HTTPS_PROXY)"]
  Engine -->|Optional| Codex["Codex Container\n(Bridge net / optional HTTPS_PROXY)"]
  Claude -->|Typed structured output| Core
  Codex -->|Typed structured output| Core
  Core -->|Outbox publication| GHOut["GitHub Checks,\nPR Reviews & Issue Comments"]
  Core -->|Queue webhook wakeups| Queue["Merge Queue\n(Per-repository policy and mirrors, shared SQLite ledger)"]
  Queue -->|Observe live PRs and required checks| GHState["Registered GitHub repositories"]
  Queue -->|Canary and active candidate refs| GHState
  Queue -->|Active compare-and-swap or atomic stack merge landing| GHState
  Queue -->|Optional grom/queue check| GHOut
```

For full trust boundaries, threat assumptions, and container hardening guarantees, see [`docs/architecture.md`](docs/architecture.md) and [`SECURITY.md`](SECURITY.md).

## 5-Minute Local Test-Drive

`grom review-local <base> <head>` runs one real exact-head agentic review of `merge-base(base, head)..head` in a local Git checkout and prints the result in your terminal. It needs no GitHub App, webhook, or database: GROM itself makes no GitHub API request, supplies no GitHub credential, and posts no comment. The provider's hosted web search and fetch stay available to the model as in any GROM review, without GitHub authentication. A local run has no pull request description, linked issue, or discussion. Pass `--task-file <path>` to state what the change must achieve; without it the review declares intent as missing, and a conclusion that depends on that intent comes back as `INSUFFICIENT_EVIDENCE` rather than a guess.

Use `grom review-local <base> --staged` to review a synthetic snapshot of the Git index. Use `grom review-local <base> --working-tree` to start with the index and capture on-disk changes and deletions to tracked files. Add `--include-untracked` to include non-ignored untracked files. Working-tree mode uses the submodule revisions recorded in the index. Stage a submodule revision to include a gitlink update in the review. See [`docs/local-review.md`](docs/local-review.md) for the full guide, schema contracts, and troubleshooting.

<p align="center">
  <img src="docs/assets/review-local-demo.gif" alt="Recorded terminal session of grom review-local catching a documentation-vs-code field mismatch on exact head" width="880" />
</p>

### Prerequisites

- **Docker.** GROM starts the provider and offline compute containers through the Docker daemon.
- **A provider credential:** `OPENAI_API_KEY` (Codex) or `ANTHROPIC_API_KEY` (Claude). For a personal local `review-local` run only, Codex can instead use your own signed-in Codex `auth.json` (see below); that option is not a recommendation for a shared GitHub App deployment. See [`docs/compliance.md`](docs/compliance.md) before choosing a credential mode.
- **The images, present locally before the run.** Provider and compute containers start digest-pinned with `--pull never`: GROM resolves each image you name to its local image ID (`sha256:...`) and pulls an absent image only when you pass `--pull`.

> **Prebuilt GHCR images require a published GitHub Release.** `0.17.0` is the first release published to GHCR (see the note under [Quick Start](#quick-start)). Until that release is published, or on any unreleased source checkout, skip the `docker pull` step below, build the `:dev` images from source first, and use `grom:dev` and `--image grom-codex:dev`.

For an unreleased source checkout, or a version whose GitHub Release is not published yet, build the coordinator and the Codex provider image from that checkout:

```bash
docker build -t grom:dev .
docker build -t grom-codex:dev -f docker/codex.Dockerfile .
```

Once a release (such as `0.28.1`) is published on GitHub, you can pull the release images instead and use `ghcr.io/onecraft-ai/grom:0.28.1` and `--image ghcr.io/onecraft-ai/grom-codex:0.28.1` wherever the commands below say `grom:dev` and `grom-codex:dev`:

```bash
docker pull ghcr.io/onecraft-ai/grom:0.28.1
docker pull ghcr.io/onecraft-ai/grom-codex:0.28.1   # or pass --pull to review-local
```

Claude has two provider images. For the default `agent_sdk` runtime, `grom-claude` is never published: build `grom-claude:0.28.1` locally from a GROM checkout with the reference `compose.claude.yaml` (see [step 2](#2-pull-the-pinned-images)) and pass `--image grom-claude:0.28.1`:

```bash
GROM_CLAUDE_CONTEXT="$PWD" \
  docker compose -f deploy/reference/compose.claude.yaml --profile claude build claude-image
```

For the `messages_api` runtime, set `engine.providers.claude.runtime: messages_api` in the file you pass with `--config`. `review-local` then defaults to the published `ghcr.io/onecraft-ai/grom-claude-messages:<version>` (in releases after `0.17.0`; add `--pull` to fetch it), or build it from a checkout with `docker build -t grom-claude-messages:dev -f docker/claude-messages.Dockerfile .` and pass `--image grom-claude-messages:dev`.

### Run from the Container (no Node.js on the host)

```bash
cd /path/to/your/repository
state="$(mktemp -d)"   # isolated scratch state, visible to Docker at the same path
docker_gid="$(docker run --rm -v /var/run/docker.sock:/var/run/docker.sock \
  --entrypoint stat grom:dev -c '%g' /var/run/docker.sock)"
docker run --rm \
  --user "$(id -u):$(id -g)" \
  --group-add "$docker_gid" \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v "$PWD:/repo:ro" \
  -v "$state:$state" \
  -e GROM_HOST_STATE_PATH="$state" \
  -e OPENAI_API_KEY \
  grom:dev \
  review-local main HEAD --repo-root /repo \
  --image grom-codex:dev
rm -rf "$state"
```

- `-v "$PWD:/repo:ro"`: your checkout is only read. GROM copies the two revisions into its own snapshot and never writes to the repository. `$PWD` must be a primary Git checkout: in a linked `git worktree`, `.git` is a file pointing to a Git directory outside `/repo`, which the container cannot see. Also bind-mount any host files passed to `--task-file`, `--author-notes-file`, `--prior-review`, `--artifact`, or `--config` (for example `-v "$PWD/brief.md:/work/brief.md:ro"`) and pass their in-container paths.
- `-v "$state:$state"` with `GROM_HOST_STATE_PATH`: the coordinator starts sibling provider and compute containers through the Docker socket, and they bind-mount the snapshot by host path, so the scratch directory must have the same path on the host and in the container. Use an isolated directory, never the state directory of a running GROM instance. Everything the run creates there is removed when it ends.
- `--user`: the snapshot and the read of your checkout happen as you. Git refuses to read a repository owned by another user.
- `--group-add "$docker_gid"`: lets that user reach the Docker socket. The group is read from inside a container because that is where the coordinator opens the socket; on macOS (OrbStack, Docker Desktop) the host path is a link to a per-user socket, so `stat` on the host reports a different owner.
- `-v /var/run/docker.sock:/var/run/docker.sock`: gives the container control of the host Docker daemon. This is the same trust the Compose deployment already requires.

Claude with an API key: replace `-e OPENAI_API_KEY` with `-e ANTHROPIC_API_KEY` and use `--image grom-claude:0.28.1` (the image is built locally and never pulled). For the `messages_api` runtime, mount a configuration that sets `engine.providers.claude.runtime: messages_api`, pass it with `--config`, and use the Messages image instead.

Codex with your own ChatGPT subscription, for a personal local run on your own machine only: create a dedicated auth-only profile directory (`chmod 700 "$codex_profile"`, containing only `auth.json` and no `config.toml` so user MCP servers never enter the review sandbox), replace `-e OPENAI_API_KEY` with the two lines below (mounted at the same path on host and in the coordinator container), and add `--engine codex --credential subscription` after `review-local main HEAD`. `review-local` mounts that directory directly and holds an exclusive lock (`.grom-profile.lock`) until the provider container stops, preventing single-use refresh-token races (`--lock-wait <seconds>` waits instead of failing fast). A subscription may not offer the default review model: when the run fails with `The '<model>' model is not supported when using Codex with a ChatGPT account`, pass a model your plan lists, for example `--model gpt-6-sol`. This is a personal local test-drive with your own Codex profile; for a shared GitHub App deployment use `credential: api_key` (see [`docs/compliance.md`](docs/compliance.md)).

```bash
  -v "$codex_profile:$codex_profile" \
  -e GROM_LOCAL_CODEX_PROFILE="$codex_profile" \
```

### Run from a Source Checkout

With Node.js 26 on the host, from a GROM checkout:

```bash
npm ci && npm run build
node dist/cli.js review-local <base> <head> --repo-root <path> --image grom-codex:dev
```

GROM invokes only a trusted Docker CLI: `/usr/local/bin/docker` on macOS (signed OrbStack entry only), and `/usr/local/bin/docker` or `/usr/bin/docker` on Linux (root-owned, non-writable regular file). With any other setup (for example Docker Desktop on macOS), use the container run above.

### Options, Exit Codes, and Output

Flags accept `--flag value` and `--flag=value`, in any position relative to `<base>` and `<head>`. `<base>` and `<head>` are any Git revisions (branch, tag, `HEAD~1`, SHA) of the repository.

| Flag | Default | Meaning |
| :--- | :--- | :--- |
| `--head <rev>` | positional `<head>` | Committed head revision (mutually exclusive with positional `<head>`, `--staged`, and `--working-tree`) |
| `--staged` | off | Review a synthetic snapshot of the staged Git index parented to `HEAD` |
| `--working-tree` | off | Review tracked working-tree changes over the index, parented to `HEAD` |
| `--include-untracked` | off | Include non-ignored untracked regular files (requires `--working-tree`) |
| `--repo-root <path>` | current directory | Local Git repository to review |
| `--engine codex\|claude` | from the environment | Provider. Without the flag (API-key mode only): Codex when only `OPENAI_API_KEY` is set, Claude when only `ANTHROPIC_API_KEY` is set, an error when neither or both are set |
| `--credential api_key\|subscription\|gateway` | `api_key` (or with `--engine` and `--config`, the config's `gateway`/`api_key`; `subscription` always requires `--credential subscription`) | `api_key`: `OPENAI_API_KEY` / `ANTHROPIC_API_KEY`. Codex `subscription`: dedicated auth-only profile (`--codex-profile` or `GROM_LOCAL_CODEX_PROFILE`, mode `0700` with `auth.json` and no `config.toml`). Claude `subscription`: the existing directory `GROM_CLAUDE_HOME`. Claude `gateway`: `ANTHROPIC_BASE_URL` of an operator-controlled Anthropic-compatible gateway plus a gateway-issued `ANTHROPIC_AUTH_TOKEN` (optional `GROM_CLAUDE_GATEWAY_CA`); with the `agent_sdk` runtime `review-local` also accepts `CLAUDE_CODE_OAUTH_TOKEN` in place of it, but that variable is not a substitute for a gateway-issued credential (see [`docs/providers.md`](docs/providers.md) and [`docs/compliance.md`](docs/compliance.md)), and with the `messages_api` runtime an `x-api-key` or `authorization` header in `ANTHROPIC_CUSTOM_HEADERS` can take the token's place. The `messages_api` runtime has no `subscription`. Codex has no `gateway`. `subscription` and `gateway` require `--engine` |
| `--codex-profile <dir>` | `GROM_LOCAL_CODEX_PROFILE` | Dedicated auth-only Codex profile directory for `--credential subscription` (locked exclusively until container shutdown) |
| `--lock-wait <seconds>` | `0` (fail fast) | Seconds to wait when the Codex subscription profile is locked by another run |
| `--model <id>` | `engine.providers.<provider>.models.review` | Model (built-in: `gpt-6.2-sol` / `claude-opus-5-5`) |
| `--effort low\|medium\|high\|xhigh` | `engine.providers.<provider>.effort.review` | Reasoning effort (built-in: `high`) |
| `--config <path>` | built-in defaults | Instance configuration, the same YAML as `GROM_CONFIG_PATH`; also the source of the Claude `runtime` |
| `--language en\|ru` | `output.language` | Output language. With `output.language: auto` and no flag, the language follows the supplied task and author notes, and is `en` without them |
| `--task-file <path>` | none (intent `missing`) | UTF-8 file with the task brief: what the change must achieve, scope boundaries, and pointers to specifications in the repository. It becomes the stated intent (`operator_task`) as untrusted operator input and never overrides exact-base instructions |
| `--author-notes-file <path>` | none | UTF-8 file with the author's notes and claims (what was done or tested). They are untrusted claims to verify: never the intent, never evidence, never an override of exact-base policy |
| `--artifact <path>` | none | Repeatable PNG screenshot (up to 20 files, 3.75 MB/file, 16 MiB total, 8,000 px/side) for `artifact_view` (`operator_artifact` provenance; subject to Invariant 7) |
| `--prior-review <path>` | Round 1 | Previous successful `--format json` result for the same repository label and base commit. The next round still inspects the full merge-base diff and reports the fate of prior findings. Save that round's JSON to continue the sequence. |
| `--format markdown\|json` | `markdown` | Output format on stdout |
| `--image <ref>` | `ghcr.io/onecraft-ai/grom-codex:<version>` / `grom-claude:<version>` (Claude `agent_sdk`) / `ghcr.io/onecraft-ai/grom-claude-messages:<version>` (Claude `messages_api`) | Provider image: tag, `<repo>@sha256:<digest>`, or `sha256:<image id>`. A Claude image must fit the configured runtime by its `org.onecraft-ai.grom.claude-runtime` label |
| `--compute-image <ref>` | the provider image | Offline image for repository tools |
| `--pull` | off | Pull an image that is absent locally instead of failing |
| `--memory-mb <int>` | `sandbox.memoryBytes` | Container memory limit in MiB |
| `--cpus <num>` | `sandbox.cpus` | Container CPU limit |
| `--pids-limit <int>` | `sandbox.pidsLimit` | Container PID limit |
| `--repository <owner/name>` | `local/repository` | Label in the review identity; never triggers a GitHub request |

Exit codes: `0` a review was produced, whatever its verdict; `1` technical failure (`review-local failed: <reason>` on stderr, plus the `local-review.v1` `status: "failed"` JSON object on stdout when `--format json` is set, and empty stdout for Markdown); `2` usage error (usage on stderr). Progress and diagnostics always go to stderr.

- **Markdown** (default): the same Review body GROM posts on a pull request, then an `Inline findings` section with each inline comment under its `path:line`, then a `Local run` footer with the verdict, reason codes, revision and merge base, provider, model, effort, and credential mode, image IDs, the tool-call breakdown, duration, tokens, cost shown as unmeasured, and the declared missing pull request context.
- **JSON** (`--format json`): exactly one JSON document on stdout conforming to [`schemas/local-review.v1.schema.json`](schemas/local-review.v1.schema.json), with `schemaVersion`, `round`, `headKind`, `verdict`, `reasonCodes`, `repository`, `baseSha`, `headSha`, `mergeBaseSha`, `policyHash`, `configurationHash`, `engine`, `usage`, `toolCalls`, `durationMs`, `passes`, `context`, `findings`, `suppressedFindings`, `carriedPriorFindings`, `delta`, `inlineComments`, `markdown`, and `diagnostics`; see [docs/local-stand.md](docs/local-stand.md#review-local-json-output) for field semantics and an example. Cost is not measured: `usage.costMicrounits` is `null` and `usage.costMeasured` is `false`. `findings` holds the findings that entered the verdict; `suppressedFindings` holds each quarantined one as `{ reason, finding }`, where `reason` is a policy-citation code or `rejected_candidate` for a finding whose typed location or evidence failed validation.

### What to Expect

- Each run executes exactly one review pass. When the configuration sets `review.passes` higher, the output says so instead of presenting one pass as a multi-pass result.
- The repository's exact-base `.grom/grom.yaml` and instruction files (`AGENTS.md`, `CLAUDE.md`, `.grom/sources.md`) apply exactly as in production.
- Time and token budgets come from the configuration (by default 30 minutes and 1,000,000 tokens).
- The review consumes real provider usage on your key or subscription.
- The verdict and findings are model output validated by the coordinator, not a CI gate.

## Review an implementation plan locally

```sh
grom review-plan --repo . --base main --plan-file plan.md --task-file task.md --engine codex
```

The command reviews the plan before implementation. It reads a single committed base and verifies the plan's repository claims against that revision. With no `--base`, it checks the locally stored `origin/HEAD`, `main`, and `master` before falling back to `HEAD`. It uses the same local provider images and API-key or subscription credentials as `review-local`.

The default Markdown report includes findings, prerequisites, open questions, and coverage with repository citations. Use `--json` for the `plan-review.v1` success or technical failure envelope. Exit code 0 means an assessment was produced with verdict `approve`, `revise`, or `insufficient_evidence`. Technical failures exit 1 and usage errors exit 2. Run `grom review-plan --help` for all options.

## Reproducible Local Benchmarks (`grom review-local`)

These are eight sequential single-pass `grom review-local` runs over historical commit ranges of this repository, with every measured result listed, including the run that missed a real bug and the two that produced no review. Each run used the Codex provider with a ChatGPT subscription (`chatgpt_subscription`), model `gpt-6-sol`, `high` effort, GROM runner commit `5490559` (first row) or `0a2af8c` (rows 2–8), and local `grom-codex:dev` image `sha256:ec0247378417aabfd9684349ebde66835161f805cb04c6546ff4376f88f17c55`. A local run has no pull request description, so each review declared intent as missing.

From a GROM source checkout (`npm ci && npm run build`, plus `docker build -t grom-codex:dev -f docker/codex.Dockerfile .`):

```bash
node dist/cli.js review-local <base> <head> --engine codex --credential subscription --codex-profile <auth-only-dir> --model gpt-6-sol --image grom-codex:dev --format json
```

Once `0.28.1` release images are published, you can run the same arguments from `ghcr.io/onecraft-ai/grom:0.28.1` as shown in [Run from the Container](#run-from-the-container-no-nodejs-on-the-host) with `--image ghcr.io/onecraft-ai/grom-codex:0.28.1`.

| Revision range (`onecraft-ai/grom`) | Change under review | Outcome | Tool calls | Duration | Weighted tokens (uncached input / cache-read input / output / reasoning) | Cost |
| :--- | :--- | :--- | :---: | :---: | :---: | :--- |
| `25f2590..4633528` (PR #1) | Gateway token redaction fix (`src/serve.ts`) | `CHANGES_REQUIRED`: flagged a gateway-token scrubbing defect at `src/serve.ts:572` | 69 | 174.7 s | 6,277 (4,257 / 104,192 / 1,377 / 643) | unmeasured (subscription) |
| `4633528..129568f` (PR #2) | English review output configuration | `CLEAN`, as expected for this change | 28 | 95.3 s | 2,483 (461 / 55,936 / 1,534 / 488) | unmeasured (subscription) |
| `129568f..90d26ed` (PR #3) | Direct `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` authentication | `CLEAN`, the same outcome as the live review of PR #3 | 78 | 250.6 s | 1,827 (298 / 135,936 / 1,222 / 307) | unmeasured (subscription) |
| `90d26ed..b7d3f1a` (PR #4, round 1 head) | GHCR release workflow and container-first `init` | No review: CLI exited `1` with `process_failed` (container exited `137`) after the runtime perimeter refused an undeclared Codex `mcpToolCall` builtin item | n/a | n/a | n/a | n/a |
| `30a1f0f..c4bd496` (PR #5, round 1 head) | `grom review-local`, initial head | `CLEAN`, with one policy finding quarantined as `policy_citation_not_verbatim`. **Missed** the single-use `auth.json` refresh bug that the live two-pass review with web search caught on [PR #5](https://github.com/onecraft-ai/grom/pull/5) | 46 | 198.1 s | 4,291 (413 / 103,040 / 2,326 / 1,552) | unmeasured (subscription) |
| `5490559..733eaa5` (PR #6, round 1 head) | `init --github-app` and `discover-repos` | No review: CLI exited `1` before inference because a synthetic PEM private-key header in a test fixture tripped the `secretFreeReviewOutput` guard on the diff | n/a | n/a | n/a | n/a |
| `45caa4b..5dda539` (PR #7, round 1 head) | `ROADMAP.md` and `docs/contributing-providers.md` | `CHANGES_SUGGESTED`: caught the wrong `EngineExecutionError` usage fields in `docs/contributing-providers.md` | 64 | 119.7 s | 1,891 (385 / 96,768 / 1,096 / 410) | unmeasured (subscription) |
| `45caa4b..0a2af8c` (PR #7, merged) | Merged `ROADMAP.md` and provider guide | `CHANGES_SUGGESTED`: flagged `ROADMAP.md` for presenting the `grom-codex` GHCR image as already published before the `0.17.0` release | 54 | 103.8 s | 1,678 (403 / 97,408 / 937 / 338) | unmeasured (subscription) |

How to read the table:

- **The revision ranges and runner commits are exact; model behavior and newer `:dev`/release builds can differ.** Running the same revision range on a newer GROM checkout or provider image exercises the same contract with that build's behavior, and even on the same build model tool calls, tokens, duration, and findings are non-deterministic single observations rather than averages.
- **Weighted tokens** are uncached input plus output plus reasoning tokens. Cache-read input is shown separately and is not part of the weighted total.
- **Cost is `unmeasured (subscription)`.** GROM reports no monetary cost measurement for these runs, and `review-local` reports cost as unmeasured rather than zero: `usage.costMicrounits` is `null` and `usage.costMeasured` is `false` ([Review Invariant 27](docs/product/review-invariants.md)).
- **A single-pass local run is not the live GitHub review.** These runs used `gpt-6-sol` for one pass with no pull request description, linked issue, or discussion. The live `grom/review` runs linked in [See GROM in Action](#see-grom-in-action) used `claude-opus-5-5` for two independent passes with the full pull request context. The PR #5 row shows the difference: the single-pass local run came back `CLEAN`, while the live review confirmed the `auth.json` refresh bug with a web search and reported it.
- **Failed runs are listed, not hidden.** The PR #4 and PR #6 rows ended without a review and without usage figures: the first as a technical `process_failed` when the runtime refused a provider builtin tool item it does not allow, the second before any inference when the secret guard rejected the prepared input.

## Quick Start

To try a review on your own repository before installing the GitHub App, see [5-Minute Local Test-Drive](#5-minute-local-test-drive).

> **Release images start with `0.17.0`.** `0.17.0` is the first release published to GHCR: the coordinator `ghcr.io/onecraft-ai/grom:0.17.0` and the Codex provider `ghcr.io/onecraft-ai/grom-codex:0.17.0`. Releases after `0.17.0` also publish the Claude Messages provider `ghcr.io/onecraft-ai/grom-claude-messages`. Each GitHub Release from `0.17.0` on lists the pinned `sha256` digests of its images in its notes; `0.16.0` predates that workflow and has no GHCR images. For an unreleased checkout, or a version whose GitHub Release is not published yet, follow [Building from Source (or Pre-Release Checkout)](#building-from-source-or-pre-release-checkout) in place of steps 1 and 2.

### 1. Scaffold an Instance Directory

The host needs only Docker Engine and Docker Compose v2. Copy the pinned coordinator reference `ghcr.io/onecraft-ai/grom@sha256:<digest>` from the notes of a [GitHub Release](https://github.com/onecraft-ai/grom/releases) (the same image is also tagged `ghcr.io/onecraft-ai/grom:<version>`, for example `:0.28.1` for release `v0.28.1`) and run `init` from it to generate a self-contained instance layout (`config/grom.yaml`, `config/repositories.json`, `.env.example`, `compose.yaml`, `compose.claude.yaml`, `data/`, and `secrets/`):

```bash
mkdir -p grom-instance
docker run --rm --user "$(id -u):$(id -g)" \
  -v "$PWD/grom-instance:/out" \
  ghcr.io/onecraft-ai/grom@sha256:<digest> \
  init --directory /out --host-state-path "$PWD/grom-instance/data"
```

To register the GitHub App in the same step instead of creating it by hand, run this in place of the `init` above (after the same `mkdir`). The browser runs on the host, so publish the callback port on loopback and let the server bind all interfaces inside the container:

```bash
docker run --rm --user "$(id -u):$(id -g)" \
  -p 127.0.0.1:8788:8788 \
  -v "$PWD/grom-instance:/out" \
  ghcr.io/onecraft-ai/grom@sha256:<digest> \
  init --directory /out --host-state-path "$PWD/grom-instance/data" \
  --github-app --bind-host 0.0.0.0 --port 8788 --public-port 8788 \
  --webhook-url https://grom.example.com/webhooks/github
```

Open the `http://127.0.0.1:8788/start/<token>` URL it prints (valid for this run only), confirm the App on GitHub, then install the App on your repositories from its **Install App** page (`<htmlUrl>/installations/new`). GROM writes the App key and webhook secret to `secrets/` and creates `.env` with `GROM_GITHUB_APP_ID` filled in. Running plain `init` again later is harmless: it never overwrites existing files. Options, the manual alternative, and the required permissions are in [`docs/self-hosting.md`](docs/self-hosting.md#1-create-the-github-app).

Inside the container `init` sees the instance only as the bind mount `/out`, so `--host-state-path` tells it where `data/` lives on the Docker host. It is written to `GROM_HOST_STATE_PATH` in `.env.example`, together with the database, log, and provider-home paths derived from it. The path must be absolute and free of whitespace and of `$ : , ' " \ #`, which Compose would reinterpret in `.env` or in the bind mount; `init` refuses such a path before creating anything.

*(Alternatively, copy [`deploy/reference/`](deploy/reference/README.md), where the Compose service is named `coordinator`.)*

### 2. Pull the Pinned Images

The GitHub Release notes of each version list the pinned multi-arch references `ghcr.io/onecraft-ai/grom@sha256:<digest>` and `ghcr.io/onecraft-ai/grom-codex@sha256:<digest>`, and in releases after `0.17.0` also `ghcr.io/onecraft-ai/grom-claude-messages@sha256:<digest>`. Pull the ones you use explicitly: the coordinator starts provider and compute containers with `--pull never`, so nothing pulls a provider image for you.

```bash
cd grom-instance
docker pull ghcr.io/onecraft-ai/grom@sha256:<digest>
docker pull ghcr.io/onecraft-ai/grom-codex@sha256:<digest>
docker pull ghcr.io/onecraft-ai/grom-claude-messages@sha256:<digest>   # Claude messages_api only
```

The optional Claude provider runs in one of two images, and `GROM_CLAUDE_IMAGE` must match `engine.providers.claude.runtime`. With `runtime: messages_api`, use the pulled `grom-claude-messages` reference. The default `agent_sdk` runtime needs `grom-claude`, the one image you build yourself: it installs the proprietary `@anthropic-ai/claude-agent-sdk`, so GROM does not distribute it (see [`NOTICE`](NOTICE)). Point `GROM_CLAUDE_CONTEXT` at the release commit (the Release notes give the exact SHA) or at an absolute path to a local checkout, build with the generated `compose.claude.yaml`, and keep the printed `sha256:...` image ID for `GROM_CLAUDE_IMAGE`:

```bash
GROM_CLAUDE_CONTEXT=https://github.com/onecraft-ai/grom.git#<40-char-sha> \
  docker compose -f compose.claude.yaml --profile claude build claude-image
docker image inspect --format '{{.Id}}' grom-claude:0.28.1
```

### 3. Configure & Start the Stack

```bash
[ -e .env ] || cp .env.example .env   # keeps the .env created by --github-app
# Set OPENAI_API_KEY (Codex) and/or ANTHROPIC_API_KEY (Claude),
# GROM_UID=$(id -u), GROM_GID=$(id -g), DOCKER_GID, GROM_GITHUB_APP_ID (set by --github-app),
# GROM_CODEX_IMAGE=ghcr.io/onecraft-ai/grom-codex@sha256:<digest> (digest required),
# GROM_IMAGE=ghcr.io/onecraft-ai/grom@sha256:<digest> (required: compose.yaml has no default image),
# uncomment GROM_CLAUDE_IMAGE=sha256:<image-id> if you built the Claude image (agent_sdk)
# or set it to ghcr.io/onecraft-ai/grom-claude-messages@sha256:<digest> (messages_api),
# and, for a manually created App, place its private key & webhook secret in ./secrets/.
docker run --rm --user "$(id -u):$(id -g)" \
  -v "$PWD:/out" \
  ghcr.io/onecraft-ai/grom@sha256:<digest> \
  discover-repos --directory /out --output /out/config/repositories.json --force
docker compose up -d
```

`discover-repos` replaces the placeholder `config/repositories.json` with the repositories the App's installation can access, looked up with only the App ID and private key. Pass `--repo owner/name` to serve a subset (required above 100 repositories) and `--installation-id <id>` when the App has several installations; see [`docs/self-hosting.md`](docs/self-hosting.md#4-configure-env-and-configrepositoriesjson) for all options and the manual format.

The generated `config/grom.yaml` connects both providers with `credential: api_key` (Claude stays disabled until you set `enabled: true`, and runs on the default `agent_sdk` runtime unless you set `runtime: messages_api`). Keep `.env` at mode `0600` and never commit it. Keep `credential: api_key` for a GitHub App deployment; for Claude, an operator-controlled Anthropic-compatible `gateway` is the alternative. The other credential modes and their constraints are described in [`docs/providers.md`](docs/providers.md) and [`docs/compliance.md`](docs/compliance.md).

See [`docs/self-hosting.md`](docs/self-hosting.md) for GitHub App permissions, webhook events, manual App creation, reverse-proxy setup (`Caddyfile.fragment`), and image provenance verification.

### Building from Source (or Pre-Release Checkout)

Use this path for forks, air-gapped hosts, any unreleased commit, or a version whose GitHub Release is not published yet. It needs only Docker and Git (the Dockerfiles are multi-stage, so no Node.js on the host) and replaces steps 1 and 2:

```bash
git clone https://github.com/onecraft-ai/grom.git
docker build -t grom:local grom
docker build -f grom/docker/codex.Dockerfile -t grom-codex:local grom
mkdir -p grom-instance
docker run --rm --user "$(id -u):$(id -g)" \
  -v "$PWD/grom-instance:/out" \
  grom:local \
  init --directory /out --host-state-path "$PWD/grom-instance/data"
docker image inspect --format '{{.Id}}' grom-codex:local
```

Add `-p 127.0.0.1:8788:8788` and the `--github-app` options from step 1 to that `init` to register the App the same way. Then continue with step 3 from `cd grom-instance`, using `grom:local` for `discover-repos` and the local images in `.env`: `GROM_IMAGE=grom:local` and `GROM_CODEX_IMAGE=sha256:<image-id>`, the ID printed by the last command (provider images are accepted only by digest or image ID, never by tag). For the optional Claude image, set `GROM_CLAUDE_CONTEXT` to the absolute path of the `grom` checkout instead of the Git URL.

### 4. Verify with Operator Diagnostics

Run configuration and runtime checks against that same Compose project (`grom` in `grom init`, or `coordinator` in `deploy/reference/compose.yaml`):

```bash
docker compose run --rm --no-deps grom validate
docker compose run --rm --no-deps grom explain-config
docker compose run --rm --no-deps grom doctor
```

### 5. Evaluate Review Quality Locally

This is the maintainer stand for measuring review-quality changes against recorded or placeholder pull request context; to try a review on your own repository, use [`grom review-local`](#5-minute-local-test-drive) instead. From a GROM checkout with Node.js 26 (see [`CONTRIBUTING.md`](CONTRIBUTING.md)), verify deterministic source and context assembly first, or run full agentic reviews with digest-pinned stand images (`GROM_STAND_CODEX_IMAGE` / `GROM_STAND_CLAUDE_IMAGE` and `GROM_STAND_COMPUTE_IMAGE`; `GROM_STAND_CLAUDE_RUNTIME=messages_api` selects the Claude Messages runtime instead of the default `agent_sdk`):

```bash
npm run stand -- <base-sha> <head-sha> --repo-root=/path/to/repo --stage=source
npm run stand -- <base-sha> <head-sha> --repo-root=/path/to/repo --stage=context
```

See [`docs/local-stand.md`](docs/local-stand.md).

## Configuration

Instance operators configure providers, credentials, routing, and defaults in **`config/grom.yaml`** (see [`deploy/reference/grom.example.yaml`](deploy/reference/grom.example.yaml) and [`docs/providers.md`](docs/providers.md)).

Repositories customize review behavior and output preferences within instance bounds via **`.grom/grom.yaml`** on the base branch (validated strictly against [`schemas/grom-config.v1.schema.json`](schemas/grom-config.v1.schema.json)):

```yaml
version: 1

output:
  language: en # en | ru | auto
  visualStyle: expressive # expressive | restrained

review:
  enabled: true # Set to false (with triage.enabled: false) for queue-only repositories
  passes: 2
  publicationMode: shadow # shadow | enforce
  sections:
    status: true
    context: true
    delta: true

queue:
  enabled: true
  mode: shadow # shadow | canary | active
  optIn:
    commands: true
    label: grom:queue
  batch:
    minSize: 1
    maxSize: 3
  lanes:
    depth: 2
  checkRun:
    enabled: true
```

Refer to [`docs/configuration.md`](docs/configuration.md) and [`docs/providers.md`](docs/providers.md) for all schema fields, instance-level `engine:` routing examples, and provider requirements.

## Slash Commands

Control GROM directly from GitHub issue and PR comments (alongside automatic GitHub webhook event handling):

| Command | Context | Action |
| :--- | :--- | :--- |
| `/grom review` | Pull Request | Trigger an agentic code review on the current head SHA |
| `/grom triage` | Issue | Run issue triage analysis and draft an implementation specification if `ready_for_specification` |
| `/grom queue` | Pull Request | Opt the pull request into the merge queue at its current head SHA |
| `/grom queue remove` / `cancel` | Pull Request | Opt the pull request out (overrides the opt-in label until re-queued) |
| `/grom queue status` | Pull Request | Refresh the `grom/queue` Check Run when enabled in `canary` or `active`. The command leaves membership unchanged and posts no reply. |

## Documentation

| Document | Purpose |
| :--- | :--- |
| [`CONSTITUTION.md`](CONSTITUTION.md) | Highest-authority engineering, safety, and honesty principles |
| [`docs/self-hosting.md`](docs/self-hosting.md) | End-to-end Docker deployment, GitHub App setup, and operations |
| [`docs/configuration.md`](docs/configuration.md) | `.grom/grom.yaml`, repository registry, and environment variables |
| [`docs/providers.md`](docs/providers.md) | Claude and Codex container engines, models, and auth modes |
| [`docs/compliance.md`](docs/compliance.md) | Provider credential modes, provider terms, and project independence |
| [`docs/contributing-providers.md`](docs/contributing-providers.md) | How to add a provider adapter: integration surface, invariants, and verification |
| [`docs/architecture.md`](docs/architecture.md) | Runtime pipeline, trust boundaries, SQLite outbox, and isolation |
| [`docs/product/review-invariants.md`](docs/product/review-invariants.md) | Behavioral PR review contract |
| [`docs/product/issue-flow.md`](docs/product/issue-flow.md) | Issue triage and specification workflow |
| [`docs/product/request-lifecycle.md`](docs/product/request-lifecycle.md) | End-to-end webhook, queue, execution, and publication lifecycle |
| [`docs/local-review.md`](docs/local-review.md) | Operator guide for `grom review-local` and `grom review-plan` |
| [`docs/local-stand.md`](docs/local-stand.md) | Maintainer evaluation stand and how it differs from `grom review-local` |
| [`docs/decisions/grom-queue-architecture.md`](docs/decisions/grom-queue-architecture.md) | GROM Queue architectural decisions and trust boundaries |
| [`docs/specs/grom-queue/README.md`](docs/specs/grom-queue/README.md) | GROM Queue state machine, git ORT, transport, and failure-mode specs |
| [`ROADMAP.md`](ROADMAP.md) | Directional priorities and constitutional non-goals |
| [`CHANGELOG.md`](CHANGELOG.md) | Release notes and unreleased changes |

## Contributing & Governance

We welcome issues, bug reports, and pull requests! Please read [`CONTRIBUTING.md`](CONTRIBUTING.md) and our [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) before opening a PR. [`ROADMAP.md`](ROADMAP.md) shows where the project is heading, and [`docs/contributing-providers.md`](docs/contributing-providers.md) explains how to add a provider adapter.

Contributors need Node.js 26. All commits require a Developer Certificate of Origin sign-off (`git commit -s`), and local changes must pass:

```bash
npm run agent:check && npm test && npm run lint && npm run format:check
```

## Security

If you discover a security vulnerability in GROM, please report it privately as described in [`SECURITY.md`](SECURITY.md) (`security@onecraft.ai`) rather than opening a public issue.

## License

Licensed under the [Apache License, Version 2.0](LICENSE). See [`NOTICE`](NOTICE) for attribution details.
