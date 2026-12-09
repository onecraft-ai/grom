# Engine Providers & Routing

GROM runs inference behind a single provider-neutral `EngineAdapter` boundary (`src/engines/contract.ts`). **Codex** and **Claude** receive identical repository tools, completion challenges, and quality instructions, and satisfy the same canonical output contracts (`review.v5`, `issue-analysis.v1`, `issue-specification.v2`).

Neither provider is mandatory: you can run Codex-only, Claude-only, or both side by side.

> **Before choosing a credential mode, read [`compliance.md`](compliance.md).** For a shared or team GitHub App deployment (`grom serve`), use `credential: api_key` (`OPENAI_API_KEY` / `ANTHROPIC_API_KEY`) or, for Claude, an operator-controlled Anthropic-compatible `gateway`. `compliance.md` records the maintainers' good-faith understanding of provider terms; it is not legal advice, and the providers' own terms govern and may change.

To add another provider, see [`contributing-providers.md`](contributing-providers.md); planned provider directions are listed in [`ROADMAP.md`](../ROADMAP.md).

## Supported Providers

### 1. Codex (`docker/codex.Dockerfile`)
- **Image:** Prebuilt multi-arch image `ghcr.io/onecraft-ai/grom-codex`, built from `docker/codex.Dockerfile`. Pin it by the digest listed in the GitHub Release notes and `docker pull` it explicitly (see [`self-hosting.md`](self-hosting.md#3-pull-the-container-images)).
- **Default models:** `gpt-6.2-sol` (`triage`, `specification`, `review`), effort `high` (supported: `low`, `medium`, `high`, `xhigh`)
- **Runtime:** `@openai/codex` (`codex-cli 0.174.0`) via `codex app-server`
- **Hosted web:** Native live web search (`web_search: "live"`) normalized through structured provider events
- **Credential modes (`engine.providers.codex.credential`):**
  - **`api_key` (recommended for GitHub App deployments):** Set `OPENAI_API_KEY` in the coordinator environment; `GROM_CODEX_HOME` is not needed. The Codex control-plane container logs in from the variable into an in-memory (tmpfs) Codex home, starts the app-server without the variable, disables the provider shell tool, and denies the model access to that home. `CODEX_HOME` and its `auth.json` stay in the container tmpfs and are never written into a host-mounted `codex-home`. The key still reaches host storage another way: Docker Engine persists each container's environment configuration, so treat the host Docker daemon state as containing secrets. The container's init wrapper also still holds the variable, so the boundary is that the model has no shell or file tool inside the control-plane container. ChatGPT quota is not readable in this mode, so the `quota.unreadable` invocation limits apply.
  - **`subscription`:** Mounts a pre-authenticated read/write `GROM_CODEX_HOME` (`codex-home`, mode `0700`); GROM reads the ChatGPT quota from it. For `grom review-local`, use a dedicated auth-only profile (`--codex-profile` / `GROM_LOCAL_CODEX_PROFILE`), which GROM locks exclusively (`.grom-profile.lock`) for the lifetime of the provider container so concurrent local runs do not race on single-use refresh tokens. In a shared `grom serve` deployment, every collaborator whose pull request or issue event triggers a run causes inference against the mounted Codex profile. That differs from a personal local `grom review-local` run with your own Codex profile on your own machine, where only you trigger inference. GROM does not recommend `subscription` for a shared GitHub App; see [`compliance.md`](compliance.md).
  - **Default when omitted:** `api_key`, the same value that `grom init` and `deploy/reference/grom.example.yaml` write. `subscription` applies only when the instance configuration sets `credential: subscription` explicitly.

### 2. Claude (`docker/claude.Dockerfile` or `docker/claude-messages.Dockerfile`)
- **Runtimes (`engine.providers.claude.runtime`):** Claude runs in one of two runtimes, each with its own provider image. `runtime` is instance-owned like `credential`: a repository `.grom/grom.yaml` that names a different value is rejected.
  - **`agent_sdk` (default):** `@anthropic-ai/claude-agent-sdk` (`0.3.337`) inside `grom-claude`. No prebuilt image is distributed, because the image installs the proprietary Agent SDK (see [`NOTICE`](../NOTICE)). Build it locally with `docker compose -f compose.claude.yaml --profile claude build claude-image` and pin the resulting image ID in `GROM_CLAUDE_IMAGE` (see [`self-hosting.md`](self-hosting.md#claude-provider-image-local-build)).
  - **`messages_api`:** the Apache-2.0 `@anthropic-ai/sdk` (`1.16.0`) Messages API inside the prebuilt multi-arch image `ghcr.io/onecraft-ai/grom-claude-messages`, built from `docker/claude-messages.Dockerfile`. Pin it by the digest listed in the GitHub Release notes and `docker pull` it explicitly (see [`self-hosting.md`](self-hosting.md#3-pull-the-container-images)).
  - **Image and runtime must match:** `GROM_CLAUDE_IMAGE` must point to the image of the configured runtime. The Messages image carries the label `org.onecraft-ai.grom.claude-runtime="messages_api"`, and a `grom-claude` image carries none. `grom doctor` and `grom review-local` read the label and report a mismatch: `messages_api` requires it, and `agent_sdk` refuses an image that carries it. `grom serve` does not read the label; a mismatched image fails when the provider container starts.
- **Default models:** `claude-opus-5-5` (`triage`, `specification`, `review`), effort `high` (supported: `low`, `medium`, `high`, `xhigh`)
- **Hosted web:**
  - **`agent_sdk`:** Built-in `WebSearch` and `WebFetch` normalized into structured `web_search` / `web_open` observations.
  - **`messages_api`:** Anthropic's server tools `web_search_20250305` and `web_fetch_20250910`, normalized into the same `web_search` / `web_open` observations. Anthropic runs both tools on its side and bills them to the configured API key or gateway account. A result block GROM cannot pair with its request or does not recognize is journaled as `web_unsupported` and never becomes evidence.
- **Messages runtime behavior (`messages_api`):**
  - **Terminal output:** The model ends a turn only by calling the typed `StructuredOutput` client tool; the coordinator then validates its input against the canonical output schema. Text output, a refusal, or a `StructuredOutput` call mixed with other tool calls is an `invalid_output` failure, never parsed from prose. Before GROM authorizes completion, the tool call is refused and the conversation continues.
  - **No automatic retries:** The SDK client runs with `maxRetries: 0`, and GROM adds no retry loop; a failed request ends the turn with its failure code.
  - **Honest usage:** A failure before the first request is sent reports explicit zero usage, so pre-inference failover and the durable attempt retry stay possible. Once a request was sent, a failure without a measured response leaves usage unmeasured, so neither a provider switch nor a retry re-runs that inference.
  - **Context exhaustion:** There is no native context editing in this runtime; a turn that reaches `max_tokens` or the model context window ends as `budget_exhausted`.
  - **Cost:** As with `agent_sdk`, `costMicrounits` stays `0`; usage is reported in tokens.
- **Quota:** Not readable in any mode, so the `quota.unreadable` invocation limits apply.
- **Credential modes (`engine.providers.claude.credential`):** `agent_sdk` supports `api_key`, `gateway`, and `subscription`; `messages_api` supports `api_key` and `gateway`, and a `messages_api` configuration with `credential: subscription` is rejected when the configuration is loaded.
  - **`api_key` (recommended for GitHub App deployments):** Set `ANTHROPIC_API_KEY` in the coordinator environment; neither `GROM_CLAUDE_HOME` nor `ANTHROPIC_BASE_URL` is needed.
  - **`gateway` with `agent_sdk`:** Connects to an operator-controlled Anthropic-compatible gateway. Set `ANTHROPIC_BASE_URL` to the gateway and a gateway-issued `ANTHROPIC_AUTH_TOKEN` in the coordinator environment. `ANTHROPIC_CUSTOM_HEADERS` can add gateway-specific headers on top of the token but does not replace it: at startup `grom serve` probes `claude auth status` and routes to Claude only when it reports a token, so `ANTHROPIC_BASE_URL` with headers alone leaves Claude out of routing, and `grom review-local` rejects that combination before the run. Supports custom TLS proxy CA via `GROM_CLAUDE_GATEWAY_CA`. GROM also passes `CLAUDE_CODE_OAUTH_TOKEN` through in this mode, and the same checks accept it in place of `ANTHROPIC_AUTH_TOKEN`, but it is Claude Code's OAuth token variable, not a substitute for a gateway-issued credential; do not place a consumer Claude.ai OAuth token there (see [`compliance.md`](compliance.md)).
  - **`gateway` with `messages_api`:** Set `ANTHROPIC_BASE_URL` to the gateway plus either a gateway-issued `ANTHROPIC_AUTH_TOKEN` or an `x-api-key` or `authorization` header in `ANTHROPIC_CUSTOM_HEADERS` (one `Name: Value` header per line). Only `ANTHROPIC_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS`, `ANTHROPIC_AUTH_TOKEN`, and the proxy variables reach the provider container; `CLAUDE_CODE_OAUTH_TOKEN` does not authenticate this runtime and is not passed through. `grom serve` and `grom review-local` apply the same readiness rule before a run. Supports custom TLS proxy CA via `GROM_CLAUDE_GATEWAY_CA`.
  - **`subscription` (`agent_sdk` only):** Uses a pre-authenticated `GROM_CLAUDE_HOME` directory (mode `0700`). GROM's Claude container runs inference through `@anthropic-ai/claude-agent-sdk`, so in this mode that third-party Agent SDK integration runs with the credentials stored in the directory. Anthropic's [Agent SDK Quickstart](https://code.claude.com/docs/en/agent-sdk/quickstart) states that, unless previously approved, Anthropic does not allow third-party developers to offer claude.ai login or rate limits for their products, including agents built on the Claude Agent SDK, and directs them to API key authentication. GROM claims no such approval and does not recommend this mode for a shared GitHub App; see [`compliance.md`](compliance.md).
  - **Default when omitted:** `api_key`, the same value that `grom init` and `deploy/reference/grom.example.yaml` write. `gateway` and `subscription` apply only when the instance configuration sets `credential: gateway` or `credential: subscription` explicitly.

## Credentials & Trust Boundary

`engine.providers.*.credential` is instance-owned: a repository `.grom/grom.yaml` that names a different value is rejected. An omitted value resolves to `api_key` for both providers, which is also what `grom init` and `deploy/reference/grom.example.yaml` write; `subscription`, and for Claude `gateway`, take effect only when the instance configuration sets them explicitly. An instance upgraded from `0.17.0` or earlier that relied on an omitted `credential` for `subscription` must set it explicitly; see [Upgrading from `0.17.0` or Earlier](self-hosting.md#upgrading-from-0170-or-earlier-credential-default-change). See [`compliance.md`](compliance.md) for how the credential modes relate to provider terms.

- **Where keys live:** `OPENAI_API_KEY` and `ANTHROPIC_API_KEY` belong in the coordinator environment (the `.env` file loaded by Compose, mode `0600`) and must never be committed. The provider bills API-key usage per token.
- **Provider control plane only:** In `api_key` and `gateway` modes, the credential variables and the optional outbound proxy variables `HTTPS_PROXY`, `HTTP_PROXY`, `https_proxy`, `http_proxy`, and `NODE_USE_ENV_PROXY` are passed through an environment allowlist to the networked provider control-plane container only.
- **Compute stays offline:** `repo_shell` compute containers (`--network none`) never receive provider keys or proxy variables. Key values are additionally rejected in tool arguments and scrubbed from logs.
- **Doctor checks:** For `credential: api_key`, and for both credentials of the Claude `messages_api` runtime, `grom doctor` performs a local configuration check inside the provider image and never calls the OpenAI or Anthropic API: Codex's app-server reports an API-key account, Claude's `auth status` reports the `ANTHROPIC_API_KEY` source, and the Messages image checks that the variables of the configured credential are present (for `gateway`, the readiness rule above). A passing check is reported as `verification: "local_configuration"` with `credentialConfigured: true` and `authenticated: null`; a failing one as `authenticated: false`. It shows that the provider loaded the credential, not that it is valid, has credit, or can access the configured models.
- **Claude image checks:** Before the credential probe, `grom doctor` inspects `GROM_CLAUDE_IMAGE` and reports a Claude failure with one of these reason codes: `claude_image_missing` (the image is not present locally), `claude_image_inspect_failed` (its runtime label could not be read), `claude_runtime_mismatch` (the label does not fit the configured `runtime`), or `claude_auth_unavailable` (provisioning or the credential probe failed).

## Single-Provider Configurations

### Codex-Only (Default)

Codex is enabled by default. With `credential: api_key` (as generated by `grom init`, and the value when `credential` is omitted), provide `GROM_CODEX_IMAGE` and `OPENAI_API_KEY` in `.env`; with `credential: subscription` set explicitly (not recommended for a shared GitHub App; see [`compliance.md`](compliance.md)), provide `GROM_CODEX_IMAGE` and `GROM_CODEX_HOME` instead. Omit `GROM_CLAUDE_IMAGE`.

```yaml
version: 1

engine:
  providers:
    codex:
      enabled: true
      credential: api_key
```

### Claude-Only

Set `codex.enabled: false` and `claude.enabled: true` in `config/grom.yaml`:

```yaml
version: 1

engine:
  routing:
    mode: fixed
    provider: claude
  providers:
    codex:
      enabled: false
    claude:
      enabled: true
      credential: api_key
      models:
        triage: claude-opus-5-5
        specification: claude-opus-5-5
        review: claude-opus-5-5
```

In `.env`, leave the Codex variables unset and set `GROM_CLAUDE_IMAGE` plus `ANTHROPIC_API_KEY` (or `ANTHROPIC_BASE_URL` plus a gateway-issued `ANTHROPIC_AUTH_TOKEN`, optionally with `ANTHROPIC_CUSTOM_HEADERS`, for `credential: gateway`, or `GROM_CLAUDE_HOME` for `credential: subscription`). This example keeps the default `agent_sdk` runtime, so `GROM_CLAUDE_IMAGE` is the locally built `grom-claude` image. To use the published Messages image instead, add `runtime: messages_api` next to `credential` and set `GROM_CLAUDE_IMAGE` to the pinned `ghcr.io/onecraft-ai/grom-claude-messages@sha256:<digest>` reference.

## Dual-Provider Weighted Routing & Failover

```yaml
version: 1

engine:
  routing:
    mode: weighted
    weights: { codex: 50, claude: 50 }
    sticky:
      enabled: true # Pin each PR/issue to its first provider across rounds
      rebindWhenUnavailable: true
  fallback:
    enabled: true
    on:
      - rate_limited
      - transient_capacity
      - provider_unavailable
  providers:
    codex:
      enabled: true
      credential: api_key
    claude:
      enabled: true
      credential: api_key
```

### How Pre-Inference Failover Works
- **Zero-usage guarantee:** A run switches to the secondary provider **at most once** and **only** when the primary provider failed before starting inference with explicitly measured zero usage (`weightedTokens === 0`). A Codex API-key bootstrap that fails before the app-server starts is such a failure: it marks itself on stderr, so the same exit code from an app-server that died later is not mistaken for it.
- **Provenance integrity:** The published GitHub Review names only the provider that actually completed inference; routing switches remain in operator logs and SQLite (`inference.routing`).
- **Multi-pass union:** If `passes: 2` runs and one pass falls back to the secondary provider, the union keeps the largest group of passes completed by a single engine rather than mixing provenance across engines.
