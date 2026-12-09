# GROM Repository Instructions

GROM (GitHub Review & Operations Manager) is a self-hosted GitHub App for issue triage, specification drafting, pull request review, and merge queue management. GitHub is the hosted product interface. Operators can run `grom review-local` on committed changes and `grom review-plan` on a proposed implementation plan. Both local commands make zero GitHub API requests. Review policy comes from the inspected repository's instructions and configuration, not from GROM's source code.

The highest authority is `CONSTITUTION.md`. Any change violating a constitutional principle is rejected even if everything else passes.

## Language Policy

All source code, comments, documentation, commit messages, PR descriptions, and tests are written in **English**, except for the explicit `ru` output localization feature and its dedicated locale assertions. Bilingual duplicate docs are not maintained.

## How Code Is Written Here

**Toolchain and types.** Runtime versions and strict settings live in `package.json`, `.npmrc`, `tsconfig.json`, CI, and container definitions. Images are digest-pinned and dependencies use exact versions; do not weaken supply-chain policies or type checks. Relative imports require `.js`, type imports use `import type`, and runtime code forbids `any`, `@ts-ignore`, and `biome-ignore`.

**Layout.** `src/` is flat except for two architectural boundary directories: `src/engines/` and `src/storage/`. No `export default` and no barrel files. Tests live alongside modules (`foo.ts` and `foo.test.ts`).

**Executable boundaries.** `src/architecture.test.ts` enforces boundaries in code: SQLite stays inside `src/storage/`, log file writes live only in `src/log-sink.ts`, provider engines sit behind the neutral adapter contract, the fixture engine never touches `process.env`, network, or credentials, `error.name` never becomes a machine reason code, and OSS hygiene gates block private leaks and stray non-locale Cyrillic. Mutable runtime vocabularies (such as agentic tool event names) live in a single TypeScript constant alongside their contract; SQLite checks structure rather than closed enums. There is no second recovery/workflow plane: rare failures end the current run with an honest terminal outcome rather than synthetic deliveries, retry frameworks, or a shadow scheduler.

**Tests.** Use `node:test` and `node:assert/strict` with no third-party test runners. `npm test` builds first and runs `dist/*.test.js`, `dist/**/*.test.js`, and `scripts/*.test.mjs` so tests execute the same compiled code that ships in the image. Contract fixtures live under `fixtures/<contract>/valid|invalid/`.

**Contracts and data.** Schemas in `schemas/<name>.v<N>.schema.json` are closed with `additionalProperties: false`. Bump `N` only when an external consumer must keep reading the older shape; schemas whose producer and consumer ship in the same image accept backward-compatible extensions in the same version, while incompatible changes bump `N`. Unused schemas with no runtime, persisted, or external consumer are deleted. SQLite migrations in `migrations/NNNN_*.sql` are append-only from the `0.16.0` baseline (`0001_initial.sql`) forward; never edit a published migration.

**Style and comments.** Biome (`recommended`, 2-space indent, 100-column line width). Comments explain the non-obvious *why* or external constraints; do not accumulate work history or `#NNN` issue chatter in source files. Design rationale belongs in commit messages and `docs/decisions/<slug>.md`. Durable operational logs go through `src/logger.ts`.

**Commits and PRs.** Write commit messages and PRs in English with DCO sign-off (`git commit -s`). Use a single-line subject describing the observable behavior or a conventional prefix; include symptom, decision, and non-goals in the body. One PR equals one focused slice.

**Review owns judgment; coordinator owns safety.** The coordinator grants authority, tools, directions, and quality criteria, then validates safety, provenance, exact head, materiality, and publication. Arbitrary token, candidate, finding, file, diff, tool-call, or presentation caps, `…` truncation, mandatory `failure_scenario` templates, and controller paraphrasing of model-owned prose are forbidden. Proven external hard limits require a dedicated artifact or explicit technical failure backed by constitutional and executable regression coverage.

**Model prose is never a machine contract.** Never extract, slice, repair, or guess JSON, YAML, or structured data from free-form model text, Markdown, code fences, or regexes. Outputs are accepted solely from explicit provider structured channels or typed tool arguments; missing or malformed structured output is a technical `invalid_output` failure without prose fallback.

**Before pushing.** Run `npm run agent:check && npm test && npm run lint && npm run format:check`. CI adds binary smoke and container isolation acceptance (`npm run test:security-container`).

**Evaluating review quality changes.** Changes to review context, prompts, budgets, models, or effort should be verified with a real agentic stand run before live PR testing: `npm run stand -- <base> <head> --repo-root=<repo>`. See `docs/local-stand.md`.

**Secrets.** `.env*`, `*.pem`, `*.key`, `auth.json`, and database files are gitignored. Code review receives the exact head without path redaction (only LFS pointers and submodules are unavailable): inspected repositories must not store secrets, and GROM's own credentials are excluded from snapshots and scrubbed from model outputs.

## Product Contract

The behavioral review contract lives in `docs/product/review-invariants.md`. **Read it in full before changing review behavior**—neither Codex nor Claude expands Markdown links automatically.

## Repository Map

| Path | Responsibility |
| --- | --- |
| `src/cli.ts`, `src/serve.ts` | CLI dispatch and hosted GitHub App runtime |
| `src/queue-*.ts` | Merge queue policy, state machine, GitHub transport, local Git assembly, mode runners, and operator commands |
| `src/storage/queue-*.ts` | Queue ledger, writer ownership, and read-only reports and replay |
| `migrations/queue/` | Append-only migration stream for the queue ledger |

## Documents

- Constitution: `CONSTITUTION.md`
- Review invariants: `docs/product/review-invariants.md`
- Issue flow: `docs/product/issue-flow.md`
- Request lifecycle: `docs/product/request-lifecycle.md`
- Merge queue: `docs/decisions/grom-queue-architecture.md` and `docs/specs/grom-queue/README.md`
- Architecture & trust model: `docs/architecture.md`
- Self-hosting & reference deployment: `docs/self-hosting.md` & `deploy/reference/README.md`
- Configuration reference: `docs/configuration.md`
- Providers: `docs/providers.md`
- Local stand: `docs/local-stand.md`
- Review systems corpus: `docs/research/review-corpus.md`

## Workflow & Git

Run checks with existing project scripts or inline session commands rather than adding ad-hoc wrapper scripts. Create branches from an up-to-date base without tracking the base branch: `git switch -c <branch> <origin/base> --no-track`. Preserve other people's work.
