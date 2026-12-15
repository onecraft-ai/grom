import { createHash, randomUUID } from "node:crypto";
import type { GromConfig } from "./grom-config.js";
import type { QueueAdvisor } from "./queue-advisor.js";
import type { QueueCheckRunStackContext } from "./queue-check-run.js";
import type { QueueDiagnosisStructuredOutput } from "./storage/queue-advisor-storage.js";
import { evaluateQueueOptIn } from "./queue-authority.js";
import {
  type QueueCommandDelivery,
  type QueueDeliverySettlement,
  queueDeliveryReasonCodes,
} from "./queue-delivery-consumer.js";
import { QueueEventRecorder, type QueueEventResources } from "./queue-flight-recorder.js";
import type { QueueGitMirror } from "./queue-git-mirror.js";
import {
  id,
  type ObservedPull,
  object,
  observeApprovals,
  observeBranchPolicy,
  observeCi,
  openPullListing,
  parsePull,
  pullNumbers,
  queueBaseRef,
  read,
  sha,
} from "./queue-github-observations.js";
import {
  QueueGitHubFatal,
  QueueGitHubPaused,
  type QueueGitHubPoller,
} from "./queue-github-poller.js";
import type { QueueLanderOptions, QueueLandingRequest } from "./queue-landing.js";
import { partitionQueueLanes } from "./queue-lanes.js";
import { evaluateQueueEligibility } from "./queue-policy.js";
import {
  compareQueueCommands,
  confirmedFailureStands,
  gateQueueReadiness,
  parseQueueLabels,
  type QueueCheckRunSync,
  type QueueCommandLedger,
  type QueuePolicy,
  queueCheckRunsAllowed,
  queueReadOnlyApi,
} from "./queue-runtime-policy.js";
import type { QueueSpeculation, SpeculativeMode } from "./queue-speculation.js";
import {
  isLandableQueueStack,
  planQueueStacks,
  type QueueStackPlan,
  queueLandedOnMovedBase,
  queueStackIntentPayload,
} from "./queue-stack.js";
import {
  confirmedQueueBatchId,
  isSpeculativeQueueBatch,
  landingBatchStates,
  planRecordedQueueStep,
  type QueueBatchRecord,
  type QueueEvent,
  type QueueItemRecord,
  type QueueReason,
  type QueueSnapshot,
  shadowQueueAttemptKind,
  terminalQueueItemStates,
} from "./queue-state-machine.js";
import {
  queueLandingWriteAuthority,
  queueWorkflowIsolatedPath,
  touchesQueueWorkflows,
} from "./queue-workflow-landing.js";
import {
  type QueueBatchComposition,
  queueDeliveryDispositions,
  queueLandingIntentId,
  queueOutboxKinds,
  queueOutboxStatuses,
  queuePollScopes,
} from "./storage/queue-repository.js";

type Readiness = ReturnType<typeof evaluateQueueEligibility>;
type BranchPolicy = Awaited<ReturnType<typeof observeBranchPolicy>>["policy"];
type Ci = Awaited<ReturnType<typeof observeCi>>;
type MirrorTransport = Pick<Parameters<QueueGitMirror["fetch"]>[0], "remote" | "credentials">;
type BatchMember = QueueBatchComposition["members"][number];
type AttemptRead = <T>(gap: string, operation: () => Promise<T>) => Promise<T | null>;

export type QueueModeName = GromConfig["queue"]["mode"];
export type QueueCandidateInLane = QueueItemRecord & {
  readonly barrier: boolean;
  readonly cohortLane: string;
  readonly fastPathAllowed?: boolean;
};

// A native stack whose whole landing prefix is eligible. It never enters speculation; active
// mode lands it as one unit, ranked among fast-path candidates by its top member.
export interface QueueStackCandidate {
  readonly top: QueueCandidateInLane;
  readonly stackNumber: number;
  // The landing prefix from bottom to top.
  readonly members: readonly { readonly prNumber: number; readonly headSha: string }[];
  // Set when the prefix changes `.github/workflows/` under `queue.workflowChanges: isolated`.
  readonly path?: typeof queueWorkflowIsolatedPath;
}

// What the last stack landing attempt said about a stack, shown on its members' check runs while
// the prefix heads are unchanged.
export interface QueueStackLandingNote {
  readonly members: readonly { readonly prNumber: number; readonly headSha: string }[];
  readonly reasonCode: QueueReason;
  readonly githubMessage?: string;
}

export interface PreparedCandidates {
  readonly candidates: readonly QueueCandidateInLane[];
  readonly paths: readonly (QueueItemRecord & {
    readonly changedPaths: readonly string[] | null;
  })[];
  readonly stacks?: readonly QueueStackCandidate[];
  // Workflow changes under `queue.workflowChanges: isolated` in active mode. They may land only
  // alone on the fast path, so they are never part of `candidates` or `paths` for speculation.
  readonly isolated: readonly QueueCandidateInLane[];
  // Isolated workflow changes that may hold the target as a barrier this cycle. The active runner
  // releases any whose own fast path was refused; see `QueueModeCycle.holdWorkflowBarrier`.
  readonly barrier: readonly QueueWorkflowBarrier[];
}

/**
 * An isolated workflow change that contains the current target tip and meets every other landing
 * precondition, including the target branch's approval rule at its exact head, while it waits for
 * its required checks or its own fast path. While it holds, active mode lands no speculative
 * batch, starts none, and lands no other fast-path candidate, so batch landings cannot keep
 * pushing it behind the base. One window per pull request and target tip ends at `untilMs`.
 */
export interface QueueWorkflowBarrier {
  readonly prNumber: number;
  readonly headSha: string;
  readonly untilMs: number;
  // Kept from an earlier cycle on this tip because this cycle could not read its admission facts.
  readonly unreadable?: true;
}

export interface QueueWorkflowBarrierRelease {
  readonly prNumber: number;
  readonly headSha: string;
  readonly reason: string;
}

export interface QueueModeCycle {
  readonly baseSha: string;
  readonly policy: QueuePolicy;
  readonly requiredChecks: NonNullable<BranchPolicy>["requiredChecks"];
  readonly startedAtMs: number;
  readonly prepareCandidates: () => Promise<PreparedCandidates | null>;
  readonly mirrorTransport: () => Promise<MirrorTransport>;
  readonly localHeads: ReadonlySet<string>;
  readonly observedMembers: ReadonlySet<number>;
  readonly detail: Record<string, unknown>;
  readonly attemptRead: AttemptRead;
  /** Asks for another cycle at this time even when GitHub stays silent. */
  readonly requestWake: (atMs: number) => void;
  readonly verifySpeculation: (
    baseSha: string,
    members: readonly BatchMember[],
    mode: SpeculativeMode,
  ) => Promise<boolean>;
  /** Records why a stack landing attempt did not land, for its members' check runs. */
  readonly noteStackLanding?: (stackNumber: number, note: QueueStackLandingNote | null) => void;
  /** Records which workflow barriers hold the target in this cycle and which were released. */
  readonly holdWorkflowBarrier: (
    held: readonly QueueWorkflowBarrier[],
    released: readonly QueueWorkflowBarrierRelease[],
  ) => void;
  /**
   * The workflow barrier from the ledger alone, for a cycle whose candidates are unavailable: an
   * unbroken hold on this tip continues unless this cycle's observations release it.
   */
  readonly ledgerWorkflowBarrier: () => readonly QueueWorkflowBarrier[];
}

export interface QueueModeRunner {
  readonly mode: QueueModeName;
  settle(cycle: QueueModeCycle): Promise<boolean>;
  advance(cycle: QueueModeCycle): Promise<void>;
}

export interface QueueLandingReconciler {
  reconcile(): Promise<{ readonly ready: boolean; readonly outcomes: readonly unknown[] }>;
}

type QueueModes = { readonly [K in QueueModeName]?: QueueModeRunner & { readonly mode: K } } & {
  readonly shadow: QueueModeRunner & { readonly mode: "shadow" };
};

const workflowBlocked = { status: "blocked", reason: "workflow_permission_required" } as const;
const workflowBehindBase = { status: "blocked", reason: "behind_base" } as const;

const confirmedFailure = { status: "blocked", reason: "singleton_failure_confirmed" } as const;
const partialReadiness = { status: "unknown", reason: "coverage_partial" } as const;
// GitHub timestamps have second precision, and changes can become visible during the crawl.
const closedReconcileOverlapMs = 5_000;

function observationDigest(fact: object): string {
  return createHash("sha256").update(JSON.stringify(fact)).digest("hex");
}

export interface QueueCycleWakeTarget {
  readonly subjectNumbers: readonly number[];
  readonly hasAmbiguousEvent: boolean;
  readonly fullPoll?: boolean;
}

interface CachedPullObservation {
  readonly pull: ObservedPull;
  readonly labels: readonly string[];
  readonly localHead: boolean;
  readonly readiness: Readiness;
  // Readiness before the opt-in gate, which a lower native-stack member lands with.
  readonly ownReadiness: Readiness;
  readonly optIn: ReturnType<typeof gateQueueReadiness>["optIn"];
}

interface CachedCycleObservations {
  readonly baseSha: string;
  readonly policyDigest: string;
  readonly entries: Map<number, CachedPullObservation>;
}

export class QueueRunner {
  readonly #repositoryId: string;
  readonly #root: string;
  readonly #now: () => number;
  readonly #observations: QueueEventRecorder;
  readonly #speculativeEvents: QueueEventRecorder;
  #lastBase: string | null = null;
  readonly #publishedLandings = new Set<string>();
  readonly #landingCheckRunSinceMs: number;
  #policy: BranchPolicy = null;
  #cachedObservations: CachedCycleObservations | null = null;
  readonly #stackNotes = new Map<number, QueueStackLandingNote>();
  #reconcileFromMs: number | null;
  #needsReconcile = false;
  // Closed pull requests a complete listing named but this runner could not observe. The next
  // reconcile reads them again, so one unreadable pull request does not hold the window back.
  #closedRetry: ReadonlySet<number> = new Set();
  #wakeAtMs: number | null = null;
  readonly #mergeTreeCache = new Map<
    string,
    { readonly status: "clean" | "conflict" | "unavailable"; readonly paths: readonly string[] }
  >();

  constructor(
    private readonly options: QueueEventResources & {
      readonly owner: string;
      readonly name: string;
      readonly targetRef: string;
      readonly api: QueueGitHubPoller;
      readonly mirror: QueueGitMirror;
      readonly mirrorTransport: () => Promise<MirrorTransport>;
      readonly recentClosedMs: number;
      readonly reconciledFromMs?: number | null;
      readonly onIncomplete?: (outcome: string) => void;
      readonly signal?: AbortSignal;
      readonly queuePolicy: { resolve(baseSha: string): Promise<QueuePolicy | null> };
      readonly commands?: QueueCommandLedger;
      readonly checkRuns?: QueueCheckRunSync;
      readonly advisor?: Pick<QueueAdvisor, "getDiagnosis" | "scheduleDiagnosis">;
      readonly commandActors?: readonly string[];
      readonly appId?: number;
      readonly modes: QueueModes;
      readonly speculation?: Pick<QueueSpeculation, "cleanBeforeFinish" | "sweep">;
      readonly landingReconciler?: QueueLandingReconciler;
      readonly onLandingReconciled?: (outcomes: readonly unknown[]) => void;
    },
  ) {
    this.#repositoryId = String(options.repositoryId);
    this.#root = `/repos/${options.owner}/${options.name}`;
    this.#now = options.now ?? Date.now;
    this.#reconcileFromMs = options.reconciledFromMs ?? null;
    this.#landingCheckRunSinceMs = (this.#reconcileFromMs ?? this.#now()) - options.recentClosedMs;
    this.#observations = new QueueEventRecorder(options, true);
    this.#speculativeEvents = new QueueEventRecorder(options, false);
  }

  /**
   * The earliest time the latest cycle asked to run again, or `null`. Each cycle derives it
   * anew from ledger facts, so a cycle that ends early only falls back to regular polling.
   */
  get wakeAtMs(): number | null {
    return this.#wakeAtMs;
  }

  async #appendWithCleanup(
    event: QueueEvent,
    cleanupDetail: Record<string, unknown> | undefined,
  ): Promise<void> {
    if (cleanupDetail === undefined) {
      this.#observations.append(event);
      return;
    }
    // Base and pull observations can finish a batch as a side effect of the recorded event.
    const snapshot = this.options.repository.loadSnapshot(this.#repositoryId);
    const plan = planRecordedQueueStep(snapshot, event);
    // Commit a pipeline invalidation before network cleanup so a lost response cannot
    // leave the dependent candidate eligible for settlement after a restart.
    const invalidatesPipeline = plan.transitions.some(
      (transition) =>
        transition.entityType === "batch" && transition.next.predecessor !== undefined,
    );
    if (invalidatesPipeline) this.#observations.append(event, plan);
    for (const transition of plan.transitions) {
      if (transition.entityType !== "batch" || transition.next.finishedAtMs === null) continue;
      const batch = transition.next;
      if (isSpeculativeQueueBatch(batch) && batch.targetRef === this.options.targetRef) {
        await this.options.speculation?.cleanBeforeFinish(batch.id, cleanupDetail);
      }
    }
    if (!invalidatesPipeline) this.#observations.append(event, plan);
  }

  async #snapshot(
    pull: ObservedPull,
    readiness: Readiness,
    cleanupDetail: Record<string, unknown> | undefined,
  ): Promise<void> {
    const { repository } = this.options;
    const { prNumber, headSha, draft, mergeableState, mergedAtMs } = pull;
    // A native stack member is tracked against its stack's trunk, like any other pull request.
    const baseRef = queueBaseRef(pull);
    const mergeCommitSha = mergedAtMs === null ? null : pull.mergeCommitSha;
    const readinessReason = "reason" in readiness ? readiness.reason : null;
    const id = observationDigest({ ...pull, repositoryId: this.#repositoryId, readiness });
    repository.recordPrSnapshot({
      id,
      repositoryId: this.#repositoryId,
      prNumber,
      headSha,
      baseRef,
      draft,
      mergeableState,
      readiness: readiness.status,
      readinessReason,
      mergedAtMs,
      mergeCommitSha,
      observedAtMs: this.#now(),
    });
    const previous = repository.latestPrObservation(this.#repositoryId, prNumber);
    const prefix = `pr:${id}:`;
    if (previous?.eventId.startsWith(prefix)) return;
    // Include the predecessor so returning to a previously seen state records a new transition.
    await this.#appendWithCleanup(
      this.#observations.event(
        pull.open
          ? {
              kind: "pr_observed",
              payload: {
                prNumber,
                headSha,
                baseRef,
                draft,
                readiness: readiness.status,
                readinessReason,
                laneKey: "fifo",
                priority: 0,
              },
            }
          : { kind: "pr_closed", payload: { prNumber, mergedAtMs, mergeCommitSha } },
        `${prefix}${previous?.seq ?? 0}`,
      ),
      cleanupDetail,
    );
  }
  async finishInterruptedAttempts(): Promise<void> {
    const { repository, mirror, targetRef } = this.options;
    for (const batch of repository.loadSnapshot(this.#repositoryId).batches.values()) {
      if (batch.targetRef !== targetRef || batch.state !== "assembling") continue;
      const events =
        batch.attemptKind === shadowQueueAttemptKind
          ? this.#observations
          : isSpeculativeQueueBatch(batch)
            ? this.#speculativeEvents
            : undefined;
      if (events === undefined) continue;
      events.record({
        kind: "batch_assembly_failed",
        payload: { batchId: batch.id, ortDurationMs: null, steps: [] },
      });
    }
    // A crash can leave a local assembly pin even after the batch reached testing.
    // The restart uses the published ref for any further assembly.
    await mirror.sweepBatchPins();
  }

  async #reconcileBatches(
    policy: QueuePolicy,
    detail: Record<string, unknown>,
    attemptRead: AttemptRead,
  ): Promise<boolean> {
    const { repository, targetRef, landingReconciler, speculation, modes } = this.options;
    const selected = policy.enabled ? policy.mode : "disabled";
    const batches = [...repository.loadSnapshot(this.#repositoryId).batches.values()].filter(
      (batch) => batch.targetRef === targetRef && batch.finishedAtMs === null,
    );
    const landing = batches.filter((batch) => landingBatchStates.has(batch.state));
    const hasUnresolvedLanding = repository
      .listUnresolvedOutbox(this.#repositoryId)
      .some((intent) => intent.targetRef === `refs/heads/${targetRef}`);
    if (
      landingReconciler !== undefined &&
      (selected === "active" || landing.length > 0 || hasUnresolvedLanding)
    ) {
      const result = await attemptRead("landing", () => landingReconciler.reconcile());
      if (result !== null) {
        this.options.onLandingReconciled?.(result.outcomes);
        this.#recordResolvedStackLandings(result.outcomes);
      }
      detail.landingReady = result?.ready === true;
      if (result?.ready !== true) return false;
    }

    const writable =
      (selected === "canary" || selected === "active") && modes[selected] !== undefined;
    if (writable) await speculation?.sweep(detail);

    for (const batch of landing) {
      const intent = repository.getOutboxIntent(
        this.#repositoryId,
        queueLandingIntentId(this.#repositoryId, batch.id),
      );
      if (
        intent?.resolvedAtMs === null ||
        (intent === undefined &&
          (batch.state === "receipt_pending" || landingReconciler === undefined))
      ) {
        detail.landingReady = false;
        return false;
      }
      const payload = { batchId: batch.id };
      const status = intent?.status;
      const event = this.#speculativeEvents.event(
        status === queueOutboxStatuses.landed
          ? { kind: "batch_landed", payload }
          : {
              kind: "batch_superseded",
              payload: {
                ...payload,
                reason:
                  status === queueOutboxStatuses.preemptedByExternalMerge
                    ? "base_moved"
                    : "landing_refused",
              },
            },
      );
      await this.#appendWithCleanup(event, writable ? detail : undefined);
      detail.speculation = { batchId: batch.id, status: status ?? "landing_refused" };
    }

    for (const batch of batches) {
      if (
        landingBatchStates.has(batch.state) ||
        !isSpeculativeQueueBatch(batch) ||
        batch.scenarioId === selected
      )
        continue;
      const live = repository.getBatch(this.#repositoryId, batch.id)?.batch;
      if (live?.finishedAtMs !== null) continue;
      await this.#appendWithCleanup(
        this.#speculativeEvents.event({
          kind: "batch_superseded",
          payload: { batchId: batch.id, reason: "queue_mode_changed" },
        }),
        writable ? detail : undefined,
      );
    }
    return true;
  }

  // Stack merges have no batch event, so a resolution found by reconciliation goes to the flight
  // log with its stack and members.
  #recordResolvedStackLandings(outcomes: readonly unknown[]): void {
    const { repository, flight, targetRef } = this.options;
    for (const outcome of outcomes) {
      if (outcome === null || typeof outcome !== "object") continue;
      const intentId: unknown = Reflect.get(outcome, "intentId");
      if (typeof intentId !== "string") continue;
      const intent = repository.getOutboxIntent(this.#repositoryId, intentId);
      if (intent?.kind !== queueOutboxKinds.mergeStack || intent.resolvedAtMs === null) continue;
      const { stackNumber, members } = queueStackIntentPayload(intent);
      // The members stay queued; their check runs name why the stack did not land.
      if (
        intent.status === queueOutboxStatuses.rejected ||
        intent.status === queueOutboxStatuses.contradicted
      ) {
        this.#stackNotes.set(stackNumber, {
          members,
          reasonCode:
            intent.status === queueOutboxStatuses.rejected
              ? "stack_merge_rejected"
              : "stack_merge_contradicted",
        });
      }
      flight.stackLanding({
        repositoryId: this.#repositoryId,
        targetRef,
        stackNumber,
        members,
        baseSha: intent.expectedOldSha,
        status: intent.status,
        intentId,
        ...(intent.status === queueOutboxStatuses.landed && intent.observedSha !== null
          ? { landedSha: intent.observedSha, landedOnMovedBase: queueLandedOnMovedBase(intent) }
          : {}),
      });
    }
  }

  /**
   * Re-reads the base tip, the exact-base policy, and the pull request immediately before a check
   * run write. The write proceeds only when GitHub still shows the observed head on the observed
   * base under a policy that allows mutations, with the same opt-in decision.
   */
  async #verifyPublication(pull: ObservedPull, baseSha: string, optedIn: boolean) {
    const policy = await this.#livePolicy(baseSha);
    return (
      policy !== null &&
      queueCheckRunsAllowed(policy) &&
      (await this.#verifyMember(pull, policy, optedIn))
    );
  }

  async #livePolicy(baseSha?: string): Promise<QueuePolicy | null> {
    const { api, queuePolicy, targetRef } = this.options;
    const branch = `${this.#root}/branches/${encodeURIComponent(targetRef)}`;
    const tip = await read(api, branch, (body) => sha(object(object(body).commit).sha));
    return baseSha === undefined || tip === baseSha ? queuePolicy.resolve(tip) : null;
  }

  // `optedIn` null is a lower native-stack member, which lands through the opt-in of the member
  // above it: it needs no opt-in of its own, but an explicit remove or cancel refuses it.
  async #verifyMember(
    member: Pick<BatchMember, "prNumber" | "headSha">,
    policy: QueuePolicy,
    optedIn: boolean | null,
    landingMode?: QueueLandingRequest["mode"],
  ): Promise<boolean> {
    const { api, targetRef, commands } = this.options;
    const live = await read(api, `${this.#root}/pulls/${member.prNumber}`, (body) => ({
      pull: parsePull(body),
      labels: parseQueueLabels(body),
      headRepository: object(object(body).head).repo,
    }));
    if (
      !live.pull.open ||
      (landingMode !== undefined && live.pull.draft) ||
      live.pull.prNumber !== member.prNumber ||
      live.pull.headSha !== member.headSha ||
      queueBaseRef(live.pull) !== targetRef ||
      live.pull.baseRepositoryId !== this.options.repositoryId ||
      (landingMode === "speculative" &&
        (live.headRepository === null ||
          live.headRepository === undefined ||
          object(live.headRepository).id !== this.options.repositoryId))
    ) {
      return false;
    }
    const decision = evaluateQueueOptIn({
      config: { queue: policy },
      prHeadSha: live.pull.headSha,
      labels: live.labels,
      commands: commands?.facts(member.prNumber) ?? [],
    });
    if (optedIn === null) return decision.eligible || decision.reason !== "opted_out";
    return decision.eligible === optedIn;
  }

  async verifyLandingAuthority(
    request: QueueLandingRequest,
  ): ReturnType<QueueLanderOptions["verifyAuthority"]> {
    const { mirror, repository, signal, targetRef } = this.options;
    if (request.targetBranch !== targetRef) return "landing_authority_unavailable";

    let touchesWorkflows = false;
    for (const head of new Set([
      request.candidateSha,
      ...request.members.map(({ headSha }) => headSha),
    ])) {
      const paths = await mirror.changedPaths(request.baseSha, head, signal);
      if (paths === null) return "changed_paths_unreadable";
      if (touchesQueueWorkflows(paths)) {
        if (request.path !== queueWorkflowIsolatedPath) return "workflow_permission_required";
        touchesWorkflows = true;
        break;
      }
    }

    const policy = await this.#livePolicy(request.baseSha);
    const write = queueLandingWriteAuthority({
      workflowChanges: policy?.workflowChanges ?? "block",
      touchesWorkflows,
      request,
    });
    if (write === "refused") {
      return touchesWorkflows ? "workflow_permission_required" : "landing_authority_unavailable";
    }
    if (!policy?.enabled || policy.mode !== "active") return "landing_authority_unavailable";
    const top = request.members.at(-1)?.prNumber;
    for (const member of request.members) {
      // A stack prefix needs the opt-in of its top member only.
      const optedIn = request.mode === "stack" && member.prNumber !== top ? null : true;
      if (!(await this.#verifyMember(member, policy, optedIn, request.mode))) {
        return "not_opted_in";
      }
    }
    const numbers = new Set(request.members.map(({ prNumber }) => prNumber));
    if (
      repository
        .listPendingDeliveries()
        .some(
          (delivery) =>
            delivery.repositoryId === this.#repositoryId &&
            delivery.eventName === "issue_comment" &&
            delivery.subjectNumber !== null &&
            numbers.has(delivery.subjectNumber),
        )
    ) {
      return "landing_authority_unavailable";
    }
    return write === "workflow" ? "verified_workflow_isolated" : "verified";
  }

  async #verifySpeculation(
    baseSha: string,
    members: readonly BatchMember[],
    mode: SpeculativeMode,
  ): Promise<boolean> {
    const policy = await this.#livePolicy(baseSha);
    if (!policy?.enabled || policy.mode !== mode) return false;
    for (const member of members) {
      if (!(await this.#verifyMember(member, policy, true, "speculative"))) return false;
    }
    return true;
  }

  #paused(error: unknown): boolean {
    return error instanceof QueueGitHubPaused || this.options.api.pauseUntilMs > this.#now();
  }

  /**
   * Authorizes queue commands from a wake and binds each to the pull request head read from
   * GitHub now. Every decided outcome is a settlement for the command's delivery. A transient
   * GitHub failure decides nothing: that command is deferred and its delivery stays pending. A
   * rate-limit pause stops early, leaving every undecided command pending until it ends.
   */
  async applyCommands(
    commands: readonly QueueCommandDelivery[],
    enabled = true,
    commandsOptIn = true,
  ): Promise<{
    readonly settlements: Map<string, QueueDeliverySettlement>;
    readonly deferred: Set<string>;
    readonly paused: boolean;
  }> {
    const { signal } = this.options;
    const settlements = new Map<string, QueueDeliverySettlement>();
    const deferred = new Set<string>();
    for (const command of [...commands].sort(compareQueueCommands)) {
      signal?.throwIfAborted();
      if (command.repositoryId !== this.#repositoryId) continue;
      if (!enabled && command.command !== "remove" && command.command !== "cancel") {
        settlements.set(command.deliveryId, {
          disposition: queueDeliveryDispositions.ignored,
          reasonCode: queueDeliveryReasonCodes.queueDisabled,
        });
        continue;
      }
      if (command.source === "check_run" && !commandsOptIn) {
        settlements.set(command.deliveryId, {
          disposition: queueDeliveryDispositions.ignored,
          reasonCode: queueDeliveryReasonCodes.commandUnauthorized,
        });
        continue;
      }
      try {
        const settlement = await this.#applyCommand(command);
        if (settlement !== null) settlements.set(command.deliveryId, settlement);
      } catch (error) {
        if (error instanceof QueueGitHubFatal || signal?.aborted) throw error;
        if (this.#paused(error)) return { settlements, deferred, paused: true };
        deferred.add(command.deliveryId);
      }
    }
    return { settlements, deferred, paused: false };
  }

  async #applyCommand(command: QueueCommandDelivery): Promise<QueueDeliverySettlement | null> {
    const { api, commands: ledger, commandActors = [], repository } = this.options;
    if (ledger === undefined) return null;
    // A status request asks GitHub's view to be checked again; the check run is that view.
    if (command.command === "status") this.options.checkRuns?.invalidate(command.prNumber);
    let currentHeadSha: string | null = null;
    const response = await api.get(`${this.#root}/pulls/${command.prNumber}`, parsePull);
    // Only GitHub's answer that the pull request is gone is final. Any other failure, including a
    // network error, a timeout, or a 5xx, throws and leaves the command pending.
    if (response.status !== 404 && response.status !== 410) {
      if (response.status !== 200 && !(response.status === 304 && response.body !== null)) {
        throw new Error(`Queue GitHub read failed with HTTP ${response.status}`);
      }
      const pull = parsePull(response.body);
      if (
        pull.open &&
        queueBaseRef(pull) === this.options.targetRef &&
        pull.baseRepositoryId === this.options.repositoryId
      ) {
        currentHeadSha = pull.headSha;
      }
    }
    const readOnlyApi = queueReadOnlyApi(api);
    const { appId } = this.options;
    if (command.source === "check_run" && appId === undefined) {
      return {
        disposition: queueDeliveryDispositions.ignored,
        reasonCode: queueDeliveryReasonCodes.commandUnauthorized,
      };
    }
    return ledger.apply({
      api: readOnlyApi,
      commandActors,
      command,
      currentHeadSha,
      headHistory: repository.listPrHeadObservations(this.#repositoryId, command.prNumber),
      repository: { owner: this.options.owner, name: this.options.name },
      ...(appId === undefined ? {} : { appId }),
    });
  }

  async #publishLandings(attemptRead: AttemptRead): Promise<void> {
    const { repository, targetRef, checkRuns } = this.options;
    if (checkRuns === undefined) return;
    const receipts = repository
      .listLandedOutbox(this.#repositoryId, `refs/heads/${targetRef}`)
      .filter(
        ({ id, resolvedAtMs }) =>
          !this.#publishedLandings.has(id) &&
          resolvedAtMs !== null &&
          resolvedAtMs >= this.#landingCheckRunSinceMs,
      );
    if (receipts.length === 0) return;

    const policy = await attemptRead("check_run", () => this.#livePolicy());
    if (policy === null || !queueCheckRunsAllowed(policy)) return;
    for (const receipt of receipts) {
      await attemptRead("check_run", async () => {
        const payload: unknown = JSON.parse(receipt.payloadJson);
        const members = object(payload).members;
        if (!Array.isArray(members) || members.length === 0) {
          throw new Error("Missing landed Queue members");
        }
        const snapshot = repository.loadSnapshot(this.#repositoryId);
        const landedBatch = snapshot.batches.get(receipt.batchId);
        const flake =
          landedBatch !== undefined && this.#confirmedBatchId(landedBatch, snapshot) !== null;
        const isolated = object(payload).path === queueWorkflowIsolatedPath;
        const stack = receipt.kind === queueOutboxKinds.mergeStack;
        // GitHub's stack merge cannot compare-and-swap the target, so the reason states what is
        // known about its base, and an isolated stack names its path on a line of its own.
        const movedBase = queueLandedOnMovedBase(receipt);
        const reasonCode:
          | QueueReason
          | "flake_confirmed"
          | typeof queueWorkflowIsolatedPath
          | undefined = !stack
          ? flake
            ? "flake_confirmed"
            : isolated
              ? queueWorkflowIsolatedPath
              : undefined
          : movedBase === true
            ? "landed_on_moved_base"
            : movedBase === null
              ? "landing_base_unverified"
              : undefined;
        const landingPath = stack && isolated ? queueWorkflowIsolatedPath : undefined;
        let published = true;
        for (const value of members) {
          const member = object(value);
          const settled = await checkRuns.landed({
            policy,
            repositoryId: this.#repositoryId,
            prNumber: id(member.prNumber),
            headSha: sha(member.headSha),
            ...(reasonCode === undefined ? {} : { reasonCode }),
            ...(landingPath === undefined ? {} : { landingPath }),
            verify: async () => {
              const live = await this.#livePolicy();
              return live !== null && queueCheckRunsAllowed(live);
            },
          });
          published &&= settled;
        }
        if (published) this.#publishedLandings.add(receipt.id);
      });
    }
  }

  // Each open stack member's position, its stack's landing prefix, and what blocks the prefix.
  #stackCheckRunViews(
    plans: readonly QueueStackPlan[],
  ): Map<number, { readonly context: QueueCheckRunStackContext; readonly inPrefix: boolean }> {
    const views = new Map<
      number,
      { readonly context: QueueCheckRunStackContext; readonly inPrefix: boolean }
    >();
    for (const plan of plans) {
      const prefix = plan.prefix.map(({ prNumber }) => prNumber);
      const heads = JSON.stringify(plan.prefix.map(({ prNumber, headSha }) => [prNumber, headSha]));
      const stored = this.#stackNotes.get(plan.number);
      const note =
        stored !== undefined &&
        JSON.stringify(stored.members.map(({ prNumber, headSha }) => [prNumber, headSha])) === heads
          ? stored
          : undefined;
      if (stored !== undefined && note === undefined) this.#stackNotes.delete(plan.number);
      const blocking =
        plan.blocking !== null && "reason" in plan.blocking.readiness
          ? { prNumber: plan.blocking.prNumber, reasonCode: plan.blocking.readiness.reason }
          : undefined;
      for (const member of plan.members) {
        views.set(member.prNumber, {
          inPrefix: prefix.includes(member.prNumber),
          context: {
            number: plan.number,
            position: member.position,
            size: plan.size,
            prefix,
            ...(blocking === undefined ? {} : { blocking }),
            ...(note === undefined ? {} : { lastAttemptReasonCode: note.reasonCode }),
            ...(note?.githubMessage === undefined ? {} : { githubMessage: note.githubMessage }),
          },
        });
      }
    }
    return views;
  }

  #confirmedBatchId(batch: QueueBatchRecord, snapshot: QueueSnapshot): string | null {
    const parent =
      batch.parentBatchId === null ? undefined : snapshot.batches.get(batch.parentBatchId);
    return confirmedQueueBatchId(batch, parent);
  }

  async #sweepPullPins(): Promise<void> {
    const retained = new Set(
      [...this.options.repository.loadSnapshot(this.#repositoryId).items.values()]
        .filter((item) => !terminalQueueItemStates.has(item.state))
        .map(({ prNumber }) => prNumber),
    );
    await this.options.mirror.sweepPullPins(retained);
  }

  async cycle(
    reconcile: boolean,
    counts: {
      http200: number;
      http304: number;
      httpErr: number;
      httpErrors?: readonly {
        readonly endpoint: string;
        readonly status: number | null;
        readonly code?: string;
      }[];
    },
    applyCommands?: (policy: QueuePolicy) => Promise<boolean>,
    wake?: QueueCycleWakeTarget,
  ) {
    const { api, repository, targetRef, signal } = this.options;
    const cycleId = randomUUID();
    const startedAtMs = this.#now();
    this.#wakeAtMs = null;
    // Barrier diagnostics stay present when a cycle ends before lane planning.
    const detail: Record<string, unknown> = { barrier_reason: [] };
    api.pruneCache();
    const coverageGaps = new Set<string>();
    let closedPrsComplete = false;
    let closedListingComplete = false;
    let closedUnobserved: ReadonlySet<number> = new Set();
    let enabled = false;
    let syncCheckRuns: (() => Promise<void>) | undefined;
    // Pull requests of the workflow barrier held in this cycle, once candidates are prepared.
    let barrierMembers: ReadonlySet<number> = new Set();
    let outcome = "ok";
    const attemptRead = async <T>(gap: string, operation: () => Promise<T>): Promise<T | null> => {
      try {
        signal?.throwIfAborted();
        return await operation();
      } catch (error) {
        if (error instanceof QueueGitHubFatal || signal?.aborted) throw error;
        coverageGaps.add(gap);
        return null;
      }
    };
    try {
      // The branch endpoint honors conditional requests; the Git refs endpoint answers with
      // X-Poll-Interval: 300, which would stretch every cycle to five minutes. The branch name
      // is a single path segment, so "release/stable" must become "release%2Fstable".
      const base = await attemptRead("base", () =>
        read(api, `${this.#root}/branches/${encodeURIComponent(targetRef)}`, (body) =>
          sha(object(object(body).commit).sha),
        ),
      );
      const policy =
        base === null
          ? null
          : await attemptRead("queue_config", () => this.options.queuePolicy.resolve(base));
      detail.queuePolicy =
        policy === null ? "unavailable" : policy.enabled ? policy.mode : "dormant";
      if (base === null || policy === null) {
        coverageGaps.add("queue_config");
        return;
      }
      if (typeof api.setMaxPages === "function") api.setMaxPages(policy.poller.maxPages);

      if (!policy.enabled) {
        this.#needsReconcile = true;
        this.#policy = null;
        this.#cachedObservations = null;
        reconcile = false;
      }
      if (applyCommands !== undefined && !(await applyCommands(policy))) {
        coverageGaps.add("queue_commands");
        return;
      }
      enabled = policy.enabled;
      reconcile ||= enabled && this.#needsReconcile;
      const { modes, speculation } = this.options;
      const selected = modes[policy.mode];
      const runner = selected ?? modes.shadow;
      const mode = runner.mode;
      if (enabled && selected === undefined) detail.queueModeDegraded = "runner_unavailable";
      const cleanupDetail =
        enabled && speculation !== undefined && (mode === "canary" || mode === "active")
          ? detail
          : undefined;

      // An already-issued landing may still need a receipt after the queue is disabled.
      if (!(await this.#reconcileBatches(policy, detail, attemptRead))) return;
      if (base !== this.#lastBase) {
        await this.#appendWithCleanup(
          this.#observations.event({ kind: "base_advanced", payload: { targetRef, sha: base } }),
          cleanupDetail,
        );
        this.#lastBase = base;
        this.#cachedObservations = null;
      }
      if (!enabled) return;
      if (reconcile || this.#policy === null) {
        const result = await attemptRead("branch_policy", () =>
          observeBranchPolicy(api, this.#root, targetRef),
        );
        this.#policy = result?.policy ?? null;
        if (!result?.complete) coverageGaps.add("branch_policy");
      }
      const policyDigest = observationDigest(policy);
      const cached = this.#cachedObservations;
      const targeted =
        wake !== undefined &&
        wake.fullPoll !== true &&
        !wake.hasAmbiguousEvent &&
        !reconcile &&
        this.#policy !== null &&
        cached !== null &&
        cached.baseSha === base &&
        cached.policyDigest === policyDigest;

      const snapshotBeforeCrawl = repository.loadSnapshot(this.#repositoryId);
      const knownItems = [...snapshotBeforeCrawl.items.values()];
      const stillEvicted = (pull: ObservedPull, items: readonly QueueItemRecord[]) =>
        confirmedFailureStands({
          items,
          prNumber: pull.prNumber,
          headSha: pull.headSha,
          baseRef: queueBaseRef(pull),
          requeuedAtMs: policy.optIn.commands
            ? (this.options.commands?.latestEnqueueAtMs(pull.prNumber, pull.headSha) ?? null)
            : null,
        });

      let openComplete = true;
      let closed: { items: readonly { number: number; updatedAtMs: number }[]; complete: boolean } =
        {
          items: [],
          complete: true,
        };
      const closedPending = new Set<number>();
      const numbers = new Set<number>();

      if (targeted) {
        for (const number of wake.subjectNumbers) numbers.add(number);
        for (const batch of snapshotBeforeCrawl.batches.values()) {
          if (batch.targetRef === targetRef && batch.finishedAtMs === null) {
            for (const member of batch.members) {
              const item = snapshotBeforeCrawl.items.get(member.itemId);
              if (item !== undefined) numbers.add(item.prNumber);
            }
          }
        }
      } else {
        const filters = `base=${encodeURIComponent(targetRef)}&direction=desc`;
        // Upper native-stack members are based on their parent's branch, so open pull requests
        // are listed without a base filter and kept when they land on the target.
        const open = await api.pages(
          `${this.#root}/pulls?state=open&direction=desc&sort=created`,
          (body) =>
            openPullListing(body).filter(
              (pull) => pull.queueBaseRef === null || pull.queueBaseRef === targetRef,
            ),
          { number: (pull) => pull.number },
        );
        if (!open.complete) coverageGaps.add("open_prs");
        openComplete = open.complete;
        const cutoff =
          this.#reconcileFromMs === null
            ? startedAtMs - this.options.recentClosedMs
            : this.#reconcileFromMs - closedReconcileOverlapMs;
        closed = reconcile
          ? await api.pages(
              `${this.#root}/pulls?state=closed&${filters}&sort=updated`,
              pullNumbers,
              {
                cutoffMs: cutoff,
                number: (pull) => pull.number,
                updatedAtMs: (pull) => pull.updatedAtMs,
              },
            )
          : { items: [], complete: true };
        for (const pull of closed.items) {
          if (pull.updatedAtMs >= cutoff) closedPending.add(pull.number);
        }
        for (const pull of open.items) numbers.add(pull.number);
        if (reconcile) for (const number of this.#closedRetry) closedPending.add(number);
        for (const number of closedPending) numbers.add(number);
        for (const item of knownItems) {
          if (!terminalQueueItemStates.has(item.state)) numbers.add(item.prNumber);
        }
      }

      const ci = new Map<string, Ci | null>();
      const observations = new Map<ObservedPull, Readiness>();
      const ownReadiness = new Map<ObservedPull, Readiness>();
      // Pull requests read this cycle with another base branch: they left the target.
      const offTarget = new Set<number>();
      const localHeads = new Set<string>();
      const observedMembers = new Set<number>();
      const optIns = new Map<ObservedPull, ReturnType<typeof gateQueueReadiness>["optIn"]>();
      const nextEntries = new Map<number, CachedPullObservation>(
        targeted ? cached.entries : undefined,
      );
      for (const number of numbers) {
        const path = `${this.#root}/pulls/${number}`;
        const details = await attemptRead("pull_details", () =>
          read(api, path, (body) => {
            const value = parsePull(body);
            if (value.prNumber !== number || value.baseRepositoryId !== this.options.repositoryId) {
              throw new Error("Queue pull identity mismatch");
            }
            const headRepository = object(object(body).head).repo;
            return {
              pull: value,
              labels: parseQueueLabels(body),
              localHead:
                headRepository !== null &&
                headRepository !== undefined &&
                object(headRepository).id === this.options.repositoryId,
            };
          }),
        );
        if (details === null) continue;
        const { pull, labels } = details;
        observedMembers.add(number);
        if (details.localHead) localHeads.add(pull.headSha);
        if (queueBaseRef(pull) !== targetRef) {
          offTarget.add(number);
          await this.#snapshot(
            pull,
            pull.open ? partialReadiness : { status: "blocked", reason: "closed" },
            cleanupDetail,
          );
          closedPending.delete(number);
          nextEntries.delete(number);
          continue;
        }
        const revisions = new Set([pull.headSha]);
        if (pull.open && pull.mergeCommitSha) revisions.add(pull.mergeCommitSha);
        for (const oid of revisions) {
          if (!ci.has(oid))
            ci.set(oid, await attemptRead("ci", () => observeCi(api, this.#root, oid)));
          if (!ci.get(oid)?.complete) coverageGaps.add("ci");
        }
        const approvals = await attemptRead("approvals", () =>
          observeApprovals(api, this.#root, pull, this.#policy),
        );
        if (!approvals?.complete) coverageGaps.add("approvals");
        const observed = ci.get(pull.headSha);
        const speculativeMergeabilityAllowed =
          this.#policy !== null &&
          !this.#policy.legacyProtection &&
          !this.#policy.advancedReviews &&
          !this.#policy.strictRequiredChecks;
        const mergeability =
          pull.mergeable === false || pull.mergeableState === "dirty"
            ? "conflict"
            : pull.mergeable === true && pull.mergeableState === "behind"
              ? "behind"
              : pull.mergeable === true &&
                  ["clean", "blocked", "unstable"].includes(pull.mergeableState ?? "")
                ? "clean"
                : pull.mergeable === null &&
                    pull.mergeableState !== "blocked" &&
                    speculativeMergeabilityAllowed
                  ? "clean"
                  : "pending";
        let readiness = evaluateQueueEligibility({
          open: pull.open,
          draft: pull.draft,
          mergeability,
          coverageComplete: openComplete && !!observed?.checksComplete,
          requiredChecks: this.#policy?.requiredChecks ?? null,
          approvalsSatisfied: approvals?.satisfied ?? null,
          checks: observed?.readinessChecks ?? [],
          simulateBehindBase: true,
        });
        // GitHub reports `unstable` when a non-required check (such as `grom/queue` itself) is
        // non-passing while all required checks are green; only `blocked` withholds eligibility.
        if (readiness.status === "eligible" && pull.mergeableState === "blocked") {
          readiness = { status: "unknown", reason: "mergeability_pending" };
        }
        const own = readiness;
        ownReadiness.set(pull, own);
        const gated = gateQueueReadiness({
          policy,
          open: pull.open,
          headSha: pull.headSha,
          labels,
          commands: this.options.commands?.facts(pull.prNumber) ?? [],
          readiness,
        });
        readiness = gated.readiness;
        if (gated.optIn?.eligible === true && stillEvicted(pull, knownItems)) {
          readiness = confirmedFailure;
        }
        optIns.set(pull, gated.optIn);
        observations.set(pull, readiness);
        if (pull.open) {
          nextEntries.set(number, {
            pull,
            labels,
            localHead: details.localHead,
            readiness,
            ownReadiness: own,
            optIn: gated.optIn,
          });
        } else {
          nextEntries.delete(number);
        }
      }
      if (targeted) {
        for (const [number, entry] of cached.entries) {
          if (numbers.has(number)) continue;
          observedMembers.add(number);
          if (entry.localHead) localHeads.add(entry.pull.headSha);
          const readiness =
            entry.optIn?.eligible === true && stillEvicted(entry.pull, knownItems)
              ? confirmedFailure
              : entry.readiness;
          optIns.set(entry.pull, entry.optIn);
          observations.set(entry.pull, readiness);
          ownReadiness.set(entry.pull, entry.ownReadiness);
          if (readiness !== entry.readiness) {
            nextEntries.set(number, { ...entry, readiness });
          }
        }
      }

      // A native stack lands or waits as one unit, so every member of its landing prefix is
      // recorded with the prefix's readiness. Members keep their own readiness in the cache.
      const stackPlans = planQueueStacks(
        [...observations.keys()].flatMap((pull) =>
          pull.open && pull.stack !== null
            ? [
                {
                  prNumber: pull.prNumber,
                  headSha: pull.headSha,
                  baseRef: pull.baseRef,
                  stack: pull.stack,
                  optedIn: optIns.get(pull)?.eligible === true,
                  optedOut: (() => {
                    const decision = optIns.get(pull);
                    return decision?.eligible === false && decision.reason === "opted_out";
                  })(),
                  readiness: ownReadiness.get(pull) ?? observations.get(pull) ?? partialReadiness,
                },
              ]
            : [],
        ),
        { targetRef, active: mode === "active" },
      );
      const stackPrefixed = new Set<number>();
      const openPulls = new Map(
        [...observations.keys()].filter(({ open }) => open).map((pull) => [pull.prNumber, pull]),
      );
      for (const plan of stackPlans) {
        for (const [prNumber, readiness] of plan.readiness) {
          const pull = openPulls.get(prNumber);
          if (pull === undefined) continue;
          observations.set(pull, readiness);
          stackPrefixed.add(prNumber);
        }
      }
      if (stackPlans.length > 0)
        detail.stacks = stackPlans.map((plan) => ({
          number: plan.number,
          members: plan.members.map(({ prNumber }) => prNumber),
          prefix: plan.prefix.map(({ prNumber }) => prNumber),
          ...(plan.blocking === null
            ? {}
            : {
                blocking: {
                  prNumber: plan.blocking.prNumber,
                  reason:
                    "reason" in plan.blocking.readiness ? plan.blocking.readiness.reason : null,
                },
              }),
        }));

      for (const [oid, observed] of ci) {
        if (observed === null) continue;
        const heads = new Set(
          [...observations.keys()]
            .filter((pull) => pull.headSha === oid || (pull.open && pull.mergeCommitSha === oid))
            .map((pull) => pull.headSha),
        );
        const headSha = heads.size === 1 ? (heads.values().next().value ?? null) : null;
        for (const fact of observed.facts) {
          const observation = {
            ...fact,
            repositoryId: this.#repositoryId,
            headSha,
            mergeSha: headSha !== null && headSha !== oid ? oid : null,
          };
          repository.recordCiObservation({
            ...observation,
            id: observationDigest(observation),
            observedAtMs: this.#now(),
          });
        }
      }

      for (const [pull, readiness] of observations) {
        await this.#snapshot(pull, readiness, cleanupDetail);
        closedPending.delete(pull.prNumber);
      }
      const { checkRuns } = this.options;
      if (checkRuns !== undefined && queueCheckRunsAllowed(policy)) {
        syncCheckRuns = async () => {
          const snapshot = repository.loadSnapshot(this.#repositoryId);
          const testing = new Map<
            string,
            {
              readonly batchId: string;
              readonly confirming: boolean;
              readonly startedAtMs: number;
              readonly dependent: boolean;
            }
          >();
          for (const batch of snapshot.batches.values()) {
            if (
              batch.state !== "testing" ||
              !isSpeculativeQueueBatch(batch) ||
              batch.targetRef !== targetRef ||
              batch.baseSha !== base ||
              batch.scenarioId !== mode
            )
              continue;
            const confirming = this.#confirmedBatchId(batch, snapshot) !== null;
            const dependent = batch.predecessor !== undefined;
            for (const { itemId } of batch.members) {
              const existing = testing.get(itemId);
              if (existing !== undefined && (!existing.dependent || dependent)) continue;
              testing.set(itemId, {
                batchId: batch.id,
                confirming,
                startedAtMs: batch.createdAtMs,
                dependent,
              });
            }
          }
          const items = [...snapshot.items.values()];
          const published: Record<string, number> = {};
          const stackViews = this.#stackCheckRunViews(stackPlans);
          for (const [pull, readiness] of observations) {
            if (!pull.open || queueBaseRef(pull) !== targetRef) continue;
            const optIn = optIns.get(pull) ?? null;
            const stackView = stackViews.get(pull.prNumber);
            const tested = items.find(
              (item) =>
                item.prNumber === pull.prNumber &&
                item.headSha === pull.headSha &&
                testing.has(item.id),
            );
            const testedInfo = tested === undefined ? undefined : testing.get(tested.id);
            const effectiveReadiness =
              optIn?.eligible === true && stillEvicted(pull, items) ? confirmedFailure : readiness;
            let conflictContext:
              | Parameters<typeof checkRuns.sync>[0]["conflictContext"]
              | undefined;
            if (
              optIn?.eligible === true &&
              effectiveReadiness.status === "blocked" &&
              effectiveReadiness.reason === "merge_conflict"
            ) {
              if (this.#mergeTreeCache.size > 256) this.#mergeTreeCache.clear();
              const cacheKey = `${base}:${pull.headSha}`;
              let cached = this.#mergeTreeCache.get(cacheKey);
              if (cached === undefined) {
                let mergeResult = await this.options.mirror.mergeTree(
                  base,
                  pull.headSha,
                  this.options.signal,
                );
                if (mergeResult.status === "technical_error") {
                  const transport = await attemptRead("mirror", this.options.mirrorTransport);
                  if (transport !== null) {
                    const fetched = await this.options.mirror.fetch({
                      ...transport,
                      base: { ref: targetRef, sha: base },
                      pulls: [{ prNumber: pull.prNumber, sha: pull.headSha }],
                      ...(this.options.signal && { signal: this.options.signal }),
                    });
                    if (fetched.status === "fetched") {
                      mergeResult = await this.options.mirror.mergeTree(
                        base,
                        pull.headSha,
                        this.options.signal,
                      );
                    }
                  }
                }
                if (mergeResult.status === "clean") {
                  cached = { status: "clean", paths: [] };
                } else if (mergeResult.status === "conflict") {
                  cached = { status: "conflict", paths: mergeResult.paths };
                } else {
                  cached = { status: "unavailable", paths: [] };
                }
                this.#mergeTreeCache.set(cacheKey, cached);
              }
              if (cached?.status === "conflict") {
                conflictContext = {
                  kind: "target_base",
                  baseSha: base,
                  conflictPaths: cached.paths,
                };
              }
            } else if (
              optIn?.eligible === true &&
              testedInfo === undefined &&
              effectiveReadiness.status === "eligible"
            ) {
              const latestConflict = repository.getLatestBatchConflict?.(
                this.#repositoryId,
                targetRef,
                base,
                mode,
                pull.prNumber,
                pull.headSha,
              );
              if (latestConflict !== undefined) {
                conflictContext = {
                  kind: "batch_composition",
                  baseSha: latestConflict.baseSha,
                  batchId: latestConflict.batchId,
                  conflictPaths: latestConflict.conflictPaths,
                  prefixMembers: latestConflict.prefixMembers,
                };
              }
            }
            let advisorDiagnosis: QueueDiagnosisStructuredOutput | undefined;
            if (
              optIn?.eligible === true &&
              effectiveReadiness.status === "blocked" &&
              effectiveReadiness.reason === "singleton_failure_confirmed" &&
              policy.advisor.enabled
            ) {
              const failedContext = repository.getLatestFailedSingletonContext?.(
                this.#repositoryId,
                targetRef,
                pull.prNumber,
                pull.headSha,
              );
              const candidateBatchId = failedContext?.batchId ?? pull.headSha;
              this.options.advisor?.scheduleDiagnosis({
                repository: `${this.options.owner}/${this.options.name}`,
                repositoryId: this.#repositoryId,
                prNumber: pull.prNumber,
                headSha: pull.headSha,
                batchId: candidateBatchId,
                ...(failedContext === undefined
                  ? {}
                  : { candidateShas: failedContext.candidateShas }),
                targetRef,
                model: policy.advisor.model,
                timeoutMs: policy.advisor.timeoutMs,
                maxConcurrent: policy.advisor.maxConcurrent,
                maxPerDay: policy.advisor.maxPerDay,
              });
              if (policy.advisor.publish) {
                advisorDiagnosis = this.options.advisor?.getDiagnosis(
                  this.#repositoryId,
                  pull.prNumber,
                  pull.headSha,
                  candidateBatchId,
                );
              }
            }
            const held =
              barrierMembers.size > 0 &&
              !barrierMembers.has(pull.prNumber) &&
              (testedInfo !== undefined || effectiveReadiness.status === "eligible");
            const result = await attemptRead("check_run", () =>
              checkRuns.sync({
                policy,
                repositoryId: this.#repositoryId,
                prNumber: pull.prNumber,
                headSha: pull.headSha,
                optIn,
                ...(held ? { held } : {}),
                // An eviction recorded in this cycle is shown now, not one poll later.
                readiness: effectiveReadiness,
                testing: testedInfo !== undefined,
                confirming: testedInfo?.confirming === true,
                ...(testedInfo === undefined
                  ? {}
                  : {
                      batchId: testedInfo.batchId,
                      startedAt: new Date(testedInfo.startedAtMs)
                        .toISOString()
                        .replace(/\.\d{3}Z$/u, "Z"),
                    }),
                ...(conflictContext === undefined ? {} : { conflictContext }),
                ...(advisorDiagnosis === undefined ? {} : { advisorDiagnosis }),
                ...(stackView === undefined
                  ? {}
                  : { stack: stackView.context, inStackPrefix: stackView.inPrefix }),
                verify: () => this.#verifyPublication(pull, base, optIn?.eligible === true),
              }),
            );
            if (result !== null) published[result.status] = (published[result.status] ?? 0) + 1;
          }
          if (Object.keys(published).length > 0) detail.checkRuns = published;
        };
      }
      closedListingComplete = reconcile && closed.complete;
      closedUnobserved = closedPending;
      closedPrsComplete = closedListingComplete && closedPending.size === 0;
      if (reconcile && !closedPrsComplete) {
        // The ledger otherwise shows only that closed pull requests are incomplete, not why.
        detail.closedPrs = {
          listingComplete: closed.complete,
          listed: closed.items.length,
          pending: [...closedPending],
        };
      }
      // A pull response can carry an older base SHA. Assembly uses the observed branch tip.
      const baseShaMismatches = [...observations.keys()]
        .filter((pull) => pull.open && pull.baseSha !== base)
        .map((pull) => ({ prNumber: pull.prNumber, reportedBaseSha: pull.baseSha }));
      if (baseShaMismatches.length > 0) detail.baseShaMismatches = baseShaMismatches;
      let prepared: Promise<PreparedCandidates | null> | undefined;
      const cycle: QueueModeCycle = {
        baseSha: base,
        policy,
        requiredChecks: this.#policy?.requiredChecks ?? null,
        startedAtMs,
        prepareCandidates: () =>
          (prepared ??= this.#prepareCandidates(
            base,
            policy,
            observations,
            detail,
            coverageGaps,
            attemptRead,
            startedAtMs,
            offTarget,
            stackPlans,
          )),
        ledgerWorkflowBarrier: () =>
          policy.mode === "active" && policy.workflowChanges === "isolated"
            ? this.#workflowBarrier(
                [],
                this.#barrierFactsUnreadable(observations, offTarget, new Set()),
                policy,
                base,
                startedAtMs,
                detail,
              )
            : [],
        holdWorkflowBarrier: (held, released) => {
          barrierMembers = new Set(held.map(({ prNumber }) => prNumber));
          const recorded = detail.workflowBarrier;
          if (recorded === undefined) return;
          detail.workflowBarrier = {
            ...(recorded as Record<string, unknown>),
            held,
            ...(released.length > 0 ? { released } : {}),
          };
        },
        mirrorTransport: this.options.mirrorTransport,
        localHeads,
        observedMembers,
        detail,
        attemptRead,
        requestWake: (atMs) => {
          this.#wakeAtMs = Math.min(this.#wakeAtMs ?? Infinity, atMs);
        },
        verifySpeculation: (baseSha, members, speculativeMode) =>
          this.#verifySpeculation(baseSha, members, speculativeMode),
        noteStackLanding: (stackNumber, note) => {
          if (note === null) this.#stackNotes.delete(stackNumber);
          else this.#stackNotes.set(stackNumber, note);
        },
      };
      if (await runner.settle(cycle)) await runner.advance(cycle);
      const observationsComplete =
        !coverageGaps.has("open_prs") &&
        !coverageGaps.has("pull_details") &&
        !coverageGaps.has("ci") &&
        !coverageGaps.has("approvals") &&
        !coverageGaps.has("branch_policy");
      if (observationsComplete) {
        for (const [pull, readiness] of observations) {
          // A stack prefix's shared readiness is derived anew each cycle, never cached.
          if (stackPrefixed.has(pull.prNumber)) continue;
          const existing = nextEntries.get(pull.prNumber);
          if (
            existing !== undefined &&
            existing.pull === pull &&
            existing.readiness !== readiness
          ) {
            nextEntries.set(pull.prNumber, { ...existing, readiness });
          }
        }
        this.#cachedObservations = {
          baseSha: base,
          policyDigest,
          entries: nextEntries,
        };
      } else {
        this.#cachedObservations = null;
      }
    } catch (error) {
      this.#cachedObservations = null;
      outcome = signal?.aborted ? "cancelled" : "failed";
      coverageGaps.add(outcome);
      throw error;
    } finally {
      try {
        if (enabled && outcome === "ok") {
          await this.#publishLandings(attemptRead);
          await syncCheckRuns?.();
          await attemptRead("mirror", () => this.#sweepPullPins());
        }
      } finally {
        if (reconcile) {
          detail.closedPrsComplete = closedPrsComplete;
          if (!closedPrsComplete) coverageGaps.add("closed_prs");
        }
        const partial = coverageGaps.size > 0;
        if (partial) detail.coverageGaps = [...coverageGaps];
        if (counts.httpErrors !== undefined && counts.httpErrors.length > 0) {
          const grouped = new Map<
            string,
            {
              readonly endpoint: string;
              readonly status: number | null;
              readonly code?: string;
              count: number;
            }
          >();
          for (const entry of counts.httpErrors) {
            const key = `${entry.endpoint}\0${String(entry.status)}\0${entry.code ?? ""}`;
            const existing = grouped.get(key);
            if (existing !== undefined) existing.count += 1;
            else grouped.set(key, { ...entry, count: 1 });
          }
          detail.httpErrors = [...grouped.values()];
        }
        if (partial && outcome === "ok")
          outcome = api.pauseUntilMs > this.#now() ? "paused" : "partial";
        if (partial) this.options.onIncomplete?.(outcome);
        repository.recordPollCycle({
          http200: counts.http200,
          http304: counts.http304,
          httpErr: counts.httpErr,
          id: cycleId,
          repositoryId: this.#repositoryId,
          targetRef,
          scope: reconcile ? queuePollScopes.reconcile : queuePollScopes.poll,
          startedAtMs,
          finishedAtMs: this.#now(),
          outcome,
          partial,
          detail,
        });
        if (closedListingComplete) {
          this.#reconcileFromMs = Math.max(this.#reconcileFromMs ?? 0, startedAtMs);
          this.#needsReconcile = false;
          this.#closedRetry = new Set(closedUnobserved);
        }
      }
    }
  }

  async #prepareCandidates(
    base: string,
    policy: QueuePolicy,
    observations: Map<ObservedPull, Readiness>,
    detail: Record<string, unknown>,
    coverageGaps: Set<string>,
    attemptRead: AttemptRead,
    startedAtMs: number,
    offTarget: ReadonlySet<number>,
    stackPlans: readonly QueueStackPlan[] = [],
  ): Promise<PreparedCandidates | null> {
    const { api, repository, mirror, targetRef, signal } = this.options;
    const eligible = new Set(
      [...observations]
        .filter(([, readiness]) => readiness.status === "eligible")
        .map(([pull]) => pull.prNumber),
    );
    // Native stack members never enter speculation or the single-PR fast path.
    const stacked = new Set(
      stackPlans.flatMap(({ members }) => members.map(({ prNumber }) => prNumber)),
    );
    const items = [...repository.loadSnapshot(this.#repositoryId).items.values()];
    const queued = items.filter(
      (item) =>
        item.simulated &&
        (item.state === "queued" || (policy.mode === "canary" && item.state === "batched")) &&
        item.baseRef === targetRef &&
        eligible.has(item.prNumber) &&
        !stacked.has(item.prNumber),
    );
    const landable = stackPlans.flatMap((plan) => {
      const topMember = plan.prefix.at(-1);
      const top = items.find(
        (item) =>
          item.simulated &&
          item.state === "queued" &&
          item.baseRef === targetRef &&
          item.prNumber === topMember?.prNumber &&
          item.headSha === topMember.headSha,
      );
      return isLandableQueueStack(plan) && top !== undefined ? [{ plan, top }] : [];
    });
    const isolating = policy.mode === "active" && policy.workflowChanges === "isolated";
    // An opted-in, approved pull request whose required checks are still running may be an
    // isolated workflow change that should already hold the target. Stack members never hold one.
    const awaitingChecks = isolating
      ? [...observations]
          .filter(
            ([pull, readiness]) =>
              pull.open &&
              queueBaseRef(pull) === targetRef &&
              !stacked.has(pull.prNumber) &&
              readiness.status === "blocked" &&
              readiness.reason === "required_check_pending",
          )
          .map(([pull]) => pull)
      : [];
    const transport = await attemptRead("mirror", this.options.mirrorTransport);
    if (transport === null) return null;
    const fetched = await mirror.fetch({
      ...transport,
      base: { ref: targetRef, sha: base },
      pulls: [
        ...[...queued, ...awaitingChecks].map(({ prNumber, headSha }) => ({
          prNumber,
          sha: headSha,
        })),
        ...landable.flatMap(({ plan }) =>
          plan.prefix.map(({ prNumber, headSha }) => ({ prNumber, sha: headSha })),
        ),
      ],
      ...(signal && { signal }),
    });
    detail.mirror = fetched.status;
    if (fetched.status !== "fetched") {
      coverageGaps.add("mirror");
      return null;
    }
    const paths = [];
    const isolated: QueueCandidateInLane[] = [];
    const pulls = new Map([...observations.keys()].map((pull) => [pull.prNumber, pull]));
    const block = async (prNumber: number, readiness: Readiness) => {
      const pull = pulls.get(prNumber);
      if (pull !== undefined) {
        observations.set(pull, readiness);
        await this.#snapshot(pull, readiness, detail);
      }
    };
    for (const item of queued) {
      const changedPaths = await mirror.changedPaths(base, item.headSha, signal);
      if (policy.mode !== "shadow" && changedPaths === null) {
        coverageGaps.add("changed_paths");
        continue;
      }
      if (
        policy.mode !== "shadow" &&
        changedPaths !== null &&
        touchesQueueWorkflows(changedPaths)
      ) {
        if (policy.mode !== "active" || policy.workflowChanges !== "isolated") {
          await block(item.prNumber, workflowBlocked);
          continue;
        }
        // An isolated workflow change lands only at its own exact head, so the queue never
        // rebuilds it on a newer base: the author updates the branch instead.
        const current = await mirror.contains(item.headSha, base, signal);
        if (current === null) {
          coverageGaps.add("changed_paths");
        } else if (!current) {
          await block(item.prNumber, workflowBehindBase);
        } else {
          isolated.push({
            ...item,
            barrier: true,
            cohortLane: queueWorkflowIsolatedPath,
            fastPathAllowed: pulls.get(item.prNumber)?.mergeable === true,
          });
        }
        continue;
      }
      paths.push({ ...item, changedPaths });
    }
    const stacks: QueueStackCandidate[] = [];
    for (const { plan, top } of landable) {
      let touchesWorkflows = false;
      let unreadable = false;
      for (const member of plan.prefix) {
        const changedPaths = await mirror.changedPaths(base, member.headSha, signal);
        if (changedPaths === null) unreadable = true;
        else touchesWorkflows ||= touchesQueueWorkflows(changedPaths);
      }
      if (unreadable) {
        coverageGaps.add("changed_paths");
        continue;
      }
      const members = plan.prefix.map(({ prNumber, headSha }) => ({ prNumber, headSha }));
      const path = touchesWorkflows ? queueWorkflowIsolatedPath : undefined;
      // The whole prefix lands atomically, so a workflow change anywhere decides for every member,
      // through the same write authority as the landing itself.
      const write = queueLandingWriteAuthority({
        workflowChanges: policy.workflowChanges,
        touchesWorkflows,
        request: {
          mode: "stack",
          members,
          candidateSha: top.headSha,
          ...(path === undefined ? {} : { path }),
        },
      });
      if (write === "refused") {
        for (const { prNumber } of members) await block(prNumber, workflowBlocked);
        continue;
      }
      stacks.push({
        top: { ...top, barrier: false, cohortLane: `stack:${String(plan.number)}` },
        stackNumber: plan.number,
        members,
        ...(path === undefined ? {} : { path }),
      });
    }
    if (stacks.length > 0) {
      detail.landableStacks = stacks.map(({ stackNumber, members }) => ({
        number: stackNumber,
        prefix: members.map(({ prNumber }) => prNumber),
      }));
    }
    const lanes = partitionQueueLanes(paths, policy.lanes);
    detail.lanes = lanes.map(({ key, barrier, items, barrierReasons }) => ({
      key,
      barrier,
      members: items.map(({ prNumber }) => prNumber),
      ...(barrierReasons && { barrier_reason: barrierReasons }),
    }));
    detail.barrier_reason = lanes.flatMap(({ barrierReasons }) => barrierReasons ?? []);
    detail.submoduleOrLfsConfig = paths
      .filter(({ changedPaths }) =>
        changedPaths?.some((path) => /(?:^|\/)[.]git(?:modules|attributes)$/u.test(path)),
      )
      .map(({ prNumber }) => prNumber);
    const candidates = lanes.flatMap(({ key, barrier, items }) =>
      items.map((item) => ({
        ...item,
        barrier,
        cohortLane: key,
        fastPathAllowed: pulls.get(item.prNumber)?.mergeable === true,
      })),
    );
    if (isolated.length > 0) detail.workflowIsolated = isolated.map(({ prNumber }) => prNumber);
    // A barrier must be able to land once its checks pass: GitHub already reports it mergeable,
    // and the target branch's approval rule that the landing enforces is satisfied at its head.
    const holding: ObservedPull[] = [];
    // Pull requests this cycle read as definitely unable to hold, as opposed to unreadable.
    const refused = new Set<number>();
    for (const { prNumber } of isolated.filter(({ fastPathAllowed }) => fastPathAllowed)) {
      const pull = pulls.get(prNumber);
      if (pull !== undefined) holding.push(pull);
    }
    for (const pull of awaitingChecks) {
      const changedPaths = await mirror.changedPaths(base, pull.headSha, signal);
      if (changedPaths === null) continue;
      if (!touchesQueueWorkflows(changedPaths)) {
        refused.add(pull.prNumber);
        continue;
      }
      const current = await mirror.contains(pull.headSha, base, signal);
      // Telling the author now saves a CI run that could never land at this head.
      if (current === false) await block(pull.prNumber, workflowBehindBase);
      else if (current === true && pull.mergeable === true) holding.push(pull);
    }
    const approved: ObservedPull[] = [];
    for (const pull of holding) {
      const approvals = await attemptRead("approvals", () =>
        observeApprovals(api, this.#root, pull, this.#policy),
      );
      if (approvals?.complete !== true) continue;
      if (approvals.satisfied === true) approved.push(pull);
      else if (approvals.satisfied === false) refused.add(pull.prNumber);
    }
    const barrier = isolating
      ? this.#workflowBarrier(
          approved,
          this.#barrierFactsUnreadable(observations, offTarget, refused),
          policy,
          base,
          startedAtMs,
          detail,
        )
      : [];
    return { candidates, paths, stacks, isolated, barrier };
  }

  /**
   * Whether this cycle cannot tell if a pull request that held with this head may still hold, as
   * opposed to a definite no: a read admission refusal, a base branch other than the target, a
   * closed pull request, a finished queue item, a new head, or blocked readiness other than
   * pending checks. A pull request missing only because its read failed stays unreadable.
   */
  #barrierFactsUnreadable(
    observations: ReadonlyMap<ObservedPull, Readiness>,
    offTarget: ReadonlySet<number>,
    refused: ReadonlySet<number>,
  ): (prNumber: number, heldHeadSha: string) => boolean {
    const pulls = new Map([...observations.keys()].map((pull) => [pull.prNumber, pull]));
    const items = [...this.options.repository.loadSnapshot(this.#repositoryId).items.values()];
    return (prNumber, heldHeadSha) => {
      if (refused.has(prNumber) || offTarget.has(prNumber)) return false;
      const pull = pulls.get(prNumber);
      if (pull === undefined) {
        const held = items.filter(
          (item) => item.prNumber === prNumber && item.headSha === heldHeadSha,
        );
        return held.length === 0 || held.some(({ state }) => !terminalQueueItemStates.has(state));
      }
      if (
        !pull.open ||
        queueBaseRef(pull) !== this.options.targetRef ||
        pull.headSha !== heldHeadSha
      ) {
        return false;
      }
      const readiness = observations.get(pull);
      return readiness?.status !== "blocked" || readiness.reason === "required_check_pending";
    };
  }

  /**
   * Bounds the hold of each pull request on the current target tip by
   * `queue.speculation.maxWaitMs`, the longest the queue waits for required checks. The window
   * opens at the first poll cycle in which the pull request held the barrier on this tip, as the
   * ledger records it, so neither a restart nor a new head of the same pull request extends it. A
   * new window opens once the tip moves, or after the pull request held nothing on this tip for
   * twice the bound.
   */
  #workflowBarrier(
    admitted: readonly ObservedPull[],
    unreadable: (prNumber: number, heldHeadSha: string) => boolean,
    policy: QueuePolicy,
    baseSha: string,
    startedAtMs: number,
    detail: Record<string, unknown>,
  ): readonly QueueWorkflowBarrier[] {
    const nowMs = this.#now();
    const windowMs = policy.speculation.maxWaitMs;
    // Per pull request: when its window on this tip opened, and the head it last held with.
    const windows = new Map<number, { openedAtMs: number; headSha: string; lastAtMs: number }>();
    const { lastEvaluatedAtMs, holds } = this.options.repository.listWorkflowBarrierHolds({
      repositoryId: this.#repositoryId,
      targetRef: this.options.targetRef,
      baseSha,
      sinceMs: startedAtMs - 2 * windowMs,
    });
    for (const hold of holds) {
      const known = windows.get(hold.prNumber);
      const latest = known === undefined || hold.lastHeldAtMs > known.lastAtMs;
      windows.set(hold.prNumber, {
        openedAtMs: Math.min(known?.openedAtMs ?? hold.firstHeldAtMs, hold.firstHeldAtMs),
        headSha: latest ? hold.headSha : known.headSha,
        lastAtMs: latest ? hold.lastHeldAtMs : known.lastAtMs,
      });
    }
    const holding: { prNumber: number; headSha: string; unreadable?: true }[] = admitted.map(
      ({ prNumber, headSha }) => ({ prNumber, headSha }),
    );
    // Only an unbroken hold continues: one that held in the latest cycle that evaluated the
    // barrier on this tip. Once released, a pull request must be admitted on readable facts again.
    for (const [prNumber, { headSha, lastAtMs }] of windows) {
      if (holding.some((entry) => entry.prNumber === prNumber)) continue;
      if (lastAtMs === lastEvaluatedAtMs && unreadable(prNumber, headSha)) {
        holding.push({ prNumber, headSha, unreadable: true });
      }
    }
    const barrier: QueueWorkflowBarrier[] = [];
    const expired: { readonly prNumber: number; readonly headSha: string }[] = [];
    for (const { prNumber, headSha, unreadable: kept } of holding) {
      const untilMs = (windows.get(prNumber)?.openedAtMs ?? startedAtMs) + windowMs;
      if (nowMs >= untilMs) expired.push({ prNumber, headSha });
      else barrier.push({ prNumber, headSha, untilMs, ...(kept ? { unreadable: kept } : {}) });
    }
    // Recorded even when empty: an evaluation that held nothing ends every unbroken hold.
    detail.workflowBarrier = {
      baseSha,
      held: barrier,
      ...(expired.length > 0 ? { expired } : {}),
    };
    // The bound releases the hold even when GitHub stays silent.
    for (const { untilMs } of barrier)
      this.#wakeAtMs = Math.min(this.#wakeAtMs ?? untilMs, untilMs);
    return barrier;
  }
}
