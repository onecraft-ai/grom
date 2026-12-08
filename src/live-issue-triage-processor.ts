import { rmSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { extractAdmissionMetadata, matchAutomaticAdmissionFilter } from "./admission-filters.js";
import { InferenceCoordinator } from "./coordinator.js";
import { boundedDuplicateCandidates, type DuplicateEvidence } from "./duplicate-evidence.js";
import {
  selectOldestSubjectDelivery,
  settleAdmissionBatch,
} from "./durable-admission-scheduler.js";
import {
  attemptScopedRequest,
  digestJson,
  type EngineAdapter,
  type EngineAdapterResult,
  EngineExecutionError,
  type EngineRequest,
  engineAdapterProtocolVersion,
  type IssueSpecificationEngineRequest,
  issueSpecificationContractVersion,
  issueSpecificationSchemaId,
  type JsonValue,
  type TriageEngineRequest,
  triageContractVersion,
  triageSchemaId,
} from "./engines/contract.js";
import { executeEngineInModelSlot } from "./engines/model-slot.js";
import { registerEngineRoutingPolicy } from "./engines/provider-routing-engine.js";
import type { GitSnapshotSource, GitSnapshotSourceFactory } from "./git-review-source.js";
import {
  acknowledgeGitHubWork,
  acknowledgementTargetForDelivery,
} from "./github-acknowledgement.js";
import { parseGromCommand } from "./github-command-routing.js";
import type { GitHubReviewContextApi } from "./github-publication.js";
import {
  resolveGitHubRepositoryConfig,
  resolveGitHubRepositoryEnvironment,
} from "./github-repository-snapshot.js";
import {
  codedError,
  GitHubRunStatusCommentPublisher,
  reportAcceptedWorkflowFailure,
  runFailureReasonCode,
  runFailureRejectedEntry,
  webhookRepositoryCoordinates,
} from "./github-run-status-comment.js";
import {
  addDuplicateEvidenceToGitHubTriageContext,
  addProjectContextToGitHubTriageContext,
  addSourcesAdvisoryToGitHubTriageContext,
  buildGitHubTriageContext,
  enrichGitHubTriageContext,
  GitHubTriageContextError,
  isValidGitHubTriageContext,
  issueSpecificationPromptContent,
  matchesObservedIssueRevision,
  observeGitHubIssue,
  searchBoundedDuplicateCandidates,
} from "./github-triage-context.js";
import {
  classifyIssueCommentFailure,
  GitHubIssueCommentPublisher,
  isRetryableDeliveryFailure,
  issueCommentStaleReason,
} from "./github-triage-publication.js";
import type { GromConfig } from "./grom-config.js";
import { defaultGromConfig, resolveGromConfig, resolveOutputLanguage } from "./grom-config.js";
import {
  duplicateDecision,
  renderIssueAnalysis,
  restoreIssueAnalysis,
  type ValidatedIssueAnalysis,
  validateIssueAnalysisResult,
} from "./issue-analysis.js";
import {
  renderIssueSpecificationV2,
  validateIssueSpecificationResult,
} from "./issue-specification-v2.js";
import { type ModelConcurrencyGate, modelSlotScope } from "./model-concurrency.js";
import {
  applyProjectSize,
  loadProjectMetadataPolicy,
  loadProjectSizeBinding,
  type ProjectSizeBinding,
  type ProjectSizeResult,
} from "./project-size.js";
import { TrustedPublicationWorker } from "./publication.js";
import { narrowQuotaLimit, registerEngineQuotaPolicy } from "./quota-aware-engine.js";
import { createAnalysisSnapshotDirectory } from "./runtime-paths.js";
import { type RunState, terminalRunStates } from "./state-machines.js";
import type {
  ClaimedPublicationOutbox,
  CoordinatorRepository,
  InterruptedRunRecovery,
  JsonObject,
  PendingIssueDelivery,
  PublicationAuthorityObservation,
  RejectPublicationOutbox,
  RunStateSnapshot,
} from "./storage/repository.js";

export const issueTriagePolicyHash = digestJson({
  workflow: "issue_triage",
  policy: "layer-2-default.v1",
});
const configurationHash = digestJson({ workflow: "issue_triage", configuration: "default.v1" });

const publicationRetryMaxAttempts = 4;
const publicationRetryBackoffMs = 500;
// Lease headroom for the attempt itself and its confirmation: a POST started right at the edge would
// deliver the comment, but completePublicationOutbox would no longer find the record leased.
const publicationRetryLeaseReserveMs = 15_000;
// Publishing the analysis before the specification bypasses the outbox, so its retry window is explicit.
const publicationRetryWindowMs = 10_000;
// The pause between outbox attempts matches the triage TrustedPublicationWorker.
const publicationAttemptBackoffMs = 1_000;

function requestWithResultIdentity<
  T extends TriageEngineRequest | IssueSpecificationEngineRequest,
>(input: {
  readonly request: T;
  readonly result: EngineAdapterResult;
  readonly delegatedResultIdentity: boolean;
}): T {
  if (!input.delegatedResultIdentity) return input.request;
  return {
    ...input.request,
    requestedEngine: {
      adapterId: input.result.engine.adapterId,
      model: input.result.engine.model,
      credentialMode: input.result.engine.credentialMode,
    },
  };
}

export function resolveSpecificationOutputLanguage(input: {
  readonly configuredLanguage: "auto" | "en" | "ru";
  readonly issueTitle: string;
  readonly issueBody: string;
}): "en" | "ru" {
  return resolveOutputLanguage(input.configuredLanguage, `${input.issueTitle}\n${input.issueBody}`);
}

interface TriageCompletedResult {
  readonly runId: string;
  readonly invocationId: string;
  readonly responseDigest: string;
  readonly weightedTokens: number;
  readonly toolCalls: number;
  readonly outcome: string;
  readonly publicationId: string;
}

export function selectTriageBatchDelivery(
  subject: readonly PendingIssueDelivery[],
): PendingIssueDelivery {
  const latest = (deliveries: readonly PendingIssueDelivery[]) =>
    deliveries.reduce<PendingIssueDelivery | undefined>(
      (selected, candidate) =>
        selected === undefined || candidate.receivedAtMs > selected.receivedAtMs
          ? candidate
          : selected,
      undefined,
    );
  // A close buries the batch only as the last word: a reopen after it brings the subject back into processing.
  const lifecycle = latest(
    subject.filter(({ action }) => action === "closed" || action === "reopened"),
  );
  const selected =
    (lifecycle?.action === "closed" ? lifecycle : undefined) ??
    latest(subject.filter(({ eventName }) => eventName === "issue_comment")) ??
    latest(subject);
  if (selected === undefined)
    throw codedError("triage_batch_empty", "triage delivery batch is empty");
  return selected;
}

// A human-typed `/grom` command and an ordinary reply both arrive as `issue_comment`.
function isIssueClosed(error: unknown): boolean {
  return error instanceof GitHubTriageContextError && error.code === "issue_closed";
}

function isExplicitGromCommandDelivery(delivery: PendingIssueDelivery): boolean {
  if (delivery.eventName !== "issue_comment") return false;
  const comment = delivery.payload.comment;
  if (comment === null || typeof comment !== "object" || Array.isArray(comment)) return false;
  const body = (comment as Record<string, unknown>).body;
  return typeof body === "string" && parseGromCommand(body) !== "unrecognized";
}

interface ActiveTriageIteration {
  readonly key: string;
  readonly controller: AbortController;
  readonly delivery: PendingIssueDelivery;
  readonly batchId: string;
  readonly deliveryIds: ReadonlySet<string>;
  readonly commandInBatch: boolean;
  inheritedRunId: string | undefined;
}

export class LiveIssueTriageProcessor {
  readonly #repository: CoordinatorRepository;
  readonly #api: GitHubReviewContextApi;
  readonly #projectSizeApi: () => GitHubReviewContextApi;
  readonly #appSlug: string;
  readonly #engine: EngineAdapter<EngineRequest>;
  readonly #knownSecrets: readonly string[];
  readonly #onError: (error: unknown) => void;
  readonly #onCompleted: (result: TriageCompletedResult) => void;
  readonly #onStarted: (result: {
    readonly deliveryId: string;
    readonly runId: string;
    readonly repositoryId: string;
    readonly subjectNumber: number;
    readonly baseSha: string;
  }) => void;
  readonly #onTerminal: (
    result: TriageCompletedResult & {
      readonly deliveryId: string;
      readonly repositoryId: string;
      readonly subjectNumber: number;
      readonly baseSha: string;
      readonly durationMs: number;
    },
  ) => void;
  readonly #onFailed: (result: {
    readonly deliveryId: string;
    readonly runId: string;
    readonly repositoryId: string;
    readonly subjectNumber: number;
    readonly error: unknown;
    readonly runState: RunStateSnapshot | null;
  }) => void;
  readonly #onUnreportedTerminal: (result: {
    readonly deliveryId?: string;
    readonly runId: string;
    readonly repositoryId: string;
    readonly subjectNumber: number;
    readonly state: RunState;
    readonly reasonCode?: string;
  }) => void;
  readonly #onPhase: (result: {
    readonly deliveryId: string;
    readonly runId: string;
    readonly repositoryId: string;
    readonly subjectNumber: number;
    readonly phase: "context" | "validation" | "publication";
    readonly durationMs: number;
  }) => void;
  readonly #onStatusPublication: (result: {
    readonly deliveryId: string;
    readonly runId: string;
    readonly repositoryId: string;
    readonly subjectNumber: number;
    readonly state: "active" | "publish_failed";
    readonly publicationId: string | null;
    readonly reasonCode: string;
  }) => void;
  #running: Promise<void> | undefined;
  #lastTimestamp = 0;
  readonly #debounceMs: number;
  readonly #maxDebounceMs: number;
  readonly #manualSettleMs: number;
  readonly #instanceConfig: Partial<GromConfig> | undefined;
  readonly #modelConcurrencyGate: ModelConcurrencyGate | undefined;
  readonly #gitSnapshotSourceFactory: GitSnapshotSourceFactory | undefined;
  readonly #onAdmission: (result: {
    readonly event:
      | "batch.opened"
      | "batch.extended"
      | "batch.selected"
      | "manual.flush_pending"
      | "manual.joined_active"
      | "inference.budget_resolved"
      | "inference.validation_failed"
      | "authority.checked"
      | "project.authority"
      | "project.shadow_plan";
    readonly delivery: PendingIssueDelivery;
    readonly batchId?: string;
    readonly batchSize?: number;
    readonly triggerKind?: "automatic" | "manual";
    readonly debounceMs?: number;
    readonly runId?: string;
    readonly reasonCode?: string;
    readonly exactHead?: string;
    readonly phase?: string;
    readonly workflow?: "issue_triage" | "issue_specification";
    readonly timeoutMs?: number;
    readonly maxWeightedTokens?: number | "unlimited";
    readonly maxOutputBytes?: number;
    readonly projectKey?: string;
    readonly ownershipReason?: string;
    readonly sourceSha?: string;
    readonly schemaDigest?: string;
    readonly manifestDigest?: string;
    readonly resolutionDigest?: string;
    readonly intendedActionCount?: number;
    readonly unresolvedRecommendationCount?: number;
    readonly metadataMutationCount?: number;
  }) => void;
  readonly #statusPublisher: GitHubRunStatusCommentPublisher;
  readonly #planStatus = (run: InterruptedRunRecovery, atMs: number) =>
    this.#statusPublisher.planTerminalStatus(run, atMs);
  // Closing is reversible: an accepted `/grom` command gets a cancellation receipt, a reply gets nothing.
  readonly #planClosedIssueStatus =
    (silent: ReadonlySet<string>) => (run: InterruptedRunRecovery, atMs: number) =>
      run.commandDeliveryId !== null && silent.has(run.commandDeliveryId)
        ? null
        : this.#statusPublisher.planTerminalStatus({ ...run, reasonCode: "issue_closed" }, atMs);
  #active: ActiveTriageIteration | undefined;
  readonly #reportedTerminals = new Set<string>();
  #rerunRequested = false;
  readonly #joiningDeliveryIds = new Set<string>();
  readonly #joining = new Set<Promise<void>>();
  readonly #failureAuthority = new Map<string, PublicationAuthorityObservation>();
  #wakeDebounce: (() => void) | undefined;

  constructor(options: {
    readonly repository: CoordinatorRepository;
    readonly api: GitHubReviewContextApi;
    readonly projectSizeApi?: () => GitHubReviewContextApi;
    readonly appSlug: string;
    readonly engine: EngineAdapter<EngineRequest>;
    readonly knownSecrets: readonly string[];
    readonly onError?: (error: unknown) => void;
    readonly onCompleted?: (result: TriageCompletedResult) => void;
    readonly onStarted?: (result: {
      readonly deliveryId: string;
      readonly runId: string;
      readonly repositoryId: string;
      readonly subjectNumber: number;
      readonly baseSha: string;
    }) => void;
    readonly onTerminal?: (
      result: TriageCompletedResult & {
        readonly deliveryId: string;
        readonly repositoryId: string;
        readonly subjectNumber: number;
        readonly baseSha: string;
        readonly durationMs: number;
      },
    ) => void;
    readonly onFailed?: (result: {
      readonly deliveryId: string;
      readonly runId: string;
      readonly repositoryId: string;
      readonly subjectNumber: number;
      readonly error: unknown;
      readonly runState: RunStateSnapshot | null;
    }) => void;
    readonly onUnreportedTerminal?: (result: {
      readonly deliveryId?: string;
      readonly runId: string;
      readonly repositoryId: string;
      readonly subjectNumber: number;
      readonly state: RunState;
      readonly reasonCode?: string;
    }) => void;
    readonly onPhase?: (result: {
      readonly deliveryId: string;
      readonly runId: string;
      readonly repositoryId: string;
      readonly subjectNumber: number;
      readonly phase: "context" | "validation" | "publication";
      readonly durationMs: number;
    }) => void;
    readonly onStatusPublication?: (result: {
      readonly deliveryId: string;
      readonly runId: string;
      readonly repositoryId: string;
      readonly subjectNumber: number;
      readonly state: "active" | "publish_failed";
      readonly publicationId: string | null;
      readonly reasonCode: string;
    }) => void;
    readonly debounceMs?: number;
    readonly maxDebounceMs?: number;
    readonly manualSettleMs?: number;
    readonly instanceConfig?: Partial<GromConfig>;
    readonly modelConcurrencyGate?: ModelConcurrencyGate;
    readonly gitSnapshotSourceFactory?: GitSnapshotSourceFactory;
    readonly onAdmission?: (result: {
      readonly event:
        | "batch.opened"
        | "batch.extended"
        | "batch.selected"
        | "manual.flush_pending"
        | "manual.joined_active"
        | "inference.budget_resolved"
        | "inference.validation_failed"
        | "authority.checked"
        | "project.authority"
        | "project.shadow_plan";
      readonly delivery: PendingIssueDelivery;
      readonly batchId?: string;
      readonly batchSize?: number;
      readonly triggerKind?: "automatic" | "manual";
      readonly debounceMs?: number;
      readonly runId?: string;
      readonly reasonCode?: string;
      readonly exactHead?: string;
      readonly phase?: string;
      readonly workflow?: "issue_triage" | "issue_specification";
      readonly timeoutMs?: number;
      readonly maxWeightedTokens?: number | "unlimited";
      readonly maxOutputBytes?: number;
      readonly projectKey?: string;
      readonly ownershipReason?: string;
      readonly sourceSha?: string;
      readonly schemaDigest?: string;
      readonly manifestDigest?: string;
      readonly resolutionDigest?: string;
      readonly intendedActionCount?: number;
      readonly unresolvedRecommendationCount?: number;
      readonly metadataMutationCount?: number;
    }) => void;
  }) {
    this.#repository = options.repository;
    this.#api = options.api;
    this.#projectSizeApi = options.projectSizeApi ?? (() => options.api);
    this.#appSlug = options.appSlug;
    this.#statusPublisher = new GitHubRunStatusCommentPublisher({
      api: options.api,
      repository: options.repository,
      appSlug: options.appSlug,
      now: this.#now,
    });
    this.#engine = options.engine;
    this.#knownSecrets = [...options.knownSecrets];
    this.#onError = options.onError ?? ((error) => console.error("Live triage failed", error));
    this.#onCompleted =
      options.onCompleted ??
      ((result) => console.log("Live triage completed", JSON.stringify(result)));
    this.#onStarted = options.onStarted ?? (() => undefined);
    this.#onTerminal = options.onTerminal ?? (() => undefined);
    this.#onFailed = options.onFailed ?? (() => undefined);
    this.#onUnreportedTerminal = options.onUnreportedTerminal ?? (() => undefined);
    this.#onPhase = options.onPhase ?? (() => undefined);
    this.#onStatusPublication = options.onStatusPublication ?? (() => undefined);
    this.#debounceMs = options.debounceMs ?? 0;
    this.#maxDebounceMs = options.maxDebounceMs ?? 120_000;
    this.#manualSettleMs = options.manualSettleMs ?? 2_000;
    this.#instanceConfig = options.instanceConfig;
    this.#modelConcurrencyGate = options.modelConcurrencyGate;
    this.#gitSnapshotSourceFactory = options.gitSnapshotSourceFactory;
    this.#onAdmission = options.onAdmission ?? (() => undefined);
  }

  async #createExactBaseSource(input: {
    readonly owner: string;
    readonly name: string;
    readonly sha: string;
    readonly signal: AbortSignal;
  }): Promise<GitSnapshotSource> {
    if (this.#gitSnapshotSourceFactory === undefined) {
      const workspacePath = createAnalysisSnapshotDirectory("grom-triage-snapshot-");
      return {
        sha: input.sha,
        workspacePath,
        dispose: () => rmSync(workspacePath, { recursive: true, force: true }),
      };
    }
    const source = await this.#gitSnapshotSourceFactory({
      ...input,
      knownSecrets: this.#knownSecrets,
    });
    if (source.sha === input.sha) return source;
    source.dispose();
    throw codedError(
      "checkout_unavailable",
      "Git exact-base source disagrees with GitHub authority",
    );
  }

  #now = (): number => {
    this.#lastTimestamp = Math.max(Date.now(), this.#lastTimestamp + 1);
    return this.#lastTimestamp;
  };

  processPending(): Promise<void> {
    if (this.#running !== undefined && this.#active === undefined) this.#wakeDebounce?.();
    if (this.#running === undefined) {
      this.#repository.reconcileOrphanModelInvocations(this.#now());
    }
    if (this.#running !== undefined && this.#active !== undefined) {
      const active = this.#active;
      const pending = this.#repository
        .listPendingIssueSubjectDeliveries({
          installationId: active.delivery.installationId,
          repositoryId: active.delivery.repositoryId,
          subjectNumber: active.delivery.subjectNumber,
        })
        // Batch deliveries leave `pending` only in `admitSubjectBatch`, which runs after the
        // model call. Without this condition any other webhook would cancel the run using the
        // very delivery this run is processing.
        .find(
          (delivery) =>
            this.#subjectKey(delivery) === active.key && !active.deliveryIds.has(delivery.id),
        );
      if (pending !== undefined) {
        if (pending.eventName === "issue_comment") {
          if (!this.#joiningDeliveryIds.has(pending.id)) {
            this.#joiningDeliveryIds.add(pending.id);
            const joining = this.#joinManualOrSupersede(pending, active).finally(() => {
              this.#joiningDeliveryIds.delete(pending.id);
            });
            this.#joining.add(joining);
            void joining.finally(() => this.#joining.delete(joining));
          }
          return this.#running;
        }
        const publicationInFlight = this.#repository.hasLeasedSubjectPublication({
          installationId: active.delivery.installationId,
          repositoryId: active.delivery.repositoryId,
          subjectType: "issue",
          subjectNumber: active.delivery.subjectNumber,
        });
        const closed = pending.action === "closed";
        const terminated = this.#repository.terminateSubjectRuns(
          {
            installationId: active.delivery.installationId,
            repositoryId: active.delivery.repositoryId,
            subjectType: "issue",
            subjectNumber: active.delivery.subjectNumber,
            reason: closed ? "target_ineligible" : "stale_base",
            atMs: this.#now(),
          },
          closed ? this.#planClosedIssueStatus(this.#repliesOf(active)) : this.#planStatus,
        );
        if (!publicationInFlight || terminated.length > 0) {
          active.controller.abort(
            new EngineExecutionError("superseded by a newer issue delivery", "cancelled"),
          );
        }
        this.#rerunRequested = true;
      }
    }
    this.#running ??= this.#drain().finally(() => {
      this.#running = undefined;
      if (this.#rerunRequested) {
        this.#rerunRequested = false;
        return this.processPending();
      }
      return undefined;
    });
    return this.#running;
  }

  // The report belongs to the run, not the iteration: one runId can be owned by one iteration and
  // inherited by the next, and otherwise both would write a `run.terminal` for it.
  #markTerminalReported(deliveryId: string): void {
    this.#reportedTerminals.add(`live-triage-${deliveryId}`);
    this.#forgetOldTerminalReports();
  }

  #forgetOldTerminalReports(): void {
    // The mark is needed while the run may still be inherited by the subject's next iteration.
    for (const runId of this.#reportedTerminals) {
      if (this.#reportedTerminals.size <= 512) return;
      this.#reportedTerminals.delete(runId);
    }
  }

  // Supersession and cancellation move the run to a terminal state in the database without raising:
  // without this reconciliation the outcome exists only in SQLite, and the journal stops at run.start.
  // The subject's inherited run is checked too, since this same iteration supersedes it.
  #reportTerminalIfSilent(active: ActiveTriageIteration, includeOwn = true): void {
    try {
      const ownRunId = `live-triage-${active.delivery.id}`;
      const own = includeOwn && !this.#reportedTerminals.has(ownRunId) ? [ownRunId] : [];
      const inheritedRunId = active.inheritedRunId;
      const inherited =
        inheritedRunId === undefined || this.#reportedTerminals.has(inheritedRunId)
          ? []
          : [inheritedRunId];
      for (const runId of [...own, ...inherited]) {
        const run = this.#repository.getRunState(runId);
        if (run === null || !terminalRunStates.has(run.state)) continue;
        this.#reportedTerminals.add(runId);
        this.#forgetOldTerminalReports();
        if (runId !== ownRunId) active.inheritedRunId = undefined;
        this.#onUnreportedTerminal({
          ...(runId === ownRunId ? { deliveryId: active.delivery.id } : {}),
          runId,
          repositoryId: active.delivery.repositoryId,
          subjectNumber: active.delivery.subjectNumber,
          state: run.state,
          ...(run.reasonCode === null ? {} : { reasonCode: run.reasonCode }),
        });
      }
    } catch (error) {
      this.#onError(error);
    }
  }

  /** A run cancelled without a replacement does not leave the issue unanswered: the failure is published immediately. */
  async #reportCancelledWithoutReplacement(active: ActiveTriageIteration): Promise<void> {
    const delivery = active.delivery;
    const error = codedError(
      "target_ineligible",
      "the triage run was cancelled because its target became ineligible",
    );
    // Ownership is claimed before publication: the reconciliation in `finally` may fire before the
    // cancellation report reaches the journal. A report that arrives after its iteration ended finds
    // ownership already released and does not write a second `run.terminal` for the same run.
    const runId = `live-triage-${delivery.id}`;
    const owned = !this.#reportedTerminals.has(runId);
    this.#markTerminalReported(delivery.id);
    let reportedTerminal = false;
    await reportAcceptedWorkflowFailure({
      error,
      publish: () => this.#publishFailureNotice(delivery, error, active.batchId),
      notifyFailure: () => {
        const runState = owned ? this.#repository.getRunState(`live-triage-${delivery.id}`) : null;
        reportedTerminal = runState !== null && terminalRunStates.has(runState.state);
        this.#onFailed({
          deliveryId: delivery.id,
          runId: `live-triage-${delivery.id}`,
          repositoryId: delivery.repositoryId,
          subjectNumber: delivery.subjectNumber,
          error,
          runState,
        });
      },
      notifyPublicationFailure: () =>
        this.#onStatusPublication({
          deliveryId: delivery.id,
          runId: `live-triage-${delivery.id}`,
          repositoryId: delivery.repositoryId,
          subjectNumber: delivery.subjectNumber,
          state: "publish_failed",
          publicationId: null,
          reasonCode: runFailureReasonCode(error),
        }),
      onError: this.#onError,
    });
    if (owned && !reportedTerminal) {
      this.#reportedTerminals.delete(runId);
      this.#reportTerminalIfSilent(active);
    }
  }

  /** A terminal webhook closes the batch, and a command coalesced with it gets its own receipt. */
  async #closeTerminalBatch(input: {
    readonly delivery: PendingIssueDelivery;
    readonly coalescedDeliveryIds: readonly string[];
    readonly batchId: string;
    readonly reasonCode: string;
  }): Promise<void> {
    const deliveryIds = [...input.coalescedDeliveryIds, input.delivery.id];
    const batch = {
      batchId: input.batchId,
      eventId: `${input.batchId}:terminal`,
      reasonCode: input.reasonCode,
      atMs: this.#now(),
    };
    const subjectPending = this.#repository.listPendingIssueSubjectDeliveries({
      installationId: input.delivery.installationId,
      repositoryId: input.delivery.repositoryId,
      subjectNumber: input.delivery.subjectNumber,
    });
    const pendingIds = new Set(subjectPending.map((candidate) => candidate.id));
    // A recovery run's delivery is already admitted, not pending: decideDelivery only decides those
    // still truly pending, otherwise the batch for a recovered run fails with an exception.
    const deliveries = deliveryIds
      .filter((deliveryId) => pendingIds.has(deliveryId))
      .map((deliveryId) => ({
        deliveryId,
        disposition: "ignored" as const,
        reasonCode: input.reasonCode,
      }));
    const command = subjectPending
      .filter(
        (candidate) =>
          deliveryIds.includes(candidate.id) && isExplicitGromCommandDelivery(candidate),
      )
      .reduce<PendingIssueDelivery | undefined>(
        (latest, candidate) =>
          latest === undefined || candidate.receivedAtMs > latest.receivedAtMs ? candidate : latest,
        undefined,
      );
    const coordinates =
      command === undefined ? null : webhookRepositoryCoordinates(command.payload);
    if (command === undefined || coordinates === null) {
      this.#repository.terminalizeAdmissionBatch(batch);
      for (const decision of deliveries) this.#repository.decideDelivery(decision);
      return;
    }
    await this.#statusPublisher.publishTerminal({
      installationId: command.installationId,
      repositoryId: command.repositoryId,
      repositoryOwner: coordinates.owner,
      repositoryName: coordinates.name,
      subjectType: "issue",
      subjectNumber: command.subjectNumber,
      deliveryId: command.id,
      runId: `request-${command.id}`,
      outcome: "rejected",
      reasonCode: input.reasonCode,
      plan: (status) =>
        this.#repository.terminalizeCommandAndPlanRunStatusComment({ batch, deliveries, status }),
    });
  }

  async waitForIdle(): Promise<void> {
    // Joining and the supersession report live outside #running: they must be awaited as well.
    while (this.#running !== undefined || this.#joining.size > 0) {
      await Promise.all([this.#running, ...this.#joining]);
    }
  }

  async #waitForDebounce(waitMs: number): Promise<void> {
    if (waitMs <= 0) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, waitMs);
      this.#wakeDebounce = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    this.#wakeDebounce = undefined;
  }

  async #drain(): Promise<void> {
    await this.#recoverPendingPublications();
    while (true) {
      const recovery = this.#repository.listRecoverableIssueAnalysisDeliveries()[0];
      let subject: readonly PendingIssueDelivery[];
      let delivery: PendingIssueDelivery;
      let batch: {
        readonly id: string;
        readonly size: number;
        readonly triggerKind: "automatic" | "manual";
      };
      if (recovery === undefined) {
        const pending = this.#repository.listPendingIssueDeliveries(1000, "oldest");
        const first = selectOldestSubjectDelivery(pending);
        if (first === undefined) return;
        const settled = await settleAdmissionBatch({
          repository: this.#repository,
          workflow: "issue_triage",
          listSubject: () =>
            this.#repository.listPendingIssueSubjectDeliveries({
              installationId: first.installationId,
              repositoryId: first.repositoryId,
              subjectNumber: first.subjectNumber,
            }),
          select: selectTriageBatchDelivery,
          isTerminal: ({ action }) => action === "closed",
          debounceMs: this.#debounceMs,
          maxDebounceMs: this.#maxDebounceMs,
          manualSettleMs: this.#manualSettleMs,
          now: this.#now,
          wait: (waitMs) => this.#waitForDebounce(waitMs),
          onBatch: (selected, currentBatch) => {
            this.#onAdmission({
              event: currentBatch.operation === "opened" ? "batch.opened" : "batch.extended",
              delivery: selected,
              batchId: currentBatch.id,
              batchSize: currentBatch.size,
              triggerKind: currentBatch.triggerKind,
              debounceMs: Math.max(
                0,
                currentBatch.quietDeadlineAtMs - currentBatch.latestReceiptAtMs,
              ),
            });
            if (currentBatch.triggerKind === "manual") {
              this.#onAdmission({
                event: "manual.flush_pending",
                delivery: selected,
                batchId: currentBatch.id,
                batchSize: currentBatch.size,
                triggerKind: "manual",
                debounceMs: Math.max(
                  0,
                  currentBatch.quietDeadlineAtMs - currentBatch.latestReceiptAtMs,
                ),
              });
            }
          },
        });
        ({ subject, delivery, batch } = settled);
      } else {
        subject = [recovery];
        delivery = recovery;
        batch = { id: recovery.admissionBatchId, size: 1, triggerKind: "automatic" };
      }
      this.#onAdmission({
        event: "batch.selected",
        delivery,
        batchId: batch.id,
        batchSize: batch.size,
        triggerKind: batch.triggerKind,
      });
      const controller = new AbortController();
      const coalescedDeliveryIds = subject
        .filter(({ id }) => id !== delivery.id)
        .map(({ id }) => id);
      const inherited = this.#repository.getActiveSubjectRun({
        installationId: delivery.installationId,
        repositoryId: delivery.repositoryId,
        subjectType: "issue",
        subjectNumber: delivery.subjectNumber,
      });
      const active: ActiveTriageIteration = {
        key: this.#subjectKey(delivery),
        controller,
        delivery,
        batchId: batch.id,
        deliveryIds: new Set([delivery.id, ...coalescedDeliveryIds]),
        // Recovery sees one batch delivery: a reply must not be silenced until a command is ruled out.
        commandInBatch:
          recovery === undefined
            ? subject.some(isExplicitGromCommandDelivery)
            : delivery.eventName === "issue_comment",
        inheritedRunId:
          inherited === null ||
          terminalRunStates.has(inherited.state) ||
          inherited.runId === `live-triage-${delivery.id}`
            ? undefined
            : inherited.runId,
      };
      this.#active = active;
      let failurePathReported = false;
      try {
        await this.#process(delivery, coalescedDeliveryIds, batch.id, controller.signal);
      } catch (error) {
        if (!controller.signal.aborted) {
          try {
            this.#terminalizeFailedRun(delivery, error);
          } catch (terminalError) {
            try {
              this.#onError(terminalError);
            } catch {}
          }
          const failure = {
            deliveryId: delivery.id,
            runId: `live-triage-${delivery.id}`,
            repositoryId: delivery.repositoryId,
            subjectNumber: delivery.subjectNumber,
            error,
          } as const;
          await reportAcceptedWorkflowFailure({
            error,
            publish: () => this.#publishFailureNotice(delivery, error, batch.id),
            notifyFailure: () => {
              failurePathReported = true;
              // The mark is read where we decide whether to write the terminal line: while the
              // failure was being published, a join of this iteration or its successor may have reported the outcome.
              if (this.#reportedTerminals.has(failure.runId)) {
                this.#onFailed({ ...failure, runState: null });
                return;
              }
              const runState = this.#repository.getRunState(failure.runId);
              // `run.terminal` is emitted here only for a terminal state: otherwise this is a
              // single `runtime.error`, and the outcome is reported by the reconciliation of
              // whoever supersedes the run later.
              if (runState !== null && terminalRunStates.has(runState.state)) {
                this.#markTerminalReported(delivery.id);
              }
              this.#onFailed({ ...failure, runState });
            },
            notifyPublicationFailure: () =>
              this.#onStatusPublication({
                ...failure,
                state: "publish_failed",
                publicationId: null,
                reasonCode: runFailureReasonCode(error),
              }),
            onError: this.#onError,
          });
        }
      } finally {
        // After the failure report, state is re-read only if the run has been superseded in the
        // meantime: supersession raises abort, and the read order is pinned by a regression test.
        this.#reportTerminalIfSilent(active, !failurePathReported || controller.signal.aborted);
        this.#failureAuthority.delete(delivery.id);
        if (this.#active?.controller === controller) this.#active = undefined;
      }
    }
  }

  // Accepted output must be delivered: comment publication is idempotent by revision marker and on
  // retry reuses its own artifact instead of performing a second mutation.
  async #retryTransientDelivery<T>(deadlineMs: number, deliver: () => Promise<T>): Promise<T> {
    let backoffMs = publicationRetryBackoffMs;
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await deliver();
      } catch (error) {
        if (
          attempt >= publicationRetryMaxAttempts ||
          !isRetryableDeliveryFailure(error) ||
          this.#now() + backoffMs >= deadlineMs
        ) {
          throw error;
        }
        await delay(backoffMs);
        backoffMs *= 2;
      }
    }
  }

  // Every attempt records an outcome in the outbox: an attempt consumed without a record pushed the next
  // claim into recoveryOnly, where the read-only recover() cannot find a comment that was never created.
  async #deliverIssueComment(input: {
    readonly delivery: PendingIssueDelivery;
    readonly admissionBatchId: string;
    readonly repository: { readonly owner: string; readonly name: string };
    readonly runId: string;
    readonly leaseOwner: string;
    readonly publisher: GitHubIssueCommentPublisher;
    readonly completionEventId: string;
    readonly rejectEventId: string;
    readonly batchEventId: string;
    readonly signal: AbortSignal;
  }): Promise<string | null> {
    while (true) {
      const claimedAtMs = this.#now();
      const claim = this.#repository.claimPublicationOutbox({
        workflow: "issue_triage",
        runId: input.runId,
        leaseOwner: input.leaseOwner,
        leaseExpiresAtMs: claimedAtMs + 60_000,
        atMs: claimedAtMs,
      });
      if (
        claim === null ||
        claim.runId !== input.runId ||
        claim.kind !== "issue_comment" ||
        claim.recoveryOnly
      ) {
        throw codedError("triage_outbox_not_claimed", "issue comment outbox was not claimed");
      }
      let observation: PublicationAuthorityObservation;
      try {
        observation = await input.publisher.observe(claim);
      } catch (error) {
        await this.#settleFailedAttempt(claim, input, "observe", error, null);
        continue;
      }
      this.#failureAuthority.set(input.delivery.id, observation);
      // Storage would reject a stale observation in fail: TransitionConflictError instead of an outcome.
      const stale = issueCommentStaleReason(claim, observation);
      if (stale !== null) {
        await this.#rejectStaleIssueComment(input, claim, observation, stale);
        return null;
      }
      let remoteArtifactId: string;
      try {
        remoteArtifactId = await this.#retryTransientDelivery(
          claim.leaseExpiresAtMs - publicationRetryLeaseReserveMs,
          () => input.publisher.publish(claim, observation),
        );
      } catch (error) {
        const recovered = await this.#settleFailedAttempt(
          claim,
          input,
          "publish",
          error,
          observation,
        );
        if (recovered === null) continue;
        remoteArtifactId = recovered;
      }
      this.#repository.completePublicationOutbox({
        outboxId: claim.outboxId,
        leaseOwner: input.leaseOwner,
        leaseToken: claim.leaseToken,
        remoteArtifactId,
        completionEventId: input.completionEventId,
        observation,
        atMs: this.#now(),
      });
      return remoteArtifactId;
    }
  }

  // null means the outcome was recorded as a retry; a string means the failed attempt already created the comment.
  async #settleFailedAttempt(
    claim: ClaimedPublicationOutbox,
    input: {
      readonly leaseOwner: string;
      readonly publisher: GitHubIssueCommentPublisher;
      readonly signal: AbortSignal;
    },
    phase: "observe" | "publish",
    error: unknown,
    observation: PublicationAuthorityObservation | null,
  ): Promise<string | null> {
    // An outcome cannot be recorded with an expired lease: the expiry itself returns the row to the queue.
    if (this.#now() >= claim.leaseExpiresAtMs) throw error;
    const failure = classifyIssueCommentFailure(phase, error);
    if (failure.authority && claim.authorityFailureCount + 1 >= claim.maxAttempts) {
      this.#repository.degradePublicationAuthorityUnavailable({
        outboxId: claim.outboxId,
        leaseOwner: input.leaseOwner,
        leaseToken: claim.leaseToken,
        eventId: `${claim.outboxId}:authority-unavailable:${String(claim.authorityFailureCount + 1)}`,
        errorCode: failure.code,
        atMs: this.#now(),
      });
      throw error;
    }
    if (!failure.authority && (!failure.retryable || claim.attemptCount >= claim.maxAttempts)) {
      // The response may have been lost after GitHub created the comment: reconciliation only reads.
      if (observation !== null) {
        const current = observation;
        const recovered = await input.publisher
          .recover(
            claim,
            async () => current,
            () => this.#now() < claim.leaseExpiresAtMs,
          )
          .then(
            (result) => result.remoteArtifactId,
            () => null,
          );
        if (recovered !== null) return recovered;
      }
      const atMs = this.#now();
      if (atMs >= claim.leaseExpiresAtMs) throw error;
      this.#repository.failPublicationOutbox({
        outboxId: claim.outboxId,
        leaseOwner: input.leaseOwner,
        leaseToken: claim.leaseToken,
        eventId: `${claim.outboxId}:failed:${String(claim.attemptCount)}`,
        errorCode: failure.code,
        observation,
        compensatedSiblingPublicationId: null,
        atMs,
      });
      throw error;
    }
    const atMs = this.#now();
    const availableAtMs = atMs + Math.min(publicationAttemptBackoffMs, claim.maxRetryBackoffMs);
    this.#repository.retryPublicationOutbox({
      outboxId: claim.outboxId,
      leaseOwner: input.leaseOwner,
      leaseToken: claim.leaseToken,
      errorCode: failure.code,
      releaseUnmutatedAttempt: failure.authority,
      availableAtMs,
      atMs,
    });
    await delay(Math.max(0, availableAtMs - this.#now()), undefined, { signal: input.signal });
    // A timer may fire a millisecond early: a claim just before the wake time would not find the row.
    this.#lastTimestamp = Math.max(this.#lastTimestamp, availableAtMs);
    return null;
  }

  async #rejectStaleIssueComment(
    input: {
      readonly delivery: PendingIssueDelivery;
      readonly admissionBatchId: string;
      readonly repository: { readonly owner: string; readonly name: string };
      readonly leaseOwner: string;
      readonly rejectEventId: string;
      readonly batchEventId: string;
    },
    claim: ClaimedPublicationOutbox,
    observation: PublicationAuthorityObservation,
    reasonCode: RejectPublicationOutbox["reasonCode"],
  ): Promise<void> {
    const reject: RejectPublicationOutbox = {
      outboxId: claim.outboxId,
      leaseOwner: input.leaseOwner,
      leaseToken: claim.leaseToken,
      eventId: input.rejectEventId,
      reasonCode,
      observation,
      atMs: this.#now(),
    };
    // The target moved during the minutes of inference. The command gets its receipt in the same
    // transaction as the reject and batch close: a failure between them would leave a terminal run
    // without a receipt; the subject's canonical status is driven by the real new delivery.
    const batch = () => ({
      batchId: input.admissionBatchId,
      eventId: input.batchEventId,
      reasonCode: reasonCode === "stale_revision" ? "revision_changed" : reasonCode,
      atMs: this.#now(),
    });
    if (input.delivery.eventName !== "issue_comment") {
      this.#repository.rejectPublicationOutbox(reject);
      this.#repository.terminalizeAdmissionBatch(batch());
      return;
    }
    await this.#statusPublisher.publishTerminal({
      installationId: input.delivery.installationId,
      repositoryId: input.delivery.repositoryId,
      repositoryOwner: input.repository.owner,
      repositoryName: input.repository.name,
      subjectType: "issue",
      subjectNumber: input.delivery.subjectNumber,
      deliveryId: input.delivery.id,
      runId: `request-${input.delivery.id}`,
      outcome: "cancelled",
      reasonCode,
      expectedAuthority: observation,
      plan: (status) =>
        this.#repository.terminalizeCommandAndPlanRunStatusComment({
          reject,
          batch: batch(),
          deliveries: [],
          status,
        }),
    });
  }

  async #recoverPendingPublications(): Promise<void> {
    const publisher = new GitHubIssueCommentPublisher({
      api: this.#api,
      appSlug: this.#appSlug,
    });
    const worker = new TrustedPublicationWorker(this.#repository, publisher, publisher, {
      leaseOwner: "live-triage-recovery",
      leaseDurationMs: 60_000,
      retryBackoffMs: 1_000,
      workflow: "issue_triage",
      now: this.#now,
    });
    for (let recovered = 0; recovered < 100; recovered += 1) {
      if (!(await worker.publishNext(this.#now()))) return;
    }
    throw codedError(
      "triage_recovery_limit_exceeded",
      "triage publication recovery limit exceeded",
    );
  }

  #subjectKey(delivery: PendingIssueDelivery): string {
    return `${delivery.installationId}:${delivery.repositoryId}:${String(delivery.subjectNumber)}`;
  }

  // The subject is held by a triage pass: its preparation (cloning the exact base, collecting context)
  // happens before admission, and the command queue deadline must not kill it by terminalizing the delivery.
  isSubjectActive(installationId: string, repositoryId: string, subjectNumber: number): boolean {
    return this.#active?.key === `${installationId}:${repositoryId}:${String(subjectNumber)}`;
  }

  async #joinManualOrSupersede(
    pending: PendingIssueDelivery,
    active: ActiveTriageIteration,
  ): Promise<void> {
    try {
      const runId = `live-triage-${active.delivery.id}`;
      const settleDeadline = Date.now() + this.#manualSettleMs;
      let run = this.#repository.getActiveSubjectRun({
        installationId: pending.installationId,
        repositoryId: pending.repositoryId,
        subjectType: "issue",
        subjectNumber: pending.subjectNumber,
        runId,
      });
      while (run === null && Date.now() < settleDeadline && !active.controller.signal.aborted) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        run = this.#repository.getActiveSubjectRun({
          installationId: pending.installationId,
          repositoryId: pending.repositoryId,
          subjectType: "issue",
          subjectNumber: pending.subjectNumber,
          runId,
        });
      }
      if (run === null) {
        this.#rerunRequested = true;
        return;
      }
      const observed = await observeGitHubIssue(this.#api, {
        installationId: pending.installationId,
        repositoryId: pending.repositoryId,
        subjectNumber: pending.subjectNumber,
        policyHash: run.policyHash,
        configurationHash: run.configurationHash,
        appSlug: this.#appSlug,
      });
      this.#failureAuthority.set(active.delivery.id, observed.observation);
      if (
        run.targetRevisionDigest !== null &&
        observed.observation.targetRevisionDigest === run.targetRevisionDigest
      ) {
        await this.#acknowledge(pending, observed.repository);
        await this.#statusPublisher.publishTerminal({
          installationId: pending.installationId,
          repositoryId: pending.repositoryId,
          repositoryOwner: observed.repository.owner,
          repositoryName: observed.repository.name,
          subjectType: "issue",
          subjectNumber: pending.subjectNumber,
          deliveryId: pending.id,
          runId: `request-${pending.id}`,
          outcome: "superseded",
          reasonCode: "joined_active_run",
          successorRunId: run.runId,
          expectedAuthority: observed.observation,
          plan: (status) =>
            this.#repository.joinManualDeliveryAndPlanRunStatusComment({
              join: {
                deliveryId: pending.id,
                runId: run.runId,
                eventId: `manual-joined:${pending.id}`,
                atMs: this.#now(),
              },
              status,
            }),
        });
        this.#onAdmission({
          event: "manual.joined_active",
          delivery: pending,
          runId: run.runId,
        });
        return;
      }
      this.#repository.terminateSubjectRuns(
        {
          installationId: pending.installationId,
          repositoryId: pending.repositoryId,
          subjectType: "issue",
          subjectNumber: pending.subjectNumber,
          reason: "stale_base",
          atMs: this.#now(),
        },
        this.#planStatus,
      );
      active.controller.abort(
        new EngineExecutionError("manual command observed a newer issue revision", "cancelled"),
      );
      this.#rerunRequested = true;
      this.#reportTerminalIfSilent(active);
    } catch (error) {
      if (error instanceof GitHubTriageContextError && error.code === "stale_target") {
        await this.#rejectManualCommand(pending, "target_ineligible");
        active.controller.abort(
          new EngineExecutionError("manual command target became ineligible", "cancelled"),
        );
        await this.#reportCancelledWithoutReplacement(active);
        this.#reportTerminalIfSilent(active);
        return;
      }
      if (error instanceof GitHubTriageContextError && error.code === "issue_closed") {
        // An ordinary reply on a closed issue is not a GROM failure and stays silent; a real /grom
        // command gets the same receipt as target_ineligible, just with the precise reason.
        if (isExplicitGromCommandDelivery(pending)) {
          await this.#rejectManualCommand(pending, "issue_closed");
        } else {
          this.#repository.decideDelivery({
            deliveryId: pending.id,
            disposition: "ignored",
            reasonCode: "issue_closed",
          });
        }
        this.#repository.terminateSubjectRuns(
          {
            installationId: pending.installationId,
            repositoryId: pending.repositoryId,
            subjectType: "issue",
            subjectNumber: pending.subjectNumber,
            reason: "target_ineligible",
            atMs: this.#now(),
          },
          this.#planClosedIssueStatus(this.#repliesOf(active)),
        );
        active.controller.abort(
          new EngineExecutionError("manual command target became ineligible", "cancelled"),
        );
        this.#repository.failOpenAdmissionBatch({
          batchId: active.batchId,
          eventId: `${active.batchId}:issue-closed`,
          reasonCode: "issue_closed",
          atMs: this.#now(),
        });
        this.#reportTerminalIfSilent(active);
        return;
      }
      this.#onError(error);
    }
  }

  async #rejectManualCommand(pending: PendingIssueDelivery, reasonCode: string): Promise<void> {
    const rejection = {
      deliveryId: pending.id,
      disposition: "ignored" as const,
      reasonCode,
    };
    const coordinates = webhookRepositoryCoordinates(pending.payload);
    if (coordinates === null) {
      this.#repository.decideDelivery(rejection);
      return;
    }
    await this.#statusPublisher.publishTerminal({
      installationId: pending.installationId,
      repositoryId: pending.repositoryId,
      repositoryOwner: coordinates.owner,
      repositoryName: coordinates.name,
      subjectType: "issue",
      subjectNumber: pending.subjectNumber,
      deliveryId: pending.id,
      runId: `request-${pending.id}`,
      outcome: "rejected",
      reasonCode,
      plan: (status) =>
        this.#repository.terminalizeCommandAndPlanRunStatusComment({
          deliveries: [rejection],
          status,
        }),
    });
  }

  async #acknowledge(
    delivery: PendingIssueDelivery,
    repository: { readonly owner: string; readonly name: string },
  ): Promise<void> {
    const target = acknowledgementTargetForDelivery(delivery);
    try {
      await acknowledgeGitHubWork({
        api: this.#api,
        appSlug: this.#appSlug,
        owner: repository.owner,
        repository: repository.name,
        target,
      });
    } catch (error) {
      this.#onError(error);
    }
  }

  async #process(
    delivery: PendingIssueDelivery,
    coalescedDeliveryIds: readonly string[],
    admissionBatchId: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (delivery.action === "closed") {
      // Closing is reversible: the batch's fate is decided by the live issue state, not by delivery order.
      try {
        await observeGitHubIssue(this.#api, {
          installationId: delivery.installationId,
          repositoryId: delivery.repositoryId,
          subjectNumber: delivery.subjectNumber,
          policyHash: issueTriagePolicyHash,
          configurationHash,
          appSlug: this.#appSlug,
        });
        return await this.#process(
          { ...delivery, action: "reopened" },
          coalescedDeliveryIds,
          admissionBatchId,
          signal,
        );
      } catch (error) {
        // Still closed (issue_closed) or unreachable for another reason (stale_target): both outcomes
        // bury the batch the same way; a real reopen has already returned above via recursion.
        if (
          !(
            error instanceof GitHubTriageContextError &&
            (error.code === "stale_target" || error.code === "issue_closed")
          )
        ) {
          throw error;
        }
      }
      this.#repository.terminateSubjectRuns(
        {
          installationId: delivery.installationId,
          repositoryId: delivery.repositoryId,
          subjectType: "issue",
          subjectNumber: delivery.subjectNumber,
          reason: "target_ineligible",
          atMs: this.#now(),
        },
        this.#planClosedIssueStatus(this.#closingBatchSilence(delivery, coalescedDeliveryIds)),
      );
      await this.#closeTerminalBatch({
        delivery,
        coalescedDeliveryIds,
        batchId: admissionBatchId,
        reasonCode: "issue_closed",
      });
      return;
    }
    const runId = `live-triage-${delivery.id}`;
    const contextStartedAtMs = this.#now();
    let observed: Awaited<ReturnType<typeof observeGitHubIssue>>;
    let context: Awaited<ReturnType<typeof buildGitHubTriageContext>>;
    let projectSizeBinding: ProjectSizeBinding | null = null;
    let labelsEnabled = false;
    let repositoryLabelVocabulary: readonly string[] = [];
    try {
      observed = await observeGitHubIssue(this.#api, {
        installationId: delivery.installationId,
        repositoryId: delivery.repositoryId,
        subjectNumber: delivery.subjectNumber,
        policyHash: issueTriagePolicyHash,
        configurationHash,
        appSlug: this.#appSlug,
      });
      this.#failureAuthority.set(delivery.id, observed.observation);
      const previousSpecification = this.#repository.getCurrentIssueSpecification({
        installationId: delivery.installationId,
        repositoryId: delivery.repositoryId,
        issueNumber: delivery.subjectNumber,
      });
      const specificationPublishedForRevision =
        previousSpecification !== null &&
        matchesObservedIssueRevision(observed, previousSpecification.issueDigest);
      if (
        previousSpecification !== null &&
        !matchesObservedIssueRevision(observed, previousSpecification.issueDigest)
      ) {
        this.#repository.staleIssueSpecification({
          installationId: delivery.installationId,
          repositoryId: delivery.repositoryId,
          issueNumber: delivery.subjectNumber,
          specificationId: previousSpecification.specificationId,
          eventId: `${delivery.id}:specification-stale`,
          reasonCode: "issue_requirements_changed",
          atMs: this.#now(),
        });
      }
      if (!observed.observation.targetEligible) {
        const batch = {
          batchId: admissionBatchId,
          eventId: `${admissionBatchId}:ineligible`,
          reasonCode: "target_ineligible",
          atMs: this.#now(),
        };
        const deliveries = [...coalescedDeliveryIds, delivery.id].map((deliveryId) => ({
          deliveryId,
          disposition: "ignored" as const,
          reasonCode: "target_ineligible",
        }));
        if (delivery.eventName === "issue_comment") {
          await this.#statusPublisher.publishTerminal({
            installationId: delivery.installationId,
            repositoryId: delivery.repositoryId,
            repositoryOwner: observed.repository.owner,
            repositoryName: observed.repository.name,
            subjectType: "issue",
            subjectNumber: delivery.subjectNumber,
            deliveryId: delivery.id,
            runId: `request-${delivery.id}`,
            outcome: "rejected",
            reasonCode: "target_ineligible",
            expectedAuthority: observed.observation,
            plan: (status) =>
              this.#repository.terminalizeCommandAndPlanRunStatusComment({
                batch,
                deliveries,
                status,
              }),
          });
        } else {
          this.#repository.terminalizeAdmissionBatch(batch);
          for (const decision of deliveries) this.#repository.decideDelivery(decision);
        }
        return;
      }
      const durableAnalysis = this.#repository.getIssueAnalysisResultByDelivery(delivery.id);
      // Already accepted output is still published: the toggle only stops new processing.
      if (this.#instanceConfig !== undefined && durableAnalysis === null) {
        const config = await resolveGitHubRepositoryConfig({
          api: this.#api,
          owner: observed.repository.owner,
          name: observed.repository.name,
          baseSha: observed.observation.baseSha,
          instanceConfig: this.#instanceConfig,
        });
        if (!config.triage.enabled) {
          await this.#closeTerminalBatch({
            delivery,
            coalescedDeliveryIds,
            batchId: admissionBatchId,
            reasonCode: "triage_disabled",
          });
          return;
        }
      }
      const analysisAwaitingSpecification =
        durableAnalysis?.specificationRequired === true &&
        durableAnalysis.targetRevisionDigest === observed.observation.targetRevisionDigest &&
        !specificationPublishedForRevision;
      if (
        observed.publishedRevisionDigests.includes(observed.observation.targetRevisionDigest) &&
        !analysisAwaitingSpecification
      ) {
        const artifact = observed.priorGromComments.find(({ body }) =>
          body.includes(`revision=${observed.observation.targetRevisionDigest}`),
        );
        if (artifact !== undefined) {
          this.#repository.activatePublishedIssueRevision({
            installationId: delivery.installationId,
            repositoryId: delivery.repositoryId,
            issueNumber: delivery.subjectNumber,
            targetRevisionDigest: observed.observation.targetRevisionDigest,
            remoteArtifactId: String(artifact.id),
            atMs: this.#now(),
          });
        }
        // A failed specification is not retried on the same revision, so the task is not complete.
        // Read after activation: returning to a historical revision restores its specification.
        const specificationMissing =
          this.#repository.issueRevisionRequiresSpecification({
            installationId: delivery.installationId,
            repositoryId: delivery.repositoryId,
            issueNumber: delivery.subjectNumber,
            targetRevisionDigest: observed.observation.targetRevisionDigest,
          }) &&
          !matchesObservedIssueRevision(
            observed,
            this.#repository.getCurrentIssueSpecification({
              installationId: delivery.installationId,
              repositoryId: delivery.repositoryId,
              issueNumber: delivery.subjectNumber,
            })?.issueDigest,
          );
        const reasonCode = specificationMissing
          ? "specification_not_repeated"
          : "revision_already_published";
        const batch = {
          batchId: admissionBatchId,
          eventId: `${admissionBatchId}:published-revision-reused`,
          reasonCode,
          atMs: this.#now(),
        };
        const deliveries = [...coalescedDeliveryIds, delivery.id].map((deliveryId) => ({
          deliveryId,
          disposition: "ignored" as const,
          reasonCode,
        }));
        if (delivery.eventName === "issue_comment") {
          await this.#statusPublisher.publishTerminal({
            installationId: delivery.installationId,
            repositoryId: delivery.repositoryId,
            repositoryOwner: observed.repository.owner,
            repositoryName: observed.repository.name,
            subjectType: "issue",
            subjectNumber: delivery.subjectNumber,
            deliveryId: delivery.id,
            runId: `request-${delivery.id}`,
            outcome: specificationMissing ? "rejected" : "reused",
            reasonCode,
            ...(artifact === undefined
              ? {}
              : {
                  artifactUrl: `https://github.com/${observed.repository.owner}/${observed.repository.name}/issues/${String(delivery.subjectNumber)}#issuecomment-${artifact.id}`,
                }),
            expectedAuthority: observed.observation,
            plan: (status) =>
              this.#repository.terminalizeCommandAndPlanRunStatusComment({
                batch,
                deliveries,
                status,
              }),
          });
        } else {
          this.#repository.terminalizeAdmissionBatch(batch);
          for (const decision of deliveries) this.#repository.decideDelivery(decision);
        }
        return;
      }
      context = await buildGitHubTriageContext({
        api: this.#api,
        observed,
        runId,
        retrievedAtMs: contextStartedAtMs,
      });
      const metadataPolicy = await loadProjectMetadataPolicy({
        api: this.#api,
        owner: observed.repository.owner,
        repository: observed.repository.name,
        baseSha: observed.observation.baseSha,
      });
      labelsEnabled = metadataPolicy?.labelsEnabled === true;
      projectSizeBinding =
        metadataPolicy?.sizeEnabled === true
          ? await loadProjectSizeBinding({
              api: this.#api,
              projectApi: this.#projectSizeApi,
              owner: observed.repository.owner,
              repository: observed.repository.name,
              issueNumber: delivery.subjectNumber,
              baseSha: observed.observation.baseSha,
            })
          : null;
      if (labelsEnabled) {
        const firstPagePath = `/repos/${encodeURIComponent(observed.repository.owner)}/${encodeURIComponent(observed.repository.name)}/labels?per_page=100`;
        const labels: string[] = [];
        for (let page = 1; ; page += 1) {
          const response = await this.#api.request(
            "GET",
            page === 1 ? firstPagePath : `${firstPagePath}&page=${String(page)}`,
          );
          if (!Array.isArray(response)) throw new GitHubTriageContextError("invalid_context");
          for (const item of response) {
            if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
            const name = (item as Record<string, unknown>).name;
            if (typeof name === "string" && name.length > 0) labels.push(name);
          }
          if (response.length < 100) break;
        }
        repositoryLabelVocabulary = labels;
      }
      if (projectSizeBinding !== null) {
        const projectContext = addProjectContextToGitHubTriageContext(context, {
          projectKey: projectSizeBinding.projectKey,
          item: {
            values:
              projectSizeBinding.currentValue === null
                ? {}
                : { size: projectSizeBinding.currentValue },
            unmapped: {},
          },
          vocabulary: {
            labels: repositoryLabelVocabulary,
            fields: { size: Object.keys(projectSizeBinding.options) },
          },
        });
        context = { ...context, ...projectContext };
      }
    } catch (error) {
      if (isIssueClosed(error)) {
        await this.#settleClosedIssue(delivery, coalescedDeliveryIds, admissionBatchId);
        return;
      }
      if (error instanceof GitHubTriageContextError) {
        await this.#publishFailureNotice(delivery, error, admissionBatchId);
        return;
      }
      throw error;
    }
    const effectivePolicyHash = issueTriagePolicyHash;
    let effectiveConfigurationHash = configurationHash;
    let presentation:
      | {
          readonly language: "en" | "ru";
          readonly openedDocuments?: readonly string[];
        }
      | undefined;
    let effectiveConfig = defaultGromConfig;
    let instructionStructuralConflict: string | undefined;
    let modelConcurrencyLimit = defaultGromConfig.admission.maxConcurrentRuns;
    let repositoryConcurrencyLimit = defaultGromConfig.admission.maxConcurrentRunsPerRepository;
    let promptOverrides: Readonly<Partial<Record<"triage" | "specification", string>>> = {};
    let sourcesAdvisory: string | undefined;
    let instructionManifestDigest = digestJson({ instructions: [] });
    const instanceOnlyConfig =
      this.#instanceConfig === undefined
        ? defaultGromConfig
        : resolveGromConfig(this.#instanceConfig, undefined).config;
    if (this.#instanceConfig !== undefined) {
      const environment = await resolveGitHubRepositoryEnvironment({
        api: this.#api,
        owner: observed.repository.owner,
        name: observed.repository.name,
        baseSha: observed.observation.baseSha,
        instanceConfig: this.#instanceConfig,
      });
      const filter = matchAutomaticAdmissionFilter(
        environment.config.admission.filters,
        extractAdmissionMetadata(delivery.payload, delivery.action),
        delivery.eventName === "issue_comment",
      );
      if (filter !== null) {
        for (const deliveryId of [...coalescedDeliveryIds, delivery.id]) {
          this.#repository.decideDelivery({
            deliveryId,
            disposition: "ignored",
            reasonCode: `filter:${filter.filterId}`,
            policyHash: effectivePolicyHash,
          });
        }
        return;
      }
      effectiveConfig = environment.config;
      instructionStructuralConflict = environment.instructionManifest.structural_conflicts[0];
      modelConcurrencyLimit = instanceOnlyConfig.admission.maxConcurrentRuns;
      repositoryConcurrencyLimit = environment.config.admission.maxConcurrentRunsPerRepository;
      effectiveConfigurationHash = environment.configurationDigest;
      instructionManifestDigest = digestJson(environment.instructionManifest);
      observed = {
        ...observed,
        observation: {
          ...observed.observation,
          policyHash: effectivePolicyHash,
          configurationHash: effectiveConfigurationHash,
        },
      };
      const enriched = enrichGitHubTriageContext(
        context,
        {
          ...environment,
          config: effectiveConfig,
          configurationDigest: effectiveConfigurationHash,
        },
        {
          policyHash: effectivePolicyHash,
          configurationHash: effectiveConfigurationHash,
        },
        this.#repository.getPriorSubjectState({
          installationId: delivery.installationId,
          repositoryId: delivery.repositoryId,
          subjectType: "issue",
          subjectNumber: delivery.subjectNumber,
        }),
        contextStartedAtMs,
      );
      context = enriched;
      promptOverrides = environment.promptOverrides;
      sourcesAdvisory = environment.sourcesAdvisory;
      presentation = {
        language: resolveOutputLanguage(
          environment.config.output.language,
          `${observed.title}\n${observed.body}`,
        ),
        openedDocuments: enriched.openedDocuments,
      };
    }
    registerEngineQuotaPolicy(this.#engine, effectiveConfigurationHash, {
      windowMs: effectiveConfig.quota.unreadable.windowMs,
      instanceWindowMs: instanceOnlyConfig.quota.unreadable.windowMs,
      repositoryLimit: narrowQuotaLimit(
        effectiveConfig.quota.unreadable.maxInvocationsPerRepository,
        effectiveConfig.quota.unreadable.maxInvocationsPerInstance,
      ),
      instanceLimit: instanceOnlyConfig.quota.unreadable.maxInvocationsPerInstance,
    });
    registerEngineRoutingPolicy(this.#engine, effectiveConfigurationHash, effectiveConfig.engine);
    if (!isValidGitHubTriageContext(context)) {
      await this.#publishFailureNotice(delivery, new Error("invalid_context"), admissionBatchId);
      return;
    }
    if (signal.aborted) return;
    const replayedResult = this.#repository.getIssueAnalysisResultByDelivery(delivery.id);
    let replayedAnalysis: ValidatedIssueAnalysis | undefined;
    if (replayedResult !== null) {
      const recoveredAnalysis = restoreIssueAnalysis({
        value: replayedResult.payload,
        identity: {
          installationId: delivery.installationId,
          repositoryId: delivery.repositoryId,
          issueNumber: delivery.subjectNumber,
          runId,
          baseSha: replayedResult.baseSha,
          policyHash: effectivePolicyHash,
          configurationHash: effectiveConfigurationHash,
        },
        knownSecrets: this.#knownSecrets,
      });
      if (
        replayedResult.runId !== runId ||
        replayedResult.installationId !== delivery.installationId ||
        replayedResult.repositoryId !== delivery.repositoryId ||
        replayedResult.issueNumber !== delivery.subjectNumber ||
        replayedResult.targetRevisionDigest !== observed.observation.targetRevisionDigest ||
        replayedResult.policyHash !== effectivePolicyHash ||
        replayedResult.configurationHash !== effectiveConfigurationHash ||
        replayedResult.disposition !== recoveredAnalysis.value.disposition ||
        digestJson(replayedResult.body) !== replayedResult.bodyDigest ||
        replayedResult.responseDigest === null ||
        replayedResult.invocationId === null ||
        replayedResult.toolCalls === null ||
        instructionStructuralConflict !== undefined
      ) {
        throw codedError(
          "triage_analysis_not_authoritative",
          "persisted Issue analysis is no longer authoritative",
        );
      }
      replayedAnalysis = recoveredAnalysis;
    }
    if (
      replayedAnalysis === undefined &&
      effectiveConfig.output.acknowledgementReaction === "eyes"
    ) {
      await this.#acknowledge(delivery, observed.repository);
    }
    if (instructionStructuralConflict !== undefined) {
      await this.#publishFailureNotice(
        delivery,
        new Error("instruction_graph_conflict"),
        admissionBatchId,
      );
      return;
    }
    const admittedRun = this.#repository.getActiveSubjectRun({
      installationId: delivery.installationId,
      repositoryId: delivery.repositoryId,
      subjectType: "issue",
      subjectNumber: delivery.subjectNumber,
      runId,
    });
    // Evidence seen before inference is pinned to the run: recovery and replay do not search again,
    // otherwise the fate of an accepted analysis would depend on a search the model never saw.
    let duplicateEvidence: readonly DuplicateEvidence[] | undefined;
    let duplicateEvidenceRetrievedAtMs: number | undefined;
    for (const pinned of [replayedResult, admittedRun]) {
      if (
        pinned !== null &&
        pinned.duplicateEvidence !== null &&
        pinned.duplicateEvidenceRetrievedAtMs !== null
      ) {
        duplicateEvidence = pinned.duplicateEvidence;
        duplicateEvidenceRetrievedAtMs = pinned.duplicateEvidenceRetrievedAtMs;
        break;
      }
    }
    if (duplicateEvidence === undefined || duplicateEvidenceRetrievedAtMs === undefined) {
      if (replayedResult === null && admittedRun?.state === "validating") {
        throw codedError(
          "triage_analysis_not_authoritative",
          "accepted Issue analysis has no pinned duplicate evidence",
        );
      }
      const duplicateCandidates = await searchBoundedDuplicateCandidates(this.#api, observed);
      duplicateEvidence = boundedDuplicateCandidates(observed.title, duplicateCandidates);
      duplicateEvidenceRetrievedAtMs = this.#now();
    }
    context = {
      ...context,
      ...addDuplicateEvidenceToGitHubTriageContext(
        context,
        duplicateEvidence,
        duplicateEvidenceRetrievedAtMs,
      ),
    };
    const source = await this.#createExactBaseSource({
      owner: observed.repository.owner,
      name: observed.repository.name,
      sha: observed.observation.baseSha,
      signal,
    });
    const snapshotPath = source.workspacePath;
    try {
      if (sourcesAdvisory === undefined && source.sourcesAdvisory !== undefined) {
        sourcesAdvisory = source.sourcesAdvisory;
        context = {
          ...context,
          ...addSourcesAdvisoryToGitHubTriageContext(context, sourcesAdvisory),
        };
      }
      if (!isValidGitHubTriageContext(context)) {
        await this.#publishFailureNotice(delivery, new Error("invalid_context"), admissionBatchId);
        return;
      }
      this.#recordPhase(
        delivery,
        admissionBatchId,
        runId,
        "context",
        this.#now() - contextStartedAtMs,
        false,
      );
      let executionObservation: Awaited<ReturnType<typeof observeGitHubIssue>>;
      try {
        executionObservation = await observeGitHubIssue(this.#api, {
          installationId: delivery.installationId,
          repositoryId: delivery.repositoryId,
          subjectNumber: delivery.subjectNumber,
          policyHash: effectivePolicyHash,
          configurationHash: effectiveConfigurationHash,
          appSlug: this.#appSlug,
        });
      } catch (error) {
        if (!isIssueClosed(error)) throw error;
        await this.#settleClosedIssue(delivery, coalescedDeliveryIds, admissionBatchId);
        return;
      }
      this.#failureAuthority.set(delivery.id, executionObservation.observation);
      // Movement of the exact base alone is not a new revision: staleness is decided by the semantic digest.
      const preInferenceStale =
        executionObservation.observation.targetRevisionDigest !==
        observed.observation.targetRevisionDigest;
      this.#onAdmission({
        event: "authority.checked",
        delivery,
        batchId: admissionBatchId,
        runId,
        exactHead: executionObservation.observation.baseSha,
        reasonCode: !executionObservation.observation.targetEligible
          ? "target_ineligible"
          : preInferenceStale
            ? "stale_base"
            : "eligible",
        phase: "inference_start",
      });
      if (!executionObservation.observation.targetEligible || preInferenceStale) {
        this.#repository.terminateSubjectRuns(
          {
            installationId: delivery.installationId,
            repositoryId: delivery.repositoryId,
            subjectType: "issue",
            subjectNumber: delivery.subjectNumber,
            reason: executionObservation.observation.targetEligible
              ? "stale_base"
              : "target_ineligible",
            atMs: this.#now(),
          },
          this.#planStatus,
        );
        if (delivery.eventName === "issue_comment") {
          const reasonCode = preInferenceStale ? "revision_changed" : "target_ineligible";
          await this.#statusPublisher.publishTerminal({
            installationId: delivery.installationId,
            repositoryId: delivery.repositoryId,
            repositoryOwner: executionObservation.repository.owner,
            repositoryName: executionObservation.repository.name,
            subjectType: "issue",
            subjectNumber: delivery.subjectNumber,
            deliveryId: delivery.id,
            runId: `request-${delivery.id}`,
            outcome: "cancelled",
            reasonCode,
            expectedAuthority: executionObservation.observation,
            plan: (status) =>
              this.#repository.terminalizeCommandAndPlanRunStatusComment({
                batch: {
                  batchId: admissionBatchId,
                  eventId: `${admissionBatchId}:manual-target-changed`,
                  reasonCode,
                  atMs: this.#now(),
                },
                deliveries: [...coalescedDeliveryIds, delivery.id].map((deliveryId) => ({
                  deliveryId,
                  disposition: "ignored" as const,
                  reasonCode,
                  policyHash: effectivePolicyHash,
                })),
                status,
              }),
          });
        }
        return;
      }
      // Reprocessing the same delivery (stale base during inference) gets its own inference
      // identity: the completed invocation of the previous iteration is durable.
      const inferenceAttempt = this.#repository.countRunModelInvocations(runId) + 1;
      const request: TriageEngineRequest = {
        protocolVersion: engineAdapterProtocolVersion,
        workflow: "issue_triage",
        outputContractVersion: triageContractVersion,
        outputSchemaId: triageSchemaId,
        invocationId:
          replayedResult?.invocationId ?? `${runId}:invocation:${String(inferenceAttempt)}`,
        runId,
        attemptId: `${runId}:attempt:${String(inferenceAttempt)}`,
        attemptNumber: inferenceAttempt,
        idempotencyKey: `triage:${delivery.installationId}:${delivery.repositoryId}:${String(delivery.subjectNumber)}:${observed.observation.baseSha}:${runId}`,
        installationId: delivery.installationId,
        repository: observed.repository,
        issueNumber: delivery.subjectNumber,
        baseSha: observed.observation.baseSha,
        policyHash: effectivePolicyHash,
        configurationHash: effectiveConfigurationHash,
        outputLanguage: presentation?.language ?? "en",
        contextManifestDigest: digestJson(context.contextManifest),
        contextManifest: context.contextManifest,
        prompt: { content: context.promptContent, digest: digestJson(context.promptContent) },
        snapshot: { kind: "read_only_checkout", path: snapshotPath },
        requestedEngine: {
          adapterId: this.#engine.descriptor.adapterId,
          model: this.#engine.descriptor.model,
          credentialMode: this.#engine.descriptor.credentialMode,
        },
        budgets: {
          deadlineAtMs: this.#now() + effectiveConfig.triage.budgets.deep.timeoutMs,
          maxOutputBytes: effectiveConfig.triage.budgets.deep.maxOutputBytes,
          maxWeightedTokens: effectiveConfig.triage.budgets.deep.maxWeightedTokens,
          maxCostMicrounits: 0,
        },
      };
      this.#onAdmission({
        event: "inference.budget_resolved",
        delivery,
        batchId: admissionBatchId,
        runId,
        workflow: "issue_triage",
        timeoutMs: effectiveConfig.triage.budgets.deep.timeoutMs,
        maxWeightedTokens: effectiveConfig.triage.budgets.deep.maxWeightedTokens,
        maxOutputBytes: effectiveConfig.triage.budgets.deep.maxOutputBytes,
        phase: "deep",
      });
      if (admittedRun === null) {
        this.#repository.admitSubjectBatch({
          admissionBatchId,
          deliveryId: delivery.id,
          coalescedDeliveryIds,
          debounceKey: `triage:${delivery.installationId}:${delivery.repositoryId}:${String(delivery.subjectNumber)}`,
          supersedeReason: "stale_base",
          atMs: this.#now(),
          run: {
            id: runId,
            workflow: "issue_triage",
            baseSha: request.baseSha,
            headSha: null,
            mergeBaseSha: null,
            policyHash: effectivePolicyHash,
            configurationHash: effectiveConfigurationHash,
            idempotencyKey: request.idempotencyKey,
            budgets: request.budgets,
            maxAttempts: effectiveConfig.admission.maxModelAttempts,
            maxRetryBackoffMs: effectiveConfig.admission.maxRetryBackoffMs,
            contextManifestDigest: request.contextManifestDigest,
            targetRevisionDigest: observed.observation.targetRevisionDigest,
            ...(presentation === undefined
              ? {}
              : { effectiveOutputLanguage: presentation.language }),
            duplicateEvidence,
            duplicateEvidenceRetrievedAtMs,
            availableAtMs: this.#now(),
            createdAtMs: this.#now(),
          },
        });
        this.#onStarted({
          deliveryId: delivery.id,
          runId,
          repositoryId: delivery.repositoryId,
          subjectNumber: delivery.subjectNumber,
          baseSha: request.baseSha,
        });
      }
      const validationStartedAtMs = this.#now();
      let published = replayedAnalysis;
      let resultIdentity:
        | {
            readonly invocationId: string;
            readonly responseDigest: string;
            readonly weightedTokens: number;
            readonly toolCalls: number;
          }
        | undefined =
        replayedResult === null ||
        replayedResult.invocationId === null ||
        replayedResult.responseDigest === null ||
        replayedResult.toolCalls === null
          ? undefined
          : {
              invocationId: replayedResult.invocationId,
              responseDigest: replayedResult.responseDigest,
              weightedTokens: replayedResult.weightedTokens,
              toolCalls: replayedResult.toolCalls,
            };
      const activeRun = this.#repository.getActiveSubjectRun({
        installationId: delivery.installationId,
        repositoryId: delivery.repositoryId,
        subjectType: "issue",
        subjectNumber: delivery.subjectNumber,
        runId,
      });
      if (activeRun === null) throw codedError("triage_run_missing", "Issue run was not admitted");
      let inferenceRunVersion = activeRun.stateVersion;
      if (activeRun.state === "validating" && published === undefined) {
        const accepted = this.#repository.getAcceptedIssueAnalysisOutput(runId);
        if (accepted === null) {
          throw codedError("triage_engine_result_missing", "accepted Issue analysis is missing");
        }
        const analysis: EngineAdapterResult = {
          protocolVersion: request.protocolVersion,
          workflow: request.workflow,
          outputContractVersion: request.outputContractVersion,
          outputSchemaId: request.outputSchemaId,
          engine: {
            adapterId: this.#engine.descriptor.adapterId,
            adapterVersion: this.#engine.descriptor.adapterVersion,
            model: this.#engine.descriptor.model,
            credentialMode: this.#engine.descriptor.credentialMode,
            quotaVisibility: this.#engine.descriptor.quotaVisibility,
          },
          usage: accepted.usage as unknown as EngineAdapterResult["usage"],
          responseDigest: accepted.responseDigest,
          rawOutput: accepted.payload,
        };
        const validation = validateIssueAnalysisResult({
          request: requestWithResultIdentity({
            request,
            result: analysis,
            delegatedResultIdentity: this.#engine.descriptor.delegatedResultIdentity === true,
          }),
          result: analysis,
          knownSecrets: this.#knownSecrets,
        });
        if (!validation.ok) {
          throw codedError("invalid_model_output", "accepted Issue analysis is invalid");
        }
        published = validation.value;
        resultIdentity = {
          invocationId: accepted.invocationId,
          responseDigest: accepted.responseDigest,
          weightedTokens: analysis.usage.weightedTokens,
          toolCalls: analysis.usage.toolCalls,
        };
      }
      if (activeRun.state === "queued") {
        const coordinator = new InferenceCoordinator(this.#repository, this.#now);
        const inference = await coordinator.execute(
          {
            claim: "initial",
            runId,
            attemptId: request.attemptId,
            attemptNumber: 1,
            expectedVersion: activeRun.stateVersion,
            observation: observed.observation,
          },
          async (_input, _signal, attempt) => {
            const attemptRequest = attemptScopedRequest(request, attempt);
            if (replayedAnalysis !== undefined && resultIdentity !== undefined) {
              return { resultDigest: resultIdentity.responseDigest };
            }
            let analysis: EngineAdapterResult;
            const accepted = this.#repository.getAcceptedIssueAnalysisOutput(runId);
            if (accepted === null) {
              analysis = await executeEngineInModelSlot({
                engine: this.#engine,
                request: attemptRequest,
                windowMs: effectiveConfig.triage.budgets.deep.timeoutMs,
                signal,
                now: this.#now,
                ...(this.#modelConcurrencyGate === undefined
                  ? {}
                  : {
                      slot: {
                        gate: this.#modelConcurrencyGate,
                        limit: modelConcurrencyLimit,
                        scope: modelSlotScope(delivery.installationId, delivery.repositoryId),
                        scopeLimit: repositoryConcurrencyLimit,
                        workflow: "issue_triage",
                      },
                    }),
              });
            } else {
              analysis = {
                protocolVersion: attemptRequest.protocolVersion,
                workflow: attemptRequest.workflow,
                outputContractVersion: attemptRequest.outputContractVersion,
                outputSchemaId: attemptRequest.outputSchemaId,
                engine: {
                  adapterId: this.#engine.descriptor.adapterId,
                  adapterVersion: this.#engine.descriptor.adapterVersion,
                  model: this.#engine.descriptor.model,
                  credentialMode: this.#engine.descriptor.credentialMode,
                  quotaVisibility: this.#engine.descriptor.quotaVisibility,
                },
                usage: accepted.usage as unknown as EngineAdapterResult["usage"],
                responseDigest: accepted.responseDigest,
                rawOutput: accepted.payload,
              };
            }
            const validation = validateIssueAnalysisResult({
              request: requestWithResultIdentity({
                request: attemptRequest,
                result: analysis,
                delegatedResultIdentity: this.#engine.descriptor.delegatedResultIdentity === true,
              }),
              result: analysis,
              knownSecrets: this.#knownSecrets,
            });
            if (!validation.ok) {
              this.#onAdmission({
                event: "inference.validation_failed",
                delivery,
                batchId: admissionBatchId,
                runId,
                workflow: "issue_triage",
                reasonCode: validation.stage,
                phase: "analysis",
              });
              throw codedError("invalid_model_output", "Issue analysis output is invalid");
            }
            published = validation.value;
            resultIdentity = {
              invocationId: attemptRequest.invocationId,
              responseDigest: analysis.responseDigest,
              weightedTokens: analysis.usage.weightedTokens,
              toolCalls: analysis.usage.toolCalls,
            };
            return { resultDigest: analysis.responseDigest };
          },
          signal,
        );
        inferenceRunVersion = inference.runVersion;
      }
      if (published === undefined || resultIdentity === undefined) {
        throw codedError(
          "triage_engine_result_missing",
          "durable Issue analysis result is unavailable",
        );
      }
      let postAnalysisObservation: Awaited<ReturnType<typeof observeGitHubIssue>>;
      try {
        postAnalysisObservation = await observeGitHubIssue(this.#api, {
          installationId: delivery.installationId,
          repositoryId: delivery.repositoryId,
          subjectNumber: delivery.subjectNumber,
          policyHash: effectivePolicyHash,
          configurationHash: effectiveConfigurationHash,
          appSlug: this.#appSlug,
        });
      } catch (error) {
        if (!isIssueClosed(error)) throw error;
        await this.#settleClosedIssue(delivery, coalescedDeliveryIds, admissionBatchId);
        return;
      }
      this.#failureAuthority.set(delivery.id, postAnalysisObservation.observation);
      const postAnalysisStale =
        postAnalysisObservation.observation.targetRevisionDigest !==
        observed.observation.targetRevisionDigest;
      if (!postAnalysisObservation.observation.targetEligible || postAnalysisStale) {
        this.#onAdmission({
          event: "authority.checked",
          delivery,
          batchId: admissionBatchId,
          runId,
          exactHead: postAnalysisObservation.observation.baseSha,
          reasonCode: postAnalysisObservation.observation.targetEligible
            ? "stale_base"
            : "target_ineligible",
          phase: "post_analysis",
        });
        // A target that changed during inference ends terminally: a new inference is admitted only
        // by a real delivery or command, not by a copy issued on the coordinator's behalf.
        const postAnalysisReason = postAnalysisObservation.observation.targetEligible
          ? "revision_changed"
          : "target_ineligible";
        this.#repository.terminateSubjectRuns(
          {
            installationId: delivery.installationId,
            repositoryId: delivery.repositoryId,
            subjectType: "issue",
            subjectNumber: delivery.subjectNumber,
            reason: postAnalysisObservation.observation.targetEligible
              ? "stale_base"
              : "target_ineligible",
            atMs: this.#now(),
          },
          this.#planStatus,
        );
        if (delivery.eventName === "issue_comment") {
          // A terminal state promises no continuation: a successor is admitted by re-authorizing the
          // command, and its result is published under the new run's own status.
          await this.#statusPublisher.publishTerminal({
            installationId: delivery.installationId,
            repositoryId: delivery.repositoryId,
            repositoryOwner: postAnalysisObservation.repository.owner,
            repositoryName: postAnalysisObservation.repository.name,
            subjectType: "issue",
            subjectNumber: delivery.subjectNumber,
            deliveryId: delivery.id,
            runId: `request-${delivery.id}`,
            outcome: "cancelled",
            reasonCode: postAnalysisReason,
            expectedAuthority: postAnalysisObservation.observation,
            plan: (status) =>
              this.#repository.terminalizeCommandAndPlanRunStatusComment({
                batch: {
                  batchId: admissionBatchId,
                  eventId: `${admissionBatchId}:manual-post-analysis-target-changed`,
                  reasonCode: postAnalysisReason,
                  atMs: this.#now(),
                },
                deliveries: [],
                status,
              }),
          });
        }
        return;
      }
      let projectSizeResult = replayedResult?.projectSizeResult ?? undefined;
      const labelsToAdd = published.value.metadata.labels
        .filter((label) => repositoryLabelVocabulary.includes(label))
        .filter((label) => !observed.labels.includes(label));
      if (replayedAnalysis === undefined && labelsToAdd.length > 0) {
        await this.#api.request(
          "POST",
          `/repos/${encodeURIComponent(observed.repository.owner)}/${encodeURIComponent(observed.repository.name)}/issues/${String(delivery.subjectNumber)}/labels`,
          { labels: [...new Set(labelsToAdd)].sort() },
        );
      }
      const sizeRecommendation = published.value.metadata.size;
      if (
        replayedAnalysis === undefined &&
        projectSizeBinding !== null &&
        typeof sizeRecommendation === "string"
      ) {
        this.#repository.recordAdmissionEvent({
          id: `${runId}:project-size:${sizeRecommendation}`,
          batchId: admissionBatchId,
          deliveryId: delivery.id,
          installationId: delivery.installationId,
          repositoryId: delivery.repositoryId,
          workflow: "issue_triage",
          subjectType: "issue",
          subjectNumber: delivery.subjectNumber,
          event: "project_size.planned",
          action: "metadata.apply",
          reasonCode: sizeRecommendation,
          occurredAtMs: this.#now(),
        });
        projectSizeResult = await applyProjectSize({
          api: this.#projectSizeApi(),
          owner: observed.repository.owner,
          repository: observed.repository.name,
          issueNumber: delivery.subjectNumber,
          binding: projectSizeBinding,
          option: sizeRecommendation,
        });
      }
      const specificationRequired =
        published.value.disposition === "ready_for_specification" && duplicateEvidence.length === 0;
      const analysisToolTrace =
        this.#repository.getAcceptedIssueAnalysisOutput(runId)?.toolTrace ?? [];
      // Published provenance carries the exact base that was actually examined, even when the
      // default branch moved between inference and publication.
      const provenanceBaseSha = replayedResult?.baseSha ?? observed.observation.baseSha;
      const plan = renderIssueAnalysis(published, {
        ...(presentation ?? { language: "en" }),
        revisionDigest: observed.observation.targetRevisionDigest,
        ...(!specificationRequired && published.value.disposition === "ready_for_specification"
          ? { coordinatorDecision: duplicateDecision }
          : {}),
        ...(projectSizeResult === undefined ? {} : { sizeResult: projectSizeResult }),
        toolTrace: analysisToolTrace,
      });
      if (replayedResult !== null && plan.body !== replayedResult.body) {
        throw codedError(
          "triage_analysis_not_authoritative",
          "persisted Issue analysis presentation is no longer authoritative",
        );
      }
      if (replayedResult === null) {
        this.#repository.saveIssueAnalysisResult({
          id: `${runId}:issue-analysis`,
          deliveryId: delivery.id,
          runId,
          installationId: delivery.installationId,
          repositoryId: delivery.repositoryId,
          issueNumber: delivery.subjectNumber,
          baseSha: observed.observation.baseSha,
          targetRevisionDigest: observed.observation.targetRevisionDigest,
          policyHash: effectivePolicyHash,
          configurationHash: effectiveConfigurationHash,
          disposition: published.value.disposition,
          specificationRequired,
          duplicateEvidence,
          duplicateEvidenceRetrievedAtMs,
          ...(projectSizeResult === undefined ? {} : { projectSizeResult }),
          payload: published.value as unknown as JsonObject,
          body: plan.body,
          bodyDigest: digestJson(plan.body),
          responseDigest: resultIdentity.responseDigest,
          invocationId: resultIdentity.invocationId,
          weightedTokens: resultIdentity.weightedTokens,
          toolCalls: resultIdentity.toolCalls,
          atMs: this.#now(),
        });
      }
      if (plan.body.length > 65_536) {
        throw codedError(
          "publication_output_too_large",
          "Issue analysis draft exceeds the GitHub comment hard limit",
        );
      }
      if (specificationRequired) {
        const publisher = new GitHubIssueCommentPublisher({
          api: this.#api,
          appSlug: this.#appSlug,
          policyHash: effectivePolicyHash,
          configurationHash: effectiveConfigurationHash,
        });
        const analysisPublication = await this.#retryTransientDelivery(
          this.#now() + publicationRetryWindowMs,
          () =>
            publisher.publishAnalysis({
              installationId: delivery.installationId,
              repositoryId: delivery.repositoryId,
              issueNumber: delivery.subjectNumber,
              baseSha: provenanceBaseSha,
              policyHash: effectivePolicyHash,
              configurationHash: effectiveConfigurationHash,
              targetRevisionDigest: observed.observation.targetRevisionDigest,
              plan,
            }),
        );
        this.#failureAuthority.set(delivery.id, analysisPublication.observation);
        await this.#executeIssueSpecification({
          delivery,
          coalescedDeliveryIds,
          admissionBatchId,
          runId,
          observed,
          contextManifest: context.contextManifest,
          promptContent: issueSpecificationPromptContent({
            instructionOverride: promptOverrides.specification,
            sourcesAdvisory,
          }),
          analysis: published,
          analysisBody: plan.body,
          effectiveConfig,
          effectivePolicyHash,
          effectiveConfigurationHash,
          instructionManifestDigest,
          modelConcurrencyLimit,
          repositoryConcurrencyLimit,
          snapshotPath,
          exactObservation: analysisPublication.observation,
          analysisCommentId: analysisPublication.remoteArtifactId,
          analysisRunVersion: inferenceRunVersion,
          analysisResultDigest: resultIdentity.responseDigest,
          ...(projectSizeResult === undefined ? {} : { projectSizeResult }),
          signal,
        });
        return;
      }
      const startedAtMs = this.#now();
      if (signal.aborted) return;
      const exactObservation = observed.observation;
      this.#recordPhase(
        delivery,
        admissionBatchId,
        runId,
        "validation",
        this.#now() - validationStartedAtMs,
        true,
      );
      const publicationStartedAtMs = this.#now();
      this.#repository.commitIssueTriagePublication({
        eventId: `${runId}:publishing`,
        runId,
        expectedVersion: inferenceRunVersion,
        resultDigest: resultIdentity.responseDigest,
        observation: exactObservation,
        validatedTriage: published,
        plan,
        publicationId: `${runId}:issue-comment`,
        outboxId: `${runId}:issue-comment:outbox`,
        atMs: this.#now(),
      });
      const remoteArtifactId = await this.#deliverIssueComment({
        delivery,
        admissionBatchId,
        repository: observed.repository,
        runId,
        leaseOwner: "live-issue-triage",
        publisher: new GitHubIssueCommentPublisher({
          api: this.#api,
          appSlug: this.#appSlug,
          policyHash: effectivePolicyHash,
          configurationHash: effectiveConfigurationHash,
        }),
        completionEventId: `${runId}:completed`,
        rejectEventId: `${runId}:authority-stale`,
        batchEventId: `${admissionBatchId}:publication-authority-stale`,
        signal,
      });
      if (remoteArtifactId === null) return;
      this.#repository.terminalizeAdmissionBatch({
        batchId: admissionBatchId,
        eventId: `${admissionBatchId}:completed`,
        reasonCode: "completed",
        atMs: this.#now(),
      });
      this.#recordPhase(
        delivery,
        admissionBatchId,
        runId,
        "publication",
        this.#now() - publicationStartedAtMs,
        true,
      );
      this.#onCompleted({
        runId,
        invocationId: resultIdentity.invocationId,
        responseDigest: resultIdentity.responseDigest,
        weightedTokens: resultIdentity.weightedTokens,
        toolCalls: resultIdentity.toolCalls,
        outcome: plan.outcome,
        publicationId: remoteArtifactId,
      });
      this.#markTerminalReported(delivery.id);
      this.#onTerminal({
        runId,
        invocationId: resultIdentity.invocationId,
        responseDigest: resultIdentity.responseDigest,
        weightedTokens: resultIdentity.weightedTokens,
        toolCalls: resultIdentity.toolCalls,
        outcome: plan.outcome,
        publicationId: remoteArtifactId,
        deliveryId: delivery.id,
        repositoryId: delivery.repositoryId,
        subjectNumber: delivery.subjectNumber,
        baseSha: request.baseSha,
        durationMs: this.#now() - startedAtMs,
      });
    } finally {
      source.dispose();
    }
  }

  async #executeIssueSpecification(input: {
    readonly delivery: PendingIssueDelivery;
    readonly coalescedDeliveryIds: readonly string[];
    readonly admissionBatchId: string;
    readonly runId: string;
    readonly observed: Awaited<ReturnType<typeof observeGitHubIssue>>;
    readonly contextManifest: JsonValue;
    readonly promptContent: string;
    readonly analysis: ValidatedIssueAnalysis;
    readonly analysisBody: string;
    readonly effectiveConfig: GromConfig;
    readonly effectivePolicyHash: string;
    readonly effectiveConfigurationHash: string;
    readonly instructionManifestDigest: string;
    readonly modelConcurrencyLimit: number;
    readonly repositoryConcurrencyLimit: number;
    readonly snapshotPath: string;
    readonly exactObservation: PublicationAuthorityObservation;
    readonly analysisCommentId: string;
    readonly analysisRunVersion: number;
    readonly analysisResultDigest: string;
    readonly projectSizeResult?: ProjectSizeResult;
    readonly signal: AbortSignal;
  }): Promise<void> {
    const current = this.#repository.getLatestIssueSpecification({
      installationId: input.delivery.installationId,
      repositoryId: input.delivery.repositoryId,
      issueNumber: input.delivery.subjectNumber,
    });
    const revision = (current?.revision ?? 0) + 1;
    const issueDigest =
      input.exactObservation.targetRevisionDigest ??
      digestJson({ title: input.observed.title, body: input.observed.body });
    const contextManifest = {
      repository_context: input.contextManifest,
      issue_analysis: input.analysis.value as unknown as JsonValue,
      specification_identity: {
        revision,
        issue_digest: issueDigest,
        instruction_manifest_digest: input.instructionManifestDigest,
      },
    } as const;
    const request: IssueSpecificationEngineRequest = {
      protocolVersion: engineAdapterProtocolVersion,
      workflow: "issue_specification",
      outputContractVersion: issueSpecificationContractVersion,
      outputSchemaId: issueSpecificationSchemaId,
      invocationId: `${input.runId}:specification:invocation:1`,
      runId: input.runId,
      attemptId: `${input.runId}:attempt:1`,
      attemptNumber: 1,
      idempotencyKey: `specification:${input.delivery.installationId}:${input.delivery.repositoryId}:${String(input.delivery.subjectNumber)}:${issueDigest}:${String(revision)}:${input.runId}`,
      installationId: input.delivery.installationId,
      repository: input.observed.repository,
      issueNumber: input.delivery.subjectNumber,
      // The specification examines the same exact-base snapshot as the analysis: provenance carries
      // its base even if the default branch moved during inference.
      baseSha: input.observed.observation.baseSha,
      policyHash: input.effectivePolicyHash,
      configurationHash: input.effectiveConfigurationHash,
      outputLanguage: resolveSpecificationOutputLanguage({
        configuredLanguage: input.effectiveConfig.output.language,
        issueTitle: input.observed.title,
        issueBody: input.observed.body,
      }),
      contextManifestDigest: digestJson(contextManifest),
      contextManifest,
      prompt: { content: input.promptContent, digest: digestJson(input.promptContent) },
      snapshot: { kind: "read_only_checkout", path: input.snapshotPath },
      requestedEngine: {
        adapterId: this.#engine.descriptor.adapterId,
        model: this.#engine.descriptor.model,
        credentialMode: this.#engine.descriptor.credentialMode,
      },
      budgets: {
        deadlineAtMs: this.#now() + input.effectiveConfig.triage.budgets.deep.timeoutMs,
        maxOutputBytes: input.effectiveConfig.triage.budgets.deep.maxOutputBytes,
        maxWeightedTokens: input.effectiveConfig.triage.budgets.deep.maxWeightedTokens,
        maxCostMicrounits: 0,
      },
    };
    const startedAtMs = this.#now();
    this.#onAdmission({
      event: "inference.budget_resolved",
      delivery: input.delivery,
      batchId: input.admissionBatchId,
      runId: input.runId,
      workflow: "issue_specification",
      timeoutMs: input.effectiveConfig.triage.budgets.deep.timeoutMs,
      maxWeightedTokens: input.effectiveConfig.triage.budgets.deep.maxWeightedTokens,
      maxOutputBytes: input.effectiveConfig.triage.budgets.deep.maxOutputBytes,
      phase: "specification",
    });
    this.#onStarted({
      deliveryId: input.delivery.id,
      runId: input.runId,
      repositoryId: input.delivery.repositoryId,
      subjectNumber: input.delivery.subjectNumber,
      baseSha: request.baseSha,
    });
    const engineResult = await executeEngineInModelSlot({
      engine: this.#engine,
      request,
      windowMs: input.effectiveConfig.triage.budgets.deep.timeoutMs,
      signal: input.signal,
      now: this.#now,
      ...(this.#modelConcurrencyGate === undefined
        ? {}
        : {
            slot: {
              gate: this.#modelConcurrencyGate,
              limit: input.modelConcurrencyLimit,
              scope: modelSlotScope(input.delivery.installationId, input.delivery.repositoryId),
              scopeLimit: input.repositoryConcurrencyLimit,
              workflow: "issue_specification",
            },
          }),
    });
    const validation = validateIssueSpecificationResult({
      request: requestWithResultIdentity({
        request,
        result: engineResult,
        delegatedResultIdentity: this.#engine.descriptor.delegatedResultIdentity === true,
      }),
      result: engineResult,
      knownSecrets: this.#knownSecrets,
    });
    if (!validation.ok) {
      this.#repository.transitionRun({
        eventId: `${input.runId}:invalid-specification-output`,
        runId: input.runId,
        expectedState: "validating",
        expectedVersion: input.analysisRunVersion,
        to: "failed",
        reasonCode: "invalid_model_output",
        observation: input.exactObservation,
        atMs: this.#now(),
      });
      throw codedError("invalid_output", "specification output is invalid");
    }
    const validated = validation.value;
    const value = validated.value;
    const specificationDigest = digestJson({
      specification: value,
      issueDigest,
      baseSha: request.baseSha,
      revision,
    });
    const readiness = {
      state:
        value.state === "ready" ? ("ASSIGNMENT_READY" as const) : ("DECISION_REQUIRED" as const),
      reasons:
        value.state === "ready"
          ? (["human_assignment_required"] as const)
          : (["model_found_open_decision"] as const),
    };
    const renderedSpecification = renderIssueSpecificationV2({
      specification: { value, digest: specificationDigest },
      language: request.outputLanguage ?? "en",
      issueNumber: request.issueNumber,
      revision,
      baseSha: request.baseSha,
      ...(input.projectSizeResult === undefined
        ? {}
        : { projectSizeResult: input.projectSizeResult }),
      toolTrace: engineResult.toolTrace ?? [],
    });
    const body = `${input.analysisBody}\n\n---\n\n${renderedSpecification.body}`;
    const rendered = { body, bodyDigest: digestJson(body) };
    const specificationId = `${input.runId}:specification:${String(revision)}`;
    if (body.length > 65_536) {
      // Preserve the full specification draft before failing on GitHub's 65,536-char comment limit
      // (Constitution §10), omitting runPublication so no unpublishable outbox entry is queued.
      this.#repository.saveIssueSpecification({
        specificationId,
        eventId: `${specificationId}:created`,
        outboxId: `${specificationId}:outbox`,
        installationId: request.installationId,
        repositoryId: request.repository.id,
        issueNumber: request.issueNumber,
        revision,
        specificationDigest,
        issueDigest,
        baseSha: request.baseSha,
        instructionManifestDigest: input.instructionManifestDigest,
        configurationHash: request.configurationHash,
        policyHash: request.policyHash,
        readiness: readiness.state,
        payload: value as unknown as JsonObject,
        body: rendered.body,
        bodyDigest: rendered.bodyDigest,
        githubCommentId: input.analysisCommentId,
        atMs: this.#now(),
      });
      this.#repository.transitionRun({
        eventId: `${input.runId}:publication-output-too-large`,
        runId: input.runId,
        expectedState: "validating",
        expectedVersion: input.analysisRunVersion,
        to: "failed",
        reasonCode: "internal_error",
        observation: input.exactObservation,
        atMs: this.#now(),
      });
      throw codedError(
        "publication_output_too_large",
        "Issue analysis and specification draft exceeds the GitHub comment hard limit",
      );
    }
    this.#repository.saveIssueSpecification({
      specificationId,
      eventId: `${specificationId}:created`,
      outboxId: `${specificationId}:outbox`,
      installationId: request.installationId,
      repositoryId: request.repository.id,
      issueNumber: request.issueNumber,
      revision,
      specificationDigest,
      issueDigest,
      baseSha: request.baseSha,
      instructionManifestDigest: input.instructionManifestDigest,
      configurationHash: request.configurationHash,
      policyHash: request.policyHash,
      readiness: readiness.state,
      payload: value as unknown as JsonObject,
      body: rendered.body,
      bodyDigest: rendered.bodyDigest,
      githubCommentId: input.analysisCommentId,
      atMs: this.#now(),
      runPublication: {
        runId: input.runId,
        expectedVersion: input.analysisRunVersion,
        resultDigest: input.analysisResultDigest,
        observation: input.exactObservation,
        eventId: `${specificationId}:publishing`,
      },
    });
    const publicationStartedAtMs = this.#now();
    const publicationId = await this.#deliverIssueComment({
      delivery: input.delivery,
      admissionBatchId: input.admissionBatchId,
      repository: input.observed.repository,
      runId: input.runId,
      leaseOwner: "live-issue-specification",
      publisher: new GitHubIssueCommentPublisher({
        api: this.#api,
        appSlug: this.#appSlug,
        policyHash: request.policyHash,
        configurationHash: request.configurationHash,
      }),
      completionEventId: `${specificationId}:published`,
      rejectEventId: `${specificationId}:authority-stale`,
      batchEventId: `${input.admissionBatchId}:specification-authority-stale`,
      signal: input.signal,
    });
    if (publicationId === null) return;
    this.#repository.terminalizeAdmissionBatch({
      batchId: input.admissionBatchId,
      eventId: `${input.admissionBatchId}:completed`,
      reasonCode: "completed",
      atMs: this.#now(),
    });
    this.#recordPhase(
      input.delivery,
      input.admissionBatchId,
      input.runId,
      "publication",
      this.#now() - publicationStartedAtMs,
      true,
    );
    const completed = {
      runId: input.runId,
      invocationId: request.invocationId,
      responseDigest: engineResult.responseDigest,
      weightedTokens: engineResult.usage.weightedTokens,
      toolCalls: engineResult.usage.toolCalls,
      outcome: readiness.state,
      publicationId,
    };
    this.#markTerminalReported(input.delivery.id);
    this.#onCompleted(completed);
    this.#onTerminal({
      ...completed,
      deliveryId: input.delivery.id,
      repositoryId: input.delivery.repositoryId,
      subjectNumber: input.delivery.subjectNumber,
      baseSha: request.baseSha,
      durationMs: this.#now() - startedAtMs,
    });
  }

  async #publishFailureNotice(
    delivery: PendingIssueDelivery,
    error: unknown,
    admissionBatchId: string,
  ): Promise<void> {
    const reasonCode = runFailureReasonCode(error);
    const rejectedEntry = runFailureRejectedEntry(error);
    const statusRunId =
      reasonCode === "specification_authority_stale"
        ? `request-${delivery.id}`
        : `live-triage-${delivery.id}`;
    const coordinates = webhookRepositoryCoordinates(delivery.payload);
    if (coordinates === null) {
      this.#repository.failOpenAdmissionBatch({
        batchId: admissionBatchId,
        eventId: `${admissionBatchId}:workflow-failed`,
        reasonCode,
        atMs: this.#now(),
      });
      return;
    }
    const expectedAuthority = this.#failureAuthority.get(delivery.id);
    const publicationId = await this.#statusPublisher.publishFailure({
      installationId: delivery.installationId,
      repositoryId: delivery.repositoryId,
      repositoryOwner: coordinates.owner,
      repositoryName: coordinates.name,
      subjectType: "issue",
      subjectNumber: delivery.subjectNumber,
      identity:
        delivery.eventName === "issue_comment"
          ? { kind: "command", deliveryId: delivery.id }
          : { kind: "subject" },
      runId: statusRunId,
      reasonCode,
      ...(rejectedEntry === undefined ? {} : { rejectedEntry }),
      plan: (status) =>
        this.#repository.failAdmissionBatchAndPlanRunStatusComment({
          batch: {
            batchId: admissionBatchId,
            eventId: `${admissionBatchId}:workflow-failed`,
            reasonCode: status.failureReason,
            atMs: status.atMs,
          },
          status,
        }),
      ...(expectedAuthority === undefined ? {} : { expectedAuthority }),
    });
    this.#onStatusPublication({
      deliveryId: delivery.id,
      runId: statusRunId,
      repositoryId: delivery.repositoryId,
      subjectNumber: delivery.subjectNumber,
      state: publicationId === null ? "publish_failed" : "active",
      publicationId,
      reasonCode,
    });
  }

  // Coalesced commands complete with a single receipt for the chosen delivery, even if it is a reply.
  #repliesOf(active: ActiveTriageIteration): ReadonlySet<string> {
    return new Set(active.commandInBatch ? [] : [active.delivery.id]);
  }

  // A pending batch command is answered by `#closeTerminalBatch`, an admitted command by the run receipt.
  #closingBatchSilence(
    delivery: PendingIssueDelivery,
    coalescedDeliveryIds: readonly string[],
  ): ReadonlySet<string> {
    const pending = new Set(
      this.#repository
        .listPendingIssueSubjectDeliveries({
          installationId: delivery.installationId,
          repositoryId: delivery.repositoryId,
          subjectNumber: delivery.subjectNumber,
        })
        .map(({ id }) => id),
    );
    const active = this.#active;
    const commandInBatch =
      active?.delivery.id === delivery.id
        ? active.commandInBatch
        : isExplicitGromCommandDelivery(delivery);
    return new Set(
      [delivery.id, ...coalescedDeliveryIds].filter(
        (id) => pending.has(id) || (id === delivery.id && !commandInBatch),
      ),
    );
  }

  // Closing is reversible and reopened restarts processing: the run is stopped without a ⚠️ failure.
  async #settleClosedIssue(
    delivery: PendingIssueDelivery,
    coalescedDeliveryIds: readonly string[],
    batchId: string,
  ): Promise<void> {
    this.#repository.terminateSubjectRuns(
      {
        installationId: delivery.installationId,
        repositoryId: delivery.repositoryId,
        subjectType: "issue",
        subjectNumber: delivery.subjectNumber,
        reason: "target_ineligible",
        atMs: this.#now(),
      },
      this.#planClosedIssueStatus(this.#closingBatchSilence(delivery, coalescedDeliveryIds)),
    );
    await this.#closeTerminalBatch({
      delivery,
      coalescedDeliveryIds,
      batchId,
      reasonCode: "issue_closed",
    });
  }

  #terminalizeFailedRun(delivery: PendingIssueDelivery, error: unknown): void {
    const runId = `live-triage-${delivery.id}`;
    const active = this.#repository.getActiveSubjectRun({
      installationId: delivery.installationId,
      repositoryId: delivery.repositoryId,
      subjectType: "issue",
      subjectNumber: delivery.subjectNumber,
      runId,
    });
    const observation = this.#failureAuthority.get(delivery.id);
    if (
      active === null ||
      active.state === "completed" ||
      active.state === "publishing" ||
      observation === undefined
    )
      return;
    const code = runFailureReasonCode(error);
    const reasonCode =
      code === "invalid_output" || code === "invalid_model_output"
        ? "invalid_model_output"
        : code === "provider_unavailable"
          ? "provider_unavailable"
          : "internal_error";
    this.#repository.transitionRun({
      eventId: `${runId}:workflow-failed`,
      runId,
      expectedState: active.state,
      expectedVersion: active.stateVersion,
      to: "failed",
      reasonCode,
      observation,
      atMs: this.#now(),
    });
  }

  #recordPhase(
    delivery: PendingIssueDelivery,
    batchId: string,
    runId: string,
    phase: "context" | "validation" | "publication",
    durationMs: number,
    linkRun: boolean,
  ): void {
    this.#repository.recordAdmissionEvent({
      id: `${runId}:phase:${phase}`,
      batchId,
      deliveryId: delivery.id,
      ...(linkRun ? { runId } : {}),
      installationId: delivery.installationId,
      repositoryId: delivery.repositoryId,
      workflow: "issue_triage",
      subjectType: "issue",
      subjectNumber: delivery.subjectNumber,
      event: "phase.completed",
      action: "measured",
      phase,
      durationMs,
      occurredAtMs: this.#now(),
    });
    this.#onPhase({
      deliveryId: delivery.id,
      runId,
      repositoryId: delivery.repositoryId,
      subjectNumber: delivery.subjectNumber,
      phase,
      durationMs,
    });
  }
}
