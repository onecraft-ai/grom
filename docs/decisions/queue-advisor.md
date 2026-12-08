# ADR: Read-Only Queue Failure Advisor (`queue.advisor`)

## Context

When a pull request in `grom/queue` fails on two independently assembled merge candidates (`singleton_failure_confirmed`), the queue evicts it. Without context, authors have to open raw GitHub Actions logs manually to distinguish a deterministic test/build failure from an environment or transient issue.

## Decision

1. **Advisory only — zero queue-mutation authority:** `QueueAdvisor` never mutates `queue-state-machine.ts`, never alters readiness, and never retries a PR automatically.
2. **Non-blocking & bounded:** Diagnoses run asynchronously off the main queue poll loop, capped by `maxConcurrent` and a rolling 24-hour `maxPerDay` budget, and deduplicated by `(repositoryId, prNumber, headSha, failingRunIds)`.
3. **Log-scoped isolation:** `QueueDiagnosisEngine` runs in the isolated Claude provider container (`ClaudeTurnDriver`) with only `log_search` and `log_read` dynamic tools over already-fetched CI job logs. It has no repository checkout tools, no hosted web tools, and no GitHub tokens.
4. **Strict structured contract:** Outputs are accepted solely via the closed `schemas/queue-diagnosis.v1.schema.json` channel (validated with Ajv) and rendered by the coordinator with inline-code escaping within GitHub's 65,535-character Check Run summary limit.
5. **Separate SQLite store:** Diagnosis records live in `state/queue/grom-queue-advisor.sqlite` (`migrations/advisor/`) rather than `grom-queue.sqlite`, preserving instant schema-compatible rollback to `v0.24.1`.
