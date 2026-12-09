import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { durableRetryAllowedForAttempt, InferenceCoordinator } from "./coordinator.js";
import {
  assertEngineAdapterResult,
  attemptScopedRequest,
  digestJson,
  type EngineFailureCode,
  isEngineFailureCode,
  type EngineAdapter,
  type EngineAdapterResult,
  type JsonValue,
  type ReviewEngineRequest,
} from "./engines/contract.js";
import { type ModelSlot, executeEngineInModelSlot, runInModelSlot } from "./engines/model-slot.js";
import { findingUnionKey, normalizedFindingFingerprint } from "./finding-fingerprint.js";
import { codedError } from "./github-run-status-comment.js";
import {
  assessPolicyCitations,
  buildInstructionCitationIndex,
  type PolicyCitationEvidenceRecord,
  policyCitationEvidence,
  type PolicyCitationRejection,
} from "./policy-citation.js";
import {
  type GitHubPublicationTransport,
  type PublicationAuthority,
  type PublicationObservationFailure,
  TrustedPublicationWorker,
} from "./publication.js";
import {
  computeReviewVerdict,
  evidenceIdentityKey,
  evidenceObservationKey,
  observationUniquenessKey,
  type ResolvedReviewPolicy,
  type ReviewDecision,
  type TrustedEvidenceObservation,
} from "./review-policy.js";
import type { ReviewPublicationMode, ReviewSuppressedFinding } from "./review-renderer.js";
import {
  createReviewPublicationPlan,
  type PriorFindingStatusDefect,
  priorFindingStatusDefect,
} from "./review-renderer.js";
import {
  expectedReviewConclusion,
  filterStructurallyValidatedReview,
  mergeStructurallyValidatedReviews,
  type ReviewFindingV5,
  type ReviewPriorFindingStatusV5,
  secretFreeReviewOutput,
  type StructurallyValidatedReview,
  type TrustedDiffIndex,
  validateContextManifest,
  validateReviewOutput,
  validationFailureCode,
} from "./review-validation.js";
import type {
  CoordinatorRepository,
  PolicyCitationQuarantineEvidence,
  SuppressedPolicyFinding,
} from "./storage/repository.js";
import type { ReviewDiscussionEntry } from "./review-reconsideration.js";

function exactObservation(request: ReviewEngineRequest) {
  return {
    baseSha: request.baseSha,
    headSha: request.headSha,
    mergeBaseSha: request.mergeBaseSha,
    policyHash: request.policyHash,
    targetEligible: true,
  } as const;
}

// The same check that scrubs a rejected pass's output before writing review_pass_rejections:
// a withdrawn finding's claim is not persisted durably if a credential was found in it.
export function redactSecretCitationClaims(
  records: readonly PolicyCitationEvidenceRecord[],
  knownSecrets: readonly string[],
): readonly PolicyCitationQuarantineEvidence[] {
  return records.map((item) => ({
    source: item.source,
    contentDigest: item.contentDigest,
    claim: secretFreeReviewOutput(item.claim, knownSecrets) ? item.claim : null,
    digestKnown: item.digestKnown,
    pathMatched: item.pathMatched,
  }));
}

interface ExecuteReviewDeliveryOptions {
  readonly discussion?: {
    readonly entries: readonly ReviewDiscussionEntry[];
    readonly sourceRunId: string | null;
  };
  readonly inheritedObservations?: readonly TrustedEvidenceObservation[];
  readonly repositoryStore: CoordinatorRepository;
  readonly deliveryId: string;
  readonly request: ReviewEngineRequest;
  readonly diff: TrustedDiffIndex;
  readonly engine: EngineAdapter;
  readonly knownSecrets: readonly string[];
  readonly policy: ResolvedReviewPolicy;
  readonly authority: PublicationAuthority;
  readonly transport: GitHubPublicationTransport;
  readonly now: () => number;
  readonly coalescedDeliveryIds?: readonly string[];
  readonly admissionBatchId?: string;
  readonly signal?: AbortSignal;
  readonly presentation: Parameters<typeof createReviewPublicationPlan>[0]["presentation"];
  readonly publicationMode?: ReviewPublicationMode;
  // Multi-pass setting: how many independent model passes one admitted run performs.
  readonly passes?: number;
  readonly runCondition?: "complete" | "degraded" | "budget_exhausted";
  readonly materialCoverageComplete?: boolean;
  readonly obligationIds?: readonly string[];
  readonly modelConcurrency?: ModelSlot;
  readonly effectiveOutputLanguage?: "en" | "ru";
  readonly onAdmitted?: () => void | Promise<void>;
  readonly instructions?: readonly {
    readonly path: string;
    readonly contentDigest: string;
    readonly content: string;
  }[];
  readonly onPassRejections?: (result: {
    readonly attemptId: string;
    readonly passes: number;
    readonly rejected: readonly string[];
  }) => void;
  readonly onPolicyCitationRejections?: (result: {
    readonly count: number;
    readonly codes: readonly { readonly fingerprint: string; readonly code: string }[];
  }) => void;
  readonly onObservationFailure?: (failure: PublicationObservationFailure) => void;
  readonly onPriorStatusRefusal?: (result: {
    readonly code: PriorStatusRefusalCode;
    readonly status: string;
    readonly fingerprint: string;
  }) => void;
  readonly targetRevisionDigest?: string;
  readonly attemptPolicy?: {
    readonly maxAttempts: number;
    readonly maxRetryBackoffMs: number;
  };
  readonly onPhase?: (result: {
    readonly phase: "validation" | "publication";
    readonly durationMs: number;
  }) => void;
}

interface PassRejectionRow {
  readonly passNumber: number;
  readonly reasonCode: string;
  readonly detail: { readonly [key: string]: JsonValue };
}

// Each pass gets its own invocationId, modeled on the durable attempt: otherwise tool events of two
// concurrent passes would share one identity.
// The terminal outcome of a multi-pass attempt is determined by the nature of the failures, not the
// pass order: otherwise the same set of failures would get a different terminal state when indices
// are permuted. The more precisely a failure explains what went wrong with the output, the stronger
// it is; provider degradation is the weakest because it says nothing about the work itself.
const terminalFailureRank: readonly EngineFailureCode[] = [
  "budget_exhausted",
  "rate_limited",
  "transient_capacity",
  "provider_unavailable",
  "cancelled",
  "timeout",
  "process_failed",
  "unsupported_contract",
  "invalid_output",
];

function terminalPassFailure(failed: readonly unknown[]): Error {
  const blocking = failed.filter((reason) => !durableRetryAllowedForAttempt(reason));
  const candidates = blocking.length === 0 ? failed : blocking;
  const rank = (reason: unknown) => {
    const code = (reason as { readonly code?: unknown }).code;
    return isEngineFailureCode(code)
      ? terminalFailureRank.indexOf(code)
      : terminalFailureRank.length;
  };
  const [reported] = [...candidates].sort((left, right) => rank(right) - rank(left));
  return reported instanceof Error ? reported : new Error(String(reported));
}

function passScopedRequest(
  request: ReviewEngineRequest,
  passNumber: number,
  passCount: number,
): ReviewEngineRequest {
  const numbered =
    passCount === 1 ? request : { ...request, reviewPass: { number: passNumber, of: passCount } };
  return passNumber === 1
    ? numbered
    : { ...numbered, invocationId: `${request.invocationId}:pass:${String(passNumber)}` };
}

// The run budget is the pass budget multiplied by the configured number of passes: each pass gets
// the full limit, so the aggregate is checked against the total. The declaration itself is
// validated by the same contract as the engine result: a synthetic result must not be weaker
// than a real one.
function runScopedRequest(request: ReviewEngineRequest, passes: number): ReviewEngineRequest {
  const { budgets } = request;
  return {
    ...request,
    budgets: {
      ...budgets,
      maxOutputBytes: budgets.maxOutputBytes * passes,
      maxWeightedTokens:
        budgets.maxWeightedTokens === "unlimited"
          ? "unlimited"
          : budgets.maxWeightedTokens * passes,
      maxCostMicrounits: budgets.maxCostMicrounits * passes,
    },
  };
}

type SpentUsage = Partial<EngineAdapterResult["usage"]>;

// Run usage is the usage of every pass that started, including one that did not make it into the
// union: the provider has already counted its tokens. The cost of multiple passes must not be understated.
// No usage field is inherited from the first pass: all three required counters are recomputed from
// spent, and an optional field is either aggregated across all passes or absent. An inherited
// value would present one pass's usage as the whole run's usage.
function mergeEngineUsage(
  spent: readonly SpentUsage[],
  optionalComplete: boolean,
): EngineAdapterResult["usage"] {
  const sum = (pick: (usage: SpentUsage) => number | undefined): number =>
    spent.reduce((total, usage) => total + (pick(usage) ?? 0), 0);
  // An optional field is published only when every counted pass reported it: a sum over some of them
  // is the same understatement as a wholly unmeasured pass, but presented as exact.
  const optionalSum = (pick: (usage: SpentUsage) => number | undefined) =>
    spent.every((usage) => pick(usage) !== undefined) ? { value: sum(pick) } : undefined;
  const extreme = (
    pick: (usage: SpentUsage) => number | undefined,
    reduce: (left: number, right: number) => number,
  ) => {
    const values = spent.flatMap((usage) => {
      const value = pick(usage);
      return value === undefined ? [] : [value];
    });
    const [head, ...rest] = values;
    return head === undefined || values.length !== spent.length
      ? undefined
      : { value: rest.reduce(reduce, head) };
  };
  const optional = <K extends keyof EngineAdapterResult["usage"]>(
    key: K,
    picked: { readonly value: number } | undefined,
  ) =>
    picked === undefined || !optionalComplete
      ? {}
      : ({ [key]: picked.value } as Pick<SpentUsage, K>);
  return {
    weightedTokens: sum(({ weightedTokens }) => weightedTokens),
    toolCalls: sum(({ toolCalls }) => toolCalls),
    costMicrounits: sum(({ costMicrounits }) => costMicrounits),
    ...optional(
      "uncachedInputTokens",
      optionalSum(({ uncachedInputTokens }) => uncachedInputTokens),
    ),
    ...optional(
      "cacheReadInputTokens",
      optionalSum(({ cacheReadInputTokens }) => cacheReadInputTokens),
    ),
    ...optional(
      "cacheWriteInputTokens",
      optionalSum(({ cacheWriteInputTokens }) => cacheWriteInputTokens),
    ),
    ...optional(
      "outputTokens",
      optionalSum(({ outputTokens }) => outputTokens),
    ),
    ...optional(
      "reasoningTokens",
      optionalSum(({ reasoningTokens }) => reasoningTokens),
    ),
    // All passes share the same prompt, so its sizes are not summed.
    ...optional(
      "promptChars",
      extreme(({ promptChars }) => promptChars, Math.max),
    ),
    ...optional(
      "stablePrefixChars",
      extreme(({ stablePrefixChars }) => stablePrefixChars, Math.max),
    ),
    // The run started responding when its fastest pass did: summing parallel durations would invent
    // time. There is no run wall-clock here at all: the coordinator measures it, and only the
    // coordinator sees the slot wait taken by the run as a whole.
    ...optional(
      "ttftMs",
      extreme(({ ttftMs }) => ttftMs, Math.min),
    ),
    ...optional(
      "providerDurationMs",
      extreme(({ providerDurationMs }) => providerDurationMs, Math.max),
    ),
  };
}

function mergeEngineResults(
  results: readonly EngineAdapterResult[],
  spent: readonly SpentUsage[] = results.map(({ usage }) => usage),
  options: {
    readonly rawOutput?: JsonValue;
    readonly optionalUsageComplete?: boolean;
    readonly traced?: readonly EngineAdapterResult[];
    readonly wallDurationMs?: number;
  } = {},
): EngineAdapterResult {
  const [first] = results;
  if (first === undefined) throw new Error("review delivery produced no engine result");
  // Two passes that read the same file bring the same observation: a duplicate would diverge from
  // the evidence embedded in findings and break publication.
  const seenObservations = new Set<string>();
  const observationIds = new Set<string>();
  const observations = results
    .flatMap(({ evidenceObservations }) => evidenceObservations ?? [])
    .filter((observation) => {
      const key = evidenceIdentityKey({
        provenance_class: observation.provenanceClass,
        source: observation.source,
        content_digest: observation.contentDigest,
        ...(observation.exitStatus === undefined ? {} : { exit_status: observation.exitStatus }),
      });
      if (seenObservations.has(key)) return false;
      seenObservations.add(key);
      return true;
    })
    // Passes number observations independently: `web_open` of the same URL in two passes carries the
    // same evidenceId with different content, while the verifier requires uniqueness.
    .map((observation) => {
      const distinct = observationIds.has(observationUniquenessKey(observation))
        ? {
            ...observation,
            evidenceId: `${observation.evidenceId}#${observation.contentDigest}${
              observation.exitStatus === undefined ? "" : `:${observation.exitStatus}`
            }`,
          }
        : observation;
      observationIds.add(observationUniquenessKey(distinct));
      return distinct;
    });
  // The trace is collected from all passes that produced a result, not only those in the union:
  // their tool calls happened and are already counted in usage. Observations, by contrast, come only
  // from passes in the union, otherwise the Review would carry evidence nothing references.
  const toolTrace = (options.traced ?? results).flatMap(({ toolTrace: trace }) => trace ?? []);
  const {
    toolTrace: _unusedTrace,
    toolTraceDigest: _unusedTraceDigest,
    evidenceObservations: _unusedObservations,
    ...base
  } = first;
  // The union output and its digest travel as a pair, like the trace and its digest: the engine
  // contract requires responseDigest === digestJson(rawOutput), and the first pass's digest would break that.
  const rawOutput = options.rawOutput ?? (first.rawOutput as JsonValue);
  const usage = mergeEngineUsage(spent, options.optionalUsageComplete !== false);
  return {
    ...base,
    // `toolCalls` describes the trace, not usage: the engine contract ties them strictly and rejects
    // a result whose trace length differs from the counter, including an empty trace with a non-zero
    // counter. A pass that failed without a trace stays in tokens and cost but cannot present its
    // own tool calls.
    usage: {
      ...usage,
      toolCalls: toolTrace.length,
      // The coordinator measures the run's wall-clock around all passes: only it sees the wait for
      // the model slot the run holds before the first pass.
      ...(options.wallDurationMs === undefined ? {} : { wallDurationMs: options.wallDurationMs }),
    },
    rawOutput,
    responseDigest: digestJson(rawOutput),
    ...(observations.length === 0 ? {} : { evidenceObservations: observations }),
    // The trace and its digest travel as a pair and are always present: the contract treats a review
    // without a trace field as a result without agentic evidence, and the first pass's digest would
    // diverge from a trace assembled from several passes.
    toolTrace,
    toolTraceDigest: digestJson(toolTrace),
    ...(results.some(({ analysisCondition }) => analysisCondition === "budget_exhausted")
      ? { analysisCondition: "budget_exhausted" as const }
      : {}),
  };
}

export type PriorStatusRefusalCode =
  | PriorFindingStatusDefect
  | "unknown_fingerprint"
  | "fixed_evidence_untrusted";

// A failure on a prior finding's status is terminal, so it must name the class: otherwise four
// different causes reach the operator as one indistinguishable `invalid_model_output`.
// `fixed` relies on what was seen: only whoever received content from a tool knows the digest,
// while the model writes `source` its own way (`path:136-144`), and exact string matching misses it.
// A finding about the PR itself or a process rule can also be closed by the PR title, body, or an
// issue from the run context: the rule is fulfilled there, while PR text cannot prove a code change.
export function priorStatusRefusal(
  entry: ReviewPriorFindingStatusV5,
  knownFingerprints: ReadonlySet<string>,
  observed: ReadonlySet<string>,
  subject: SubjectEvidence,
): PriorStatusRefusalCode | undefined {
  if (!knownFingerprints.has(entry.fingerprint)) return "unknown_fingerprint";
  const defect = priorFindingStatusDefect(entry);
  if (defect !== undefined) return defect;
  const observedDigests = subject.fingerprints.has(entry.fingerprint)
    ? new Set([...observed, ...subject.digests])
    : observed;
  return entry.status === "fixed" &&
    !(entry.evidence ?? []).some((evidence) => observedDigests.has(evidence.content_digest))
    ? "fixed_evidence_untrusted"
    : undefined;
}

// The model sees the PR title, body, linked or mentioned issues, and an operator-supplied local
// task only in the run context: no tool returns them as an observation, so a finding about them
// could otherwise never be closed.
const subjectSourceKinds: ReadonlySet<string> = new Set([
  "pull_request_metadata",
  "pull_request_body",
  "operator_task",
  "linked_issue",
  "mentioned_issue",
]);

interface SubjectEvidence {
  readonly fingerprints: ReadonlySet<string>;
  readonly digests: readonly string[];
}

export function subjectEvidence(
  priorFindings: readonly {
    readonly fingerprint: string;
    readonly category: string;
    readonly location: { readonly type: string };
  }[],
  sources: readonly { readonly kind: string; readonly content_digest: string }[],
): SubjectEvidence {
  return {
    fingerprints: new Set(
      priorFindings
        .filter(
          ({ category, location }) =>
            location.type === "pull_request" ||
            (location.type === "repository" && category === "policy"),
        )
        .map(({ fingerprint }) => fingerprint),
    ),
    digests: sources
      .filter(({ kind }) => subjectSourceKinds.has(kind))
      .map(({ content_digest }) => content_digest),
  };
}

export class ReviewWorkflowError extends Error {
  readonly code: string;
  constructor(code: string, diagnostic: string) {
    super(diagnostic);
    this.name = "ReviewWorkflowError";
    this.code = code;
  }
}

export interface EvaluateValidatedReviewInput {
  readonly validatedReview: StructurallyValidatedReview;
  readonly instructions: readonly {
    readonly path: string;
    readonly contentDigest: string;
    readonly content: string;
  }[];
  readonly policy: ResolvedReviewPolicy;
  readonly installationId: string;
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly runId: string;
  readonly headSha: string;
  readonly analysisCondition?: "complete" | "budget_exhausted";
  readonly runCondition?: "complete" | "degraded" | "budget_exhausted";
  readonly materialCoverageComplete?: boolean;
  readonly evidenceObservations?: readonly TrustedEvidenceObservation[];
  readonly inheritedObservations?: readonly TrustedEvidenceObservation[];
  readonly obligationIds?: readonly string[];
  readonly knownSecrets: readonly string[];
  readonly onPolicyCitationRejections?: (result: {
    readonly count: number;
    readonly codes: readonly { readonly fingerprint: string; readonly code: string }[];
  }) => void;
}

export interface EvaluatedReview {
  readonly citedReview: StructurallyValidatedReview;
  readonly decision: ReviewDecision;
  readonly suppressedForPublication: readonly ReviewSuppressedFinding[];
  readonly suppressedForStorage: readonly SuppressedPolicyFinding[];
  readonly evidenceObservations: readonly TrustedEvidenceObservation[];
  readonly effectiveExpectedConclusion: string;
}

// Pure decision over an already validated Review: citation quarantine, cited observations, the
// effective verdict, and the conclusion consistency check. It owns no storage or GitHub I/O so the
// durable delivery and a local review reach the same verdict from the same validated output.
export function evaluateValidatedReview(input: EvaluateValidatedReviewInput): EvaluatedReview {
  const effectiveReview = input.validatedReview;
  // Finding identity in quarantine and in the keep filter is the same candidate object from the
  // validated snapshot: clones from review.findings do not match it.
  const citationIndex = buildInstructionCitationIndex(input.instructions);
  const citations = assessPolicyCitations({
    findings: effectiveReview.findings.map(({ candidate }) => candidate),
    index: citationIndex,
  });
  const inadmissible = new Map<ReviewFindingV5, PolicyCitationRejection>(
    citations
      .filter(({ admissible }) => !admissible)
      .map(({ finding, code }) => [finding, code as PolicyCitationRejection]),
  );
  input.onPolicyCitationRejections?.({
    count: inadmissible.size,
    codes: [...inadmissible].map(([finding, code]) => ({
      fingerprint: normalizedFindingFingerprint({
        installationId: input.installationId,
        repositoryId: input.repositoryId,
        subjectNumber: input.pullRequestNumber,
        finding,
      }),
      code,
    })),
  });
  const citedReview =
    inadmissible.size === 0
      ? effectiveReview
      : filterStructurallyValidatedReview(effectiveReview, (finding) => !inadmissible.has(finding));
  const suppressedForPublication: ReviewSuppressedFinding[] = [
    ...effectiveReview.findings.flatMap(({ candidate }) => {
      const code = inadmissible.get(candidate);
      return code === undefined ? [] : [{ candidate, reason: code }];
    }),
  ];
  // A withdrawn citation does not survive publication without its evidence breakdown: the claim is
  // cleared only if a credential was found in it, using the same check that scrubs a rejected pass's output.
  const suppressedForStorage: readonly SuppressedPolicyFinding[] = suppressedForPublication.map(
    ({ candidate, reason }) => ({
      candidate,
      code: reason,
      evidence: redactSecretCitationClaims(
        policyCitationEvidence(candidate, citationIndex),
        input.knownSecrets,
      ),
    }),
  );
  const citedObservationKeys = new Set(
    [
      ...citedReview.review.findings,
      ...citedReview.review.checks,
      ...(citedReview.review.prior_finding_statuses ?? []),
    ].flatMap((carrier) =>
      (carrier.evidence ?? []).map(({ content_digest, exit_status }) =>
        evidenceObservationKey(content_digest, exit_status),
      ),
    ),
  );
  const evidenceObservations = [
    ...(input.evidenceObservations ?? []),
    ...(input.inheritedObservations ?? []),
  ].filter(({ contentDigest, exitStatus }) =>
    citedObservationKeys.has(evidenceObservationKey(contentDigest, exitStatus)),
  ) as readonly TrustedEvidenceObservation[];
  const decision = computeReviewVerdict({
    validatedReview: citedReview,
    observations: evidenceObservations,
    ...(input.inheritedObservations === undefined
      ? {}
      : { inheritedObservations: input.inheritedObservations }),
    policy: input.policy,
    facts: {
      runId: input.runId,
      headSha: input.headSha,
      policyHash: input.policy.policyHash,
      configurationHash: input.policy.configurationHash,
      runCondition:
        input.analysisCondition === "budget_exhausted"
          ? "budget_exhausted"
          : (input.runCondition ?? "complete"),
      materialCoverageComplete: input.materialCoverageComplete ?? true,
      ...(input.obligationIds === undefined ? {} : { obligationIds: input.obligationIds }),
    },
  });
  // The validator checked the model's conclusion against the full set of findings. Citation
  // quarantine is a coordinator correction, so the expectation is recomputed without quarantined
  // findings and a working quarantine does not discard a finished Review.
  const quarantinedOriginals = new Set(inadmissible.keys());
  const effectiveExpectedConclusion = expectedReviewConclusion({
    coverage: citedReview.review.coverage,
    unverified_assumptions: citedReview.review.unverified_assumptions,
    findings: input.validatedReview.findings
      .map(({ candidate }) => candidate)
      .filter((candidate) => !quarantinedOriginals.has(candidate)),
  });
  const coordinatorDowngrade =
    decision.verdict === "INSUFFICIENT_EVIDENCE" &&
    decision.reasonCodes.some(
      (reason) =>
        reason === "rejected_candidate" ||
        reason === "material_coverage_incomplete" ||
        reason === "run_degraded",
    );
  if (
    decision.identity !== null &&
    decision.verdict !== effectiveExpectedConclusion &&
    !coordinatorDowngrade
  ) {
    throw new ReviewWorkflowError(
      "invalid_model_output",
      `expected conclusion ${effectiveExpectedConclusion} does not match effective verdict ${decision.verdict}; reasons: ${decision.reasonCodes.join(", ")}`,
    );
  }
  return {
    citedReview,
    decision,
    suppressedForPublication,
    suppressedForStorage,
    evidenceObservations,
    effectiveExpectedConclusion,
  };
}

export async function executeReviewDelivery(options: ExecuteReviewDeliveryOptions): Promise<{
  readonly runId: string;
  readonly verdict: string;
  readonly engineResult: EngineAdapterResult;
  readonly findings: readonly JsonValue[];
  readonly closedPriorCommentIds: readonly string[];
}> {
  const {
    repositoryStore,
    deliveryId,
    request,
    diff,
    engine,
    knownSecrets,
    policy,
    authority,
    transport,
    now,
  } = options;
  const runId = request.runId;
  const attemptId = request.attemptId;
  const contextValidation = validateContextManifest({ request, diff });
  if (!contextValidation.ok) {
    // There is no run yet, so `review_validation_failures` does not cover this class: the failed
    // check reaches the operator as a separate record field, not as the tail of a truncated message.
    const failure: Error & { operatorDiagnostic?: string } = codedError(
      validationFailureCode(contextValidation),
      `review context validation failed at stage ${contextValidation.stage}`,
    );
    failure.operatorDiagnostic = contextValidation.issues
      .map(({ code, path }) => `${code} ${path}`)
      .join("; ");
    throw failure;
  }
  const subject = subjectEvidence(
    options.presentation.priorSubject?.findings ?? [],
    contextValidation.value.value.sources,
  );
  repositoryStore.admitSubjectBatch({
    ...(options.admissionBatchId === undefined
      ? {}
      : { admissionBatchId: options.admissionBatchId }),
    deliveryId,
    coalescedDeliveryIds: options.coalescedDeliveryIds ?? [],
    debounceKey: `review:${request.installationId}:${request.repository.id}:${String(request.pullRequestNumber)}`,
    supersedeReason: "stale_head",
    atMs: now(),
    run: {
      id: runId,
      workflow: "pull_request_review",
      baseSha: request.baseSha,
      headSha: request.headSha,
      mergeBaseSha: request.mergeBaseSha,
      policyHash: policy.policyHash,
      configurationHash: policy.configurationHash,
      idempotencyKey: request.idempotencyKey,
      budgets: request.budgets,
      maxAttempts: options.attemptPolicy?.maxAttempts ?? 1,
      maxRetryBackoffMs: options.attemptPolicy?.maxRetryBackoffMs ?? 1_000,
      contextManifestDigest: request.contextManifestDigest,
      targetRevisionDigest: options.targetRevisionDigest ?? null,
      ...(options.effectiveOutputLanguage === undefined
        ? {}
        : { effectiveOutputLanguage: options.effectiveOutputLanguage }),
      availableAtMs: now(),
      createdAtMs: now(),
    },
  });
  await options.onAdmitted?.();
  if (options.discussion !== undefined)
    repositoryStore.recordReviewDiscussion(
      runId,
      options.discussion.sourceRunId,
      options.discussion.entries,
    );

  let engineResult: EngineAdapterResult | undefined;
  let validation: ReturnType<typeof validateReviewOutput> | undefined;
  let recordRefusedPasses: (() => void) | undefined;
  let unionPasses: number | undefined;
  let validationDurationMs = 0;
  const coordinator = new InferenceCoordinator(repositoryStore, now);
  // The remaining window at admission time: each durable retry attempt re-arms its deadline with it.
  const reviewWindowMs = Math.max(1, request.budgets.deadlineAtMs - now());
  // One slot is taken per run, around all of its passes: `admission.maxConcurrentRuns` promises the
  // operator runs, and the same number sizes the review delivery pool. Each pass's deadline is
  // armed inside the slot, so the window still does not burn while queued.
  const reviewSlot = options.modelConcurrency;
  const runEngine = (scoped: ReviewEngineRequest, signal: AbortSignal) =>
    executeEngineInModelSlot({
      engine,
      request: scoped,
      windowMs: reviewWindowMs,
      signal,
      now,
    });
  // The run wall-clock starts at the beginning of its inference: it includes durable attempts that
  // died before aggregation and the backoff between them, not only the last series of passes.
  const inferenceStartedAtMs = now();
  const inferenceResult = await coordinator.execute(
    {
      claim: "initial",
      runId,
      attemptId,
      attemptNumber: 1,
      expectedVersion: 0,
      observation: exactObservation(request),
    },
    async (input, signal, attempt) => {
      const attemptRequest = attemptScopedRequest(request, attempt, {
        nowMs: now(),
        windowMs: reviewWindowMs,
      });
      if (
        attemptRequest.attemptId !== attempt.attemptId ||
        input.runId !== request.runId ||
        input.installationId !== request.installationId ||
        input.repositoryId !== request.repository.id ||
        input.subjectNumber !== request.pullRequestNumber ||
        input.baseSha !== request.baseSha ||
        input.headSha !== request.headSha ||
        input.mergeBaseSha !== request.mergeBaseSha ||
        input.policyHash !== request.policyHash ||
        input.configurationHash !== request.configurationHash ||
        input.contextManifestDigest !== request.contextManifestDigest ||
        !isDeepStrictEqual(input.budgets, request.budgets)
      ) {
        throw new Error("review inference identity mismatch");
      }
      validationDurationMs = 0;
      const validate = (result: EngineAdapterResult) => {
        const startedAtMs = now();
        const outcome = validateReviewOutput({
          rawOutput: result.rawOutput,
          request: attemptRequest,
          engine: result.engine,
          diff,
          knownSecrets,
          evidenceObservations: result.evidenceObservations ?? [],
        });
        validationDurationMs += now() - startedAtMs;
        return outcome;
      };
      const passCount = Math.max(1, Math.trunc(options.passes ?? 1));
      // One pass failing must not cost the whole run's work: otherwise a dual pass would be twice as
      // fragile as a single one. The run fails only when no pass survives.
      const settled = await runInModelSlot(reviewSlot, signal, () =>
        Promise.allSettled(
          Array.from({ length: passCount }, (_unused, index) =>
            runEngine(passScopedRequest(attemptRequest, index + 1, passCount), signal),
          ),
        ),
      );
      const failed = settled.flatMap((pass) => (pass.status === "rejected" ? [pass.reason] : []));
      const accepted = settled.flatMap((pass) => (pass.status === "fulfilled" ? [pass.value] : []));
      const passNumbers = (status: "fulfilled" | "rejected") =>
        settled.flatMap((pass, index) => (pass.status === status ? [index + 1] : []));
      const failedPassNumbers = passNumbers("rejected");
      const acceptedPassNumbers = passNumbers("fulfilled");
      const engineFailureCode = (reason: unknown) =>
        typeof (reason as { readonly code?: unknown }).code === "string"
          ? (reason as { readonly code: string }).code
          : "engine_failed";
      const engineFailureRows = failed.map((reason, index) => ({
        passNumber: failedPassNumbers[index] ?? 0,
        reasonCode: engineFailureCode(reason),
        detail: {},
      }));
      const recordPassRejections = (rows: readonly PassRejectionRow[]) =>
        repositoryStore.recordReviewPassRejections(
          rows.map((row) => ({
            ...row,
            runId,
            attemptId: attempt.attemptId,
            recordedAtMs: now(),
          })),
        );
      if (accepted.length === 0) {
        // A total failure also journals the lost passes: otherwise the most important branch would
        // have no causes recorded, and multi-pass fragility could not be measured.
        options.onPassRejections?.({
          attemptId: attempt.attemptId,
          passes: passCount,
          rejected: failed.map(engineFailureCode),
        });
        recordPassRejections(engineFailureRows);
        throw terminalPassFailure(failed);
      }
      const outcomes = accepted.map(validate);
      // One invalid pass does not cancel a valid one: otherwise a dual pass would be twice as fragile
      // as a single one. Losing a pass is a log event, not a verdict on the run.
      const validIndexes = outcomes.flatMap((outcome, index) => (outcome.ok ? [index] : []));
      // There is one fallback right per run, but any pass may spend it: one moves to the second
      // provider while the rest stay on the primary. Only passes with matching engines are merged,
      // otherwise the Review would misstate its provenance.
      // An invalid prior-finding status is a property of the pass, not the run: the pass drops out of
      // the union like any rejected one. When all are invalid, the union stays as is, and the run
      // fails below through the common path with a terminal `invalid_model_output`.
      const knownPriorFingerprints = new Set(
        (options.presentation.priorSubject?.findings ?? []).map(({ fingerprint }) => fingerprint),
      );
      const passStatusRefusal = (index: number) => {
        const outcome = outcomes[index];
        if (outcome?.ok !== true) return undefined;
        const observed = new Set(
          [
            ...(accepted[index]?.evidenceObservations ?? []),
            ...(options.inheritedObservations ?? []),
          ].map(({ contentDigest }) => contentDigest),
        );
        return (outcome.value.review.prior_finding_statuses ?? []).flatMap((entry) => {
          const code = priorStatusRefusal(entry, knownPriorFingerprints, observed, subject);
          return code === undefined ? [] : [{ code, entry }];
        })[0];
      };
      const passRefusals = validIndexes.map((index) => ({
        index,
        refusal: passStatusRefusal(index),
      }));
      const supportedIndexes = passRefusals.flatMap(({ index, refusal }) =>
        refusal === undefined ? [index] : [],
      );
      const unionCandidates = supportedIndexes.length > 0 ? supportedIndexes : validIndexes;
      const engineGroups = new Map<string, number[]>();
      for (const index of unionCandidates) {
        const key = digestJson(accepted[index]?.engine ?? null);
        engineGroups.set(key, [...(engineGroups.get(key) ?? []), index]);
      }
      // The largest group is merged, not the one whose pass returned first: with three passes, a lone
      // fallback would otherwise displace two compatible ones and defeat the purpose of the union.
      const unionIndexes = Array.from(engineGroups.values()).reduce<number[]>(
        (best, group) => (group.length > best.length ? group : best),
        [],
      );
      const divergedIndexes = unionCandidates.filter((index) => !unionIndexes.includes(index));
      const validIndexesInUnion = unionIndexes.filter((index) => outcomes[index]?.ok === true);
      const valid = validIndexesInUnion.flatMap((index) => {
        const outcome = outcomes[index];
        return outcome?.ok === true ? [outcome.value] : [];
      });
      const kept = unionIndexes.flatMap((index) => {
        const result = accepted[index];
        return result === undefined ? [] : [result];
      });
      const measuredFailures = failed.map(
        (reason) =>
          (reason as { readonly measuredUsage?: SpentUsage | null }).measuredUsage ?? null,
      );
      const spent = [
        ...accepted.map(({ usage }) => usage),
        ...measuredFailures.flatMap((measured) => (measured === null ? [] : [measured])),
      ];
      // A pass whose usage the provider did not measure makes run-level usage incomplete. The
      // understatement stays in the required counters (nothing can fill them in), but optional
      // aggregates are not published for such a run at all, and the incompleteness is journaled as an event.
      const unmeasuredPasses = measuredFailures.filter((measured) => measured === null).length;
      validation =
        valid.length === 0
          ? (outcomes.find((outcome) => !outcome.ok) as ReturnType<typeof validateReviewOutput>)
          : ({
              ok: true,
              value: mergeStructurallyValidatedReviews(
                valid,
                findingUnionKey,
                validIndexesInUnion.map((index) => acceptedPassNumbers[index] ?? 0),
              ),
            } as const);
      // The union output is a merged Review, not a list of pass outputs: the aggregate declares the
      // `review.v5` schema and must conform to it, otherwise any re-validation of a standard engine
      // result would reject it. A single surviving pass keeps its raw output: replacing it with a
      // normalized one would lose the provider's original output where there is nothing to merge.
      const mergedRawOutput =
        validation.ok && kept.length > 1 ? (validation.value.review as unknown as JsonValue) : null;
      const merging = kept.length === 0 ? accepted : kept;
      // The trace is published under the aggregate's engine identity, so it includes passes of the
      // same engine, including ones rejected by validation: their calls happened under that provider.
      // Calls from a pass that moved to another engine would be published with the wrong provenance.
      const mergedEngineKey = digestJson(merging[0]?.engine ?? null);
      const merged = mergeEngineResults(merging, spent, {
        ...(mergedRawOutput === null ? {} : { rawOutput: mergedRawOutput }),
        optionalUsageComplete: unmeasuredPasses === 0,
        wallDurationMs: Math.max(0, now() - inferenceStartedAtMs),
        traced: accepted.filter((result) => digestJson(result.engine) === mergedEngineKey),
      });
      // The review declares the passes whose findings it contains, not the configured ones: a failed
      // pass must not go undisclosed in the body a human reads.
      if (passCount > 1) unionPasses = Math.max(1, valid.length);
      const passNumber = (index: number) => acceptedPassNumbers[index] ?? 0;
      // Validation may have failed before the credential check, so the output is checked again here.
      const passOutput = (index: number) => {
        const output = (accepted[index]?.rawOutput ?? null) as JsonValue;
        return secretFreeReviewOutput(output, knownSecrets) ? { output } : {};
      };
      const priorStatusRows = passRefusals.flatMap(({ index, refusal }) =>
        refusal === undefined
          ? []
          : [
              {
                index,
                passNumber: passNumber(index),
                reasonCode: `pass_prior_status_unsupported:${refusal.code}`,
                detail: {
                  fingerprint: refusal.entry.fingerprint,
                  status: refusal.entry.status,
                  evidenceDigests: (refusal.entry.evidence ?? []).map(
                    ({ content_digest }) => content_digest,
                  ),
                  ...passOutput(index),
                },
              },
            ],
      );
      // All were rejected: the union comes from all of them, and its passes become dropped only if
      // the run fails. A pass outside the union has already dropped out, and its status failure
      // outweighs the divergence.
      const allRefused = supportedIndexes.length !== unionCandidates.length;
      const deferredRows = priorStatusRows
        .filter(({ index }) => allRefused && unionIndexes.includes(index))
        .map(({ index: _, ...row }) => row);
      const immediateStatusRows = priorStatusRows
        .filter(({ index }) => !(allRefused && unionIndexes.includes(index)))
        .map(({ index: _, ...row }) => row);
      const refusedIndexes = new Set(priorStatusRows.map(({ index }) => index));
      recordRefusedPasses =
        deferredRows.length === 0
          ? undefined
          : () => {
              recordPassRejections(deferredRows);
              options.onPassRejections?.({
                attemptId: attempt.attemptId,
                passes: passCount,
                rejected: deferredRows.map(({ reasonCode }) => reasonCode),
              });
            };
      const rejectionRows: readonly PassRejectionRow[] = [
        ...engineFailureRows,
        ...outcomes.flatMap((outcome, index) =>
          outcome.ok
            ? []
            : [
                {
                  passNumber: passNumber(index),
                  reasonCode: validationFailureCode(outcome),
                  detail: {
                    stage: outcome.stage,
                    issues: outcome.issues.map((issue) => ({ ...issue })),
                    ...passOutput(index),
                  },
                },
              ],
        ),
        ...divergedIndexes
          .filter((index) => !refusedIndexes.has(index))
          .map((index) => ({
            passNumber: passNumber(index),
            reasonCode: "pass_engine_divergence",
            detail: { model: accepted[index]?.engine.model ?? null, ...passOutput(index) },
          })),
        ...immediateStatusRows,
      ];
      recordPassRejections(rejectionRows);
      const rejectedPasses = [
        ...rejectionRows.map(({ reasonCode }) => reasonCode),
        ...Array.from({ length: unmeasuredPasses }, () => "pass_usage_unmeasured"),
      ];
      if (rejectedPasses.length > 0) {
        options.onPassRejections?.({
          attemptId: attempt.attemptId,
          passes: passCount,
          rejected: rejectedPasses,
        });
      }
      // Aggregate validation runs after journaling: its failure is terminal, and the lost passes must
      // remain in the durable log rather than disappear with the run.
      assertEngineAdapterResult(
        engine.descriptor,
        runScopedRequest(attemptRequest, passCount),
        merged,
      );
      engineResult = merged;
      return { resultDigest: merged.responseDigest };
    },
    options.signal,
  );
  if (engineResult === undefined || validation === undefined) {
    throw new Error("review engine returned no result");
  }
  // Output validation moved inside inference, so this phase adds it to the decision time.
  const decisionStartedAtMs = now();
  if (!validation.ok) {
    repositoryStore.transitionRun({
      eventId: `${runId}:invalid-model-output`,
      runId,
      expectedState: "validating",
      expectedVersion: inferenceResult.runVersion,
      to: "failed",
      reasonCode: "invalid_model_output",
      validationFailure: validation,
      observation: exactObservation(request),
      atMs: now(),
    });
    throw new ReviewWorkflowError(
      "invalid_model_output",
      `review validation failed: ${JSON.stringify(validation)}`,
    );
  }
  let evaluated: EvaluatedReview;
  try {
    evaluated = evaluateValidatedReview({
      validatedReview: validation.value,
      instructions: options.instructions ?? [],
      policy,
      installationId: request.installationId,
      repositoryId: request.repository.id,
      pullRequestNumber: request.pullRequestNumber,
      runId,
      headSha: request.headSha,
      ...(engineResult.analysisCondition === undefined
        ? {}
        : { analysisCondition: engineResult.analysisCondition }),
      ...(options.runCondition === undefined ? {} : { runCondition: options.runCondition }),
      ...(options.materialCoverageComplete === undefined
        ? {}
        : { materialCoverageComplete: options.materialCoverageComplete }),
      ...(engineResult.evidenceObservations === undefined
        ? {}
        : { evidenceObservations: engineResult.evidenceObservations }),
      ...(options.inheritedObservations === undefined
        ? {}
        : { inheritedObservations: options.inheritedObservations }),
      ...(options.obligationIds === undefined ? {} : { obligationIds: options.obligationIds }),
      knownSecrets,
      ...(options.onPolicyCitationRejections === undefined
        ? {}
        : { onPolicyCitationRejections: options.onPolicyCitationRejections }),
    });
  } catch (error) {
    if (error instanceof ReviewWorkflowError) {
      repositoryStore.transitionRun({
        eventId: `${runId}:effective-conclusion-mismatch`,
        runId,
        expectedState: "validating",
        expectedVersion: inferenceResult.runVersion,
        to: "failed",
        reasonCode: "invalid_model_output",
        observation: exactObservation(request),
        atMs: now(),
      });
    }
    throw error;
  }
  const { citedReview, decision, suppressedForPublication, suppressedForStorage } = evaluated;
  const observedDigests = new Set(
    [...(engineResult.evidenceObservations ?? []), ...(options.inheritedObservations ?? [])].map(
      ({ contentDigest }) => contentDigest,
    ),
  );
  const knownPriorFingerprints = new Set(
    (options.presentation.priorSubject?.findings ?? []).map(({ fingerprint }) => fingerprint),
  );
  // "Fixed" without content the run actually saw would close a defect by coincidence. The failure
  // belongs to the model: it is the model's conclusion, not a coordinator fault.
  const refusedPriorStatus = (citedReview.review.prior_finding_statuses ?? []).flatMap((entry) => {
    const code = priorStatusRefusal(entry, knownPriorFingerprints, observedDigests, subject);
    return code === undefined ? [] : [{ entry, code }];
  })[0];
  if (refusedPriorStatus !== undefined) {
    recordRefusedPasses?.();
    options.onPriorStatusRefusal?.({
      code: refusedPriorStatus.code,
      status: refusedPriorStatus.entry.status,
      fingerprint: refusedPriorStatus.entry.fingerprint,
    });
    repositoryStore.transitionRun({
      eventId: `${runId}:prior-finding-status-unsupported`,
      runId,
      expectedState: "validating",
      expectedVersion: inferenceResult.runVersion,
      to: "failed",
      reasonCode: "invalid_model_output",
      observation: exactObservation(request),
      atMs: now(),
    });
    throw new ReviewWorkflowError(
      "invalid_model_output",
      `prior finding status ${refusedPriorStatus.entry.status} for ${refusedPriorStatus.entry.fingerprint} is not supported: ${refusedPriorStatus.code}`,
    );
  }
  const plan = createReviewPublicationPlan({
    validatedReview: citedReview,
    decision,
    policy,
    suppressedFindings: suppressedForPublication,
    suppressionSource: validation.value,
    ...(engineResult.toolTrace === undefined ? {} : { toolTrace: engineResult.toolTrace }),
    ...(engineResult.engine.effort === undefined
      ? {}
      : { engineEffort: engineResult.engine.effort }),
    ...(options.publicationMode === undefined ? {} : { publicationMode: options.publicationMode }),
    presentation:
      unionPasses === undefined
        ? options.presentation
        : { ...options.presentation, passes: unionPasses },
  });
  if (!plan.ok) {
    repositoryStore.transitionRun({
      eventId: `${runId}:rendering-failed`,
      runId,
      expectedState: "validating",
      expectedVersion: inferenceResult.runVersion,
      to: "failed",
      reasonCode: "internal_error",
      observation: exactObservation(request),
      atMs: now(),
    });
    throw new Error(`review rendering failed: ${JSON.stringify(plan)}`);
  }
  options.onPhase?.({
    phase: "validation",
    durationMs: validationDurationMs + (now() - decisionStartedAtMs),
  });
  const publicationStartedAtMs = now();
  repositoryStore.commitReviewPublication({
    eventId: `${runId}:publishing`,
    runId,
    expectedVersion: inferenceResult.runVersion,
    resultDigest: inferenceResult.resultDigest,
    observation: exactObservation(request),
    validatedReview: citedReview,
    decision,
    plan: plan.value,
    reviewPublicationId: `${runId}:publication:review`,
    checkPublicationId: `${runId}:publication:check`,
    reviewOutboxId: `${runId}:outbox:review`,
    checkOutboxId: `${runId}:outbox:check`,
    suppressedFindings: suppressedForStorage,
    atMs: now(),
  });
  const publisher = new TrustedPublicationWorker(repositoryStore, authority, transport, {
    leaseOwner: `${runId}:publisher`,
    leaseDurationMs: 60_000,
    workflow: "pull_request_review",
    runId,
    now,
    ...(options.onObservationFailure === undefined
      ? {}
      : { onObservationFailure: options.onObservationFailure }),
  });
  const exactRunState = () =>
    repositoryStore.getActiveSubjectRun({
      installationId: request.installationId,
      repositoryId: request.repository.id,
      subjectType: "pull_request",
      subjectNumber: request.pullRequestNumber,
      runId,
    });
  let publicationProgressed = await publisher.publishNext(now());
  let exactRun = exactRunState();
  const delayOptions = options.signal === undefined ? {} : { signal: options.signal };
  // An authority or transport failure schedules a retry with backoff: the loop waits for its record
  // while it has attempt budget left. The worker does not degrade a check whose Review was already
  // delivered, so without a bound the retry would go on forever.
  const awaitsWake = () =>
    publisher.lastStopReason === "authority_unavailable" ||
    publisher.lastStopReason === "publication_retry_scheduled";
  while (
    exactRun?.state === "publishing" &&
    (publicationProgressed || publisher.lastStopReason === "publication_deferred" || awaitsWake())
  ) {
    const wakeAtMs = publicationProgressed
      ? null
      : repositoryStore.getNextPublicationOutboxWakeAt({
          workflow: "pull_request_review",
          afterMs: now(),
          runId,
        });
    if (!publicationProgressed && awaitsWake()) {
      if (wakeAtMs === null) break;
      await delay(Math.max(1, wakeAtMs - now()), undefined, delayOptions);
      publicationProgressed = await publisher.publishNext(Math.max(now(), wakeAtMs));
    } else {
      await delay(25, undefined, delayOptions);
      publicationProgressed = await publisher.publishNext(now());
    }
    exactRun = exactRunState();
  }
  if (exactRun?.state !== "completed") {
    throw codedError(
      publisher.lastStopReason ?? "publication_incomplete",
      `review publisher did not deliver the exact canonical pair for ${runId}: ${publisher.lastStopReason ?? "publication_incomplete"}`,
    );
  }
  options.onPhase?.({ phase: "publication", durationMs: now() - publicationStartedAtMs });
  return {
    runId,
    verdict: decision.verdict,
    engineResult,
    findings: citedReview.findings.map(({ candidate }) => candidate as unknown as JsonValue),
    closedPriorCommentIds: plan.closedPriorCommentIds,
  };
}
