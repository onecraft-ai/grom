import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  ReviewEvidenceV5,
  ReviewFindingV5,
  ReviewV5,
  StructurallyValidatedReview,
} from "./review-validation.js";
import { isTrustedStructurallyValidatedReview } from "./review-validation.js";

export const reviewCategories = [
  "correctness",
  "security",
  "reliability",
  "performance",
  "maintainability",
  "testing",
  "documentation",
  "policy",
] as const;

export const reviewSeverities = ["low", "medium", "high", "critical"] as const;

type EvidenceProvenanceClass = ReviewEvidenceV5["provenance_class"];
type EvidenceVerificationStatus = "verified" | "unverified" | "rejected";
type FindingEvidenceStatus = "structurally_valid" | "verified" | "unverified" | "rejected";
export type ReviewVerdict =
  | "CLEAN"
  | "NO_BLOCKERS"
  | "CHANGES_REQUIRED"
  | "CHANGES_SUGGESTED"
  | "INSUFFICIENT_EVIDENCE";

export interface TrustedEvidenceObservation {
  readonly runId: string;
  readonly headSha: string;
  readonly evidenceId: string;
  readonly provenanceClass: EvidenceProvenanceClass;
  readonly source: string;
  readonly contentDigest: string;
  readonly support: "supports" | "contradicts" | "indeterminate" | "unavailable";
  readonly retrievedAtMs: number;
  readonly exitStatus?: number;
  readonly verifierId: string;
  readonly verifierVersion: string;
  readonly web?:
    | {
        readonly kind: "search";
        readonly query: string;
        readonly status?: string;
      }
    | {
        readonly kind: "open";
        readonly url: string;
        readonly finalUrl?: string;
        readonly title?: string;
        readonly query?: string;
        readonly status?: string;
      };
}

interface EvidenceAssessment {
  readonly evidence: ReviewEvidenceV5;
  readonly status: EvidenceVerificationStatus;
  readonly reason:
    | "supported"
    | "missing_observation"
    | "unavailable"
    | "indeterminate"
    | "contradicted"
    | "identity_mismatch";
  readonly verifierIds: readonly string[];
  readonly observations: readonly TrustedEvidenceObservation[];
}

interface VerifiedEvidenceBundle {
  readonly runId: string;
  readonly headSha: string;
  readonly assessments: readonly EvidenceAssessment[];
}

type EvidenceVerificationOutcome =
  | { readonly ok: true; readonly value: VerifiedEvidenceBundle }
  | {
      readonly ok: false;
      readonly issues: readonly { readonly code: "verification_input_invalid" }[];
    };

interface ReviewPolicyRule {
  readonly category: ReviewFindingV5["category"];
  readonly severity: ReviewFindingV5["severity"];
  readonly disposition: "blocking" | "advisory";
  readonly evidenceAnyOf: readonly EvidenceProvenanceClass[];
  readonly minVerified: number;
  readonly onUnverified: "insufficient_evidence" | "ignore";
}

export interface ResolvedReviewPolicy {
  readonly policyHash: string;
  readonly configurationHash: string;
  readonly rules: readonly ReviewPolicyRule[];
}

export function createReviewPolicy(configurationHash: string): ResolvedReviewPolicy {
  const value: Omit<ResolvedReviewPolicy, "policyHash"> = {
    configurationHash,
    rules: reviewCategories.flatMap((category) =>
      reviewSeverities.map((severity) => ({
        category,
        severity,
        disposition: "advisory" as const,
        evidenceAnyOf: ["repository_observation", "reproduced_test", "security_advisory"],
        minVerified: 1,
        onUnverified: "ignore" as const,
      })),
    ),
  };
  return { ...value, policyHash: digestReviewPolicy(value) };
}

type ReviewPolicyDigestInput = Pick<ResolvedReviewPolicy, "rules">;

export interface ReviewDecisionFacts {
  readonly runId: string;
  readonly headSha: string;
  readonly policyHash: string;
  readonly configurationHash: string;
  readonly runCondition: "complete" | "degraded" | "budget_exhausted";
  readonly materialCoverageComplete: boolean;
  readonly obligationIds?: readonly string[];
}

export type ReviewDecisionReason =
  | "required_finding"
  | "suggested_finding"
  | "informational_finding"
  | "material_coverage_incomplete"
  | "run_degraded"
  | "rejected_candidate"
  | "unverified_assumption"
  | "actionable_unverified_candidate"
  | "maintainer_obligation_unmet"
  | "maintainer_obligation_unverified"
  | "policy_invalid"
  | "clean"
  | "no_blockers";

interface FindingAssessment {
  readonly candidate: ReviewFindingV5;
  readonly status: FindingEvidenceStatus;
  readonly verifiedEvidenceIds: readonly string[];
  readonly rule: {
    readonly category: ReviewFindingV5["category"];
    readonly severity: ReviewFindingV5["severity"];
    readonly disposition: "blocking" | "advisory";
  } | null;
}

export interface ReviewDecision {
  readonly identity: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly pullRequestNumber: number;
    readonly runId: string;
    readonly headSha: string;
    readonly policyHash: string;
    readonly configurationHash: string;
  } | null;
  readonly verdict: ReviewVerdict;
  readonly reasonCodes: readonly ReviewDecisionReason[];
  readonly evidence: readonly EvidenceAssessment[];
  readonly findings: readonly FindingAssessment[];
  readonly blockingFindingCount: number;
}

// Evidence identity in v5 is verifiable provenance, not a model-owned id: the same key means the
// same observation, and the coordinator performs deduplication.
// The model restates `source` and the class in its own words but copies the digest and exit status
// from the tool response: the observation is recognized by those, and the verdict class comes from it.
export function evidenceObservationKey(
  contentDigest: string,
  exitStatus: number | undefined,
): string {
  return `${contentDigest}\u0000${exitStatus === undefined ? "" : String(exitStatus)}`;
}

// The key the verifier uses to require unique observations; writers of the list must preserve it.
export function observationUniquenessKey(
  observation: Pick<
    TrustedEvidenceObservation,
    "runId" | "evidenceId" | "verifierId" | "verifierVersion"
  >,
): string {
  return `${observation.runId}\u0000${observation.evidenceId}\u0000${observation.verifierId}\u0000${observation.verifierVersion}`;
}

export function evidenceIdentityKey(evidence: {
  readonly provenance_class: string;
  readonly source: string;
  readonly content_digest: string;
  readonly exit_status?: number;
}): string {
  return [
    evidence.provenance_class,
    evidence.source,
    evidence.content_digest,
    evidence.exit_status === undefined ? "" : String(evidence.exit_status),
  ].join("\u0000");
}

function reviewEmbeddedEvidence(
  review: Pick<ReviewV5, "findings" | "checks">,
): readonly ReviewEvidenceV5[] {
  const byKey = new Map<string, ReviewEvidenceV5>();
  for (const carrier of [...review.findings, ...review.checks]) {
    for (const entry of carrier.evidence ?? []) {
      const key = evidenceIdentityKey(entry);
      if (!byKey.has(key)) byKey.set(key, entry);
    }
  }
  return [...byKey.values()];
}

const findingActionabilityRank = { required: 0, suggested: 1, informational: 2 } as const;
const findingSeverityRank = { critical: 0, high: 1, medium: 2, low: 3 } as const;

function findingContentKey(candidate: ReviewFindingV5): string {
  return [
    String(findingActionabilityRank[candidate.actionability]),
    String(findingSeverityRank[candidate.severity]),
    candidate.category,
    JSON.stringify(candidate.location),
    candidate.title,
    candidate.body,
  ].join("\u0000");
}

/**
 * Mechanical finding identity belongs to the coordinator and is derived from content, not array
 * order: a content-identical Review gets the same public ids regardless of submission order,
 * and the renderer and storage share one map.
 */
export function assignReviewFindingIds(
  decision: Pick<ReviewDecision, "findings">,
): ReadonlyMap<ReviewFindingV5, string> {
  const ordered = decision.findings
    .map(({ candidate }) => candidate)
    .map((candidate, index) => ({ candidate, key: findingContentKey(candidate), index }))
    .sort((left, right) =>
      left.key < right.key ? -1 : left.key > right.key ? 1 : left.index - right.index,
    );
  return new Map(
    ordered.map(({ candidate }, position) => [candidate, `f-${String(position + 1)}`]),
  );
}

const trustedReviewDecisions = new WeakSet<object>();
const reviewDecisionSources = new WeakMap<object, StructurallyValidatedReview>();

function isTrustedReviewDecision(value: unknown): value is ReviewDecision {
  return value !== null && typeof value === "object" && trustedReviewDecisions.has(value);
}

export function isReviewDecisionForValidatedReview(
  decision: unknown,
  review: unknown,
): decision is ReviewDecision {
  return (
    isTrustedReviewDecision(decision) &&
    isTrustedStructurallyValidatedReview(review) &&
    reviewDecisionSources.get(decision) === review
  );
}

interface VerifyInput {
  readonly inheritedObservations?: readonly TrustedEvidenceObservation[];
  readonly validatedReview: StructurallyValidatedReview;
  readonly observations: readonly TrustedEvidenceObservation[];
}

interface DecisionInput {
  readonly inheritedObservations?: readonly TrustedEvidenceObservation[];
  readonly validatedReview: StructurallyValidatedReview;
  readonly observations: readonly TrustedEvidenceObservation[];
  readonly policy: ResolvedReviewPolicy;
  readonly facts: ReviewDecisionFacts;
}

const evidenceClasses: readonly EvidenceProvenanceClass[] = [
  "repository_observation",
  "operator_artifact",
  "reproduced_test",
  "ci_result",
  "official_documentation",
  "dependency_source",
  "security_advisory",
  "independent_engine",
  "authorized_human",
  "local_experiment",
  "inference",
];

const factualEvidenceClasses = new Set<EvidenceProvenanceClass>(
  evidenceClasses.filter(
    (value) =>
      value !== "inference" && value !== "independent_engine" && value !== "operator_artifact",
  ),
);

const reasonOrder: readonly ReviewDecisionReason[] = [
  "required_finding",
  "suggested_finding",
  "informational_finding",
  "material_coverage_incomplete",
  "run_degraded",
  "rejected_candidate",
  "unverified_assumption",
  "actionable_unverified_candidate",
  "maintainer_obligation_unmet",
  "maintainer_obligation_unverified",
  "policy_invalid",
  "clean",
  "no_blockers",
];

function deepFreeze<T>(value: T, seen: WeakSet<object> = new WeakSet()): T {
  if (value !== null && typeof value === "object") {
    if (seen.has(value)) return value;
    seen.add(value);
    for (const child of Object.values(value)) deepFreeze(child, seen);
    Object.freeze(value);
  }
  return value;
}

function unique(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}

function nonemptyStrings(values: unknown): values is readonly string[] {
  return (
    Array.isArray(values) &&
    values.every((value) => typeof value === "string" && value.length > 0) &&
    unique(values)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function validEvidence(value: unknown): value is ReviewEvidenceV5 {
  if (!isRecord(value)) return false;
  return (
    evidenceClasses.includes(value.provenance_class as EvidenceProvenanceClass) &&
    typeof value.claim === "string" &&
    typeof value.source === "string" &&
    typeof value.content_digest === "string" &&
    (value.version === undefined || typeof value.version === "string") &&
    (value.retrieved_at === undefined || typeof value.retrieved_at === "string") &&
    (value.exit_status === undefined ||
      (Number.isSafeInteger(value.exit_status) && (value.exit_status as number) >= 0))
  );
}

function sortObservations(
  observations: readonly TrustedEvidenceObservation[],
): TrustedEvidenceObservation[] {
  return [...observations].sort((left, right) =>
    compareStrings(
      [left.verifierId, left.verifierVersion, String(left.retrievedAtMs)].join("\u0000"),
      [right.verifierId, right.verifierVersion, String(right.retrievedAtMs)].join("\u0000"),
    ),
  );
}

export function digestReviewPolicy(policy: ReviewPolicyDigestInput): string {
  const rules = [...policy.rules]
    .map((rule) => ({
      category: rule.category,
      severity: rule.severity,
      disposition: rule.disposition,
      evidenceAnyOf: [...rule.evidenceAnyOf].sort(),
      minVerified: rule.minVerified,
      onUnverified: rule.onUnverified,
    }))
    .sort((left, right) =>
      compareStrings(
        `${left.category}\u0000${left.severity}`,
        `${right.category}\u0000${right.severity}`,
      ),
    );
  const serialized = JSON.stringify({ rules });
  return `sha256:${createHash("sha256").update(serialized).digest("hex")}`;
}

function verificationInputSnapshot(input: VerifyInput): VerifyInput | null {
  try {
    const snapshot = structuredClone(input);
    const review = snapshot.validatedReview?.review;
    if (
      !review ||
      typeof review.run_id !== "string" ||
      typeof review.head_sha !== "string" ||
      !Array.isArray(review.findings) ||
      !Array.isArray(review.checks) ||
      !reviewEmbeddedEvidence(review).every(validEvidence) ||
      !Array.isArray(snapshot.observations) ||
      !snapshot.observations.every(
        (observation) =>
          typeof observation.runId === "string" &&
          typeof observation.headSha === "string" &&
          typeof observation.evidenceId === "string" &&
          evidenceClasses.includes(observation.provenanceClass) &&
          typeof observation.source === "string" &&
          typeof observation.contentDigest === "string" &&
          ["supports", "contradicts", "indeterminate", "unavailable"].includes(
            observation.support,
          ) &&
          Number.isSafeInteger(observation.retrievedAtMs) &&
          observation.retrievedAtMs >= 0 &&
          (observation.exitStatus === undefined ||
            (Number.isSafeInteger(observation.exitStatus) && observation.exitStatus >= 0)) &&
          typeof observation.verifierId === "string" &&
          observation.verifierId.length > 0 &&
          typeof observation.verifierVersion === "string" &&
          observation.verifierVersion.length > 0,
      )
    ) {
      return null;
    }
    return snapshot;
  } catch {
    return null;
  }
}

function verifyReviewEvidenceInternal(input: VerifyInput): EvidenceVerificationOutcome {
  if (!isTrustedStructurallyValidatedReview(input.validatedReview)) {
    return deepFreeze({ ok: false, issues: [{ code: "verification_input_invalid" }] });
  }
  const snapshot = verificationInputSnapshot(input);
  if (!snapshot) return deepFreeze({ ok: false, issues: [{ code: "verification_input_invalid" }] });
  const review = snapshot.validatedReview.review;
  if (!unique(snapshot.observations.map(observationUniquenessKey))) {
    return deepFreeze({ ok: false, issues: [{ code: "verification_input_invalid" }] });
  }
  const assessments = reviewEmbeddedEvidence(review).map((evidence): EvidenceAssessment => {
    const observations = sortObservations(
      snapshot.observations.filter(
        (observation) =>
          observation.contentDigest === evidence.content_digest &&
          observation.exitStatus === evidence.exit_status,
      ),
    );
    const verifierIds = [...new Set(observations.map(({ verifierId }) => verifierId))].sort();
    if (observations.length === 0) {
      return {
        evidence,
        status: "unverified",
        reason: "missing_observation",
        verifierIds,
        observations,
      };
    }
    const mismatched = observations.some(
      (observation) =>
        observation.headSha !== review.head_sha ||
        (observation.runId !== review.run_id &&
          !(snapshot.inheritedObservations ?? []).some((inherited) =>
            isDeepStrictEqual(inherited, observation),
          )),
    );
    if (mismatched) {
      return {
        evidence,
        status: "rejected",
        reason: "identity_mismatch",
        verifierIds,
        observations,
      };
    }
    if (observations.some(({ support }) => support === "contradicts")) {
      return { evidence, status: "rejected", reason: "contradicted", verifierIds, observations };
    }
    if (observations.some(({ support }) => support === "supports")) {
      return { evidence, status: "verified", reason: "supported", verifierIds, observations };
    }
    if (observations.some(({ support }) => support === "indeterminate")) {
      return { evidence, status: "unverified", reason: "indeterminate", verifierIds, observations };
    }
    return { evidence, status: "unverified", reason: "unavailable", verifierIds, observations };
  });
  return {
    ok: true,
    value: deepFreeze({
      runId: review.run_id,
      headSha: review.head_sha,
      assessments: deepFreeze(assessments),
    }),
  };
}

export function verifyReviewEvidence(input: VerifyInput): EvidenceVerificationOutcome {
  try {
    const captured: VerifyInput = {
      validatedReview: input.validatedReview,
      observations: input.observations,
      ...(input.inheritedObservations === undefined
        ? {}
        : { inheritedObservations: input.inheritedObservations }),
    };
    return verifyReviewEvidenceInternal(captured);
  } catch {
    return deepFreeze({ ok: false, issues: [{ code: "verification_input_invalid" }] });
  }
}

function validPolicy(policy: ResolvedReviewPolicy): boolean {
  if (
    typeof policy.policyHash !== "string" ||
    typeof policy.configurationHash !== "string" ||
    !Array.isArray(policy.rules) ||
    policy.rules.length !== reviewCategories.length * reviewSeverities.length
  ) {
    return false;
  }
  const pairs = new Set<string>();
  for (const rule of policy.rules) {
    if (!isRecord(rule)) return false;
    const pair = `${rule.category}:${rule.severity}`;
    if (
      pairs.has(pair) ||
      !reviewCategories.includes(rule.category as ReviewFindingV5["category"]) ||
      !reviewSeverities.includes(rule.severity as ReviewFindingV5["severity"]) ||
      rule.disposition !== "advisory" ||
      !Array.isArray(rule.evidenceAnyOf) ||
      rule.evidenceAnyOf.length === 0 ||
      !unique(rule.evidenceAnyOf) ||
      !rule.evidenceAnyOf.every((value: unknown) =>
        evidenceClasses.includes(value as EvidenceProvenanceClass),
      ) ||
      !Number.isSafeInteger(rule.minVerified) ||
      (rule.minVerified as number) < 1 ||
      rule.onUnverified !== "ignore"
    ) {
      return false;
    }
    pairs.add(pair);
  }
  return (
    reviewCategories.every((category) =>
      reviewSeverities.every((severity) => pairs.has(`${category}:${severity}`)),
    ) && digestReviewPolicy(policy) === policy.policyHash
  );
}

export function isValidResolvedReviewPolicy(value: unknown): value is ResolvedReviewPolicy {
  try {
    return isRecord(value) && validPolicy(value as unknown as ResolvedReviewPolicy);
  } catch {
    return false;
  }
}

function invalidDecision(evidence: readonly EvidenceAssessment[] = []): ReviewDecision {
  const decision: ReviewDecision = deepFreeze({
    identity: null,
    verdict: "INSUFFICIENT_EVIDENCE",
    reasonCodes: ["policy_invalid"],
    evidence,
    findings: [],
    blockingFindingCount: 0,
  });
  trustedReviewDecisions.add(decision);
  return decision;
}

function snapshotDecisionInput(input: DecisionInput): DecisionInput | null {
  try {
    if (!isTrustedStructurallyValidatedReview(input.validatedReview)) return null;
    const snapshot = structuredClone(input);
    if (
      !snapshot.validatedReview?.review ||
      !Array.isArray(snapshot.validatedReview.findings) ||
      !Array.isArray(snapshot.observations) ||
      !snapshot.policy ||
      !snapshot.facts ||
      typeof snapshot.facts.runId !== "string" ||
      typeof snapshot.facts.headSha !== "string" ||
      typeof snapshot.facts.policyHash !== "string" ||
      typeof snapshot.facts.configurationHash !== "string" ||
      !["complete", "degraded", "budget_exhausted"].includes(snapshot.facts.runCondition) ||
      typeof snapshot.facts.materialCoverageComplete !== "boolean" ||
      (snapshot.facts.obligationIds !== undefined &&
        (!nonemptyStrings(snapshot.facts.obligationIds) ||
          !unique([...snapshot.facts.obligationIds]))) ||
      !reviewEmbeddedEvidence(snapshot.validatedReview.review).every(validEvidence) ||
      !Array.isArray(snapshot.validatedReview.review.findings) ||
      !Array.isArray(snapshot.validatedReview.review.unverified_assumptions) ||
      !Array.isArray(snapshot.validatedReview.review.human_review_needs) ||
      !isRecord(snapshot.validatedReview.review.coverage) ||
      !["complete", "partial", "insufficient"].includes(
        snapshot.validatedReview.review.coverage.status as string,
      )
    ) {
      return null;
    }
    return snapshot;
  } catch {
    return null;
  }
}

function computeReviewVerdictInternal(input: DecisionInput): ReviewDecision {
  const verification = verifyReviewEvidenceInternal({
    validatedReview: input.validatedReview,
    observations: input.observations,
    ...(input.inheritedObservations === undefined
      ? {}
      : { inheritedObservations: input.inheritedObservations }),
  });
  if (!verification.ok) return invalidDecision();
  const snapshot = snapshotDecisionInput(input);
  if (!snapshot) return invalidDecision();
  const { review } = snapshot.validatedReview;
  const verifiedEvidence = verification.value;
  if (
    !validPolicy(snapshot.policy) ||
    snapshot.policy.policyHash !== review.policy_hash ||
    snapshot.policy.configurationHash !== review.configuration_hash ||
    snapshot.facts.runId !== review.run_id ||
    snapshot.facts.headSha !== review.head_sha ||
    snapshot.facts.policyHash !== review.policy_hash ||
    snapshot.facts.configurationHash !== review.configuration_hash ||
    verifiedEvidence.runId !== review.run_id ||
    verifiedEvidence.headSha !== review.head_sha ||
    snapshot.validatedReview.findings.length !== review.findings.length ||
    snapshot.validatedReview.findings.some(
      (finding, index) =>
        !isRecord(finding) ||
        !["structurally_valid", "rejected"].includes(finding.status) ||
        !isDeepStrictEqual(finding.candidate, review.findings[index]),
    )
  ) {
    return invalidDecision(verifiedEvidence.assessments);
  }
  const evidenceByKey = new Map(
    verifiedEvidence.assessments.map((assessment) => [
      evidenceIdentityKey(assessment.evidence),
      assessment,
    ]),
  );
  const rules = new Map(
    snapshot.policy.rules.map((rule) => [`${rule.category}:${rule.severity}`, rule]),
  );
  const reasons = new Set<ReviewDecisionReason>();
  let blockingFindingCount = 0;
  const findings = snapshot.validatedReview.findings.map((finding): FindingAssessment => {
    const candidate = finding.candidate;
    const rule = rules.get(`${candidate.category}:${candidate.severity}`);
    if (!rule) return { candidate, status: "rejected", verifiedEvidenceIds: [], rule: null };
    if (finding.status === "rejected") {
      reasons.add("rejected_candidate");
      return {
        candidate,
        status: "rejected",
        verifiedEvidenceIds: [],
        rule: {
          category: rule.category,
          severity: rule.severity,
          disposition: candidate.actionability === "required" ? "blocking" : "advisory",
        },
      };
    }
    // The public identifier of verified evidence is its content digest: short, stable, and
    // verifiable; two identical observations do not count as two independent confirmations.
    const verifiedEvidenceIds = [
      ...new Set(
        (candidate.evidence ?? [])
          .filter((entry) => {
            const assessment = evidenceByKey.get(evidenceIdentityKey(entry));
            return (
              assessment?.status === "verified" &&
              assessment.observations.some(
                ({ provenanceClass, support }) =>
                  support === "supports" &&
                  rule.evidenceAnyOf.includes(provenanceClass) &&
                  factualEvidenceClasses.has(provenanceClass),
              )
            );
          })
          .map((entry) => entry.content_digest),
      ),
    ];
    const verified = verifiedEvidenceIds.length >= rule.minVerified;
    const disposition = candidate.actionability === "required" ? "blocking" : "advisory";
    if (candidate.actionability === "required") blockingFindingCount += 1;
    return {
      candidate,
      status: verified ? "verified" : "unverified",
      verifiedEvidenceIds: [...new Set(verifiedEvidenceIds)].sort(),
      rule: {
        category: rule.category,
        severity: rule.severity,
        disposition,
      },
    };
  });

  const publishedActionabilities = findings.flatMap(({ candidate, status }) =>
    status === "rejected" ? [] : [candidate.actionability],
  );
  if (publishedActionabilities.includes("required")) reasons.add("required_finding");
  if (publishedActionabilities.includes("suggested")) reasons.add("suggested_finding");
  if (publishedActionabilities.includes("informational")) reasons.add("informational_finding");
  const coverageIncomplete =
    !snapshot.facts.materialCoverageComplete || review.coverage.status !== "complete";
  const runIncomplete = snapshot.facts.runCondition !== "complete";
  const candidateSetIncomplete = findings.some(({ status }) => status === "rejected");
  const assumptionsIncomplete = review.unverified_assumptions.length > 0;
  if (assumptionsIncomplete) reasons.add("unverified_assumption");
  if (coverageIncomplete) reasons.add("material_coverage_incomplete");
  if (runIncomplete) reasons.add("run_degraded");

  const verdict: ReviewVerdict =
    coverageIncomplete || runIncomplete || candidateSetIncomplete || assumptionsIncomplete
      ? "INSUFFICIENT_EVIDENCE"
      : publishedActionabilities.includes("required")
        ? "CHANGES_REQUIRED"
        : publishedActionabilities.includes("suggested")
          ? "CHANGES_SUGGESTED"
          : publishedActionabilities.length > 0
            ? "NO_BLOCKERS"
            : "CLEAN";
  if (verdict === "CLEAN") reasons.add("clean");
  if (verdict === "NO_BLOCKERS") reasons.add("no_blockers");
  const decision: ReviewDecision = deepFreeze({
    identity: {
      installationId: review.installation_id,
      repositoryId: review.repository.id,
      pullRequestNumber: review.pull_request.number,
      runId: review.run_id,
      headSha: review.head_sha,
      policyHash: review.policy_hash,
      configurationHash: review.configuration_hash,
    },
    verdict,
    reasonCodes: reasonOrder.filter((reason) => reasons.has(reason)),
    evidence: verifiedEvidence.assessments,
    findings,
    blockingFindingCount,
  });
  trustedReviewDecisions.add(decision);
  return decision;
}

export function computeReviewVerdict(input: DecisionInput): ReviewDecision {
  try {
    const captured: DecisionInput = {
      validatedReview: input.validatedReview,
      observations: input.observations,
      ...(input.inheritedObservations === undefined
        ? {}
        : { inheritedObservations: input.inheritedObservations }),
      policy: input.policy,
      facts: input.facts,
    };
    const decision = computeReviewVerdictInternal(captured);
    reviewDecisionSources.set(decision, captured.validatedReview);
    return decision;
  } catch {
    return invalidDecision();
  }
}
