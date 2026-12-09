import type {
  EngineEffort,
  AgenticToolEventV1,
  DegradedEngineFailureCode,
  EngineFailureCode,
  EngineWorkflow,
  JsonValue,
} from "../engines/contract.js";
import type { DuplicateEvidence } from "../duplicate-evidence.js";
import type { ReducedFindingLocation } from "../finding-fingerprint.js";
import type { IssueAnalysisCommentPlan, ValidatedIssueAnalysis } from "../issue-analysis.js";
import type { PolicyCitationRejection } from "../policy-citation.js";
import type { ProjectSizeResult } from "../project-size.js";
import type { ReviewDecision } from "../review-policy.js";
import type { ReviewDiscussionEntry, StoredReviewSnapshot } from "../review-reconsideration.js";
import type { ReviewPublicationPlan } from "../review-renderer.js";
import type {
  ReviewFindingV5,
  ReviewValidationFailure,
  StructurallyValidatedReview,
} from "../review-validation.js";
import type { RunReasonCode, RunState } from "../state-machines.js";

export type JsonObject = Readonly<Record<string, unknown>>;

export interface InferenceRun {
  readonly runId: string;
  readonly workflow: "pull_request_review" | "issue_triage";
  readonly installationId: string;
  readonly repositoryId: string;
  readonly subjectNumber: number;
  readonly baseSha: string;
  readonly headSha: string | null;
  readonly mergeBaseSha: string | null;
  readonly policyHash: string;
  readonly configurationHash: string;
  readonly contextManifestDigest: string;
  readonly budgets: JsonObject;
}

export interface TargetObservation {
  readonly baseSha: string;
  readonly headSha: string | null;
  readonly mergeBaseSha: string | null;
  readonly policyHash: string;
  readonly targetEligible: boolean;
}

export interface PublicationAuthorityObservation extends TargetObservation {
  readonly discussionFresh?: boolean;
  readonly installationId: string;
  readonly repositoryId: string;
  readonly subjectNumber: number;
  readonly configurationHash: string;
  readonly canDismissOwnReview: boolean;
  readonly targetRevisionDigest?: string | null;
}

// Breakdown of one evidence item of a finding withdrawn by its policy citation: claim stays null when
// the secret scan found a credential in it; the other facts (whether the digest is known, whether the
// path matched) are always kept.
export interface PolicyCitationQuarantineEvidence {
  readonly source: string;
  readonly contentDigest: string;
  readonly claim: string | null;
  readonly digestKnown: boolean;
  readonly pathMatched: boolean;
}

export interface SuppressedPolicyFinding {
  readonly candidate: ReviewFindingV5;
  readonly code: PolicyCitationRejection;
  readonly evidence: readonly PolicyCitationQuarantineEvidence[];
}

export interface CommitReviewPublication {
  readonly eventId: string;
  readonly runId: string;
  readonly expectedVersion: number;
  readonly resultDigest: string;
  readonly observation: TargetObservation;
  readonly validatedReview: StructurallyValidatedReview;
  readonly decision: ReviewDecision;
  readonly plan: ReviewPublicationPlan;
  readonly reviewPublicationId: string;
  readonly checkPublicationId: string;
  readonly reviewOutboxId: string;
  readonly checkOutboxId: string;
  readonly suppressedFindings?: readonly SuppressedPolicyFinding[];
  readonly atMs: number;
}

export interface CommitIssueTriagePublication {
  readonly eventId: string;
  readonly runId: string;
  readonly expectedVersion: number;
  readonly resultDigest: string;
  readonly observation: TargetObservation;
  readonly validatedTriage: ValidatedIssueAnalysis;
  readonly plan: IssueAnalysisCommentPlan;
  readonly publicationId: string;
  readonly outboxId: string;
  readonly atMs: number;
}

export interface ReviewPassRejection {
  readonly runId: string;
  readonly attemptId: string;
  readonly passNumber: number;
  readonly reasonCode: string;
  readonly detail: { readonly [key: string]: JsonValue };
  readonly recordedAtMs: number;
}

export interface PriorSubjectFinding {
  readonly fingerprint: string;
  readonly category: ReviewFindingV5["category"];
  readonly title: string;
  readonly location: ReducedFindingLocation;
  readonly claim: string;
  readonly remoteCommentId: string | null;
  readonly priorRunId: string;
  readonly priorHeadSha: string;
}

export interface PriorSubjectPoint {
  readonly category: ReviewFindingV5["category"];
  readonly location: ReducedFindingLocation;
}

export interface PriorSubjectFindings {
  readonly priorHeadSha: string | null;
  readonly findings: readonly PriorSubjectFinding[];
  readonly seenPoints: readonly PriorSubjectPoint[];
}

export interface ReviewFeedbackTarget {
  readonly runId: string;
  readonly remoteCommentId: string;
  readonly normalizedFingerprint: string;
  readonly category: ReviewFindingV5["category"];
  readonly locationJson: string;
  readonly claim: string;
}

export type RunStatusIdentity =
  | { readonly kind: "subject" }
  | { readonly kind: "command"; readonly deliveryId: string };

export interface RunStatusCommentRecord {
  readonly installationId: string;
  readonly repositoryId: string;
  readonly subjectType: "pull_request" | "issue";
  readonly subjectNumber: number;
  readonly identity: RunStatusIdentity;
  readonly runId: string;
  // Retained only in legacy status rows whose writer no longer produces 'resolved'.
  readonly state: "planned" | "active" | "resolved" | "publish_failed";
  readonly outcome: "completed" | "reused" | "rejected" | "cancelled" | "superseded" | "failed";
  readonly body: string | null;
  readonly bodyDigest: string;
  readonly githubCommentId: string | null;
  readonly mutationAttempts: number;
  readonly failureReason: string;
  readonly usageStatus: "not_started" | "measured" | "unavailable" | "unavailable_after_cancel";
  readonly leaseOwner: string | null;
  readonly leaseToken: string | null;
  readonly leaseExpiresAtMs: number | null;
  readonly retryAtMs: number | null;
  readonly lastErrorCode: string | null;
}

export interface RunTargetAuthorityRecord {
  readonly installationId: string;
  readonly repositoryId: string;
  readonly subjectType: "pull_request" | "issue";
  readonly subjectNumber: number;
  readonly baseSha: string;
  readonly headSha: string | null;
  readonly mergeBaseSha: string | null;
  readonly policyHash: string;
  readonly configurationHash: string;
  readonly targetRevisionDigest: string | null;
}

export interface ClaimPublicationOutbox {
  readonly leaseOwner: string;
  readonly leaseExpiresAtMs: number;
  readonly atMs: number;
  readonly workflow?: "pull_request_review" | "issue_triage";
  readonly runId?: string;
}

export interface BeginPublicationOutboxAttempt {
  readonly outboxId: string;
  readonly leaseOwner: string;
  readonly leaseToken: string;
  readonly expectedAttemptCount: number;
  readonly atMs: number;
}

export interface ClaimedPublicationOutbox {
  readonly outboxId: string;
  readonly leaseToken: string;
  readonly leaseExpiresAtMs: number;
  readonly publicationId: string;
  readonly runId: string;
  readonly kind: "review" | "check_run" | "issue_comment";
  readonly reviewEvent: "COMMENT" | "APPROVE" | "REQUEST_CHANGES" | null;
  readonly operation: "create" | "update";
  readonly installationId: string;
  readonly repositoryId: string;
  readonly subjectNumber: number;
  readonly baseSha: string;
  readonly headSha: string;
  readonly mergeBaseSha: string | null;
  readonly policyHash: string;
  readonly configurationHash: string;
  readonly targetRevisionDigest: string | null;
  readonly payload: JsonObject;
  readonly payloadDigest: string;
  readonly idempotencyKey: string;
  readonly predecessorRemoteId: string | null;
  readonly predecessorReviewEvent: "COMMENT" | "APPROVE" | "REQUEST_CHANGES" | null;
  readonly activeSibling: {
    readonly publicationId: string;
    readonly kind: "review" | "check_run" | "issue_comment";
    readonly remoteArtifactId: string;
  } | null;
  readonly attemptCount: number;
  readonly authorityFailureCount: number;
  readonly recoveryOnly: boolean;
  readonly maxAttempts: number;
  readonly maxRetryBackoffMs: number;
}

export interface CompletePublicationOutbox {
  readonly outboxId: string;
  readonly leaseOwner: string;
  readonly leaseToken: string;
  readonly remoteArtifactId: string;
  readonly inlineArtifacts?: readonly {
    readonly findingId: string;
    readonly remoteCommentId: string;
  }[];
  readonly completionEventId: string;
  readonly observation: PublicationAuthorityObservation;
  readonly recoveryOnly?: boolean;
  readonly siblingLeaseExpiresAtMs?: number;
  readonly atMs: number;
}

export interface RetryPublicationOutbox {
  readonly outboxId: string;
  readonly leaseOwner: string;
  readonly leaseToken: string;
  readonly errorCode: string;
  readonly releaseUnmutatedAttempt: boolean;
  readonly availableAtMs: number;
  readonly atMs: number;
}

export interface RejectPublicationOutbox {
  readonly outboxId: string;
  readonly leaseOwner: string;
  readonly leaseToken: string;
  readonly eventId: string;
  readonly reasonCode:
    | "stale_head"
    | "stale_base"
    | "stale_policy"
    | "stale_revision"
    | "stale_discussion"
    | "target_ineligible";
  readonly observation: PublicationAuthorityObservation;
  readonly atMs: number;
}

export interface FailPublicationOutbox {
  readonly outboxId: string;
  readonly leaseOwner: string;
  readonly leaseToken: string;
  readonly eventId: string;
  readonly errorCode: string;
  // null means the observation itself failed: a precheck failure before the mutation.
  readonly observation: PublicationAuthorityObservation | null;
  readonly recoveryOnly?: boolean;
  readonly compensatedSiblingPublicationId: string | null;
  readonly atMs: number;
}

export interface DegradePublicationAuthorityUnavailable {
  readonly outboxId: string;
  readonly leaseOwner: string;
  readonly leaseToken: string;
  readonly eventId: string;
  readonly errorCode: string;
  readonly atMs: number;
}

export interface ClaimAttempt {
  readonly preparingEventId: string;
  readonly runningEventId: string;
  readonly attemptId: string;
  readonly runId: string;
  readonly attemptNumber: number;
  readonly expectedVersion: number;
  readonly observation: TargetObservation;
  readonly startedAtMs: number;
}

export interface ClaimRetryAttempt {
  readonly attemptId: string;
  readonly runId: string;
  readonly attemptNumber: number;
  readonly expectedVersion: number;
  readonly leaseOwner: string;
  readonly leaseExpiresAtMs: number;
  readonly observation: TargetObservation;
  readonly startedAtMs: number;
}

export interface ClaimedAttempt {
  readonly input: InferenceRun;
  readonly runVersion: number;
  readonly maxAttempts: number;
  readonly maxRetryBackoffMs: number;
}

export interface CompleteAttempt {
  readonly eventId: string;
  readonly attemptId: string;
  readonly runId: string;
  readonly expectedVersion: number;
  readonly observation: TargetObservation;
  readonly resultDigest: string;
  readonly finishedAtMs: number;
}

export interface ReserveModelInvocation {
  readonly id: string;
  readonly runId: string | null;
  readonly installationId: string;
  readonly repositoryId: string;
  readonly workflow: EngineWorkflow;
  readonly outputContractVersion?: string;
  readonly subjectType?: "issue" | "pull_request";
  readonly subjectNumber?: number;
  readonly configurationHash?: string;
  readonly routingMode?: "fixed" | "weighted";
  readonly routingWeights?: { readonly codex: number; readonly claude: number };
  readonly provider?: "codex" | "claude";
  readonly model?: string;
  readonly effort?: EngineEffort;
  readonly invocationRole?: "primary" | "fallback";
  readonly primaryInvocationId?: string;
  readonly fallbackReason?: string;
  readonly attemptId?: string;
  readonly promptChars?: number;
  readonly stablePrefixChars?: number;
  readonly reviewInput?: {
    readonly version: "review-analysis-input.v1";
    readonly contextManifest: JsonValue;
    readonly contextManifestDigest: string;
    readonly inventory: readonly JsonValue[];
    readonly inventoryDigest: string;
    readonly changedCount: number;
    readonly diffDigest: string;
    readonly requestPromptDigest: string;
  };
  readonly quotaVisibility: "readable" | "unreadable" | "not_applicable";
  readonly windowMs: number;
  readonly instanceWindowMs?: number;
  readonly repositoryLimit: number | "unlimited";
  readonly instanceLimit: number | "unlimited";
  readonly executionStartedAtMs?: number | null;
  readonly atMs: number;
}

export type ReserveModelInvocationResult =
  | { readonly admitted: true }
  | {
      readonly admitted: false;
      readonly reason: "repository_quota_exhausted" | "instance_quota_exhausted";
    };

export interface GetOrCreateProviderAssignment {
  readonly installationId: string;
  readonly repositoryId: string;
  readonly workflow: EngineWorkflow;
  readonly subjectType: "issue" | "pull_request";
  readonly subjectNumber: number;
  readonly routingMode: "fixed" | "weighted";
  readonly proposedProvider: "codex" | "claude";
  readonly configurationHash: string;
  readonly routingWeights: { readonly codex: number; readonly claude: number };
  readonly rebindWhenUnavailable: boolean;
  readonly eligibleProviders: readonly ("codex" | "claude")[];
  readonly atMs: number;
}

export interface ClaimRunFallbackProvider {
  readonly runId: string;
  readonly provider: "codex" | "claude";
  readonly atMs: number;
}

export interface CancelQueuedRetry {
  readonly eventId: string;
  readonly attemptId: string;
  readonly runId: string;
  readonly expectedVersion: number;
  readonly observation: TargetObservation;
  readonly reasonCode: "shutdown" | "operator_cancelled";
  readonly finishedAtMs: number;
}

type AttemptFailureCode = EngineFailureCode | "coordinator_error";

export interface FailAttempt {
  readonly eventId: string;
  readonly attemptId: string;
  readonly runId: string;
  readonly expectedVersion: number;
  readonly observation: TargetObservation;
  readonly failureClass: "engine" | "storage";
  readonly terminalState: "degraded" | "failed" | "cancelled";
  readonly reasonCode:
    | DegradedEngineFailureCode
    | "inference_failed"
    | "invalid_model_output"
    | "result_persistence_failed"
    | "execution_cancelled";
  readonly engineFailureCode?: AttemptFailureCode;
  readonly operatorDiagnostic?: string;
  readonly providerRetryAfterMs?: number;
  readonly measuredUsage?: {
    readonly weightedTokens: number;
    readonly toolCalls: number;
    readonly costMicrounits: number;
    readonly cacheWriteInputTokens?: number;
    readonly cacheReadInputTokens?: number;
  };
  readonly finishedAtMs: number;
}

export interface TransitionRun {
  readonly eventId: string;
  readonly runId: string;
  readonly expectedState: RunState;
  readonly expectedVersion: number;
  readonly to: RunState;
  readonly reasonCode?: RunReasonCode;
  readonly retryAfterMs?: number;
  readonly validationFailure?: ReviewValidationFailure;
  readonly observation: TargetObservation;
  readonly atMs: number;
}

export interface ScheduleRunRetry {
  readonly eventId: string;
  readonly runId: string;
  readonly expectedVersion: number;
  readonly observation: TargetObservation;
  readonly attemptId: string;
  readonly nextAttemptId: string;
  readonly reasonCode: "transient_provider" | "transient_capacity" | "rate_limited";
  readonly engineFailureCode?: AttemptFailureCode;
  readonly operatorDiagnostic?: string;
  readonly providerRetryAfterMs?: number;
  readonly measuredUsage?: {
    readonly weightedTokens: number;
    readonly toolCalls: number;
    readonly costMicrounits: number;
    readonly cacheWriteInputTokens?: number;
    readonly cacheReadInputTokens?: number;
  };
  readonly retryAtMs: number;
  readonly atMs: number;
}

interface AdmittedRun {
  readonly id: string;
  readonly workflow: "pull_request_review" | "issue_triage";
  readonly baseSha: string;
  readonly headSha: string | null;
  readonly mergeBaseSha: string | null;
  readonly policyHash: string;
  readonly configurationHash: string;
  readonly idempotencyKey: string;
  readonly budgets: JsonObject;
  readonly maxAttempts: number;
  readonly maxRetryBackoffMs: number;
  readonly contextManifestDigest: string | null;
  readonly targetRevisionDigest?: string | null;
  readonly effectiveOutputLanguage?: "en" | "ru";
  readonly duplicateEvidence?: readonly DuplicateEvidence[];
  readonly duplicateEvidenceRetrievedAtMs?: number;
  readonly availableAtMs: number;
  readonly createdAtMs: number;
}

export const issueSemanticActions = ["opened", "edited", "reopened", "closed"] as const;

export interface RecordDelivery {
  readonly id: string;
  readonly githubDeliveryId: string;
  readonly installationId: string;
  readonly repositoryId: string;
  readonly eventName:
    | "pull_request"
    | "issues"
    | "issue_comment"
    | "sub_issues"
    | "issue_dependencies";
  readonly action: string;
  readonly subjectNumber: number;
  readonly subjectType?: "issue" | "pull_request";
  readonly actorId?: string;
  readonly actorLogin?: string;
  readonly payload: JsonObject;
  readonly payloadDigest: string;
  readonly receivedAtMs: number;
}

export type RecordDeliveryResult =
  | { readonly disposition: "pending" }
  | { readonly disposition: "duplicate"; readonly duplicateOfDeliveryId: string };

export interface PendingReviewDelivery {
  readonly id: string;
  readonly githubDeliveryId: string;
  readonly installationId: string;
  readonly repositoryId: string;
  readonly eventName: RecordDelivery["eventName"];
  readonly action: string;
  readonly subjectNumber: number;
  readonly payload: JsonObject;
  readonly payloadDigest: string;
  readonly receivedAtMs: number;
}

export type PendingIssueDelivery = PendingReviewDelivery;

export interface PendingCommandDelivery extends PendingReviewDelivery {
  readonly actorId: string;
  readonly actorLogin: string;
  readonly subjectType: "issue" | "pull_request";
  readonly route: "review" | "triage";
  readonly authorization: "pending" | "allowed";
}

export interface RecordCommandRoute {
  readonly id: string;
  readonly deliveryId: string;
  readonly installationId: string;
  readonly repositoryId: string;
  readonly subjectType: "issue" | "pull_request";
  readonly subjectNumber: number;
  readonly commentId: string;
  readonly actorId: string;
  readonly actorLogin: string;
  readonly rawCommandDigest: string;
  readonly route: "review" | "triage" | "unrecognized";
  readonly createdAtMs: number;
}

export interface AuthorizeCommandRoute {
  readonly deliveryId: string;
  readonly authorization: "allowed" | "denied" | "not_applicable";
  readonly permission: string | null;
  readonly authorizedAtMs: number;
}

export interface UpsertAdmissionBatch {
  readonly proposedBatchId: string;
  readonly eventId: string;
  readonly deliveryIds: readonly string[];
  readonly selectedDeliveryId: string;
  readonly workflow: "pull_request_review" | "issue_triage";
  readonly debounceMs: number;
  readonly maxDebounceMs: number;
  readonly manualSettleMs: number;
  readonly atMs: number;
}

export interface DurableAdmissionBatch {
  readonly id: string;
  readonly operation: "opened" | "extended";
  readonly selectedDeliveryId: string;
  readonly triggerKind: "automatic" | "manual";
  readonly firstReceiptAtMs: number;
  readonly latestReceiptAtMs: number;
  readonly quietDeadlineAtMs: number;
  readonly hardDeadlineAtMs: number;
  readonly size: number;
}

export interface RunStateSnapshot {
  readonly state: RunState;
  readonly reasonCode: string | null;
}

interface ActiveSubjectRun {
  readonly runId: string;
  readonly state: RunState;
  readonly createdAtMs: number;
  readonly stateVersion: number;
  readonly baseSha: string;
  readonly headSha: string | null;
  readonly targetRevisionDigest: string | null;
  readonly policyHash: string;
  readonly configurationHash: string;
  readonly duplicateEvidence: readonly DuplicateEvidence[] | null;
  readonly duplicateEvidenceRetrievedAtMs: number | null;
}

export interface AdmitSubjectBatch {
  readonly admissionBatchId?: string;
  readonly deliveryId: string;
  readonly coalescedDeliveryIds: readonly string[];
  readonly run: AdmittedRun;
  readonly debounceKey: string;
  readonly supersedeReason: "stale_head" | "stale_base" | "target_ineligible";
  readonly atMs: number;
}

export interface TerminateSubjectRuns {
  readonly installationId: string;
  readonly repositoryId: string;
  readonly subjectType: "issue" | "pull_request";
  readonly subjectNumber: number;
  readonly reason: "stale_head" | "stale_base" | "target_ineligible";
  readonly atMs: number;
}

export interface InterruptedRunRecovery {
  readonly runId: string;
  readonly installationId: string;
  readonly repositoryId: string;
  readonly workflow: "pull_request_review" | "issue_triage";
  readonly subjectType: "pull_request" | "issue";
  readonly subjectNumber: number;
  readonly commandDeliveryId: string | null;
  readonly reasonCode: string;
  readonly outcome: "failed" | "cancelled";
}

export type DecideDelivery =
  | {
      readonly deliveryId: string;
      readonly disposition: "ignored";
      readonly reasonCode: string;
      readonly policyHash?: string;
      readonly debounceKey?: string;
    }
  | {
      readonly deliveryId: string;
      readonly disposition: "duplicate";
      readonly duplicateOfDeliveryId: string;
      readonly policyHash?: string;
      readonly debounceKey?: string;
    }
  | {
      readonly deliveryId: string;
      readonly disposition: "coalesced";
      readonly survivingRunId: string;
      readonly policyHash: string;
      readonly debounceKey?: string;
    }
  | {
      readonly deliveryId: string;
      readonly disposition: "admitted";
      readonly run: AdmittedRun;
      readonly debounceKey?: string;
    };

export interface StoredIssueSpecification {
  readonly specificationId: string;
  readonly revision: number;
  readonly specificationDigest: string;
  readonly readiness: "ASSIGNMENT_READY" | "DECISION_REQUIRED";
  readonly state: "current" | "superseded" | "stale" | "rejected";
}

export interface CurrentIssueSpecification extends StoredIssueSpecification {
  readonly issueDigest: string;
  readonly baseSha: string;
  readonly instructionManifestDigest: string;
  readonly configurationHash: string;
  readonly policyHash: string;
  readonly payload: JsonObject;
}

export interface StoredIssueAnalysisResult {
  readonly deliveryId: string;
  readonly runId: string;
  readonly installationId: string;
  readonly repositoryId: string;
  readonly issueNumber: number;
  readonly baseSha: string;
  readonly targetRevisionDigest: string | null;
  readonly policyHash: string | null;
  readonly configurationHash: string | null;
  readonly disposition:
    | "ready_for_specification"
    | "needs_clarification"
    | "needs_human"
    | "needs_decomposition"
    | "duplicate"
    | "no_action";
  readonly specificationRequired: boolean;
  readonly duplicateEvidence: readonly DuplicateEvidence[] | null;
  readonly duplicateEvidenceRetrievedAtMs: number | null;
  readonly projectSizeResult: ProjectSizeResult | null;
  readonly payload: JsonObject;
  readonly body: string;
  readonly bodyDigest: string;
  readonly responseDigest: string | null;
  readonly invocationId: string | null;
  readonly weightedTokens: number;
  readonly toolCalls: number | null;
}

export class TransitionConflictError extends Error {
  constructor(runId: string) {
    super(`run ${runId} transition conflicts with durable state`);
    this.name = "TransitionConflictError";
  }
}

export interface CoordinatorRepository {
  saveIssueAnalysisResult(input: {
    readonly id: string;
    readonly deliveryId: string;
    readonly runId: string;
    readonly installationId: string;
    readonly repositoryId: string;
    readonly issueNumber: number;
    readonly baseSha: string;
    readonly targetRevisionDigest: string;
    readonly policyHash: string;
    readonly configurationHash: string;
    readonly disposition: StoredIssueAnalysisResult["disposition"];
    readonly specificationRequired: boolean;
    readonly duplicateEvidence: readonly DuplicateEvidence[];
    readonly duplicateEvidenceRetrievedAtMs: number;
    readonly projectSizeResult?: ProjectSizeResult;
    readonly payload: JsonObject;
    readonly body: string;
    readonly bodyDigest: string;
    readonly responseDigest: string;
    readonly invocationId: string;
    readonly weightedTokens: number;
    readonly toolCalls: number;
    readonly atMs: number;
  }): void;
  getIssueAnalysisResultByDelivery(deliveryId: string): StoredIssueAnalysisResult | null;
  issueRevisionRequiresSpecification(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly issueNumber: number;
    readonly targetRevisionDigest: string;
  }): boolean;
  getCurrentIssueAnalysisDisposition(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly issueNumber: number;
  }): StoredIssueAnalysisResult["disposition"] | null;
  getCurrentIssueSpecification(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly issueNumber: number;
  }): CurrentIssueSpecification | null;
  getLatestIssueSpecification(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly issueNumber: number;
  }): CurrentIssueSpecification | null;
  staleIssueSpecification(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly issueNumber: number;
    readonly specificationId: string;
    readonly eventId: string;
    readonly reasonCode: string;
    readonly atMs: number;
  }): boolean;
  activatePublishedIssueRevision(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly issueNumber: number;
    readonly targetRevisionDigest: string;
    readonly remoteArtifactId: string;
    readonly atMs: number;
  }): boolean;
  saveIssueSpecification(input: {
    readonly specificationId: string;
    readonly eventId: string;
    readonly outboxId: string;
    readonly installationId: string;
    readonly repositoryId: string;
    readonly issueNumber: number;
    readonly revision: number;
    readonly specificationDigest: string;
    readonly issueDigest: string;
    readonly baseSha: string;
    readonly instructionManifestDigest: string;
    readonly configurationHash: string;
    readonly policyHash: string;
    readonly readiness: StoredIssueSpecification["readiness"];
    readonly payload: JsonObject;
    readonly body: string;
    readonly bodyDigest: string;
    readonly githubCommentId: string;
    readonly atMs: number;
    readonly runPublication?: {
      readonly runId: string;
      readonly expectedVersion: number;
      readonly resultDigest: string;
      readonly observation: TargetObservation;
      readonly eventId: string;
    };
  }): StoredIssueSpecification;
  recordDelivery(command: RecordDelivery, commandRoute?: RecordCommandRoute): RecordDeliveryResult;
  listPendingReviewDeliveries(
    limit: number,
    order?: "newest" | "oldest",
  ): readonly PendingReviewDelivery[];
  listPendingReviewSubjectDeliveries(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly subjectNumber: number;
  }): readonly PendingReviewDelivery[];
  listPendingIssueDeliveries(
    limit: number,
    order?: "newest" | "oldest",
  ): readonly PendingIssueDelivery[];
  listRecoverableIssueAnalysisDeliveries(): readonly (PendingIssueDelivery & {
    readonly admissionBatchId: string;
  })[];
  listPendingIssueSubjectDeliveries(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly subjectNumber: number;
  }): readonly PendingIssueDelivery[];
  listPendingCommandDeliveries(limit: number): readonly PendingCommandDelivery[];
  listReviewFeedbackTargets(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly subjectNumber: number;
  }): readonly ReviewFeedbackTarget[];
  getRunInvocationUsage(runId: string): {
    readonly status: "not_started" | "measured" | "unavailable" | "unavailable_after_cancel";
    readonly weightedTokens: number | null;
    readonly incomplete: boolean;
  };
  getRunTargetAuthority(runId: string): RunTargetAuthorityRecord | null;
  getRunState(runId: string): RunStateSnapshot | null;
  recordQuotaObservation(input: {
    readonly id: string;
    readonly invocationId: string;
    readonly runId: string;
    readonly installationId: string;
    readonly repositoryId: string;
    readonly workflow: EngineWorkflow;
    readonly provider?: "codex" | "claude";
    readonly phase?: "before" | "after";
    readonly visibility: "readable" | "unreadable" | "not_applicable";
    readonly usedPercent: number | null;
    readonly resetsAtMs: number | null;
    readonly limitReached: boolean | null;
    readonly reasonCode: string | null;
    readonly observedAtMs: number;
  }): void;
  getRunStatusComment(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly subjectType: "pull_request" | "issue";
    readonly subjectNumber: number;
    readonly identity: RunStatusIdentity;
  }): RunStatusCommentRecord | null;
  claimRunStatusCommentRecovery(input: {
    readonly leaseOwner: string;
    readonly leaseExpiresAtMs: number;
    readonly atMs: number;
  }): RunStatusCommentRecord | null;
  planRunStatusComment(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly subjectType: "pull_request" | "issue";
    readonly subjectNumber: number;
    readonly identity: RunStatusIdentity;
    readonly runId: string;
    readonly failureReason: string;
    readonly outcome?: RunStatusCommentRecord["outcome"];
    readonly body?: string;
    readonly usageStatus: "not_started" | "measured" | "unavailable" | "unavailable_after_cancel";
    readonly bodyDigest: string;
    readonly leaseOwner: string;
    readonly leaseToken: string;
    readonly leaseExpiresAtMs: number;
    readonly atMs: number;
  }): RunStatusCommentRecord;
  completeRunStatusComment(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly subjectType: "pull_request" | "issue";
    readonly subjectNumber: number;
    readonly identity: RunStatusIdentity;
    readonly runId: string;
    readonly bodyDigest: string;
    readonly githubCommentId: string;
    readonly leaseOwner: string;
    readonly leaseToken: string;
    readonly atMs: number;
  }): void;
  failRunStatusComment(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly subjectType: "pull_request" | "issue";
    readonly subjectNumber: number;
    readonly identity: RunStatusIdentity;
    readonly runId: string;
    readonly bodyDigest: string;
    readonly errorCode: string;
    readonly retryAtMs: number | null;
    readonly leaseOwner: string;
    readonly leaseToken: string;
    readonly atMs: number;
  }): void;
  extendRunStatusCommentLease(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly subjectType: "pull_request" | "issue";
    readonly subjectNumber: number;
    readonly identity: RunStatusIdentity;
    readonly runId: string;
    readonly leaseOwner: string;
    readonly leaseToken: string;
    readonly leaseExpiresAtMs: number;
    readonly atMs: number;
  }): boolean;
  authorizeCommandRoute(command: AuthorizeCommandRoute): void;
  upsertAdmissionBatch(command: UpsertAdmissionBatch): DurableAdmissionBatch;
  countRunModelInvocations(runId: string): number;
  recordReviewPassRejections(rows: readonly ReviewPassRejection[]): void;
  recordAdmissionEvent(input: {
    readonly id: string;
    readonly batchId: string;
    readonly deliveryId: string;
    readonly runId?: string;
    readonly installationId: string;
    readonly repositoryId: string;
    readonly workflow: "pull_request_review" | "issue_triage";
    readonly subjectType: "pull_request" | "issue";
    readonly subjectNumber: number;
    readonly event: string;
    readonly action: string;
    readonly phase?: string;
    readonly reasonCode?: string;
    readonly durationMs?: number;
    readonly itemCount?: number;
    readonly occurredAtMs: number;
  }): void;
  /**
   * The subject's most recent run in any state, including terminal ones: the orphan criterion
   * compares age, and a failed successor is still a real successor with its own report.
   */
  latestSubjectRun(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly subjectType: "issue" | "pull_request";
    readonly subjectNumber: number;
  }): { readonly runId: string; readonly createdAtMs: number } | null;
  getActiveSubjectRun(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly subjectType: "issue" | "pull_request";
    readonly subjectNumber: number;
    readonly runId?: string;
  }): ActiveSubjectRun | null;
  joinManualDelivery(input: {
    readonly deliveryId: string;
    readonly runId: string;
    readonly eventId: string;
    readonly atMs: number;
  }): void;
  terminalizeAdmissionBatch(input: {
    readonly batchId: string;
    readonly eventId: string;
    readonly reasonCode: string;
    readonly atMs: number;
  }): void;
  failOpenAdmissionBatch(input: {
    readonly batchId: string;
    readonly eventId: string;
    readonly reasonCode: string;
    readonly atMs: number;
  }): boolean;
  failAdmissionBatchAndPlanRunStatusComment(input: {
    readonly batch: {
      readonly batchId: string;
      readonly eventId: string;
      readonly reasonCode: string;
      readonly atMs: number;
    };
    readonly status: {
      readonly installationId: string;
      readonly repositoryId: string;
      readonly subjectType: "pull_request" | "issue";
      readonly subjectNumber: number;
      readonly runId: string;
      readonly failureReason: string;
      readonly usageStatus: "not_started" | "measured" | "unavailable" | "unavailable_after_cancel";
      readonly bodyDigest: string;
      readonly leaseOwner: string;
      readonly leaseToken: string;
      readonly leaseExpiresAtMs: number;
      readonly atMs: number;
    };
  }): RunStatusCommentRecord;
  reconcileOrphanModelInvocations(atMs: number): number;
  reconcileInterruptedModelRuns(
    atMs: number,
    planStatus?: (
      run: InterruptedRunRecovery,
      atMs: number,
    ) => Parameters<CoordinatorRepository["planRunStatusComment"]>[0],
  ): readonly InterruptedRunRecovery[];
  admitSubjectBatch(command: AdmitSubjectBatch): readonly string[];
  terminateSubjectRuns(
    command: TerminateSubjectRuns,
    planStatus?: (
      run: InterruptedRunRecovery,
      atMs: number,
    ) => Parameters<CoordinatorRepository["planRunStatusComment"]>[0] | null,
  ): readonly string[];
  reclaimInterruptedMutationLeases(atMs: number): {
    readonly publicationOutbox: number;
    readonly runStatusComments: number;
  };
  hasLeasedSubjectPublication(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly subjectType: "issue" | "pull_request";
    readonly subjectNumber: number;
  }): boolean;
  countPublishedReviewRuns(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly subjectNumber: number;
    readonly excludingRunId: string;
  }): number;
  listPriorSubjectFindings(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly subjectNumber: number;
    readonly excludingRunId: string;
  }): PriorSubjectFindings;
  getCanonicalReviewForRevision(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly subjectNumber: number;
    readonly baseSha: string;
    readonly headSha: string;
    readonly mergeBaseSha: string;
    readonly policyHash: string;
    readonly configurationHash: string;
  }): {
    readonly runId: string;
    readonly githubArtifactId: string;
    readonly createdAtMs: number;
  } | null;
  getReviewSnapshot(runId: string): StoredReviewSnapshot | null;
  getReviewDiscussion(runId: string): readonly ReviewDiscussionEntry[] | null;
  hasReviewDiscussion(sourceRunId: string, discussionDigest: string): boolean;
  recordReviewDiscussion(
    runId: string,
    sourceRunId: string | null,
    entries: readonly ReviewDiscussionEntry[],
  ): void;
  getPriorSubjectState(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly subjectType: "issue" | "pull_request";
    readonly subjectNumber: number;
  }): JsonObject | null;
  claimInitialAttempt(command: ClaimAttempt): ClaimedAttempt;
  claimRetryAttempt(command: ClaimRetryAttempt): ClaimedAttempt;
  assertDurableInferenceState(input: {
    readonly runId: string;
    readonly invocationId?: string;
  }): void;
  completeAttempt(command: CompleteAttempt): void;
  getOrCreateProviderAssignment(command: GetOrCreateProviderAssignment): "codex" | "claude";
  claimRunFallbackProvider(command: ClaimRunFallbackProvider): boolean;
  reserveModelInvocation(command: ReserveModelInvocation): ReserveModelInvocationResult;
  appendModelInvocationToolEvent(event: AgenticToolEventV1): void;
  completeModelInvocation(command: {
    readonly id: string;
    readonly usage: JsonObject;
    readonly responseDigest: string;
    readonly toolTraceDigest?: string;
    readonly toolTrace?: readonly unknown[];
    readonly analysisCondition?: "complete" | "budget_exhausted";
    readonly providerPromptDigest?: string;
    readonly acceptedOutput?: JsonObject;
    readonly atMs: number;
  }): void;
  getAcceptedIssueAnalysisOutput(runId: string): {
    readonly invocationId: string;
    readonly responseDigest: string;
    readonly usage: JsonObject;
    readonly payload: JsonObject;
    readonly toolTrace: readonly JsonValue[];
  } | null;
  failModelInvocation(command: {
    readonly id: string;
    readonly failureCode: string;
    readonly cancelled: boolean;
    readonly usage?: JsonObject;
    readonly atMs: number;
  }): void;
  failAttempt(command: FailAttempt): void;
  cancelQueuedRetry(command: CancelQueuedRetry): void;
  transitionRun(command: TransitionRun): number;
  scheduleRunRetry(command: ScheduleRunRetry): number;
  terminalizeCommandAndPlanRunStatusComment(input: {
    readonly reject?: RejectPublicationOutbox;
    readonly batch?: Parameters<CoordinatorRepository["terminalizeAdmissionBatch"]>[0];
    readonly deliveries: readonly DecideDelivery[];
    readonly status: Parameters<CoordinatorRepository["planRunStatusComment"]>[0];
  }): RunStatusCommentRecord;
  joinManualDeliveryAndPlanRunStatusComment(input: {
    readonly join: Parameters<CoordinatorRepository["joinManualDelivery"]>[0];
    readonly status: Parameters<CoordinatorRepository["planRunStatusComment"]>[0];
  }): RunStatusCommentRecord;
  decideDelivery(command: DecideDelivery): void;
  commitReviewPublication(command: CommitReviewPublication): number;
  commitIssueTriagePublication(command: CommitIssueTriagePublication): number;
  claimPublicationOutbox(command: ClaimPublicationOutbox): ClaimedPublicationOutbox | null;
  getNextPublicationOutboxWakeAt(input: {
    readonly workflow: "pull_request_review" | "issue_triage";
    readonly afterMs: number;
    readonly runId?: string;
  }): number | null;
  beginPublicationOutboxAttempt(command: BeginPublicationOutboxAttempt): ClaimedPublicationOutbox;
  completePublicationOutbox(command: CompletePublicationOutbox): ClaimedPublicationOutbox | null;
  retryPublicationOutbox(command: RetryPublicationOutbox): void;
  rejectPublicationOutbox(command: RejectPublicationOutbox): void;
  failPublicationOutbox(command: FailPublicationOutbox): void;
  degradePublicationAuthorityUnavailable(command: DegradePublicationAuthorityUnavailable): void;
  close(): Promise<void>;
}
