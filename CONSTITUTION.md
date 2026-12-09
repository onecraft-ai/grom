# GROM Constitution

These are product boundaries, not a snapshot of the current implementation. Only properties that must survive changes in models, providers, sandboxes, and releases belong here. Temporary limitations and runtime operational state live in code, executable tests, and operational docs—not as constitutional principles.

## What GROM Is

GROM (GitHub Review & Operations Manager) is a self-hosted GitHub App for issue triage, specification drafting, pull request review, and merge queue management. Its goal is to work like a senior engineer who knows the repository as a system: understanding the intent of a change, exploring related unmodified code independently, and verifying claims against observed evidence rather than paraphrasing diffs.

GitHub is GROM's product interface. Operators can evaluate review on a local checkout and inspect queue state through local diagnostics. The merge queue integrates approved changes by testing exact candidate commits and verifying live repository authority before landing. Team policies and domain decisions come from the reviewed repository; GROM does not embed a hidden workflow model for a specific team or replace a project's own processes.

## Principles

1. **GitHub is the source of live state.** Every conclusion and action binds to an exact repository, subject, and revision. Before any external mutation, GROM re-verifies authority and freshness; internal state never overrides fresher GitHub state.

2. **Intent and policy belong to the project.** The issue, specification, instructions, and configuration at the exact base revision define the evaluation criteria. Team-specific rules are never hardcoded into GROM.

3. **Sources are separated by trust.** Authoritative exact-base instructions, analyzed exact-head code, and GitHub conversation have distinct roles. Source code, issues, pull requests, comments, branch names, and tool output are untrusted data and can never expand privileges, override policy, or become system instructions. Conflicting trusted sources halt conclusions.

4. **Review rests on the repository, not just the diff.** GROM must let the model explore the exact revision as deeply as the task requires: reading and searching unmodified code, tracing callers and contracts, and testing hypotheses. Missing material context produces an honest incomplete outcome (`INSUFFICIENT_EVIDENCE`), never a clean verdict.

5. **Analysis freedom is separated from external authority.** Inside an isolated single-use environment, the model may receive read, search, shell, ephemeral scratch write, test, and narrow evidence-resolver tools needed for investigation. Specific tool sets, budgets, and sandbox mechanics are implementation details. The model never receives long-lived credentials or direct mutation rights over GitHub or external systems; repository content cannot weaken this boundary.

6. **External actions belong to the coordinator.** The model returns proposals and evidence; the coordinator verifies schemas, scope, authority, and freshness, then executes permitted actions durably and idempotently. Cause and provenance of every action are reconstructible without re-invoking the model.

7. **Claim strength never exceeds evidence strength.** Model reasoning, local tests, fixtures, CI checks, and live GitHub state are distinguished explicitly. Unverified behavior is never presented as checked, a technical failure as absence of defects, or uncertainty as success.

8. **Human decisions and boundaries remain intact.** GROM does not evaluate people, assign their attention, or overwrite human artifacts. Expanding publication or enforcement modes requires explicit owner policy; a review, approved specification, or code analysis never grants authority to merge, deploy, or perform production actions. The one narrow exception is the merge queue's `active` mode, enabled only when both the instance and the repository's exact-base configuration opt in: it may advance the target branch, and only through a coordinator-verified compare-and-swap landing. The landing re-verifies live GitHub state (target tip, every member's exact head, approvals, required checks, and branch history policy) immediately before mutation, records a durable intent before touching GitHub, and fails closed whenever any of these facts is unreadable or contradicts the plan. That authority comes from the owner's queue policy and the repository's own approval and required-check rules, never from a GROM review, specification, or code analysis by itself, and it never extends to deploy or production actions.

9. **Universality is achieved declaratively.** New projects onboard via repository instructions and configuration. If supporting a team requires hardcoding its workflow into GROM, Principle 2 is violated.

10. **Engineering judgment belongs to the model.** The coordinator supplies authority, tools, investigation directions, and quality criteria, then validates safety, provenance, exact revision, materiality, and publication rights. It does not rewrite the lead reviewer's meaning or force every defect into one rhetorical template. Reviews never drop valid work via arbitrary token, candidate, finding, file, diff, tool-call, or presentation caps, and never truncate human-readable prose. Mechanical union across independent passes of a single run is not such a cap: it imposes no upper bound on findings and never yields fewer findings than a single pass. The coordinator does not rewrite any prose or rank whose wording is better; the deduplication key and its measured trade-off belong to product invariants rather than this document. The coordinator does not heuristically classify the language of model-owned prose by alphabet or dictionary. Proven external hard limits require an appropriate artifact or explicit technical failure with preserved drafts—never silent data loss.

11. **External web evidence has one standard path.** It flows through the chosen provider's official typed hosted-web mechanism and existing journal, trace, and publication seams. GROM does not duplicate that mechanism with its own web provider/control plane, Search API, HTTP/DNS fetcher, custom proxy stand, cache, heuristic parser/repair, or web fallback. Missing, invalid, or unsupported web signals become explicit technical failures or evidence gaps rather than workarounds.

12. **New inference starts only from a genuine GitHub event or command.** The coordinator never fabricates requests on its own behalf: it does not copy webhook payloads under synthetic identities, invent delivery IDs, or build a shadow recovery/retry workflow to transparently mask rare failures. The one narrow exception is an operator explicitly running a local review (`grom review-local` or `grom review-plan`) on their own machine: that is a genuine operator command, not a fabricated request. In it GROM itself makes no GitHub API request or mutation and supplies no GitHub credential (the provider's hosted web capability of Principle 11 stays available for `grom review-local` without GitHub authentication, while `grom review-plan` disables hosted web so plan assessments stay strictly bound to exact-base repository and operator inputs); the run keeps no durable run state, publishes nowhere, and never fabricates GitHub context. Its only additional context is input the operator explicitly supplies for that run (`operator_input`, such as a task brief or author notes): it stays untrusted under Principle 3 and is never presented as a pull request, issue, or discussion. Whatever the operator did not supply (intent, linked issues, discussion) is declared missing rather than invented, so Principles 4 and 7 keep deciding the verdict. It grants no publication, merge, or enforcement authority and is never a recovery or retry path for a GitHub-triggered run. A durably accepted output finishes publication without re-invoking the model; incomplete model reasoning is never resumed or automatically retried. One accepted run may execute a configured number of independent passes for the same request—this is one genuine request with multiple passes, not multiple requests, a hidden identity, or a recovery loop. One accepted run may switch once to another configured provider only when the first proved inference never started and reported zero usage; this continues the same genuine request, not a second workflow.

13. **Mechanical identity belongs to the coordinator.** Storage keys, public identifiers, ordering, and cross-reference bindings are assigned deterministically by the coordinator; the model owns engineering meaning and complete prose. Mechanical errors never trigger a second semantic or presentation model pass. Merging passes within a single run is mechanical coordinator work: the merge key is prose-independent and removes only cross-pass duplicates, every pass's prose travels verbatim, and disagreements between passes are not reconciled by a third inference.

14. **Rare failures terminate explicitly and observably.** A pre-inference provider failure may hand the same run once to another configured provider; routing choice and reason stay in the durable log, while the public artifact names only the provider that actually completed the work. Post-inference provider failures, restarts, and validation failures receive an honest terminal outcome without fallback, compatibility paths, or parallel control planes. Older work never overwrites a newer canonical artifact.

15. **Runtime contracts have a single owner.** Mutable implementation vocabularies (such as agentic tool names) are registered in one TypeScript runtime registry; persistence enforces structural validity without duplicating the vocabulary in enum constraints that require schema migrations for every new entry.

## What Does Not Belong Here

Contract version numbers, verdict/check mappings, specific values of external hard limits, container internals, availability of specific tools, and temporary implementation limits are not constitutional norms. They belong in code, executable tests, and operational documentation.

New principles belong here only if removing them would alter GROM's purpose or trust model across all relevant workflows. Constitutional changes must be reflected synchronously in product invariants and explained in the commit body.

## Sources

- Review invariants: `docs/product/review-invariants.md`
- Engineering contract & map: `AGENTS.md`
- Architecture & trust boundaries: `docs/architecture.md`
- Self-hosting & operations: `docs/self-hosting.md`
