# GROM Roadmap

This document names the directions GROM is expected to grow in. It is not a schedule: it carries no dates, no version targets, and no delivery promises, and the order of the sections is not a ranking. A direction lands when a focused pull request implements it within the boundaries of [`CONSTITUTION.md`](CONSTITUTION.md); nothing here overrides the Constitution or [`docs/product/review-invariants.md`](docs/product/review-invariants.md).

Contributions toward any of these directions are welcome. Start with [`CONTRIBUTING.md`](CONTRIBUTING.md); for a new inference provider, read [`docs/contributing-providers.md`](docs/contributing-providers.md) first.

## Directions

### 1. Open, Permissively Licensed Provider Adapters

GROM runs inference behind one provider-neutral `EngineAdapter` boundary, and today that boundary has two providers: Codex and Claude. From `0.17.0` on, the Codex provider image is published as a prebuilt multi-arch image. Claude has two runtimes: the `messages_api` runtime is built on the Apache-2.0 `@anthropic-ai/sdk` and ships as the prebuilt `grom-claude-messages` image, while the default `agent_sdk` runtime installs the proprietary Agent SDK, so operators who choose it build that image themselves (see [`NOTICE`](NOTICE)).

The direction is more adapters whose runtime dependencies carry permissive licenses, so that every provider GROM supports can ship as a prebuilt multi-arch GHCR image:

- **Gemini** through the Google GenAI API.
- **OpenAI-compatible endpoints**, including aggregators such as OpenRouter.
- **Cloud-hosted model platforms** such as Amazon Bedrock and Google Cloud Vertex AI.

Every adapter satisfies the same canonical contracts and receives the same repository tools, completion challenge, and quality instructions as the existing providers (any schema adaptation needed for a provider's strict JSON-Schema subset must stay lossless with respect to those canonical schemas). Provider identity is a closed set in the current code, so a new provider is a cross-cutting change rather than a single file; [`docs/contributing-providers.md`](docs/contributing-providers.md) lists the full integration surface and the invariants an adapter must keep.

### 2. GitHub Enterprise Server and Self-Hosted Deployment

GROM is self-hosted, but it currently assumes `github.com` and ships one Docker Compose reference deployment. The direction is to meet operators where their GitHub and their infrastructure already are:

- **GitHub Enterprise Server:** configurable GitHub API and web base origins instead of fixed `github.com` endpoints.
- **Kubernetes:** reference manifests and a Helm chart alongside the Compose reference in [`deploy/reference/`](deploy/reference/README.md), preserving the same container isolation guarantees.
- **Multi-installation and organization-scale ergonomics:** running one instance across several App installations and many repositories without hand-maintained configuration.

GitHub stays the sole product interface throughout. These items change where GROM runs and which GitHub it talks to, not how people interact with it.

### 3. Richer Verification and Reproducible Benchmarks

Review quality claims should be checkable by anyone, and repositories should be able to declare more of what a review must verify:

- **Public, reproducible benchmark suites** that anyone can run with `grom review-local`. Such runs keep the honest local semantics: no pull request context is fabricated, missing intent is declared as missing, and a conclusion that depends on it stays `INSUFFICIENT_EVIDENCE`. They complement, rather than replace, the pull-request-context runs of the maintainer stand (`npm run stand`, see [`docs/local-stand.md`](docs/local-stand.md)).
- **Repository-declared rule packs and obligation checks**, read from the exact base revision like every other policy input. Rules stay declarative and project-owned; GROM does not embed any team's workflow.

## Non-Goals

These are boundaries, not postponed features. Each follows from [`CONSTITUTION.md`](CONSTITUTION.md) and the contracts it governs, and a change that crosses one is rejected regardless of its other merits.

- **No code mutation in reviewed repositories.** GROM does not autofix, edit code, commit, or push to the repositories it inspects. The model may write temporary scratch files only inside an isolated, offline, single-use compute workspace, and it never holds mutation rights over GitHub or any external system (Principles 5 and 8).
- **No second product interface.** There is no dashboard, web UI, chat surface, or editor plugin. GitHub is the product interface; the operator CLI (`grom init`, `grom discover-repos`, and the other operator commands) administers an instance, and `grom review-local` is the single operator-invoked entry that runs inference outside GitHub (*What GROM Is*, Principle 12).
- **No parsing of model prose.** GROM never extracts JSON or YAML from free-form model text and never repairs invalid structured output. Results are accepted only from a provider's structured output channel or typed tool arguments; anything else is an explicit `invalid_output` failure, never followed by a corrective model pass (Principle 13; Review Invariants 20 and 22; *Model prose is never a machine contract* in [`AGENTS.md`](AGENTS.md)).
- **No arbitrary caps.** No token, candidate, finding, file, diff, tool-call, or presentation limit decides what a review may report, and human-readable prose is never truncated. A proven external hard limit is handled with a dedicated artifact or an explicit technical failure (Principle 10).
- **No shadow recovery or retry plane.** GROM does not fabricate requests, replay webhook deliveries under synthetic identities, or resume or automatically retry model reasoning. Both permitted re-execution mechanisms—the one-time switch to another configured provider and the coordinator's bounded durable attempt retry on retryable failure codes (which additionally requires `durableRetryAllowed` to remain set)—require explicit zero `measuredUsage` so started inference is never re-run (Principles 12 and 14; see [`docs/contributing-providers.md`](docs/contributing-providers.md#22-no-automatic-retry-after-inference-may-have-started)).
- **No private web stack.** External web evidence flows only through the chosen provider's native hosted web capability. GROM adds no search API, fetcher, proxy, cache, or fallback of its own (Principle 11).

## Related Documents

- [`CONSTITUTION.md`](CONSTITUTION.md) — the highest-authority product boundaries
- [`CONTRIBUTING.md`](CONTRIBUTING.md) — development setup, conventions, and the pull request checklist
- [`docs/contributing-providers.md`](docs/contributing-providers.md) — how to add a provider adapter
