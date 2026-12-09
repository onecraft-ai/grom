# Compliance

GROM is a self-hosted GitHub App: it runs on the operator's own infrastructure and has no external SaaS control plane of its own. For inference, the analysis context is sent to the AI provider or gateway the operator configures; inference happens there, not on the GROM host. This page explains which provider credential modes the maintainers recommend for that setup, what the `subscription` mode is and is not, the boundaries of the project, and how GROM's source and container images are licensed.

Two outbound paths are separate, and only one of them is the operator's to restrict (see [`SECURITY.md`](../SECURITY.md)):

- **Egress from the operator's host.** The provider control-plane container runs on a Docker `bridge` network, and GROM does not confine its outbound connections to the provider's address. Host firewall rules and an outbound proxy allowlist (`HTTPS_PROXY`) govern the connections that leave the operator's host, and the operator configures them. With the default Claude `agent_sdk` runtime, Claude's `WebFetch` belongs here: the Claude CLI retrieves the page from inside the provider container.
- **Provider-side web search.** Codex's `web_search: "live"` and Claude's `WebSearch` are executed by the AI provider on the provider's side, and so are both server tools of the Claude `messages_api` runtime, `web_search_20250305` and `web_fetch_20250910`. Those requests originate from the provider's infrastructure, not from the operator's host, so the operator's firewall and proxy rules do not constrain which sites the provider reaches.

## Disclaimer

This page is the maintainers' good-faith understanding, **not legal advice**. Each provider's applicable terms and your agreement with that provider govern your use of its models and tools, and those terms may change at any time. Operators must review the current terms of every provider they configure and decide for themselves whether their deployment complies. Where a provider's terms are stricter than this page, the provider's terms win.

## Recommended credential modes

Credentials are instance-owned: `engine.providers.codex.credential` and `engine.providers.claude.credential` are set in the operator's instance configuration, and a repository `.grom/grom.yaml` that names a different value is rejected. Codex supports `api_key` and `subscription`. Claude supports `api_key`, `gateway`, and `subscription` on its default `agent_sdk` runtime, and only `api_key` and `gateway` on its `messages_api` runtime (`engine.providers.claude.runtime`), which rejects `subscription` when the configuration is loaded. See [`providers.md`](providers.md) and [`configuration.md`](configuration.md) for the full setup.

An omitted `credential` resolves to `api_key` for both providers, and `grom init` and [`deploy/reference/grom.example.yaml`](../deploy/reference/grom.example.yaml) also write `credential: api_key` explicitly, so a scaffolded instance starts in `api_key` mode. `subscription`, and for Claude `gateway`, are used only when the operator sets `credential: subscription` or `credential: gateway` explicitly in the instance configuration.

- **`api_key` (recommended for shared and team deployments):** For a GitHub App served with `grom serve`, where pull request and issue events from collaborators trigger inference, the standard and recommended mode is a provider API key: `OPENAI_API_KEY` for Codex and `ANTHROPIC_API_KEY` for Claude, kept in the coordinator environment. The provider bills API-key usage to the account that issued the key under that provider's API terms.
- **`gateway` (Claude only, operator-controlled):** For Claude, `gateway` connects GROM to an Anthropic-compatible LLM gateway that the operator controls, configured with `ANTHROPIC_BASE_URL` plus a gateway-issued `ANTHROPIC_AUTH_TOKEN`. On the `agent_sdk` runtime, `ANTHROPIC_CUSTOM_HEADERS` can add gateway-specific headers on top of the token but does not replace it: without a token `grom serve` leaves Claude out of routing (see [`providers.md`](providers.md)). On the `messages_api` runtime, an `x-api-key` or `authorization` header in `ANTHROPIC_CUSTOM_HEADERS` can carry the gateway credential instead of the token. This mode fits organizations that already route model traffic through a gateway with authorized upstream API access and clear billing and authorization. A gateway-issued credential is not the same thing as a consumer OAuth token: on the `agent_sdk` runtime the gateway environment allowlist also passes `CLAUDE_CODE_OAUTH_TOKEN` through if it is set, but a Claude Code or Claude.ai subscription OAuth token is not a gateway credential, and this page does not recommend using one in its place. The `messages_api` runtime neither passes `CLAUDE_CODE_OAUTH_TOKEN` through nor accepts it as a credential.

In `api_key` and `gateway` modes the credential variables reach only the networked provider control-plane container; offline `repo_shell` compute containers never receive them (see [`architecture.md`](architecture.md)).

## Subscription mode by provider

`subscription` is an existing configuration option for both providers. The maintainers do not recommend it for a shared GitHub App. It is neither the default for an omitted `credential` nor what `grom init` writes: it takes effect only when the instance configuration sets `credential: subscription` explicitly. The notes below describe what the mode does so that operators can judge it against their own provider terms.

### Codex

GROM runs Codex through `@openai/codex` (`codex app-server`) inside the Codex provider container. In `subscription` mode that container runs with a pre-authenticated Codex home mounted read/write, because Codex writes rotated tokens back to `auth.json`. For `grom serve` the home is the operator-supplied `GROM_CODEX_HOME`, and GROM reads the ChatGPT quota from it. For `grom review-local` GROM mounts a dedicated auth-only profile (`--codex-profile` or `GROM_LOCAL_CODEX_PROFILE`, mode `0700` with `auth.json` and no `config.toml`) under an exclusive lock held until the provider container stops.

Two uses of this mode differ in substance:

- **Personal local run:** `grom review-local` on your own machine, with your own local Codex profile, reviewing a checkout you chose. You start each run yourself, and GROM makes no GitHub API request.
- **Shared GitHub App:** `grom serve` with a mounted Codex profile. Pull request and issue events from collaborators in the installed repositories trigger inference against that profile, without its owner starting each run.

OpenAI's [Codex authentication documentation](https://learn.chatgpt.com/docs/auth) recommends API keys for programmatic and automated workflows. Check OpenAI's current [Terms of Use](https://openai.com/policies/terms-of-use/) (including the version that applies in your region) and the Codex documentation before mounting a ChatGPT subscription profile into a shared deployment. Mounting an existing `auth.json` is not a "Sign in with ChatGPT" integration: GROM offers no ChatGPT login of its own and never exposes `auth.json` to repository users, who reach GROM only through GitHub while the file stays in the Codex home mounted into the provider container. That does not settle the account-sharing question. OpenAI's [Registration and access](https://openai.com/policies/terms-of-use/#registration-and-access) terms state: "You may not share your account credentials or make your account available to anyone else." In a shared GitHub App, collaborators' events trigger runs against the mounted profile; this page does not declare that a violation, and operators should check those terms themselves before choosing this mode.

### Claude

Subscription mode exists only on Claude's default `agent_sdk` runtime. There, GROM's Claude provider container invokes `@anthropic-ai/claude-agent-sdk` programmatically (`src/engines/claude-review-runner.ts`); it is not an unmodified interactive Claude Code terminal session. In `credential: subscription` mode GROM mounts a pre-authenticated Claude configuration directory, `GROM_CLAUDE_HOME`, into that container as `CLAUDE_CONFIG_DIR`.

This mode exists in the code, but the maintainers do not recommend it and claim no approval from Anthropic for it. Anthropic's [Agent SDK Quickstart](https://code.claude.com/docs/en/agent-sdk/quickstart) states: "Unless previously approved, Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products, including agents built on the Claude Agent SDK," and directs those developers to API key authentication instead. Anthropic's [Authentication and credential use](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use) rule adds a second restriction: third-party developers are also not permitted to route or serve requests for their users through Free, Pro, Max, or Ultra plan credentials. GROM has no login screen of its own, but that does not resolve the second question: in a shared GitHub App, events from repository collaborators trigger runs against the operator's mounted profile. Both restrictions are addressed to third-party developers and their products, the Quickstart one with a prior-approval exception; this page does not read them more broadly than Anthropic states them. Use `api_key` or an authorized `gateway` instead, and read Anthropic's current [Claude Code legal and compliance](https://code.claude.com/docs/en/legal-and-compliance) page, the Agent SDK Quickstart and [overview](https://code.claude.com/docs/en/agent-sdk/overview), and the Anthropic [Commercial Terms](https://www.anthropic.com/legal/commercial-terms) or [Consumer Terms](https://www.anthropic.com/legal/consumer-terms) that apply to your account before considering it.

## Project boundaries and scope

GROM is an independent, single-operator GitHub App. One operator runs one instance on their own infrastructure with credentials they control. It is not a multi-tenant SaaS, a credential pool, or a subscription router, and it does not resell or broker access to any provider.

As project policy, GROM does not support, and does not accept contributions for:

- spoofing headers, user agents, or client identities;
- bypassing OAuth, authentication, rate-limit, or quota controls;
- pooling, rotating, or sharing consumer subscriptions across users or organizations;
- reselling subscription access.

This is a policy statement, not a technical guarantee. GROM forwards what the operator configures: in `gateway` mode, for example, the gateway variables on the environment allowlist, including any operator-supplied `ANTHROPIC_CUSTOM_HEADERS`, reach the configured gateway unchanged. Whether a deployment complies with provider terms therefore depends on the operator's configuration and on the gateway they point GROM at. Contribution rules are in [`CONTRIBUTING.md`](../CONTRIBUTING.md), and the product boundaries are in [`CONSTITUTION.md`](../CONSTITUTION.md).

## Branding and trademarks

GROM is an independent open-source project by OneCraft AI and GROM Contributors. It is not affiliated with, sponsored by, or endorsed by Anthropic PBC, OpenAI, or GitHub, Inc. Product names such as Claude, Codex, ChatGPT, and GitHub are used solely to describe technical compatibility. All trademarks belong to their respective owners, and no trademark or logo license is granted.

## Third-party licenses and container distribution

The authoritative license summary is [`NOTICE`](../NOTICE).

- **GROM source:** distributed under the Apache License, Version 2.0.
- **Published images:** official releases publish prebuilt multi-arch images to GHCR: `ghcr.io/onecraft-ai/grom` (the coordinator), `ghcr.io/onecraft-ai/grom-codex` (the Codex provider, which installs `@openai/codex` under the Apache License, Version 2.0), and, in releases after `0.17.0`, `ghcr.io/onecraft-ai/grom-claude-messages` (the Claude provider for the `messages_api` runtime, built from [`docker/claude-messages.Dockerfile`](../docker/claude-messages.Dockerfile), which installs `@anthropic-ai/sdk` under the Apache License, Version 2.0, and does not contain the Agent SDK). Each carries SBOM and build provenance attestations produced by [`.github/workflows/release-images.yml`](../.github/workflows/release-images.yml) and contains third-party software under its own license; `NOTICE` lists every npm package in the Claude Messages image with its license.
- **Claude Agent SDK image:** `grom-claude`, the Claude provider image for the default `agent_sdk` runtime, built from [`docker/claude.Dockerfile`](../docker/claude.Dockerfile), installs `@anthropic-ai/claude-agent-sdk`, which Anthropic PBC distributes under proprietary terms. GROM never distributes it as a prebuilt image; operators who use the `agent_sdk` runtime build it locally (see [`self-hosting.md`](self-hosting.md)).

Use of OpenAI/Codex or Anthropic/Claude services is governed by the terms between the self-hosting operator and the respective provider.
