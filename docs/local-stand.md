# Local Evaluation Stand

## Stand vs. `grom review-local`

`grom review-local <base> <head>` is the shipped operator command for trying a review on any repository; see [5-Minute Local Test-Drive](../README.md#5-minute-local-test-drive). The stand (`npm run stand`) remains the maintainer tool for measuring review-quality changes: the eval corpus, recorded pull request context, prior-finding and reconsideration inputs, staged output, and snapshots. Changes to review context, prompts, budgets, models, or effort are still evaluated with the stand.

The differences that matter:

- **Pull request context.** The stand injects recorded or placeholder pull request context. `review-local` fabricates none and always records a non-material `github_pull_request_context` omission. The operator may pass `--task-file` (the stated intent, `operator_task`) and `--author-notes-file` (author claims to verify); both are untrusted `operator_input` sources kept apart from the empty pull request body. Without `--task-file` it declares intent as missing, so a conclusion that needs the intent becomes `INSUFFICIENT_EVIDENCE`.
- **Images.** The stand requires digest-pinned `GROM_STAND_*_IMAGE` variables. `review-local` accepts a tag, `<repo>@sha256:<digest>`, or an image ID and resolves it to the local image ID, pulling only with `--pull`.
- **Output.** The stand prints stage JSON (`source`, `context`, `review`, `eval`, and others). `review-local` prints the rendered Review with a local run footer, or one JSON document with `--format json` (see [`review-local` JSON output](#review-local-json-output)).

`review-local --staged` snapshots the index. `review-local --working-tree` starts with the index and captures on-disk changes and deletions to tracked files, including edits to staged additions. Add `--include-untracked` to include non-ignored untracked files. Working-tree mode preserves the index gitlink for each submodule. Stage a submodule revision to include a gitlink update. Submodule checkout contents are unavailable to the review.

### `review-local` JSON output

With `--format json`, `grom review-local` writes a single JSON object to stdout on exit code `0` conforming to [`schemas/local-review.v1.schema.json`](../schemas/local-review.v1.schema.json) (`src/review-local.ts`), including:

1. `schemaVersion`: `"local-review.v1"`, `round` (`1`+ integer), `headKind` (`"commit" | "staged" | "working_tree"`). Both synthetic modes report `syntheticSnapshot` with `parentSha` (the checkout's HEAD) and `treeSha` (the index tree for `--staged`, the captured working-tree snapshot's tree for `--working-tree`). Their `headSha` identifies the synthetic snapshot outside repository history.
2. `verdict`: final review verdict string (for example, `CHANGES_REQUIRED`).
3. `reasonCodes`: array of verdict reason codes (for example, `rejected_candidate`, which also forces `INSUFFICIENT_EVIDENCE`).
4. `repository`: `<owner>/<name>` label from `--repository` (default `local/repository`).
5. `baseSha`, `headSha`, `mergeBaseSha`, `policyHash`, `configurationHash`: resolved Git SHAs and exact-base policy/configuration digests.
6. `engine`: `{ provider, adapterId, model, effort, credentialMode, providerImage, computeImage }`.
7. `usage`: engine-reported `EngineUsage` with `weightedTokens`, `toolCalls`, `costMicrounits: null`, and `costMeasured: false` always present. Optional fields (`uncachedInputTokens`, `cacheReadInputTokens`, `cacheWriteInputTokens`, `outputTokens`, `reasoningTokens`, `ttftMs`, `providerDurationMs`, `wallDurationMs`, `promptChars`, `stablePrefixChars`) appear only when the provider reports them. Cost is never measured locally; the adapter's zero is never emitted as a measured free run.
8. `toolCalls`: `{ total, byTool }` counted by the controller across every agentic tool call the run observed (repository, hosted web, and finding/completion protocol tools; distinct from engine-reported `usage.toolCalls`). Zero counts are dropped, and `byTool` entries are sorted by count descending, then by name.
9. `durationMs`: elapsed run duration in milliseconds.
10. `passes`: `{ configured, executed }`.
11. `context`: `{ intent, omissions }`, where `intent` is `{ status: "operator_task", source_id }` when `--task-file` is supplied and `{ status: "missing", reason }` otherwise, and `omissions` includes `{ subject: "github_pull_request_context", reason, material: false }`.
12. `findings`: non-rejected findings that entered the verdict, with a coordinator-issued `fingerprint` and with `confidence` removed. See [`schemas/review.v5.schema.json`](../schemas/review.v5.schema.json) for the finding object shape.
13. `suppressedFindings`: quarantined `{ reason, finding }` entries (also without `confidence`): first policy-citation rejections (`policy_citation_missing`, `policy_citation_digest_unknown`, `policy_citation_path_mismatch`, `policy_citation_not_verbatim`, `policy_citation_too_short`), then validation rejections with `reason: "rejected_candidate"`. `findings` and `suppressedFindings` never overlap.
14. `carriedPriorFindings`, `delta`: unresolved prior findings without a current replacement and the delta summary (`[]` and `null` in round 1). The delta includes the previous head, the Closed / Open / Previously missed counts, effective `priorFindingStatuses`, and earlier `seenPoints` used for attribution in later rounds. `degradedReason: "prior_head_unreachable"` means no prior-head comparison was available.
15. `inlineComments`: array of `{ path, line, side, body }`.
16. `markdown`: the full rendered review text (including `## Inline findings` when `inlineComments` is non-empty and the `## Local run` footer), identical to `--format markdown`.
17. `diagnostics`: `{ analysisCondition, materialCoverage, toolTrace, phaseTimingsMs }` (redacted tool trace, 4-part coverage breakdown, and per-phase timings).

Save the previous round's JSON from stdout and pass it to the next invocation as `--prior-review <path>`. Use the same repository label each time (even if the base commit moved after a rebase or merge). The schema's `priorReviewInput` definition also accepts a compact input with `schemaVersion`, `repository`, `baseSha`, `headSha`, `round`, and fingerprinted `findings`. Keep the full output to carry unresolved findings and earlier seen points across rounds. The previous head provides a file-change comparison for the delta. Every round examines the full diff from the current merge base.

On exit code `1`, `review-local` prints `review-local failed: <reason>` to stderr with known secrets redacted (including when the rendered output itself contains a known credential value). With `--format json`, stdout emits the `local-review.v1` `status: "failed"` JSON object; with `--format markdown`, stdout remains empty.

**Illustrative example** (placeholder SHAs, image IDs, and counts; `findings[]` element abbreviated — see [`schemas/review.v5.schema.json`](../schemas/review.v5.schema.json) for all finding fields):

```json
{
  "schemaVersion": "local-review.v1",
  "round": 1,
  "headKind": "commit",
  "verdict": "CHANGES_REQUIRED",
  "reasonCodes": ["required_finding"],
  "repository": "acme/service",
  "baseSha": "0000000000000000000000000000000000000001",
  "headSha": "0000000000000000000000000000000000000002",
  "mergeBaseSha": "0000000000000000000000000000000000000001",
  "policyHash": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
  "configurationHash": "sha256:1111111111111111111111111111111111111111111111111111111111111111",
  "engine": {
    "provider": "codex",
    "adapterId": "codex-subscription",
    "model": "gpt-6.2-sol",
    "effort": "high",
    "credentialMode": "openai_api_key",
    "providerImage": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "computeImage": "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  },
  "usage": {
    "weightedTokens": 1200,
    "toolCalls": 1,
    "outputTokens": 50,
    "costMicrounits": null,
    "costMeasured": false
  },
  "toolCalls": {
    "total": 4,
    "byTool": {
      "repo_read": 2,
      "repo_diff": 1,
      "repo_shell": 1
    }
  },
  "durationMs": 4200,
  "passes": {
    "configured": 1,
    "executed": 1
  },
  "context": {
    "intent": {
      "status": "missing",
      "reason": "Local CLI review has no GitHub pull request body or linked issue context."
    },
    "omissions": [
      {
        "subject": "github_pull_request_context",
        "reason": "Local CLI review ran without GitHub pull request metadata, linked issues, or conversation threads.",
        "material": false
      }
    ]
  },
  "findings": [
    {
      "title": "Publishing before the outbox write loses the row",
      "actionability": "required",
      "severity": "high"
    }
  ],
  "suppressedFindings": [],
  "carriedPriorFindings": [],
  "delta": null,
  "inlineComments": [
    {
      "path": "src/publisher.ts",
      "line": 12,
      "side": "RIGHT",
      "body": "Persist the outbox row before publishing."
    }
  ],
  "markdown": "...\n\n## Local run\n\n- Verdict: CHANGES_REQUIRED",
  "diagnostics": {
    "analysisCondition": "complete",
    "materialCoverage": {
      "complete": true,
      "structuralConflict": false,
      "instructionOmissions": 0,
      "sourceOmissions": 0,
      "materialContextGap": false
    },
    "toolTrace": [],
    "phaseTimingsMs": {
      "resolveMs": 10,
      "fetchAndSnapshotMs": 50,
      "contextMs": 10,
      "inferenceMs": 400,
      "validationMs": 30,
      "totalMs": 500
    }
  }
}
```

## Stand Overview

The local evaluation stand (`scripts/local-stand.mjs`) runs real agentic PR review, Issue analysis, or Issue specification against a local Git repository without touching GitHub.

PR review uses the same exact-base policy, exact-head checkout, `context-manifest.v4`, `review.v5`, provider adapters, controller tools, and coverage validator as the production path. Issue specification reconstructs the nested production triage manifest and specification context manifest. GitHub metadata is supplied by a local adapter, and no Reviews or Check Runs are published.

Replay, recordings, diff-only, and zero-tool modes do not exist for PR review.

Discussion reconsideration is verified with two real agentic runs on the same base/head: the first with `--snapshot-output=/tmp/review.json`, and the second with `--reconsideration-from=/tmp/review.json --discussion=/tmp/comments.json`. `comments.json` contains an array of GitHub issue comments (`id`, `body`, `created_at`, `user: { id, login, type: "User" }`). The snapshot is the structured result of the first run—not a model recording—so the second run invokes a live model and repository tools.

Re-review after a new push is verified with two runs on consecutive heads: `<base> <oldHead> --snapshot-output=/tmp/review.json`, followed by `<base> <newHead> --prior-from=/tmp/review.json`. The second run feeds findings from the first into the `delta` section with production fingerprints and `point_unchanged_since_prior_head` from `git diff` between heads; the stand config must enable `review.sections.delta`. The `context` stage prints `priorFindings`; the `review` stage prints `priorStatuses` (validation verdict per model status entry, plus `status: null` for omitted prior findings). `fixed` is accepted only when its evidence cites an observation digest from the current run (plus PR/issue context digests for PR-level or repo-wide policy findings).

Review never runs or recommends CI-owned validation (builds, full test suites, linters, formatters, typecheckers, or static analyzers). `repo_shell` is strictly for reading/searching source code or narrow runtime reproduction of a specific hypothesis.

## Quick Checks

`source` and `context` stages run deterministically without invoking a model:

```bash
npm run build
npm run stand -- <baseSha> <headSha> --repo-root=<repo> --stage=source
npm run stand -- <baseSha> <headSha> --repo-root=<repo> --stage=context
```

Full `review` runs require digest-pinned provider and compute images. The provider container receives credentials without checkout access; the compute container receives a clean exact-head checkout without credentials or network access:

```bash
GROM_STAND_CODEX_IMAGE=sha256:<provider> \
GROM_STAND_COMPUTE_IMAGE=sha256:<compute> \
npm run stand -- <baseSha> <headSha> \
  --repo-root=<repo> --engine=codex --config=fixtures/stand/instance.yaml
```

For Claude, pass `GROM_STAND_CLAUDE_IMAGE=sha256:<provider>` instead of `GROM_STAND_CODEX_IMAGE` (Claude is the default `--engine`).

Each engine selects its credential explicitly. The stand runs on the maintainer's own machine with the maintainer's own credentials; for which credential modes fit which deployment, see [`compliance.md`](compliance.md).

| Variable | Values | Default |
| --- | --- | --- |
| `GROM_STAND_CODEX_CREDENTIAL` | `api_key`, `subscription` | `subscription` |
| `GROM_STAND_CLAUDE_CREDENTIAL` | `api_key`, `gateway` | `gateway` |
| `GROM_STAND_CLAUDE_RUNTIME` | `agent_sdk`, `messages_api` | `agent_sdk` |

- **Codex `api_key`:** requires `OPENAI_API_KEY`; no Codex home is copied.
- **Codex `subscription`:** copies `auth.json` from `CODEX_HOME` (default `~/.codex`) into a private temporary directory that the stand removes on exit.
- **Claude `api_key`:** requires `ANTHROPIC_API_KEY`.
- **Claude `gateway`:** requires `ANTHROPIC_BASE_URL` pointing at an operator-controlled Anthropic-compatible gateway and a gateway-issued `ANTHROPIC_AUTH_TOKEN`; `ANTHROPIC_CUSTOM_HEADERS`, when set, is forwarded as well for gateways that expect extra headers, but it supplements the token and does not replace it. The stand's preflight check also accepts `CLAUDE_CODE_OAUTH_TOKEN` in place of `ANTHROPIC_AUTH_TOKEN` and forwards it unchanged, but a Claude Code OAuth token is not a gateway-issued credential; see [`compliance.md`](compliance.md). If your gateway sits behind a TLS-intercepting proxy, pass its CA PEM path via `GROM_STAND_CLAUDE_GATEWAY_CA` (mounted as `NODE_EXTRA_CA_CERTS`).
- **Claude `runtime`:** `GROM_STAND_CLAUDE_RUNTIME=messages_api` runs the Messages API runner and needs `GROM_STAND_CLAUDE_IMAGE` to be a `grom-claude-messages` image (`docker/claude-messages.Dockerfile`); the default `agent_sdk` needs the locally built `grom-claude` image. With `messages_api`, the gateway is authenticated by `ANTHROPIC_AUTH_TOKEN` or by an `x-api-key`/`authorization` header in `ANTHROPIC_CUSTOM_HEADERS`; `CLAUDE_CODE_OAUTH_TOKEN` is not accepted.

```bash
GROM_STAND_CODEX_CREDENTIAL=api_key OPENAI_API_KEY=<key> \
GROM_STAND_CODEX_IMAGE=sha256:<provider> \
GROM_STAND_COMPUTE_IMAGE=sha256:<compute> \
npm run stand -- <baseSha> <headSha> --repo-root=<repo> --engine=codex
```

As in production, provider keys and tokens reach only the provider control-plane container. The stand forbids `GITHUB_TOKEN` / `GH_TOKEN` there, and forbids those plus `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, and `CLAUDE_CODE_OAUTH_TOKEN` in compute containers and tool arguments; a checkout containing any of these values is rejected. In `api_key` and `gateway` modes, proxy environment variables (`HTTPS_PROXY`, `https_proxy`, etc.) pass through to the provider container as-is, so host-local proxies should use `host.docker.internal` rather than `127.0.0.1`.

## Issue Analysis & Specification Cases

Specification uses the exact-base checkout, production-shaped triage context, `issue-specification.v2`, provider adapter, and validator. Input is a strict `stand-issue-specification-case.v1` JSON file specifying `installation_id`, `repository`, `expected_base_sha`, `target_revision_digest`, `context_retrieved_at`, `production_run_id`, `prior_subject_state`, `duplicate_evidence: { retrieved_at, items: [] }`, `expected_context_manifest_digest`, `specification_revision`, `issue`, and `issue_analysis`.

Run `--stage=context` with `expected_context_manifest_digest: null` first to compute the `manifestDigest`, record it into the case file, and then run `--stage=specification` (which requires a sealed non-null digest):

```bash
GROM_STAND_CLAUDE_IMAGE=sha256:<provider> \
GROM_STAND_COMPUTE_IMAGE=sha256:<compute> \
npm run stand -- <baseSha> --stage=specification \
  --issue-input=/tmp/issue-specification-case.json --repo-root=<repo>
```

Issue analysis uses `stand-issue-analysis-case.v1` (same shape without `specification_revision` and `issue_analysis`):

```bash
GROM_STAND_CLAUDE_IMAGE=sha256:<provider> \
GROM_STAND_COMPUTE_IMAGE=sha256:<compute> \
npm run stand -- <baseSha> --stage=analysis \
  --issue-input=/tmp/issue-analysis-case.json --repo-root=<repo>
```

When `--snapshot-output` is given, the target path is exclusively reserved before inference so an existing or invalid path never wastes provider quota. If writing fails after inference, the full validated snapshot prints to stdout as a `snapshot_recovery` JSON line before exiting non-zero. Unfinished runs leave the mode-0600 placeholder in place for manual inspection without TOCTOU deletion.

## Corpus & Large-Case Evaluation

Semantic regression cases live in `fixtures/stand/corpus.v1.json`:

```bash
GROM_STAND_CODEX_IMAGE=sha256:<provider> \
GROM_STAND_COMPUTE_IMAGE=sha256:<compute> \
npm run stand -- --eval-case=<id> --eval-variant=faulty --repo-root=<repo>
```

Generate and test the 3,001-file / 32+ MiB large-diff case locally without storing large blobs in Git:

```bash
npm run stand:prepare-large -- --output=/tmp/grom-large-review
npm run stand -- --eval-case=large-generated-runtime-regression \
  --eval-variant=faulty --repo-root=/tmp/grom-large-review --stage=source
```

For cases with `fixed_head_sha`, `--eval-variant=fixed` forbids re-reporting the fixed defect while still allowing other evidence-backed findings.

## Output Stages

Each stage emits structured JSON:

- `source`: exact base/head/merge-base, changed file count and digest, diff byte size and digest;
- `context`: `context-manifest.v4` digest (PR review), triage manifest/prompt digest (Issue analysis), or specification wrapper and instruction manifest digests;
- `review`: image digests, prompt digest, usage, tool trace digest, and findings;
- `eval`: whether the oracle defect was found and required digest-bound observations were recorded;
- `analysis`: image digests, digests, usage, validated `issue-analysis.v1`, and rendered comment body;
- `specification`: image digests, digests, usage, and validated `issue-specification.v2`.

Review succeeds only after `review.v5` schema/identity validation and the same-session adversarial completion challenge (`request_review_completion` followed by a fresh non-empty `repo_read` or `repo_diff` carrying `review_challenge_nonce`). `repo_shell`, search, and hosted web do not unlock completion. Zero tool trace cannot claim complete coverage, and `budget_exhausted`, incomplete inventory/diff, or missing required sources forbid a clean verdict.
