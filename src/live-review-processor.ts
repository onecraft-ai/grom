import { rmSync } from "node:fs";
import { extractAdmissionMetadata, matchAutomaticAdmissionFilter } from "./admission-filters.js";
import { changedReviewComments, reviewDiscussionDigest } from "./review-reconsideration.js";
import {
  selectOldestSubjectDelivery,
  settleAdmissionBatch,
} from "./durable-admission-scheduler.js";
import {
  digestJson,
  type EngineAdapter,
  EngineExecutionError,
  engineAdapterProtocolVersion,
  type ReviewEngineRequest,
  reviewContractVersion,
  reviewSchemaId,
} from "./engines/contract.js";
import { registerEngineRoutingPolicy } from "./engines/provider-routing-engine.js";
import type { GitReviewSourceFactory } from "./git-review-source.js";
import {
  acknowledgeGitHubWork,
  acknowledgementTargetForDelivery,
} from "./github-acknowledgement.js";
import {
  GitHubPublicationAuthority,
  GitHubRestError,
  type GitHubReviewContextApi,
  LiveGitHubPublicationTransport,
  type ObservedGitHubPullRequest,
  observeGitHubPullRequest,
  policyBaseSha,
} from "./github-publication.js";
import {
  readSourcesAdvisory,
  resolveGitHubRepositoryConfig,
  resolveRepositoryEnvironment,
} from "./github-repository-snapshot.js";
import type { ConversationSelectionCounts } from "./github-review-context.js";
import {
  addSourcesAdvisoryToGitHubReviewContext,
  buildGitHubReviewContext,
  enrichGitHubReviewContext,
  withGitHubReviewPriorFindings,
  enrichGitHubReviewConversation,
  loadHumanReviewDiscussion,
  GitHubReviewContextError,
  type ClosedFindingThreadOutcome,
  ReviewThreadResolveError,
  resolveClosedFindingThreads,
} from "./github-review-context.js";
import { refreshReviewFeedback } from "./github-review-feedback.js";
import {
  codedError,
  GitHubRunStatusCommentPublisher,
  reportAcceptedWorkflowFailure,
  runFailureReasonCode,
  runFailureRejectedEntry,
  webhookRepositoryCoordinates,
} from "./github-run-status-comment.js";
import type { GromConfig } from "./grom-config.js";
import { defaultGromConfig, resolveGromConfig, resolveOutputLanguage } from "./grom-config.js";
import { type ModelConcurrencyGate, modelSlotScope } from "./model-concurrency.js";
import { TrustedPublicationWorker } from "./publication.js";
import { narrowQuotaLimit, registerEngineQuotaPolicy } from "./quota-aware-engine.js";
import { executeReviewDelivery } from "./review-delivery.js";
import { createReviewPolicy } from "./review-policy.js";
import { hasMaterialContextGap } from "./review-validation.js";
import { type RunState, terminalRunStates } from "./state-machines.js";
/** Selection needs the diff itself: changed_files only holds the path, status, and line counts. */
import type {
  CoordinatorRepository,
  InterruptedRunRecovery,
  PendingReviewDelivery,
  PublicationAuthorityObservation,
  RunStateSnapshot,
} from "./storage/repository.js";

// Run identity and canonical-review reuse key on base, head, merge base, policy, and configuration.
// An ordinary pull request's base pins its policy revision, but a stacked layer's trunk merge base
// can move while all three revisions stay put, so the configuration hash binds it as well.
function reviewPolicyFor(configurationDigest: string, observed: ObservedGitHubPullRequest) {
  return createReviewPolicy(
    observed.stackLayer === undefined
      ? configurationDigest
      : digestJson({
          configuration_digest: configurationDigest,
          policy_base_sha: observed.stackLayer.policyBaseSha,
        }),
  );
}

interface LiveReviewProcessorOptions {
  readonly repository: CoordinatorRepository;
  readonly api: GitHubReviewContextApi;
  // Resolving threads requires contents: write, which the regular token lacks.
  readonly threadResolveApi: GitHubReviewContextApi;
  readonly appSlug: string;
  readonly engine: EngineAdapter;
  readonly gitReviewSourceFactory: GitReviewSourceFactory;
  readonly knownSecrets?: readonly string[];
  readonly onError?: (error: unknown) => void;
  readonly onCompleted?: (result: {
    readonly runId: string;
    readonly invocationId: string;
    readonly responseDigest: string;
    readonly weightedTokens: number;
    readonly toolCalls: number;
    readonly verdict: string;
  }) => void;
  readonly onTerminal?: (result: {
    readonly deliveryId: string;
    readonly runId: string;
    readonly invocationId: string;
    readonly weightedTokens: number;
    readonly toolCalls: number;
    readonly verdict: string;
    readonly repositoryId: string;
    readonly subjectNumber: number;
    readonly headSha: string;
    readonly durationMs: number;
  }) => void;
  readonly onAcknowledgementError?: (error: unknown) => void;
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
  readonly onStarted?: (result: {
    readonly deliveryId: string;
    readonly runId: string;
    readonly repositoryId: string;
    readonly subjectNumber: number;
    readonly headSha: string;
  }) => void;
  readonly onPhase?: (result: {
    readonly deliveryId: string;
    readonly runId: string;
    readonly repositoryId: string;
    readonly subjectNumber: number;
    readonly phase: "context" | "validation" | "publication";
    readonly durationMs: number;
  }) => void;
  readonly onFeedback?: (result: {
    readonly deliveryId: string;
    readonly runId: string;
    readonly repositoryId: string;
    readonly subjectNumber: number;
    readonly itemCount: number;
  }) => void;
  readonly onConversationSelection?: (
    result: {
      readonly deliveryId: string;
      readonly runId: string;
      readonly repositoryId: string;
      readonly subjectNumber: number;
    } & ConversationSelectionCounts,
  ) => void;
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
  readonly subjectReservations?: Set<string>;
  readonly reportedTerminals?: Set<string>;
  readonly onAdmission?: (result: {
    readonly event:
      | "admission.queued"
      | "batch.opened"
      | "batch.extended"
      | "batch.selected"
      | "manual.flush_pending"
      | "manual.joined_active"
      | "authority.checked";
    readonly delivery: PendingReviewDelivery;
    readonly batchId?: string;
    readonly batchSize?: number;
    readonly triggerKind?: "automatic" | "manual";
    readonly debounceMs?: number;
    readonly queueWaitMs?: number;
    readonly runId?: string;
    readonly reasonCode?: string;
    readonly exactHead?: string;
    readonly phase?: string;
  }) => void;
}

export function reserveOldestReviewSubject<
  T extends Pick<
    PendingReviewDelivery,
    "installationId" | "repositoryId" | "subjectNumber" | "receivedAtMs"
  >,
>(
  pending: readonly T[],
  reservations: Set<string>,
): { readonly delivery: T; readonly key: string } | undefined {
  const keyFor = (delivery: T) =>
    `${delivery.installationId}:${delivery.repositoryId}:${String(delivery.subjectNumber)}`;
  const delivery = selectOldestSubjectDelivery(
    pending.filter((candidate) => !reservations.has(keyFor(candidate))),
  );
  if (delivery === undefined) return undefined;
  const key = keyFor(delivery);
  reservations.add(key);
  return { delivery, key };
}

export function selectReviewBatchDelivery(
  subject: readonly PendingReviewDelivery[],
): PendingReviewDelivery {
  const latest = (deliveries: readonly PendingReviewDelivery[]) =>
    deliveries.reduce<PendingReviewDelivery | undefined>(
      (selected, candidate) =>
        selected === undefined || candidate.receivedAtMs > selected.receivedAtMs
          ? candidate
          : selected,
      undefined,
    );
  const selected =
    latest(
      subject.filter(({ action }) => action === "closed" || action === "converted_to_draft"),
    ) ??
    latest(subject.filter(({ eventName }) => eventName === "issue_comment")) ??
    latest(
      subject.filter(({ action }) =>
        ["opened", "reopened", "ready_for_review", "synchronize"].includes(action),
      ),
    ) ??
    latest(subject);
  if (selected === undefined)
    throw codedError("review_batch_empty", "review delivery batch is empty");
  return selected;
}

function pullRequestHeadSha(payload: Record<string, unknown>): string | undefined {
  const pullRequest = payload.pull_request;
  if (pullRequest === null || typeof pullRequest !== "object" || Array.isArray(pullRequest)) {
    return undefined;
  }
  const head = (pullRequest as Record<string, unknown>).head;
  if (head === null || typeof head !== "object" || Array.isArray(head)) return undefined;
  const sha = (head as Record<string, unknown>).sha;
  return typeof sha === "string" && sha.length > 0 ? sha : undefined;
}

interface ActiveReviewIteration {
  readonly key: string;
  readonly controller: AbortController;
  readonly delivery: PendingReviewDelivery;
  readonly batchId: string;
  readonly deliveryIds: ReadonlySet<string>;
  inheritedRunId: string | undefined;
  reviewIssueNumbers: readonly number[];
}

export class LiveReviewProcessor {
  readonly #repository: CoordinatorRepository;
  readonly #api: GitHubReviewContextApi;
  readonly #threadResolveApi: GitHubReviewContextApi;
  readonly #appSlug: string;
  readonly #transport: LiveGitHubPublicationTransport;
  readonly #engine: EngineAdapter;
  readonly #gitReviewSourceFactory: GitReviewSourceFactory;
  readonly #knownSecrets: readonly string[];
  readonly #onError: (error: unknown) => void;
  readonly #onCompleted: NonNullable<LiveReviewProcessorOptions["onCompleted"]>;
  readonly #onStarted: NonNullable<LiveReviewProcessorOptions["onStarted"]>;
  readonly #onTerminal: NonNullable<LiveReviewProcessorOptions["onTerminal"]>;
  readonly #onAcknowledgementError: (error: unknown) => void;
  readonly #onFailed: NonNullable<LiveReviewProcessorOptions["onFailed"]>;
  readonly #onUnreportedTerminal: NonNullable<LiveReviewProcessorOptions["onUnreportedTerminal"]>;
  readonly #debounceMs: number;
  readonly #maxDebounceMs: number;
  readonly #manualSettleMs: number;
  readonly #instanceConfig: Partial<GromConfig> | undefined;
  readonly #modelConcurrencyGate: ModelConcurrencyGate | undefined;
  readonly #subjectReservations: Set<string>;
  readonly #onAdmission: NonNullable<LiveReviewProcessorOptions["onAdmission"]>;
  readonly #onPhase: NonNullable<LiveReviewProcessorOptions["onPhase"]>;
  readonly #onFeedback: NonNullable<LiveReviewProcessorOptions["onFeedback"]>;
  readonly #onConversationSelection: NonNullable<
    LiveReviewProcessorOptions["onConversationSelection"]
  >;
  readonly #onStatusPublication: NonNullable<LiveReviewProcessorOptions["onStatusPublication"]>;
  readonly #statusPublisher: GitHubRunStatusCommentPublisher;
  readonly #planStatus = (run: InterruptedRunRecovery, atMs: number) =>
    this.#statusPublisher.planTerminalStatus(run, atMs);
  #running: Promise<void> | undefined;
  #active: ActiveReviewIteration | undefined;
  readonly #reportedTerminals: Set<string>;
  #rerunRequested = false;
  readonly #joiningDeliveryIds = new Set<string>();
  readonly #joining = new Set<Promise<void>>();
  readonly #failureAuthority = new Map<string, PublicationAuthorityObservation>();
  #wakeDebounce: (() => void) | undefined;
  #lastTimestamp = 0;

  constructor(options: LiveReviewProcessorOptions) {
    this.#repository = options.repository;
    this.#api = options.api;
    this.#threadResolveApi = options.threadResolveApi;
    this.#appSlug = options.appSlug;
    this.#transport = new LiveGitHubPublicationTransport({
      api: options.api,
      appSlug: options.appSlug,
    });
    this.#statusPublisher = new GitHubRunStatusCommentPublisher({
      api: options.api,
      repository: options.repository,
      appSlug: options.appSlug,
      now: this.#now,
      failureCheckConclusion: resolveGromConfig(options.instanceConfig, undefined).config.review
        .failureCheckConclusion,
    });
    this.#engine = options.engine;
    this.#gitReviewSourceFactory = options.gitReviewSourceFactory;
    this.#knownSecrets = [...(options.knownSecrets ?? [])];
    this.#onError =
      options.onError ?? ((error: unknown) => console.error("Live review failed", error));
    this.#onCompleted =
      options.onCompleted ??
      ((result) => console.log("Live review completed", JSON.stringify(result)));
    this.#onStarted = options.onStarted ?? (() => undefined);
    this.#onTerminal = options.onTerminal ?? (() => undefined);
    this.#onAcknowledgementError =
      options.onAcknowledgementError ??
      ((error) => console.warn("GROM acknowledgement failed", String(error)));
    this.#onFailed = options.onFailed ?? (() => undefined);
    this.#onUnreportedTerminal = options.onUnreportedTerminal ?? (() => undefined);
    this.#debounceMs = options.debounceMs ?? 0;
    this.#maxDebounceMs = options.maxDebounceMs ?? 120_000;
    this.#manualSettleMs = options.manualSettleMs ?? 2_000;
    this.#instanceConfig = options.instanceConfig;
    this.#modelConcurrencyGate = options.modelConcurrencyGate;
    this.#subjectReservations = options.subjectReservations ?? new Set<string>();
    // The mark is shared across the pool: one subject moves between processors, and a run reported
    // by one of them must not get a second record from another.
    this.#reportedTerminals = options.reportedTerminals ?? new Set<string>();
    this.#onAdmission = options.onAdmission ?? (() => undefined);
    this.#onPhase = options.onPhase ?? (() => undefined);
    this.#onFeedback = options.onFeedback ?? (() => undefined);
    this.#onConversationSelection = options.onConversationSelection ?? (() => undefined);
    this.#onStatusPublication = options.onStatusPublication ?? (() => undefined);
  }

  #now = (): number => {
    this.#lastTimestamp = Math.max(Date.now(), this.#lastTimestamp + 1);
    return this.#lastTimestamp;
  };

  processPending(): Promise<void> {
    if (this.#running !== undefined && this.#active === undefined) this.#wakeDebounce?.();
    if (this.#running !== undefined && this.#active !== undefined) {
      const active = this.#active;
      const pending = this.#repository
        .listPendingReviewSubjectDeliveries({
          installationId: active.delivery.installationId,
          repositoryId: active.delivery.repositoryId,
          subjectNumber: active.delivery.subjectNumber,
        })
        // Until `admitSubjectBatch` (which runs after clone and context) the batch's deliveries stay
        // `pending` and there is no `runs` row: without excluding the batch, a webhook would cancel
        // the run using that run's own delivery.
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
            void joining.finally(() => {
              this.#joining.delete(joining);
              if (this.#running === undefined && this.#rerunRequested) {
                this.#rerunRequested = false;
                void this.processPending().catch(this.#onError);
              }
            });
          }
          return this.#running;
        }
        if (pending.action === "converted_to_draft") {
          this.#rerunRequested = true;
          return this.#running;
        }
        // Editing the body or metadata does not change the revision: the ongoing run finishes,
        // and the delivery is handled by the next pass. Only a new head supersedes.
        const activeRun = this.#repository.getActiveSubjectRun({
          installationId: active.delivery.installationId,
          repositoryId: active.delivery.repositoryId,
          subjectType: "pull_request",
          subjectNumber: active.delivery.subjectNumber,
          runId: `live-review-${active.delivery.id}`,
        });
        const pendingHead = pullRequestHeadSha(pending.payload);
        if (
          activeRun !== null &&
          pendingHead !== undefined &&
          pendingHead === activeRun.headSha &&
          pending.action !== "closed"
        ) {
          this.#rerunRequested = true;
          return this.#running;
        }
        const publicationInFlight = this.#repository.hasLeasedSubjectPublication({
          installationId: active.delivery.installationId,
          repositoryId: active.delivery.repositoryId,
          subjectType: "pull_request",
          subjectNumber: active.delivery.subjectNumber,
        });
        const terminated = this.#repository.terminateSubjectRuns(
          {
            installationId: active.delivery.installationId,
            repositoryId: active.delivery.repositoryId,
            subjectType: "pull_request",
            subjectNumber: active.delivery.subjectNumber,
            reason: pending.action === "closed" ? "target_ineligible" : "stale_head",
            atMs: this.#now(),
          },
          this.#planStatus,
        );
        if (!publicationInFlight || terminated.length > 0) {
          active.controller.abort(
            new EngineExecutionError("superseded by a newer pull request delivery", "cancelled"),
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

  async #closeTerminalBatch(input: {
    readonly delivery: PendingReviewDelivery;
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
    const deliveries = deliveryIds.map((deliveryId) => ({
      deliveryId,
      disposition: "ignored" as const,
      reasonCode: input.reasonCode,
    }));
    const command = this.#repository
      .listPendingReviewSubjectDeliveries({
        installationId: input.delivery.installationId,
        repositoryId: input.delivery.repositoryId,
        subjectNumber: input.delivery.subjectNumber,
      })
      .filter(({ id, eventName }) => deliveryIds.includes(id) && eventName === "issue_comment")
      .reduce<PendingReviewDelivery | undefined>(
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
      subjectType: "pull_request",
      subjectNumber: command.subjectNumber,
      deliveryId: command.id,
      runId: `request-${command.id}`,
      outcome: "rejected",
      reasonCode: input.reasonCode,
      plan: (status) =>
        this.#repository.terminalizeCommandAndPlanRunStatusComment({ batch, deliveries, status }),
    });
  }

  // The report belongs to the run, not the iteration: one runId can be owned by one iteration and
  // inherited by the next, and otherwise both would write a `run.terminal` for it.
  // Resolving a thread is a reader convenience, not part of publication: a GitHub failure does not
  // undo an already delivered review and remains a journal event.
  async #resolveClosedFindingThreads(input: {
    readonly commentIds: readonly string[];
    readonly owner: string;
    readonly name: string;
    readonly delivery: PendingReviewDelivery;
    readonly runId: string;
    readonly admissionBatchId: string;
  }): Promise<void> {
    if (input.commentIds.length === 0) return;
    const record = (action: string, itemCount: number, reasonCode?: string) => {
      if (itemCount === 0) return;
      this.#repository.recordAdmissionEvent({
        id: `${input.runId}:review-thread-resolve:${reasonCode ?? action}`,
        batchId: input.admissionBatchId,
        deliveryId: input.delivery.id,
        runId: input.runId,
        installationId: input.delivery.installationId,
        repositoryId: input.delivery.repositoryId,
        workflow: "pull_request_review",
        subjectType: "pull_request",
        subjectNumber: input.delivery.subjectNumber,
        event: "review.thread_resolve",
        action,
        ...(reasonCode === undefined ? {} : { reasonCode }),
        itemCount,
        occurredAtMs: this.#now(),
      });
    };
    const report = (outcome: ClosedFindingThreadOutcome) => {
      record("resolved", outcome.resolved);
      record("skipped", outcome.alreadyResolved, "thread_already_resolved");
      record("failed", outcome.forbidden, "thread_resolve_forbidden");
      record("failed", outcome.missing, "thread_not_found");
    };
    try {
      report(
        await resolveClosedFindingThreads(this.#threadResolveApi, {
          owner: input.owner,
          name: input.name,
          number: input.delivery.subjectNumber,
          appSlug: this.#appSlug,
          commentIds: input.commentIds,
        }),
      );
    } catch (error) {
      if (error instanceof ReviewThreadResolveError) {
        report(error.outcome);
        record(
          "failed",
          error.failed,
          error.cause instanceof GitHubRestError ? "github_request_failed" : error.code,
        );
        return;
      }
      record(
        "failed",
        input.commentIds.length,
        error instanceof GitHubRestError ? "github_request_failed" : "thread_resolve_failed",
      );
    }
  }

  #markTerminalReported(deliveryId: string): void {
    this.#reportedTerminals.add(`live-review-${deliveryId}`);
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
  #reportTerminalIfSilent(active: ActiveReviewIteration, includeOwn = true): void {
    try {
      const ownRunId = `live-review-${active.delivery.id}`;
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

  async #reportCancelledWithoutReplacement(active: ActiveReviewIteration): Promise<void> {
    const delivery = active.delivery;
    const error = codedError(
      "target_ineligible",
      "the review run was cancelled because its target became ineligible",
    );
    // Ownership is claimed before publication: the reconciliation in `finally` may fire before the
    // cancellation report reaches the journal. A report that arrives after its iteration ended finds
    // ownership already released and does not write a second `run.terminal` for the same run.
    const runId = `live-review-${delivery.id}`;
    const owned = !this.#reportedTerminals.has(runId);
    this.#markTerminalReported(delivery.id);
    let reportedTerminal = false;
    await reportAcceptedWorkflowFailure({
      error,
      publish: () => this.#publishFailureNotice(delivery, error, active.batchId),
      notifyFailure: () => {
        const runState = owned ? this.#repository.getRunState(`live-review-${delivery.id}`) : null;
        reportedTerminal = runState !== null && terminalRunStates.has(runState.state);
        this.#onFailed({
          deliveryId: delivery.id,
          runId: `live-review-${delivery.id}`,
          repositoryId: delivery.repositoryId,
          subjectNumber: delivery.subjectNumber,
          error,
          runState,
        });
      },
      notifyPublicationFailure: () =>
        this.#onStatusPublication({
          deliveryId: delivery.id,
          runId: `live-review-${delivery.id}`,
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
      const pending = this.#repository.listPendingReviewDeliveries(1000, "oldest");
      const reservation = reserveOldestReviewSubject(pending, this.#subjectReservations);
      if (reservation === undefined) return;
      const first = reservation.delivery;
      try {
        // The interval until a processor claims the subject is not visible anywhere else. It is inside
        // `try` because only its `finally` releases the subject reservation.
        this.#onAdmission({
          event: "admission.queued",
          delivery: first,
          queueWaitMs: Math.max(0, this.#now() - first.receivedAtMs),
        });
        const settled = await settleAdmissionBatch({
          repository: this.#repository,
          workflow: "pull_request_review",
          listSubject: () =>
            this.#repository.listPendingReviewSubjectDeliveries({
              installationId: first.installationId,
              repositoryId: first.repositoryId,
              subjectNumber: first.subjectNumber,
            }),
          select: selectReviewBatchDelivery,
          isTerminal: ({ action }) => action === "closed" || action === "converted_to_draft",
          debounceMs: this.#debounceMs,
          maxDebounceMs: this.#maxDebounceMs,
          manualSettleMs: this.#manualSettleMs,
          now: this.#now,
          wait: (waitMs) => this.#waitForDebounce(waitMs),
          onBatch: (delivery, batch) => {
            this.#onAdmission({
              event: batch.operation === "opened" ? "batch.opened" : "batch.extended",
              delivery,
              batchId: batch.id,
              batchSize: batch.size,
              triggerKind: batch.triggerKind,
              debounceMs: Math.max(0, batch.quietDeadlineAtMs - batch.latestReceiptAtMs),
            });
            if (batch.triggerKind === "manual") {
              this.#onAdmission({
                event: "manual.flush_pending",
                delivery,
                batchId: batch.id,
                batchSize: batch.size,
                triggerKind: "manual",
                debounceMs: Math.max(0, batch.quietDeadlineAtMs - batch.latestReceiptAtMs),
              });
            }
          },
        });
        const { subject, delivery, batch } = settled;
        this.#onAdmission({
          event: "batch.selected",
          delivery,
          batchId: batch.id,
          batchSize: batch.size,
          triggerKind: batch.triggerKind,
        });
        const controller = new AbortController();
        const inherited = this.#repository.getActiveSubjectRun({
          installationId: delivery.installationId,
          repositoryId: delivery.repositoryId,
          subjectType: "pull_request",
          subjectNumber: delivery.subjectNumber,
        });
        const active = {
          key: this.#subjectKey(delivery),
          controller,
          delivery,
          batchId: batch.id,
          deliveryIds: new Set(subject.map(({ id }) => id)),
          inheritedRunId:
            inherited === null ||
            terminalRunStates.has(inherited.state) ||
            inherited.runId === `live-review-${delivery.id}`
              ? undefined
              : inherited.runId,
          reviewIssueNumbers: [] as readonly number[],
        };
        this.#active = active;
        let failurePathReported = false;
        try {
          await this.#process(
            delivery,
            subject.filter(({ id }) => id !== delivery.id).map(({ id }) => id),
            batch.id,
            controller.signal,
          );
        } catch (error) {
          if (!controller.signal.aborted) {
            const failure = {
              deliveryId: delivery.id,
              runId: `live-review-${delivery.id}`,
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
          return;
        } finally {
          // After the failure report, state is re-read only if the run has been superseded in the
          // meantime: supersession raises abort, and the read order is pinned by a regression test.
          this.#reportTerminalIfSilent(active, !failurePathReported || controller.signal.aborted);
          this.#failureAuthority.delete(delivery.id);
          if (this.#active?.controller === controller) this.#active = undefined;
        }
      } finally {
        this.#subjectReservations.delete(reservation.key);
      }
    }
  }

  async #recoverPendingPublications(): Promise<void> {
    const authority = new GitHubPublicationAuthority({ api: this.#api });
    const worker = new TrustedPublicationWorker(this.#repository, authority, this.#transport, {
      leaseOwner: "live-review-recovery",
      leaseDurationMs: 60_000,
      workflow: "pull_request_review",
      now: this.#now,
    });
    let recovered = 0;
    while (recovered < 100) {
      const atMs = this.#now();
      if (await worker.publishNext(atMs)) {
        recovered += 1;
        continue;
      }
      const wakeAtMs = this.#repository.getNextPublicationOutboxWakeAt({
        workflow: "pull_request_review",
        afterMs: atMs,
      });
      if (wakeAtMs === null) return;
      await new Promise((resolve) =>
        setTimeout(resolve, Math.max(1, Math.min(100, wakeAtMs - this.#now()))),
      );
    }
    throw codedError(
      "review_recovery_limit_exceeded",
      "review publication recovery limit exceeded",
    );
  }

  #subjectKey(delivery: PendingReviewDelivery): string {
    return `${delivery.installationId}:${delivery.repositoryId}:${String(delivery.subjectNumber)}`;
  }

  async #joinManualOrSupersede(
    pending: PendingReviewDelivery,
    active: ActiveReviewIteration,
  ): Promise<void> {
    try {
      const settleDeadline = Date.now() + this.#manualSettleMs;
      let activeRun = this.#repository.getActiveSubjectRun({
        installationId: pending.installationId,
        repositoryId: pending.repositoryId,
        subjectType: "pull_request",
        subjectNumber: pending.subjectNumber,
        runId: `live-review-${active.delivery.id}`,
      });
      while (
        activeRun === null &&
        Date.now() < settleDeadline &&
        !active.controller.signal.aborted
      ) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        activeRun = this.#repository.getActiveSubjectRun({
          installationId: pending.installationId,
          repositoryId: pending.repositoryId,
          subjectType: "pull_request",
          subjectNumber: pending.subjectNumber,
          runId: `live-review-${active.delivery.id}`,
        });
      }
      if (activeRun === null) {
        this.#rerunRequested = true;
        return;
      }
      const observed = await observeGitHubPullRequest(this.#api, {
        installationId: pending.installationId,
        repositoryId: pending.repositoryId,
        subjectNumber: pending.subjectNumber,
        policyHash: activeRun.policyHash,
        configurationHash: activeRun.configurationHash,
      });
      if (
        observed.observation.targetEligible &&
        observed.observation.baseSha === activeRun.baseSha &&
        observed.observation.headSha === activeRun.headSha &&
        // The digest also carries a stacked layer's policy revision, which base and head miss.
        (observed.stackLayer === undefined ||
          observed.observation.targetRevisionDigest === activeRun.targetRevisionDigest)
      ) {
        const consumed = this.#repository.getReviewDiscussion(activeRun.runId);
        if (
          consumed !== null &&
          changedReviewComments(
            await loadHumanReviewDiscussion(
              this.#api,
              observed,
              consumed.map(({ locator }) => locator),
              active.reviewIssueNumbers,
            ),
            consumed,
          ).length > 0
        ) {
          this.#rerunRequested = true;
          return;
        }
        await this.#statusPublisher.publishTerminal({
          installationId: pending.installationId,
          repositoryId: pending.repositoryId,
          repositoryOwner: observed.repository.owner,
          repositoryName: observed.repository.name,
          subjectType: "pull_request",
          subjectNumber: pending.subjectNumber,
          deliveryId: pending.id,
          runId: `request-${pending.id}`,
          outcome: "superseded",
          reasonCode: "joined_active_run",
          successorRunId: activeRun.runId,
          expectedAuthority: observed.observation,
          plan: (status) =>
            this.#repository.joinManualDeliveryAndPlanRunStatusComment({
              join: {
                deliveryId: pending.id,
                runId: activeRun.runId,
                eventId: `manual-joined:${pending.id}`,
                atMs: this.#now(),
              },
              status,
            }),
        });
        this.#onAdmission({
          event: "manual.joined_active",
          delivery: pending,
          runId: activeRun.runId,
        });
        return;
      }
      this.#repository.terminateSubjectRuns(
        {
          installationId: pending.installationId,
          repositoryId: pending.repositoryId,
          subjectType: "pull_request",
          subjectNumber: pending.subjectNumber,
          reason: observed.observation.targetEligible ? "stale_head" : "target_ineligible",
          atMs: this.#now(),
        },
        this.#planStatus,
      );
      active.controller.abort(
        new EngineExecutionError(
          "manual command observed a newer pull request revision",
          "cancelled",
        ),
      );
      this.#rerunRequested = observed.observation.targetEligible;
      if (!observed.observation.targetEligible) {
        await this.#reportCancelledWithoutReplacement(active);
      }
      this.#reportTerminalIfSilent(active);
    } catch (error) {
      this.#rerunRequested = true;
      this.#onError(error);
    }
  }

  async #process(
    delivery: PendingReviewDelivery,
    coalescedDeliveryIds: readonly string[],
    admissionBatchId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const merged =
      delivery.payload.pull_request !== null &&
      !Array.isArray(delivery.payload.pull_request) &&
      typeof delivery.payload.pull_request === "object" &&
      (delivery.payload.pull_request as Record<string, unknown>).merged === true;
    if (delivery.action === "converted_to_draft" || (delivery.action === "closed" && !merged)) {
      // Draft and close are reversible: a newer event in the same batch may have undone them.
      const policy = createReviewPolicy(digestJson({ default: "review-policy.v1" }));
      const current = await observeGitHubPullRequest(this.#api, {
        installationId: delivery.installationId,
        repositoryId: delivery.repositoryId,
        subjectNumber: delivery.subjectNumber,
        policyHash: policy.policyHash,
        configurationHash: policy.configurationHash,
      });
      if (current.admissionEligible) {
        return await this.#process(
          {
            ...delivery,
            action: delivery.action === "closed" ? "reopened" : "ready_for_review",
          },
          coalescedDeliveryIds,
          admissionBatchId,
          signal,
        );
      }
    }
    if (delivery.action === "closed" || delivery.action === "converted_to_draft") {
      const pullRequest =
        delivery.payload.pull_request !== null &&
        !Array.isArray(delivery.payload.pull_request) &&
        typeof delivery.payload.pull_request === "object"
          ? (delivery.payload.pull_request as Record<string, unknown>)
          : {};
      const reasonCode =
        delivery.action === "converted_to_draft"
          ? "pr_draft"
          : pullRequest.merged === true
            ? "pr_merged"
            : "pr_closed";
      this.#repository.terminateSubjectRuns(
        {
          installationId: delivery.installationId,
          repositoryId: delivery.repositoryId,
          subjectType: "pull_request",
          subjectNumber: delivery.subjectNumber,
          reason: "target_ineligible",
          atMs: this.#now(),
        },
        this.#planStatus,
      );
      await this.#closeTerminalBatch({
        delivery,
        coalescedDeliveryIds,
        batchId: admissionBatchId,
        reasonCode,
      });
      return;
    }
    if (delivery.action === "edited") {
      const changes =
        delivery.payload.changes !== null &&
        !Array.isArray(delivery.payload.changes) &&
        typeof delivery.payload.changes === "object"
          ? Object.keys(delivery.payload.changes as Record<string, unknown>)
          : [];
      const reviewTitleEdits = resolveGromConfig(this.#instanceConfig, undefined).config.admission
        .reviewTitleEdits;
      if (changes.length > 0 && changes.every((key) => key === "title") && !reviewTitleEdits) {
        this.#repository.terminalizeAdmissionBatch({
          batchId: admissionBatchId,
          eventId: `${admissionBatchId}:title-edit-ignored`,
          reasonCode: "title_edit_disabled",
          atMs: this.#now(),
        });
        for (const deliveryId of [...coalescedDeliveryIds, delivery.id]) {
          this.#repository.decideDelivery({
            deliveryId,
            disposition: "ignored",
            reasonCode: "title_edit_disabled",
          });
        }
        return;
      }
    }
    const policy = createReviewPolicy(digestJson({ default: "review-policy.v1" }));
    const observed = await observeGitHubPullRequest(this.#api, {
      installationId: delivery.installationId,
      repositoryId: delivery.repositoryId,
      subjectNumber: delivery.subjectNumber,
      policyHash: policy.policyHash,
      configurationHash: policy.configurationHash,
    });
    this.#failureAuthority.set(delivery.id, observed.observation);
    if (!observed.admissionEligible) {
      const reasonCode = observed.observation.targetEligible ? "pr_draft" : "target_ineligible";
      const batch = {
        batchId: admissionBatchId,
        eventId: `${admissionBatchId}:ineligible`,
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
          subjectType: "pull_request",
          subjectNumber: delivery.subjectNumber,
          deliveryId: delivery.id,
          runId: `request-${delivery.id}`,
          outcome: "rejected",
          reasonCode,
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
    if (this.#instanceConfig !== undefined) {
      const config = await resolveGitHubRepositoryConfig({
        api: this.#api,
        owner: observed.repository.owner,
        name: observed.repository.name,
        baseSha: policyBaseSha(observed),
        instanceConfig: this.#instanceConfig,
      });
      if (!config.review.enabled) {
        await this.#closeTerminalBatch({
          delivery,
          coalescedDeliveryIds,
          batchId: admissionBatchId,
          reasonCode: "review_disabled",
        });
        return;
      }
    }
    await this.#processEngineDelivery(
      delivery,
      observed,
      policy,
      coalescedDeliveryIds,
      admissionBatchId,
      signal,
    );
  }

  async #processEngineDelivery(
    delivery: PendingReviewDelivery,
    observed: Awaited<ReturnType<typeof observeGitHubPullRequest>>,
    initialPolicy: ReturnType<typeof createReviewPolicy>,
    coalescedDeliveryIds: readonly string[],
    admissionBatchId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const engine = this.#engine;
    const sourceFactory = this.#gitReviewSourceFactory;
    const runId = `live-review-${delivery.id}`;
    const contextStartedAtMs = this.#now();
    const priorSubject = this.#repository.listPriorSubjectFindings({
      installationId: delivery.installationId,
      repositoryId: delivery.repositoryId,
      subjectNumber: delivery.subjectNumber,
      excludingRunId: runId,
    });
    // A third fetch costs memory and time, so only an instance with the delta enabled and a
    // subject that already has a published run requests it.
    const priorHeadSha = resolveGromConfig(this.#instanceConfig, undefined).config.review.sections
      .delta
      ? priorSubject.priorHeadSha
      : null;
    const source = await sourceFactory({
      owner: observed.repository.owner,
      name: observed.repository.name,
      pullRequestNumber: delivery.subjectNumber,
      baseRef: observed.baseRef,
      baseSha: observed.observation.baseSha,
      headSha: observed.observation.headSha,
      ...(observed.stackLayer === undefined
        ? {}
        : { policyBaseSha: observed.stackLayer.policyBaseSha }),
      ...(priorHeadSha === null ? {} : { priorHeadSha }),
      knownSecrets: this.#knownSecrets,
      signal,
    });
    try {
      if (
        source.baseSha !== observed.observation.baseSha ||
        source.headSha !== observed.observation.headSha ||
        source.mergeBaseSha !== observed.observation.mergeBaseSha ||
        source.policySnapshot.baseSha !== policyBaseSha(observed)
      ) {
        throw codedError("stale_head", "Git review source disagrees with GitHub authority");
      }
      const basePolicy =
        observed.stackLayer === undefined
          ? initialPolicy
          : reviewPolicyFor(initialPolicy.configurationHash, observed);
      let context: Awaited<ReturnType<typeof buildGitHubReviewContext>>;
      try {
        context = await buildGitHubReviewContext({
          api: this.#api,
          observed,
          runId,
          policy: basePolicy,
          retrievedAtMs: this.#now(),
          revision: {
            mergeBaseSha: source.mergeBaseSha,
            inventory: source.diff.inventory,
            inventoryDigest: source.diff.inventoryDigest,
            diffDigest: source.diff.digest,
            diffBytes: source.diff.byteLength,
            anchorRanges: source.diff.anchorRanges,
            snapshotFiles: source.snapshotFiles,
          },
        });
      } catch (error) {
        if (error instanceof GitHubReviewContextError) {
          await this.#publishFailureNotice(delivery, error, admissionBatchId);
          return;
        }
        throw error;
      }
      if (this.#instanceConfig === undefined) {
        const sourcesAdvisory = await readSourcesAdvisory(source.policySnapshot);
        if (sourcesAdvisory !== undefined) {
          context = addSourcesAdvisoryToGitHubReviewContext(context, sourcesAdvisory);
        }
      }
      let policy = basePolicy;
      let effectiveObserved: ObservedGitHubPullRequest =
        basePolicy === initialPolicy
          ? observed
          : {
              ...observed,
              observation: {
                ...observed.observation,
                policyHash: basePolicy.policyHash,
                configurationHash: basePolicy.configurationHash,
              },
            };
      let presentation: Parameters<typeof executeReviewDelivery>[0]["presentation"] = {
        language: resolveOutputLanguage(defaultGromConfig.output.language, context.promptContent),
        visualStyle: defaultGromConfig.output.visualStyle,
        openedDocuments: context.openedDocuments,
        changedFileBaseUrl: `https://github.com/${observed.repository.owner}/${observed.repository.name}/blob/${observed.observation.headSha}`,
        linkedIssue:
          context.linkedIssueLabel ??
          (context.mentionedIssues.length === 0
            ? null
            : context.mentionedIssues.map(({ number }) => `#${String(number)}`).join(", ")),
        ...(context.linkedIssueLabel === null && context.mentionedIssues.length > 0
          ? { linkedIssueSource: "mentioned" as const }
          : {}),
        sections: defaultGromConfig.review.sections,
      };
      let structuralConflict = false;
      let instructionContextGap = false;
      let modelConcurrencyLimit = defaultGromConfig.admission.maxConcurrentRuns;
      let repositoryConcurrencyLimit = defaultGromConfig.admission.maxConcurrentRunsPerRepository;
      let acknowledgementReaction = defaultGromConfig.output.acknowledgementReaction;
      let reviewBudgets = defaultGromConfig.review.budgets;
      let reviewPasses = defaultGromConfig.review.passes;
      let effectiveConfig = resolveGromConfig(this.#instanceConfig, undefined).config;
      let reviewInstructions: readonly {
        readonly path: string;
        readonly contentDigest: string;
        readonly content: string;
      }[] = [];
      if (this.#instanceConfig !== undefined) {
        const environment = await resolveRepositoryEnvironment({
          snapshot: source.policySnapshot,
          changedPaths: context.diff.changedFiles,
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
              policyHash: initialPolicy.policyHash,
            });
          }
          return;
        }
        const instanceOnlyConfig = resolveGromConfig(this.#instanceConfig, undefined).config;
        structuralConflict = environment.instructionManifest.structural_conflicts.length > 0;
        instructionContextGap = environment.instructionManifest.omissions.length > 0;
        modelConcurrencyLimit = instanceOnlyConfig.admission.maxConcurrentRuns;
        repositoryConcurrencyLimit = environment.config.admission.maxConcurrentRunsPerRepository;
        acknowledgementReaction = environment.config.output.acknowledgementReaction;
        reviewBudgets = environment.config.review.budgets;
        reviewPasses = environment.config.review.passes;
        effectiveConfig = environment.config;
        // The citation index is built only from instructionManifest.entries: a base-revision document
        // outside the manifest does not confirm a policy citation, even if the model read it.
        reviewInstructions = environment.instructionManifest.entries.map((entry) => ({
          path: entry.path,
          contentDigest: entry.content_digest,
          content: entry.content,
        }));
        policy = reviewPolicyFor(environment.configurationDigest, observed);
        registerEngineQuotaPolicy(engine, policy.configurationHash, {
          windowMs: environment.config.quota.unreadable.windowMs,
          instanceWindowMs: instanceOnlyConfig.quota.unreadable.windowMs,
          repositoryLimit: narrowQuotaLimit(
            environment.config.quota.unreadable.maxInvocationsPerRepository,
            environment.config.quota.unreadable.maxInvocationsPerInstance,
          ),
          instanceLimit: instanceOnlyConfig.quota.unreadable.maxInvocationsPerInstance,
        });
        registerEngineRoutingPolicy(engine, policy.configurationHash, environment.config.engine);
        effectiveObserved = {
          ...observed,
          observation: {
            ...observed.observation,
            policyHash: policy.policyHash,
            configurationHash: policy.configurationHash,
          },
        };
        this.#failureAuthority.set(delivery.id, effectiveObserved.observation);
        context = enrichGitHubReviewContext(
          context,
          environment,
          policy,
          this.#repository.getPriorSubjectState({
            installationId: delivery.installationId,
            repositoryId: delivery.repositoryId,
            subjectType: "pull_request",
            subjectNumber: delivery.subjectNumber,
          }),
        );
        presentation = {
          language: resolveOutputLanguage(
            environment.config.output.language,
            context.promptContent,
          ),
          visualStyle: environment.config.output.visualStyle,
          openedDocuments: context.openedDocuments,
          openedDocumentBaseUrl: `https://github.com/${observed.repository.owner}/${observed.repository.name}/blob/${environment.instructionManifest.base_sha}`,
          changedFileBaseUrl: `https://github.com/${observed.repository.owner}/${observed.repository.name}/blob/${observed.observation.headSha}`,
          linkedIssue:
            context.linkedIssueLabel ??
            (context.mentionedIssues.length === 0
              ? null
              : context.mentionedIssues.map(({ number }) => `#${String(number)}`).join(", ")),
          ...(context.linkedIssueLabel === null && context.mentionedIssues.length > 0
            ? { linkedIssueSource: "mentioned" as const }
            : {}),
          sections: environment.config.review.sections,
          ...(environment.templateOverrides.review === undefined
            ? {}
            : { template: environment.templateOverrides.review }),
        };
      }
      const changedPathsSincePriorHead =
        source.changedPathsSincePriorHead === null
          ? null
          : new Set(source.changedPathsSincePriorHead);
      const pointUnchanged = (path: string | null): boolean | null =>
        changedPathsSincePriorHead === null || path === null
          ? null
          : !changedPathsSincePriorHead.has(path);
      const deltaEnabled =
        effectiveConfig.review.sections.delta && priorSubject.priorHeadSha !== null;
      // An unreachable prior head suppresses the "Missed earlier" label entirely, and without a record
      // an empty block is indistinguishable from proven absence of misses.
      if (deltaEnabled && changedPathsSincePriorHead === null) {
        this.#repository.recordAdmissionEvent({
          id: `${runId}:delta:prior-head-unreachable`,
          batchId: admissionBatchId,
          deliveryId: delivery.id,
          installationId: delivery.installationId,
          repositoryId: delivery.repositoryId,
          workflow: "pull_request_review",
          subjectType: "pull_request",
          subjectNumber: delivery.subjectNumber,
          event: "delta.degraded",
          action: "skipped",
          reasonCode: "prior_head_unreachable",
          occurredAtMs: this.#now(),
        });
      }
      if (deltaEnabled) {
        context = withGitHubReviewPriorFindings(
          context,
          priorSubject.findings.map((finding) => ({
            fingerprint: finding.fingerprint,
            category: finding.category,
            title: finding.title,
            location: finding.location,
            claim: finding.claim,
            comment_url:
              finding.remoteCommentId === null
                ? null
                : `https://github.com/${observed.repository.owner}/${observed.repository.name}/pull/${String(delivery.subjectNumber)}#discussion_r${finding.remoteCommentId}`,
            point_unchanged_since_prior_head: pointUnchanged(
              finding.location.type === "diff" || finding.location.type === "file"
                ? finding.location.path
                : null,
            ),
          })),
          this.#now(),
        );
      }
      presentation = {
        ...presentation,
        iteration:
          this.#repository.countPublishedReviewRuns({
            installationId: delivery.installationId,
            repositoryId: delivery.repositoryId,
            subjectNumber: delivery.subjectNumber,
            excludingRunId: runId,
          }) + 1,
        ...(deltaEnabled
          ? {
              priorSubject: {
                installationId: delivery.installationId,
                repositoryId: delivery.repositoryId,
                subjectNumber: delivery.subjectNumber,
                subjectUrl: `https://github.com/${observed.repository.owner}/${observed.repository.name}/pull/${String(delivery.subjectNumber)}`,
                findings: priorSubject.findings,
                seenPoints: priorSubject.seenPoints,
                changedPathsSincePriorHead,
              },
            }
          : {}),
      };
      const canonicalReview = this.#repository.getCanonicalReviewForRevision({
        installationId: delivery.installationId,
        repositoryId: delivery.repositoryId,
        subjectNumber: delivery.subjectNumber,
        baseSha: effectiveObserved.observation.baseSha,
        headSha: effectiveObserved.observation.headSha,
        mergeBaseSha: effectiveObserved.observation.mergeBaseSha,
        policyHash: policy.policyHash,
        configurationHash: policy.configurationHash,
      });
      if (canonicalReview === null || delivery.eventName === "issue_comment") {
        const feedback = effectiveConfig.review.feedback.includePriorThreads
          ? await refreshReviewFeedback({
              api: this.#api,
              repository: this.#repository,
              installationId: delivery.installationId,
              repositoryId: delivery.repositoryId,
              repositoryOwner: observed.repository.owner,
              repositoryName: observed.repository.name,
              subjectNumber: delivery.subjectNumber,
            })
          : undefined;
        if (feedback !== undefined)
          this.#onFeedback({
            deliveryId: delivery.id,
            runId,
            repositoryId: delivery.repositoryId,
            subjectNumber: delivery.subjectNumber,
            itemCount: feedback.entries.length,
          });
        context = await enrichGitHubReviewConversation(context, {
          api: this.#api,
          observed: effectiveObserved,
          appSlug: this.#appSlug,
          limits: effectiveConfig.review.conversation,
          ...(feedback === undefined ? {} : { feedback }),
          retrievedAtMs: this.#now(),
        });
      }
      if (this.#active?.delivery.id === delivery.id) {
        this.#active.reviewIssueNumbers = effectiveConfig.review.conversation
          .includeLinkedIssueComments
          ? context.linkedIssueNumbers.length === 0
            ? context.mentionedIssues.map(({ number }) => number)
            : [...context.linkedIssueNumbers]
          : [];
      }
      const discussion = context.humanDiscussion ?? [];
      const priorDiscussion =
        canonicalReview === null ? [] : this.#repository.getReviewDiscussion(canonicalReview.runId);
      const newComments =
        canonicalReview === null
          ? []
          : priorDiscussion === null
            ? discussion.filter(
                ({ createdAt, updatedAt }) =>
                  Date.parse(updatedAt ?? createdAt) > canonicalReview.createdAtMs,
              )
            : changedReviewComments(discussion, priorDiscussion);
      const reconsider =
        canonicalReview !== null &&
        delivery.eventName === "issue_comment" &&
        newComments.length > 0 &&
        !this.#repository.hasReviewDiscussion(
          canonicalReview.runId,
          reviewDiscussionDigest(discussion),
        );
      if (canonicalReview !== null && !reconsider) {
        const batch = {
          batchId: admissionBatchId,
          eventId: `${admissionBatchId}:revision-already-reviewed`,
          reasonCode: "revision_already_reviewed",
          atMs: this.#now(),
        };
        const deliveries = [...coalescedDeliveryIds, delivery.id].map((deliveryId) => ({
          deliveryId,
          disposition: "ignored" as const,
          reasonCode: "revision_already_reviewed",
          policyHash: policy.policyHash,
        }));
        if (delivery.eventName === "issue_comment") {
          if (acknowledgementReaction === "eyes") {
            await this.#acknowledge(delivery, observed.repository);
          }
          await this.#statusPublisher.publishTerminal({
            installationId: delivery.installationId,
            repositoryId: delivery.repositoryId,
            repositoryOwner: observed.repository.owner,
            repositoryName: observed.repository.name,
            subjectType: "pull_request",
            subjectNumber: delivery.subjectNumber,
            deliveryId: delivery.id,
            runId: `request-${delivery.id}`,
            outcome: "reused",
            reasonCode: "revision_already_reviewed",
            artifactUrl: `https://github.com/${observed.repository.owner}/${observed.repository.name}/pull/${String(delivery.subjectNumber)}#pullrequestreview-${canonicalReview.githubArtifactId}`,
            expectedAuthority: effectiveObserved.observation,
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
      const sourceSnapshot =
        reconsider && canonicalReview !== null
          ? this.#repository.getReviewSnapshot(canonicalReview.runId)
          : null;
      const reusableSnapshot =
        sourceSnapshot !== null &&
        sourceSnapshot.review.coverage.status === "complete" &&
        sourceSnapshot.review.unverified_assumptions.length === 0 &&
        sourceSnapshot.review.conclusion !== "INSUFFICIENT_EVIDENCE"
          ? sourceSnapshot
          : null;
      const sourceReviewUrl =
        canonicalReview === null
          ? undefined
          : `https://github.com/${observed.repository.owner}/${observed.repository.name}/pull/${String(delivery.subjectNumber)}#pullrequestreview-${canonicalReview.githubArtifactId}`;
      if (reconsider && sourceReviewUrl !== undefined) {
        presentation = {
          ...presentation,
          reconsideration: {
            sourceReviewUrl,
            mode: reusableSnapshot === null ? "full" : "discussion",
            priorFindings: reusableSnapshot?.review.findings ?? [],
          },
        };
      }
      this.#onConversationSelection({
        deliveryId: delivery.id,
        runId,
        repositoryId: delivery.repositoryId,
        subjectNumber: delivery.subjectNumber,
        ...context.conversationSelection,
      });
      if (context.obligationIds.length > 0) {
        presentation = { ...presentation, obligationIds: context.obligationIds };
      }
      if (acknowledgementReaction === "eyes") {
        await this.#acknowledge(delivery, observed.repository);
      }
      const executionObserved = await observeGitHubPullRequest(this.#api, {
        installationId: delivery.installationId,
        repositoryId: delivery.repositoryId,
        subjectNumber: delivery.subjectNumber,
        policyHash: policy.policyHash,
        configurationHash: policy.configurationHash,
      });
      this.#onAdmission({
        event: "authority.checked",
        delivery,
        batchId: admissionBatchId,
        runId,
        exactHead: executionObserved.observation.headSha ?? undefined,
        reasonCode: executionObserved.observation.targetEligible ? "eligible" : "target_ineligible",
        phase: "inference_start",
      });
      if (
        !executionObserved.observation.targetEligible ||
        executionObserved.observation.baseSha !== effectiveObserved.observation.baseSha ||
        executionObserved.observation.headSha !== effectiveObserved.observation.headSha ||
        executionObserved.observation.mergeBaseSha !== effectiveObserved.observation.mergeBaseSha ||
        executionObserved.observation.targetRevisionDigest !==
          effectiveObserved.observation.targetRevisionDigest
      ) {
        this.#repository.terminateSubjectRuns(
          {
            installationId: delivery.installationId,
            repositoryId: delivery.repositoryId,
            subjectType: "pull_request",
            subjectNumber: delivery.subjectNumber,
            reason: executionObserved.observation.targetEligible
              ? "stale_head"
              : "target_ineligible",
            atMs: this.#now(),
          },
          this.#planStatus,
        );
        if (delivery.eventName === "issue_comment") {
          const reasonCode = executionObserved.observation.targetEligible
            ? "revision_changed"
            : "target_ineligible";
          await this.#statusPublisher.publishTerminal({
            installationId: delivery.installationId,
            repositoryId: delivery.repositoryId,
            repositoryOwner: executionObserved.repository.owner,
            repositoryName: executionObserved.repository.name,
            subjectType: "pull_request",
            subjectNumber: delivery.subjectNumber,
            deliveryId: delivery.id,
            runId: `request-${delivery.id}`,
            outcome: "cancelled",
            reasonCode,
            expectedAuthority: executionObserved.observation,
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
                  policyHash: policy.policyHash,
                })),
                status,
              }),
          });
        }
        return;
      }
      effectiveObserved = executionObserved;
      const contextDurationMs = this.#now() - contextStartedAtMs;
      this.#repository.recordAdmissionEvent({
        id: `${runId}:phase:context`,
        batchId: admissionBatchId,
        deliveryId: delivery.id,
        installationId: delivery.installationId,
        repositoryId: delivery.repositoryId,
        workflow: "pull_request_review",
        subjectType: "pull_request",
        subjectNumber: delivery.subjectNumber,
        event: "phase.completed",
        action: "measured",
        phase: "context",
        durationMs: contextDurationMs,
        occurredAtMs: this.#now(),
      });
      this.#onPhase({
        deliveryId: delivery.id,
        runId,
        repositoryId: delivery.repositoryId,
        subjectNumber: delivery.subjectNumber,
        phase: "context",
        durationMs: contextDurationMs,
      });
      const authority = new GitHubPublicationAuthority({
        api: this.#api,
        policyHash: policy.policyHash,
        configurationHash: policy.configurationHash,
      });
      const snapshotPath = source.workspacePath;
      const startedAtMs = this.#now();
      try {
        const request: ReviewEngineRequest = {
          ...(reusableSnapshot === null || sourceReviewUrl === undefined
            ? {}
            : {
                reconsideration: { sourceReviewUrl, review: reusableSnapshot.review, newComments },
              }),
          protocolVersion: engineAdapterProtocolVersion,
          workflow: "pull_request_review",
          outputContractVersion: reviewContractVersion,
          outputSchemaId: reviewSchemaId,
          invocationId: `${runId}:invocation:1`,
          runId,
          attemptId: `${runId}:attempt:1`,
          attemptNumber: 1,
          idempotencyKey: `review:${delivery.installationId}:${delivery.repositoryId}:${String(delivery.subjectNumber)}:${observed.observation.headSha}:${runId}`,
          installationId: delivery.installationId,
          repository: observed.repository,
          pullRequestNumber: delivery.subjectNumber,
          baseSha: effectiveObserved.observation.baseSha,
          headSha: effectiveObserved.observation.headSha,
          mergeBaseSha: effectiveObserved.observation.mergeBaseSha,
          ...(observed.stackLayer === undefined
            ? {}
            : { policyBaseSha: observed.stackLayer.policyBaseSha }),
          policyHash: policy.policyHash,
          configurationHash: policy.configurationHash,
          outputLanguage: presentation.language,
          contextManifestDigest: digestJson(context.contextManifest),
          contextManifest: context.contextManifest,
          prompt: {
            content: context.promptContent,
            digest: digestJson(context.promptContent),
          },
          snapshot: {
            kind: "read_only_checkout",
            path: snapshotPath,
            controllerRepositoryPath: source.controllerRepositoryPath,
            reviewArtifacts: source.diff.descriptor(),
          },
          requestedEngine: {
            adapterId: engine.descriptor.adapterId,
            model: engine.descriptor.model,
            credentialMode: engine.descriptor.credentialMode,
          },
          budgets: {
            deadlineAtMs: this.#now() + reviewBudgets.timeoutMs,
            maxOutputBytes: reviewBudgets.maxOutputBytes,
            maxWeightedTokens: reviewBudgets.maxWeightedTokens,
            maxCostMicrounits: 0,
          },
        };
        const result = await executeReviewDelivery({
          repositoryStore: this.#repository,
          deliveryId: delivery.id,
          request,
          diff: context.diff,
          engine,
          knownSecrets: this.#knownSecrets,
          policy,
          authority,
          transport: this.#transport,
          now: this.#now,
          coalescedDeliveryIds,
          admissionBatchId,
          signal,
          attemptPolicy: {
            maxAttempts: effectiveConfig.admission.maxModelAttempts,
            maxRetryBackoffMs: effectiveConfig.admission.maxRetryBackoffMs,
          },
          runCondition: structuralConflict ? "degraded" : "complete",
          materialCoverageComplete:
            !structuralConflict &&
            !instructionContextGap &&
            !source.omissions.some(
              ({ path }) =>
                context.diff.materialFiles.includes(path) ||
                context.diff.changedFiles.includes(path),
            ) &&
            !hasMaterialContextGap(
              (
                context.contextManifest as {
                  omissions?: readonly { subject: string; material: boolean }[];
                }
              ).omissions ?? [],
              context.diff.changedFiles,
            ),
          ...(this.#modelConcurrencyGate === undefined
            ? {}
            : {
                modelConcurrency: {
                  gate: this.#modelConcurrencyGate,
                  limit: modelConcurrencyLimit,
                  scope: modelSlotScope(delivery.installationId, delivery.repositoryId),
                  scopeLimit: repositoryConcurrencyLimit,
                  workflow: "pull_request_review",
                },
              }),
          ...(context.obligationIds.length === 0 ? {} : { obligationIds: context.obligationIds }),
          presentation: reviewPasses > 1 ? { ...presentation, passes: reviewPasses } : presentation,
          publicationMode: effectiveConfig.review.publicationMode,
          passes: reviewPasses,
          effectiveOutputLanguage: presentation.language,
          instructions: reviewInstructions,
          onObservationFailure: ({ eventId, errorCode, outcome }) =>
            this.#repository.recordAdmissionEvent({
              id: eventId,
              batchId: admissionBatchId,
              deliveryId: delivery.id,
              runId,
              installationId: delivery.installationId,
              repositoryId: delivery.repositoryId,
              workflow: "pull_request_review",
              subjectType: "pull_request",
              subjectNumber: delivery.subjectNumber,
              event: "publication.observe_failed",
              action: outcome,
              reasonCode: errorCode,
              occurredAtMs: this.#now(),
            }),
          onPassRejections: ({ attemptId, rejected }) => {
            // One event per reason and attempt; itemCount is how many passes hit it.
            // The total number of configured passes would overstate the loss, and an id without the
            // attempt would drop repeated durable-retry failures, since the write uses INSERT OR IGNORE.
            const perCode = new Map<string, number>();
            for (const code of rejected) perCode.set(code, (perCode.get(code) ?? 0) + 1);
            for (const [code, count] of perCode) {
              this.#repository.recordAdmissionEvent({
                id: `${runId}:${attemptId}:review-pass-rejected:${code}`,
                batchId: admissionBatchId,
                deliveryId: delivery.id,
                runId,
                installationId: delivery.installationId,
                repositoryId: delivery.repositoryId,
                workflow: "pull_request_review",
                subjectType: "pull_request",
                subjectNumber: delivery.subjectNumber,
                event: "inference.review_pass_rejected",
                action: "removed",
                reasonCode: code,
                itemCount: count,
                occurredAtMs: this.#now(),
              });
            }
          },
          onPolicyCitationRejections: ({ count, codes }) => {
            if (count === 0) return;
            const totals = new Map<string, number>();
            for (const { code } of codes) totals.set(code, (totals.get(code) ?? 0) + 1);
            for (const [code, items] of totals) {
              this.#repository.recordAdmissionEvent({
                id: `${runId}:policy-citation:${code}`,
                batchId: admissionBatchId,
                deliveryId: delivery.id,
                runId,
                installationId: delivery.installationId,
                repositoryId: delivery.repositoryId,
                workflow: "pull_request_review",
                subjectType: "pull_request",
                subjectNumber: delivery.subjectNumber,
                event: "finding.policy_citation_rejected",
                action: "removed",
                reasonCode: code,
                itemCount: items,
                occurredAtMs: this.#now(),
              });
            }
          },
          onPriorStatusRefusal: ({ code }) => {
            this.#repository.recordAdmissionEvent({
              id: `${runId}:prior-status-refused`,
              batchId: admissionBatchId,
              deliveryId: delivery.id,
              runId,
              installationId: delivery.installationId,
              repositoryId: delivery.repositoryId,
              workflow: "pull_request_review",
              subjectType: "pull_request",
              subjectNumber: delivery.subjectNumber,
              event: "inference.prior_status_refused",
              action: "removed",
              reasonCode: code,
              itemCount: 1,
              occurredAtMs: this.#now(),
            });
          },
          targetRevisionDigest: effectiveObserved.observation.targetRevisionDigest,
          discussion: {
            entries: context.humanDiscussion ?? [],
            sourceRunId: reconsider ? (canonicalReview?.runId ?? null) : null,
          },
          ...(reusableSnapshot === null
            ? {}
            : { inheritedObservations: reusableSnapshot.observations }),
          onPhase: ({ phase, durationMs }) => {
            this.#repository.recordAdmissionEvent({
              id: `${runId}:phase:${phase}`,
              batchId: admissionBatchId,
              deliveryId: delivery.id,
              runId,
              installationId: delivery.installationId,
              repositoryId: delivery.repositoryId,
              workflow: "pull_request_review",
              subjectType: "pull_request",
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
          },
          onAdmitted: async () => {
            this.#onStarted({
              deliveryId: delivery.id,
              runId,
              repositoryId: delivery.repositoryId,
              subjectNumber: delivery.subjectNumber,
              headSha: effectiveObserved.observation.headSha,
            });
          },
        });
        await this.#resolveClosedFindingThreads({
          commentIds: result.closedPriorCommentIds,
          owner: effectiveObserved.repository.owner,
          name: effectiveObserved.repository.name,
          delivery,
          runId,
          admissionBatchId,
        });
        this.#onCompleted({
          runId: result.runId,
          invocationId: request.invocationId,
          responseDigest: result.engineResult.responseDigest,
          weightedTokens: result.engineResult.usage.weightedTokens,
          toolCalls: result.engineResult.usage.toolCalls,
          verdict: result.verdict,
        });
        this.#markTerminalReported(delivery.id);
        this.#onTerminal({
          deliveryId: delivery.id,
          runId: result.runId,
          invocationId: request.invocationId,
          weightedTokens: result.engineResult.usage.weightedTokens,
          toolCalls: result.engineResult.usage.toolCalls,
          verdict: result.verdict,
          repositoryId: delivery.repositoryId,
          subjectNumber: delivery.subjectNumber,
          headSha: effectiveObserved.observation.headSha,
          durationMs: this.#now() - startedAtMs,
        });
      } finally {
        rmSync(snapshotPath, { recursive: true, force: true });
      }
    } finally {
      source.dispose();
    }
  }

  async #acknowledge(
    delivery: PendingReviewDelivery,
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
      this.#onAcknowledgementError(error);
    }
  }

  async #publishFailureNotice(
    delivery: PendingReviewDelivery,
    error: unknown,
    admissionBatchId: string,
  ): Promise<void> {
    const reasonCode = runFailureReasonCode(error);
    const rejectedEntry = runFailureRejectedEntry(error);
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
      subjectType: "pull_request",
      subjectNumber: delivery.subjectNumber,
      identity:
        delivery.eventName === "issue_comment"
          ? { kind: "command", deliveryId: delivery.id }
          : { kind: "subject" },
      runId: `live-review-${delivery.id}`,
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
      runId: `live-review-${delivery.id}`,
      repositoryId: delivery.repositoryId,
      subjectNumber: delivery.subjectNumber,
      state: publicationId === null ? "publish_failed" : "active",
      publicationId,
      reasonCode,
    });
  }
}
