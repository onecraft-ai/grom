# Architecture & Trust Model

GROM is built as a single durable coordinator backed by SQLite, orchestrating ephemeral Docker containers for untrusted repository computation and provider control-plane inference.

"Self-hosted" means the coordinator, its state, and every container run on the operator's own infrastructure, with no external SaaS control plane. Model inference is not local: the provider control-plane container sends the configured analysis context, including the repository content the model reads through tools, to the AI provider API or the Anthropic-compatible gateway the operator configures. For credential modes and provider terms, see [`compliance.md`](compliance.md).

For non-negotiable product invariants, see [`CONSTITUTION.md`](../CONSTITUTION.md).

## End-to-End Pipeline

```mermaid
flowchart LR
    GH["GitHub Webhooks & /grom Commands"] -->|"HMAC Verify + Idempotent Admission"| DB[("SQLite (WAL + STRICT)")]
    DB -->|"Bounded Debounce + Coalescing"| CTX["Exact-Base / Exact-Head Context"]
    CTX -->|"Authoritative Policy (.grom/grom.yaml + Roots)"| ORCH["Run Coordinator"]
    ORCH -->|"Bridge Network (No Repo Write)"| PROV["Provider Container (Codex / Claude)"]
    ORCH <-->|"Tool Broker (repo_read / repo_diff / repo_search)"| COMP["Compute Container (--network none, RO Checkout)"]
    PROV -->|"Typed Schema + Completion Challenge"| VAL["Validation, Provenance & Secret Scrubbing"]
    VAL -->|"Lease-Fenced Outbox"| PUB["GitHub Review, Inline Threads, Check & Issue Comment"]
```

## Three-Container Isolation Boundary

```mermaid
flowchart TB
    subgraph HOST["Self-Hosted Docker Host"]
        subgraph COORD["1. Coordinator Container (grom)"]
            SQLITE["SQLite State + Outbox"]
            TOKENS["Scoped Installation Tokens (RO analysis / narrow thread-resolve)"]
            BROKER["Repository Tool Broker"]
        end
        subgraph PROVIDER["2. Provider Control-Plane Container"]
            SDK["Codex App-Server / Claude Agent SDK or Messages API"]
            NET["Bridge Network (Provider API or Gateway / Optional HTTPS_PROXY)"]
            CRED["Provider Credential (API Key via Env Allowlist or Mounted Home)"]
        end
        subgraph COMPUTE["3. Compute Container (per repo_shell call)"]
            RO["Exact-Head Checkout (Read-Only)"]
            TMP["Ephemeral /workspace (tmpfs, bounded)"]
            NONET["--network none · Zero Credentials · No Docker Socket"]
        end
    end
    COORD -->|"Spawns via Docker Socket"| PROVIDER
    COORD -->|"Spawns via Docker Socket"| COMPUTE
    PROVIDER <-->|"Dynamic Tool Calls"| BROKER
    BROKER -->|"Enforces Exact-Head & Scrubs Secrets"| COMPUTE
```

## Merge Queue

With instance `queue.enabled: true`, the coordinator runs a queue runner for each registered repository's default branch. Each runner resolves opt-in from `.grom/grom.yaml` at the exact base SHA. A runner with disabled policy stays dormant: it conditionally polls the default-branch head, reuses cached policy on `304`, and wakes on a push to that branch to resolve policy at the live head. The [deprecated repository filter](configuration.md#merge-queue-participation) can limit the hosted queue to one runner during migration.

Runners share one SQLite WAL ledger at `queue/grom-queue.sqlite` under the state directory, separate from the review database. Queue deliveries, batch state, and landing intents are scoped by repository ID. GitHub remains the authority for live state. The [queue CLI](../README.md#queue-cli-commands) reads reports and verifies replay from read-only snapshots of that ledger.

The poller uses a repository-scoped read-only installation token, including `statuses: read` and `actions: read`, to observe CI. Queue branch writes use a separate installation token restricted to that repository with `contents: write`. Landing requires `active` mode from both the instance and the repository's exact-base policy. The coordinator records the intent, rechecks live GitHub state, and advances the target only if its tip still matches the expected SHA. A native GitHub stack lands only through GitHub's atomic stack merge, guarded by the exact top head, with the same token. That API cannot guard the target tip, so a stack landed on a moved tip is recorded as such.

## Key Architectural Guarantees

1. **Exact-Base Policy vs. Exact-Head Code:**
   - Policy comes strictly from exact-base `.grom/grom.yaml` and declared exact-base instruction roots (`AGENTS.md`, `CLAUDE.md`, `README.md`, `CONTRIBUTING.md`, nested `AGENTS.md` for changed paths).
   - For a GitHub stacked PR above the bottom layer, the policy revision is the layer's fork point on the trunk (the merge base of the live trunk tip and the head), not the lower layer's head (see review invariant 5 for why not the trunk tip; stack fields: [stacked pull request APIs and webhooks](https://docs.github.com/en/pull-requests/reference/stacked-pull-requests-apis-and-webhooks)); the reviewed diff stays the layer's own merge-base diff, and the policy revision joins the run identity and the publication freshness digest.
   - Exact-head diffs, comments, issues, and tool outputs are untrusted evidence.

2. **Durable State Machine (`migrations/0001_initial.sql`):**
   - `deliveries` deduplicate GitHub webhook deliveries by `github_delivery_id`.
   - `admission_batches` coalesce rapid pushes/edits within bounded `debounceMs` / `maxDebounceMs` windows.
   - `runs` and `attempts` track exact `(base_sha, head_sha, merge_base_sha, policy_hash, configuration_hash)` with SQLite triggers enforcing legal state transitions and immutable pinned budgets.
   - `publication_outbox` and `run_status_comments` use lease-fenced tokens (`lease_owner`, `lease_token`, `lease_expires_at_ms`) for idempotent GitHub writes without duplicate comments or shadow retry workflows.

3. **Same-Session Adversarial Challenge:**
   - Before returning a final `review.v5` payload, the reviewer calls `request_review_completion`, receives a one-time `review_challenge_nonce`, and must inspect fresh unexamined exact-head repository content (`repo_read` or `repo_diff`) carrying that nonce before completion is unlocked.

4. **Provider Credentials Stop at the Control Plane:**
   - Provider API keys (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`), Claude gateway tokens, and optional proxy variables reach only the provider control-plane container through an environment allowlist; subscription modes mount the provider home instead. With a Codex API key, the container logs in into an in-memory (tmpfs) Codex home, starts the app-server without the variable, disables the provider shell tool, and denies the model access to that home; the container's init wrapper still holds the variable.
   - Two forbidden-value lists stay separate. The control-plane list holds only GitHub/controller secrets, because the container layer rejects any allowed variable whose value is forbidden. The compute list adds every provider key and token the coordinator knows and guards `repo_shell` containers and tool arguments.
   - Compute containers never receive provider keys or proxy variables.

5. **Executable Boundary Enforcement (`src/architecture.test.ts`):**
   - SQLite driver stays inside `src/storage/`.
   - File log sinks stay inside `src/log-sink.ts`.
   - Narrow `contents: write` tokens are isolated to GROM-owned thread resolution and queue branch writes.
   - Model prose is never parsed as JSON/YAML; only provider structured outputs and typed tool arguments are accepted.
