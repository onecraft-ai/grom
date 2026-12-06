import { createHash, createPrivateKey, randomUUID } from "node:crypto";
import { mkdir, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { GitHubInstallationTokenProvider } from "./github-app.js";
import { InstallationGitHubRestApi } from "./github-publication.js";
import { loadInstanceConfig, resolveGromConfig } from "./grom-config.js";
import { createLogger } from "./logger.js";
import { evaluateQueueOptIn } from "./queue-authority.js";
import { publishQueueCheckRun, queueCheckRunPermissions } from "./queue-check-run.js";
import { loadQueueConfig, type QueueConfig } from "./queue-config.js";
import {
  type QueueCommandDelivery,
  QueueDeliveryConsumer,
  queueDeliveryReasonCodes,
  type QueueDeliverySettlement,
  type QueueWake,
  QueueWakeSignal,
} from "./queue-delivery-consumer.js";
import {
  createQueueFlightRecorder,
  type QueueFlightRecorder,
  queueFlightLogDirectory,
} from "./queue-flight-recorder.js";
import {
  id,
  type ObservedPull,
  object,
  observeApprovals,
  observeBranchPolicy,
  observeCi,
  parsePull,
  pullNumbers,
  read,
  sha,
  string,
} from "./queue-github-observations.js";
import { QueueGitHubFatal, QueueGitHubPaused, QueueGitHubPoller } from "./queue-github-poller.js";
import { QueueGitMirror } from "./queue-git-mirror.js";
import { partitionQueueLanes } from "./queue-lanes.js";
import {
  createGitHubQueueLandingObserver,
  createGitHubQueueRefReader,
  GitHubQueueRefTransport,
  isQueueLandingActive,
  QueueLander,
  type QueueLandingOutcome,
  QueueLandingTokenProvider,
  queueLandingIntentId,
  queueLandingModes,
} from "./queue-landing.js";
import {
  evaluateQueueEligibility,
  planQueueBatch,
  shadowBatchScenarioIds,
  shadowBatchSizes,
} from "./queue-policy.js";
import {
  gateQueueReadiness,
  parseQueueLabels,
  QueueCheckRunSync,
  QueueCommandLedger,
  QueueExactBasePolicy,
  queueMutationsAllowed,
  type QueuePolicy,
  queueReadOnlyApi,
} from "./queue-runtime-policy.js";
import {
  type QueueAssemblyStep,
  type QueueEvent,
  type QueueEventBody,
  type QueueItemRecord,
  shadowQueueAttemptKind,
  terminalQueueItemStates,
} from "./queue-state-machine.js";
import { assertHostVisiblePath, resolveHostStatePath } from "./runtime-paths.js";
import {
  queueOutboxStatuses,
  queuePollScopes,
  type QueueRepository,
} from "./storage/queue-repository.js";
import { openQueueRepository } from "./storage/queue-sqlite-repository.js";

type Readiness = ReturnType<typeof evaluateQueueEligibility>;
type BranchPolicy = Awaited<ReturnType<typeof observeBranchPolicy>>["policy"];
type Ci = Awaited<ReturnType<typeof observeCi>>;
type Candidate = QueueItemRecord & { readonly barrier: boolean; readonly cohortLane: string };
type MirrorTransport = Pick<Parameters<QueueGitMirror["fetch"]>[0], "remote" | "credentials">;
type RunnerLander = Pick<QueueLander, "reconcile" | "selectFastPath" | "land">;

interface FastPathAttempt {
  readonly prNumber?: number;
  readonly outcome?: QueueLandingOutcome;
  readonly skipped: readonly { readonly prNumber: number; readonly reason: string }[];
}

// Fast-path landings of one `(base, pull request, head)` that GitHub may refuse before it is
// skipped until the base or the head moves.
const fastPathAttempts = 3;

/**
 * The reason a landing refusal concerns only its own candidate, so the next queued pull request
 * may still land in this cycle; null when the outcome is about the target branch itself (it
 * moved, its state is unknown, its policy forbids landing, or GitHub refused the update).
 */
function candidateRefusal(outcome: QueueLandingOutcome): string | null {
  switch (outcome.status) {
    case "blocked":
      return outcome.reason === "missing_approval" ? "blocked:missing_approval" : null;
    case "superseded":
    case "invalid_candidate":
      return `${outcome.status}:${outcome.reason}`;
    case "not_ready":
      return outcome.reason === "merge_policy_unreadable" ? null : `not_ready:${outcome.reason}`;
    case "checks_unsatisfied":
      return `checks_unsatisfied:${outcome.gate.status}`;
    default:
      return null;
  }
}

const partialReadiness = { status: "unknown", reason: "coverage_partial" } as const;
// GitHub timestamps have second precision, and changes can become visible during the crawl.
const closedReconcileOverlapMs = 5_000;

function observationDigest(fact: object): string {
  return createHash("sha256").update(JSON.stringify(fact)).digest("hex");
}

export class QueueShadowRunner {
  readonly #repositoryId: string;
  readonly #root: string;
  readonly #now: () => number;
  #lastBase: string | null = null;
  #policy: BranchPolicy = null;
  #reconcileFromMs: number | null = null;

  constructor(
    private readonly options: {
      readonly owner: string;
      readonly name: string;
      readonly repositoryId: number;
      readonly targetRef: string;
      readonly api: QueueGitHubPoller;
      readonly repository: QueueRepository;
      readonly mirror: QueueGitMirror;
      readonly flight: QueueFlightRecorder;
      readonly mirrorTransport: () => Promise<MirrorTransport>;
      readonly recentClosedMs: number;
      readonly reconciledFromMs?: number | null;
      readonly onIncomplete?: (outcome: string) => void;
      readonly signal?: AbortSignal;
      readonly now?: () => number;
      /** Exact-base `.grom/grom.yaml` queue policy; without it every pull request is observed. */
      readonly queuePolicy?: { resolve(baseSha: string): Promise<QueuePolicy> };
      readonly commands?: QueueCommandLedger;
      /** Consulted only when the resolved policy allows mutations. */
      readonly checkRuns?: QueueCheckRunSync;
      /** The instance `admission.commandActors` list for queue command authorization. */
      readonly commandActors?: readonly string[];
      /**
       * Hosted runtimes only. Consulted only while the exact-base policy resolves to `active`;
       * without it the runner never advances the target branch.
       */
      readonly lander?: RunnerLander;
      /** Reports every landing and reconciliation outcome. */
      readonly onLanding?: (outcome: QueueLandingOutcome) => void;
    },
  ) {
    this.#repositoryId = String(options.repositoryId);
    this.#root = `/repos/${options.owner}/${options.name}`;
    this.#now = options.now ?? Date.now;
    this.#reconcileFromMs = options.reconciledFromMs ?? null;
  }

  #record(body: QueueEventBody, eventId: string = randomUUID()): void {
    const { repository, flight } = this.options;
    const event: QueueEvent = {
      ...body,
      eventId,
      observedAtMs: this.#now(),
      repositoryId: this.#repositoryId,
      simulated: true,
    };
    const result = repository.appendEvent(event);
    if (result.status === "appended") flight.record({ seq: result.seq, event, plan: result.plan });
  }

  #snapshot(pull: ObservedPull, readiness: Readiness): void {
    const { repository } = this.options;
    const { prNumber, headSha, baseRef, draft, mergeableState, mergedAtMs } = pull;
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
    this.#record(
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
    );
  }

  async #assemble(
    baseSha: string,
    candidates: readonly Candidate[],
    size: (typeof shadowBatchSizes)[number],
  ): Promise<void> {
    const { repository, mirror, signal, targetRef } = this.options;
    const members = candidates.map(({ id }) => id);
    const batchId = createHash("sha256")
      .update(JSON.stringify([this.#repositoryId, targetRef, baseSha, size, members]))
      .digest("hex");
    if (repository.loadSnapshot().batches.has(batchId)) return;
    const lane = candidates[0]?.cohortLane ?? "fifo";
    const authorDateMs = this.#now();
    this.#record({
      kind: "batch_assembly_started",
      payload: {
        batchId,
        targetRef,
        baseSha,
        authorDateMs,
        memberItemIds: members,
        scenarioId: shadowBatchScenarioIds[size],
        attemptKind: shadowQueueAttemptKind,
        laneKey: candidates.every(({ cohortLane }) => cohortLane === lane) ? lane : "mixed",
        parentBatchId: null,
        depth: 0,
      },
    });
    const steps: QueueAssemblyStep[] = [];
    let tip = baseSha;
    let treeSha = baseSha;
    let ortDurationMs = 0;
    try {
      for (const [position, member] of candidates.entries()) {
        const result = await mirror.assembleStep({
          baseSha: tip,
          headSha: member.headSha,
          batchId,
          authorDateMs,
          prNumbers: candidates.slice(0, position + 1).map(({ prNumber }) => prNumber),
          ...(signal && { signal }),
        });
        ortDurationMs += result.ortDurationMs;
        steps.push({
          outcome: result.status,
          ortDurationMs: result.ortDurationMs,
          ...(result.status === "conflict" ? { conflictPaths: result.paths } : {}),
        });
        if (result.status !== "clean") {
          this.#record({
            kind: result.status === "conflict" ? "batch_conflicted" : "batch_assembly_failed",
            payload: { batchId, ortDurationMs, steps },
          });
          return;
        }
        tip = result.commitOid;
        treeSha = result.treeOid;
      }
      this.#record({
        kind: "batch_built",
        payload: { batchId, treeSha, batchSha: tip, ortDurationMs, steps },
      });
    } finally {
      await mirror.releaseBatch(batchId);
    }
  }

  async finishInterruptedAttempts(): Promise<void> {
    for (const batch of this.options.repository.loadSnapshot().batches.values()) {
      if (batch.repositoryId !== this.#repositoryId || batch.attemptKind !== shadowQueueAttemptKind)
        continue;
      if (batch.state === "assembling") {
        this.#record({
          kind: "batch_assembly_failed",
          payload: { batchId: batch.id, ortDurationMs: null, steps: [] },
        });
        await this.options.mirror.releaseBatch(batch.id);
      }
    }
  }

  /**
   * Resolves landing intents left by a crash or a lost response against the live target ref.
   * Reconciliation only reads GitHub, so it runs at startup whatever the current policy is.
   * Returns whether no intent remains unresolved.
   */
  async reconcileLandings(): Promise<boolean> {
    const { lander, onLanding } = this.options;
    if (lander === undefined) return true;
    const result = await lander.reconcile();
    for (const outcome of result.outcomes) onLanding?.(outcome);
    return result.ready;
  }

  /**
   * The landing identity for a fast-path attempt on `(base, pull request, head)`. A refusal or an
   * update that never reached GitHub allows a bounded number of new attempts; any other recorded
   * landing is reported again instead of being retried. Null once every attempt was refused.
   */
  #fastPathBatchId(baseSha: string, member: Candidate): string | null {
    const { repository, targetRef } = this.options;
    const digest = createHash("sha256")
      .update(
        JSON.stringify([this.#repositoryId, targetRef, baseSha, member.prNumber, member.headSha]),
      )
      .digest("hex");
    for (let attempt = 1; attempt <= fastPathAttempts; attempt++) {
      const batchId = `fast-path-${digest}-${attempt}`;
      const prior = repository.getOutboxIntent(queueLandingIntentId(this.#repositoryId, batchId));
      if (
        prior === undefined ||
        (prior.status !== queueOutboxStatuses.notApplied &&
          prior.status !== queueOutboxStatuses.rejected)
      ) {
        return batchId;
      }
    }
    return null;
  }

  /**
   * Lands at most one queued pull request per cycle on the fast path: a single member already
   * green on the current base lands at its own head. Each landing re-verifies GitHub live. A
   * candidate whose attempts are exhausted, or whose landing was refused for reasons of its own,
   * is skipped so it never stalls the rest of the queue; an outcome about the target ends the
   * cycle.
   */
  async #landFastPath(
    lander: RunnerLander,
    baseSha: string,
    candidates: readonly Candidate[],
    nowMs: number,
  ): Promise<FastPathAttempt> {
    const { targetRef, signal, onLanding } = this.options;
    const skipped: { prNumber: number; reason: string }[] = [];
    let remaining = candidates;
    while (remaining.length > 0) {
      signal?.throwIfAborted();
      const [member] = planQueueBatch(remaining, { nowMs, agingStepMs: 60_000, size: 1 }).members;
      if (member === undefined) break;
      remaining = remaining.filter(({ id }) => id !== member.id);
      const batchId = this.#fastPathBatchId(baseSha, member);
      if (batchId === null) {
        skipped.push({ prNumber: member.prNumber, reason: "attempts_exhausted" });
        continue;
      }
      const members = [{ prNumber: member.prNumber, headSha: member.headSha }];
      const selection = await lander.selectFastPath({ targetBranch: targetRef, baseSha, members });
      if (!selection.eligible) {
        skipped.push({ prNumber: member.prNumber, reason: selection.reason });
        // Every later candidate would see the same moved base.
        if (selection.reason === "base_moved") break;
        continue;
      }
      const outcome = await lander.land({
        batchId,
        targetBranch: targetRef,
        baseSha,
        candidateSha: selection.candidateSha,
        mode: queueLandingModes.fastPath,
        members,
      });
      onLanding?.(outcome);
      const own = candidateRefusal(outcome);
      if (own === null) return { prNumber: member.prNumber, outcome, skipped };
      skipped.push({ prNumber: member.prNumber, reason: own });
    }
    return { skipped };
  }

  /**
   * Re-reads the base tip, the exact-base policy, and the pull request immediately before a check
   * run write. The write proceeds only when GitHub still shows the observed head on the observed
   * base under a policy that allows mutations, with the same opt-in decision.
   */
  async #verifyPublication(pull: ObservedPull, baseSha: string, optedIn: boolean) {
    const { api, queuePolicy, targetRef, commands } = this.options;
    if (queuePolicy === undefined) return false;
    const branch = `${this.#root}/branches/${encodeURIComponent(targetRef)}`;
    const tip = await read(api, branch, (body) => sha(object(object(body).commit).sha));
    if (tip !== baseSha) return false;
    const policy = await queuePolicy.resolve(tip);
    if (!queueMutationsAllowed(policy)) return false;
    const live = await read(api, `${this.#root}/pulls/${pull.prNumber}`, (body) => ({
      pull: parsePull(body),
      labels: parseQueueLabels(body),
    }));
    if (
      !live.pull.open ||
      live.pull.headSha !== pull.headSha ||
      live.pull.baseRef !== targetRef ||
      live.pull.baseRepositoryId !== this.options.repositoryId
    ) {
      return false;
    }
    const decision = evaluateQueueOptIn({
      config: { queue: policy },
      prHeadSha: live.pull.headSha,
      labels: live.labels,
      commands: commands?.facts(pull.prNumber) ?? [],
    });
    return decision.eligible === optedIn;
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
  async applyCommands(commands: readonly QueueCommandDelivery[]): Promise<{
    readonly settlements: Map<string, QueueDeliverySettlement>;
    readonly deferred: Set<string>;
    readonly paused: boolean;
  }> {
    const { signal } = this.options;
    const settlements = new Map<string, QueueDeliverySettlement>();
    const deferred = new Set<string>();
    for (const command of commands) {
      signal?.throwIfAborted();
      if (command.repositoryId !== this.#repositoryId) continue;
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
        pull.baseRef === this.options.targetRef &&
        pull.baseRepositoryId === this.options.repositoryId
      ) {
        currentHeadSha = pull.headSha;
      }
    }
    return ledger.apply({
      api: queueReadOnlyApi(api),
      commandActors,
      command,
      currentHeadSha,
      headHistory: repository.listPrHeadObservations(this.#repositoryId, command.prNumber),
    });
  }

  async cycle(reconcile: boolean, counts: { http200: number; http304: number; httpErr: number }) {
    const { api, repository, mirror, targetRef, signal } = this.options;
    const cycleId = randomUUID();
    const startedAtMs = this.#now();
    // Barrier diagnostics stay present when a cycle ends before lane planning.
    const detail: Record<string, unknown> = { barrier_reason: [] };
    api.pruneCache();
    const coverageGaps = new Set<string>();
    let closedPrsComplete = false;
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
      if (base !== null && base !== this.#lastBase) {
        this.#record({ kind: "base_advanced", payload: { targetRef, sha: base } });
        this.#lastBase = base;
      }
      // Policy comes from the exact observed base. An unreadable or invalid policy fails closed:
      // no pull request becomes eligible and nothing is published.
      const policySource = this.options.queuePolicy;
      const policy =
        policySource === undefined || base === null
          ? null
          : await attemptRead("queue_config", () => policySource.resolve(base));
      if (policySource !== undefined) {
        detail.queuePolicy = "unavailable";
        if (policy !== null) detail.queuePolicy = policy.enabled ? policy.mode : "disabled";
      }
      // Only an `active` exact-base policy lands. Unresolved intents are reconciled first, and
      // nothing is assembled or landed on top of a target state that is still unknown.
      const { lander } = this.options;
      const landing =
        lander !== undefined && policy !== null && isQueueLandingActive(policy) ? lander : null;
      let landingReady = false;
      if (landing !== null) {
        const reconciled = await attemptRead("landing", () => this.reconcileLandings());
        landingReady = reconciled === true;
        detail.landingReady = landingReady;
      }
      if (reconcile || this.#policy === null) {
        const result = await attemptRead("branch_policy", () =>
          observeBranchPolicy(api, this.#root, targetRef),
        );
        this.#policy = result?.policy ?? null;
        if (!result?.complete) coverageGaps.add("branch_policy");
      }
      const filters = `base=${encodeURIComponent(targetRef)}&direction=desc`;
      const open = await api.pages(
        `${this.#root}/pulls?state=open&${filters}&sort=created`,
        pullNumbers,
      );
      if (!open.complete) coverageGaps.add("open_prs");
      const cutoff =
        this.#reconcileFromMs === null
          ? startedAtMs - this.options.recentClosedMs
          : this.#reconcileFromMs - closedReconcileOverlapMs;
      const closed = reconcile
        ? await api.pages(`${this.#root}/pulls?state=closed&${filters}&sort=updated`, pullNumbers, {
            cutoffMs: cutoff,
            number: (pull) => pull.number,
            updatedAtMs: (pull) => pull.updatedAtMs,
          })
        : { items: [], complete: true };
      const closedPending = new Set(
        closed.items.filter((pull) => pull.updatedAtMs >= cutoff).map((pull) => pull.number),
      );
      const numbers = new Set([...open.items.map((pull) => pull.number), ...closedPending]);
      for (const item of repository.loadSnapshot().items.values()) {
        if (item.repositoryId === this.#repositoryId && !terminalQueueItemStates.has(item.state))
          numbers.add(item.prNumber);
      }

      const ci = new Map<string, Ci | null>();
      const observations = new Map<ObservedPull, Readiness>();
      const optIns = new Map<ObservedPull, ReturnType<typeof gateQueueReadiness>["optIn"]>();
      for (const number of numbers) {
        const path = `${this.#root}/pulls/${number}`;
        const details = await attemptRead("pull_details", () =>
          read(api, path, (body) => {
            const value = parsePull(body);
            if (value.prNumber !== number || value.baseRepositoryId !== this.options.repositoryId) {
              throw new Error("Queue pull identity mismatch");
            }
            return { pull: value, labels: parseQueueLabels(body) };
          }),
        );
        if (details === null) continue;
        const { pull, labels } = details;
        if (pull.baseRef !== targetRef) {
          this.#snapshot(
            pull,
            pull.open ? partialReadiness : { status: "blocked", reason: "closed" },
          );
          closedPending.delete(number);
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
        const mergeability =
          pull.mergeable === false || pull.mergeableState === "dirty"
            ? "conflict"
            : pull.mergeable === true && pull.mergeableState === "behind"
              ? "behind"
              : pull.mergeable === true &&
                  ["clean", "blocked", "unstable"].includes(pull.mergeableState ?? "")
                ? "clean"
                : "pending";
        let readiness = evaluateQueueEligibility({
          open: pull.open,
          draft: pull.draft,
          mergeability,
          coverageComplete: base !== null && open.complete && !!observed?.checksComplete,
          requiredChecks: this.#policy?.requiredChecks ?? null,
          approvalsSatisfied: approvals?.satisfied ?? null,
          checks: observed?.readinessChecks ?? [],
          simulateBehindBase: true,
        });
        if (
          readiness.status === "eligible" &&
          (pull.mergeableState === "blocked" || pull.mergeableState === "unstable")
        ) {
          readiness = { status: "unknown", reason: "mergeability_pending" };
        }
        if (policySource !== undefined) {
          if (policy === null) {
            if (readiness.status === "eligible") readiness = partialReadiness;
          } else {
            const gated = gateQueueReadiness({
              policy,
              open: pull.open,
              headSha: pull.headSha,
              labels,
              commands: this.options.commands?.facts(pull.prNumber) ?? [],
              readiness,
            });
            readiness = gated.readiness;
            optIns.set(pull, gated.optIn);
          }
        }
        observations.set(pull, readiness);
      }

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
        this.#snapshot(pull, readiness);
        closedPending.delete(pull.prNumber);
      }
      const { checkRuns } = this.options;
      if (policy !== null && base !== null && checkRuns !== undefined) {
        const published: Record<string, number> = {};
        for (const [pull, readiness] of observations) {
          if (!pull.open || pull.baseRef !== targetRef) continue;
          const optIn = optIns.get(pull) ?? null;
          const result = await attemptRead("check_run", () =>
            checkRuns.sync({
              policy,
              repositoryId: this.#repositoryId,
              prNumber: pull.prNumber,
              headSha: pull.headSha,
              optIn,
              readiness,
              verify: () => this.#verifyPublication(pull, base, optIn?.eligible === true),
            }),
          );
          if (result !== null) published[result.status] = (published[result.status] ?? 0) + 1;
        }
        if (Object.keys(published).length > 0) detail.checkRuns = published;
      }
      closedPrsComplete = reconcile && closed.complete && closedPending.size === 0;
      if (base === null) return;
      if (landing !== null && !landingReady) return;
      // A pull response can carry an older base SHA. Assembly uses the observed branch tip.
      const baseShaMismatches = [...observations.keys()]
        .filter((pull) => pull.open && pull.baseSha !== base)
        .map((pull) => ({ prNumber: pull.prNumber, reportedBaseSha: pull.baseSha }));
      if (baseShaMismatches.length > 0) detail.baseShaMismatches = baseShaMismatches;
      const eligible = new Set(
        [...observations]
          .filter(([, readiness]) => readiness.status === "eligible")
          .map(([pull]) => pull.prNumber),
      );
      const queued = [...repository.loadSnapshot().items.values()].filter(
        (item) =>
          item.simulated &&
          item.repositoryId === this.#repositoryId &&
          item.state === "queued" &&
          item.baseRef === targetRef &&
          eligible.has(item.prNumber),
      );
      const transport = await attemptRead("mirror", this.options.mirrorTransport);
      if (transport === null) return;
      const fetched = await mirror.fetch({
        ...transport,
        base: { ref: targetRef, sha: base },
        pulls: queued.map(({ prNumber, headSha }) => ({ prNumber, sha: headSha })),
        ...(signal && { signal }),
      });
      detail.mirror = fetched.status;
      if (fetched.status !== "fetched") {
        coverageGaps.add("mirror");
        return;
      }
      const paths = [];
      for (const item of queued) {
        paths.push({
          ...item,
          changedPaths: await mirror.changedPaths(base, item.headSha, signal),
        });
      }
      const lanes = partitionQueueLanes(paths);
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
        items.map((item) => ({ ...item, barrier, cohortLane: key })),
      );
      if (landing !== null) {
        const landed = await attemptRead("landing", () =>
          this.#landFastPath(landing, base, candidates, startedAtMs),
        );
        if (landed !== null) detail.landing = landed;
        // The target moved: the next cycle observes the new base before assembling anything.
        if (landed?.outcome?.status === "landed") return;
      }
      for (const size of shadowBatchSizes) {
        let remaining = candidates;
        while (remaining.length > 0) {
          signal?.throwIfAborted();
          const { members } = planQueueBatch(remaining, {
            nowMs: startedAtMs,
            agingStepMs: 60_000,
            size,
          });
          await this.#assemble(base, members, size);
          const selected = new Set(members.map(({ id }) => id));
          remaining = remaining.filter(({ id }) => !selected.has(id));
        }
      }
    } catch (error) {
      outcome = signal?.aborted ? "cancelled" : "failed";
      coverageGaps.add(outcome);
      throw error;
    } finally {
      if (reconcile) {
        detail.closedPrsComplete = closedPrsComplete;
        if (!closedPrsComplete) coverageGaps.add("closed_prs");
      }
      const partial = coverageGaps.size > 0;
      if (partial) detail.coverageGaps = [...coverageGaps];
      if (partial && outcome === "ok")
        outcome = api.pauseUntilMs > this.#now() ? "paused" : "partial";
      if (partial) this.options.onIncomplete?.(outcome);
      repository.recordPollCycle({
        ...counts,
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
      if (closedPrsComplete)
        this.#reconcileFromMs = Math.max(this.#reconcileFromMs ?? 0, startedAtMs);
    }
  }
}

async function prepareQueueDatabase(config: Pick<QueueConfig, "statePath">): Promise<string> {
  await mkdir(config.statePath, { recursive: true, mode: 0o700 });
  const statePath = resolveHostStatePath({ GROM_HOST_STATE_PATH: config.statePath });
  const database = join(config.statePath, "queue", "grom-queue.sqlite");
  assertHostVisiblePath(database, statePath, "Queue database");
  await mkdir(dirname(database), { mode: 0o700, recursive: true });
  return database;
}

/** A queue runtime hosted by `grom serve`, which owns the ledger and feeds it webhooks. */
export interface HostedQueueRuntime {
  readonly repository: QueueRepository;
  /** Called by the webhook receiver after it records a pending queue delivery. */
  notify(): void;
  start(onStopped: (error: unknown) => void): void;
  close(): Promise<void>;
}

/** The GitHub App identity `grom serve` already runs as. */
export interface QueueHostApp {
  readonly appId: string;
  readonly installationId: string;
  readonly privateKeyPath: string;
}

/**
 * Opens the queue ledger for `grom serve` when the operator configured the queue runtime
 * (`GROM_QUEUE_MODE`); otherwise returns undefined and serve runs exactly as without the queue.
 * A hosted queue shares serve's GitHub App: the standalone `GROM_QUEUE_GITHUB_*` overrides only
 * serve `grom queue serve`, and the webhooks it consumes reach serve's App alone.
 */
export async function openHostedQueueRuntime(
  app: QueueHostApp,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<HostedQueueRuntime | undefined> {
  if (environment.GROM_QUEUE_MODE === undefined) return undefined;
  const config = loadQueueConfig({
    ...environment,
    GROM_QUEUE_GITHUB_APP_ID: app.appId,
    GROM_QUEUE_GITHUB_INSTALLATION_ID: app.installationId,
    GROM_QUEUE_GITHUB_APP_PRIVATE_KEY_PATH: app.privateKeyPath,
  });
  const repository = await openQueueRepository(await prepareQueueDatabase(config));
  const wake = new QueueWakeSignal();
  const controller = new AbortController();
  let running: Promise<void> | undefined;
  return {
    repository,
    notify: () => wake.notify(),
    start(onStopped) {
      const host = { repository, wake };
      running ??= serveQueueShadow(config, controller.signal, host).catch(onStopped);
    },
    async close() {
      controller.abort();
      try {
        await running;
      } finally {
        await repository.close();
      }
    },
  };
}

/** Hosts the queue runtime inside a process that already owns the ledger and receives webhooks. */
export interface QueueRuntimeHost {
  /** The ledger owned by the host process; the runtime neither opens nor closes it. */
  readonly repository: QueueRepository;
  /** Notified by the webhook receiver whenever a pending queue delivery is recorded. */
  readonly wake: QueueWakeSignal;
}

export async function serveQueueShadow(
  config: QueueConfig,
  signal: AbortSignal,
  host?: QueueRuntimeHost,
): Promise<void> {
  const logger = createLogger();
  const instanceConfig = loadInstanceConfig();
  const { commandActors } = resolveGromConfig(instanceConfig, undefined).config.admission;
  let privateKey: ReturnType<typeof createPrivateKey>;
  {
    await using keyFile = await open(config.privateKeyPath, "r");
    const metadata = await keyFile.stat();
    if (!metadata.isFile() || (metadata.mode & 0o077) !== 0) {
      throw new Error("Queue App private key must be a private regular file");
    }
    privateKey = createPrivateKey(await keyFile.readFile());
  }
  if (privateKey.asymmetricKeyType !== "rsa")
    throw new Error("Queue requires an RSA App private key");
  const database = await prepareQueueDatabase(config);
  const statePath = resolveHostStatePath({ GROM_HOST_STATE_PATH: config.statePath });
  const directory = queueFlightLogDirectory(config.statePath);
  assertHostVisiblePath(directory, statePath, "Queue flight recorder");
  assertHostVisiblePath(
    config.mirrorDirectory,
    statePath,
    "Queue mirror directory",
    "outside-snapshots",
  );
  const repository = host?.repository ?? (await openQueueRepository(database));
  let flight: QueueFlightRecorder | undefined;
  try {
    let counts = { http200: 0, http304: 0, httpErr: 0 };
    const api = new QueueGitHubPoller({
      appId: config.appId,
      installationId: config.installationId,
      privateKey,
      signal,
      pauseUntilMs: repository.loadGitHubPause(config.installationId),
      onPause: (untilMs) => repository.recordGitHubPause(config.installationId, untilMs),
      onNetworkError: () => {
        counts.httpErr++;
      },
      onResponse: (status) => {
        if (status === 200) counts.http200++;
        else if (status === 304) counts.http304++;
        else if (status >= 300) counts.httpErr++;
      },
    });
    const root = `/repos/${config.owner}/${config.name}`;
    const wait = (ms: number) => sleep(Math.min(ms, 2_147_483_647), undefined, { signal });
    let identity:
      | { repositoryId: number; targetRef: string; repositoryNodeId: string | null }
      | undefined;
    while (!identity) {
      try {
        identity = await read(api, root, (body) => {
          const value = object(body);
          if (
            string(value.full_name).toLowerCase() !== `${config.owner}/${config.name}`.toLowerCase()
          ) {
            throw new Error("Queue repository identity mismatch");
          }
          return {
            repositoryId: id(value.id),
            targetRef: string(value.default_branch),
            repositoryNodeId: typeof value.node_id === "string" ? value.node_id : null,
          };
        });
      } catch (error) {
        const delay = api.pauseUntilMs - Date.now();
        if (error instanceof QueueGitHubFatal || delay <= 0) throw error;
        await wait(delay);
      }
    }
    const mirror = await QueueGitMirror.open(
      config.statePath,
      identity.repositoryId,
      config.mirrorDirectory,
    );
    flight = createQueueFlightRecorder({
      directory,
      maxFileBytes: 32 * 1024 ** 2,
      maxFiles: 16,
      maxTotalBytes: 512 * 1024 ** 2,
      onFailure: () => logger.warn("queue.flight_recorder_failed"),
    });
    const repositoryId = String(identity.repositoryId);
    // The standalone pilot never writes to GitHub, so it has no write-capable client at all. A
    // hosted runtime mints its `checks: write` token lazily, only once a policy allows a write.
    let checkRuns: QueueCheckRunSync | undefined;
    if (host !== undefined) {
      const checkRunApi = new InstallationGitHubRestApi(
        new GitHubInstallationTokenProvider({
          appId: config.appId,
          installationId: config.installationId,
          privateKey,
          repositoryIds: [repositoryId],
          permissions: queueCheckRunPermissions,
        }),
      );
      checkRuns = new QueueCheckRunSync(({ policy, ...content }) =>
        publishQueueCheckRun(checkRunApi, {
          ...content,
          config: { queue: policy },
          repository: { owner: config.owner, name: config.name },
          appId: Number(config.appId),
        }),
      );
    }
    // Only a hosted runtime may land, and only while the exact-base policy resolves to `active`.
    // The landing token is minted lazily on the first compare-and-swap, while every live
    // re-verification and ref read uses the read-only poller.
    let lander: QueueLander | undefined;
    if (host !== undefined) {
      if (identity.repositoryNodeId === null) {
        logger.warn("queue.landing_degraded", { reasonCode: "repository_node_id_missing" });
      } else {
        lander = new QueueLander({
          repositoryId,
          ledger: repository,
          transport: new GitHubQueueRefTransport({
            tokens: new QueueLandingTokenProvider({
              appId: config.appId,
              installationId: config.installationId,
              privateKey,
              repositoryId,
            }),
            reader: createGitHubQueueRefReader(api, root),
            owner: config.owner,
            name: config.name,
            repositoryNodeId: identity.repositoryNodeId,
          }),
          observer: createGitHubQueueLandingObserver(api, root),
        });
      }
    }
    const commands = new QueueCommandLedger();
    const { commandAuthorized } = queueDeliveryReasonCodes;
    commands.restore(repository.listDeliveriesWithReason(repositoryId, commandAuthorized));
    const runner = new QueueShadowRunner({
      ...config,
      repositoryId: identity.repositoryId,
      targetRef: identity.targetRef,
      repository,
      mirror,
      flight,
      api,
      signal,
      queuePolicy: new QueueExactBasePolicy({
        api: queueReadOnlyApi(api),
        owner: config.owner,
        name: config.name,
        instanceConfig,
      }),
      commands,
      commandActors,
      ...(checkRuns === undefined ? {} : { checkRuns }),
      ...(lander === undefined
        ? {}
        : {
            lander,
            onLanding: (outcome: QueueLandingOutcome) =>
              logger.info("queue.landing", {
                repository: `${config.owner}/${config.name}`,
                status: outcome.status,
              }),
          }),
      recentClosedMs: config.reconcileIntervalMs,
      onIncomplete: (outcome) => logger.warn("queue.poll_incomplete", { status: outcome }),
      reconciledFromMs: repository.lastCompleteReconcile(
        String(identity.repositoryId),
        identity.targetRef,
      ),
      mirrorTransport: async () => ({
        remote: `https://github.com/${config.owner}/${config.name}.git`,
        credentials: { owner: config.owner, name: config.name, token: await api.tokenForMirror() },
      }),
    });
    await runner.finishInterruptedAttempts();
    // Startup reconciliation only reads GitHub. Intents it cannot resolve yet stay unresolved,
    // and an active cycle reconciles them again before it assembles or lands anything.
    if (lander !== undefined) {
      try {
        if (!(await runner.reconcileLandings())) {
          logger.warn("queue.landing_degraded", { reasonCode: "reconciliation_pending" });
        }
      } catch (error) {
        if (error instanceof QueueGitHubFatal || signal.aborted) throw error;
        logger.warn("queue.landing_degraded", { reasonCode: "reconciliation_failed" });
      }
    }
    // Only a host that receives webhooks has a delivery stream whose silence means anything.
    let consumer: QueueDeliveryConsumer | undefined;
    if (host !== undefined) {
      consumer = new QueueDeliveryConsumer({
        repository,
        repositoryIds: [repositoryId],
        debounceMs: config.webhookDebounceMs,
        maxDebounceMs: config.webhookMaxDebounceMs,
        webhookGapMs: config.webhookGapMs,
      });
    }
    const wake = host?.wake ?? new QueueWakeSignal();
    let nextReconcile = 0;
    let nextPoll = 0;
    let lastStartMs = Number.NEGATIVE_INFINITY;
    while (!signal.aborted) {
      const pause = api.pauseUntilMs - Date.now();
      if (pause > 0) {
        await wait(pause);
        continue;
      }
      consumer?.poll();
      const start = Date.now();
      // Webhooks only bring the next read forward; X-Poll-Interval still spaces cycle starts.
      const spaced = start >= lastStartMs + api.pollIntervalMs;
      const wakes: QueueWake[] = spaced ? (consumer?.takeDue() ?? []) : [];
      if (start >= nextPoll || wakes.length > 0) {
        const reconcile = start >= nextReconcile || wakes.some((item) => item.reconcile);
        for (const item of wakes) {
          if (item.trigger === "webhook_gap") {
            logger.warn("queue.webhook_gap", {
              repository: `${config.owner}/${config.name}`,
              reasonCode: "webhook_gap",
            });
          }
        }
        try {
          const settlements = new Map<string, QueueDeliverySettlement>();
          const deferred = new Set<string>();
          let paused = false;
          for (const item of wakes) {
            const applied = await runner.applyCommands(item.commands);
            for (const [deliveryId, settlement] of applied.settlements) {
              settlements.set(deliveryId, settlement);
            }
            for (const deliveryId of applied.deferred) deferred.add(deliveryId);
            paused = applied.paused;
            if (paused) break;
          }
          if (paused) {
            // Decided commands are final; the rest wait for the pause at the top of the loop.
            consumer?.settleSome(settlements);
            for (const item of wakes) consumer?.release(item);
            continue;
          }
          counts = { http200: 0, http304: 0, httpErr: 0 };
          api.resetPollInterval();
          await runner.cycle(reconcile, counts);
          for (const item of wakes) consumer?.settle(item, settlements, deferred);
        } catch (error) {
          for (const item of wakes) consumer?.release(item);
          throw error;
        }
        lastStartMs = start;
        if (reconcile) nextReconcile = start + config.reconcileIntervalMs;
        const interval = Math.max(config.pollIntervalMs, api.pollIntervalMs);
        // Space cycle starts even when GitHub gives many identical installations the same interval.
        nextPoll = start + interval + Math.floor(Math.random() * interval * 0.1);
      }
      const due = consumer?.nextDeadlineMs() ?? null;
      let wakeAt = nextPoll;
      if (due !== null) wakeAt = Math.min(wakeAt, Math.max(due, lastStartMs + api.pollIntervalMs));
      await wake.wait(Math.max(0, wakeAt - Date.now()), signal);
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    try {
      flight?.close();
    } finally {
      if (host === undefined) await repository.close();
    }
  }
}
