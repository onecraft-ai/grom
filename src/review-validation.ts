import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import Ajv2020Module, {
  type AnySchemaObject,
  type ErrorObject,
  type ValidateFunction,
} from "ajv/dist/2020.js";
import {
  type EngineEffort,
  isEngineEffort,
  digestJson,
  type EngineAdapterResult,
  type ReviewEngineRequest,
} from "./engines/contract.js";
import type { TrustedEvidenceObservation } from "./review-policy.js";

type FindingLocationV1 =
  | {
      readonly type: "diff";
      readonly path: string;
      readonly side: "LEFT" | "RIGHT";
      readonly line: number;
    }
  | { readonly type: "file"; readonly path: string; readonly line: number }
  | {
      readonly type: "pull_request";
      readonly field: "title" | "body" | "metadata" | "intent" | "linked_issue" | "state";
    }
  | { readonly type: "repository"; readonly rule: string };

type ReviewActionability = "informational" | "suggested" | "required";

export type ReviewConclusion =
  | "CLEAN"
  | "NO_BLOCKERS"
  | "CHANGES_SUGGESTED"
  | "CHANGES_REQUIRED"
  | "INSUFFICIENT_EVIDENCE";

export interface ReviewFindingV5 {
  readonly severity: "low" | "medium" | "high" | "critical";
  readonly actionability: ReviewActionability;
  readonly category:
    | "correctness"
    | "security"
    | "reliability"
    | "performance"
    | "maintainability"
    | "testing"
    | "documentation"
    | "policy";
  readonly title: string;
  readonly body: string;
  readonly suggestion?: string;
  readonly location: FindingLocationV1;
  readonly confidence: number;
  readonly evidence?: readonly ReviewEvidenceV5[];
}

export interface ReviewEvidenceV5 {
  readonly provenance_class:
    | "repository_observation"
    | "operator_artifact"
    | "reproduced_test"
    | "ci_result"
    | "official_documentation"
    | "dependency_source"
    | "security_advisory"
    | "independent_engine"
    | "authorized_human"
    | "local_experiment"
    | "inference";
  readonly claim: string;
  readonly source: string;
  readonly version?: string;
  readonly retrieved_at?: string;
  readonly exit_status?: number;
  readonly content_digest: string;
}

export interface ReviewOverviewV1 {
  readonly purpose: string;
  readonly changes: readonly string[];
  readonly files: readonly { readonly path: string; readonly role: string }[];
}

interface ReviewBase {
  readonly installation_id: string;
  readonly repository: { readonly id: string; readonly owner: string; readonly name: string };
  readonly pull_request: { readonly number: number };
  readonly run_id: string;
  readonly merge_base_sha: string;
  readonly base_sha: string;
  readonly head_sha: string;
  readonly policy_hash: string;
  readonly configuration_hash: string;
  readonly engine: {
    readonly adapter: string;
    readonly adapter_version: string;
    readonly model: string;
    readonly credential_mode: string;
    readonly effort?: EngineEffort;
    readonly provider?: string;
  };
  readonly conclusion: ReviewConclusion;
  readonly overview: ReviewOverviewV1;
  readonly summary: string;
  readonly risk: "none" | "low" | "medium" | "high" | "critical";
  readonly checks: readonly {
    readonly obligation_id?: string;
    readonly name: string;
    readonly status: "passed" | "failed" | "skipped" | "unavailable";
    readonly evidence?: readonly ReviewEvidenceV5[];
  }[];
  readonly unverified_assumptions: readonly { readonly claim: string; readonly impact: string }[];
  readonly human_review_needs: readonly { readonly area: string; readonly reason: string }[];
  readonly findings: readonly ReviewFindingV5[];
}

export type PriorFindingStatusV5 = "fixed" | "still_open" | "withdrawn" | "not_examined";

export interface ReviewPriorFindingStatusV5 {
  readonly fingerprint: string;
  readonly status: PriorFindingStatusV5;
  readonly reason?: string;
  readonly evidence?: readonly ReviewEvidenceV5[];
}

export interface ReviewV5 extends ReviewBase {
  readonly schema_version: "review.v5";
  readonly coverage: {
    readonly status: "complete" | "partial" | "insufficient";
    readonly context_manifest_digest: string;
    readonly inventory_digest: string;
    readonly reviewed: { readonly count: number; readonly digest: string };
    readonly omitted: { readonly count: number; readonly digest: string };
  };
  readonly prior_finding_statuses?: readonly ReviewPriorFindingStatusV5[];
}

interface ContextManifestV1 {
  readonly schema_version: "context-manifest.v1";
  readonly run_id: string;
  readonly installation_id: string;
  readonly repository: { readonly id: string; readonly owner: string; readonly name: string };
  readonly target: {
    readonly type: "pull_request";
    readonly number: number;
  };
  readonly revision: {
    readonly type: "pull_request";
    readonly base_sha: string;
    readonly head_sha: string;
    readonly merge_base_sha: string;
    readonly full_diff_source_id: string;
  };
  readonly policy: {
    readonly authoritative_base_sha: string;
    readonly policy_hash: string;
    readonly configuration_hash: string;
  };
  readonly intent:
    | { readonly status: "linked_issue" | "pull_request_body"; readonly source_id: string }
    | { readonly status: "missing"; readonly reason: string };
  readonly changed_files: readonly { readonly path: string; readonly source_id: string }[];
  readonly sources: readonly {
    readonly id: string;
    readonly kind: string;
    readonly trust: "authoritative" | "untrusted";
    readonly actor_id?: string;
    readonly actor_login?: string;
    readonly repository?: { readonly id: string; readonly owner: string; readonly name: string };
    readonly permission?: string;
    readonly provenance?: {
      readonly provider: string;
      readonly locator: string;
      readonly retrieved_at: string;
    };
    readonly content_digest: string;
  }[];
  readonly selection: {
    readonly metadata_source_id: string;
    readonly linked_issue_source_id?: string | null;
    readonly pull_request_body_source_id?: string | null;
    readonly mentioned_issue_source_ids?: readonly string[];
    readonly ci_source_ids: readonly string[];
    readonly codeowners_source_ids: readonly string[];
    readonly base_instruction_source_ids: readonly string[];
    readonly prior_finding_source_ids: readonly string[];
    readonly dependency_source_ids: readonly string[];
    readonly related_code_source_ids: readonly string[];
    readonly related_documentation_source_ids: readonly string[];
  };
  readonly omissions: readonly {
    readonly subject: string;
    readonly reason: string;
    readonly material: boolean;
  }[];
}

type ReviewContextManifestBase = Omit<
  ContextManifestV1,
  "schema_version" | "selection" | "intent"
> & {
  readonly intent:
    | { readonly status: "linked_issues"; readonly source_ids: readonly string[] }
    | { readonly status: "pull_request_body"; readonly source_id: string }
    | { readonly status: "operator_task"; readonly source_id: string }
    | { readonly status: "missing"; readonly reason: string };
  readonly selection: Omit<ContextManifestV1["selection"], "linked_issue_source_id"> & {
    readonly linked_issue_source_ids: readonly string[];
    readonly conversation_source_ids: readonly string[];
    readonly repository_permission_source_ids?: readonly string[];
    readonly prior_artifact_source_ids: readonly string[];
    readonly feedback_source_ids: readonly string[];
    readonly obligation_source_ids?: readonly string[];
  };
  readonly conversation: {
    readonly items: readonly {
      readonly source_id: string;
      readonly kind:
        | "issue_comment"
        | "review_summary"
        | "inline_comment"
        | "inline_reply"
        | "linked_issue_comment"
        | "prior_grom_artifact"
        | "review_feedback";
      readonly author_role: "grom" | "author" | "maintainer" | "contributor" | "other";
      readonly actor_id?: string;
      readonly actor_login?: string;
      readonly authority_source_id?: string;
      readonly created_at: string;
      readonly body: string;
      readonly reply_to_source_id?: string;
    }[];
    readonly omitted_count: number;
    readonly truncated: boolean;
  };
};

type ContextManifestV4 = Omit<ReviewContextManifestBase, "changed_files"> & {
  readonly schema_version: "context-manifest.v4";
  readonly change_inventory: {
    readonly source_id: string;
    readonly count: number;
    readonly content_digest: string;
  };
  readonly stack?: {
    readonly source_id: string;
    readonly position: number;
    readonly size: number;
    readonly trunk_ref: string;
  };
};

function rawContentDigest(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

type ContextManifest = ContextManifestV4;

export function hasMaterialContextGap(
  omissions: readonly { readonly subject: string; readonly material: boolean }[],
  changedFiles: readonly string[],
): boolean {
  const changedPaths = new Set(changedFiles);
  return omissions.some(({ subject, material }) => material && !changedPaths.has(subject));
}

export interface TrustedDiffIndex {
  readonly changedFiles: readonly string[];
  readonly materialFiles: readonly string[];
  readonly anchors: readonly {
    readonly path: string;
    readonly side: "LEFT" | "RIGHT";
    readonly line: number;
  }[];
  readonly anchorRanges?: readonly {
    readonly path: string;
    readonly side: "LEFT" | "RIGHT";
    readonly startLine: number;
    readonly endLine: number;
  }[];
  readonly snapshotFiles: readonly { readonly path: string; readonly lineCount: number }[];
  readonly fullDiffDigest: string;
}

export const reviewValidationStages = ["parse", "schema", "structural", "secret"] as const;

export type ValidationStage = (typeof reviewValidationStages)[number];

export function isReviewValidationStage(value: string): value is ValidationStage {
  return (reviewValidationStages as readonly string[]).includes(value);
}

export interface ValidationIssue {
  readonly code: string;
  readonly path: string;
  readonly keyword?: string;
  readonly actual?: string;
  readonly expected?: readonly string[];
}

export interface ReviewValidationFailure {
  readonly stage: ValidationStage;
  readonly issues: readonly ValidationIssue[];
}

type ValidationOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly stage: ValidationStage;
      readonly issues: readonly ValidationIssue[];
    };

interface ValidatedContextManifest {
  readonly value: ContextManifest;
  readonly materialOmission: boolean;
}

export const structuralFindingIssueCodes = [
  "diff_anchor_invalid",
  "file_location_invalid",
] as const;

type StructuralFindingIssueCode = (typeof structuralFindingIssueCodes)[number];

interface StructuralFindingIssue {
  readonly code: StructuralFindingIssueCode;
  readonly path: string;
}

interface StructurallyValidatedFinding {
  readonly status: "structurally_valid" | "rejected";
  readonly candidate: ReviewFindingV5;
  readonly issues: readonly StructuralFindingIssue[];
}

export interface StructurallyValidatedReview {
  readonly review: ReviewV5;
  readonly findings: readonly StructurallyValidatedFinding[];
  readonly changedFileCount: number;
}

const trustedValidatedReviews = new WeakSet<object>();

export function isTrustedStructurallyValidatedReview(
  value: unknown,
): value is StructurallyValidatedReview {
  return value !== null && typeof value === "object" && trustedValidatedReviews.has(value);
}

export function filterStructurallyValidatedReview(
  value: StructurallyValidatedReview,
  keep: (finding: ReviewFindingV5) => boolean,
): StructurallyValidatedReview {
  if (!isTrustedStructurallyValidatedReview(value)) {
    throw new Error("review finding filter requires trusted validation output");
  }
  const indexes = value.findings
    .map((finding, index) => ({ finding, index }))
    .filter(({ finding }) => keep(finding.candidate))
    .map(({ index }) => index);
  if (indexes.length === value.findings.length) return value;
  const filteredReviews = indexes.flatMap((index) => {
    const finding = value.review.findings[index];
    return finding === undefined ? [] : [structuredClone(finding)];
  });
  const filteredFindings = indexes.flatMap((index) => {
    const finding = value.findings[index];
    return finding === undefined ? [] : [structuredClone(finding)];
  });
  if (filteredReviews.length !== indexes.length || filteredFindings.length !== indexes.length) {
    throw new Error("review finding filter lost validated index alignment");
  }
  const validated = deepFreeze({
    review: {
      ...structuredClone(value.review),
      findings: filteredReviews,
    },
    findings: filteredFindings,
    changedFileCount: value.changedFileCount,
  });
  trustedValidatedReviews.add(validated);
  return validated;
}

export function withSanitizedPriorFindingStatuses(
  value: StructurallyValidatedReview,
  statuses: readonly ReviewPriorFindingStatusV5[],
): StructurallyValidatedReview {
  if (!isTrustedStructurallyValidatedReview(value)) {
    throw new Error("prior finding status sanitization requires trusted validation output");
  }
  const validated = deepFreeze({
    review: {
      ...structuredClone(value.review),
      prior_finding_statuses: structuredClone(statuses),
    },
    findings: structuredClone(value.findings),
    changedFileCount: value.changedFileCount,
  });
  trustedValidatedReviews.add(validated);
  return validated;
}

const riskOrder = ["none", "low", "medium", "high", "critical"] as const;
const coverageOrder = ["complete", "partial", "insufficient"] as const;
const checkStatusOrder = ["passed", "skipped", "unavailable", "failed"] as const;
// The worst outcome for a prior finding is the one least inclined to declare it closed: a pass that
// called the defect live must not be hidden by a pass that called it fixed.
const priorFindingStatusOrder = ["fixed", "withdrawn", "not_examined", "still_open"] as const;

function worst<T extends string>(order: readonly T[], left: T, right: T): T {
  return order.indexOf(left) >= order.indexOf(right) ? left : right;
}

function uniqueBy<T>(items: readonly T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const value = key(item);
    if (seen.has(value)) return false;
    seen.add(value);
    return true;
  });
}

// Union of the passes of one run. The coordinator combines results without rewriting meaning:
// each pass's prose is carried verbatim, and only a finding whose category and code location are
// already taken by an earlier pass is dropped (Constitution, principles 10 and 13).
export function mergeStructurallyValidatedReviews(
  passes: readonly StructurallyValidatedReview[],
  unionKey: (finding: ReviewFindingV5) => string,
  passNumbers: readonly number[],
): StructurallyValidatedReview {
  const [first] = passes;
  if (first === undefined) throw new Error("review merge requires at least one pass");
  if (passes.some((pass) => !isTrustedStructurallyValidatedReview(pass))) {
    throw new Error("review merge requires trusted validation output");
  }
  if (passNumbers.length !== passes.length) {
    throw new Error("review merge requires a pass number for every pass");
  }
  // Only pass 1 writes "Key changes": without it the union has no such list (invariant 20).
  const leadChanges = passes.flatMap((pass, index) =>
    passNumbers[index] === 1 ? pass.review.overview.changes : [],
  );
  if (passes.length === 1) {
    if (leadChanges.length === first.review.overview.changes.length) return first;
    const alone = deepFreeze({
      ...first,
      review: { ...first.review, overview: { ...first.review.overview, changes: [] } },
    }) as StructurallyValidatedReview;
    trustedValidatedReviews.add(alone);
    return alone;
  }
  const identity = (pass: StructurallyValidatedReview) => {
    const { review } = pass;
    return digestJson({
      installation_id: review.installation_id,
      repository: review.repository,
      pull_request: review.pull_request,
      run_id: review.run_id,
      merge_base_sha: review.merge_base_sha,
      base_sha: review.base_sha,
      head_sha: review.head_sha,
      policy_hash: review.policy_hash,
      configuration_hash: review.configuration_hash,
      // Only the required engine fields: structural validation checks those against the trusted
      // result, while the schema allows omitting `effort` and `provider`. A difference in an
      // optional field is not an identity mismatch, and an otherwise successful inference must not
      // fail on it with an unhandled merge error.
      engine: {
        adapter: review.engine.adapter,
        adapter_version: review.engine.adapter_version,
        model: review.engine.model,
        credential_mode: review.engine.credential_mode,
      },
      changedFileCount: pass.changedFileCount,
      context_manifest_digest: review.coverage.context_manifest_digest,
      inventory_digest: review.coverage.inventory_digest,
    });
  };
  const expectedIdentity = identity(first);
  if (passes.some((pass) => identity(pass) !== expectedIdentity)) {
    throw new Error("review merge requires identical pass identity");
  }
  // Key multiplicity comes from the best pass, not the first one seen: two defects of the same
  // category at one location, reported by one pass, both survive the union. Different defects with
  // the same key reported by different passes are indistinguishable by the key and collapse; that
  // is the measured cost of collapsing, not a cap: the model sets the upper bound on findings, and
  // the union never yields fewer than a single pass would.
  // On equal multiplicity, the pass with a diff anchor wins: only such a finding gets an inline thread.
  const keyCounts = passes.map((pass) => {
    const counts = new Map<string, { count: number; anchored: number }>();
    for (const finding of pass.findings) {
      const key = unionKey(finding.candidate);
      const seen = counts.get(key) ?? { count: 0, anchored: 0 };
      counts.set(key, {
        count: seen.count + 1,
        anchored: seen.anchored + (finding.candidate.location.type === "diff" ? 1 : 0),
      });
    }
    return counts;
  });
  const keyOwner = new Map<string, number>();
  for (const [passIndex, counts] of keyCounts.entries()) {
    for (const [key, { count, anchored }] of counts) {
      const owner = keyOwner.get(key);
      const held = owner === undefined ? undefined : keyCounts[owner]?.get(key);
      if (
        held === undefined ||
        count > held.count ||
        (count === held.count && anchored > held.anchored)
      )
        keyOwner.set(key, passIndex);
    }
  }
  const keptReviewFindings: ReviewFindingV5[] = [];
  const keptFindings: StructurallyValidatedFinding[] = [];
  for (const [passIndex, pass] of passes.entries()) {
    for (const [index, finding] of pass.findings.entries()) {
      const candidate = pass.review.findings[index];
      if (candidate === undefined) throw new Error("review merge lost validated index alignment");
      if (keyOwner.get(unionKey(finding.candidate)) !== passIndex) continue;
      keptReviewFindings.push(structuredClone(candidate));
      keptFindings.push(structuredClone(finding));
    }
  }
  const reviews = passes.map(({ review }) => review);
  // Coverage is carried as one consistent set: status, reviewed, and omitted belong to one pass,
  // otherwise partial would be published with another pass's empty omitted set.
  const mergedCoverage = reviews
    .map(({ coverage }) => coverage)
    .reduce((left, right) =>
      worst(coverageOrder, left.status, right.status) === left.status ? left : right,
    );
  // Each summary is written relative to its own pass's conclusion: joined without labels, they read
  // as one conclusion and may contradict the verdict recomputed from the union. Prose is neither
  // edited nor reconciled, but the pass whose own conclusion matches the final one goes first: the
  // reader starts with the effective conclusion, and the divergence stays visible.
  // Identical text is printed once: repeating it would present agreement between passes as divergence.
  // Pass prose is carried verbatim: identical text is printed once, divergent text is labeled per
  // pass. The coordinator has no right to choose whose wording is better.
  const mergedProse = (
    values: readonly (string | undefined)[],
    order: readonly number[],
  ): string => {
    const distinct = uniqueBy(order, (index) => (values[index] ?? "").trim());
    const [leading] = distinct;
    if (leading === undefined) throw new Error("review merge lost pass prose");
    return distinct.length === 1
      ? (values[leading] ?? "")
      : distinct
          .map((index) => `[${String(index + 1)}/${String(values.length)}] ${values[index] ?? ""}`)
          .join("\n\n");
  };
  const namedOrder = (values: readonly (string | undefined)[]) =>
    values.flatMap((value, index) => (value === undefined ? [] : [index]));
  // The same item reported by several passes is merged by key, but its prose belongs to each pass
  // separately. Taking one pass's wording would mean choosing whose is better, so the prose of every
  // pass is collected per key and joined with the same mergedProse.
  const proseByKey = <T>(
    lists: readonly (readonly T[])[],
    key: (item: T) => string,
    prose: (item: T) => string,
  ): Map<string, (string | undefined)[]> => {
    const byKey = new Map<string, (string | undefined)[]>();
    for (const [passIndex, list] of lists.entries()) {
      for (const item of list) {
        const slot = byKey.get(key(item)) ?? Array.from({ length: lists.length }, () => undefined);
        slot[passIndex] ??= prose(item);
        byKey.set(key(item), slot);
      }
    }
    return byKey;
  };
  const keyedProse = (
    byKey: Map<string, (string | undefined)[]>,
    key: string,
    fallback: string,
  ) => {
    const values = byKey.get(key);
    return values === undefined ? fallback : mergedProse(values, namedOrder(values));
  };
  const assumptionImpacts = proseByKey(
    reviews.map(({ unverified_assumptions }) => unverified_assumptions),
    ({ claim }) => claim,
    ({ impact }) => impact,
  );
  const mergedAssumptions = uniqueBy(
    reviews.flatMap(({ unverified_assumptions }) => unverified_assumptions),
    ({ claim }) => claim,
  ).map((assumption) => ({
    ...assumption,
    impact: keyedProse(assumptionImpacts, assumption.claim, assumption.impact),
  }));
  const summaries = reviews.map(({ summary }) => summary);
  const leadingConclusion = expectedReviewConclusion({
    coverage: mergedCoverage,
    findings: keptReviewFindings,
    unverified_assumptions: mergedAssumptions,
  });
  const summaryOrder = reviews
    .map((review, index) => ({ index, decisive: review.conclusion === leadingConclusion }))
    .sort((left, right) => Number(right.decisive) - Number(left.decisive))
    .map(({ index }) => index);
  const mergedSummary = mergedProse(summaries, summaryOrder);
  // A maintainer obligation is identified by obligation_id, not by its title: passes may name the
  // same obligation differently, and a name-based key would split one or merge two.
  // It is reduced to the worst outcome: a successful pass must not hide a sibling's failed result,
  // and the evidence of both is kept.
  const checkKey = (check: ReviewV5["checks"][number]) =>
    check.obligation_id === undefined
      ? `own\u0000${digestJson(check)}`
      : `obligation\u0000${check.obligation_id}`;
  const checkNames = proseByKey(
    reviews.map(({ checks }) => checks),
    checkKey,
    ({ name }) => name,
  );
  const checkGroups = new Map<string, ReviewV5["checks"][number][]>();
  for (const check of reviews.flatMap(({ checks }) => checks)) {
    const key = checkKey(check);
    checkGroups.set(key, [...(checkGroups.get(key) ?? []), check]);
  }
  const mergedChecks = Array.from(checkGroups.values(), (group) => {
    const [lead] = group;
    if (lead === undefined) throw new Error("review merge lost a check group");
    if (group.length === 1) return lead;
    const status = group
      .map(({ status }) => status)
      .reduce((left, right) => worst(checkStatusOrder, left, right));
    const evidence = uniqueBy(
      group.flatMap(({ evidence: items }) => items ?? []),
      (item) => digestJson(item),
    );
    const named = group.find((check) => check.status === status) ?? lead;
    return {
      ...named,
      name: keyedProse(checkNames, checkKey(lead), named.name),
      status,
      ...(evidence.length === 0 ? {} : { evidence }),
    };
  });
  const fileRoles = proseByKey(
    reviews.map(({ overview }) => overview.files),
    ({ path }) => path,
    ({ role }) => role,
  );
  // The fate of a prior finding belongs to every pass: without merging by fingerprint only the first
  // pass's verdict would survive and the rest would vanish silently, exactly what the section exists to prevent.
  // Deduplicate within each pass first (first-wins) to match single-pass sanitizePriorFindingStatuses.
  const priorStatusLists = reviews.map(({ prior_finding_statuses }) => {
    const seen = new Set<string>();
    const deduped: ReviewPriorFindingStatusV5[] = [];
    for (const entry of prior_finding_statuses ?? []) {
      if (seen.has(entry.fingerprint)) continue;
      seen.add(entry.fingerprint);
      deduped.push(entry);
    }
    return deduped;
  });
  // The reason belongs to the status, not the fingerprint: without the status in the key, "Open"
  // would be printed with another pass's withdrawal rationale.
  const priorStatusReasons = proseByKey(
    priorStatusLists.map((list) => list.filter(({ reason }) => reason !== undefined)),
    ({ fingerprint, status }) => `${fingerprint}\u0000${status}`,
    ({ reason }) => reason ?? "",
  );
  const priorStatusGroups = new Map<string, ReviewPriorFindingStatusV5[]>();
  for (const status of priorStatusLists.flat()) {
    priorStatusGroups.set(status.fingerprint, [
      ...(priorStatusGroups.get(status.fingerprint) ?? []),
      status,
    ]);
  }
  const mergedPriorFindingStatuses = Array.from(priorStatusGroups.values(), (group) => {
    const [lead] = group;
    if (lead === undefined) throw new Error("review merge lost a prior finding status group");
    if (group.length === 1) return lead;
    const status = group
      .map(({ status: value }) => value)
      .reduce((left, right) => worst(priorFindingStatusOrder, left, right));
    const named = group.find((item) => item.status === status) ?? lead;
    const evidence = uniqueBy(
      group.flatMap(({ evidence: items }) => items ?? []),
      (item) => digestJson(item),
    );
    const reason = keyedProse(
      priorStatusReasons,
      `${lead.fingerprint}\u0000${status}`,
      named.reason ?? "",
    );
    return {
      ...named,
      status,
      ...(reason.length === 0 ? {} : { reason }),
      ...(evidence.length === 0 ? {} : { evidence }),
    };
  });
  // Questions for a human are not merged by meaning: an exact repeat is dropped, and the rest carry
  // the pass number so the author can see that similar questions came from independent passes.
  const humanNeeds = uniqueBy(
    reviews.flatMap(({ human_review_needs }, pass) =>
      human_review_needs.map((need) => ({ need, pass })),
    ),
    ({ need }) => `${need.area}\u0000${need.reason}`,
  );
  const mergedHumanNeeds =
    new Set(humanNeeds.map(({ pass }) => pass)).size < 2
      ? humanNeeds.map(({ need }) => need)
      : humanNeeds.map(({ need, pass }) => ({
          ...need,
          area: `[${String(pass + 1)}/${String(reviews.length)}] ${need.area}`,
        }));
  const merged = {
    ...structuredClone(first.review),
    overview: {
      purpose: mergedProse(
        reviews.map(({ overview }) => overview.purpose),
        reviews.map((_unused, index) => index),
      ),
      changes: uniqueBy(leadChanges, (value) => value),
      files: uniqueBy(
        reviews.flatMap(({ overview }) => overview.files),
        ({ path }) => path,
      ).map((file) => ({ ...file, role: keyedProse(fileRoles, file.path, file.role) })),
    },
    summary: mergedSummary,
    risk: reviews.map(({ risk }) => risk).reduce((left, right) => worst(riskOrder, left, right)),
    checks: mergedChecks,
    unverified_assumptions: mergedAssumptions,
    human_review_needs: mergedHumanNeeds,
    coverage: structuredClone(mergedCoverage),
    findings: keptReviewFindings,
    ...(reviews.every(({ prior_finding_statuses }) => prior_finding_statuses === undefined)
      ? {}
      : { prior_finding_statuses: mergedPriorFindingStatuses }),
  } as ReviewV5;
  const validated = deepFreeze({
    review: { ...merged, conclusion: expectedReviewConclusion(merged) },
    findings: keptFindings,
    changedFileCount: first.changedFileCount,
  }) as StructurallyValidatedReview;
  trustedValidatedReviews.add(validated);
  return validated;
}

interface ContextInput {
  readonly request: ReviewEngineRequest;
  readonly diff: TrustedDiffIndex;
}

interface ReviewInput extends ContextInput {
  readonly rawOutput: unknown;
  readonly engine: EngineAdapterResult["engine"];
  readonly knownSecrets: readonly string[];
  readonly evidenceObservations?: readonly TrustedEvidenceObservation[];
}

const ajv = new Ajv2020Module.default({ allErrors: true, strict: true });
for (const name of [
  "finding-location.v1",
  "review.v5",
  "context-manifest.v1",
  "context-manifest.v4",
  "local-review.v1",
]) {
  const schema = JSON.parse(
    readFileSync(new URL(`../schemas/${name}.schema.json`, import.meta.url), "utf8"),
  ) as AnySchemaObject;
  ajv.addSchema(schema);
}
function schemaValidator<T>(id: string): ValidateFunction<T> {
  const validator = ajv.getSchema<T>(id);
  if (!validator) throw new Error(`schema not loaded: ${id}`);
  return validator;
}

const validateLocalReviewSchema = schemaValidator("urn:grom:schema:local-review:v1");
const validateLocalPriorReviewInput = schemaValidator(
  "urn:grom:schema:local-review:v1#/$defs/priorReviewInput",
);
const validateFindingLocationSchema = schemaValidator<FindingLocationV1>(
  "urn:grom:schema:finding-location:v1",
);

export function matchesLocalPriorReviewInput(value: unknown): boolean {
  return validateLocalReviewSchema(value) || validateLocalPriorReviewInput(value);
}

export function matchesFindingLocation(value: unknown): value is FindingLocationV1 {
  return validateFindingLocationSchema(value);
}

const validateReviewSchema = schemaValidator<ReviewV5>("urn:grom:schema:review:v5");

const validateManifestSchemaV1 = schemaValidator<ContextManifestV1>(
  "urn:grom:schema:context-manifest:v1",
);
const validateManifestSchemaV4 = schemaValidator<ContextManifestV4>(
  "urn:grom:schema:context-manifest:v4",
);

function deepFreeze<T>(value: T, seen: WeakSet<object> = new WeakSet()): T {
  if (value !== null && typeof value === "object") {
    if (seen.has(value)) return value;
    seen.add(value);
    for (const child of Object.values(value)) deepFreeze(child, seen);
    Object.freeze(value);
  }
  return value;
}

function fail<T>(stage: ValidationStage, code: string, path: string = "$"): ValidationOutcome<T> {
  return deepFreeze({ ok: false, stage, issues: [{ code, path }] });
}

function schemaFailure<T>(errors: ErrorObject[] | null | undefined): ValidationOutcome<T> {
  const issues = (errors ?? [])
    .map((error) => ({
      code: "schema_invalid",
      path: error.instancePath || "$",
      keyword: error.keyword,
    }))
    .sort((left, right) =>
      `${left.path}:${left.keyword}`.localeCompare(`${right.path}:${right.keyword}`),
    );
  return deepFreeze({
    ok: false,
    stage: "schema",
    issues: issues.length > 0 ? issues : [{ code: "schema_invalid", path: "$" }],
  });
}

function parseObject(value: unknown): ValidationOutcome<Record<string, unknown>> {
  try {
    const serialized = typeof value === "string" ? value : JSON.stringify(value);
    if (serialized === undefined) return fail("parse", "parse_invalid");
    const parsed: unknown = JSON.parse(serialized);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return fail("parse", "parse_invalid");
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return fail("parse", "parse_invalid");
  }
}

function unique(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}

function exactRepository(
  actual: { readonly id: string; readonly owner: string; readonly name: string },
  request: ReviewEngineRequest,
): boolean {
  return (
    actual.id === request.repository.id &&
    actual.owner === request.repository.owner &&
    actual.name === request.repository.name
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isRequestSnapshot(value: unknown): value is ReviewEngineRequest {
  if (!isRecord(value) || !isRecord(value.repository)) return false;
  return (
    [
      value.runId,
      value.installationId,
      value.baseSha,
      value.headSha,
      value.mergeBaseSha,
      value.policyHash,
      value.configurationHash,
      value.contextManifestDigest,
      value.repository.id,
      value.repository.owner,
      value.repository.name,
    ].every((item) => typeof item === "string" && item.length > 0) &&
    Number.isSafeInteger(value.pullRequestNumber) &&
    Number(value.pullRequestNumber) > 0
  );
}

function isDiffSnapshot(value: unknown): value is TrustedDiffIndex {
  if (
    !isRecord(value) ||
    !Array.isArray(value.changedFiles) ||
    !Array.isArray(value.materialFiles) ||
    !Array.isArray(value.anchors) ||
    !Array.isArray(value.snapshotFiles) ||
    typeof value.fullDiffDigest !== "string"
  ) {
    return false;
  }
  return (
    value.changedFiles.every((path) => typeof path === "string") &&
    value.materialFiles.every((path) => typeof path === "string") &&
    value.anchors.every(
      (anchor) =>
        isRecord(anchor) &&
        typeof anchor.path === "string" &&
        (anchor.side === "LEFT" || anchor.side === "RIGHT") &&
        Number.isSafeInteger(anchor.line) &&
        Number(anchor.line) > 0,
    ) &&
    (value.anchorRanges === undefined ||
      (Array.isArray(value.anchorRanges) &&
        value.anchorRanges.every(
          (range) =>
            isRecord(range) &&
            typeof range.path === "string" &&
            (range.side === "LEFT" || range.side === "RIGHT") &&
            Number.isSafeInteger(range.startLine) &&
            Number(range.startLine) > 0 &&
            Number.isSafeInteger(range.endLine) &&
            Number(range.endLine) >= Number(range.startLine),
        ))) &&
    value.snapshotFiles.every(
      (file) =>
        isRecord(file) &&
        typeof file.path === "string" &&
        Number.isSafeInteger(file.lineCount) &&
        Number(file.lineCount) >= 0,
    )
  );
}

function isEngineSnapshot(value: unknown): value is EngineAdapterResult["engine"] {
  return (
    isRecord(value) &&
    [value.adapterId, value.adapterVersion, value.model, value.credentialMode].every(
      (item) => typeof item === "string" && item.length > 0,
    ) &&
    ["readable", "unreadable", "not_applicable"].includes(String(value.quotaVisibility)) &&
    (value.effort === undefined || isEngineEffort(value.effort))
  );
}

function snapshotContextInput(input: unknown): ValidationOutcome<ContextInput> {
  try {
    const value: unknown = structuredClone(input);
    if (!isRecord(value) || !isRequestSnapshot(value.request) || !isDiffSnapshot(value.diff)) {
      return fail("structural", "trusted_context_invalid");
    }
    return { ok: true, value: value as unknown as ContextInput };
  } catch {
    return fail("structural", "trusted_context_invalid");
  }
}

function snapshotReviewInput(input: unknown): ValidationOutcome<ReviewInput> {
  try {
    const value: unknown = structuredClone(input);
    if (
      !isRecord(value) ||
      !isRequestSnapshot(value.request) ||
      !isDiffSnapshot(value.diff) ||
      !isEngineSnapshot(value.engine) ||
      !Array.isArray(value.knownSecrets) ||
      !value.knownSecrets.every((secret) => typeof secret === "string") ||
      (value.evidenceObservations !== undefined &&
        (!Array.isArray(value.evidenceObservations) || !value.evidenceObservations.every(isRecord)))
    ) {
      return fail("structural", "trusted_context_invalid");
    }
    return { ok: true, value: value as unknown as ReviewInput };
  } catch {
    return fail("structural", "trusted_context_invalid");
  }
}

function sourceMap(
  manifest: ContextManifest,
): Map<string, ContextManifest["sources"][number]> | null {
  const sources = new Map<string, ContextManifest["sources"][number]>();
  for (const source of manifest.sources) {
    if (sources.has(source.id)) return null;
    sources.set(source.id, source);
  }
  return sources;
}

function refsHaveKind(
  refs: readonly string[],
  kind: string,
  sources: ReadonlyMap<string, ContextManifest["sources"][number]>,
  authoritative: boolean = false,
): boolean {
  return refs.every((id) => {
    const source = sources.get(id);
    return source?.kind === kind && (!authoritative || source.trust === "authoritative");
  });
}

const operatorSourceKinds: ReadonlySet<string> = new Set([
  "operator_task",
  "operator_author_notes",
  "operator_prior_review",
]);

function validateContextManifestSnapshot(
  input: ContextInput,
): ValidationOutcome<ValidatedContextManifest> {
  const parsed = parseObject(input.request.contextManifest);
  if (!parsed.ok) return parsed;
  const schemaVersion = parsed.value.schema_version;
  const schemaValidation =
    schemaVersion === "context-manifest.v4" && validateManifestSchemaV4(parsed.value);
  if (!schemaValidation) {
    return schemaFailure(validateManifestSchemaV4.errors);
  }
  const manifest = parsed.value as unknown as ContextManifest;
  if (
    manifest.run_id !== input.request.runId ||
    manifest.installation_id !== input.request.installationId ||
    !exactRepository(manifest.repository, input.request) ||
    manifest.target.type !== "pull_request" ||
    manifest.target.number !== input.request.pullRequestNumber ||
    manifest.revision.type !== "pull_request" ||
    manifest.revision.base_sha !== input.request.baseSha ||
    manifest.revision.head_sha !== input.request.headSha ||
    manifest.revision.merge_base_sha !== input.request.mergeBaseSha
  ) {
    return fail("structural", "manifest_target_mismatch");
  }
  // A stacked layer's policy revision is the trunk merge base the coordinator resolved; every other
  // pull request keeps its exact base as the policy revision.
  if (
    (manifest.stack === undefined) !== (input.request.policyBaseSha === undefined) ||
    manifest.policy.authoritative_base_sha !==
      (input.request.policyBaseSha ?? input.request.baseSha) ||
    manifest.policy.policy_hash !== input.request.policyHash ||
    manifest.policy.configuration_hash !== input.request.configurationHash
  ) {
    return fail("structural", "manifest_policy_mismatch");
  }
  if (digestJson(manifest) !== input.request.contextManifestDigest) {
    return fail("structural", "context_mismatch");
  }
  if (
    !unique(input.diff.changedFiles) ||
    !unique(input.diff.materialFiles) ||
    !input.diff.materialFiles.every((path) => input.diff.changedFiles.includes(path)) ||
    !unique(input.diff.snapshotFiles.map(({ path }) => path)) ||
    manifest.change_inventory.count !== input.diff.changedFiles.length ||
    manifest.change_inventory.content_digest !==
      input.request.snapshot.reviewArtifacts.inventoryDigest
  ) {
    return fail("structural", "manifest_changed_files_invalid");
  }
  const sources = sourceMap(manifest);
  if (!sources) return fail("structural", "manifest_source_map_invalid");
  const fullDiff = sources.get(manifest.revision.full_diff_source_id);
  if (fullDiff?.kind !== "full_diff" || fullDiff.content_digest !== input.diff.fullDiffDigest) {
    return fail("structural", "manifest_full_diff_reference_invalid");
  }
  if (
    sources.get(manifest.change_inventory.source_id)?.kind !== "changed_file_inventory" ||
    sources.get(manifest.change_inventory.source_id)?.content_digest !==
      manifest.change_inventory.content_digest ||
    sources.get(manifest.selection.metadata_source_id)?.kind !== "pull_request_metadata" ||
    !refsHaveKind(manifest.selection.ci_source_ids, "ci", sources) ||
    !refsHaveKind(manifest.selection.codeowners_source_ids, "codeowners", sources, true) ||
    !refsHaveKind(
      manifest.selection.base_instruction_source_ids,
      "base_instruction",
      sources,
      true,
    ) ||
    !manifest.selection.prior_finding_source_ids.every((id) => {
      const kind = sources.get(id)?.kind;
      return kind === "prior_grom_finding" || kind === "operator_prior_review";
    }) ||
    !refsHaveKind(manifest.selection.dependency_source_ids, "dependency_version", sources) ||
    !refsHaveKind(manifest.selection.related_code_source_ids, "related_code", sources) ||
    !refsHaveKind(
      manifest.selection.related_documentation_source_ids,
      "related_documentation",
      sources,
    ) ||
    !refsHaveKind(
      manifest.selection.mentioned_issue_source_ids ?? [],
      "mentioned_issue",
      sources,
    ) ||
    !refsHaveKind(
      manifest.selection.repository_permission_source_ids ?? [],
      "repository_permission",
      sources,
      true,
    ) ||
    manifest.selection.linked_issue_source_ids.some((id) =>
      (manifest.selection.mentioned_issue_source_ids ?? []).includes(id),
    ) ||
    (manifest.stack !== undefined &&
      (sources.get(manifest.stack.source_id)?.kind !== "pull_request_stack" ||
        sources.get(manifest.stack.source_id)?.trust !== "untrusted"))
  ) {
    return fail("structural", "manifest_selection_reference_invalid");
  }
  const repositoryPermissionIds = new Set(
    manifest.selection.repository_permission_source_ids ?? [],
  );
  const usedRepositoryPermissionIds = new Set<string>();
  for (const source of sources.values()) {
    if (source.kind !== "repository_permission") continue;
    const repository = source.repository;
    if (
      !repositoryPermissionIds.has(source.id) ||
      source.trust !== "authoritative" ||
      repository === undefined ||
      !exactRepository(repository, input.request) ||
      source.actor_id === undefined ||
      source.actor_login === undefined ||
      source.permission !== "admin" ||
      source.provenance?.provider !== "github" ||
      source.provenance.locator !==
        `${repository.owner}/${repository.name}:collaborator:${source.actor_login}:permission` ||
      source.content_digest !==
        digestJson({
          repository,
          actor: { id: source.actor_id, login: source.actor_login },
          permission: source.permission,
        })
    ) {
      return fail("structural", "manifest_repository_permission_invalid");
    }
  }
  for (const item of manifest.conversation.items) {
    if (item.authority_source_id === undefined) continue;
    const source = sources.get(item.authority_source_id);
    const conversationSource = sources.get(item.source_id);
    if (
      source?.kind !== "repository_permission" ||
      !repositoryPermissionIds.has(item.authority_source_id) ||
      item.actor_id === undefined ||
      item.actor_login === undefined ||
      conversationSource?.actor_id !== item.actor_id ||
      conversationSource.actor_login !== item.actor_login ||
      conversationSource.content_digest !== rawContentDigest(item.body) ||
      source.actor_id !== item.actor_id ||
      source.actor_login !== item.actor_login
    ) {
      return fail("structural", "manifest_repository_permission_invalid");
    }
    usedRepositoryPermissionIds.add(item.authority_source_id);
  }
  if (
    repositoryPermissionIds.size !== usedRepositoryPermissionIds.size ||
    [...sources.values()].some(
      (source) =>
        source.kind === "repository_permission" && !repositoryPermissionIds.has(source.id),
    )
  ) {
    return fail("structural", "manifest_repository_permission_invalid");
  }
  if (
    !manifest.selection.conversation_source_ids.every((id) =>
      ["pull_request_conversation", "linked_issue_conversation"].includes(
        sources.get(id)?.kind ?? "",
      ),
    ) ||
    !refsHaveKind(manifest.selection.prior_artifact_source_ids, "prior_grom_artifact", sources) ||
    !refsHaveKind(manifest.selection.feedback_source_ids, "review_feedback", sources) ||
    !(manifest.selection.obligation_source_ids ?? []).every((id) =>
      manifest.selection.conversation_source_ids.includes(id),
    ) ||
    !manifest.conversation.items.every(({ source_id, reply_to_source_id }) => {
      const source = sources.get(source_id);
      return (
        source !== undefined &&
        [
          "pull_request_conversation",
          "linked_issue_conversation",
          "prior_grom_artifact",
          "review_feedback",
        ].includes(source.kind) &&
        (reply_to_source_id === undefined || sources.has(reply_to_source_id))
      );
    })
  ) {
    return fail("structural", "manifest_conversation_reference_invalid");
  }
  const linkedIssues = manifest.selection.linked_issue_source_ids;
  const pullRequestBody = manifest.selection.pull_request_body_source_id ?? null;
  if (!refsHaveKind(linkedIssues, "linked_issue", sources, true)) {
    return fail(
      "structural",
      "manifest_linked_issue_selection_invalid",
      "/selection/linked_issue_source_ids",
    );
  }
  if (pullRequestBody !== null && sources.get(pullRequestBody)?.kind !== "pull_request_body") {
    return fail(
      "structural",
      "manifest_pull_request_body_selection_invalid",
      "/selection/pull_request_body_source_id",
    );
  }
  // Operator-supplied local input stays untrusted, carries no GitHub identity, and never sits
  // beside GitHub-provided sources: it is local input, not pull request context.
  const allSources = [...sources.values()];
  const operatorSources = allSources.filter(({ kind }) => operatorSourceKinds.has(kind));
  const operatorTasks = operatorSources.filter(({ kind }) => kind === "operator_task");
  if (
    operatorSources.some(
      (source) =>
        source.trust !== "untrusted" ||
        source.provenance?.provider !== "operator_input" ||
        source.actor_id !== undefined ||
        source.actor_login !== undefined,
    ) ||
    allSources.some(
      ({ kind, provenance }) =>
        provenance?.provider === "operator_input" && !operatorSourceKinds.has(kind),
    ) ||
    new Set(operatorSources.map(({ kind }) => kind)).size !== operatorSources.length ||
    (operatorSources.length > 0 &&
      allSources.some(({ provenance }) => provenance?.provider === "github"))
  ) {
    return fail("structural", "manifest_operator_input_invalid", "/sources");
  }
  const operatorTask = operatorTasks[0]?.id ?? null;
  if (
    (manifest.intent.status === "linked_issues" &&
      (manifest.intent.source_ids.length !== linkedIssues.length ||
        manifest.intent.source_ids.some((id, index) => id !== linkedIssues[index]))) ||
    (manifest.intent.status === "pull_request_body" &&
      (manifest.intent.source_id !== pullRequestBody ||
        sources.get(manifest.intent.source_id)?.kind !== "pull_request_body")) ||
    (manifest.intent.status === "operator_task" && manifest.intent.source_id !== operatorTask)
  ) {
    return fail(
      "structural",
      "manifest_intent_source_invalid",
      manifest.intent.status === "linked_issues" ? "/intent/source_ids" : "/intent/source_id",
    );
  }
  // Formally closed issues are the declared intent: as long as at least one of them arrived,
  // there is nothing to choose between and no reason to fall back to the PR body.
  const expectedIntentStatus =
    linkedIssues.length > 0
      ? "linked_issues"
      : pullRequestBody !== null
        ? "pull_request_body"
        : operatorTask !== null
          ? "operator_task"
          : "missing";
  if (manifest.intent.status !== expectedIntentStatus) {
    return fail("structural", "manifest_intent_status_invalid", "/intent/status");
  }
  return {
    ok: true,
    value: deepFreeze({
      value: deepFreeze(structuredClone(manifest)),
      materialOmission: hasMaterialContextGap(manifest.omissions, input.diff.changedFiles),
    }),
  };
}

export function validationFailureCode(outcome: {
  readonly ok: false;
  readonly issues: readonly ValidationIssue[];
}): string {
  const code = outcome.issues[0]?.code ?? "";
  return /^[a-z0-9_]{1,64}$/.test(code) ? code : "context_validation_failed";
}

export function validateContextManifest(
  input: ContextInput,
): ValidationOutcome<ValidatedContextManifest> {
  const snapshot = snapshotContextInput(input);
  if (!snapshot.ok) return snapshot;
  return validateContextManifestSnapshot(snapshot.value);
}

export function matchesContextManifestV1(value: unknown): boolean {
  const parsed = parseObject(value);
  return parsed.ok && validateManifestSchemaV1(parsed.value);
}

function stringHasSecret(value: string, knownSecrets: readonly string[]): boolean {
  if (knownSecrets.some((secret) => secret.length > 0 && value.includes(secret))) return true;
  return (
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(value) ||
    /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/.test(value)
  );
}

function findSecretPath(value: unknown, knownSecrets: readonly string[]): string | null {
  const pending: { readonly value: unknown; readonly path: string }[] = [{ value, path: "$" }];
  const seen = new WeakSet<object>();
  let visited = 0;
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current) break;
    if (typeof current.value === "string") {
      if (stringHasSecret(current.value, knownSecrets)) return current.path;
      continue;
    }
    if (current.value === null || typeof current.value !== "object" || seen.has(current.value)) {
      continue;
    }
    seen.add(current.value);
    visited += 1;
    if (visited > 100_000) throw new Error("secret scan node limit exceeded");
    if (Array.isArray(current.value)) {
      for (let index = current.value.length - 1; index >= 0; index -= 1) {
        pending.push({ value: current.value[index], path: `${current.path}/${String(index)}` });
      }
      continue;
    }
    for (const [key, child] of Object.entries(current.value).reverse()) {
      if (stringHasSecret(key, knownSecrets)) return current.path;
      const safeKey = /^[A-Za-z0-9_-]{1,100}$/.test(key) ? key : "unknown";
      pending.push({ value: child, path: `${current.path}/${safeKey}` });
    }
  }
  return null;
}

// The same check that opens validation: output may be stored only if the check ran and came back clean.
export function secretFreeReviewOutput(
  rawOutput: unknown,
  knownSecrets: readonly string[],
): boolean {
  try {
    if (findSecretPath(rawOutput, knownSecrets) !== null) return false;
    const parsed = parseObject(rawOutput);
    return !parsed.ok || findSecretPath(parsed.value, knownSecrets) === null;
  } catch {
    return false;
  }
}

function normalizedEvidenceEntry(candidate: unknown): unknown {
  if (
    !isRecord(candidate) ||
    typeof candidate.content_digest !== "string" ||
    typeof candidate.claim !== "string" ||
    typeof candidate.source !== "string"
  ) {
    return candidate;
  }
  if (/^sha256:[0-9a-f]{64}$/.test(candidate.content_digest)) {
    return candidate;
  }
  return {
    ...candidate,
    content_digest: digestJson({
      claim: candidate.claim,
      source: candidate.source,
      version: candidate.version ?? null,
      retrieved_at: candidate.retrieved_at ?? null,
      exit_status: candidate.exit_status ?? null,
    }),
  };
}

function normalizedEvidenceCarrier(carrier: unknown): unknown {
  if (!isRecord(carrier) || !Array.isArray(carrier.evidence)) return carrier;
  return { ...carrier, evidence: carrier.evidence.map(normalizedEvidenceEntry) };
}

function normalizeModelEvidenceDigests(review: Record<string, unknown>): Record<string, unknown> {
  return {
    ...review,
    ...(Array.isArray(review.findings)
      ? { findings: review.findings.map(normalizedEvidenceCarrier) }
      : {}),
    ...(Array.isArray(review.checks)
      ? { checks: review.checks.map(normalizedEvidenceCarrier) }
      : {}),
  };
}

function canonicalizeCoverageDigests(
  review: Record<string, unknown>,
  request: ReviewEngineRequest,
): Record<string, unknown> {
  if (!isRecord(review.coverage)) return review;
  return {
    ...review,
    coverage: {
      ...review.coverage,
      context_manifest_digest: request.contextManifestDigest,
      inventory_digest: request.snapshot.reviewArtifacts.inventoryDigest,
    },
  };
}

function candidateIssues(
  finding: ReviewFindingV5,
  index: number,
  diff: TrustedDiffIndex,
): readonly StructuralFindingIssue[] {
  const issues: StructuralFindingIssue[] = [];
  if (finding.location.type === "diff") {
    const location = finding.location;
    const valid =
      diff.anchors.some(
        (anchor) =>
          anchor.path === location.path &&
          anchor.side === location.side &&
          anchor.line === location.line,
      ) ||
      (diff.anchorRanges ?? []).some(
        (range) =>
          range.path === location.path &&
          range.side === location.side &&
          location.line >= range.startLine &&
          location.line <= range.endLine,
      );
    if (!valid) {
      issues.push({ code: "diff_anchor_invalid", path: `/findings/${String(index)}/location` });
    }
  }
  if (finding.location.type === "file") {
    const location = finding.location;
    const file = diff.snapshotFiles.find(({ path }) => path === location.path);
    if (!file || location.line > file.lineCount) {
      issues.push({ code: "file_location_invalid", path: `/findings/${String(index)}/location` });
    }
  }
  return issues;
}

export function expectedReviewConclusion(
  review: Pick<ReviewV5, "coverage" | "findings" | "unverified_assumptions">,
): ReviewConclusion {
  if (review.coverage.status !== "complete" || review.unverified_assumptions.length > 0) {
    return "INSUFFICIENT_EVIDENCE";
  }
  if (review.findings.length === 0) return "CLEAN";
  if (review.findings.some(({ actionability }) => actionability === "required")) {
    return "CHANGES_REQUIRED";
  }
  if (review.findings.some(({ actionability }) => actionability === "suggested")) {
    return "CHANGES_SUGGESTED";
  }
  return "NO_BLOCKERS";
}

function withoutUnsupportedBlockers(review: ReviewV5, input: ReviewInput): ReviewV5 {
  const observed = new Map<string, TrustedEvidenceObservation[]>();
  for (const observation of input.evidenceObservations ?? []) {
    if (observation.runId !== review.run_id || observation.headSha !== review.head_sha) continue;
    const matches = observed.get(observation.contentDigest) ?? [];
    matches.push(observation);
    observed.set(observation.contentDigest, matches);
  }
  const blocking = (candidate: ReviewFindingV5): boolean => {
    if (candidate.actionability !== "required") return false;
    // The exact-base rule owner decides whether a policy-only violation blocks.
    if (candidate.category === "policy") return true;
    const citations = (candidate.evidence ?? []).map((entry) => ({
      entry,
      matches: observed.get(entry.content_digest) ?? [],
    }));
    const citesArtifact = citations.some(
      ({ entry, matches }) =>
        entry.provenance_class === "operator_artifact" ||
        matches.some(({ provenanceClass }) => provenanceClass === "operator_artifact"),
    );
    return (
      citesArtifact &&
      !citations.some(({ entry, matches }) => {
        const supportingMatches = matches.filter(
          ({ exitStatus }) => exitStatus === entry.exit_status,
        );
        return (
          supportingMatches.some(
            ({ provenanceClass, support, source }) =>
              provenanceClass === "repository_observation" &&
              support === "supports" &&
              typeof source === "string" &&
              !source.startsWith("repo_changes:"),
          ) && !supportingMatches.some(({ support }) => support === "contradicts")
        );
      })
    );
  };
  const findings = review.findings.map((candidate) =>
    blocking(candidate) ? { ...candidate, actionability: "suggested" as const } : candidate,
  );
  if (findings.every((candidate, index) => candidate === review.findings[index])) return review;
  return { ...review, findings, conclusion: expectedReviewConclusion({ ...review, findings }) };
}

function validateReviewOutputSnapshot(
  input: ReviewInput,
): ValidationOutcome<StructurallyValidatedReview> {
  let secretPath: string | null;
  try {
    secretPath = findSecretPath(input.rawOutput, input.knownSecrets);
  } catch {
    return fail("parse", "parse_invalid");
  }
  if (secretPath) return fail("secret", "secret_exposure", secretPath);
  const parsed = parseObject(input.rawOutput);
  if (!parsed.ok) return parsed;
  let parsedSecretPath: string | null;
  try {
    parsedSecretPath = findSecretPath(parsed.value, input.knownSecrets);
  } catch {
    return fail("parse", "parse_invalid");
  }
  if (parsedSecretPath) return fail("secret", "secret_exposure", parsedSecretPath);
  const manifest = validateContextManifestSnapshot(input);
  if (!manifest.ok) return manifest;
  const normalized = canonicalizeCoverageDigests(
    normalizeModelEvidenceDigests(parsed.value),
    input.request,
  );
  if (!validateReviewSchema(normalized)) return schemaFailure(validateReviewSchema.errors);
  const review = withoutUnsupportedBlockers(normalized, input);
  // The model may already have applied the published actionability caps to its conclusion.
  const expectedConclusions = [
    ...new Set([expectedReviewConclusion(normalized), expectedReviewConclusion(review)]),
  ];
  if (!expectedConclusions.includes(normalized.conclusion)) {
    return deepFreeze({
      ok: false,
      stage: "structural",
      issues: [
        {
          code: "conclusion_mismatch",
          path: "/conclusion",
          actual: normalized.conclusion,
          expected: expectedConclusions,
        },
      ],
    });
  }
  if (
    review.installation_id !== input.request.installationId ||
    !exactRepository(review.repository, input.request) ||
    review.pull_request.number !== input.request.pullRequestNumber ||
    review.run_id !== input.request.runId ||
    review.base_sha !== input.request.baseSha ||
    review.head_sha !== input.request.headSha ||
    review.merge_base_sha !== input.request.mergeBaseSha
  ) {
    return fail("structural", "target_mismatch");
  }
  if (
    review.policy_hash !== input.request.policyHash ||
    review.configuration_hash !== input.request.configurationHash
  ) {
    return fail("structural", "policy_mismatch");
  }
  const overviewPaths = new Set<string>();
  for (const [index, { path }] of review.overview.files.entries()) {
    const pointer = `/overview/files/${String(index)}/path`;
    if (overviewPaths.has(path)) return fail("structural", "overview_file_duplicate", pointer);
    if (!input.diff.changedFiles.includes(path)) {
      return fail("structural", "overview_file_out_of_scope", pointer);
    }
    overviewPaths.add(path);
  }
  if (
    review.engine.adapter !== input.engine.adapterId ||
    review.engine.adapter_version !== input.engine.adapterVersion ||
    review.engine.model !== input.engine.model ||
    review.engine.credential_mode !== input.engine.credentialMode ||
    (review.engine.effort !== undefined && review.engine.effort !== input.engine.effort)
  ) {
    return fail("structural", "engine_mismatch");
  }
  const findings = review.findings.map((candidate, index): StructurallyValidatedFinding => {
    const issues = candidateIssues(candidate, index, input.diff);
    return deepFreeze({
      status: issues.length === 0 ? "structurally_valid" : "rejected",
      candidate,
      issues,
    });
  });
  const reviewClone = deepFreeze(structuredClone(review));
  const validated = deepFreeze({
    review: reviewClone,
    findings: deepFreeze(structuredClone(findings)),
    changedFileCount: input.diff.changedFiles.length,
  });
  trustedValidatedReviews.add(validated);
  return {
    ok: true,
    value: validated,
  };
}

export function validateReviewOutput(
  input: ReviewInput,
): ValidationOutcome<StructurallyValidatedReview> {
  const snapshot = snapshotReviewInput(input);
  if (!snapshot.ok) return snapshot;
  return validateReviewOutputSnapshot(snapshot.value);
}
