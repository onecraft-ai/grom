import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import Database from "better-sqlite3";
import {
  type AgenticToolEventV1,
  digestJson,
  isRegisteredAgenticTool,
  type JsonValue,
} from "../engines/contract.js";
import { type DuplicateEvidence, isDuplicateEvidenceList } from "../duplicate-evidence.js";
import {
  findingScopeKey,
  normalizedFindingFingerprint,
  parseReducedFindingLocation,
} from "../finding-fingerprint.js";
import { isIssueAnalysisCommentPlan, isValidatedIssueAnalysis } from "../issue-analysis.js";
import type { ProjectSizeResult } from "../project-size.js";
import {
  assignReviewFindingIds,
  evidenceIdentityKey,
  isReviewDecisionForValidatedReview,
  observationUniquenessKey,
} from "../review-policy.js";
import { isTrustedReviewPublicationPlan } from "../review-renderer.js";
import { isReviewValidationStage } from "../review-validation.js";
import {
  reviewDiscussionDigest,
  type ReviewDiscussionEntry,
  type StoredReviewSnapshot,
} from "../review-reconsideration.js";
import { planRunRetry, planRunTransition } from "../state-machines.js";
import { applyMigrations } from "./migrations.js";
import type {
  AdmitSubjectBatch,
  AuthorizeCommandRoute,
  BeginPublicationOutboxAttempt,
  CancelQueuedRetry,
  ClaimAttempt,
  ClaimedAttempt,
  ClaimedPublicationOutbox,
  ClaimPublicationOutbox,
  ClaimRetryAttempt,
  ClaimRunFallbackProvider,
  CommitIssueTriagePublication,
  CommitReviewPublication,
  CompleteAttempt,
  CompletePublicationOutbox,
  CoordinatorRepository,
  CurrentIssueSpecification,
  DecideDelivery,
  DegradePublicationAuthorityUnavailable,
  DurableAdmissionBatch,
  FailAttempt,
  FailPublicationOutbox,
  GetOrCreateProviderAssignment,
  InferenceRun,
  InterruptedRunRecovery,
  JsonObject,
  PendingCommandDelivery,
  PendingIssueDelivery,
  PendingReviewDelivery,
  PriorSubjectFinding,
  PriorSubjectFindings,
  PriorSubjectPoint,
  PublicationAuthorityObservation,
  RecordCommandRoute,
  RecordDelivery,
  RecordDeliveryResult,
  RejectPublicationOutbox,
  ReserveModelInvocation,
  ReserveModelInvocationResult,
  RetryPublicationOutbox,
  ReviewFeedbackTarget,
  ReviewPassRejection,
  RunStatusCommentRecord,
  RunStatusIdentity,
  RunStateSnapshot,
  RunTargetAuthorityRecord,
  ScheduleRunRetry,
  StoredIssueAnalysisResult,
  StoredIssueSpecification,
  TargetObservation,
  TerminateSubjectRuns,
  TransitionRun,
  UpsertAdmissionBatch,
} from "./repository.js";
import { issueSemanticActions, TransitionConflictError } from "./repository.js";

const issueSemanticActionPlaceholders = issueSemanticActions.map(() => "?").join(", ");

// The subject's runs whose review the PR reader actually saw: the publication reached GitHub.
// Only an assessed finding becomes a prior finding and occupies its area: quarantined and
// policy-citation-withdrawn findings are merely visible.
const judgedFindingSql = `AND finding.normalized_fingerprint IS NOT NULL
            AND finding.evidence_status IN ('verified', 'unverified')`;

const publishedSubjectRunsSql = `SELECT run.id FROM runs AS run
  JOIN publications AS publication ON publication.run_id = run.id
    AND publication.kind = 'review' AND publication.github_artifact_id IS NOT NULL
    AND publication.state IN ('active', 'superseded', 'dismissed')
  WHERE run.installation_id = ? AND run.repository_id = ?
    AND run.subject_number = ? AND run.subject_type = 'pull_request'
    AND run.workflow = 'pull_request_review' AND run.id <> ?`;

function publishedSubjectRunsArgs(input: {
  readonly installationId: string;
  readonly repositoryId: string;
  readonly subjectNumber: number;
  readonly excludingRunId: string;
}): readonly [string, string, number, string] {
  return [input.installationId, input.repositoryId, input.subjectNumber, input.excludingRunId];
}

function measuredUsageVersion(usage: JsonObject): 1 | 2 {
  return usage.uncachedInputTokens === undefined &&
    usage.cacheReadInputTokens === undefined &&
    usage.cacheWriteInputTokens === undefined &&
    usage.outputTokens === undefined &&
    usage.reasoningTokens === undefined
    ? 1
    : 2;
}

function serializeReviewValidationFailure(
  failure: NonNullable<TransitionRun["validationFailure"]>,
): string {
  if (!isReviewValidationStage(failure.stage)) {
    throw new Error("review validation failure stage is invalid");
  }
  if (failure.issues.length < 1) {
    throw new Error("review validation failure issues must not be empty");
  }
  return JSON.stringify(failure.issues);
}

interface InferenceRunRow {
  readonly workflow: "pull_request_review" | "issue_triage";
  readonly runId: string;
  readonly installationId: string;
  readonly repositoryId: string;
  readonly subjectNumber: number;
  readonly baseSha: string;
  readonly headSha: string | null;
  readonly mergeBaseSha: string | null;
  readonly policyHash: string;
  readonly configurationHash: string;
  readonly contextManifestDigest: string;
  readonly budgetsJson: string;
  readonly stateVersion: number;
  readonly availableAtMs: number;
  readonly maxAttempts: number;
  readonly maxRetryBackoffMs: number;
}

interface RunIdentityRow {
  readonly installationId: string;
  readonly repositoryId: string;
  readonly baseSha: string;
  readonly headSha: string | null;
  readonly mergeBaseSha: string | null;
  readonly policyHash: string;
  readonly maxAttempts: number;
  readonly maxRetryBackoffMs: number;
  readonly updatedAtMs: number;
}

interface PublicationRunRow extends RunIdentityRow {
  readonly subjectNumber: number;
  readonly configurationHash: string;
  readonly resultDigest: string;
  readonly stateVersion: number;
}

interface PublicationOutboxRow {
  readonly outboxId: string;
  readonly leaseToken: string;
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
  readonly payloadJson: string;
  readonly payloadDigest: string;
  readonly idempotencyKey: string;
  readonly predecessorRemoteId: string | null;
  readonly predecessorTargetRevisionDigest: string | null;
  readonly predecessorReviewEvent: "COMMENT" | "APPROVE" | "REQUEST_CHANGES" | null;
  readonly siblingPublicationId: string | null;
  readonly siblingKind: "review" | "check_run" | "issue_comment" | null;
  readonly siblingRemoteId: string | null;
  readonly attemptCount: number;
  readonly authorityFailureCount: number;
  readonly maxAttempts: number;
  readonly maxRetryBackoffMs: number;
  readonly stateVersion: number;
  readonly updatedAtMs: number;
  readonly leaseExpiresAtMs: number;
}

interface DeliveryIdentityRow {
  readonly installationId: string;
  readonly repositoryId: string;
  readonly subjectType: "issue" | "pull_request";
  readonly subjectNumber: number;
}

interface SurvivorRunRow {
  readonly policyHash: string;
}

type InterruptedRunIdentity = Omit<InterruptedRunRecovery, "commandDeliveryId" | "outcome"> & {
  readonly deliveryId: string;
  readonly deliveryEventName: string;
};

export interface WriterLock {
  readonly holder: Database.Database;
  readonly ownerToken: string;
}

export function canonicalDatabasePath(databasePath: string): string {
  const absolutePath = resolve(databasePath);
  const entry = lstatSync(absolutePath, { throwIfNoEntry: false });
  if (entry !== undefined) return realpathSync(absolutePath);
  return join(realpathSync(dirname(absolutePath)), basename(absolutePath));
}

export async function acquireWriterLock(databasePath: string): Promise<WriterLock> {
  const lockPath = `${databasePath}.writer.lock`;
  const ownerToken = randomUUID();
  const holder = new Database(lockPath);
  try {
    holder.pragma("busy_timeout = 0");
    holder.exec("BEGIN IMMEDIATE");
  } catch (error) {
    holder.close();
    const code = error instanceof Error ? (error as Error & { code?: string }).code : undefined;
    if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") {
      throw new Error(`${databasePath} already has a coordinator writer process`, {
        cause: error,
      });
    }
    throw error;
  }
  return { holder, ownerToken };
}

function assertWriterLock(lock: WriterLock): void {
  if (!lock.holder.open || !lock.holder.inTransaction) {
    throw new Error("coordinator writer lock is no longer held");
  }
}

async function releaseWriterLock(lock: WriterLock): Promise<void> {
  if (!lock.holder.open) return;
  if (lock.holder.inTransaction) lock.holder.exec("ROLLBACK");
  lock.holder.close();
}

function parseJsonObject(serialized: string): JsonObject {
  const value: unknown = JSON.parse(serialized);
  if (value === null || Array.isArray(value) || typeof value !== "object") {
    throw new Error("JSON value must be an object");
  }
  return value as JsonObject;
}

function parseDuplicateEvidence(serialized: string): readonly DuplicateEvidence[] {
  const value: unknown = JSON.parse(serialized);
  if (!isDuplicateEvidenceList(value)) {
    throw new Error("persisted duplicate evidence is invalid");
  }
  return deepFreeze(value);
}

function parseProjectSizeResult(serialized: string): ProjectSizeResult {
  const value = parseJsonObject(serialized);
  const status = value.status;
  if (
    status !== "applied" &&
    status !== "preserved" &&
    status !== "not_configured" &&
    status !== "invalid_option" &&
    status !== "unavailable"
  ) {
    throw new Error("persisted project Size result is invalid");
  }
  if (
    (value.option !== undefined &&
      (typeof value.option !== "string" || value.option.length === 0)) ||
    (value.currentValue !== undefined &&
      (typeof value.currentValue !== "string" || value.currentValue.length === 0))
  ) {
    throw new Error("persisted project Size result is invalid");
  }
  return Object.freeze({
    status,
    ...(typeof value.option === "string" ? { option: value.option } : {}),
    ...(typeof value.currentValue === "string" ? { currentValue: value.currentValue } : {}),
  });
}

function deepFreeze<T>(value: T, seen: WeakSet<object> = new WeakSet()): T {
  if (value !== null && typeof value === "object" && !seen.has(value)) {
    seen.add(value);
    for (const child of Object.values(value)) deepFreeze(child, seen);
    Object.freeze(value);
  }
  return value;
}

function requireOneChange(changes: number, message: string): void {
  if (changes !== 1) throw new Error(message);
}

class SqliteCoordinatorRepository implements CoordinatorRepository {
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
  }): void {
    this.#assertOwnership();
    if (
      digestJson(input.payload) !== input.responseDigest ||
      digestJson(input.body) !== input.bodyDigest ||
      input.payload.schema_version !== "issue-analysis.v1" ||
      input.payload.disposition !== input.disposition ||
      !isDuplicateEvidenceList(input.duplicateEvidence) ||
      !Number.isSafeInteger(input.duplicateEvidenceRetrievedAtMs) ||
      input.duplicateEvidenceRetrievedAtMs < 0 ||
      input.specificationRequired !==
        (input.disposition === "ready_for_specification" && input.duplicateEvidence.length === 0)
    ) {
      throw new Error("issue analysis result mismatch");
    }
    this.#database
      .prepare(
        `INSERT OR IGNORE INTO issue_analysis_results (
          id, delivery_id, run_id, installation_id, repository_id, issue_number,
          base_sha, target_revision_digest, policy_hash, configuration_hash,
          disposition, specification_required, duplicate_evidence_json,
          duplicate_evidence_retrieved_at_ms, project_size_result_json, payload_json, body,
          body_digest, response_digest, invocation_id, weighted_tokens, tool_calls, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.deliveryId,
        input.runId,
        input.installationId,
        input.repositoryId,
        input.issueNumber,
        input.baseSha,
        input.targetRevisionDigest,
        input.policyHash,
        input.configurationHash,
        input.disposition,
        input.specificationRequired ? 1 : 0,
        JSON.stringify(input.duplicateEvidence),
        input.duplicateEvidenceRetrievedAtMs,
        input.projectSizeResult === undefined ? null : JSON.stringify(input.projectSizeResult),
        JSON.stringify(input.payload),
        input.body,
        input.bodyDigest,
        input.responseDigest,
        input.invocationId,
        input.weightedTokens,
        input.toolCalls,
        input.atMs,
      );
    const persisted = this.#database
      .prepare(
        `SELECT delivery_id AS deliveryId, run_id AS runId,
          installation_id AS installationId, repository_id AS repositoryId,
          issue_number AS issueNumber, base_sha AS baseSha,
          target_revision_digest AS targetRevisionDigest, policy_hash AS policyHash,
          configuration_hash AS configurationHash, disposition,
          specification_required AS specificationRequired,
          duplicate_evidence_json AS duplicateEvidenceJson,
          duplicate_evidence_retrieved_at_ms AS duplicateEvidenceRetrievedAtMs,
          project_size_result_json AS projectSizeResultJson, payload_json AS payloadJson,
          body_digest AS bodyDigest, response_digest AS responseDigest,
          invocation_id AS invocationId, weighted_tokens AS weightedTokens,
          tool_calls AS toolCalls
        FROM issue_analysis_results WHERE id = ?`,
      )
      .get(input.id);
    if (
      !isDeepStrictEqual(persisted, {
        deliveryId: input.deliveryId,
        runId: input.runId,
        installationId: input.installationId,
        repositoryId: input.repositoryId,
        issueNumber: input.issueNumber,
        baseSha: input.baseSha,
        targetRevisionDigest: input.targetRevisionDigest,
        policyHash: input.policyHash,
        configurationHash: input.configurationHash,
        disposition: input.disposition,
        specificationRequired: input.specificationRequired ? 1 : 0,
        duplicateEvidenceJson: JSON.stringify(input.duplicateEvidence),
        duplicateEvidenceRetrievedAtMs: input.duplicateEvidenceRetrievedAtMs,
        projectSizeResultJson:
          input.projectSizeResult === undefined ? null : JSON.stringify(input.projectSizeResult),
        payloadJson: JSON.stringify(input.payload),
        bodyDigest: input.bodyDigest,
        responseDigest: input.responseDigest,
        invocationId: input.invocationId,
        weightedTokens: input.weightedTokens,
        toolCalls: input.toolCalls,
      })
    ) {
      throw new Error("issue analysis result idempotency conflict");
    }
  }

  issueRevisionRequiresSpecification(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly issueNumber: number;
    readonly targetRevisionDigest: string;
  }): boolean {
    this.#assertOwnership();
    return (
      this.#database
        .prepare(
          `SELECT 1 FROM issue_analysis_results
          WHERE installation_id = ? AND repository_id = ? AND issue_number = ?
            AND target_revision_digest = ? AND specification_required = 1
          LIMIT 1`,
        )
        .get(
          input.installationId,
          input.repositoryId,
          input.issueNumber,
          input.targetRevisionDigest,
        ) !== undefined
    );
  }

  getIssueAnalysisResultByDelivery(deliveryId: string): StoredIssueAnalysisResult | null {
    this.#assertOwnership();
    const row = this.#database
      .prepare(
        `SELECT delivery_id AS deliveryId, run_id AS runId,
          installation_id AS installationId, repository_id AS repositoryId,
          issue_number AS issueNumber, base_sha AS baseSha,
          target_revision_digest AS targetRevisionDigest, policy_hash AS policyHash,
          configuration_hash AS configurationHash, disposition,
          specification_required AS specificationRequired,
          duplicate_evidence_json AS duplicateEvidenceJson,
          duplicate_evidence_retrieved_at_ms AS duplicateEvidenceRetrievedAtMs,
          project_size_result_json AS projectSizeResultJson, payload_json AS payloadJson,
          body, body_digest AS bodyDigest, response_digest AS responseDigest,
          invocation_id AS invocationId, weighted_tokens AS weightedTokens,
          tool_calls AS toolCalls
        FROM issue_analysis_results WHERE delivery_id = ?`,
      )
      .get(deliveryId) as
      | (Omit<
          StoredIssueAnalysisResult,
          "payload" | "specificationRequired" | "duplicateEvidence" | "projectSizeResult"
        > & {
          readonly payloadJson: string;
          readonly specificationRequired: 0 | 1;
          readonly duplicateEvidenceJson: string | null;
          readonly projectSizeResultJson: string | null;
        })
      | undefined;
    if (row === undefined) return null;
    const payload = parseJsonObject(row.payloadJson);
    if (
      (row.responseDigest !== null && digestJson(payload) !== row.responseDigest) ||
      digestJson(row.body) !== row.bodyDigest ||
      payload.schema_version !== "issue-analysis.v1" ||
      payload.disposition !== row.disposition
    ) {
      throw new Error("persisted issue analysis result is invalid");
    }
    const duplicateEvidence =
      row.duplicateEvidenceJson === null ? null : parseDuplicateEvidence(row.duplicateEvidenceJson);
    if (
      (duplicateEvidence === null) !== (row.duplicateEvidenceRetrievedAtMs === null) ||
      (duplicateEvidence !== null &&
        (row.specificationRequired === 1) !==
          (row.disposition === "ready_for_specification" && duplicateEvidence.length === 0))
    ) {
      throw new Error("persisted issue analysis result is invalid");
    }
    return deepFreeze({
      ...row,
      payload,
      specificationRequired: row.specificationRequired === 1,
      duplicateEvidence,
      projectSizeResult:
        row.projectSizeResultJson === null
          ? null
          : parseProjectSizeResult(row.projectSizeResultJson),
      payloadJson: undefined,
      duplicateEvidenceJson: undefined,
      projectSizeResultJson: undefined,
    });
  }

  getCurrentIssueAnalysisDisposition(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly issueNumber: number;
  }): StoredIssueAnalysisResult["disposition"] | null {
    this.#assertOwnership();
    const disposition = this.#database
      .prepare(
        `SELECT analysis.disposition
        FROM publications AS publication
        JOIN issue_analysis_results AS analysis ON analysis.run_id = publication.run_id
        WHERE publication.installation_id = ? AND publication.repository_id = ?
          AND publication.subject_number = ? AND publication.kind = 'issue_comment'
          AND publication.state = 'active'
        ORDER BY publication.updated_at_ms DESC, publication.id DESC LIMIT 1`,
      )
      .pluck()
      .get(input.installationId, input.repositoryId, input.issueNumber) as
      | StoredIssueAnalysisResult["disposition"]
      | undefined;
    if (disposition !== undefined) return disposition;
    const unpublished = this.#database
      .prepare(
        `SELECT disposition FROM issue_analysis_results
        WHERE installation_id = ? AND repository_id = ? AND issue_number = ?
        ORDER BY created_at_ms DESC, id DESC LIMIT 1`,
      )
      .pluck()
      .get(input.installationId, input.repositoryId, input.issueNumber) as
      | StoredIssueAnalysisResult["disposition"]
      | undefined;
    return unpublished ?? null;
  }

  getCurrentIssueSpecification(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly issueNumber: number;
  }): CurrentIssueSpecification | null {
    this.#assertOwnership();
    const row = this.#database
      .prepare(
        `SELECT id AS specificationId, revision,
          specification_digest AS specificationDigest, issue_digest AS issueDigest,
          base_sha AS baseSha, instruction_manifest_digest AS instructionManifestDigest,
          configuration_hash AS configurationHash, policy_hash AS policyHash,
          readiness, state, payload_json AS payloadJson
        FROM issue_specifications
        WHERE installation_id = ? AND repository_id = ? AND issue_number = ?
          AND state = 'current'
          AND json_extract(payload_json, '$.schema_version') = 'issue-specification.v2'`,
      )
      .get(input.installationId, input.repositoryId, input.issueNumber) as
      | (Omit<CurrentIssueSpecification, "payload"> & { readonly payloadJson: string })
      | undefined;
    return row === undefined
      ? null
      : (deepFreeze({
          ...row,
          payload: parseJsonObject(row.payloadJson),
          payloadJson: undefined,
        }) as CurrentIssueSpecification);
  }

  getLatestIssueSpecification(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly issueNumber: number;
  }): CurrentIssueSpecification | null {
    this.#assertOwnership();
    const row = this.#database
      .prepare(
        `SELECT id AS specificationId, revision,
          specification_digest AS specificationDigest, issue_digest AS issueDigest,
          base_sha AS baseSha, instruction_manifest_digest AS instructionManifestDigest,
          configuration_hash AS configurationHash, policy_hash AS policyHash,
          readiness, state, payload_json AS payloadJson
        FROM issue_specifications
        WHERE installation_id = ? AND repository_id = ? AND issue_number = ?
          AND json_extract(payload_json, '$.schema_version') = 'issue-specification.v2'
        ORDER BY revision DESC LIMIT 1`,
      )
      .get(input.installationId, input.repositoryId, input.issueNumber) as
      | (Omit<CurrentIssueSpecification, "payload"> & { readonly payloadJson: string })
      | undefined;
    return row === undefined
      ? null
      : (deepFreeze({
          ...row,
          payload: parseJsonObject(row.payloadJson),
          payloadJson: undefined,
        }) as CurrentIssueSpecification);
  }

  staleIssueSpecification(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly issueNumber: number;
    readonly specificationId: string;
    readonly eventId: string;
    readonly reasonCode: string;
    readonly atMs: number;
  }): boolean {
    return this.#database.transaction(() => {
      this.#assertOwnership();
      const updated = this.#database
        .prepare(
          `UPDATE issue_specifications SET state = 'stale', superseded_at_ms = ?
          WHERE id = ? AND installation_id = ? AND repository_id = ? AND issue_number = ?
            AND state = 'current'`,
        )
        .run(
          input.atMs,
          input.specificationId,
          input.installationId,
          input.repositoryId,
          input.issueNumber,
        );
      if (updated.changes === 0) return false;
      return true;
    })();
  }

  activatePublishedIssueRevision(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly issueNumber: number;
    readonly targetRevisionDigest: string;
    readonly remoteArtifactId: string;
    readonly atMs: number;
  }): boolean {
    return this.#database.transaction(() => {
      this.#assertOwnership();
      const publication = this.#database
        .prepare(
          `SELECT publication.id, publication.run_id AS runId
          FROM publications AS publication
          JOIN runs AS run ON run.id = publication.run_id
          WHERE publication.installation_id = ? AND publication.repository_id = ?
            AND publication.subject_number = ? AND publication.kind = 'issue_comment'
            AND publication.github_artifact_id = ? AND run.target_revision_digest = ?
            AND publication.state IN ('active', 'superseded')
          ORDER BY publication.updated_at_ms DESC, publication.id DESC LIMIT 1`,
        )
        .get(
          input.installationId,
          input.repositoryId,
          input.issueNumber,
          input.remoteArtifactId,
          input.targetRevisionDigest,
        ) as { readonly id: string; readonly runId: string } | undefined;
      if (publication === undefined) return false;
      const specification = this.#database
        .prepare(
          `SELECT id FROM issue_specifications
          WHERE run_id = ? AND installation_id = ? AND repository_id = ? AND issue_number = ?
            AND issue_digest = ? AND state IN ('current', 'superseded', 'stale')
            AND json_extract(payload_json, '$.schema_version') = 'issue-specification.v2'
          ORDER BY revision DESC LIMIT 1`,
        )
        .get(
          publication.runId,
          input.installationId,
          input.repositoryId,
          input.issueNumber,
          input.targetRevisionDigest,
        ) as { readonly id: string } | undefined;
      this.#database
        .prepare(
          `UPDATE publications SET state = 'superseded', updated_at_ms = ?
          WHERE installation_id = ? AND repository_id = ? AND subject_number = ?
            AND kind = 'issue_comment' AND state = 'active' AND id <> ?`,
        )
        .run(
          input.atMs,
          input.installationId,
          input.repositoryId,
          input.issueNumber,
          publication.id,
        );
      const activated = this.#database
        .prepare(
          `UPDATE publications SET state = 'active', updated_at_ms = ?
          WHERE id = ? AND state IN ('active', 'superseded')`,
        )
        .run(input.atMs, publication.id);
      requireOneChange(
        activated.changes,
        `publication ${publication.id} cannot represent the reused revision`,
      );
      if (specification !== undefined) {
        this.#database
          .prepare(
            `UPDATE issue_specifications SET state = 'superseded', superseded_at_ms = ?
            WHERE installation_id = ? AND repository_id = ? AND issue_number = ?
              AND state IN ('current', 'approved') AND id <> ?`,
          )
          .run(
            input.atMs,
            input.installationId,
            input.repositoryId,
            input.issueNumber,
            specification.id,
          );
        const restored = this.#database
          .prepare(
            `UPDATE issue_specifications SET state = 'current', superseded_at_ms = NULL
            WHERE id = ? AND state IN ('current', 'superseded', 'stale')`,
          )
          .run(specification.id);
        requireOneChange(
          restored.changes,
          `specification ${specification.id} cannot represent the reused revision`,
        );
      }
      return true;
    })();
  }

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
  }): StoredIssueSpecification {
    return this.#database.transaction(() => {
      this.#assertOwnership();
      if (
        digestJson(input.payload) !== input.specificationDigest &&
        digestJson({
          specification: input.payload,
          issueDigest: input.issueDigest,
          baseSha: input.baseSha,
          revision: input.revision,
        }) !== input.specificationDigest
      ) {
        throw new Error("specification payload digest mismatch");
      }
      if (digestJson(input.body) !== input.bodyDigest) {
        throw new Error("specification body digest mismatch");
      }
      let publicationRun: PublicationRunRow | undefined;
      if (input.runPublication !== undefined) {
        publicationRun = this.#database
          .prepare(
            `SELECT installation_id AS installationId, repository_id AS repositoryId,
              subject_number AS subjectNumber, base_sha AS baseSha, head_sha AS headSha,
              merge_base_sha AS mergeBaseSha, policy_hash AS policyHash,
              configuration_hash AS configurationHash, result_digest AS resultDigest,
              state_version AS stateVersion, max_attempts AS maxAttempts,
              max_retry_backoff_ms AS maxRetryBackoffMs, updated_at_ms AS updatedAtMs
            FROM runs WHERE id = ? AND workflow = 'issue_triage'
              AND state = 'validating' AND state_version = ?`,
          )
          .get(input.runPublication.runId, input.runPublication.expectedVersion) as
          | PublicationRunRow
          | undefined;
        if (publicationRun === undefined) {
          throw new TransitionConflictError(input.runPublication.runId);
        }
        this.#assertExactObservation(
          input.runPublication.runId,
          publicationRun,
          input.runPublication.observation,
        );
        if (
          publicationRun.resultDigest !== input.runPublication.resultDigest ||
          publicationRun.installationId !== input.installationId ||
          publicationRun.repositoryId !== input.repositoryId ||
          publicationRun.subjectNumber !== input.issueNumber ||
          publicationRun.baseSha !== input.baseSha ||
          publicationRun.configurationHash !== input.configurationHash ||
          publicationRun.policyHash !== input.policyHash ||
          publicationRun.headSha !== null ||
          publicationRun.mergeBaseSha !== null
        ) {
          throw new TransitionConflictError(input.runPublication.runId);
        }
      }
      const predecessor = this.#database
        .prepare(
          `SELECT specification.id
          FROM issue_specifications AS specification
          WHERE installation_id = ? AND repository_id = ? AND issue_number = ?
            AND json_extract(specification.payload_json, '$.schema_version') =
              'issue-specification.v2'
          ORDER BY revision DESC LIMIT 1`,
        )
        .get(input.installationId, input.repositoryId, input.issueNumber) as
        | { readonly id: string }
        | undefined;
      if (predecessor !== undefined) {
        this.#database
          .prepare(
            `UPDATE issue_specifications SET state = 'superseded', superseded_at_ms = ? WHERE id = ?`,
          )
          .run(input.atMs, predecessor.id);
      }
      this.#database
        .prepare(
          `INSERT INTO issue_specifications (
            id, run_id, installation_id, repository_id, issue_number, revision,
            specification_digest, issue_digest, base_sha, instruction_manifest_digest,
            configuration_hash, policy_hash, readiness, state, payload_json, created_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'current', ?, ?)`,
        )
        .run(
          input.specificationId,
          input.runPublication?.runId ?? null,
          input.installationId,
          input.repositoryId,
          input.issueNumber,
          input.revision,
          input.specificationDigest,
          input.issueDigest,
          input.baseSha,
          input.instructionManifestDigest,
          input.configurationHash,
          input.policyHash,
          input.readiness,
          JSON.stringify(input.payload),
          input.atMs,
        );
      if (input.runPublication !== undefined && publicationRun !== undefined) {
        const predecessorPublication = this.#database
          .prepare(
            `SELECT id, github_artifact_id AS remoteId FROM publications
            WHERE installation_id = ? AND repository_id = ? AND subject_number = ?
              AND kind = 'issue_comment' AND state = 'active'`,
          )
          .get(input.installationId, input.repositoryId, input.issueNumber) as
          | { readonly id: string; readonly remoteId: string }
          | undefined;
        const publicationId = `${input.specificationId}:publication`;
        const payload = {
          version: "issue-specification-publication.v1",
          identity: {
            installationId: input.installationId,
            repositoryId: input.repositoryId,
            issueNumber: input.issueNumber,
            baseSha: input.baseSha,
            specificationId: input.specificationId,
            revision: input.revision,
          },
          body: input.body,
        };
        const payloadDigest = digestJson(payload);
        const idempotencyKey = `grom:${input.runPublication.runId}:issue_comment:${payloadDigest}`;
        this.#database
          .prepare(
            `INSERT INTO publications (
              id, run_id, installation_id, repository_id, subject_number,
              head_sha, policy_hash, kind, state, review_event, check_conclusion,
              idempotency_key, predecessor_publication_id, payload_digest,
              created_at_ms, updated_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'issue_comment', 'planned', NULL, NULL, ?, ?, ?, ?, ?)`,
          )
          .run(
            publicationId,
            input.runPublication.runId,
            input.installationId,
            input.repositoryId,
            input.issueNumber,
            input.baseSha,
            input.policyHash,
            idempotencyKey,
            predecessorPublication?.id ?? null,
            payloadDigest,
            input.atMs,
            input.atMs,
          );
        this.#database
          .prepare(
            `INSERT INTO publication_outbox (
              id, run_id, publication_id, installation_id, repository_id,
              subject_number, head_sha, policy_hash, operation, state,
              idempotency_key, payload_json, payload_digest, available_at_ms,
              created_at_ms, updated_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            input.outboxId,
            input.runPublication.runId,
            publicationId,
            input.installationId,
            input.repositoryId,
            input.issueNumber,
            input.baseSha,
            input.policyHash,
            input.githubCommentId.length === 0 ? "create" : "update",
            idempotencyKey,
            JSON.stringify(payload),
            payloadDigest,
            input.atMs,
            input.atMs,
            input.atMs,
          );
        this.#insertRunEvent({
          eventId: input.runPublication.eventId,
          runId: input.runPublication.runId,
          sequence: input.runPublication.expectedVersion + 1,
          eventKind: "transition",
          fromState: "validating",
          toState: "publishing",
          reasonCode: null,
          attemptId: null,
          observation: input.runPublication.observation,
          atMs: input.atMs,
        });
        const updated = this.#database
          .prepare(
            `UPDATE runs SET state = 'publishing', state_version = state_version + 1,
              updated_at_ms = ?
            WHERE id = ? AND state = 'validating' AND state_version = ?
              AND result_digest = ? AND updated_at_ms <= ?`,
          )
          .run(
            input.atMs,
            input.runPublication.runId,
            input.runPublication.expectedVersion,
            input.runPublication.resultDigest,
            input.atMs,
          );
        if (updated.changes !== 1) throw new TransitionConflictError(input.runPublication.runId);
      }
      return deepFreeze({
        specificationId: input.specificationId,
        revision: input.revision,
        specificationDigest: input.specificationDigest,
        readiness: input.readiness,
        state: "current" as const,
      });
    })();
  }

  recordDelivery(command: RecordDelivery, commandRoute?: RecordCommandRoute): RecordDeliveryResult {
    return this.#database.transaction((input: RecordDelivery) => {
      this.#assertOwnership();
      if (digestJson(input.payload) !== input.payloadDigest) {
        throw new Error("delivery payload digest does not match its content");
      }
      const original = this.#database
        .prepare(
          `SELECT id, installation_id AS installationId, repository_id AS repositoryId,
            payload_digest AS payloadDigest
          FROM deliveries
          WHERE github_delivery_id = ? AND (disposition IS NULL OR disposition <> 'duplicate')`,
        )
        .get(input.githubDeliveryId) as
        | {
            readonly id: string;
            readonly installationId: string;
            readonly repositoryId: string;
            readonly payloadDigest: string;
          }
        | undefined;
      if (
        original !== undefined &&
        (original.installationId !== input.installationId ||
          original.repositoryId !== input.repositoryId)
      ) {
        throw new Error("GitHub delivery identity collides across repository scope");
      }
      if (original !== undefined && original.payloadDigest !== input.payloadDigest) {
        throw new Error("GitHub delivery identity collides across payloads");
      }
      const duplicateOfDeliveryId = original?.id ?? null;
      const inserted = this.#database
        .prepare(
          `INSERT INTO deliveries (
            id, github_delivery_id, installation_id, repository_id, event_name, action,
            subject_type, subject_number, actor_id, actor_login, payload_json, payload_digest,
            admission_state, disposition, duplicate_of_delivery_id, received_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          input.githubDeliveryId,
          input.installationId,
          input.repositoryId,
          input.eventName,
          input.action,
          input.subjectType ?? (input.eventName === "issues" ? "issue" : "pull_request"),
          input.subjectNumber,
          input.actorId ?? null,
          input.actorLogin ?? null,
          JSON.stringify(input.payload),
          input.payloadDigest,
          duplicateOfDeliveryId === null ? "pending" : "decided",
          duplicateOfDeliveryId === null ? null : "duplicate",
          duplicateOfDeliveryId,
          input.receivedAtMs,
        );
      requireOneChange(inserted.changes, `delivery ${input.id} was not recorded`);
      if (commandRoute !== undefined) {
        if (commandRoute.deliveryId !== input.id) {
          throw new Error("command route must reference the new delivery id");
        }
        const canonicalDeliveryId = original?.id ?? input.id;
        this.#database
          .prepare(
            `INSERT INTO command_routes (
              id, delivery_id, installation_id, repository_id, subject_type,
              subject_number, comment_id, actor_id, actor_login, raw_command_digest,
              route, authorization, permission, created_at_ms, authorized_at_ms
            ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?
            WHERE EXISTS (
              SELECT 1 FROM deliveries WHERE id = ? AND admission_state = 'pending'
            ) ON CONFLICT(delivery_id) DO NOTHING`,
          )
          .run(
            commandRoute.id,
            canonicalDeliveryId,
            commandRoute.installationId,
            commandRoute.repositoryId,
            commandRoute.subjectType,
            commandRoute.subjectNumber,
            commandRoute.commentId,
            commandRoute.actorId,
            commandRoute.actorLogin,
            commandRoute.rawCommandDigest,
            commandRoute.route,
            commandRoute.route === "review" || commandRoute.route === "triage"
              ? "pending"
              : "not_applicable",
            commandRoute.createdAtMs,
            commandRoute.route === "review" || commandRoute.route === "triage"
              ? null
              : commandRoute.createdAtMs,
            canonicalDeliveryId,
          );
      }
      return duplicateOfDeliveryId === null
        ? ({ disposition: "pending" } as const)
        : ({ disposition: "duplicate", duplicateOfDeliveryId } as const);
    })(command);
  }

  listPendingReviewDeliveries(
    limit: number,
    order: "newest" | "oldest" = "newest",
  ): readonly PendingReviewDelivery[] {
    this.#assertOwnership();
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw new Error("pending delivery limit must be an integer from 1 to 1000");
    }
    return this.#database
      .prepare(
        `SELECT id, github_delivery_id AS githubDeliveryId,
          installation_id AS installationId, repository_id AS repositoryId,
          event_name AS eventName, action, subject_number AS subjectNumber, payload_json AS payloadJson,
          payload_digest AS payloadDigest, received_at_ms AS receivedAtMs
        FROM deliveries
        WHERE admission_state = 'pending' AND (
          (event_name = 'pull_request' AND action IN (
            'opened', 'edited', 'reopened', 'ready_for_review', 'converted_to_draft',
            'synchronize', 'closed'
          )) OR
          (event_name = 'issue_comment' AND EXISTS (
            SELECT 1 FROM command_routes AS route
            WHERE route.delivery_id = deliveries.id AND route.route = 'review'
              AND route.authorization = 'allowed'
          ))
        )
        ORDER BY ${
          order === "oldest"
            ? "received_at_ms ASC, id ASC"
            : "CASE event_name WHEN 'issue_comment' THEN 0 ELSE 1 END, received_at_ms DESC, id DESC"
        }
        LIMIT ?`,
      )
      .all(limit)
      .map((row) => {
        const value = row as {
          readonly id: string;
          readonly githubDeliveryId: string;
          readonly installationId: string;
          readonly repositoryId: string;
          readonly eventName: "pull_request" | "issue_comment";
          readonly action: string;
          readonly subjectNumber: number;
          readonly payloadJson: string;
          readonly payloadDigest: string;
          readonly receivedAtMs: number;
        };
        const payload = parseJsonObject(value.payloadJson);
        if (digestJson(payload) !== value.payloadDigest) {
          throw new Error(`delivery ${value.id} payload digest is invalid`);
        }
        return deepFreeze({
          id: value.id,
          githubDeliveryId: value.githubDeliveryId,
          installationId: value.installationId,
          repositoryId: value.repositoryId,
          eventName: value.eventName,
          action: value.action,
          subjectNumber: value.subjectNumber,
          payload,
          payloadDigest: value.payloadDigest,
          receivedAtMs: value.receivedAtMs,
        });
      });
  }

  listPendingReviewSubjectDeliveries(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly subjectNumber: number;
  }): readonly PendingReviewDelivery[] {
    this.#assertOwnership();
    return this.#database
      .prepare(
        `SELECT id, github_delivery_id AS githubDeliveryId,
          installation_id AS installationId, repository_id AS repositoryId,
          event_name AS eventName, action, subject_number AS subjectNumber,
          payload_json AS payloadJson, payload_digest AS payloadDigest,
          received_at_ms AS receivedAtMs
        FROM deliveries
        WHERE admission_state = 'pending' AND installation_id = ? AND repository_id = ?
          AND subject_number = ? AND (
            (event_name = 'pull_request' AND action IN (
              'opened', 'edited', 'reopened', 'ready_for_review', 'converted_to_draft',
              'synchronize', 'closed'
            )) OR
            (event_name = 'issue_comment' AND EXISTS (
              SELECT 1 FROM command_routes AS route
              WHERE route.delivery_id = deliveries.id AND route.route = 'review'
                AND route.authorization = 'allowed'
            ))
          )
        ORDER BY CASE event_name WHEN 'issue_comment' THEN 0 ELSE 1 END,
          received_at_ms DESC, id DESC`,
      )
      .all(input.installationId, input.repositoryId, input.subjectNumber)
      .map((row) => {
        const value = row as {
          readonly id: string;
          readonly githubDeliveryId: string;
          readonly installationId: string;
          readonly repositoryId: string;
          readonly eventName: "pull_request" | "issue_comment";
          readonly action: string;
          readonly subjectNumber: number;
          readonly payloadJson: string;
          readonly payloadDigest: string;
          readonly receivedAtMs: number;
        };
        const payload = parseJsonObject(value.payloadJson);
        if (digestJson(payload) !== value.payloadDigest) {
          throw new Error(`delivery ${value.id} payload digest is invalid`);
        }
        return deepFreeze({ ...value, payload, payloadJson: undefined });
      }) as readonly PendingReviewDelivery[];
  }

  listPendingIssueDeliveries(
    limit: number,
    order: "newest" | "oldest" = "newest",
  ): readonly PendingIssueDelivery[] {
    this.#assertOwnership();
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw new Error("pending delivery limit must be an integer from 1 to 1000");
    }
    return this.#database
      .prepare(
        `SELECT id, github_delivery_id AS githubDeliveryId,
          installation_id AS installationId, repository_id AS repositoryId,
          event_name AS eventName, action, subject_number AS subjectNumber, payload_json AS payloadJson,
          payload_digest AS payloadDigest, received_at_ms AS receivedAtMs
        FROM deliveries
        WHERE admission_state = 'pending' AND (
          (event_name = 'issues' AND action IN (${issueSemanticActionPlaceholders})) OR
          (event_name IN ('sub_issues', 'issue_dependencies')) OR
          (event_name = 'issue_comment' AND EXISTS (
            SELECT 1 FROM command_routes AS route
            WHERE route.delivery_id = deliveries.id AND route.route = 'triage'
              AND route.authorization = 'allowed'
          ))
        )
        ORDER BY ${
          order === "oldest"
            ? "received_at_ms ASC, id ASC"
            : "CASE event_name WHEN 'issue_comment' THEN 0 ELSE 1 END, received_at_ms DESC, id DESC"
        }
        LIMIT ?`,
      )
      .all(...issueSemanticActions, limit)
      .map((row) => {
        const value = row as {
          readonly id: string;
          readonly githubDeliveryId: string;
          readonly installationId: string;
          readonly repositoryId: string;
          readonly eventName: "issues" | "issue_comment";
          readonly action: string;
          readonly subjectNumber: number;
          readonly payloadJson: string;
          readonly payloadDigest: string;
          readonly receivedAtMs: number;
        };
        const payload = parseJsonObject(value.payloadJson);
        if (digestJson(payload) !== value.payloadDigest) {
          throw new Error(`delivery ${value.id} payload digest is invalid`);
        }
        return deepFreeze({
          id: value.id,
          githubDeliveryId: value.githubDeliveryId,
          installationId: value.installationId,
          repositoryId: value.repositoryId,
          eventName: value.eventName,
          action: value.action,
          subjectNumber: value.subjectNumber,
          payload,
          payloadDigest: value.payloadDigest,
          receivedAtMs: value.receivedAtMs,
        });
      });
  }

  listPendingIssueSubjectDeliveries(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly subjectNumber: number;
  }): readonly PendingIssueDelivery[] {
    this.#assertOwnership();
    return this.#database
      .prepare(
        `SELECT id, github_delivery_id AS githubDeliveryId,
          installation_id AS installationId, repository_id AS repositoryId,
          event_name AS eventName, action, subject_number AS subjectNumber,
          payload_json AS payloadJson, payload_digest AS payloadDigest,
          received_at_ms AS receivedAtMs
        FROM deliveries
        WHERE admission_state = 'pending' AND installation_id = ? AND repository_id = ?
          AND subject_number = ? AND (
            (event_name = 'issues' AND action IN (${issueSemanticActionPlaceholders})) OR
            (event_name IN ('sub_issues', 'issue_dependencies')) OR
            (event_name = 'issue_comment' AND EXISTS (
              SELECT 1 FROM command_routes AS route
              WHERE route.delivery_id = deliveries.id AND route.route = 'triage'
                AND route.authorization = 'allowed'
            ))
          )
        ORDER BY CASE event_name WHEN 'issue_comment' THEN 0 ELSE 1 END,
          received_at_ms DESC, id DESC`,
      )
      .all(input.installationId, input.repositoryId, input.subjectNumber, ...issueSemanticActions)
      .map((row) => {
        const value = row as {
          readonly id: string;
          readonly githubDeliveryId: string;
          readonly installationId: string;
          readonly repositoryId: string;
          readonly eventName: "issues" | "issue_comment";
          readonly action: string;
          readonly subjectNumber: number;
          readonly payloadJson: string;
          readonly payloadDigest: string;
          readonly receivedAtMs: number;
        };
        const payload = parseJsonObject(value.payloadJson);
        if (digestJson(payload) !== value.payloadDigest) {
          throw new Error(`delivery ${value.id} payload digest is invalid`);
        }
        return deepFreeze({ ...value, payload, payloadJson: undefined });
      }) as readonly PendingIssueDelivery[];
  }

  listRecoverableIssueAnalysisDeliveries(): readonly (PendingIssueDelivery & {
    readonly admissionBatchId: string;
  })[] {
    this.#assertOwnership();
    return this.#database
      .prepare(
        `SELECT delivery.id, delivery.github_delivery_id AS githubDeliveryId,
          delivery.installation_id AS installationId,
          delivery.repository_id AS repositoryId, delivery.event_name AS eventName,
          delivery.action, delivery.subject_number AS subjectNumber,
          delivery.payload_json AS payloadJson, delivery.payload_digest AS payloadDigest,
          delivery.received_at_ms AS receivedAtMs, batch.id AS admissionBatchId
        FROM runs AS run
        JOIN deliveries AS delivery ON delivery.id = run.delivery_id
        JOIN admission_batches AS batch ON batch.admitted_run_id = run.id
        WHERE run.workflow = 'issue_triage' AND run.state = 'validating'
          AND batch.state = 'admitted'
          AND EXISTS (
            SELECT 1 FROM model_invocations AS invocation
            WHERE invocation.run_id = run.id AND invocation.workflow = 'issue_triage'
              AND invocation.state = 'completed' AND invocation.accepted_output_json IS NOT NULL
          )
          AND NOT EXISTS (SELECT 1 FROM publications WHERE run_id = run.id)
        ORDER BY run.created_at_ms, run.id`,
      )
      .all()
      .map((row) => {
        const value = row as {
          readonly id: string;
          readonly githubDeliveryId: string;
          readonly installationId: string;
          readonly repositoryId: string;
          readonly eventName: PendingIssueDelivery["eventName"];
          readonly action: string;
          readonly subjectNumber: number;
          readonly payloadJson: string;
          readonly payloadDigest: string;
          readonly receivedAtMs: number;
          readonly admissionBatchId: string;
        };
        const payload = parseJsonObject(value.payloadJson);
        if (digestJson(payload) !== value.payloadDigest) {
          throw new Error(`delivery ${value.id} payload digest is invalid`);
        }
        return deepFreeze({ ...value, payload, payloadJson: undefined });
      });
  }

  listReviewFeedbackTargets(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly subjectNumber: number;
  }): readonly ReviewFeedbackTarget[] {
    this.#assertOwnership();
    return this.#database
      .prepare(
        `SELECT runId, remoteCommentId, normalizedFingerprint, category, locationJson, claim
        FROM (
          SELECT finding.run_id AS runId, artifact.comment_id AS remoteCommentId,
            finding.normalized_fingerprint AS normalizedFingerprint,
            finding.category AS category,
            finding.location_json AS locationJson,
            finding.body AS claim,
            max(artifact.updated_at_ms) OVER (PARTITION BY artifact.comment_id) AS recency,
            row_number() OVER (
              PARTITION BY artifact.comment_id
              ORDER BY artifact.updated_at_ms DESC, finding.created_at_ms DESC, finding.id DESC
            ) AS ordinal
          FROM finding_inline_artifacts AS artifact
          JOIN findings AS finding ON finding.finding_id = artifact.finding_id
          JOIN runs AS run ON run.id = finding.run_id
          WHERE artifact.installation_id = ? AND artifact.repository_id = ?
            AND artifact.subject_number = ? AND finding.normalized_fingerprint IS NOT NULL
            AND run.installation_id = artifact.installation_id
            AND run.repository_id = artifact.repository_id
            AND run.subject_number = artifact.subject_number
        )
        WHERE ordinal = 1
        ORDER BY recency DESC, remoteCommentId DESC`,
      )
      .all(
        input.installationId,
        input.repositoryId,
        input.subjectNumber,
      ) as readonly ReviewFeedbackTarget[];
  }

  getRunInvocationUsage(runId: string): {
    readonly status: "not_started" | "measured" | "unavailable" | "unavailable_after_cancel";
    readonly weightedTokens: number | null;
    readonly incomplete: boolean;
  } {
    this.#assertOwnership();
    const rows = this.#database
      .prepare(
        `SELECT usage_status AS status, usage_json AS usageJson FROM model_invocations
        WHERE run_id = ? ORDER BY reserved_at_ms`,
      )
      .all(runId) as { readonly status: string; readonly usageJson: string | null }[];
    let measured = false;
    let weightedTokens: number | null = null;
    let unmeasured: "unavailable" | "unavailable_after_cancel" | null = null;
    for (const row of rows) {
      if (row.status === "unavailable" || row.status === "unavailable_after_cancel") {
        if (unmeasured !== "unavailable_after_cancel") unmeasured = row.status;
        continue;
      }
      if (row.status !== "measured") continue;
      measured = true;
      if (row.usageJson === null) continue;
      const usage = parseJsonObject(row.usageJson);
      if (!Number.isSafeInteger(usage.weightedTokens) || Number(usage.weightedTokens) < 0) continue;
      weightedTokens = (weightedTokens ?? 0) + Number(usage.weightedTokens);
    }
    // A run spends all of its invocations: the failure shows their sum, not just the last one.
    // An unmeasured invocation alongside measured ones makes the sum a lower bound, not an exact number.
    if (measured) return { status: "measured", weightedTokens, incomplete: unmeasured !== null };
    if (unmeasured !== null) return { status: unmeasured, weightedTokens: null, incomplete: false };
    return { status: "not_started", weightedTokens: null, incomplete: false };
  }

  getRunTargetAuthority(runId: string): RunTargetAuthorityRecord | null {
    this.#assertOwnership();
    return (
      (this.#database
        .prepare(
          `SELECT installation_id AS installationId, repository_id AS repositoryId,
            subject_type AS subjectType, subject_number AS subjectNumber,
            base_sha AS baseSha, head_sha AS headSha, merge_base_sha AS mergeBaseSha,
            policy_hash AS policyHash, configuration_hash AS configurationHash,
            target_revision_digest AS targetRevisionDigest
          FROM runs WHERE id = ?`,
        )
        .get(runId) as RunTargetAuthorityRecord | undefined) ?? null
    );
  }

  getRunState(runId: string): RunStateSnapshot | null {
    this.#assertOwnership();
    return (
      (this.#database
        .prepare("SELECT state, reason_code AS reasonCode FROM runs WHERE id = ?")
        .get(runId) as RunStateSnapshot | undefined) ?? null
    );
  }

  recordQuotaObservation(input: {
    readonly id: string;
    readonly invocationId: string;
    readonly runId: string;
    readonly installationId: string;
    readonly repositoryId: string;
    readonly workflow: "pull_request_review" | "issue_triage" | "issue_specification";
    readonly provider?: "codex" | "claude";
    readonly phase?: "before" | "after";
    readonly visibility: "readable" | "unreadable" | "not_applicable";
    readonly usedPercent: number | null;
    readonly resetsAtMs: number | null;
    readonly limitReached: boolean | null;
    readonly reasonCode: string | null;
    readonly observedAtMs: number;
  }): void {
    this.#assertOwnership();
    this.#database
      .prepare(
        `INSERT INTO quota_observations (
          id, invocation_id, run_id, installation_id, repository_id, workflow,
          visibility, used_percent, resets_at_ms, limit_reached, reason_code, observed_at_ms,
          provider, phase
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.invocationId,
        input.runId,
        input.installationId,
        input.repositoryId,
        input.workflow,
        input.visibility,
        input.usedPercent,
        input.resetsAtMs,
        input.limitReached === null ? null : input.limitReached ? 1 : 0,
        input.reasonCode,
        input.observedAtMs,
        input.provider ?? "codex",
        input.phase ?? "before",
      );
  }

  getRunStatusComment(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly subjectType: "pull_request" | "issue";
    readonly subjectNumber: number;
    readonly identity: RunStatusIdentity;
  }): RunStatusCommentRecord | null {
    this.#assertOwnership();
    return this.#findRunStatusComment(input) ?? null;
  }

  claimRunStatusCommentRecovery(input: {
    readonly leaseOwner: string;
    readonly leaseExpiresAtMs: number;
    readonly atMs: number;
  }): RunStatusCommentRecord | null {
    return this.#database.transaction((command: typeof input) => {
      this.#assertOwnership();
      if (
        command.leaseOwner.length === 0 ||
        command.leaseExpiresAtMs <= command.atMs ||
        !Number.isSafeInteger(command.atMs)
      ) {
        throw new Error("run status recovery claim is invalid");
      }
      const row = this.#database
        .prepare(
          `SELECT installation_id AS installationId, repository_id AS repositoryId,
            subject_type AS subjectType, subject_number AS subjectNumber,
            status_key AS statusKey
          FROM run_status_comments WHERE
            (state = 'planned' AND (lease_expires_at_ms IS NULL OR lease_expires_at_ms <= ?))
            OR (state = 'publish_failed' AND retry_at_ms <= ?)
          ORDER BY updated_at_ms, installation_id, repository_id, subject_number, status_key
          LIMIT 1`,
        )
        .get(command.atMs, command.atMs) as
        | {
            readonly installationId: string;
            readonly repositoryId: string;
            readonly subjectType: "pull_request" | "issue";
            readonly subjectNumber: number;
            readonly statusKey: string;
          }
        | undefined;
      if (row === undefined) return null;
      const leaseToken = randomUUID();
      const claimed = this.#database
        .prepare(
          `UPDATE run_status_comments SET state = 'planned', lease_owner = ?, lease_token = ?,
            lease_expires_at_ms = ?, retry_at_ms = NULL,
            mutation_attempts = mutation_attempts + 1, updated_at_ms = ?
          WHERE installation_id = ? AND repository_id = ? AND subject_type = ?
            AND subject_number = ? AND status_key = ? AND (
              (state = 'planned' AND (lease_expires_at_ms IS NULL OR lease_expires_at_ms <= ?))
              OR (state = 'publish_failed' AND retry_at_ms <= ?)
            )`,
        )
        .run(
          command.leaseOwner,
          leaseToken,
          command.leaseExpiresAtMs,
          command.atMs,
          row.installationId,
          row.repositoryId,
          row.subjectType,
          row.subjectNumber,
          row.statusKey,
          command.atMs,
          command.atMs,
        );
      requireOneChange(claimed.changes, "run status recovery claim conflicted");
      return this.#loadRunStatusComment({ ...row, identity: runStatusIdentity(row.statusKey) });
    })(input);
  }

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
  }): RunStatusCommentRecord {
    return this.#database.transaction(() => {
      this.#assertOwnership();
      if (
        input.runId.length === 0 ||
        input.failureReason.length === 0 ||
        !/^sha256:[0-9a-f]{64}$/.test(input.bodyDigest) ||
        input.leaseOwner.length === 0 ||
        input.leaseToken.length === 0 ||
        input.leaseExpiresAtMs <= input.atMs
      ) {
        throw new Error("run status comment plan is invalid");
      }
      const planned = this.#database
        .prepare(
          `INSERT INTO run_status_comments (
          installation_id, repository_id, subject_type, subject_number, status_key, state,
          run_id, failure_reason, outcome, usage_status, body, body_digest,
          lease_owner, lease_token, lease_expires_at_ms, mutation_attempts,
          created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, 'planned', ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
        ON CONFLICT(installation_id, repository_id, subject_type, subject_number, status_key)
        DO UPDATE SET state = 'planned', run_id = excluded.run_id,
          failure_reason = excluded.failure_reason, outcome = excluded.outcome,
          usage_status = excluded.usage_status, body = excluded.body,
          body_digest = excluded.body_digest, lease_owner = excluded.lease_owner,
          lease_token = excluded.lease_token,
          lease_expires_at_ms = excluded.lease_expires_at_ms,
          mutation_attempts = 1,
          last_error_code = NULL, updated_at_ms = excluded.updated_at_ms
        WHERE (run_status_comments.state <> 'planned'
            OR run_status_comments.lease_expires_at_ms <= excluded.updated_at_ms)
          AND (excluded.status_key = 'subject' OR run_status_comments.state <> 'active')`,
        )
        .run(
          input.installationId,
          input.repositoryId,
          input.subjectType,
          input.subjectNumber,
          runStatusKey(input.identity),
          input.runId,
          input.failureReason,
          input.outcome ?? "failed",
          input.usageStatus,
          input.body ?? null,
          input.bodyDigest,
          input.leaseOwner,
          input.leaseToken,
          input.leaseExpiresAtMs,
          input.atMs,
          input.atMs,
        );
      if (planned.changes === 0) {
        const published =
          input.identity.kind === "command" ? this.#findRunStatusComment(input) : undefined;
        if (published?.state === "active") return published;
        throw new Error("run status comment already has an active lease");
      }
      this.#database
        .prepare(
          `INSERT INTO run_status_comment_events (
            installation_id, repository_id, subject_type, subject_number, run_id,
            event, reason_code, mutation_attempts, occurred_at_ms
          ) VALUES (?, ?, ?, ?, ?, 'planned', ?, 1, ?)`,
        )
        .run(
          input.installationId,
          input.repositoryId,
          input.subjectType,
          input.subjectNumber,
          input.runId,
          input.failureReason,
          input.atMs,
        );
      return this.#loadRunStatusComment(input);
    })();
  }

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
  }): void {
    this.#database.transaction(() => {
      this.#assertOwnership();
      const updated = this.#database
        .prepare(
          `UPDATE run_status_comments SET state = 'active', github_comment_id = ?, retry_at_ms = NULL,
          last_error_code = NULL, lease_owner = NULL, lease_token = NULL,
          lease_expires_at_ms = NULL, updated_at_ms = ?
        WHERE installation_id = ? AND repository_id = ? AND subject_type = ?
          AND subject_number = ? AND status_key = ? AND run_id = ? AND body_digest = ?
          AND state = 'planned' AND lease_owner = ? AND lease_token = ?
          AND lease_expires_at_ms > ?`,
        )
        .run(
          input.githubCommentId,
          input.atMs,
          input.installationId,
          input.repositoryId,
          input.subjectType,
          input.subjectNumber,
          runStatusKey(input.identity),
          input.runId,
          input.bodyDigest,
          input.leaseOwner,
          input.leaseToken,
          input.atMs,
        );
      requireOneChange(updated.changes, `run status comment ${input.runId} is not planned`);
      this.#database
        .prepare(
          `INSERT INTO run_status_comment_events (
            installation_id, repository_id, subject_type, subject_number, run_id,
            event, reason_code, mutation_attempts, occurred_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
        )
        .run(
          input.installationId,
          input.repositoryId,
          input.subjectType,
          input.subjectNumber,
          input.runId,
          "active",
          "published",
          input.atMs,
        );
    })();
  }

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
  }): void {
    this.#database.transaction(() => {
      this.#assertOwnership();
      const updated = this.#database
        .prepare(
          `UPDATE run_status_comments SET state = 'publish_failed', last_error_code = ?, retry_at_ms = ?,
          lease_owner = NULL, lease_token = NULL, lease_expires_at_ms = NULL, updated_at_ms = ?
        WHERE installation_id = ? AND repository_id = ? AND subject_type = ?
          AND subject_number = ? AND status_key = ? AND run_id = ? AND body_digest = ?
          AND state = 'planned' AND lease_owner = ? AND lease_token = ?
          AND lease_expires_at_ms > ?`,
        )
        .run(
          input.errorCode,
          input.retryAtMs,
          input.atMs,
          input.installationId,
          input.repositoryId,
          input.subjectType,
          input.subjectNumber,
          runStatusKey(input.identity),
          input.runId,
          input.bodyDigest,
          input.leaseOwner,
          input.leaseToken,
          input.atMs,
        );
      requireOneChange(updated.changes, `run status comment ${input.runId} is not planned`);
      this.#database
        .prepare(
          `INSERT INTO run_status_comment_events (
            installation_id, repository_id, subject_type, subject_number, run_id,
            event, reason_code, mutation_attempts, occurred_at_ms
          ) VALUES (?, ?, ?, ?, ?, 'publish_failed', ?, 0, ?)`,
        )
        .run(
          input.installationId,
          input.repositoryId,
          input.subjectType,
          input.subjectNumber,
          input.runId,
          input.errorCode,
          input.atMs,
        );
    })();
  }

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
  }): boolean {
    this.#assertOwnership();
    return (
      this.#database
        .prepare(
          `UPDATE run_status_comments SET lease_expires_at_ms = ?, updated_at_ms = ?
        WHERE installation_id = ? AND repository_id = ? AND subject_type = ?
          AND subject_number = ? AND status_key = ? AND run_id = ?
          AND state = 'planned' AND lease_owner = ? AND lease_token = ?
          AND lease_expires_at_ms > ?`,
        )
        .run(
          input.leaseExpiresAtMs,
          input.atMs,
          input.installationId,
          input.repositoryId,
          input.subjectType,
          input.subjectNumber,
          runStatusKey(input.identity),
          input.runId,
          input.leaseOwner,
          input.leaseToken,
          input.atMs,
        ).changes === 1
    );
  }

  #loadRunStatusComment(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly subjectType: "pull_request" | "issue";
    readonly subjectNumber: number;
    readonly identity: RunStatusIdentity;
  }): RunStatusCommentRecord {
    const row = this.#findRunStatusComment(input);
    if (row === undefined) throw new Error("run status comment is missing");
    return row;
  }

  #findRunStatusComment(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly subjectType: "pull_request" | "issue";
    readonly subjectNumber: number;
    readonly identity: RunStatusIdentity;
  }): RunStatusCommentRecord | undefined {
    const row = this.#database
      .prepare(
        `SELECT installation_id AS installationId, repository_id AS repositoryId,
          subject_type AS subjectType, subject_number AS subjectNumber, status_key AS statusKey,
          run_id AS runId, state, outcome, body, body_digest AS bodyDigest,
          github_comment_id AS githubCommentId, mutation_attempts AS mutationAttempts,
          failure_reason AS failureReason, usage_status AS usageStatus,
          lease_owner AS leaseOwner, lease_token AS leaseToken,
          lease_expires_at_ms AS leaseExpiresAtMs, retry_at_ms AS retryAtMs,
          last_error_code AS lastErrorCode
        FROM run_status_comments WHERE installation_id = ? AND repository_id = ?
          AND subject_type = ? AND subject_number = ? AND status_key = ?`,
      )
      .get(
        input.installationId,
        input.repositoryId,
        input.subjectType,
        input.subjectNumber,
        runStatusKey(input.identity),
      ) as (Omit<RunStatusCommentRecord, "identity"> & { readonly statusKey: string }) | undefined;
    if (row === undefined) return undefined;
    const { statusKey, ...record } = row;
    return { ...record, identity: runStatusIdentity(statusKey) };
  }

  listPendingCommandDeliveries(limit: number): readonly PendingCommandDelivery[] {
    this.#assertOwnership();
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error("pending delivery limit must be an integer from 1 to 100");
    }
    return this.#database
      .prepare(
        `SELECT delivery.id, delivery.github_delivery_id AS githubDeliveryId,
          delivery.installation_id AS installationId,
          delivery.repository_id AS repositoryId, delivery.event_name AS eventName, delivery.action,
          delivery.subject_number AS subjectNumber, delivery.actor_id AS actorId,
          delivery.actor_login AS actorLogin, route.subject_type AS subjectType,
          route.route, route.authorization, delivery.payload_json AS payloadJson,
          delivery.payload_digest AS payloadDigest, delivery.received_at_ms AS receivedAtMs
        FROM deliveries AS delivery
        JOIN command_routes AS route ON route.delivery_id = delivery.id
        WHERE delivery.admission_state = 'pending' AND delivery.event_name = 'issue_comment'
          AND route.route IN ('review', 'triage')
          AND route.authorization IN ('pending', 'allowed')
        ORDER BY delivery.received_at_ms, delivery.id
        LIMIT ?`,
      )
      .all(limit)
      .map((row) => {
        const value = row as {
          readonly id: string;
          readonly githubDeliveryId: string;
          readonly installationId: string;
          readonly repositoryId: string;
          readonly eventName: "issue_comment";
          readonly action: string;
          readonly subjectNumber: number;
          readonly actorId: string;
          readonly actorLogin: string;
          readonly subjectType: "issue" | "pull_request";
          readonly route: "review" | "triage";
          readonly authorization: "pending" | "allowed";
          readonly payloadJson: string;
          readonly payloadDigest: string;
          readonly receivedAtMs: number;
        };
        const payload = parseJsonObject(value.payloadJson);
        if (digestJson(payload) !== value.payloadDigest) {
          throw new Error(`delivery ${value.id} payload digest is invalid`);
        }
        return deepFreeze({ ...value, payload });
      });
  }

  authorizeCommandRoute(command: AuthorizeCommandRoute): void {
    this.#database.transaction((input: AuthorizeCommandRoute) => {
      this.#assertOwnership();
      const updated = this.#database
        .prepare(
          `UPDATE command_routes SET authorization = ?, permission = ?, authorized_at_ms = ?
          WHERE delivery_id = ? AND authorization = 'pending'`,
        )
        .run(input.authorization, input.permission, input.authorizedAtMs, input.deliveryId);
      requireOneChange(updated.changes, `command route for ${input.deliveryId} is not pending`);
    })(command);
  }

  upsertAdmissionBatch(command: UpsertAdmissionBatch): DurableAdmissionBatch {
    return this.#database.transaction((input: UpsertAdmissionBatch) => {
      this.#assertOwnership();
      if (
        input.deliveryIds.length === 0 ||
        !input.deliveryIds.includes(input.selectedDeliveryId) ||
        !Number.isSafeInteger(input.debounceMs) ||
        input.debounceMs < 0 ||
        !Number.isSafeInteger(input.maxDebounceMs) ||
        input.maxDebounceMs < 1 ||
        !Number.isSafeInteger(input.manualSettleMs) ||
        input.manualSettleMs < 0
      ) {
        throw new Error("admission batch policy is invalid");
      }
      const deliveries = [...new Set(input.deliveryIds)].map((deliveryId) => {
        const row = this.#database
          .prepare(
            `SELECT id, installation_id AS installationId, repository_id AS repositoryId,
              subject_type AS subjectType, subject_number AS subjectNumber,
              event_name AS eventName, action, received_at_ms AS receivedAtMs
            FROM deliveries WHERE id = ? AND admission_state = 'pending'`,
          )
          .get(deliveryId) as
          | {
              readonly id: string;
              readonly installationId: string;
              readonly repositoryId: string;
              readonly subjectType: "issue" | "pull_request";
              readonly subjectNumber: number;
              readonly eventName: string;
              readonly action: string;
              readonly receivedAtMs: number;
            }
          | undefined;
        if (row === undefined) throw new Error(`delivery ${deliveryId} is not pending`);
        return row;
      });
      const selected = deliveries.find(({ id }) => id === input.selectedDeliveryId);
      if (selected === undefined) throw new Error("selected delivery is missing");
      const expectedSubject = input.workflow === "pull_request_review" ? "pull_request" : "issue";
      if (
        selected.subjectType !== expectedSubject ||
        deliveries.some(
          (delivery) =>
            delivery.installationId !== selected.installationId ||
            delivery.repositoryId !== selected.repositoryId ||
            delivery.subjectType !== selected.subjectType ||
            delivery.subjectNumber !== selected.subjectNumber,
        )
      ) {
        throw new Error("admission batch mixes subject authority");
      }
      const existing = this.#database
        .prepare(
          `SELECT id, first_receipt_at_ms AS firstReceiptAtMs,
            latest_receipt_at_ms AS latestReceiptAtMs,
            hard_deadline_at_ms AS hardDeadlineAtMs,
            selected_delivery_id AS selectedDeliveryId,
            selected_trigger_kind AS triggerKind
          FROM admission_batches
          WHERE installation_id = ? AND repository_id = ? AND workflow = ?
            AND subject_number = ? AND state = 'open'`,
        )
        .get(
          selected.installationId,
          selected.repositoryId,
          input.workflow,
          selected.subjectNumber,
        ) as
        | {
            readonly id: string;
            readonly firstReceiptAtMs: number;
            readonly latestReceiptAtMs: number;
            readonly hardDeadlineAtMs: number;
            readonly selectedDeliveryId: string;
            readonly triggerKind: "automatic" | "manual";
          }
        | undefined;
      const batchId = existing?.id ?? input.proposedBatchId;
      const firstReceiptAtMs =
        existing?.firstReceiptAtMs ??
        Math.min(...deliveries.map(({ receivedAtMs }) => receivedAtMs));
      const latestReceiptAtMs = Math.max(
        existing?.latestReceiptAtMs ?? 0,
        ...deliveries.map(({ receivedAtMs }) => receivedAtMs),
      );
      const hardDeadlineAtMs = existing?.hardDeadlineAtMs ?? firstReceiptAtMs + input.maxDebounceMs;
      if (existing === undefined) {
        const initialTerminal = deliveries
          .filter(({ action }) => action === "closed" || action === "converted_to_draft")
          .sort((left, right) => right.receivedAtMs - left.receivedAtMs)[0];
        const initialManualReceiptAtMs = deliveries
          .filter(({ eventName }) => eventName === "issue_comment")
          .reduce<number | null>(
            (latest, { receivedAtMs }) => Math.max(latest ?? receivedAtMs, receivedAtMs),
            null,
          );
        const initialTriggerKind =
          initialTerminal !== undefined || initialManualReceiptAtMs === null
            ? "automatic"
            : "manual";
        const initialQuietDeadlineAtMs = Math.min(
          initialTerminal !== undefined
            ? input.atMs
            : (initialManualReceiptAtMs ?? latestReceiptAtMs) +
                (initialTriggerKind === "manual" ? input.manualSettleMs : input.debounceMs),
          hardDeadlineAtMs,
        );
        this.#database
          .prepare(
            `INSERT INTO admission_batches (
              id, installation_id, repository_id, workflow, subject_type, subject_number,
              state, first_receipt_at_ms, latest_receipt_at_ms, quiet_deadline_at_ms,
              hard_deadline_at_ms, selected_delivery_id, selected_trigger_kind,
              created_at_ms, updated_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            batchId,
            selected.installationId,
            selected.repositoryId,
            input.workflow,
            selected.subjectType,
            selected.subjectNumber,
            firstReceiptAtMs,
            latestReceiptAtMs,
            initialQuietDeadlineAtMs,
            hardDeadlineAtMs,
            initialTerminal?.id ?? input.selectedDeliveryId,
            initialTriggerKind,
            input.atMs,
            input.atMs,
          );
      }
      for (const delivery of deliveries) {
        this.#database
          .prepare(
            `INSERT OR IGNORE INTO admission_batch_deliveries (
              batch_id, delivery_id, relation, linked_run_id, linked_at_ms
            ) VALUES (?, ?, ?, NULL, ?)`,
          )
          .run(
            batchId,
            delivery.id,
            delivery.eventName === "issue_comment" ? "manual" : "automatic",
            input.atMs,
          );
      }
      const manualReceiptAtMs = this.#database
        .prepare(
          `SELECT max(delivery.received_at_ms) FROM admission_batch_deliveries AS link
          JOIN deliveries AS delivery ON delivery.id = link.delivery_id
          WHERE link.batch_id = ? AND link.relation = 'manual'`,
        )
        .pluck()
        .get(batchId) as number | null;
      const terminalDelivery = deliveries
        .filter(({ action }) => action === "closed" || action === "converted_to_draft")
        .sort((left, right) => right.receivedAtMs - left.receivedAtMs)[0];
      const triggerKind: "automatic" | "manual" =
        terminalDelivery !== undefined || manualReceiptAtMs === null ? "automatic" : "manual";
      const selectedDeliveryId =
        terminalDelivery !== undefined
          ? terminalDelivery.id
          : triggerKind === "manual"
            ? (this.#database
                .prepare(
                  `SELECT delivery.id FROM admission_batch_deliveries AS link
                JOIN deliveries AS delivery ON delivery.id = link.delivery_id
                WHERE link.batch_id = ? AND link.relation = 'manual'
                ORDER BY delivery.received_at_ms DESC, delivery.id DESC LIMIT 1`,
                )
                .pluck()
                .get(batchId) as string)
            : input.selectedDeliveryId;
      const quietDeadlineAtMs = Math.min(
        terminalDelivery !== undefined
          ? input.atMs
          : (manualReceiptAtMs ?? latestReceiptAtMs) +
              (triggerKind === "manual" ? input.manualSettleMs : input.debounceMs),
        hardDeadlineAtMs,
      );
      this.#database
        .prepare(
          `UPDATE admission_batches SET latest_receipt_at_ms = ?, quiet_deadline_at_ms = ?,
            selected_delivery_id = ?, selected_trigger_kind = ?, updated_at_ms = ?
          WHERE id = ? AND state = 'open'`,
        )
        .run(
          latestReceiptAtMs,
          quietDeadlineAtMs,
          selectedDeliveryId,
          triggerKind,
          input.atMs,
          batchId,
        );
      const sequence = Number(
        this.#database
          .prepare("SELECT coalesce(max(sequence), 0) + 1 FROM admission_events WHERE batch_id = ?")
          .pluck()
          .get(batchId),
      );
      this.#database
        .prepare(
          `INSERT INTO admission_events (
            id, sequence, batch_id, delivery_id, installation_id, repository_id,
            workflow, subject_type, subject_number, event, action, duration_ms,
            item_count, occurred_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.eventId,
          sequence,
          batchId,
          selectedDeliveryId,
          selected.installationId,
          selected.repositoryId,
          input.workflow,
          selected.subjectType,
          selected.subjectNumber,
          existing === undefined ? "batch.opened" : "batch.extended",
          triggerKind === "manual" ? "manual.flush_pending" : "admission.queued",
          Math.max(0, quietDeadlineAtMs - input.atMs),
          deliveries.length,
          input.atMs,
        );
      const size = Number(
        this.#database
          .prepare("SELECT count(*) FROM admission_batch_deliveries WHERE batch_id = ?")
          .pluck()
          .get(batchId),
      );
      const operation: "opened" | "extended" = existing === undefined ? "opened" : "extended";
      return deepFreeze({
        id: batchId,
        operation,
        selectedDeliveryId,
        triggerKind,
        firstReceiptAtMs,
        latestReceiptAtMs,
        quietDeadlineAtMs,
        hardDeadlineAtMs,
        size,
      });
    })(command);
  }

  countRunModelInvocations(runId: string): number {
    this.#assertOwnership();
    return Number(
      this.#database
        .prepare("SELECT COUNT(*) FROM model_invocations WHERE run_id = ?")
        .pluck()
        .get(runId),
    );
  }

  recordReviewPassRejections(rows: readonly ReviewPassRejection[]): void {
    this.#database.transaction(() => {
      this.#assertOwnership();
      const insert = this.#database.prepare(
        `INSERT OR IGNORE INTO review_pass_rejections
          (id, run_id, attempt_id, pass_number, reason_code, detail_json, recorded_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const row of rows) {
        insert.run(
          `${row.runId}:${row.attemptId}:pass:${String(row.passNumber)}`,
          row.runId,
          row.attemptId,
          row.passNumber,
          row.reasonCode,
          JSON.stringify(row.detail),
          row.recordedAtMs,
        );
      }
    })();
  }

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
  }): void {
    this.#database.transaction(() => {
      this.#assertOwnership();
      const sequence = Number(
        this.#database
          .prepare("SELECT coalesce(max(sequence), 0) + 1 FROM admission_events WHERE batch_id = ?")
          .pluck()
          .get(input.batchId),
      );
      this.#database
        .prepare(
          `INSERT OR IGNORE INTO admission_events (
            id, sequence, batch_id, delivery_id, run_id, installation_id, repository_id,
            workflow, subject_type, subject_number, event, action, phase, reason_code,
            duration_ms, item_count, occurred_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          sequence,
          input.batchId,
          input.deliveryId,
          input.runId ?? null,
          input.installationId,
          input.repositoryId,
          input.workflow,
          input.subjectType,
          input.subjectNumber,
          input.event,
          input.action,
          input.phase ?? null,
          input.reasonCode ?? null,
          input.durationMs ?? null,
          input.itemCount ?? null,
          input.occurredAtMs,
        );
    })();
  }

  latestSubjectRun(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly subjectType: "issue" | "pull_request";
    readonly subjectNumber: number;
  }): { readonly runId: string; readonly createdAtMs: number } | null {
    this.#assertOwnership();
    const row = this.#database
      .prepare(
        `SELECT id AS runId, created_at_ms AS createdAtMs
        FROM runs WHERE installation_id = ? AND repository_id = ?
          AND subject_type = ? AND subject_number = ?
        ORDER BY created_at_ms DESC LIMIT 1`,
      )
      .get(input.installationId, input.repositoryId, input.subjectType, input.subjectNumber) as
      | { readonly runId: string; readonly createdAtMs: number }
      | undefined;
    return row === undefined ? null : deepFreeze(row);
  }

  getActiveSubjectRun(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly subjectType: "issue" | "pull_request";
    readonly subjectNumber: number;
    readonly runId?: string;
  }) {
    this.#assertOwnership();
    const row = this.#database
      .prepare(
        `SELECT id AS runId, state, state_version AS stateVersion,
          created_at_ms AS createdAtMs,
          base_sha AS baseSha, head_sha AS headSha,
          target_revision_digest AS targetRevisionDigest,
          policy_hash AS policyHash, configuration_hash AS configurationHash,
          duplicate_evidence_json AS duplicateEvidenceJson,
          duplicate_evidence_retrieved_at_ms AS duplicateEvidenceRetrievedAtMs
        FROM runs WHERE installation_id = ? AND repository_id = ? AND subject_type = ?
          AND subject_number = ?
          AND state IN ('queued', 'preparing', 'running', 'validating', 'publishing', 'completed')
          AND (? IS NULL OR id = ?)
        ORDER BY created_at_ms DESC LIMIT 1`,
      )
      .get(
        input.installationId,
        input.repositoryId,
        input.subjectType,
        input.subjectNumber,
        input.runId ?? null,
        input.runId ?? null,
      ) as
      | {
          readonly runId: string;
          readonly state:
            | "queued"
            | "preparing"
            | "running"
            | "validating"
            | "publishing"
            | "completed";
          readonly stateVersion: number;
          readonly createdAtMs: number;
          readonly baseSha: string;
          readonly headSha: string | null;
          readonly targetRevisionDigest: string | null;
          readonly policyHash: string;
          readonly configurationHash: string;
          readonly duplicateEvidenceJson: string | null;
          readonly duplicateEvidenceRetrievedAtMs: number | null;
        }
      | undefined;
    if (row === undefined) return null;
    if ((row.duplicateEvidenceJson === null) !== (row.duplicateEvidenceRetrievedAtMs === null)) {
      throw new Error("persisted run duplicate evidence is invalid");
    }
    return deepFreeze({
      ...row,
      duplicateEvidence:
        row.duplicateEvidenceJson === null
          ? null
          : parseDuplicateEvidence(row.duplicateEvidenceJson),
      duplicateEvidenceJson: undefined,
    });
  }

  joinManualDelivery(input: {
    readonly deliveryId: string;
    readonly runId: string;
    readonly eventId: string;
    readonly atMs: number;
  }): void {
    this.#database.transaction((value: typeof input) => {
      this.#assertOwnership();
      const delivery = this.#database
        .prepare(
          `SELECT installation_id AS installationId, repository_id AS repositoryId,
            subject_type AS subjectType, subject_number AS subjectNumber, received_at_ms AS receivedAtMs
          FROM deliveries WHERE id = ? AND admission_state = 'pending' AND event_name = 'issue_comment'`,
        )
        .get(value.deliveryId) as
        | (DeliveryIdentityRow & { readonly receivedAtMs: number })
        | undefined;
      if (delivery === undefined)
        throw new Error(`manual delivery ${value.deliveryId} is not pending`);
      const run = this.#database
        .prepare(
          `SELECT workflow FROM runs WHERE id = ? AND installation_id = ? AND repository_id = ?
            AND subject_type = ? AND subject_number = ?
            AND state IN ('queued', 'preparing', 'running', 'validating', 'publishing', 'completed')`,
        )
        .get(
          value.runId,
          delivery.installationId,
          delivery.repositoryId,
          delivery.subjectType,
          delivery.subjectNumber,
        ) as { readonly workflow: "pull_request_review" | "issue_triage" } | undefined;
      if (run === undefined) throw new Error(`run ${value.runId} is not active for manual join`);
      const openBatchId = this.#database
        .prepare(
          `SELECT id FROM admission_batches WHERE installation_id = ? AND repository_id = ?
            AND workflow = ? AND subject_number = ? AND state = 'open'`,
        )
        .pluck()
        .get(
          delivery.installationId,
          delivery.repositoryId,
          run.workflow,
          delivery.subjectNumber,
        ) as string | undefined;
      const batchId = openBatchId ?? `manual-join:${value.deliveryId}`;
      if (openBatchId === undefined) {
        this.#database
          .prepare(
            `INSERT INTO admission_batches (
              id, installation_id, repository_id, workflow, subject_type, subject_number,
              state, first_receipt_at_ms, latest_receipt_at_ms, quiet_deadline_at_ms,
              hard_deadline_at_ms, selected_delivery_id, selected_trigger_kind,
              terminal_reason, created_at_ms, updated_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, 'terminal', ?, ?, ?, ?, ?, 'manual',
              'manual_joined', ?, ?)`,
          )
          .run(
            batchId,
            delivery.installationId,
            delivery.repositoryId,
            run.workflow,
            delivery.subjectType,
            delivery.subjectNumber,
            delivery.receivedAtMs,
            delivery.receivedAtMs,
            delivery.receivedAtMs,
            delivery.receivedAtMs,
            value.deliveryId,
            value.atMs,
            value.atMs,
          );
      } else {
        this.#database
          .prepare(
            `UPDATE admission_batches SET state = 'terminal', selected_delivery_id = ?,
              selected_trigger_kind = 'manual', terminal_reason = 'manual_joined', updated_at_ms = ?
            WHERE id = ? AND state = 'open'`,
          )
          .run(value.deliveryId, value.atMs, batchId);
      }
      this.#database
        .prepare(
          `INSERT INTO admission_batch_deliveries (
            batch_id, delivery_id, relation, linked_run_id, linked_at_ms
          ) VALUES (?, ?, 'manual_joined', ?, ?)`,
        )
        .run(batchId, value.deliveryId, value.runId, value.atMs);
      this.#database
        .prepare(
          `UPDATE deliveries SET admission_state = 'decided', disposition = 'coalesced',
            surviving_run_id = ? WHERE id = ? AND admission_state = 'pending'`,
        )
        .run(value.runId, value.deliveryId);
      const sequence = Number(
        this.#database
          .prepare("SELECT coalesce(max(sequence), 0) + 1 FROM admission_events WHERE batch_id = ?")
          .pluck()
          .get(batchId),
      );
      this.#database
        .prepare(
          `INSERT INTO admission_events (
            id, sequence, batch_id, delivery_id, run_id, installation_id, repository_id,
            workflow, subject_type, subject_number, event, action, reason_code, occurred_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual.joined_active',
            'manual_joined', 'same_revision', ?)`,
        )
        .run(
          value.eventId,
          sequence,
          batchId,
          value.deliveryId,
          value.runId,
          delivery.installationId,
          delivery.repositoryId,
          run.workflow,
          delivery.subjectType,
          delivery.subjectNumber,
          value.atMs,
        );
    })(input);
  }

  terminalizeAdmissionBatch(input: {
    readonly batchId: string;
    readonly eventId: string;
    readonly reasonCode: string;
    readonly atMs: number;
  }): void {
    this.#database.transaction((value: typeof input) => {
      this.#assertOwnership();
      const batch = this.#database
        .prepare(
          `SELECT installation_id AS installationId, repository_id AS repositoryId,
            workflow, subject_type AS subjectType, subject_number AS subjectNumber, state
          FROM admission_batches WHERE id = ? AND state IN ('open', 'admitted')`,
        )
        .get(value.batchId) as
        | {
            readonly installationId: string;
            readonly repositoryId: string;
            readonly workflow: "pull_request_review" | "issue_triage";
            readonly subjectType: "pull_request" | "issue";
            readonly subjectNumber: number;
            readonly state: "open" | "admitted";
          }
        | undefined;
      if (batch === undefined) throw new Error(`admission batch ${value.batchId} is not active`);
      this.#database
        .prepare(
          `UPDATE admission_batches SET state = 'terminal', terminal_reason = ?, updated_at_ms = ?
          WHERE id = ? AND state IN ('open', 'admitted')`,
        )
        .run(value.reasonCode, value.atMs, value.batchId);
      const sequence = Number(
        this.#database
          .prepare("SELECT coalesce(max(sequence), 0) + 1 FROM admission_events WHERE batch_id = ?")
          .pluck()
          .get(value.batchId),
      );
      this.#database
        .prepare(
          `INSERT INTO admission_events (
            id, sequence, batch_id, installation_id, repository_id, workflow,
            subject_type, subject_number, event, action, reason_code, occurred_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'batch.terminal', ?, ?, ?)`,
        )
        .run(
          value.eventId,
          sequence,
          value.batchId,
          batch.installationId,
          batch.repositoryId,
          batch.workflow,
          batch.subjectType,
          batch.subjectNumber,
          batch.state === "admitted" ? "inference.completed" : "inference.skipped",
          value.reasonCode,
          value.atMs,
        );
    })(input);
  }

  failOpenAdmissionBatch(input: {
    readonly batchId: string;
    readonly eventId: string;
    readonly reasonCode: string;
    readonly atMs: number;
  }): boolean {
    return this.#database.transaction((value: typeof input) => {
      this.#assertOwnership();
      const batch = this.#database
        .prepare(
          `SELECT installation_id AS installationId, repository_id AS repositoryId,
            workflow, subject_type AS subjectType, subject_number AS subjectNumber
          FROM admission_batches WHERE id = ? AND state IN ('open', 'admitted')`,
        )
        .get(value.batchId) as
        | {
            readonly installationId: string;
            readonly repositoryId: string;
            readonly workflow: "pull_request_review" | "issue_triage";
            readonly subjectType: "pull_request" | "issue";
            readonly subjectNumber: number;
          }
        | undefined;
      if (batch === undefined) return false;
      this.#database
        .prepare(
          `UPDATE admission_batches SET state = 'terminal', terminal_reason = ?, updated_at_ms = ?
          WHERE id = ? AND state IN ('open', 'admitted')`,
        )
        .run(value.reasonCode, value.atMs, value.batchId);
      this.#database
        .prepare(
          `UPDATE deliveries SET admission_state = 'decided', disposition = 'ignored',
            reason_code = ?
          WHERE admission_state = 'pending' AND id IN (
            SELECT delivery_id FROM admission_batch_deliveries WHERE batch_id = ?
          )`,
        )
        .run(value.reasonCode, value.batchId);
      const sequence = Number(
        this.#database
          .prepare("SELECT coalesce(max(sequence), 0) + 1 FROM admission_events WHERE batch_id = ?")
          .pluck()
          .get(value.batchId),
      );
      this.#database
        .prepare(
          `INSERT INTO admission_events (
            id, sequence, batch_id, installation_id, repository_id, workflow,
            subject_type, subject_number, event, action, reason_code, occurred_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'batch.terminal', 'workflow.failed', ?, ?)`,
        )
        .run(
          value.eventId,
          sequence,
          value.batchId,
          batch.installationId,
          batch.repositoryId,
          batch.workflow,
          batch.subjectType,
          batch.subjectNumber,
          value.reasonCode,
          value.atMs,
        );
      return true;
    })(input);
  }

  failAdmissionBatchAndPlanRunStatusComment(input: {
    readonly batch: Parameters<CoordinatorRepository["failOpenAdmissionBatch"]>[0];
    readonly status: Parameters<CoordinatorRepository["planRunStatusComment"]>[0];
  }): RunStatusCommentRecord {
    return this.#database.transaction(() => {
      if (!this.failOpenAdmissionBatch(input.batch)) {
        throw new Error(`admission batch ${input.batch.batchId} is not active`);
      }
      return this.planRunStatusComment(input.status);
    })();
  }

  terminalizeCommandAndPlanRunStatusComment(input: {
    readonly reject?: RejectPublicationOutbox;
    readonly batch?: Parameters<CoordinatorRepository["terminalizeAdmissionBatch"]>[0];
    readonly deliveries: readonly DecideDelivery[];
    readonly status: Parameters<CoordinatorRepository["planRunStatusComment"]>[0];
  }): RunStatusCommentRecord {
    return this.#database.transaction(() => {
      if (input.reject !== undefined) this.rejectPublicationOutbox(input.reject);
      if (input.batch !== undefined) this.terminalizeAdmissionBatch(input.batch);
      for (const decision of input.deliveries) this.decideDelivery(decision);
      return this.planRunStatusComment(input.status);
    })();
  }

  joinManualDeliveryAndPlanRunStatusComment(input: {
    readonly join: Parameters<CoordinatorRepository["joinManualDelivery"]>[0];
    readonly status: Parameters<CoordinatorRepository["planRunStatusComment"]>[0];
  }): RunStatusCommentRecord {
    return this.#database.transaction(() => {
      this.joinManualDelivery(input.join);
      return this.planRunStatusComment(input.status);
    })();
  }

  reconcileOrphanModelInvocations(atMs: number): number {
    return this.#database.transaction((finishedAtMs: number) => {
      this.#assertOwnership();
      if (!Number.isSafeInteger(finishedAtMs) || finishedAtMs < 0) {
        throw new Error("invocation reconciliation time is invalid");
      }
      this.#database
        .prepare(
          `UPDATE review_analysis_records SET analysis_status = 'failed',
            analysis_reason = 'coordinator_interrupted', finished_at_ms = ?
          WHERE analysis_status = 'running' AND invocation_id IN (
            SELECT invocation.id FROM model_invocations AS invocation
            WHERE invocation.state = 'reserved' AND NOT EXISTS (
              SELECT 1 FROM runs WHERE runs.id = invocation.run_id AND runs.state = 'running'
            )
          )`,
        )
        .run(finishedAtMs);
      return this.#database
        .prepare(
          `UPDATE model_invocations SET state = 'failed', usage_status = 'unavailable',
            failure_code = 'coordinator_interrupted', finished_at_ms = ?
          WHERE state = 'reserved' AND NOT EXISTS (
            SELECT 1 FROM runs
            WHERE runs.id = model_invocations.run_id AND runs.state = 'running'
          )`,
        )
        .run(finishedAtMs).changes;
    })(atMs);
  }

  #recoverInterruptedRun(
    row: InterruptedRunIdentity,
    reasonCode: string,
    outcome: InterruptedRunRecovery["outcome"] = "failed",
  ): InterruptedRunRecovery {
    return {
      runId: row.runId,
      installationId: row.installationId,
      repositoryId: row.repositoryId,
      workflow: row.workflow,
      subjectType: row.subjectType,
      subjectNumber: row.subjectNumber,
      commandDeliveryId: row.deliveryEventName === "issue_comment" ? row.deliveryId : null,
      reasonCode,
      outcome,
    };
  }

  reconcileInterruptedModelRuns(
    atMs: number,
    planStatus?: (
      run: InterruptedRunRecovery,
      atMs: number,
    ) => Parameters<CoordinatorRepository["planRunStatusComment"]>[0],
  ): readonly InterruptedRunRecovery[] {
    return this.#database.transaction((recoveredAtMs: number) => {
      this.#assertOwnership();
      const terminate = (row: InterruptedRunIdentity): void => {
        const recovery = this.#recoverInterruptedRun(row, "shutdown");
        if (planStatus !== undefined)
          this.planRunStatusComment(planStatus(recovery, recoveredAtMs));
        recovered.push(recovery);
      };
      const rows = this.#database
        .prepare(
          `SELECT run.id AS runId, run.installation_id AS installationId,
            run.repository_id AS repositoryId, run.workflow,
            run.subject_type AS subjectType, run.subject_number AS subjectNumber,
            run.delivery_id AS deliveryId, delivery.event_name AS deliveryEventName,
            run.state_version AS stateVersion, run.base_sha AS baseSha,
            run.head_sha AS headSha, run.merge_base_sha AS mergeBaseSha,
            run.policy_hash AS policyHash, attempt.id AS attemptId,
            invocation.id AS invocationId, invocation.state AS invocationState,
            invocation.response_digest AS invocationResponseDigest,
            invocation.accepted_output_json AS acceptedOutputJson
          FROM runs AS run
          JOIN deliveries AS delivery ON delivery.id = run.delivery_id
          JOIN attempts AS attempt ON attempt.run_id = run.id
            AND attempt.state IN ('running', 'queued')
          LEFT JOIN model_invocations AS invocation ON invocation.id = (
            SELECT candidate.id FROM model_invocations AS candidate
            WHERE candidate.run_id = run.id AND (
              candidate.state = 'reserved' OR
              (candidate.state = 'completed' AND candidate.accepted_output_json IS NOT NULL)
            )
            ORDER BY candidate.finished_at_ms DESC, candidate.reserved_at_ms DESC LIMIT 1
          )
          WHERE run.state = 'running'
          ORDER BY run.created_at_ms, run.id`,
        )
        .all() as Array<
        InterruptedRunIdentity & {
          readonly stateVersion: number;
          readonly baseSha: string;
          readonly headSha: string | null;
          readonly mergeBaseSha: string | null;
          readonly policyHash: string;
          readonly attemptId: string;
          readonly invocationId: string | null;
          readonly invocationState: "reserved" | "completed" | null;
          readonly invocationResponseDigest: string | null;
          readonly acceptedOutputJson: string | null;
        }
      >;
      const resumed = new Set<string>();
      const recovered: InterruptedRunRecovery[] = [];
      for (const row of rows) {
        if (
          row.workflow === "issue_triage" &&
          row.invocationState === "completed" &&
          row.invocationResponseDigest !== null &&
          row.acceptedOutputJson !== null &&
          digestJson(parseJsonObject(row.acceptedOutputJson)) === row.invocationResponseDigest
        ) {
          requireOneChange(
            this.#database
              .prepare(
                `UPDATE attempts SET state = 'completed', result_digest = ?, finished_at_ms = ?
                WHERE id = ? AND run_id = ? AND state IN ('running', 'queued')`,
              )
              .run(row.invocationResponseDigest, recoveredAtMs, row.attemptId, row.runId).changes,
            `interrupted Issue attempt ${row.attemptId} changed during recovery`,
          );
          this.#insertRunEvent({
            eventId: randomUUID(),
            runId: row.runId,
            sequence: row.stateVersion + 1,
            eventKind: "transition",
            fromState: "running",
            toState: "validating",
            reasonCode: null,
            attemptId: row.attemptId,
            observation: {
              baseSha: row.baseSha,
              headSha: row.headSha,
              mergeBaseSha: row.mergeBaseSha,
              policyHash: row.policyHash,
              targetEligible: true,
            },
            atMs: recoveredAtMs,
          });
          requireOneChange(
            this.#database
              .prepare(
                `UPDATE runs SET state = 'validating', state_version = state_version + 1,
                  result_digest = ?, updated_at_ms = ?, lease_owner = NULL,
                  lease_expires_at_ms = NULL
                WHERE id = ? AND state = 'running' AND state_version = ?`,
              )
              .run(row.invocationResponseDigest, recoveredAtMs, row.runId, row.stateVersion)
              .changes,
            `interrupted Issue run ${row.runId} changed during recovery`,
          );
          resumed.add(row.runId);
          continue;
        }
        if (row.invocationId !== null) {
          this.#database
            .prepare(
              `UPDATE review_analysis_records SET analysis_status = 'incomplete',
                analysis_reason = 'shutdown', finished_at_ms = ?
              WHERE invocation_id = ? AND analysis_status = 'running'`,
            )
            .run(recoveredAtMs, row.invocationId);
          requireOneChange(
            this.#database
              .prepare(
                `UPDATE model_invocations SET state = 'cancelled',
                  usage_status = 'unavailable_after_cancel', failure_code = 'shutdown',
                  terminal_reason = 'shutdown', cancel_requested_at_ms = ?, finished_at_ms = ?
                WHERE id = ? AND state = 'reserved'`,
              )
              .run(recoveredAtMs, recoveredAtMs, row.invocationId).changes,
            `interrupted model invocation ${row.invocationId} changed during recovery`,
          );
        }
        requireOneChange(
          this.#database
            .prepare(
              `UPDATE attempts SET state = 'cancelled', failure_class = 'engine',
                reason_code = 'shutdown', finished_at_ms = ?
              WHERE id = ? AND run_id = ? AND state IN ('running', 'queued')`,
            )
            .run(recoveredAtMs, row.attemptId, row.runId).changes,
          `interrupted attempt ${row.attemptId} changed during recovery`,
        );
        this.#insertRunEvent({
          eventId: randomUUID(),
          runId: row.runId,
          sequence: row.stateVersion + 1,
          eventKind: "transition",
          fromState: "running",
          toState: "cancelled",
          reasonCode: "shutdown",
          attemptId: row.attemptId,
          observation: {
            baseSha: row.baseSha,
            headSha: row.headSha,
            mergeBaseSha: row.mergeBaseSha,
            policyHash: row.policyHash,
            targetEligible: true,
          },
          atMs: recoveredAtMs,
        });
        requireOneChange(
          this.#database
            .prepare(
              `UPDATE runs SET state = 'cancelled', state_version = state_version + 1,
                reason_code = 'shutdown', completed_at_ms = ?, updated_at_ms = ?,
                lease_owner = NULL, lease_expires_at_ms = NULL
              WHERE id = ? AND state = 'running' AND state_version = ?`,
            )
            .run(recoveredAtMs, recoveredAtMs, row.runId, row.stateVersion).changes,
          `interrupted run ${row.runId} changed during recovery`,
        );
        this.#database
          .prepare(
            `UPDATE admission_batches SET state = 'terminal', terminal_reason = 'shutdown',
              updated_at_ms = ? WHERE admitted_run_id = ? AND state = 'admitted'`,
          )
          .run(recoveredAtMs, row.runId);
        terminate(row);
      }
      const validatingRows = this.#database
        .prepare(
          `SELECT run.id AS runId, run.installation_id AS installationId,
            run.repository_id AS repositoryId, run.workflow, run.subject_type AS subjectType,
            run.subject_number AS subjectNumber, run.delivery_id AS deliveryId,
            delivery.event_name AS deliveryEventName, run.state_version AS stateVersion,
            run.base_sha AS baseSha, run.head_sha AS headSha, run.merge_base_sha AS mergeBaseSha,
            run.policy_hash AS policyHash
          FROM runs AS run
          JOIN deliveries AS delivery ON delivery.id = run.delivery_id
          WHERE run.state = 'validating'
          ORDER BY run.created_at_ms, run.id`,
        )
        .all() as Array<
        InterruptedRunIdentity & {
          readonly stateVersion: number;
          readonly baseSha: string;
          readonly headSha: string | null;
          readonly mergeBaseSha: string | null;
          readonly policyHash: string;
        }
      >;
      for (const row of validatingRows) {
        if (resumed.has(row.runId)) continue;
        this.#insertRunEvent({
          eventId: randomUUID(),
          runId: row.runId,
          sequence: row.stateVersion + 1,
          eventKind: "transition",
          fromState: "validating",
          toState: "cancelled",
          reasonCode: "shutdown",
          attemptId: null,
          observation: {
            baseSha: row.baseSha,
            headSha: row.headSha,
            mergeBaseSha: row.mergeBaseSha,
            policyHash: row.policyHash,
            targetEligible: true,
          },
          atMs: recoveredAtMs,
        });
        requireOneChange(
          this.#database
            .prepare(
              `UPDATE runs SET state = 'cancelled', state_version = state_version + 1,
                reason_code = 'shutdown', completed_at_ms = ?, updated_at_ms = ?,
                lease_owner = NULL, lease_expires_at_ms = NULL
              WHERE id = ? AND state = 'validating' AND state_version = ?`,
            )
            .run(recoveredAtMs, recoveredAtMs, row.runId, row.stateVersion).changes,
          `interrupted validating run ${row.runId} changed during recovery`,
        );
        this.#database
          .prepare(
            `UPDATE admission_batches SET state = 'terminal', terminal_reason = 'shutdown',
              updated_at_ms = ? WHERE admitted_run_id = ? AND state = 'admitted'`,
          )
          .run(recoveredAtMs, row.runId);
        terminate(row);
      }
      return deepFreeze(recovered);
    })(atMs);
  }

  admitSubjectBatch(command: AdmitSubjectBatch): readonly string[] {
    return this.#database.transaction((input: AdmitSubjectBatch) => {
      this.#assertOwnership();
      const delivery = this.#database
        .prepare(
          `SELECT installation_id AS installationId, repository_id AS repositoryId,
            subject_type AS subjectType, subject_number AS subjectNumber
          FROM deliveries WHERE id = ? AND admission_state = 'pending'`,
        )
        .get(input.deliveryId) as DeliveryIdentityRow | undefined;
      if (delivery === undefined) throw new Error(`delivery ${input.deliveryId} is not pending`);
      if (
        (delivery.subjectType === "pull_request" && input.run.workflow !== "pull_request_review") ||
        (delivery.subjectType === "issue" && input.run.workflow !== "issue_triage")
      ) {
        throw new Error("delivery subject does not match its workflow");
      }
      const activeRuns = this.#database
        .prepare(
          `SELECT id, state, state_version AS stateVersion, base_sha AS baseSha,
            head_sha AS headSha, merge_base_sha AS mergeBaseSha, policy_hash AS policyHash
          FROM runs WHERE installation_id = ? AND repository_id = ?
            AND subject_type = ? AND subject_number = ?
            AND state IN ('queued', 'preparing', 'running', 'validating', 'publishing')`,
        )
        .all(
          delivery.installationId,
          delivery.repositoryId,
          delivery.subjectType,
          delivery.subjectNumber,
        ) as Array<{
        readonly id: string;
        readonly state: string;
        readonly stateVersion: number;
        readonly baseSha: string;
        readonly headSha: string | null;
        readonly mergeBaseSha: string | null;
        readonly policyHash: string;
      }>;
      for (const active of activeRuns) {
        const mutationInFlight = this.#database
          .prepare(
            `SELECT 1 FROM publication_outbox
            WHERE run_id = ? AND state = 'leased' LIMIT 1`,
          )
          .pluck()
          .get(active.id);
        if (mutationInFlight !== undefined) {
          throw new Error(`subject publication mutation is in flight for run ${active.id}`);
        }
        this.#database
          .prepare(
            `UPDATE attempts SET state = 'cancelled', reason_code = ?, finished_at_ms = ?
            WHERE run_id = ? AND state IN ('queued', 'running')`,
          )
          .run(input.supersedeReason, input.atMs, active.id);
        this.#database
          .prepare(
            `UPDATE publication_outbox SET state = 'terminal_failed', last_error = ?,
              lease_owner = NULL, lease_token = NULL, lease_expires_at_ms = NULL,
              updated_at_ms = ?
            WHERE run_id = ? AND state IN ('pending', 'leased', 'retryable_failed')`,
          )
          .run(input.supersedeReason, input.atMs, active.id);
        this.#database
          .prepare(
            `UPDATE publications SET state = 'failed', updated_at_ms = ?
            WHERE run_id = ? AND state = 'planned'`,
          )
          .run(input.atMs, active.id);
        this.#database
          .prepare(
            `INSERT INTO run_transition_events (
              id, run_id, sequence, event_kind, from_state, to_state, reason_code,
              attempt_id, observed_base_sha, observed_head_sha, observed_merge_base_sha,
              observed_policy_hash, target_eligible, occurred_at_ms
            ) VALUES (?, ?, ?, 'transition', ?, 'superseded', ?, NULL, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            randomUUID(),
            active.id,
            active.stateVersion + 1,
            active.state,
            input.supersedeReason,
            active.baseSha,
            active.headSha,
            active.mergeBaseSha,
            active.policyHash,
            input.supersedeReason === "target_ineligible" ? 0 : 1,
            input.atMs,
          );
        this.#database
          .prepare(
            `UPDATE runs SET state = 'superseded', state_version = state_version + 1,
              reason_code = ?, lease_owner = NULL, lease_expires_at_ms = NULL,
              completed_at_ms = ?, updated_at_ms = ?
            WHERE id = ? AND state = ? AND state_version = ?`,
          )
          .run(
            input.supersedeReason,
            input.atMs,
            input.atMs,
            active.id,
            active.state,
            active.stateVersion,
          );
      }
      const admitted = this.#database
        .prepare(
          `UPDATE deliveries SET admission_state = 'decided', disposition = 'admitted',
            policy_hash = ?, debounce_key = ?
          WHERE id = ? AND admission_state = 'pending'`,
        )
        .run(input.run.policyHash, input.debounceKey, input.deliveryId);
      requireOneChange(admitted.changes, `delivery ${input.deliveryId} is not pending`);
      const run = input.run;
      if (
        (run.duplicateEvidence === undefined) !==
          (run.duplicateEvidenceRetrievedAtMs === undefined) ||
        (run.duplicateEvidence !== undefined && !isDuplicateEvidenceList(run.duplicateEvidence)) ||
        (run.duplicateEvidenceRetrievedAtMs !== undefined &&
          (!Number.isSafeInteger(run.duplicateEvidenceRetrievedAtMs) ||
            run.duplicateEvidenceRetrievedAtMs < 0))
      ) {
        throw new Error("admitted run duplicate evidence is invalid");
      }
      const inserted = this.#database
        .prepare(
          `INSERT INTO runs (
            id, delivery_id, workflow, installation_id, repository_id,
            subject_type, subject_number, state, max_attempts, max_retry_backoff_ms,
            base_sha, head_sha, merge_base_sha, policy_hash, configuration_hash,
            idempotency_key, budgets_json, context_manifest_digest, target_revision_digest,
            effective_output_language, project_key, project_organization,
            project_control_repository_id, project_source_sha, project_schema_digest,
            project_manifest_digest, project_resolution_digest, project_ownership_reason,
            duplicate_evidence_json, duplicate_evidence_retrieved_at_ms,
            available_at_ms, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          run.id,
          input.deliveryId,
          run.workflow,
          delivery.installationId,
          delivery.repositoryId,
          delivery.subjectType,
          delivery.subjectNumber,
          run.maxAttempts,
          run.maxRetryBackoffMs,
          run.baseSha,
          run.headSha,
          run.mergeBaseSha,
          run.policyHash,
          run.configurationHash,
          run.idempotencyKey,
          JSON.stringify(run.budgets),
          run.contextManifestDigest,
          run.targetRevisionDigest ?? null,
          run.effectiveOutputLanguage ?? null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          run.duplicateEvidence === undefined ? null : JSON.stringify(run.duplicateEvidence),
          run.duplicateEvidenceRetrievedAtMs ?? null,
          run.availableAtMs,
          run.createdAtMs,
          run.createdAtMs,
        );
      requireOneChange(inserted.changes, `run ${run.id} was not admitted`);
      for (const deliveryId of new Set(input.coalescedDeliveryIds)) {
        if (deliveryId === input.deliveryId)
          throw new Error("latest delivery cannot coalesce itself");
        const coalesced = this.#database
          .prepare(
            `UPDATE deliveries SET admission_state = 'decided', disposition = 'coalesced',
              policy_hash = ?, debounce_key = ?, surviving_run_id = ?
            WHERE id = ? AND admission_state = 'pending' AND installation_id = ?
              AND repository_id = ? AND subject_type = ? AND subject_number = ?`,
          )
          .run(
            run.policyHash,
            input.debounceKey,
            run.id,
            deliveryId,
            delivery.installationId,
            delivery.repositoryId,
            delivery.subjectType,
            delivery.subjectNumber,
          );
        requireOneChange(coalesced.changes, `delivery ${deliveryId} was not coalesced`);
      }
      this.#database
        .prepare(
          `UPDATE deliveries SET admission_state = 'decided', disposition = 'coalesced',
            policy_hash = ?, debounce_key = ?, surviving_run_id = ?
          WHERE admission_state = 'pending' AND id <> ? AND installation_id = ?
            AND repository_id = ? AND subject_type = ? AND subject_number = ? AND (
              (event_name = 'issues' AND action IN (${issueSemanticActionPlaceholders})) OR
              (event_name = 'pull_request' AND action IN (
                'opened', 'edited', 'reopened', 'ready_for_review', 'converted_to_draft',
                'synchronize', 'closed'
              )) OR
              (event_name = 'issue_comment' AND EXISTS (
                SELECT 1 FROM command_routes AS route
                WHERE route.delivery_id = deliveries.id AND route.route = 'review'
                  AND route.authorization = 'allowed'
              ))
            )`,
        )
        .run(
          run.policyHash,
          input.debounceKey,
          run.id,
          input.deliveryId,
          delivery.installationId,
          delivery.repositoryId,
          delivery.subjectType,
          delivery.subjectNumber,
          ...issueSemanticActions,
        );
      if (input.admissionBatchId !== undefined) {
        const batch = this.#database
          .prepare(
            `UPDATE admission_batches SET state = 'admitted', admitted_run_id = ?, updated_at_ms = ?
            WHERE id = ? AND state = 'open' AND selected_delivery_id = ?`,
          )
          .run(run.id, input.atMs, input.admissionBatchId, input.deliveryId);
        requireOneChange(batch.changes, `admission batch ${input.admissionBatchId} was not open`);
        this.#database
          .prepare(
            `UPDATE admission_batch_deliveries SET relation = 'coalesced', linked_run_id = ?
            WHERE batch_id = ? AND delivery_id <> ?`,
          )
          .run(run.id, input.admissionBatchId, input.deliveryId);
        this.#database
          .prepare(
            `UPDATE admission_batch_deliveries SET relation = 'selected', linked_run_id = ?
            WHERE batch_id = ? AND delivery_id = ?`,
          )
          .run(run.id, input.admissionBatchId, input.deliveryId);
        const sequence = Number(
          this.#database
            .prepare(
              "SELECT coalesce(max(sequence), 0) + 1 FROM admission_events WHERE batch_id = ?",
            )
            .pluck()
            .get(input.admissionBatchId),
        );
        this.#database
          .prepare(
            `INSERT INTO admission_events (
              id, sequence, batch_id, delivery_id, run_id, installation_id, repository_id,
              workflow, subject_type, subject_number, event, action, item_count, occurred_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'batch.selected', 'admitted', ?, ?)`,
          )
          .run(
            `${input.admissionBatchId}:selected:${run.id}`,
            sequence,
            input.admissionBatchId,
            input.deliveryId,
            run.id,
            delivery.installationId,
            delivery.repositoryId,
            run.workflow,
            delivery.subjectType,
            delivery.subjectNumber,
            input.coalescedDeliveryIds.length + 1,
            input.atMs,
          );
      }
      return activeRuns.map(({ id }) => id);
    })(command);
  }

  terminateSubjectRuns(
    command: TerminateSubjectRuns,
    planStatus?: (
      run: InterruptedRunRecovery,
      atMs: number,
    ) => Parameters<CoordinatorRepository["planRunStatusComment"]>[0] | null,
  ): readonly string[] {
    return this.#database.transaction((input: TerminateSubjectRuns) => {
      this.#assertOwnership();
      const activeRuns = this.#database
        .prepare(
          `SELECT run.id, run.state, run.state_version AS stateVersion, run.base_sha AS baseSha,
            run.head_sha AS headSha, run.merge_base_sha AS mergeBaseSha,
            run.policy_hash AS policyHash, run.workflow, run.delivery_id AS deliveryId,
            delivery.event_name AS deliveryEventName
          FROM runs AS run
          JOIN deliveries AS delivery ON delivery.id = run.delivery_id
          WHERE run.installation_id = ? AND run.repository_id = ?
            AND run.subject_type = ? AND run.subject_number = ?
            AND run.state IN ('queued', 'preparing', 'running', 'validating', 'publishing')`,
        )
        .all(
          input.installationId,
          input.repositoryId,
          input.subjectType,
          input.subjectNumber,
        ) as Array<{
        readonly id: string;
        readonly state: string;
        readonly stateVersion: number;
        readonly baseSha: string;
        readonly headSha: string | null;
        readonly mergeBaseSha: string | null;
        readonly policyHash: string;
        readonly workflow: InterruptedRunRecovery["workflow"];
        readonly deliveryId: string;
        readonly deliveryEventName: string;
      }>;
      for (const active of activeRuns) {
        const mutationInFlight = this.#database
          .prepare(
            `SELECT 1 FROM publication_outbox
            WHERE run_id = ? AND state = 'leased' LIMIT 1`,
          )
          .pluck()
          .get(active.id);
        if (mutationInFlight !== undefined) continue;
        this.#database
          .prepare(
            `UPDATE attempts SET state = 'cancelled', reason_code = ?, finished_at_ms = ?
            WHERE run_id = ? AND state IN ('queued', 'running')`,
          )
          .run(input.reason, input.atMs, active.id);
        this.#database
          .prepare(
            `UPDATE publication_outbox SET state = 'terminal_failed', last_error = ?,
              lease_owner = NULL, lease_token = NULL, lease_expires_at_ms = NULL,
              updated_at_ms = ?
            WHERE run_id = ? AND state IN ('pending', 'leased', 'retryable_failed')`,
          )
          .run(input.reason, input.atMs, active.id);
        this.#database
          .prepare(
            `UPDATE publications SET state = 'failed', updated_at_ms = ? WHERE run_id = ? AND state = 'planned'`,
          )
          .run(input.atMs, active.id);
        this.#database
          .prepare(
            `INSERT INTO run_transition_events (
              id, run_id, sequence, event_kind, from_state, to_state, reason_code,
              attempt_id, observed_base_sha, observed_head_sha, observed_merge_base_sha,
              observed_policy_hash, target_eligible, occurred_at_ms
            ) VALUES (?, ?, ?, 'transition', ?, 'superseded', ?, NULL, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            randomUUID(),
            active.id,
            active.stateVersion + 1,
            active.state,
            input.reason,
            active.baseSha,
            active.headSha,
            active.mergeBaseSha,
            active.policyHash,
            input.reason === "target_ineligible" ? 0 : 1,
            input.atMs,
          );
        const updated = this.#database
          .prepare(
            `UPDATE runs SET state = 'superseded', state_version = state_version + 1,
              reason_code = ?, lease_owner = NULL, lease_expires_at_ms = NULL,
              completed_at_ms = ?, updated_at_ms = ?
            WHERE id = ? AND state = ? AND state_version = ?`,
          )
          .run(input.reason, input.atMs, input.atMs, active.id, active.state, active.stateVersion);
        requireOneChange(updated.changes, `active run ${active.id} changed during termination`);
        if (planStatus !== undefined && active.deliveryEventName === "issue_comment") {
          const recovery = this.#recoverInterruptedRun(
            {
              runId: active.id,
              installationId: input.installationId,
              repositoryId: input.repositoryId,
              workflow: active.workflow,
              subjectType: input.subjectType,
              subjectNumber: input.subjectNumber,
              deliveryId: active.deliveryId,
              deliveryEventName: active.deliveryEventName,
              reasonCode: input.reason,
            },
            input.reason,
            "cancelled",
          );
          const status = planStatus(recovery, input.atMs);
          if (status !== null) this.planRunStatusComment(status);
        }
      }
      return activeRuns.map(({ id }) => id);
    })(command);
  }

  reclaimInterruptedMutationLeases(atMs: number): {
    readonly publicationOutbox: number;
    readonly runStatusComments: number;
  } {
    return this.#database.transaction((reclaimedAtMs: number) => {
      this.#assertOwnership();
      if (!Number.isSafeInteger(reclaimedAtMs) || reclaimedAtMs < 0) {
        throw new Error("mutation lease recovery requires a valid timestamp");
      }
      const publicationOutbox = this.#database
        .prepare(
          `UPDATE publication_outbox SET lease_expires_at_ms = ?, updated_at_ms = ?
          WHERE state = 'leased' AND lease_expires_at_ms > ?`,
        )
        .run(reclaimedAtMs, reclaimedAtMs, reclaimedAtMs).changes;
      const runStatusComments = this.#database
        .prepare(
          `UPDATE run_status_comments SET lease_expires_at_ms = ?, updated_at_ms = ?
          WHERE lease_owner IS NOT NULL AND lease_expires_at_ms > ?`,
        )
        .run(reclaimedAtMs, reclaimedAtMs, reclaimedAtMs).changes;
      return { publicationOutbox, runStatusComments };
    })(atMs);
  }

  hasLeasedSubjectPublication(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly subjectType: "issue" | "pull_request";
    readonly subjectNumber: number;
  }): boolean {
    this.#assertOwnership();
    return (
      this.#database
        .prepare(
          `SELECT 1 FROM publication_outbox AS outbox
          JOIN runs AS run ON run.id = outbox.run_id
          WHERE run.installation_id = ? AND run.repository_id = ?
            AND run.subject_type = ? AND run.subject_number = ?
            AND outbox.state = 'leased' LIMIT 1`,
        )
        .pluck()
        .get(input.installationId, input.repositoryId, input.subjectType, input.subjectNumber) !==
      undefined
    );
  }

  // The run number promises correspondence with visible comments, so it counts runs whose review
  // actually reached GitHub, not attempts: `planned` and `failed` have no artifact.
  countPublishedReviewRuns(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly subjectNumber: number;
    readonly excludingRunId: string;
  }): number {
    this.#assertOwnership();
    return this.#database
      .prepare(
        `SELECT count(DISTINCT run_id) FROM publications
        WHERE installation_id = ? AND repository_id = ? AND subject_number = ?
          AND kind = 'review' AND github_artifact_id IS NOT NULL
          AND state IN ('active', 'superseded', 'dismissed') AND run_id <> ?`,
      )
      .pluck()
      .get(
        input.installationId,
        input.repositoryId,
        input.subjectNumber,
        input.excludingRunId,
      ) as number;
  }

  listPriorSubjectFindings(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly subjectNumber: number;
    readonly excludingRunId: string;
  }): PriorSubjectFindings {
    this.#assertOwnership();
    const priorHeadSha =
      (this.#database
        .prepare(
          `SELECT head_sha FROM publications
          WHERE installation_id = ? AND repository_id = ? AND subject_number = ?
            AND kind = 'review' AND github_artifact_id IS NOT NULL
            AND state IN ('active', 'superseded', 'dismissed') AND run_id <> ?
          ORDER BY created_at_ms DESC, id DESC LIMIT 1`,
        )
        .pluck()
        .get(input.installationId, input.repositoryId, input.subjectNumber, input.excludingRunId) as
        | string
        | undefined) ?? null;
    // A prior run is defined by a delivered review publication, not by run state: otherwise prior
    // findings would include runs the PR reader never saw.
    const rows = this.#database
      .prepare(
        `SELECT fingerprint, category, title, locationJson, claim, remoteCommentId,
          priorRunId, priorHeadSha, priorRunCreatedAtMs
        FROM (
          SELECT finding.normalized_fingerprint AS fingerprint,
            finding.category AS category,
            finding.title AS title,
            finding.location_json AS locationJson,
            finding.body AS claim,
            (SELECT artifact.comment_id FROM finding_inline_artifacts AS artifact
              WHERE artifact.finding_id = finding.finding_id
                AND artifact.installation_id = run.installation_id
                AND artifact.repository_id = run.repository_id
                AND artifact.subject_number = run.subject_number
              ORDER BY artifact.updated_at_ms DESC, artifact.head_sha DESC LIMIT 1
            ) AS remoteCommentId,
            run.id AS priorRunId,
            run.created_at_ms AS priorRunCreatedAtMs,
            publication.head_sha AS priorHeadSha,
            row_number() OVER (
              PARTITION BY finding.normalized_fingerprint
              ORDER BY run.created_at_ms DESC, run.id DESC
            ) AS ordinal
          FROM findings AS finding
          JOIN runs AS run ON run.id = finding.run_id
          JOIN publications AS publication ON publication.run_id = run.id
            AND publication.kind = 'review' AND publication.github_artifact_id IS NOT NULL
            AND publication.state IN ('active', 'superseded', 'dismissed')
          WHERE run.installation_id = ? AND run.repository_id = ?
            AND run.subject_number = ? AND run.subject_type = 'pull_request'
            AND run.workflow = 'pull_request_review' AND run.id <> ?
            ${judgedFindingSql}
        )
        WHERE ordinal = 1
        ORDER BY locationJson, category, fingerprint`,
      )
      .all(
        input.installationId,
        input.repositoryId,
        input.subjectNumber,
        input.excludingRunId,
      ) as readonly (Omit<PriorSubjectFinding, "location"> & {
      readonly locationJson: string;
      readonly priorRunCreatedAtMs: number;
    })[];
    // A prior finding that received a fate in a later published run is no longer prior: that run
    // closed it (fixed, withdrawn) or republished its area, and from then on that run's own
    // finding speaks for it.
    const laterWords = this.#database
      .prepare(
        `SELECT run.id AS runId, run.created_at_ms AS createdAtMs,
          'finding' AS kind, finding.category AS category, finding.location_json AS locationJson,
          NULL AS fingerprint
        FROM findings AS finding
        JOIN runs AS run ON run.id = finding.run_id
        WHERE run.id IN (${publishedSubjectRunsSql})
          ${judgedFindingSql}
        UNION ALL
        SELECT run.id, run.created_at_ms, 'closing', NULL, NULL,
          json_extract(status.value, '$.fingerprint')
        FROM review_snapshots AS snapshot
        JOIN runs AS run ON run.id = snapshot.run_id,
          json_each(snapshot.snapshot_json, '$.review.prior_finding_statuses') AS status
        WHERE run.id IN (${publishedSubjectRunsSql})
          AND json_extract(status.value, '$.status') IN ('fixed', 'withdrawn')`,
      )
      .all(...publishedSubjectRunsArgs(input), ...publishedSubjectRunsArgs(input)) as readonly {
      readonly runId: string;
      readonly createdAtMs: number;
      readonly kind: "finding" | "closing";
      readonly category: PriorSubjectFinding["category"] | null;
      readonly locationJson: string | null;
      readonly fingerprint: string | null;
    }[];
    const answeredLater = (
      finding: Pick<PriorSubjectFinding, "fingerprint" | "category" | "priorRunId">,
      createdAtMs: number,
      location: PriorSubjectFinding["location"],
    ) => {
      const scope = findingScopeKey(finding.category, location);
      return laterWords.some((word) => {
        const later =
          word.createdAtMs > createdAtMs ||
          (word.createdAtMs === createdAtMs && word.runId > finding.priorRunId);
        if (!later) return false;
        if (word.kind === "closing") return word.fingerprint === finding.fingerprint;
        const wordLocation =
          word.locationJson === null ? null : parseReducedFindingLocation(word.locationJson);
        return (
          word.category !== null &&
          wordLocation !== null &&
          findingScopeKey(word.category, wordLocation) === scope
        );
      });
    };
    // Whether a location was seen does not depend on which block printed it: quarantined and
    // policy-citation-withdrawn findings were shown to the reader and must not become an
    // admission of a miss on the next run.
    const seen = this.#database
      .prepare(
        `SELECT DISTINCT finding.category AS category, finding.location_json AS locationJson
        FROM findings AS finding
        JOIN runs AS run ON run.id = finding.run_id
        JOIN publications AS publication ON publication.run_id = run.id
          AND publication.kind = 'review' AND publication.github_artifact_id IS NOT NULL
          AND publication.state IN ('active', 'superseded', 'dismissed')
        WHERE run.installation_id = ? AND run.repository_id = ?
          AND run.subject_number = ? AND run.subject_type = 'pull_request'
          AND run.workflow = 'pull_request_review' AND run.id <> ?
        ORDER BY locationJson, category`,
      )
      .all(
        input.installationId,
        input.repositoryId,
        input.subjectNumber,
        input.excludingRunId,
      ) as readonly (Omit<PriorSubjectPoint, "location"> & { readonly locationJson: string })[];
    return deepFreeze({
      priorHeadSha,
      findings: rows.flatMap(({ locationJson, priorRunCreatedAtMs, ...row }) => {
        const location = parseReducedFindingLocation(locationJson);
        return location === null || answeredLater(row, priorRunCreatedAtMs, location)
          ? []
          : [{ ...row, location }];
      }),
      seenPoints: seen.flatMap(({ locationJson, ...row }) => {
        const location = parseReducedFindingLocation(locationJson);
        return location === null ? [] : [{ ...row, location }];
      }),
    });
  }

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
  } | null {
    this.#assertOwnership();
    return (
      (this.#database
        .prepare(
          `SELECT run.id AS runId, publication.github_artifact_id AS githubArtifactId, run.created_at_ms AS createdAtMs
          FROM publications AS publication
          JOIN runs AS run ON run.id = publication.run_id
          WHERE publication.installation_id = ? AND publication.repository_id = ?
            AND publication.subject_number = ? AND publication.head_sha = ?
            AND publication.kind = 'review' AND publication.state = 'active'
            AND publication.github_artifact_id IS NOT NULL AND run.state = 'completed'
            AND run.base_sha = ? AND run.merge_base_sha = ? AND run.policy_hash = ?
            AND run.configuration_hash = ?
          LIMIT 1`,
        )
        .get(
          input.installationId,
          input.repositoryId,
          input.subjectNumber,
          input.headSha,
          input.baseSha,
          input.mergeBaseSha,
          input.policyHash,
          input.configurationHash,
        ) as
        | {
            readonly runId: string;
            readonly githubArtifactId: string;
            readonly createdAtMs: number;
          }
        | undefined) ?? null
    );
  }

  getReviewSnapshot(runId: string): StoredReviewSnapshot | null {
    this.#assertOwnership();
    const row = this.#database
      .prepare(
        "SELECT snapshot_json AS json, snapshot_digest AS digest FROM review_snapshots WHERE run_id = ?",
      )
      .get(runId) as { json: string; digest: string } | undefined;
    if (row === undefined) return null;
    const snapshot = JSON.parse(row.json) as StoredReviewSnapshot;
    if (
      digestJson(snapshot as unknown as JsonValue) !== row.digest ||
      snapshot.review.run_id !== runId
    )
      throw new Error("review snapshot digest mismatch");
    return deepFreeze(snapshot);
  }

  getReviewDiscussion(runId: string): readonly ReviewDiscussionEntry[] | null {
    this.#assertOwnership();
    const row = this.#database
      .prepare(
        "SELECT discussion_json AS json, discussion_digest AS digest FROM review_discussions WHERE run_id = ?",
      )
      .get(runId) as { json: string; digest: string } | undefined;
    if (row === undefined) return null;
    const entries = JSON.parse(row.json) as ReviewDiscussionEntry[];
    if (reviewDiscussionDigest(entries) !== row.digest)
      throw new Error("review discussion digest mismatch");
    return deepFreeze(entries);
  }

  hasReviewDiscussion(sourceRunId: string, discussionDigest: string): boolean {
    this.#assertOwnership();
    return (
      this.#database
        .prepare(
          "SELECT 1 FROM review_discussions WHERE source_run_id = ? AND discussion_digest = ?",
        )
        .get(sourceRunId, discussionDigest) !== undefined
    );
  }

  recordReviewDiscussion(
    runId: string,
    sourceRunId: string | null,
    entries: readonly ReviewDiscussionEntry[],
  ): void {
    this.#assertOwnership();
    this.#database
      .prepare(
        "INSERT INTO review_discussions (run_id, source_run_id, discussion_digest, discussion_json) VALUES (?, ?, ?, ?)",
      )
      .run(runId, sourceRunId, reviewDiscussionDigest(entries), JSON.stringify(entries));
  }

  getPriorSubjectState(input: {
    readonly installationId: string;
    readonly repositoryId: string;
    readonly subjectType: "issue" | "pull_request";
    readonly subjectNumber: number;
  }): JsonObject | null {
    this.#assertOwnership();
    const row = this.#database
      .prepare(
        `SELECT run.id AS runId, run.workflow, run.state, run.base_sha AS baseSha,
          run.head_sha AS headSha, run.policy_hash AS policyHash,
          run.configuration_hash AS configurationHash, run.verdict,
          (SELECT disposition FROM issue_analysis_results
            WHERE delivery_id = run.delivery_id AND run_id = run.id) AS analysisDisposition,
          run.reason_code AS reasonCode, run.result_digest AS resultDigest,
          run.completed_at_ms AS completedAtMs
        FROM runs AS run WHERE run.installation_id = ? AND run.repository_id = ?
          AND run.subject_type = ? AND run.subject_number = ?
          AND run.state IN ('completed', 'degraded', 'failed', 'stale', 'superseded')
        ORDER BY run.created_at_ms DESC, run.id DESC LIMIT 1`,
      )
      .get(input.installationId, input.repositoryId, input.subjectType, input.subjectNumber) as
      | Record<string, unknown>
      | undefined;
    return row === undefined ? null : deepFreeze(structuredClone(row));
  }

  readonly #database: Database.Database;
  readonly #databasePath: string;
  readonly #writerLock: WriterLock;
  readonly #ownerToken: string;
  #closed = false;

  constructor(
    database: Database.Database,
    databasePath: string,
    writerLock: WriterLock,
    ownerToken: string,
  ) {
    this.#database = database;
    this.#databasePath = databasePath;
    this.#writerLock = writerLock;
    this.#ownerToken = ownerToken;
  }

  #assertOwnership(): void {
    const token = this.#database
      .prepare("SELECT owner_token FROM coordinator_ownership WHERE singleton_id = 1")
      .pluck()
      .get();
    if (token !== this.#ownerToken) {
      throw new Error("coordinator writer lease is not owned by this process");
    }
  }

  claimInitialAttempt(command: ClaimAttempt): ClaimedAttempt {
    return this.#database.transaction((input: ClaimAttempt) => {
      this.#assertOwnership();
      if (input.attemptNumber !== 1) throw new Error("initial attempt number must be 1");
      const row = this.#loadInferenceRunRow(input.runId, "queued", input.expectedVersion);
      this.#assertExactObservation(input.runId, row, input.observation);
      if (row.availableAtMs > input.startedAtMs) {
        throw new TransitionConflictError(input.runId);
      }

      this.#insertRunEvent({
        eventId: input.preparingEventId,
        runId: input.runId,
        sequence: input.expectedVersion + 1,
        eventKind: "transition",
        fromState: "queued",
        toState: "preparing",
        reasonCode: null,
        attemptId: null,
        observation: input.observation,
        atMs: input.startedAtMs,
      });
      const preparing = this.#database
        .prepare(
          `UPDATE runs SET state = 'preparing', state_version = state_version + 1,
            reason_code = NULL, retry_after_ms = NULL, updated_at_ms = ?
          WHERE id = ? AND state = 'queued' AND state_version = ?
            AND available_at_ms <= ? AND updated_at_ms <= ?`,
        )
        .run(
          input.startedAtMs,
          input.runId,
          input.expectedVersion,
          input.startedAtMs,
          input.startedAtMs,
        );
      if (preparing.changes !== 1) throw new TransitionConflictError(input.runId);

      const attempt = this.#database
        .prepare(
          `INSERT INTO attempts (
            id, run_id, installation_id, repository_id, attempt_number,
            state, created_at_ms, started_at_ms
          ) VALUES (?, ?, ?, ?, 1, 'running', ?, ?)`,
        )
        .run(
          input.attemptId,
          input.runId,
          row.installationId,
          row.repositoryId,
          input.startedAtMs,
          input.startedAtMs,
        );
      requireOneChange(attempt.changes, `attempt ${input.attemptId} was not created`);

      this.#insertRunEvent({
        eventId: input.runningEventId,
        runId: input.runId,
        sequence: input.expectedVersion + 2,
        eventKind: "transition",
        fromState: "preparing",
        toState: "running",
        reasonCode: null,
        attemptId: input.attemptId,
        observation: input.observation,
        atMs: input.startedAtMs,
      });
      const running = this.#database
        .prepare(
          `UPDATE runs SET state = 'running', state_version = state_version + 1,
            updated_at_ms = ?
          WHERE id = ? AND state = 'preparing' AND state_version = ?
            AND updated_at_ms <= ?`,
        )
        .run(input.startedAtMs, input.runId, input.expectedVersion + 1, input.startedAtMs);
      if (running.changes !== 1) throw new TransitionConflictError(input.runId);
      return {
        input: this.#toInferenceRun(row),
        runVersion: input.expectedVersion + 2,
        maxAttempts: row.maxAttempts,
        maxRetryBackoffMs: row.maxRetryBackoffMs,
      };
    })(command);
  }

  claimRetryAttempt(command: ClaimRetryAttempt): ClaimedAttempt {
    return this.#database.transaction((input: ClaimRetryAttempt) => {
      this.#assertOwnership();
      if (input.leaseOwner.length === 0 || input.leaseExpiresAtMs < input.startedAtMs) {
        throw new Error("retry claim requires a valid lease");
      }
      const row = this.#loadInferenceRunRow(input.runId, "running", input.expectedVersion);
      this.#assertExactObservation(input.runId, row, input.observation);
      if (input.attemptNumber > row.maxAttempts) {
        throw new Error(`run ${input.runId} retry budget is exhausted`);
      }
      const attempt = this.#database
        .prepare(
          `UPDATE attempts SET state = 'running', started_at_ms = ?
          WHERE id = ? AND run_id = ? AND attempt_number = ? AND state = 'queued'
            AND retry_after_ms <= ?`,
        )
        .run(
          input.startedAtMs,
          input.attemptId,
          input.runId,
          input.attemptNumber,
          input.startedAtMs,
        );
      if (attempt.changes !== 1) throw new TransitionConflictError(input.runId);
      const run = this.#database
        .prepare(
          `UPDATE runs SET lease_owner = ?, lease_expires_at_ms = ?,
            reason_code = NULL, retry_after_ms = NULL, updated_at_ms = ?
          WHERE id = ? AND state = 'running' AND state_version = ?
            AND available_at_ms <= ? AND updated_at_ms <= ?`,
        )
        .run(
          input.leaseOwner,
          input.leaseExpiresAtMs,
          input.startedAtMs,
          input.runId,
          input.expectedVersion,
          input.startedAtMs,
          input.startedAtMs,
        );
      if (run.changes !== 1) throw new TransitionConflictError(input.runId);
      return {
        input: this.#toInferenceRun(row),
        runVersion: input.expectedVersion,
        maxAttempts: row.maxAttempts,
        maxRetryBackoffMs: row.maxRetryBackoffMs,
      };
    })(command);
  }

  #assertNoActiveTransaction(): void {
    assertWriterLock(this.#writerLock);
    this.#assertOwnership();
    if (this.#database.inTransaction) {
      throw new Error("model inference cannot start inside a SQLite transaction");
    }
  }

  assertDurableInferenceState(input: {
    readonly runId: string;
    readonly invocationId?: string;
  }): void {
    this.#assertNoActiveTransaction();
    const observer = new Database(this.#databasePath, { readonly: true, fileMustExist: true });
    try {
      observer.pragma("busy_timeout = 5000");
      let invocationWorkflow: string | undefined;
      if (input.invocationId !== undefined) {
        const invocation = observer
          .prepare(
            "SELECT state, workflow, output_contract_version AS outputContractVersion FROM model_invocations WHERE id = ? AND run_id = ?",
          )
          .get(input.invocationId, input.runId) as
          | {
              readonly state: string;
              readonly workflow: string;
              readonly outputContractVersion: string | null;
            }
          | undefined;
        if (invocation?.state !== "reserved") {
          throw new Error(
            `model invocation ${input.invocationId} is not durably reserved before execution`,
          );
        }
        invocationWorkflow = invocation.workflow;
      }
      const runState = observer
        .prepare("SELECT state FROM runs WHERE id = ?")
        .pluck()
        .get(input.runId);
      if (
        runState !== "running" &&
        !(runState === "validating" && invocationWorkflow === "issue_specification")
      ) {
        throw new Error(`run ${input.runId} is not durably visible before inference`);
      }
    } finally {
      observer.close();
    }
  }

  reserveModelInvocation(command: ReserveModelInvocation): ReserveModelInvocationResult {
    return this.#database.transaction((input: ReserveModelInvocation) => {
      this.#assertOwnership();
      const provider = input.provider ?? "codex";
      const invocationRole = input.invocationRole ?? "primary";
      const validQuotaLimit = (value: number | "unlimited"): boolean =>
        value === "unlimited" || (Number.isSafeInteger(value) && value >= 1);
      if (
        !Number.isSafeInteger(input.windowMs) ||
        input.windowMs < 1 ||
        !validQuotaLimit(input.repositoryLimit) ||
        !validQuotaLimit(input.instanceLimit) ||
        (input.instanceLimit !== "unlimited" &&
          (input.repositoryLimit === "unlimited" || input.instanceLimit < input.repositoryLimit)) ||
        !Number.isSafeInteger(input.atMs) ||
        input.atMs < 0 ||
        (input.executionStartedAtMs !== undefined &&
          input.executionStartedAtMs !== null &&
          (!Number.isSafeInteger(input.executionStartedAtMs) ||
            input.executionStartedAtMs < input.atMs)) ||
        !["codex", "claude"].includes(provider) ||
        !["primary", "fallback"].includes(invocationRole) ||
        (input.subjectNumber !== undefined &&
          (!Number.isSafeInteger(input.subjectNumber) || input.subjectNumber < 1)) ||
        (input.promptChars !== undefined &&
          (!Number.isSafeInteger(input.promptChars) || input.promptChars < 0)) ||
        (input.stablePrefixChars !== undefined &&
          (!Number.isSafeInteger(input.stablePrefixChars) || input.stablePrefixChars < 0)) ||
        (input.routingWeights !== undefined &&
          (!Number.isSafeInteger(input.routingWeights.codex) ||
            input.routingWeights.codex < 0 ||
            !Number.isSafeInteger(input.routingWeights.claude) ||
            input.routingWeights.claude < 0)) ||
        (invocationRole === "fallback" && !input.primaryInvocationId)
      ) {
        throw new Error("model invocation quota policy is invalid");
      }
      const reviewInput = input.reviewInput;
      if (
        (input.workflow === "pull_request_review") !== (reviewInput !== undefined) ||
        (reviewInput !== undefined &&
          (reviewInput.version !== "review-analysis-input.v1" ||
            !Number.isSafeInteger(reviewInput.changedCount) ||
            reviewInput.changedCount < 0 ||
            reviewInput.changedCount !== reviewInput.inventory.length ||
            !/^sha256:[0-9a-f]{64}$/u.test(reviewInput.contextManifestDigest) ||
            !/^sha256:[0-9a-f]{64}$/u.test(reviewInput.inventoryDigest) ||
            !/^sha256:[0-9a-f]{64}$/u.test(reviewInput.diffDigest) ||
            !/^sha256:[0-9a-f]{64}$/u.test(reviewInput.requestPromptDigest) ||
            reviewInput.contextManifestDigest !== digestJson(reviewInput.contextManifest) ||
            reviewInput.inventoryDigest !== digestJson(reviewInput.inventory)))
      ) {
        throw new Error("model invocation review input is invalid");
      }
      let assignmentId: string | null = null;
      if (
        input.workflow !== "pull_request_review" &&
        input.subjectType !== undefined &&
        input.subjectNumber !== undefined &&
        input.configurationHash !== undefined &&
        input.routingMode !== undefined
      ) {
        const proposedAssignmentId = digestJson({
          installationId: input.installationId,
          repositoryId: input.repositoryId,
          workflow: input.workflow,
          subjectType: input.subjectType,
          subjectNumber: input.subjectNumber,
        });
        if (invocationRole === "primary") {
          this.#database
            .prepare(
              `INSERT INTO engine_provider_assignments (
                id, installation_id, repository_id, workflow, subject_type, subject_number,
                routing_mode, provider, configuration_hash, assigned_at_ms
                , codex_weight, claude_weight
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT (installation_id, repository_id, workflow, subject_type, subject_number)
              DO NOTHING`,
            )
            .run(
              proposedAssignmentId,
              input.installationId,
              input.repositoryId,
              input.workflow,
              input.subjectType,
              input.subjectNumber,
              input.routingMode,
              provider,
              input.configurationHash,
              input.atMs,
              input.routingWeights?.codex ?? null,
              input.routingWeights?.claude ?? null,
            );
        }
        const assignment = this.#database
          .prepare(
            `SELECT id, provider, configuration_hash FROM engine_provider_assignments
            WHERE installation_id = ? AND repository_id = ? AND workflow = ?
              AND subject_type = ? AND subject_number = ?`,
          )
          .get(
            input.installationId,
            input.repositoryId,
            input.workflow,
            input.subjectType,
            input.subjectNumber,
          ) as
          | { readonly id: string; readonly provider: string; readonly configuration_hash: string }
          | undefined;
        if (assignment === undefined) {
          throw new Error("model invocation provider assignment is missing");
        }
        if (invocationRole === "primary" && assignment.provider !== provider) {
          // An assignment made under a different configuration does not override the current choice:
          // stickiness may have been disabled or the provider's weight removed, so the run rewrites the row.
          if (assignment.configuration_hash === input.configurationHash) {
            throw new Error("model invocation provider assignment conflicts with sticky routing");
          }
          this.#database
            .prepare(
              `UPDATE engine_provider_assignments
              SET provider = ?, routing_mode = ?, configuration_hash = ?, assigned_at_ms = ?,
                codex_weight = ?, claude_weight = ?
              WHERE id = ?`,
            )
            .run(
              provider,
              input.routingMode,
              input.configurationHash,
              input.atMs,
              input.routingWeights?.codex ?? null,
              input.routingWeights?.claude ?? null,
              assignment.id,
            );
        }
        assignmentId = assignment.id;
      }
      const repositoryCutoff = Math.max(0, input.atMs - input.windowMs);
      if (input.repositoryLimit !== "unlimited") {
        const repositoryCount = this.#database
          .prepare(
            `SELECT count(*) AS count FROM model_invocations
        WHERE provider = ? AND installation_id = ? AND repository_id = ? AND reserved_at_ms >= ?
          AND execution_started_at_ms IS NOT NULL`,
          )
          .get(provider, input.installationId, input.repositoryId, repositoryCutoff) as {
          readonly count: number;
        };
        if (repositoryCount.count >= input.repositoryLimit) {
          return deepFreeze({ admitted: false, reason: "repository_quota_exhausted" as const });
        }
      }
      if (input.instanceLimit !== "unlimited") {
        const instanceCutoff = Math.max(0, input.atMs - (input.instanceWindowMs ?? input.windowMs));
        const instanceCount = this.#database
          .prepare(
            `SELECT count(*) AS count FROM model_invocations
          WHERE provider = ? AND reserved_at_ms >= ? AND execution_started_at_ms IS NOT NULL`,
          )
          .get(provider, instanceCutoff) as { readonly count: number };
        if (instanceCount.count >= input.instanceLimit) {
          return deepFreeze({ admitted: false, reason: "instance_quota_exhausted" as const });
        }
      }
      this.#database
        .prepare(
          `INSERT INTO model_invocations (
          id, run_id, installation_id, repository_id, workflow, state,
          quota_visibility, usage_status, reserved_at_ms, execution_started_at_ms,
          assignment_id, provider, model, effort, invocation_role, primary_invocation_id,
          fallback_reason, prompt_chars, stable_prefix_chars, attempt_id,
          output_contract_version
        ) VALUES (?, ?, ?, ?, ?, 'reserved', ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          input.runId,
          input.installationId,
          input.repositoryId,
          input.workflow,
          input.quotaVisibility,
          input.atMs,
          input.executionStartedAtMs === undefined ? input.atMs : input.executionStartedAtMs,
          assignmentId,
          provider,
          input.model ?? null,
          input.effort ?? null,
          invocationRole,
          input.primaryInvocationId ?? null,
          input.fallbackReason ?? null,
          input.promptChars ?? null,
          input.stablePrefixChars ?? null,
          input.attemptId ?? null,
          input.outputContractVersion ?? null,
        );
      if (reviewInput !== undefined) {
        this.#database
          .prepare(
            `INSERT INTO review_analysis_records (
              invocation_id, run_id, context_manifest_json, context_manifest_digest,
              inventory_json, inventory_digest, changed_count, diff_digest,
              request_prompt_digest, analysis_status, created_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)`,
          )
          .run(
            input.id,
            input.runId,
            JSON.stringify({}),
            reviewInput.contextManifestDigest,
            JSON.stringify(reviewInput.inventory.map(() => null)),
            reviewInput.inventoryDigest,
            reviewInput.changedCount,
            reviewInput.diffDigest,
            reviewInput.requestPromptDigest,
            input.atMs,
          );
      }
      return deepFreeze({ admitted: true as const });
    })(command);
  }

  getOrCreateProviderAssignment(command: GetOrCreateProviderAssignment): "codex" | "claude" {
    return this.#database.transaction((input: GetOrCreateProviderAssignment) => {
      this.#assertOwnership();
      if (
        !Number.isSafeInteger(input.subjectNumber) ||
        input.subjectNumber < 1 ||
        !["codex", "claude"].includes(input.proposedProvider) ||
        !Number.isSafeInteger(input.atMs) ||
        input.atMs < 0 ||
        !Number.isSafeInteger(input.routingWeights.codex) ||
        input.routingWeights.codex < 0 ||
        !Number.isSafeInteger(input.routingWeights.claude) ||
        input.routingWeights.claude < 0
      ) {
        throw new Error("provider assignment is invalid");
      }
      const id = digestJson({
        installationId: input.installationId,
        repositoryId: input.repositoryId,
        workflow: input.workflow,
        subjectType: input.subjectType,
        subjectNumber: input.subjectNumber,
      });
      this.#database
        .prepare(
          `INSERT INTO engine_provider_assignments (
            id, installation_id, repository_id, workflow, subject_type, subject_number,
            routing_mode, provider, configuration_hash, assigned_at_ms,
            codex_weight, claude_weight
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (installation_id, repository_id, workflow, subject_type, subject_number)
          DO NOTHING`,
        )
        .run(
          id,
          input.installationId,
          input.repositoryId,
          input.workflow,
          input.subjectType,
          input.subjectNumber,
          input.routingMode,
          input.proposedProvider,
          input.configurationHash,
          input.atMs,
          input.routingWeights.codex,
          input.routingWeights.claude,
        );
      const provider = this.#database
        .prepare(
          `SELECT provider FROM engine_provider_assignments
          WHERE installation_id = ? AND repository_id = ? AND workflow = ?
            AND subject_type = ? AND subject_number = ?`,
        )
        .pluck()
        .get(
          input.installationId,
          input.repositoryId,
          input.workflow,
          input.subjectType,
          input.subjectNumber,
        );
      if (provider !== "codex" && provider !== "claude") {
        throw new Error("provider assignment was not persisted");
      }
      if (
        !input.rebindWhenUnavailable ||
        provider === input.proposedProvider ||
        !this.#providerUnavailable(input, provider)
      ) {
        return provider;
      }
      // The pinned provider is no longer in the policy or its quota is exhausted: keeping the subject
      // on it means choosing between failing and spending someone else's quota. The assignment is
      // re-chosen by current weights and rewritten in full so the audit shows which policy produced it.
      this.#database
        .prepare(
          `UPDATE engine_provider_assignments
          SET provider = ?, routing_mode = ?, configuration_hash = ?, assigned_at_ms = ?,
            codex_weight = ?, claude_weight = ?
          WHERE installation_id = ? AND repository_id = ? AND workflow = ?
            AND subject_type = ? AND subject_number = ?`,
        )
        .run(
          input.proposedProvider,
          input.routingMode,
          input.configurationHash,
          input.atMs,
          input.routingWeights.codex,
          input.routingWeights.claude,
          input.installationId,
          input.repositoryId,
          input.workflow,
          input.subjectType,
          input.subjectNumber,
        );
      return input.proposedProvider;
    })(command);
  }

  #providerUnavailable(
    input: GetOrCreateProviderAssignment,
    provider: "codex" | "claude",
  ): boolean {
    if (!input.eligibleProviders.includes(provider)) return true;
    const limited = this.#database
      .prepare(
        `SELECT limit_reached, resets_at_ms FROM quota_observations
        WHERE installation_id = ? AND repository_id = ? AND provider = ?
        ORDER BY observed_at_ms DESC LIMIT 1`,
      )
      .get(input.installationId, input.repositoryId, provider) as
      | { readonly limit_reached: number | null; readonly resets_at_ms: number | null }
      | undefined;
    if (limited?.limit_reached !== 1) return false;
    return limited.resets_at_ms === null || limited.resets_at_ms > input.atMs;
  }

  claimRunFallbackProvider(command: ClaimRunFallbackProvider): boolean {
    return this.#database.transaction((input: ClaimRunFallbackProvider) => {
      this.#assertOwnership();
      if (
        input.runId.length === 0 ||
        !["codex", "claude"].includes(input.provider) ||
        !Number.isSafeInteger(input.atMs) ||
        input.atMs < 0
      ) {
        throw new Error("run fallback claim is invalid");
      }
      const claimed = this.#database
        .prepare(
          `UPDATE runs SET fallback_provider = ?, fallback_claimed_at_ms = ?
          WHERE id = ? AND fallback_provider IS NULL`,
        )
        .run(input.provider, input.atMs, input.runId);
      return claimed.changes === 1;
    })(command);
  }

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
  }): void {
    this.#assertOwnership();
    this.#database.transaction(() => {
      if ((command.toolTrace === undefined) !== (command.toolTraceDigest === undefined)) {
        throw new Error("model invocation tool trace is incomplete");
      }
      if (
        command.toolTrace !== undefined &&
        command.toolTraceDigest !== digestJson(command.toolTrace)
      ) {
        throw new Error("model invocation tool trace digest mismatch");
      }
      const workflow = this.#database
        .prepare("SELECT workflow FROM model_invocations WHERE id = ? AND state = 'reserved'")
        .pluck()
        .get(command.id);
      if (
        (workflow === "issue_triage") !== (command.acceptedOutput !== undefined) ||
        (command.acceptedOutput !== undefined &&
          digestJson(command.acceptedOutput) !== command.responseDigest)
      ) {
        throw new Error("model invocation accepted output is invalid");
      }
      if (
        (workflow === "pull_request_review" ||
          workflow === "issue_triage" ||
          workflow === "issue_specification") &&
        (command.toolTrace === undefined ||
          !isDeepStrictEqual(command.toolTrace, this.#modelInvocationToolTrace(command.id)))
      ) {
        throw new Error("model invocation aggregate trace disagrees with durable journal");
      }
      if (workflow === "pull_request_review") {
        if (
          command.providerPromptDigest === undefined ||
          command.analysisCondition === undefined ||
          command.toolTraceDigest === undefined
        ) {
          throw new Error("model invocation review provenance is incomplete");
        }
        const analysisStatus = command.analysisCondition === "complete" ? "complete" : "incomplete";
        const analysisReason =
          command.analysisCondition === "complete" ? null : "weighted_token_budget";
        const analysis = this.#database
          .prepare(
            `UPDATE review_analysis_records SET provider_prompt_digest = ?,
            tool_trace_digest = ?, analysis_status = ?, analysis_reason = ?, finished_at_ms = ?
          WHERE invocation_id = ? AND analysis_status = 'running'`,
          )
          .run(
            command.providerPromptDigest,
            command.toolTraceDigest,
            analysisStatus,
            analysisReason,
            command.atMs,
            command.id,
          );
        requireOneChange(analysis.changes, `review analysis ${command.id} is not running`);
      }
      const usageVersion = measuredUsageVersion(command.usage);
      const usageInteger = (name: string): number | null => {
        const value = command.usage[name];
        return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
          ? value
          : null;
      };
      const changed = this.#database
        .prepare(
          `UPDATE model_invocations SET state = 'completed', usage_status = 'measured',
        usage_json = ?, response_digest = ?, terminal_reason = 'completed',
        usage_version = ?, prompt_chars = COALESCE(?, prompt_chars),
        stable_prefix_chars = COALESCE(?, stable_prefix_chars), ttft_ms = ?,
        provider_duration_ms = ?, wall_duration_ms = ?, tool_trace_digest = ?,
        tool_trace_json = NULL, evidence_observations_json = NULL, analysis_condition = ?,
        accepted_output_json = ?, finished_at_ms = ?
        WHERE id = ? AND state = 'reserved'`,
        )
        .run(
          JSON.stringify(command.usage),
          command.responseDigest,
          usageVersion,
          usageInteger("promptChars"),
          usageInteger("stablePrefixChars"),
          usageInteger("ttftMs"),
          usageInteger("providerDurationMs"),
          usageInteger("wallDurationMs"),
          command.toolTraceDigest ?? null,
          command.analysisCondition ?? null,
          command.acceptedOutput === undefined ? null : JSON.stringify(command.acceptedOutput),
          command.atMs,
          command.id,
        );
      requireOneChange(changed.changes, `model invocation ${command.id} is not reserved`);
    })();
  }

  getAcceptedIssueAnalysisOutput(runId: string): {
    readonly invocationId: string;
    readonly responseDigest: string;
    readonly usage: JsonObject;
    readonly payload: JsonObject;
    readonly toolTrace: readonly JsonValue[];
  } | null {
    this.#assertOwnership();
    const row = this.#database
      .prepare(
        `SELECT id AS invocationId, response_digest AS responseDigest,
          usage_json AS usageJson, accepted_output_json AS payloadJson,
          tool_trace_digest AS toolTraceDigest
        FROM model_invocations
        WHERE run_id = ? AND workflow = 'issue_triage' AND state = 'completed'
          AND accepted_output_json IS NOT NULL
        ORDER BY finished_at_ms DESC, id DESC LIMIT 1`,
      )
      .get(runId) as
      | {
          readonly invocationId: string;
          readonly responseDigest: string;
          readonly usageJson: string;
          readonly payloadJson: string;
          readonly toolTraceDigest: string;
        }
      | undefined;
    if (row === undefined) return null;
    const payload = parseJsonObject(row.payloadJson);
    const toolTrace = this.#modelInvocationToolTrace(row.invocationId);
    if (
      digestJson(payload) !== row.responseDigest ||
      digestJson(toolTrace) !== row.toolTraceDigest
    ) {
      throw new Error("accepted Issue analysis output digest mismatch");
    }
    return deepFreeze({
      invocationId: row.invocationId,
      responseDigest: row.responseDigest,
      usage: parseJsonObject(row.usageJson),
      payload,
      toolTrace,
    });
  }

  appendModelInvocationToolEvent(event: AgenticToolEventV1): void {
    this.#assertOwnership();
    // The contract's runtime registry is the only name dictionary; SQLite stores only the name's structure.
    if (!isRegisteredAgenticTool(event.tool)) {
      throw new Error(`model invocation tool event names an unregistered tool: ${event.tool}`);
    }
    if (
      (event.observation === undefined) !== (event.observationDigest === undefined) ||
      (event.observation !== undefined && event.observationDigest !== digestJson(event.observation))
    ) {
      throw new Error("model invocation tool observation digest mismatch");
    }
    const invocation = this.#database
      .prepare("SELECT state, run_id AS runId FROM model_invocations WHERE id = ?")
      .get(event.invocationId) as { state: string; runId: string | null } | undefined;
    if (invocation?.state !== "reserved" || invocation.runId !== event.runId) {
      throw new Error("model invocation tool event has no reserved owner");
    }
    const values = [
      event.invocationId,
      event.ordinal,
      event.runId,
      event.headSha,
      event.callId,
      event.tool,
      event.argumentsDigest,
      event.visibleArguments === undefined ? null : JSON.stringify(event.visibleArguments),
      event.responseDigest,
      event.success ? 1 : 0,
      event.failureCode ?? null,
      event.observation === undefined ? null : JSON.stringify(event.observation),
      event.observationDigest ?? null,
      event.startedAtMs,
      event.finishedAtMs,
    ] as const;
    const changed = this.#database
      .prepare(
        `INSERT INTO model_invocation_tool_events (
          invocation_id, ordinal, run_id, head_sha, call_id, tool, arguments_digest,
          visible_arguments_json, response_digest, success, failure_code, observation_json,
          observation_digest, started_at_ms, finished_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (invocation_id, ordinal) DO NOTHING`,
      )
      .run(...values);
    if (changed.changes === 1) return;
    const persisted = this.#database
      .prepare(
        `SELECT invocation_id, ordinal, run_id, head_sha, call_id, tool, arguments_digest,
          visible_arguments_json, response_digest, success, failure_code, observation_json,
          observation_digest, started_at_ms, finished_at_ms
        FROM model_invocation_tool_events WHERE invocation_id = ? AND ordinal = ?`,
      )
      .raw(true)
      .get(event.invocationId, event.ordinal) as readonly unknown[] | undefined;
    if (persisted === undefined || !isDeepStrictEqual(persisted, values)) {
      throw new Error("model invocation tool event conflicts with durable journal");
    }
  }

  failModelInvocation(command: {
    readonly id: string;
    readonly failureCode: string;
    readonly cancelled: boolean;
    readonly usage?: JsonObject;
    readonly atMs: number;
  }): void {
    this.#assertOwnership();
    this.#database.transaction(() => {
      const workflow = this.#database
        .prepare("SELECT workflow FROM model_invocations WHERE id = ? AND state = 'reserved'")
        .pluck()
        .get(command.id);
      if (workflow === "pull_request_review") {
        const incomplete =
          command.cancelled ||
          ["cancelled", "timeout", "budget_exhausted"].includes(command.failureCode);
        const analysis = this.#database
          .prepare(
            `UPDATE review_analysis_records SET analysis_status = ?, analysis_reason = ?,
            finished_at_ms = ? WHERE invocation_id = ? AND analysis_status = 'running'`,
          )
          .run(
            incomplete ? "incomplete" : "failed",
            command.cancelled ? "cancelled" : command.failureCode,
            command.atMs,
            command.id,
          );
        requireOneChange(analysis.changes, `review analysis ${command.id} is not running`);
      }
      const changed = this.#database
        .prepare(
          `UPDATE model_invocations SET state = ?, usage_status = ?, usage_json = ?, failure_code = ?,
          usage_version = ?, terminal_reason = ?, cancel_requested_at_ms = ?, finished_at_ms = ?
      WHERE id = ? AND state = 'reserved'`,
        )
        .run(
          command.cancelled ? "cancelled" : "failed",
          command.usage === undefined
            ? command.cancelled
              ? "unavailable_after_cancel"
              : "unavailable"
            : "measured",
          command.usage === undefined ? null : JSON.stringify(command.usage),
          command.failureCode,
          command.usage === undefined ? 1 : measuredUsageVersion(command.usage),
          command.failureCode,
          command.cancelled ? command.atMs : null,
          command.atMs,
          command.id,
        );
      requireOneChange(changed.changes, `model invocation ${command.id} is not reserved`);
    })();
  }

  completeAttempt(command: CompleteAttempt): void {
    this.#database.transaction((input: CompleteAttempt) => {
      this.#assertOwnership();
      const identity = this.#loadRunIdentity(input.runId, "running", input.expectedVersion);
      this.#assertExactObservation(input.runId, identity, input.observation);
      const attempt = this.#database
        .prepare(
          `UPDATE attempts
          SET state = 'completed', result_digest = ?, finished_at_ms = ?
          WHERE id = ? AND run_id = ? AND state = 'running'`,
        )
        .run(input.resultDigest, input.finishedAtMs, input.attemptId, input.runId);
      requireOneChange(attempt.changes, `attempt ${input.attemptId} is not running`);
      this.#insertRunEvent({
        eventId: input.eventId,
        runId: input.runId,
        sequence: input.expectedVersion + 1,
        eventKind: "transition",
        fromState: "running",
        toState: "validating",
        reasonCode: null,
        attemptId: input.attemptId,
        observation: input.observation,
        atMs: input.finishedAtMs,
      });
      const run = this.#database
        .prepare(
          `UPDATE runs
          SET state = 'validating', state_version = state_version + 1,
            result_digest = ?, reason_code = NULL, retry_after_ms = NULL,
            lease_owner = NULL, lease_expires_at_ms = NULL, updated_at_ms = ?
          WHERE id = ? AND state = 'running' AND state_version = ?
            AND updated_at_ms <= ?`,
        )
        .run(
          input.resultDigest,
          input.finishedAtMs,
          input.runId,
          input.expectedVersion,
          input.finishedAtMs,
        );
      if (run.changes !== 1) throw new TransitionConflictError(input.runId);
    })(command);
  }

  failAttempt(command: FailAttempt): void {
    this.#database.transaction((input: FailAttempt) => {
      this.#assertOwnership();
      const identity = this.#loadRunIdentity(input.runId, "running", input.expectedVersion);
      this.#assertExactObservation(input.runId, identity, input.observation);
      const plan = planRunTransition({
        from: "running",
        to: input.terminalState,
        reasonCode: input.reasonCode,
        atMs: input.finishedAtMs,
      });
      const result = this.#database
        .prepare(
          `UPDATE attempts
          SET state = 'failed', failure_class = ?, reason_code = ?,
            engine_failure_code = ?, operator_diagnostic = ?, provider_retry_after_ms = ?,
            usage_json = ?, result_digest = NULL, finished_at_ms = ?
          WHERE id = ? AND run_id = ? AND state = 'running'`,
        )
        .run(
          input.failureClass,
          input.reasonCode,
          input.engineFailureCode ?? null,
          input.operatorDiagnostic ?? null,
          input.providerRetryAfterMs ?? null,
          input.measuredUsage === undefined ? null : JSON.stringify(input.measuredUsage),
          input.finishedAtMs,
          input.attemptId,
          input.runId,
        );
      requireOneChange(result.changes, `attempt ${input.attemptId} is not running`);
      this.#insertRunEvent({
        eventId: input.eventId,
        runId: input.runId,
        sequence: input.expectedVersion + 1,
        eventKind: "transition",
        fromState: "running",
        toState: plan.to,
        reasonCode: input.reasonCode,
        attemptId: input.attemptId,
        observation: input.observation,
        atMs: input.finishedAtMs,
      });
      const run = this.#database
        .prepare(
          `UPDATE runs SET state = ?, state_version = state_version + 1,
            reason_code = ?, retry_after_ms = ?, result_digest = NULL,
            completed_at_ms = ?, lease_owner = NULL, lease_expires_at_ms = NULL,
            updated_at_ms = ?
          WHERE id = ? AND state = 'running' AND state_version = ?
            AND updated_at_ms <= ?`,
        )
        .run(
          plan.to,
          input.reasonCode,
          plan.retryAfterMs,
          input.finishedAtMs,
          input.finishedAtMs,
          input.runId,
          input.expectedVersion,
          input.finishedAtMs,
        );
      if (run.changes !== 1) throw new TransitionConflictError(input.runId);
    })(command);
  }

  cancelQueuedRetry(command: CancelQueuedRetry): void {
    this.#database.transaction((input: CancelQueuedRetry) => {
      const identity = this.#loadRunIdentity(input.runId, "running", input.expectedVersion);
      this.#assertExactObservation(input.runId, identity, input.observation);
      const plan = planRunTransition({
        from: "running",
        to: "cancelled",
        reasonCode: input.reasonCode,
        atMs: input.finishedAtMs,
      });
      const attempt = this.#database
        .prepare(
          `UPDATE attempts SET state = 'cancelled', reason_code = ?, finished_at_ms = ?
          WHERE id = ? AND run_id = ? AND state = 'queued'`,
        )
        .run(input.reasonCode, input.finishedAtMs, input.attemptId, input.runId);
      requireOneChange(attempt.changes, `attempt ${input.attemptId} is not queued`);
      this.#insertRunEvent({
        eventId: input.eventId,
        runId: input.runId,
        sequence: input.expectedVersion + 1,
        eventKind: "transition",
        fromState: "running",
        toState: plan.to,
        reasonCode: input.reasonCode,
        attemptId: input.attemptId,
        observation: input.observation,
        atMs: input.finishedAtMs,
      });
      const run = this.#database
        .prepare(
          `UPDATE runs SET state = ?, state_version = state_version + 1,
            reason_code = ?, result_digest = NULL, completed_at_ms = ?,
            lease_owner = NULL, lease_expires_at_ms = NULL, updated_at_ms = ?
          WHERE id = ? AND state = 'running' AND state_version = ?
            AND updated_at_ms <= ?`,
        )
        .run(
          plan.to,
          input.reasonCode,
          input.finishedAtMs,
          input.finishedAtMs,
          input.runId,
          input.expectedVersion,
          input.finishedAtMs,
        );
      if (run.changes !== 1) throw new TransitionConflictError(input.runId);
    })(command);
  }

  transitionRun(command: TransitionRun): number {
    if (
      (command.expectedState === "queued" && command.to === "preparing") ||
      (command.expectedState === "preparing" && command.to === "running") ||
      (command.expectedState === "running" && command.to === "validating")
    ) {
      throw new Error("attempt lifecycle transitions require their atomic repository command");
    }
    if (
      command.validationFailure !== undefined &&
      (command.expectedState !== "validating" ||
        command.to !== "failed" ||
        command.reasonCode !== "invalid_model_output")
    ) {
      throw new Error("review validation failure requires an invalid model output transition");
    }
    const validationFailureJson =
      command.validationFailure === undefined
        ? undefined
        : serializeReviewValidationFailure(command.validationFailure);
    const plan = planRunTransition({
      from: command.expectedState,
      to: command.to,
      ...(command.reasonCode === undefined ? {} : { reasonCode: command.reasonCode }),
      ...(command.retryAfterMs === undefined ? {} : { retryAfterMs: command.retryAfterMs }),
      atMs: command.atMs,
    });
    return this.#database.transaction((input: TransitionRun) => {
      this.#assertOwnership();
      const identity = this.#loadRunIdentity(
        input.runId,
        input.expectedState,
        input.expectedVersion,
      );
      this.#assertTransitionObservation(input.runId, plan.reasonCode, identity, input.observation);
      const cancelledAttempt =
        plan.completedAtMs === null
          ? undefined
          : (this.#database
              .prepare(
                `UPDATE attempts SET state = 'cancelled', reason_code = ?, finished_at_ms = ?
                WHERE run_id = ? AND state IN ('queued', 'running')
                RETURNING id`,
              )
              .get(plan.reasonCode, input.atMs, input.runId) as
              | { readonly id: string }
              | undefined);
      this.#insertRunEvent({
        eventId: input.eventId,
        runId: input.runId,
        sequence: input.expectedVersion + 1,
        eventKind: "transition",
        fromState: plan.from,
        toState: plan.to,
        reasonCode: plan.reasonCode,
        attemptId: cancelledAttempt?.id ?? null,
        observation: input.observation,
        atMs: input.atMs,
      });
      if (input.validationFailure !== undefined && validationFailureJson !== undefined) {
        this.#database
          .prepare(
            `INSERT INTO review_validation_failures (run_id, stage, issues_json, recorded_at_ms)
            VALUES (?, ?, ?, ?)`,
          )
          .run(input.runId, input.validationFailure.stage, validationFailureJson, input.atMs);
      }
      const result = this.#database
        .prepare(
          `UPDATE runs
          SET state = ?, state_version = state_version + 1, reason_code = ?,
            retry_after_ms = ?, completed_at_ms = ?, updated_at_ms = ?,
            lease_owner = CASE WHEN ? IS NULL THEN lease_owner ELSE NULL END,
            lease_expires_at_ms = CASE WHEN ? IS NULL THEN lease_expires_at_ms ELSE NULL END
          WHERE id = ? AND state = ? AND state_version = ? AND updated_at_ms <= ?`,
        )
        .run(
          plan.to,
          plan.reasonCode,
          plan.retryAfterMs,
          plan.completedAtMs,
          input.atMs,
          plan.completedAtMs,
          plan.completedAtMs,
          input.runId,
          input.expectedState,
          input.expectedVersion,
          input.atMs,
        );
      if (result.changes !== 1) throw new TransitionConflictError(input.runId);
      return input.expectedVersion + 1;
    })(command);
  }

  scheduleRunRetry(command: ScheduleRunRetry): number {
    const plan = planRunRetry({
      state: "running",
      reasonCode: command.reasonCode,
      retryAtMs: command.retryAtMs,
      atMs: command.atMs,
    });
    return this.#database.transaction((input: ScheduleRunRetry) => {
      this.#assertOwnership();
      const identity = this.#loadRunIdentity(input.runId, "running", input.expectedVersion);
      this.#assertExactObservation(input.runId, identity, input.observation);
      if (input.retryAtMs - input.atMs > identity.maxRetryBackoffMs) {
        throw new Error(`run ${input.runId} retry backoff exceeds its durable limit`);
      }
      const activeAttempt = this.#database
        .prepare(
          `SELECT attempt_number AS attemptNumber FROM attempts
          WHERE id = ? AND run_id = ? AND state = 'running'`,
        )
        .get(input.attemptId, input.runId) as { readonly attemptNumber: number } | undefined;
      if (activeAttempt === undefined) throw new TransitionConflictError(input.runId);
      if (activeAttempt.attemptNumber >= identity.maxAttempts) {
        const exhausted = planRunTransition({
          from: "running",
          to: "degraded",
          reasonCode: "budget_exhausted",
          atMs: input.atMs,
        });
        const attempt = this.#database
          .prepare(
            `UPDATE attempts SET state = 'failed', failure_class = 'budget',
              reason_code = 'budget_exhausted', finished_at_ms = ?
            WHERE id = ? AND run_id = ? AND state = 'running'`,
          )
          .run(input.atMs, input.attemptId, input.runId);
        if (attempt.changes !== 1) throw new TransitionConflictError(input.runId);
        this.#insertRunEvent({
          eventId: input.eventId,
          runId: input.runId,
          sequence: input.expectedVersion + 1,
          eventKind: "transition",
          fromState: "running",
          toState: "degraded",
          reasonCode: exhausted.reasonCode,
          attemptId: input.attemptId,
          observation: input.observation,
          atMs: input.atMs,
        });
        const run = this.#database
          .prepare(
            `UPDATE runs SET state = 'degraded', state_version = state_version + 1,
              reason_code = 'budget_exhausted', retry_after_ms = NULL,
              completed_at_ms = ?, updated_at_ms = ?, lease_owner = NULL,
              lease_expires_at_ms = NULL
            WHERE id = ? AND state = 'running' AND state_version = ?
              AND updated_at_ms <= ?`,
          )
          .run(exhausted.completedAtMs, input.atMs, input.runId, input.expectedVersion, input.atMs);
        if (run.changes !== 1) throw new TransitionConflictError(input.runId);
        return input.expectedVersion + 1;
      }
      this.#insertRunEvent({
        eventId: input.eventId,
        runId: input.runId,
        sequence: input.expectedVersion + 1,
        eventKind: "retry",
        fromState: "running",
        toState: "running",
        reasonCode: plan.reasonCode,
        attemptId: input.attemptId,
        observation: input.observation,
        atMs: input.atMs,
      });
      const attempt = this.#database
        .prepare(
          `UPDATE attempts
          SET state = 'retryable_failed', failure_class = 'engine', reason_code = ?,
            engine_failure_code = ?, operator_diagnostic = ?, provider_retry_after_ms = ?,
            usage_json = ?, retry_after_ms = ?, finished_at_ms = ?
          WHERE id = ? AND run_id = ? AND state = 'running'`,
        )
        .run(
          plan.reasonCode,
          input.engineFailureCode ?? null,
          input.operatorDiagnostic ?? null,
          input.providerRetryAfterMs ?? null,
          input.measuredUsage === undefined ? null : JSON.stringify(input.measuredUsage),
          plan.retryAfterMs,
          input.atMs,
          input.attemptId,
          input.runId,
        );
      if (attempt.changes !== 1) throw new TransitionConflictError(input.runId);
      const successor = this.#database
        .prepare(
          `INSERT INTO attempts (
            id, run_id, installation_id, repository_id, attempt_number,
            state, retry_after_ms, created_at_ms
          )
          SELECT ?, run_id, installation_id, repository_id, attempt_number + 1,
            'queued', ?, ?
          FROM attempts WHERE id = ? AND run_id = ? AND state = 'retryable_failed'`,
        )
        .run(input.nextAttemptId, plan.retryAfterMs, input.atMs, input.attemptId, input.runId);
      if (successor.changes !== 1) throw new TransitionConflictError(input.runId);
      const run = this.#database
        .prepare(
          `UPDATE runs
          SET state_version = state_version + 1, reason_code = ?, retry_after_ms = ?,
            available_at_ms = ?, updated_at_ms = ?, lease_owner = NULL,
            lease_expires_at_ms = NULL
          WHERE id = ? AND state = 'running' AND state_version = ? AND updated_at_ms <= ?`,
        )
        .run(
          plan.reasonCode,
          plan.retryAfterMs,
          plan.availableAtMs,
          input.atMs,
          input.runId,
          input.expectedVersion,
          input.atMs,
        );
      if (run.changes !== 1) throw new TransitionConflictError(input.runId);
      return input.expectedVersion + 1;
    })(command);
  }

  commitReviewPublication(command: CommitReviewPublication): number {
    return this.#database.transaction((input: CommitReviewPublication) => {
      this.#assertOwnership();
      if (
        !isReviewDecisionForValidatedReview(input.decision, input.validatedReview) ||
        !isTrustedReviewPublicationPlan(input.plan)
      ) {
        throw new Error("review publication requires trusted validation, decision, and plan");
      }
      const planPayload = {
        version: input.plan.version,
        identity: input.plan.identity,
        verdict: input.plan.verdict,
        reasonCodes: input.plan.reasonCodes,
        review: input.plan.review,
        checkRun: input.plan.checkRun,
      };
      if (digestJson(planPayload) !== input.plan.payloadDigest) {
        throw new Error("review publication plan digest is invalid");
      }
      const row = this.#database
        .prepare(
          `SELECT installation_id AS installationId, repository_id AS repositoryId,
            subject_number AS subjectNumber, base_sha AS baseSha, head_sha AS headSha,
            merge_base_sha AS mergeBaseSha, policy_hash AS policyHash,
            configuration_hash AS configurationHash, result_digest AS resultDigest,
            state_version AS stateVersion, max_attempts AS maxAttempts,
            max_retry_backoff_ms AS maxRetryBackoffMs, updated_at_ms AS updatedAtMs
          FROM runs WHERE id = ? AND workflow = 'pull_request_review'
            AND state = 'validating' AND state_version = ?`,
        )
        .get(input.runId, input.expectedVersion) as PublicationRunRow | undefined;
      if (row === undefined) throw new TransitionConflictError(input.runId);
      this.#assertExactObservation(input.runId, row, input.observation);
      const identity = input.plan.identity;
      if (
        row.resultDigest !== input.resultDigest ||
        identity.installationId !== row.installationId ||
        identity.repositoryId !== row.repositoryId ||
        identity.pullRequestNumber !== row.subjectNumber ||
        identity.runId !== input.runId ||
        identity.headSha !== row.headSha ||
        identity.policyHash !== row.policyHash ||
        identity.configurationHash !== row.configurationHash ||
        input.plan.verdict !== input.decision.verdict ||
        JSON.stringify(input.plan.reasonCodes) !== JSON.stringify(input.decision.reasonCodes)
      ) {
        throw new TransitionConflictError(input.runId);
      }

      const snapshot: StoredReviewSnapshot = {
        review: input.validatedReview.review,
        // One observation may back several restatements of evidence, while reconsideration requires
        // unique observations.
        observations: [
          ...new Map(
            input.decision.evidence
              .flatMap(({ observations }) => observations)
              .map((observation) => [observationUniquenessKey(observation), observation]),
          ).values(),
        ],
      };
      this.#database
        .prepare(
          "INSERT INTO review_snapshots (run_id, snapshot_json, snapshot_digest) VALUES (?, ?, ?)",
        )
        .run(input.runId, JSON.stringify(snapshot), digestJson(snapshot as unknown as JsonValue));

      // Mechanical evidence and finding identifiers belong to the coordinator: an ordinal in the
      // accepted decision, not a model-owned name.
      const evidenceRowIdByKey = new Map<string, string>();
      for (const [index, assessment] of input.decision.evidence.entries()) {
        const latestObservation = assessment.observations.at(-1);
        const evidenceLocalId = `e-${String(index + 1)}`;
        evidenceRowIdByKey.set(
          evidenceIdentityKey(assessment.evidence),
          `${input.runId}:evidence:${evidenceLocalId}`,
        );
        this.#database
          .prepare(
            `INSERT INTO evidence (
              id, run_id, local_id, provenance_class, verification_status,
              claim, source, source_version, retrieved_at_ms, exit_status,
              content_digest, created_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            `${input.runId}:evidence:${evidenceLocalId}`,
            input.runId,
            evidenceLocalId,
            latestObservation?.provenanceClass ?? assessment.evidence.provenance_class,
            assessment.status,
            assessment.evidence.claim,
            latestObservation?.source ?? assessment.evidence.source,
            assessment.evidence.version ?? null,
            latestObservation?.retrievedAtMs ?? null,
            assessment.evidence.exit_status ?? null,
            assessment.evidence.content_digest,
            input.atMs,
          );
      }
      // A policy-citation-withdrawn finding is not part of the decision but is printed for the reader:
      // without a record, the next run would declare its location as missed earlier.
      for (const [index, suppressed] of (input.suppressedFindings ?? []).entries()) {
        const suppressedLocalId = `s-${String(index + 1)}`;
        const candidate = suppressed.candidate;
        const suppressedFindingId = `${input.runId}:finding:${suppressedLocalId}`;
        this.#database
          .prepare(
            `INSERT INTO findings (
              id, run_id, local_id, finding_id, normalized_fingerprint,
              severity, actionability, category, title, body, suggestion,
              location_type, location_json, confidence, evidence_status, lifecycle_status,
              created_at_ms, updated_at_ms
            ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'structurally_valid', 'dismissed', ?, ?)`,
          )
          .run(
            suppressedFindingId,
            input.runId,
            suppressedLocalId,
            normalizedFindingFingerprint({
              installationId: row.installationId,
              repositoryId: row.repositoryId,
              subjectNumber: row.subjectNumber,
              finding: candidate,
            }),
            candidate.severity,
            candidate.actionability,
            candidate.category,
            candidate.title,
            candidate.body,
            candidate.suggestion ?? null,
            candidate.location.type,
            JSON.stringify(candidate.location),
            candidate.confidence,
            input.atMs,
            input.atMs,
          );
        // Without this record the quarantine loses the citation: the rejection code and the per-evidence
        // breakdown stay next to the s-N row, not only as an aggregate in the durable journal.
        this.#database
          .prepare(
            `INSERT INTO policy_citation_quarantines (
              run_id, finding_id, reason_code, recorded_at_ms
            ) VALUES (?, ?, ?, ?)`,
          )
          .run(input.runId, suppressedFindingId, suppressed.code, input.atMs);
        for (const [evidenceIndex, item] of suppressed.evidence.entries()) {
          this.#database
            .prepare(
              `INSERT INTO policy_citation_quarantine_evidence (
                run_id, finding_id, evidence_index, source, content_digest, claim,
                digest_known, path_matched
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              input.runId,
              suppressedFindingId,
              evidenceIndex,
              item.source,
              item.contentDigest,
              item.claim,
              item.digestKnown ? 1 : 0,
              item.pathMatched ? 1 : 0,
            );
        }
      }
      const findingIdByLocalId = new Map<string, string>();
      const findingPublicIds = assignReviewFindingIds(input.decision);
      for (const [findingIndex, assessment] of input.decision.findings.entries()) {
        const candidate = assessment.candidate;
        const findingLocalId = findingPublicIds.get(candidate) ?? `f-${String(findingIndex + 1)}`;
        const normalizedFingerprint = normalizedFindingFingerprint({
          installationId: row.installationId,
          repositoryId: row.repositoryId,
          subjectNumber: row.subjectNumber,
          finding: candidate,
        });
        const prior = this.#database
          .prepare(
            `SELECT finding.finding_id AS findingId
          FROM findings AS finding JOIN runs AS prior_run ON prior_run.id = finding.run_id
          WHERE prior_run.installation_id = ? AND prior_run.repository_id = ?
            AND prior_run.subject_number = ? AND prior_run.workflow = 'pull_request_review'
            AND finding.normalized_fingerprint = ? AND finding.finding_id IS NOT NULL
          ORDER BY finding.created_at_ms DESC LIMIT 1`,
          )
          .get(row.installationId, row.repositoryId, row.subjectNumber, normalizedFingerprint) as
          | { readonly findingId: string }
          | undefined;
        const publicFindingId = prior?.findingId ?? `grom-${normalizedFingerprint.slice(7, 39)}`;
        const findingRowId = `${input.runId}:finding:${findingLocalId}`;
        findingIdByLocalId.set(findingLocalId, publicFindingId);
        this.#database
          .prepare(
            `INSERT INTO findings (
              id, run_id, local_id, finding_id, normalized_fingerprint,
              severity, actionability, category, title, body, suggestion,
              location_type, location_json, confidence, evidence_status, lifecycle_status,
              created_at_ms, updated_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
          )
          .run(
            findingRowId,
            input.runId,
            findingLocalId,
            publicFindingId,
            normalizedFingerprint,
            candidate.severity,
            candidate.actionability,
            candidate.category,
            candidate.title,
            candidate.body,
            candidate.suggestion ?? null,
            candidate.location.type,
            JSON.stringify(candidate.location),
            candidate.confidence,
            assessment.status,
            input.atMs,
            input.atMs,
          );
        const linkedEvidenceRowIds = new Set(
          (candidate.evidence ?? []).flatMap((entry) => {
            const rowId = evidenceRowIdByKey.get(evidenceIdentityKey(entry));
            return rowId === undefined ? [] : [rowId];
          }),
        );
        for (const evidenceRowId of linkedEvidenceRowIds) {
          this.#database
            .prepare(
              `INSERT INTO finding_evidence (run_id, finding_id, evidence_id)
              VALUES (?, ?, ?)`,
            )
            .run(input.runId, findingRowId, evidenceRowId);
        }
        for (const issue of input.validatedReview.findings[findingIndex]?.issues ?? []) {
          this.#database
            .prepare(
              `INSERT INTO finding_structural_issues (run_id, finding_id, code, path)
              VALUES (?, ?, ?, ?)`,
            )
            .run(input.runId, findingRowId, issue.code, issue.path);
        }
      }

      const currentFindingIds = [...new Set(findingIdByLocalId.values())];
      const priorFindingsScope = `run_id IN (
          SELECT id FROM runs WHERE installation_id = ? AND repository_id = ?
            AND subject_number = ? AND workflow = 'pull_request_review' AND id <> ?
        )`;
      this.#database
        .prepare(
          `UPDATE findings SET lifecycle_status = 'superseded', updated_at_ms = ?
          WHERE lifecycle_status = 'open' AND ${priorFindingsScope}`,
        )
        .run(input.atMs, row.installationId, row.repositoryId, row.subjectNumber, input.runId);
      const resolvedPriorFindingsSql = `UPDATE findings SET lifecycle_status = 'resolved',
          updated_at_ms = ?
        WHERE lifecycle_status = 'superseded' AND ${priorFindingsScope}
          AND (SELECT head_sha FROM runs WHERE runs.id = findings.run_id) <> ?`;
      this.#database
        .prepare(
          currentFindingIds.length === 0
            ? resolvedPriorFindingsSql
            : `${resolvedPriorFindingsSql} AND finding_id NOT IN (${currentFindingIds.map(() => "?").join(",")})`,
        )
        .run(
          input.atMs,
          row.installationId,
          row.repositoryId,
          row.subjectNumber,
          input.runId,
          row.headSha,
          ...currentFindingIds,
        );

      const reviewPayload = {
        ...input.plan.review,
        inlineComments: input.plan.review.inlineComments.map((comment) => ({
          ...comment,
          findingId: findingIdByLocalId.get(comment.findingLocalId) ?? null,
        })),
      };

      const discussionRow = this.#database
        .prepare("SELECT discussion_json AS json FROM review_discussions WHERE run_id = ?")
        .get(input.runId) as { json: string } | undefined;
      const persistedDiscussion =
        discussionRow === undefined
          ? []
          : (JSON.parse(discussionRow.json) as ReviewDiscussionEntry[]);
      const reviewDiscussion =
        persistedDiscussion.length === 0
          ? {}
          : { reviewDiscussion: persistedDiscussion as unknown as JsonValue };
      const artifacts = [
        {
          kind: "review" as const,
          publicationId: input.reviewPublicationId,
          outboxId: input.reviewOutboxId,
          reviewEvent: input.plan.review.event,
          checkConclusion: null,
          payload: {
            ...reviewDiscussion,
            version: input.plan.version,
            identity: input.plan.identity,
            verdict: input.plan.verdict,
            reasonCodes: input.plan.reasonCodes,
            review: reviewPayload,
          },
        },
        {
          kind: "check_run" as const,
          publicationId: input.checkPublicationId,
          outboxId: input.checkOutboxId,
          reviewEvent: null,
          checkConclusion: input.plan.checkRun.conclusion,
          payload: {
            version: input.plan.version,
            identity: input.plan.identity,
            verdict: input.plan.verdict,
            reasonCodes: input.plan.reasonCodes,
            checkRun: input.plan.checkRun,
          },
        },
      ];
      for (const artifact of artifacts) {
        const predecessor = this.#database
          .prepare(
            `SELECT id, github_artifact_id AS remoteId, review_event AS reviewEvent
            FROM publications
            WHERE installation_id = ? AND repository_id = ? AND subject_number = ?
              AND head_sha = ? AND kind = ? AND state = 'active'`,
          )
          .get(
            row.installationId,
            row.repositoryId,
            row.subjectNumber,
            row.headSha,
            artifact.kind,
          ) as
          | { readonly id: string; readonly remoteId: string; readonly reviewEvent: string | null }
          | undefined;
        const operation =
          predecessor === undefined ? "create" : artifact.kind === "review" ? "create" : "update";
        const payloadDigest = digestJson(artifact.payload);
        const idempotencyKey = `grom:${input.runId}:${artifact.kind}:${payloadDigest}`;
        this.#database
          .prepare(
            `INSERT INTO publications (
              id, run_id, installation_id, repository_id, subject_number,
              head_sha, policy_hash, kind, state, review_event, check_conclusion,
              idempotency_key, predecessor_publication_id, payload_digest,
              created_at_ms, updated_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'planned', ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            artifact.publicationId,
            input.runId,
            row.installationId,
            row.repositoryId,
            row.subjectNumber,
            row.headSha,
            row.policyHash,
            artifact.kind,
            artifact.reviewEvent,
            artifact.checkConclusion,
            idempotencyKey,
            predecessor?.id ?? null,
            payloadDigest,
            input.atMs,
            input.atMs,
          );
        this.#database
          .prepare(
            `INSERT INTO publication_outbox (
              id, run_id, publication_id, installation_id, repository_id,
              subject_number, head_sha, policy_hash, operation, state,
              idempotency_key, payload_json, payload_digest, available_at_ms,
              created_at_ms, updated_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            artifact.outboxId,
            input.runId,
            artifact.publicationId,
            row.installationId,
            row.repositoryId,
            row.subjectNumber,
            row.headSha,
            row.policyHash,
            operation,
            idempotencyKey,
            JSON.stringify(artifact.payload),
            payloadDigest,
            input.atMs,
            input.atMs,
            input.atMs,
          );
      }
      this.#insertRunEvent({
        eventId: input.eventId,
        runId: input.runId,
        sequence: input.expectedVersion + 1,
        eventKind: "transition",
        fromState: "validating",
        toState: "publishing",
        reasonCode: null,
        attemptId: null,
        observation: input.observation,
        atMs: input.atMs,
      });
      const updated = this.#database
        .prepare(
          `UPDATE runs SET state = 'publishing', state_version = state_version + 1,
            verdict = ?, updated_at_ms = ?
          WHERE id = ? AND state = 'validating' AND state_version = ?
            AND result_digest = ? AND updated_at_ms <= ?`,
        )
        .run(
          input.decision.verdict,
          input.atMs,
          input.runId,
          input.expectedVersion,
          input.resultDigest,
          input.atMs,
        );
      if (updated.changes !== 1) throw new TransitionConflictError(input.runId);
      return input.expectedVersion + 1;
    })(command);
  }

  commitIssueTriagePublication(command: CommitIssueTriagePublication): number {
    return this.#database.transaction((input: CommitIssueTriagePublication) => {
      this.#assertOwnership();
      if (
        !isValidatedIssueAnalysis(input.validatedTriage) ||
        !isIssueAnalysisCommentPlan(input.plan)
      ) {
        throw new Error("issue triage publication requires trusted validation and rendering");
      }
      const row = this.#database
        .prepare(
          `SELECT installation_id AS installationId, repository_id AS repositoryId,
            subject_number AS subjectNumber, base_sha AS baseSha, head_sha AS headSha,
            merge_base_sha AS mergeBaseSha, policy_hash AS policyHash,
            configuration_hash AS configurationHash, result_digest AS resultDigest,
            target_revision_digest AS targetRevisionDigest,
            state_version AS stateVersion, max_attempts AS maxAttempts,
            max_retry_backoff_ms AS maxRetryBackoffMs, updated_at_ms AS updatedAtMs
            , project_key AS projectKey, project_source_sha AS projectSourceSha,
            project_schema_digest AS projectSchemaDigest,
            project_manifest_digest AS projectManifestDigest,
            project_resolution_digest AS projectResolutionDigest
          FROM runs WHERE id = ? AND workflow = 'issue_triage'
            AND state = 'validating' AND state_version = ?`,
        )
        .get(input.runId, input.expectedVersion) as
        | (PublicationRunRow & { readonly targetRevisionDigest: string })
        | undefined;
      if (row === undefined) throw new TransitionConflictError(input.runId);
      this.#assertExactObservation(input.runId, row, input.observation);
      const identity = input.plan.identity;
      const analysis = input.validatedTriage.value;
      if (
        row.resultDigest !== input.resultDigest ||
        row.headSha !== null ||
        row.mergeBaseSha !== null ||
        identity.installationId !== row.installationId ||
        identity.repositoryId !== row.repositoryId ||
        identity.issueNumber !== row.subjectNumber ||
        identity.runId !== input.runId ||
        identity.baseSha !== row.baseSha ||
        identity.policyHash !== row.policyHash ||
        identity.configurationHash !== row.configurationHash ||
        analysis.disposition !== input.plan.outcome ||
        digestJson({ outcome: input.plan.outcome, body: input.plan.body }) !==
          input.plan.payloadDigest
      ) {
        throw new TransitionConflictError(input.runId);
      }
      const predecessor = this.#database
        .prepare(
          `SELECT publication.id, publication.github_artifact_id AS remoteId,
            predecessor_run.target_revision_digest AS targetRevisionDigest
          FROM publications AS publication
          JOIN runs AS predecessor_run ON predecessor_run.id = publication.run_id
          WHERE publication.installation_id = ? AND publication.repository_id = ?
            AND publication.subject_number = ? AND publication.kind = 'issue_comment'
            AND publication.state = 'active'`,
        )
        .get(row.installationId, row.repositoryId, row.subjectNumber) as
        | {
            readonly id: string;
            readonly remoteId: string;
            readonly targetRevisionDigest: string | null;
          }
        | undefined;
      const payload = {
        version: input.plan.version,
        identity: input.plan.identity,
        outcome: input.plan.outcome,
        body: input.plan.body,
      };
      const payloadDigest = digestJson(payload);
      const idempotencyKey = `grom:${input.runId}:issue_comment:${payloadDigest}`;
      this.#database
        .prepare(
          `INSERT INTO publications (
            id, run_id, installation_id, repository_id, subject_number,
            head_sha, policy_hash, kind, state, review_event, check_conclusion,
            idempotency_key, predecessor_publication_id, payload_digest,
            created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'issue_comment', 'planned', NULL, NULL, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.publicationId,
          input.runId,
          row.installationId,
          row.repositoryId,
          row.subjectNumber,
          row.baseSha,
          row.policyHash,
          idempotencyKey,
          predecessor?.id ?? null,
          payloadDigest,
          input.atMs,
          input.atMs,
        );
      this.#database
        .prepare(
          `INSERT INTO publication_outbox (
            id, run_id, publication_id, installation_id, repository_id,
            subject_number, head_sha, policy_hash, operation, state,
            idempotency_key, payload_json, payload_digest, available_at_ms,
            created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.outboxId,
          input.runId,
          input.publicationId,
          row.installationId,
          row.repositoryId,
          row.subjectNumber,
          row.baseSha,
          row.policyHash,
          predecessor?.targetRevisionDigest === row.targetRevisionDigest ? "update" : "create",
          idempotencyKey,
          JSON.stringify(payload),
          payloadDigest,
          input.atMs,
          input.atMs,
          input.atMs,
        );
      this.#insertRunEvent({
        eventId: input.eventId,
        runId: input.runId,
        sequence: input.expectedVersion + 1,
        eventKind: "transition",
        fromState: "validating",
        toState: "publishing",
        reasonCode: null,
        attemptId: null,
        observation: input.observation,
        atMs: input.atMs,
      });
      const updated = this.#database
        .prepare(
          `UPDATE runs SET state = 'publishing', state_version = state_version + 1,
            updated_at_ms = ?
          WHERE id = ? AND state = 'validating' AND state_version = ?
            AND result_digest = ? AND updated_at_ms <= ?`,
        )
        .run(input.atMs, input.runId, input.expectedVersion, input.resultDigest, input.atMs);
      if (updated.changes !== 1) throw new TransitionConflictError(input.runId);
      return input.expectedVersion + 1;
    })(command);
  }

  claimPublicationOutbox(command: ClaimPublicationOutbox): ClaimedPublicationOutbox | null {
    return this.#database.transaction((input: ClaimPublicationOutbox) => {
      this.#assertOwnership();
      if (
        input.leaseOwner.length === 0 ||
        input.leaseExpiresAtMs <= input.atMs ||
        !Number.isSafeInteger(input.atMs)
      ) {
        throw new Error("publication claim requires a valid lease");
      }
      const row = this.#database
        .prepare(
          `SELECT outbox.id AS outboxId, outbox.publication_id AS publicationId,
            outbox.run_id AS runId, publication.kind AS kind,
            publication.review_event AS reviewEvent,
            outbox.operation AS operation, outbox.installation_id AS installationId,
            outbox.repository_id AS repositoryId, outbox.subject_number AS subjectNumber,
            run.base_sha AS baseSha, outbox.head_sha AS headSha,
            run.merge_base_sha AS mergeBaseSha, outbox.policy_hash AS policyHash,
            run.configuration_hash AS configurationHash,
            run.target_revision_digest AS targetRevisionDigest,
            outbox.payload_json AS payloadJson,
            outbox.payload_digest AS payloadDigest, outbox.idempotency_key AS idempotencyKey,
            predecessor.github_artifact_id AS predecessorRemoteId,
            predecessor_run.target_revision_digest AS predecessorTargetRevisionDigest,
            predecessor.review_event AS predecessorReviewEvent,
            sibling.id AS siblingPublicationId, sibling.kind AS siblingKind,
            sibling.github_artifact_id AS siblingRemoteId,
            outbox.attempt_count AS attemptCount,
            outbox.authority_failure_count AS authorityFailureCount,
            run.state_version AS stateVersion,
            run.max_attempts AS maxAttempts,
            run.max_retry_backoff_ms AS maxRetryBackoffMs,
            run.updated_at_ms AS updatedAtMs
          FROM publication_outbox AS outbox
          JOIN publications AS publication ON publication.id = outbox.publication_id
          JOIN runs AS run ON run.id = outbox.run_id
          LEFT JOIN publications AS predecessor
            ON predecessor.id = publication.predecessor_publication_id
          LEFT JOIN runs AS predecessor_run ON predecessor_run.id = predecessor.run_id
          LEFT JOIN publications AS pair_review
            ON pair_review.run_id = outbox.run_id AND pair_review.kind = 'review'
          LEFT JOIN publications AS sibling
            ON sibling.run_id = outbox.run_id AND sibling.id <> publication.id
              AND sibling.state = 'active'
          WHERE run.state = 'publishing' AND run.workflow = ?
            AND (? IS NULL OR run.id = ?)
            AND (? IS NOT NULL OR NOT EXISTS (
              SELECT 1 FROM publication_outbox AS leased_sibling
              WHERE leased_sibling.run_id = outbox.run_id
                AND leased_sibling.id <> outbox.id
                AND leased_sibling.state = 'leased'
                AND leased_sibling.lease_expires_at_ms > ?
            ))
            AND publication.state = 'planned'
            AND (publication.kind <> 'check_run' OR pair_review.state = 'active') AND (
            (outbox.state IN ('pending', 'retryable_failed') AND outbox.available_at_ms <= ?) OR
            (outbox.state = 'leased' AND outbox.lease_expires_at_ms <= ?)
          )
          ORDER BY outbox.created_at_ms,
            CASE publication.kind WHEN 'review' THEN 0 ELSE 1 END,
            outbox.id
          LIMIT 1`,
        )
        .get(
          input.workflow ?? "pull_request_review",
          input.runId ?? null,
          input.runId ?? null,
          input.runId ?? null,
          input.atMs,
          input.atMs,
          input.atMs,
        ) as PublicationOutboxRow | undefined;
      if (row === undefined) return null;
      const recoveryOnly = row.attemptCount >= row.maxAttempts;
      const claimedAttemptCount = recoveryOnly ? row.attemptCount : row.attemptCount + 1;
      const leaseToken = randomUUID();
      const claimed = this.#database
        .prepare(
          `UPDATE publication_outbox SET state = 'leased', lease_owner = ?,
            lease_token = ?, lease_expires_at_ms = ?, attempt_count = ?,
            updated_at_ms = ?
          WHERE id = ? AND (
            (state IN ('pending', 'retryable_failed') AND available_at_ms <= ?) OR
            (state = 'leased' AND lease_expires_at_ms <= ?)
          )`,
        )
        .run(
          input.leaseOwner,
          leaseToken,
          input.leaseExpiresAtMs,
          claimedAttemptCount,
          input.atMs,
          row.outboxId,
          input.atMs,
          input.atMs,
        );
      requireOneChange(claimed.changes, `publication outbox ${row.outboxId} was not claimed`);
      return this.#claimedPublicationOutbox(
        row,
        leaseToken,
        input.leaseExpiresAtMs,
        claimedAttemptCount,
        recoveryOnly,
      );
    })(command);
  }

  getNextPublicationOutboxWakeAt(input: {
    readonly workflow: "pull_request_review" | "issue_triage";
    readonly afterMs: number;
    readonly runId?: string;
  }): number | null {
    this.#assertOwnership();
    if (!Number.isSafeInteger(input.afterMs) || input.afterMs < 0) {
      throw new Error("publication wake lookup requires valid time");
    }
    const wakeAtMs = this.#database
      .prepare(
        `SELECT MIN(CASE outbox.state
          WHEN 'leased' THEN outbox.lease_expires_at_ms
          ELSE outbox.available_at_ms
        END)
        FROM publication_outbox AS outbox
        JOIN publications AS publication ON publication.id = outbox.publication_id
        JOIN runs AS run ON run.id = outbox.run_id
        WHERE run.state = 'publishing' AND run.workflow = ? AND (? IS NULL OR run.id = ?)
          AND (? IS NULL OR outbox.authority_failure_count < run.max_attempts)
          AND publication.state = 'planned' AND (
            (outbox.state IN ('pending', 'retryable_failed') AND outbox.available_at_ms > ?) OR
            (outbox.state = 'leased' AND outbox.lease_expires_at_ms > ?)
          )`,
      )
      .pluck()
      .get(
        input.workflow,
        input.runId ?? null,
        input.runId ?? null,
        input.runId ?? null,
        input.afterMs,
        input.afterMs,
      ) as number | null;
    return wakeAtMs;
  }

  beginPublicationOutboxAttempt(command: BeginPublicationOutboxAttempt): ClaimedPublicationOutbox {
    return this.#database.transaction((input: BeginPublicationOutboxAttempt) => {
      this.#assertOwnership();
      const row = this.#loadLeasedPublicationOutbox(
        input.outboxId,
        input.leaseOwner,
        input.leaseToken,
        input.atMs,
      );
      if (row.attemptCount !== input.expectedAttemptCount || row.attemptCount >= row.maxAttempts) {
        throw new Error(`publication outbox ${input.outboxId} attempt changed`);
      }
      const started = this.#database
        .prepare(
          `UPDATE publication_outbox SET attempt_count = attempt_count + 1, updated_at_ms = ?
          WHERE id = ? AND state = 'leased' AND lease_owner = ? AND lease_token = ?
            AND lease_expires_at_ms > ? AND attempt_count = ?`,
        )
        .run(
          input.atMs,
          input.outboxId,
          input.leaseOwner,
          input.leaseToken,
          input.atMs,
          input.expectedAttemptCount,
        );
      requireOneChange(
        started.changes,
        `publication outbox ${input.outboxId} attempt did not start`,
      );
      return this.#claimedPublicationOutbox(
        row,
        input.leaseToken,
        row.leaseExpiresAtMs,
        row.attemptCount + 1,
        false,
      );
    })(command);
  }

  completePublicationOutbox(command: CompletePublicationOutbox): ClaimedPublicationOutbox | null {
    return this.#database.transaction((input: CompletePublicationOutbox) => {
      this.#assertOwnership();
      if (input.remoteArtifactId.length === 0) throw new Error("remote artifact id is required");
      const row = this.#loadLeasedPublicationOutbox(
        input.outboxId,
        input.leaseOwner,
        input.leaseToken,
        input.atMs,
      );
      const siblingLeaseExpiresAtMs = (() => {
        if (row.kind !== "review") return null;
        const value = input.siblingLeaseExpiresAtMs;
        if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= input.atMs) {
          throw new Error("review completion requires a fresh sibling lease");
        }
        return value;
      })();
      const recoveryOnly = input.recoveryOnly ?? false;
      if (recoveryOnly && row.attemptCount < row.maxAttempts) {
        throw new Error(`publication outbox ${input.outboxId} recovery mode changed`);
      }
      this.#assertPublicationObservation(row, input.observation, recoveryOnly);
      const inlineArtifacts = input.inlineArtifacts ?? [];
      if (row.kind !== "review" && inlineArtifacts.length > 0) {
        throw new Error("only review publications can own inline artifacts");
      }
      const expectedFindingIds = new Set<string>();
      if (row.kind === "review") {
        const payload = parseJsonObject(row.payloadJson);
        const review = parseJsonObject(JSON.stringify(payload.review));
        if (!Array.isArray(review.inlineComments)) {
          throw new Error("review publication inline payload is invalid");
        }
        for (const value of review.inlineComments) {
          const comment = value as Record<string, unknown>;
          if (typeof comment.findingId !== "string") {
            throw new Error("review publication finding id is invalid");
          }
          expectedFindingIds.add(comment.findingId);
        }
        if (
          inlineArtifacts.length !== expectedFindingIds.size ||
          new Set(inlineArtifacts.map(({ findingId }) => findingId)).size !==
            inlineArtifacts.length ||
          inlineArtifacts.some(
            ({ findingId, remoteCommentId }) =>
              !expectedFindingIds.has(findingId) || remoteCommentId.length === 0,
          )
        ) {
          throw new Error("review publication inline artifacts do not match its plan");
        }
        for (const { findingId } of inlineArtifacts) {
          const finding = this.#database
            .prepare(
              `SELECT count(*) FROM findings
              WHERE run_id = ? AND finding_id = ? AND location_type = 'diff'`,
            )
            .pluck()
            .get(row.runId, findingId) as number;
          if (finding !== 1) throw new Error(`inline finding ${findingId} is not owned by the run`);
        }
      }
      if (row.predecessorRemoteId !== null) {
        // Ready analysis can establish the current revision comment before its publication row.
        if (
          row.operation === "update" &&
          row.predecessorTargetRevisionDigest === row.targetRevisionDigest &&
          row.predecessorRemoteId !== input.remoteArtifactId
        ) {
          throw new Error("updated publication must retain its remote artifact id");
        }
        const predecessor = this.#database
          .prepare(
            `UPDATE publications SET state = ?, updated_at_ms = ?
            WHERE id = (SELECT predecessor_publication_id FROM publications WHERE id = ?)
              AND state = 'active' AND github_artifact_id = ?`,
          )
          .run("superseded", input.atMs, row.publicationId, row.predecessorRemoteId);
        requireOneChange(
          predecessor.changes,
          `publication ${row.publicationId} predecessor is no longer active`,
        );
      }
      const publication = this.#database
        .prepare(
          `UPDATE publications SET state = 'active', github_artifact_id = ?, updated_at_ms = ?
          WHERE id = ? AND state = 'planned' AND updated_at_ms <= ?`,
        )
        .run(input.remoteArtifactId, input.atMs, row.publicationId, input.atMs);
      requireOneChange(publication.changes, `publication ${row.publicationId} is not planned`);
      if (row.kind === "review") {
        this.#database
          .prepare(
            `UPDATE finding_inline_artifacts SET state = 'superseded', updated_at_ms = ?
            WHERE installation_id = ? AND repository_id = ? AND subject_number = ?
              AND head_sha = ? AND state = 'active'
              AND finding_id NOT IN (
                SELECT finding_id FROM findings WHERE run_id = ? AND finding_id IS NOT NULL
              )`,
          )
          .run(
            input.atMs,
            row.installationId,
            row.repositoryId,
            row.subjectNumber,
            row.headSha,
            row.runId,
          );
        for (const artifact of inlineArtifacts) {
          this.#database
            .prepare(
              `INSERT INTO finding_inline_artifacts (
                finding_id, installation_id, repository_id, subject_number,
                head_sha, review_id, comment_id, state, updated_at_ms
              ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)
              ON CONFLICT(finding_id, head_sha) DO UPDATE SET
                review_id = excluded.review_id, comment_id = excluded.comment_id,
                state = 'active', updated_at_ms = excluded.updated_at_ms`,
            )
            .run(
              artifact.findingId,
              row.installationId,
              row.repositoryId,
              row.subjectNumber,
              row.headSha,
              input.remoteArtifactId,
              artifact.remoteCommentId,
              input.atMs,
            );
        }
      }
      const outbox = this.#database
        .prepare(
          `UPDATE publication_outbox SET state = 'delivered', lease_owner = NULL,
            lease_token = NULL, lease_expires_at_ms = NULL, delivered_at_ms = ?, updated_at_ms = ?
          WHERE id = ? AND state = 'leased' AND lease_owner = ? AND lease_token = ?
            AND lease_expires_at_ms > ?`,
        )
        .run(
          input.atMs,
          input.atMs,
          input.outboxId,
          input.leaseOwner,
          input.leaseToken,
          input.atMs,
        );
      requireOneChange(outbox.changes, `publication outbox ${input.outboxId} is not leased`);
      let reservedSibling: ClaimedPublicationOutbox | null = null;
      if (row.kind === "review") {
        if (siblingLeaseExpiresAtMs === null) {
          throw new Error("review completion requires a fresh sibling lease");
        }
        const siblingState = this.#database
          .prepare(
            `SELECT publication.state AS publicationState, outbox.id AS outboxId,
              outbox.state AS outboxState, outbox.attempt_count AS attemptCount,
              outbox.available_at_ms AS availableAtMs,
              outbox.lease_expires_at_ms AS leaseExpiresAtMs
            FROM publication_outbox AS outbox
            JOIN publications AS publication ON publication.id = outbox.publication_id
            WHERE publication.run_id = ? AND publication.kind = 'check_run'`,
          )
          .get(row.runId) as
          | {
              readonly publicationState: string;
              readonly outboxId: string;
              readonly outboxState: string;
              readonly attemptCount: number;
              readonly availableAtMs: number;
              readonly leaseExpiresAtMs: number | null;
            }
          | undefined;
        if (siblingState === undefined) {
          throw new Error(`review publication ${row.publicationId} has no check`);
        }
        const siblingCanBeReserved =
          siblingState.publicationState === "planned" &&
          (((siblingState.outboxState === "pending" ||
            siblingState.outboxState === "retryable_failed") &&
            siblingState.availableAtMs <= input.atMs) ||
            (siblingState.outboxState === "leased" &&
              siblingState.leaseExpiresAtMs !== null &&
              siblingState.leaseExpiresAtMs <= input.atMs));
        if (siblingCanBeReserved) {
          const siblingLeaseToken = randomUUID();
          const recoveryOnly = siblingState.attemptCount >= row.maxAttempts;
          const attemptCount = siblingState.attemptCount;
          const siblingLease = this.#database
            .prepare(
              `UPDATE publication_outbox SET state = 'leased', lease_owner = ?,
                lease_token = ?, lease_expires_at_ms = ?, updated_at_ms = ?
              WHERE id = ? AND (
                (state IN ('pending', 'retryable_failed') AND available_at_ms <= ?) OR
                (state = 'leased' AND lease_expires_at_ms <= ?)
              )
              RETURNING id AS outboxId`,
            )
            .get(
              input.leaseOwner,
              siblingLeaseToken,
              siblingLeaseExpiresAtMs,
              input.atMs,
              siblingState.outboxId,
              input.atMs,
              input.atMs,
            ) as { readonly outboxId: string } | undefined;
          if (siblingLease === undefined) {
            throw new Error(`review publication ${row.publicationId} did not reserve its check`);
          }
          const sibling = this.#loadLeasedPublicationOutbox(
            siblingLease.outboxId,
            input.leaseOwner,
            siblingLeaseToken,
            input.atMs,
          );
          reservedSibling = this.#claimedPublicationOutbox(
            sibling,
            siblingLeaseToken,
            siblingLeaseExpiresAtMs,
            attemptCount,
            recoveryOnly,
          );
        }
      }
      const deliveredCount = this.#database
        .prepare(
          `SELECT COUNT(DISTINCT publication.kind)
          FROM publications AS publication
          JOIN publication_outbox AS outbox ON outbox.publication_id = publication.id
          WHERE publication.run_id = ? AND publication.state = 'active'
            AND outbox.state = 'delivered'`,
        )
        .pluck()
        .get(row.runId) as number;
      if (deliveredCount !== (row.kind === "issue_comment" ? 1 : 2)) return reservedSibling;
      this.#insertRunEvent({
        eventId: input.completionEventId,
        runId: row.runId,
        sequence: row.stateVersion + 1,
        eventKind: "transition",
        fromState: "publishing",
        toState: "completed",
        reasonCode: null,
        attemptId: null,
        observation: input.observation,
        atMs: input.atMs,
      });
      const run = this.#database
        .prepare(
          `UPDATE runs SET state = 'completed', state_version = state_version + 1,
            completed_at_ms = ?, updated_at_ms = ?
          WHERE id = ? AND state = 'publishing' AND state_version = ?
            AND updated_at_ms <= ?`,
        )
        .run(input.atMs, input.atMs, row.runId, row.stateVersion, input.atMs);
      if (run.changes !== 1) throw new TransitionConflictError(row.runId);
      return reservedSibling;
    })(command);
  }

  retryPublicationOutbox(command: RetryPublicationOutbox): void {
    this.#database.transaction((input: RetryPublicationOutbox) => {
      this.#assertOwnership();
      if (
        input.errorCode.length === 0 ||
        input.errorCode.length > 200 ||
        input.availableAtMs < input.atMs
      ) {
        throw new Error("publication retry metadata is invalid");
      }
      const row = this.#loadLeasedPublicationOutbox(
        input.outboxId,
        input.leaseOwner,
        input.leaseToken,
        input.atMs,
      );
      if (input.availableAtMs - input.atMs > row.maxRetryBackoffMs) {
        throw new Error("publication retry exceeds the committed backoff limit");
      }
      const authorityFailure =
        input.errorCode === "authority_unavailable" ||
        input.errorCode.startsWith("authority_unavailable:");
      if (
        !input.releaseUnmutatedAttempt &&
        row.attemptCount >= row.maxAttempts &&
        row.siblingPublicationId === null &&
        !authorityFailure
      ) {
        throw new Error("exhausted publication may only retry sibling compensation");
      }
      if (input.releaseUnmutatedAttempt && !authorityFailure) {
        throw new Error("only an authority preflight failure may release an unmutated attempt");
      }
      const result = this.#database
        .prepare(
          `UPDATE publication_outbox SET state = 'retryable_failed',
            available_at_ms = ?, lease_owner = NULL, lease_token = NULL,
            lease_expires_at_ms = NULL,
            attempt_count = attempt_count - ?,
            authority_failure_count = CASE
              WHEN ? THEN MIN(authority_failure_count + 1, ?)
              ELSE authority_failure_count
            END,
            last_error = ?, updated_at_ms = ?
          WHERE id = ? AND state = 'leased' AND lease_owner = ? AND lease_token = ?
            AND lease_expires_at_ms > ? AND attempt_count >= ?`,
        )
        .run(
          input.availableAtMs,
          input.releaseUnmutatedAttempt ? 1 : 0,
          authorityFailure ? 1 : 0,
          row.maxAttempts,
          input.errorCode,
          input.atMs,
          input.outboxId,
          input.leaseOwner,
          input.leaseToken,
          input.atMs,
          input.releaseUnmutatedAttempt ? 1 : 0,
        );
      requireOneChange(result.changes, `publication outbox ${input.outboxId} is not leased`);
    })(command);
  }

  rejectPublicationOutbox(command: RejectPublicationOutbox): void {
    this.#database.transaction((input: RejectPublicationOutbox) => {
      this.#assertOwnership();
      const row = this.#loadLeasedPublicationOutbox(
        input.outboxId,
        input.leaseOwner,
        input.leaseToken,
        input.atMs,
      );
      const validReason =
        (input.reasonCode === "stale_head" && input.observation.headSha !== row.headSha) ||
        (input.reasonCode === "stale_base" &&
          (input.observation.baseSha !== row.baseSha ||
            input.observation.mergeBaseSha !== row.mergeBaseSha)) ||
        (input.reasonCode === "stale_policy" &&
          (input.observation.policyHash !== row.policyHash ||
            input.observation.configurationHash !== row.configurationHash ||
            input.observation.installationId !== row.installationId ||
            input.observation.repositoryId !== row.repositoryId ||
            input.observation.subjectNumber !== row.subjectNumber)) ||
        (input.reasonCode === "stale_revision" &&
          row.targetRevisionDigest !== null &&
          input.observation.targetRevisionDigest !== row.targetRevisionDigest) ||
        (input.reasonCode === "target_ineligible" && !input.observation.targetEligible) ||
        (input.reasonCode === "stale_discussion" && input.observation.discussionFresh === false);
      if (!validReason) throw new TransitionConflictError(row.runId);
      this.#database
        .prepare(
          `UPDATE publication_outbox SET state = 'terminal_failed', lease_owner = NULL,
            lease_token = NULL, lease_expires_at_ms = NULL, last_error = ?, updated_at_ms = ?
          WHERE run_id = ? AND state IN ('pending', 'leased', 'retryable_failed')`,
        )
        .run(input.reasonCode, input.atMs, row.runId);
      this.#database
        .prepare(
          `UPDATE publications SET state = 'failed', updated_at_ms = ?
          WHERE run_id = ? AND state = 'planned'`,
        )
        .run(input.atMs, row.runId);
      this.#insertRunEvent({
        eventId: input.eventId,
        runId: row.runId,
        sequence: row.stateVersion + 1,
        eventKind: "transition",
        fromState: "publishing",
        toState: "superseded",
        reasonCode: input.reasonCode,
        attemptId: null,
        observation: input.observation,
        atMs: input.atMs,
      });
      const run = this.#database
        .prepare(
          `UPDATE runs SET state = 'superseded', state_version = state_version + 1,
            reason_code = ?, completed_at_ms = ?, updated_at_ms = ?
          WHERE id = ? AND state = 'publishing' AND state_version = ?
            AND updated_at_ms <= ?`,
        )
        .run(input.reasonCode, input.atMs, input.atMs, row.runId, row.stateVersion, input.atMs);
      if (run.changes !== 1) throw new TransitionConflictError(row.runId);
    })(command);
  }

  failPublicationOutbox(command: FailPublicationOutbox): void {
    this.#database.transaction((input: FailPublicationOutbox) => {
      this.#assertOwnership();
      if (input.errorCode.length === 0 || input.errorCode.length > 200) {
        throw new Error("publication failure code is invalid");
      }
      const row = this.#loadLeasedPublicationOutbox(
        input.outboxId,
        input.leaseOwner,
        input.leaseToken,
        input.atMs,
      );
      const recoveryOnly = input.recoveryOnly ?? false;
      if (recoveryOnly && row.attemptCount < row.maxAttempts) {
        throw new Error(`publication outbox ${input.outboxId} recovery mode changed`);
      }
      if (input.observation === null) {
        if (recoveryOnly || row.siblingPublicationId !== null) {
          throw new Error("only a first attempt without a sibling fails without an observation");
        }
      } else {
        this.#assertPublicationObservation(row, input.observation, recoveryOnly);
      }
      if (
        (row.siblingPublicationId === null) !== (input.compensatedSiblingPublicationId === null) ||
        (row.siblingPublicationId !== null &&
          row.siblingPublicationId !== input.compensatedSiblingPublicationId)
      ) {
        throw new Error("publication failure must compensate its active sibling exactly");
      }
      if (row.siblingPublicationId !== null && row.siblingRemoteId !== null) {
        const sibling = this.#database
          .prepare(
            `UPDATE publications SET state = 'dismissed', updated_at_ms = ?
            WHERE id = ? AND run_id = ? AND state = 'active' AND github_artifact_id = ?`,
          )
          .run(input.atMs, row.siblingPublicationId, row.runId, row.siblingRemoteId);
        requireOneChange(
          sibling.changes,
          `publication ${row.siblingPublicationId} active sibling changed before failure`,
        );
      }
      this.#database
        .prepare(
          `UPDATE publication_outbox SET state = 'terminal_failed', lease_owner = NULL,
            lease_token = NULL, lease_expires_at_ms = NULL, last_error = ?, updated_at_ms = ?
          WHERE run_id = ? AND state IN ('pending', 'leased', 'retryable_failed')`,
        )
        .run(input.errorCode, input.atMs, row.runId);
      this.#database
        .prepare(
          `UPDATE publications SET state = 'failed', updated_at_ms = ?
          WHERE run_id = ? AND state = 'planned'`,
        )
        .run(input.atMs, row.runId);
      this.#insertRunEvent({
        eventId: input.eventId,
        runId: row.runId,
        sequence: row.stateVersion + 1,
        eventKind: "transition",
        fromState: "publishing",
        toState: "failed",
        reasonCode: "publication_failed",
        attemptId: null,
        ...(input.observation === null
          ? {
              observation: {
                baseSha: row.baseSha,
                headSha: row.headSha,
                mergeBaseSha: row.mergeBaseSha,
                policyHash: row.policyHash,
                targetEligible: false,
              },
              observationAvailable: false,
            }
          : { observation: input.observation }),
        atMs: input.atMs,
      });
      const run = this.#database
        .prepare(
          `UPDATE runs SET state = 'failed', state_version = state_version + 1,
            reason_code = 'publication_failed', completed_at_ms = ?, updated_at_ms = ?
          WHERE id = ? AND state = 'publishing' AND state_version = ?
            AND updated_at_ms <= ?`,
        )
        .run(input.atMs, input.atMs, row.runId, row.stateVersion, input.atMs);
      if (run.changes !== 1) throw new TransitionConflictError(row.runId);
    })(command);
  }

  degradePublicationAuthorityUnavailable(command: DegradePublicationAuthorityUnavailable): void {
    this.#database.transaction((input: DegradePublicationAuthorityUnavailable) => {
      this.#assertOwnership();
      const row = this.#loadLeasedPublicationOutbox(
        input.outboxId,
        input.leaseOwner,
        input.leaseToken,
        input.atMs,
      );
      this.#database
        .prepare(
          `UPDATE publication_outbox SET state = 'terminal_failed', lease_owner = NULL,
            lease_token = NULL, lease_expires_at_ms = NULL,
            last_error = ?, updated_at_ms = ?
          WHERE run_id = ? AND state IN ('pending', 'leased', 'retryable_failed')`,
        )
        .run(input.errorCode, input.atMs, row.runId);
      this.#database
        .prepare(
          `UPDATE publications SET state = 'failed', updated_at_ms = ?
          WHERE run_id = ? AND state = 'planned'`,
        )
        .run(input.atMs, row.runId);
      this.#insertRunEvent({
        eventId: input.eventId,
        runId: row.runId,
        sequence: row.stateVersion + 1,
        eventKind: "transition",
        fromState: "publishing",
        toState: "degraded",
        reasonCode: "provider_unavailable",
        attemptId: null,
        observation: {
          baseSha: row.baseSha,
          headSha: row.headSha,
          mergeBaseSha: row.mergeBaseSha,
          policyHash: row.policyHash,
          targetEligible: false,
        },
        observationAvailable: false,
        atMs: input.atMs,
      });
      const run = this.#database
        .prepare(
          `UPDATE runs SET state = 'degraded', state_version = state_version + 1,
            reason_code = 'provider_unavailable', completed_at_ms = ?, updated_at_ms = ?
          WHERE id = ? AND state = 'publishing' AND state_version = ?
            AND updated_at_ms <= ?`,
        )
        .run(input.atMs, input.atMs, row.runId, row.stateVersion, input.atMs);
      if (run.changes !== 1) throw new TransitionConflictError(row.runId);
    })(command);
  }

  decideDelivery(command: DecideDelivery): void {
    this.#database.transaction((input: DecideDelivery) => {
      this.#assertOwnership();
      const delivery = this.#database
        .prepare(
          `SELECT installation_id AS installationId, repository_id AS repositoryId,
            subject_type AS subjectType, subject_number AS subjectNumber
          FROM deliveries WHERE id = ? AND admission_state = 'pending'`,
        )
        .get(input.deliveryId) as DeliveryIdentityRow | undefined;
      if (delivery === undefined) throw new Error(`delivery ${input.deliveryId} is not pending`);
      if (
        input.disposition === "admitted" &&
        ((delivery.subjectType === "pull_request" &&
          input.run.workflow !== "pull_request_review") ||
          (delivery.subjectType === "issue" && input.run.workflow !== "issue_triage"))
      ) {
        throw new Error("delivery subject does not match its workflow");
      }
      if (
        input.disposition === "admitted" &&
        "policyHash" in input &&
        input.policyHash !== input.run.policyHash
      ) {
        throw new Error("admitted delivery policy conflicts with its run");
      }
      const survivor =
        input.disposition === "coalesced"
          ? (this.#database
              .prepare(
                `SELECT policy_hash AS policyHash FROM runs
                WHERE id = ? AND installation_id = ? AND repository_id = ?
                  AND subject_type = ? AND subject_number = ?
                  AND state IN ('queued', 'preparing', 'running', 'validating', 'publishing')`,
              )
              .get(
                input.survivingRunId,
                delivery.installationId,
                delivery.repositoryId,
                delivery.subjectType,
                delivery.subjectNumber,
              ) as SurvivorRunRow | undefined)
          : undefined;
      if (input.disposition === "coalesced" && survivor === undefined) {
        throw new Error("coalesced delivery requires a compatible active surviving run");
      }
      if (input.disposition === "coalesced" && input.policyHash !== survivor?.policyHash) {
        throw new Error("coalesced delivery policy conflicts with its surviving run");
      }
      const decision = this.#database
        .prepare(
          `UPDATE deliveries SET admission_state = 'decided', disposition = ?,
            reason_code = ?, policy_hash = ?, debounce_key = ?,
            duplicate_of_delivery_id = ?, surviving_run_id = ?,
            payload_json = '{"retained":"digest_only"}'
          WHERE id = ? AND admission_state = 'pending'`,
        )
        .run(
          input.disposition,
          input.disposition === "ignored" ? input.reasonCode : null,
          input.disposition === "admitted"
            ? input.run.policyHash
            : input.disposition === "coalesced"
              ? (survivor?.policyHash ?? null)
              : (input.policyHash ?? null),
          input.debounceKey ?? null,
          input.disposition === "duplicate" ? input.duplicateOfDeliveryId : null,
          input.disposition === "coalesced" ? input.survivingRunId : null,
          input.deliveryId,
        );
      requireOneChange(decision.changes, `delivery ${input.deliveryId} is not pending`);
      if (input.disposition !== "admitted") return;
      const run = input.run;
      const inserted = this.#database
        .prepare(
          `INSERT INTO runs (
            id, delivery_id, workflow, installation_id, repository_id,
            subject_type, subject_number, state, max_attempts, max_retry_backoff_ms,
            base_sha, head_sha,
            merge_base_sha, policy_hash, configuration_hash, idempotency_key,
            budgets_json, context_manifest_digest, target_revision_digest, available_at_ms,
            created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          run.id,
          input.deliveryId,
          run.workflow,
          delivery.installationId,
          delivery.repositoryId,
          delivery.subjectType,
          delivery.subjectNumber,
          run.maxAttempts,
          run.maxRetryBackoffMs,
          run.baseSha,
          run.headSha,
          run.mergeBaseSha,
          run.policyHash,
          run.configurationHash,
          run.idempotencyKey,
          JSON.stringify(run.budgets),
          run.contextManifestDigest,
          run.targetRevisionDigest ?? null,
          run.availableAtMs,
          run.createdAtMs,
          run.createdAtMs,
        );
      requireOneChange(inserted.changes, `run ${run.id} was not admitted`);
    })(command);
  }

  #claimedPublicationOutbox(
    row: PublicationOutboxRow,
    leaseToken: string,
    leaseExpiresAtMs: number,
    attemptCount: number,
    recoveryOnly: boolean,
  ): ClaimedPublicationOutbox {
    return deepFreeze({
      outboxId: row.outboxId,
      leaseToken,
      leaseExpiresAtMs,
      publicationId: row.publicationId,
      runId: row.runId,
      kind: row.kind,
      reviewEvent: row.reviewEvent,
      operation: row.operation,
      installationId: row.installationId,
      repositoryId: row.repositoryId,
      subjectNumber: row.subjectNumber,
      baseSha: row.baseSha,
      headSha: row.headSha,
      mergeBaseSha: row.mergeBaseSha,
      policyHash: row.policyHash,
      configurationHash: row.configurationHash,
      targetRevisionDigest: row.targetRevisionDigest,
      payload: parseJsonObject(row.payloadJson),
      payloadDigest: row.payloadDigest,
      idempotencyKey: row.idempotencyKey,
      predecessorRemoteId: row.predecessorRemoteId,
      predecessorReviewEvent: row.predecessorReviewEvent,
      activeSibling:
        row.siblingPublicationId === null ||
        row.siblingKind === null ||
        row.siblingRemoteId === null
          ? null
          : {
              publicationId: row.siblingPublicationId,
              kind: row.siblingKind,
              remoteArtifactId: row.siblingRemoteId,
            },
      attemptCount,
      authorityFailureCount: row.authorityFailureCount,
      recoveryOnly,
      maxAttempts: row.maxAttempts,
      maxRetryBackoffMs: row.maxRetryBackoffMs,
    });
  }

  #loadLeasedPublicationOutbox(
    outboxId: string,
    leaseOwner: string,
    leaseToken: string,
    atMs: number,
  ): PublicationOutboxRow {
    const row = this.#database
      .prepare(
        `SELECT outbox.id AS outboxId, outbox.publication_id AS publicationId,
          outbox.run_id AS runId, publication.kind AS kind,
          publication.review_event AS reviewEvent,
          outbox.operation AS operation, outbox.installation_id AS installationId,
          outbox.repository_id AS repositoryId, outbox.subject_number AS subjectNumber,
          run.base_sha AS baseSha, outbox.head_sha AS headSha,
          run.merge_base_sha AS mergeBaseSha, outbox.policy_hash AS policyHash,
          run.configuration_hash AS configurationHash,
          run.target_revision_digest AS targetRevisionDigest,
          outbox.payload_json AS payloadJson,
          outbox.payload_digest AS payloadDigest, outbox.idempotency_key AS idempotencyKey,
          predecessor.github_artifact_id AS predecessorRemoteId,
          predecessor_run.target_revision_digest AS predecessorTargetRevisionDigest,
          predecessor.review_event AS predecessorReviewEvent,
          sibling.id AS siblingPublicationId, sibling.kind AS siblingKind,
          sibling.github_artifact_id AS siblingRemoteId,
          outbox.attempt_count AS attemptCount,
          outbox.authority_failure_count AS authorityFailureCount,
          run.state_version AS stateVersion,
          run.max_attempts AS maxAttempts,
          run.max_retry_backoff_ms AS maxRetryBackoffMs,
          run.updated_at_ms AS updatedAtMs,
          outbox.lease_token AS leaseToken,
          outbox.lease_expires_at_ms AS leaseExpiresAtMs
        FROM publication_outbox AS outbox
        JOIN publications AS publication ON publication.id = outbox.publication_id
        JOIN runs AS run ON run.id = outbox.run_id
        LEFT JOIN publications AS predecessor
          ON predecessor.id = publication.predecessor_publication_id
        LEFT JOIN runs AS predecessor_run ON predecessor_run.id = predecessor.run_id
        LEFT JOIN publications AS sibling
          ON sibling.run_id = outbox.run_id AND sibling.id <> publication.id
            AND sibling.state = 'active'
        WHERE outbox.id = ? AND outbox.state = 'leased' AND outbox.lease_owner = ?
          AND outbox.lease_token = ? AND outbox.lease_expires_at_ms > ?
          AND publication.state = 'planned' AND run.state = 'publishing'`,
      )
      .get(outboxId, leaseOwner, leaseToken, atMs) as PublicationOutboxRow | undefined;
    if (row === undefined) throw new Error(`publication outbox ${outboxId} is not leased`);
    return row;
  }

  #modelInvocationToolTrace(invocationId: string): JsonValue[] {
    return (
      this.#database
        .prepare(
          `SELECT ordinal, call_id AS callId, tool, arguments_digest AS argumentsDigest,
            response_digest AS responseDigest, success, observation_json AS observationJson,
            observation_digest AS observationDigest
          FROM model_invocation_tool_events WHERE invocation_id = ? ORDER BY ordinal`,
        )
        .all(invocationId) as {
        readonly ordinal: number;
        readonly callId: string;
        readonly tool: string;
        readonly argumentsDigest: string;
        readonly responseDigest: string;
        readonly success: number;
        readonly observationJson: string | null;
        readonly observationDigest: string | null;
      }[]
    ).map(({ observationJson, observationDigest, success, ...event }) => {
      const observation: unknown =
        observationJson === null ? undefined : JSON.parse(observationJson);
      if (observationDigest !== (observation === undefined ? null : digestJson(observation))) {
        throw new Error("model invocation tool observation digest mismatch");
      }
      return {
        ...event,
        success: success === 1,
        ...(observation === undefined ? {} : { observation }),
      } as JsonValue;
    });
  }

  #assertPublicationObservation(
    row: PublicationOutboxRow,
    observation: PublicationAuthorityObservation,
    recoveryOnly = false,
  ): void {
    if (
      recoveryOnly &&
      observation.installationId === row.installationId &&
      observation.repositoryId === row.repositoryId &&
      observation.subjectNumber === row.subjectNumber
    ) {
      return;
    }
    if (
      !observation.targetEligible ||
      observation.installationId !== row.installationId ||
      observation.repositoryId !== row.repositoryId ||
      observation.subjectNumber !== row.subjectNumber ||
      // For issue_comment, the row's base is the analysis's pinned provenance, not authority: the
      // semantic digest below carries revision currency.
      (row.kind === "issue_comment"
        ? observation.headSha !== null || row.baseSha !== row.headSha
        : observation.baseSha !== row.baseSha || observation.headSha !== row.headSha) ||
      observation.mergeBaseSha !== row.mergeBaseSha ||
      observation.policyHash !== row.policyHash ||
      observation.configurationHash !== row.configurationHash ||
      (row.targetRevisionDigest !== null &&
        observation.targetRevisionDigest !== row.targetRevisionDigest)
    ) {
      throw new TransitionConflictError(row.runId);
    }
  }

  #loadRunIdentity(runId: string, state: string, version: number): RunIdentityRow {
    const row = this.#database
      .prepare(
        `SELECT installation_id AS installationId, repository_id AS repositoryId,
          base_sha AS baseSha, head_sha AS headSha, merge_base_sha AS mergeBaseSha,
          policy_hash AS policyHash, max_attempts AS maxAttempts,
          max_retry_backoff_ms AS maxRetryBackoffMs, updated_at_ms AS updatedAtMs
        FROM runs WHERE id = ? AND state = ? AND state_version = ?`,
      )
      .get(runId, state, version) as RunIdentityRow | undefined;
    if (row === undefined) throw new TransitionConflictError(runId);
    return row;
  }

  #loadInferenceRunRow(runId: string, state: string, version: number): InferenceRunRow {
    const row = this.#database
      .prepare(
        `SELECT id AS runId, workflow,
          installation_id AS installationId,
          repository_id AS repositoryId, subject_number AS subjectNumber,
          base_sha AS baseSha, head_sha AS headSha, merge_base_sha AS mergeBaseSha,
          policy_hash AS policyHash, configuration_hash AS configurationHash,
          context_manifest_digest AS contextManifestDigest, budgets_json AS budgetsJson,
          state_version AS stateVersion, available_at_ms AS availableAtMs,
          max_attempts AS maxAttempts, max_retry_backoff_ms AS maxRetryBackoffMs
        FROM runs
        WHERE id = ? AND state = ? AND state_version = ?
          AND context_manifest_digest IS NOT NULL`,
      )
      .get(runId, state, version) as InferenceRunRow | undefined;
    if (row === undefined) throw new TransitionConflictError(runId);
    return row;
  }

  #toInferenceRun(row: InferenceRunRow): InferenceRun {
    return {
      runId: row.runId,
      workflow: row.workflow,
      installationId: row.installationId,
      repositoryId: row.repositoryId,
      subjectNumber: row.subjectNumber,
      baseSha: row.baseSha,
      headSha: row.headSha,
      mergeBaseSha: row.mergeBaseSha,
      policyHash: row.policyHash,
      configurationHash: row.configurationHash,
      contextManifestDigest: row.contextManifestDigest,
      budgets: parseJsonObject(row.budgetsJson),
    };
  }

  #assertExactObservation(
    runId: string,
    identity: Pick<RunIdentityRow, "baseSha" | "headSha" | "mergeBaseSha" | "policyHash">,
    observation: TargetObservation,
  ): void {
    if (
      !observation.targetEligible ||
      // For an issue run (no head), the exact base is the analysis's pinned provenance, not
      // authority: the semantic digest carries revision currency.
      (identity.headSha !== null && identity.baseSha !== observation.baseSha) ||
      identity.headSha !== observation.headSha ||
      identity.mergeBaseSha !== observation.mergeBaseSha ||
      identity.policyHash !== observation.policyHash
    ) {
      throw new TransitionConflictError(runId);
    }
  }

  #assertTransitionObservation(
    runId: string,
    reasonCode: string | null,
    identity: Pick<RunIdentityRow, "baseSha" | "headSha" | "mergeBaseSha" | "policyHash">,
    observation: TargetObservation,
  ): void {
    if (reasonCode === "stale_head") {
      if (identity.headSha !== observation.headSha) return;
      throw new TransitionConflictError(runId);
    }
    if (reasonCode === "stale_base") {
      if (identity.baseSha !== observation.baseSha) return;
      throw new TransitionConflictError(runId);
    }
    if (reasonCode === "stale_policy") {
      if (identity.policyHash !== observation.policyHash) return;
      throw new TransitionConflictError(runId);
    }
    if (reasonCode === "target_ineligible") {
      if (!observation.targetEligible) return;
      throw new TransitionConflictError(runId);
    }
    // TargetObservation carries no revision: only rejectPublicationOutbox proves a revision change.
    if (reasonCode === "stale_revision") throw new TransitionConflictError(runId);
    this.#assertExactObservation(runId, identity, observation);
  }

  #insertRunEvent(input: {
    readonly eventId: string;
    readonly runId: string;
    readonly sequence: number;
    readonly eventKind: "transition" | "retry";
    readonly fromState: string;
    readonly toState: string;
    readonly reasonCode: string | null;
    readonly attemptId: string | null;
    readonly observation: TargetObservation;
    readonly observationAvailable?: boolean;
    readonly atMs: number;
  }): void {
    this.#database
      .prepare(
        `INSERT INTO run_transition_events (
          id, run_id, sequence, event_kind, from_state, to_state, reason_code,
          attempt_id, observed_base_sha, observed_head_sha, observed_merge_base_sha,
          observed_policy_hash, target_eligible, observation_available, occurred_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.eventId,
        input.runId,
        input.sequence,
        input.eventKind,
        input.fromState,
        input.toState,
        input.reasonCode,
        input.attemptId,
        input.observation.baseSha,
        input.observation.headSha,
        input.observation.mergeBaseSha,
        input.observation.policyHash,
        input.observation.targetEligible ? 1 : 0,
        input.observationAvailable === false ? 0 : 1,
        input.atMs,
      );
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    try {
      try {
        this.#database
          .prepare("DELETE FROM coordinator_ownership WHERE singleton_id = 1 AND owner_token = ?")
          .run(this.#ownerToken);
      } finally {
        this.#database.close();
      }
    } finally {
      await releaseWriterLock(this.#writerLock);
    }
  }
}

export async function openCoordinatorRepository(
  databasePath: string,
): Promise<CoordinatorRepository> {
  if (databasePath === ":memory:") {
    throw new Error("the coordinator repository requires a durable database path");
  }
  const writerPath = canonicalDatabasePath(databasePath);
  if (
    lstatSync(writerPath, { throwIfNoEntry: false }) !== undefined &&
    statSync(writerPath).nlink !== 1
  ) {
    throw new Error("the coordinator database must not have filesystem hard links");
  }
  let writerLock: WriterLock | undefined;
  let database: Database.Database | undefined;
  try {
    writerLock = await acquireWriterLock(writerPath);
    database = new Database(writerPath);
    if (statSync(writerPath).nlink !== 1) {
      throw new Error("the coordinator database must not have filesystem hard links");
    }
    database.pragma("foreign_keys = ON");
    database.pragma("busy_timeout = 5000");
    applyMigrations(database);
    const journalMode = database.pragma("journal_mode = WAL", { simple: true });
    if (journalMode !== "wal") throw new Error(`SQLite WAL mode is required, got ${journalMode}`);
    database
      .prepare(
        `INSERT INTO coordinator_ownership (singleton_id, owner_token, acquired_at_ms)
        VALUES (1, ?, ?)
        ON CONFLICT (singleton_id) DO UPDATE SET
          owner_token = excluded.owner_token,
          acquired_at_ms = excluded.acquired_at_ms`,
      )
      .run(writerLock.ownerToken, Date.now());
    const claimedToken = database
      .prepare("SELECT owner_token FROM coordinator_ownership WHERE singleton_id = 1")
      .pluck()
      .get();
    if (claimedToken !== writerLock.ownerToken) {
      throw new Error("coordinator writer ownership changed during startup");
    }
    return new SqliteCoordinatorRepository(database, writerPath, writerLock, writerLock.ownerToken);
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    if (database !== undefined) {
      try {
        if (writerLock !== undefined) {
          database
            .prepare("DELETE FROM coordinator_ownership WHERE singleton_id = 1 AND owner_token = ?")
            .run(writerLock.ownerToken);
        }
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
      try {
        database.close();
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
    }
    if (writerLock !== undefined) {
      try {
        await releaseWriterLock(writerLock);
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError([error, ...cleanupErrors], "repository startup and cleanup failed");
    }
    throw error;
  }
}

function runStatusKey(identity: RunStatusIdentity): string {
  if (identity.kind === "subject") return "subject";
  if (identity.deliveryId.length === 0) throw new Error("run status command identity is invalid");
  return `command:${identity.deliveryId}`;
}

function runStatusIdentity(statusKey: string): RunStatusIdentity {
  if (statusKey === "subject") return { kind: "subject" };
  if (!statusKey.startsWith("command:") || statusKey.length <= "command:".length) {
    throw new Error("run status key is invalid");
  }
  return { kind: "command", deliveryId: statusKey.slice("command:".length) };
}
