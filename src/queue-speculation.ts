import { createHash, randomUUID } from "node:crypto";
import { evaluateQueueCiGate, type QueueCiGateResult } from "./queue-ci-gate.js";
import { type QueueRefPublisher, queueEphemeralRef } from "./queue-ephemeral-ref.js";
import { QueueEventRecorder, type QueueEventResources } from "./queue-flight-recorder.js";
import type { QueueGitMirror } from "./queue-git-mirror.js";
import {
  observeBranchPolicy,
  observeQueueCommitChecks,
  queueLandingChecks,
} from "./queue-github-observations.js";
import { QueueGitHubFatal, type QueueGitHubPoller } from "./queue-github-poller.js";
import {
  detectRunnerShutdownInLog,
  hasOnlyGenericStepFailureErrors,
  type QueueJobLogFetcher,
  type QueueJobLogFetchResult,
  type QueueSuiteRetryChecker,
} from "./queue-job-logs.js";
import { planQueueBatch, planSpeculativeQueueBatch } from "./queue-policy.js";
import type { PreparedCandidates, QueueModeCycle } from "./queue-runner.js";
import {
  confirmedQueueBatchId,
  isSpeculativeQueueBatch,
  landingBatchStates,
  type QueueBatchRecord,
  type QueueEventBody,
  type QueueReason,
  type QueueSnapshot,
  speculativeQueueAttemptKinds,
} from "./queue-state-machine.js";
import { queueWorkflowIsolatedPath } from "./queue-workflow-landing.js";
import type { QueueBatchComposition, QueuePendingRef } from "./storage/queue-repository.js";

export type SpeculativeMode = "canary" | "active";

export interface QueueSpeculativeVerdict {
  readonly mode: SpeculativeMode;
  passed(batch: QueueBatchComposition, cycle: QueueModeCycle): Promise<"continue" | "stop">;
}

type CandidatePaths = PreparedCandidates["paths"];
type BatchMember = QueueBatchComposition["members"][number];
type PipelineRole =
  | { readonly kind: "prefix" }
  | {
      readonly kind: "dependent";
      readonly predecessorMembers: readonly BatchMember[];
      readonly orderCurrent: boolean;
    };
const defaultMissingCheckWaitMs = 10 * 60_000;
const defaultSiblingTransitionGraceMs = 2 * 60_000;
const defaultSpeculativeAttempts = 3;
const defaultRunnerShutdownTimeoutMs = 5_000;
// Why runner-shutdown detection kept a failed gate, recorded as `runnerShutdownSkip`: a job log
// fetch failure or budget timeout, a log that does not explain the failure, or a sibling job of
// an aggregator that has not completed yet.
type RunnerShutdownSkip =
  | Exclude<QueueJobLogFetchResult["status"], "ok">
  | "not_matched"
  | "sibling_incomplete"
  | "status_check_conflict"
  | "missing_check_run_fact";
const retryableFailureReasons: ReadonlySet<QueueReason> = new Set([
  "ref_publish_failed",
  "queue_mode_changed",
  "queue_reordered",
  "landing_refused",
  "mergeability_pending",
  "approvals_unreadable",
]);

function digest(value: object): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function speculativeRef(batch: Pick<QueueBatchRecord, "id" | "laneKey">): string {
  return queueEphemeralRef(batch.laneKey, batch.id.replaceAll("-", "").slice(0, 20));
}

export type SpeculationPublishOutcome =
  | { readonly kind: "done" }
  | { readonly kind: "conflicted"; readonly conflictIndex: number };

function excludeConflictingMember<T extends { readonly id: string }>(
  remaining: readonly T[],
  members: readonly { readonly id: string }[],
  conflictIndex: number,
): T[] {
  if (members.length <= 1) {
    const tested = new Set(members.map(({ id }) => id));
    return remaining.filter(({ id }) => !tested.has(id));
  }
  const culprit = members[conflictIndex] ?? members.at(-1);
  return culprit === undefined ? [...remaining] : remaining.filter(({ id }) => id !== culprit.id);
}

/** Identities of the failed required checks and when the last of them completed, if reported. */
function requiredFailures(
  observed: Awaited<ReturnType<typeof observeQueueCommitChecks>>,
  requiredChecks: readonly { readonly name: string; readonly appId: number }[],
): { readonly ids: ReadonlySet<string>; readonly completedAtMs: number | null } {
  const ids = new Set<string>();
  let completedAtMs: number | null = null;
  for (const fact of observed.latestCheckRunFacts) {
    if (
      fact.status !== "completed" ||
      ["success", "neutral", "skipped"].includes(fact.conclusion ?? "") ||
      !requiredChecks.some(({ name, appId }) => name === fact.name && appId === fact.appId)
    ) {
      continue;
    }
    ids.add(`run:${fact.checkRunId}`);
    if (fact.completedAtMs !== null) {
      completedAtMs = Math.max(completedAtMs ?? fact.completedAtMs, fact.completedAtMs);
    }
  }
  for (const { name, conclusion } of observed.statusChecks) {
    if (conclusion === "failure" && requiredChecks.some((check) => check.name === name)) {
      ids.add(`status:${name}`);
    }
  }
  return { ids, completedAtMs };
}

export class QueueSpeculation {
  // The failure a rerun is waited for. A later cycle of the same failure keeps the verdict, so an
  // unreadable log or run list cannot turn a recognized shutdown into a genuine failure. A restart
  // forgets it and reads the logs again.
  #awaitedRerun:
    | {
        readonly batchId: string;
        readonly failures: ReadonlySet<string>;
        readonly waitFromMs: number;
        readonly runnerShutdown: boolean;
      }
    | undefined;
  readonly #repositoryId: string;
  readonly #root: string;
  readonly #now: () => number;
  readonly #events: QueueEventRecorder;

  constructor(
    private readonly options: QueueEventResources & {
      readonly owner: string;
      readonly name: string;
      readonly targetRef: string;
      readonly maxWaitMs?: number;
      readonly api: QueueGitHubPoller;
      readonly mirror: QueueGitMirror;
      readonly refPublisher: QueueRefPublisher;
      readonly workflowRefPublisher?: QueueRefPublisher;
      readonly jobLogFetcher?: QueueJobLogFetcher;
      readonly suiteRetryChecker?: QueueSuiteRetryChecker;
      readonly runnerShutdownTimeoutMs?: number;
      readonly signal?: AbortSignal;
      readonly onCleanBeforeFinish?: (input: {
        readonly batchId: string;
        readonly batchSha: string;
        readonly ref: string;
        readonly branch: string;
      }) => Promise<void>;
    },
  ) {
    this.#repositoryId = String(options.repositoryId);
    this.#root = `/repos/${options.owner}/${options.name}`;
    this.#now = options.now ?? Date.now;
    this.#events = new QueueEventRecorder(options, false);
  }

  record(body: QueueEventBody): void {
    this.#events.record(body);
  }

  async cleanBeforeFinish(batchId: string, detail: Record<string, unknown>): Promise<void> {
    const ref = this.options.repository.getPendingRef(this.#repositoryId, batchId);
    if (ref === undefined) return;
    await this.#delete(ref, detail);
    if (this.options.onCleanBeforeFinish !== undefined) {
      const fullRef = speculativeRef(ref);
      await this.options.onCleanBeforeFinish({
        batchId: ref.id,
        batchSha: ref.batchSha,
        ref: fullRef,
        branch: fullRef.startsWith("refs/heads/") ? fullRef.slice("refs/heads/".length) : fullRef,
      });
    }
  }

  async sweep(detail: Record<string, unknown>): Promise<void> {
    const { repository, targetRef } = this.options;
    for (const ref of repository.listFinishedPendingRefs(this.#repositoryId, targetRef)) {
      await this.#delete(ref, detail);
    }
  }

  hasInFlightWorkflowIsolated(mode: SpeculativeMode): boolean {
    const snapshot = this.options.repository.loadSnapshot(this.#repositoryId);
    return this.#inFlight(snapshot, mode).some(
      (batch) => batch.laneKey === queueWorkflowIsolatedPath,
    );
  }

  async #delete(ref: QueuePendingRef, detail: Record<string, unknown>): Promise<void> {
    const { refPublisher, workflowRefPublisher, repository, signal } = this.options;
    const publisher =
      ref.laneKey === queueWorkflowIsolatedPath && workflowRefPublisher !== undefined
        ? workflowRefPublisher
        : refPublisher;
    signal?.throwIfAborted();
    try {
      await publisher.delete(speculativeRef(ref), ref.batchSha);
    } catch (error) {
      if (error instanceof QueueGitHubFatal || signal?.aborted) throw error;
      detail.speculativeCleanup = "ref_delete_failed";
      return;
    }
    repository.clearPendingRef(this.#repositoryId, ref.id);
  }

  async publish(
    cycle: QueueModeCycle,
    input: {
      readonly batchId: string;
      readonly mode: SpeculativeMode;
      readonly laneKey: string;
      readonly members: readonly BatchMember[];
      readonly bypassedItemIds?: readonly string[];
      readonly parent?: QueueBatchRecord;
      readonly predecessor?: QueueBatchComposition;
      readonly attemptKind?: string;
    },
  ): Promise<SpeculationPublishOutcome> {
    const { batchId, mode, laneKey, members, parent, predecessor } = input;
    const { baseSha, detail, verifySpeculation } = cycle;
    const { mirror, repository, targetRef, refPublisher, workflowRefPublisher, signal } =
      this.options;
    const workflowIsolated = laneKey === queueWorkflowIsolatedPath;
    if (
      workflowIsolated &&
      (predecessor !== undefined || members.length !== 1 || mode !== "active")
    ) {
      return { kind: "done" };
    }
    const verifyOptions = workflowIsolated ? { workflowIsolated: true } : undefined;
    const candidateBaseSha = predecessor?.batch.batchSha;
    if (candidateBaseSha === null) throw new Error("Missing predecessor candidate SHA");
    const verifiedMembers =
      predecessor === undefined ? members : [...predecessor.members, ...members];
    const initialVerification = await verifySpeculation(
      baseSha,
      verifiedMembers,
      mode,
      verifyOptions,
    );
    if (initialVerification !== true) {
      return { kind: "done" };
    }
    const authorDateMs = this.#now();
    this.record({
      kind: "batch_assembly_started",
      payload: {
        batchId,
        targetRef,
        baseSha,
        authorDateMs,
        memberItemIds: members.map(({ itemId }) => itemId),
        ...(input.bypassedItemIds &&
          input.bypassedItemIds.length > 0 && { bypassedItemIds: input.bypassedItemIds }),
        scenarioId: mode,
        attemptKind: input.attemptKind ?? speculativeQueueAttemptKinds.initial,
        laneKey,
        parentBatchId: parent?.id ?? null,
        ...(predecessor &&
          candidateBaseSha && {
            predecessor: { batchId: predecessor.batch.id, candidateSha: candidateBaseSha },
          }),
        depth: parent === undefined ? 0 : parent.depth + 1,
      },
    });
    try {
      if (predecessor !== undefined && candidateBaseSha !== undefined) {
        const fetched = await mirror.fetch({
          ...(await cycle.mirrorTransport()),
          base: { ref: targetRef, sha: baseSha },
          candidateBase: { batchId, ref: speculativeRef(predecessor.batch), sha: candidateBaseSha },
          pulls: members.map(({ prNumber, headSha }) => ({ prNumber, sha: headSha })),
          ...(signal && { signal }),
        });
        if (fetched.status !== "fetched") {
          detail.mirror = fetched.status;
          this.record({
            kind: "batch_assembly_failed",
            payload: { batchId, ortDurationMs: null, steps: [] },
          });
          return { kind: "done" };
        }
      }
      const result = await mirror.assembleBatch(
        batchId,
        candidateBaseSha ?? baseSha,
        members,
        authorDateMs,
        this.options.signal,
      );
      this.record(result);
      if (result.kind === "batch_conflicted") {
        const conflictIndex =
          result.payload.steps?.findIndex((step) => step.outcome === "conflict") ?? -1;
        return {
          kind: "conflicted",
          conflictIndex: conflictIndex === -1 ? members.length - 1 : conflictIndex,
        };
      }
      if (result.kind !== "batch_built") return { kind: "done" };
      const candidateSha = result.payload.batchSha;
      const postAssembly = await verifySpeculation(baseSha, verifiedMembers, mode, verifyOptions);
      if (postAssembly !== true) {
        if (postAssembly === "unreadable") {
          this.record({
            kind: "batch_cancelled",
            payload: { batchId, reason: "approvals_unreadable" },
          });
        } else {
          this.record({
            kind: "batch_superseded",
            payload: { batchId, reason: "member_withdrawn" },
          });
        }
        return { kind: "done" };
      }
      const composition = repository.getBatch(this.#repositoryId, batchId);
      if (composition?.batch.state !== "built") throw new Error("Missing built queue batch");
      // Persist the ref identity before the push, including when its response is lost.
      this.record({ kind: "batch_testing_started", payload: { batchId } });
      try {
        const publisher =
          workflowIsolated && workflowRefPublisher !== undefined
            ? workflowRefPublisher
            : refPublisher;
        await publisher.create(speculativeRef(composition.batch), candidateSha);
        detail.speculation = { batchId, status: "testing" };
      } catch (error) {
        if (error instanceof QueueGitHubFatal || this.options.signal?.aborted) throw error;
        await this.cleanBeforeFinish(batchId, detail);
        this.record({
          kind: "batch_cancelled",
          payload: { batchId, reason: "ref_publish_failed" },
        });
        detail.speculation = { batchId, status: "ref_publish_failed" };
      }
      return { kind: "done" };
    } finally {
      await mirror.releaseBatch(batchId);
    }
  }

  #inFlight(snapshot: QueueSnapshot, mode: SpeculativeMode): QueueBatchRecord[] {
    return [...snapshot.batches.values()].filter(
      (batch) =>
        batch.targetRef === this.options.targetRef &&
        batch.scenarioId === mode &&
        isSpeculativeQueueBatch(batch) &&
        batch.finishedAtMs === null &&
        !landingBatchStates.has(batch.state),
    );
  }

  async settle(cycle: QueueModeCycle, verdict: QueueSpeculativeVerdict): Promise<boolean> {
    const { repository } = this.options;
    const snapshot = repository.loadSnapshot(this.#repositoryId);
    const inFlight = this.#inFlight(snapshot, verdict.mode);
    const dependent = inFlight.find(({ predecessor }) => predecessor !== undefined);
    const settle = (batch: QueueBatchRecord, pipeline?: PipelineRole) =>
      cycle.attemptRead("speculation", () => this.#settleBatch(batch.id, cycle, verdict, pipeline));

    const dependency = dependent?.predecessor;
    if (dependent !== undefined && dependency !== undefined) {
      const prefix = repository.getBatch(this.#repositoryId, dependency.batchId);
      if (
        prefix?.batch.batchSha !== dependency.candidateSha ||
        (prefix.batch.finishedAtMs !== null && prefix.batch.state !== "passed")
      ) {
        await this.#supersede(dependent.id, "predecessor_invalidated", cycle);
        return false;
      }
      if (landingBatchStates.has(prefix.batch.state)) return false;

      const order = await this.#pipelineOrder(
        cycle,
        snapshot,
        prefix.batch,
        dependent,
        verdict.mode,
      );
      if (order === "prefix_reordered" && prefix.batch.finishedAtMs === null) {
        await this.#supersede(prefix.batch.id, "queue_reordered", cycle);
        return false;
      }
      if (order === "prefix_reordered" || order === "suffix_reordered") {
        await this.#supersede(dependent.id, "queue_reordered", cycle);
        return false;
      }
      if (prefix.batch.finishedAtMs === null) {
        const outcome = await settle(prefix.batch, { kind: "prefix" });
        await this.sweep(cycle.detail);
        if (outcome !== "stop") return false;
      }
      const current = repository.getBatch(this.#repositoryId, prefix.batch.id)?.batch;
      if (current?.state === "passed" && current.scenarioId === "canary") {
        if (prefix.batch.finishedAtMs !== null) {
          const gate = await cycle.attemptRead("speculation", () =>
            this.#observeGate(prefix.batch, dependency.candidateSha),
          );
          if (gate === null || gate.status === "pending") return false;
          if (gate.status !== "passed") {
            await this.#supersede(dependent.id, "predecessor_invalidated", cycle);
            return false;
          }
        }
        await settle(dependent, {
          kind: "dependent",
          predecessorMembers: prefix.members,
          orderCurrent: order === "current",
        });
      }
      return false;
    }

    for (const batch of inFlight) {
      const result = await settle(batch);
      if (result === "pending") return this.#canPrecede(batch);
      if (result !== "continue") return false;
    }
    return true;
  }

  async #supersede(batchId: string, reason: QueueReason, cycle: QueueModeCycle): Promise<void> {
    this.record({ kind: "batch_superseded", payload: { batchId, reason } });
    await this.sweep(cycle.detail);
  }

  #canPrecede(batch: QueueBatchRecord): boolean {
    return (
      (batch.scenarioId === "canary" || batch.scenarioId === "active") &&
      batch.laneKey !== queueWorkflowIsolatedPath &&
      batch.state === "testing" &&
      batch.batchSha !== null &&
      batch.attemptKind === speculativeQueueAttemptKinds.initial &&
      batch.parentBatchId === null
    );
  }

  async #pipelineOrder(
    cycle: QueueModeCycle,
    snapshot: QueueSnapshot,
    prefix: QueueBatchRecord,
    suffix: QueueBatchRecord,
    mode: SpeculativeMode,
  ): Promise<"current" | "prefix_reordered" | "suffix_reordered" | "unavailable"> {
    const prepared = await cycle.prepareCandidates();
    if (prepared === null) return "unavailable";
    const paths = prepared.paths.filter(({ headSha }) => cycle.localHeads.has(headSha));
    const present = new Set(paths.map(({ id }) => id));
    if ([...prefix.members, ...suffix.members].some(({ itemId }) => !present.has(itemId))) {
      return "unavailable";
    }
    if (this.#select(cycle, mode, snapshot, paths, undefined, prefix)?.batchId !== prefix.id) {
      return "prefix_reordered";
    }
    return this.#select(cycle, mode, snapshot, paths, prefix, suffix)?.batchId === suffix.id
      ? "current"
      : "suffix_reordered";
  }

  async #settleBatch(
    batchId: string,
    cycle: QueueModeCycle,
    verdict: QueueSpeculativeVerdict,
    pipeline?: PipelineRole,
  ): Promise<"continue" | "pending" | "stop"> {
    const { repository } = this.options;
    const { baseSha, observedMembers, detail, verifySpeculation } = cycle;
    const { mode } = verdict;
    const composition = repository.getBatch(this.#repositoryId, batchId);
    if (composition === undefined) throw new Error("Missing queue batch composition");
    const { batch, members } = composition;
    if (batch.finishedAtMs !== null) return "continue";
    const { batchSha } = batch;
    const payload = { batchId };
    const cancel = (reason: QueueReason) =>
      this.record({ kind: "batch_cancelled", payload: { batchId, reason } });
    const report = (status: string, reason?: string) => {
      detail.speculation = { batchId, status, ...(reason === undefined ? {} : { reason }) };
    };
    const verifiedMembers =
      pipeline?.kind === "dependent" ? [...pipeline.predecessorMembers, ...members] : members;
    if (verifiedMembers.some(({ prNumber }) => !observedMembers.has(prNumber))) return "stop";
    if ((await verifySpeculation(baseSha, verifiedMembers, mode)) !== true) {
      if (pipeline === undefined) await this.cleanBeforeFinish(batchId, detail);
      this.record({
        kind: "batch_superseded",
        payload: { batchId, reason: "member_withdrawn" },
      });
      if (pipeline?.kind === "dependent") await this.sweep(detail);
      report("superseded", "member_withdrawn");
      return "stop";
    }
    if (batchSha === null || (batch.state !== "testing" && batch.state !== "passed")) {
      await this.cleanBeforeFinish(batchId, detail);
      cancel("shutdown");
      return "continue";
    }

    const gate = await this.#observeGate(
      batch,
      batchSha,
      cycle.policy.speculation,
      detail,
      cycle.requestWake,
    );
    report(gate.status, "reason" in gate ? gate.reason : undefined);
    if (gate.status === "pending") return "pending";

    const parent =
      batch.parentBatchId === null
        ? undefined
        : repository.getBatch(this.#repositoryId, batch.parentBatchId);
    const failedBatchId = confirmedQueueBatchId(batch, parent?.batch);
    if (gate.status === "passed") {
      if (pipeline?.kind === "dependent" && !pipeline.orderCurrent) return "stop";
      if ((await verifySpeculation(baseSha, verifiedMembers, mode)) !== true) {
        if (mode === "canary") await this.#supersede(batchId, "member_withdrawn", cycle);
        return "stop";
      }
      if (failedBatchId !== null && batch.state === "testing") {
        // The batch stays in `testing` until the verdict is recorded, so the identity keeps a
        // repeated settlement from counting the same flake twice.
        this.#events.append(
          this.#events.event(
            { kind: "batch_flake_confirmed", payload: { batchId, failedBatchId } },
            `flake:${batchId}`,
          ),
        );
        detail.speculativeFlake = { batchId, failedBatchId };
      }
      return verdict.passed(composition, cycle);
    }
    if (pipeline?.kind !== "prefix") await this.cleanBeforeFinish(batchId, detail);
    let retryUsed = batch.attemptKind === speculativeQueueAttemptKinds.retry;
    let ancestor = parent?.batch;
    while (!retryUsed && ancestor !== undefined) {
      retryUsed = ancestor.attemptKind === speculativeQueueAttemptKinds.retry;
      ancestor =
        ancestor.parentBatchId === null
          ? undefined
          : repository.getBatch(this.#repositoryId, ancestor.parentBatchId)?.batch;
    }
    // A red cumulative candidate can reflect an interaction with the green prefix.
    // Keep that result on AB and leave standalone B eligible for the normal policy.
    const standalone = batch.predecessor === undefined;
    const retry = standalone && gate.status === "infra_failure" && !retryUsed;
    const failed = standalone && gate.status === "failed" && batch.state === "testing";
    const bisect = failed && members.length > 1;
    const [single] = members;
    const singleton = failed && members.length === 1 ? single : undefined;
    // Only a reported failure is confirmed. Missing checks and infrastructure failures never
    // blame the member, so they keep their own bounded handling.
    const confirm =
      singleton !== undefined &&
      failedBatchId === null &&
      cycle.policy.speculation.confirmFailedSingleton;
    if (bisect) {
      this.record({ kind: "batch_checks_failed", payload });
      this.record({ kind: "batch_bisection_started", payload });
      this.record({ kind: "batch_split", payload: { batchId, reason: gate.reason } });
    } else if (gate.status === "checks_missing" && batch.state === "testing") {
      this.record({
        kind: "batch_checks_missing",
        payload: { batchId, reason: gate.reason },
      });
    } else {
      cancel(gate.reason);
    }
    if (singleton !== undefined && failedBatchId !== null) {
      // Two independent candidates of the same head failed: the member leaves the queue until a
      // new head or an explicit re-enqueue, whatever the base does meanwhile.
      this.record({
        kind: "item_evicted",
        payload: { itemId: singleton.itemId, reason: "singleton_failure_confirmed" },
      });
      report("evicted", "singleton_failure_confirmed");
    }
    if (retry || bisect || confirm) {
      if (pipeline?.kind === "prefix") await this.sweep(detail);
      await this.publish(cycle, {
        batchId: randomUUID(),
        mode,
        laneKey: batch.laneKey,
        members: bisect ? members.slice(0, Math.ceil(members.length / 2)) : members,
        parent: batch,
        // A new batch identity yields a new commit of the same tree, so CI runs from scratch.
        attemptKind: retry
          ? speculativeQueueAttemptKinds.retry
          : confirm
            ? speculativeQueueAttemptKinds.confirm
            : speculativeQueueAttemptKinds.initial,
      });
    }
    return "stop";
  }

  async #observeGate(
    batch: QueueBatchRecord,
    batchSha: string,
    speculationPolicy?: QueueModeCycle["policy"]["speculation"],
    detail?: Record<string, unknown>,
    requestWake?: QueueModeCycle["requestWake"],
  ): Promise<QueueCiGateResult> {
    const { api, targetRef } = this.options;
    const required = await observeBranchPolicy(api, this.#root, targetRef);
    const observed = await observeQueueCommitChecks(api, this.#root, batchSha);
    const missingCheckWaitMs = speculationPolicy?.missingCheckWaitMs ?? defaultMissingCheckWaitMs;
    const siblingGraceMs =
      speculationPolicy?.siblingTransitionGraceMs ?? defaultSiblingTransitionGraceMs;
    const maxWaitMs = this.options.maxWaitMs ?? speculationPolicy?.maxWaitMs;
    const requiredChecks = required.complete ? (required.policy?.requiredChecks ?? null) : null;
    const gate = evaluateQueueCiGate({
      candidateSha: batchSha,
      requiredChecks,
      observation: {
        sha: batchSha,
        complete: observed.checksComplete,
        checks: queueLandingChecks(observed.gateChecks, observed.statusChecks),
      },
      nowMs: this.#now(),
      missingDeadlineMs: batch.createdAtMs + missingCheckWaitMs,
      siblingGraceMs,
      startedAtMs: batch.createdAtMs,
      ...(maxWaitMs === undefined ? {} : { maxWaitMs }),
    });
    const awaited = this.#awaitedRerun?.batchId === batch.id ? this.#awaitedRerun : undefined;
    if (gate.status === "pending" && awaited !== undefined) {
      // A required check runs again. The others keep their old failure until their own rerun starts.
      this.#awaitedRerun = { ...awaited, waitFromMs: this.#now() };
    }
    if (gate.status === "failed" && requiredChecks !== null) {
      const failures = requiredFailures(observed, requiredChecks);
      // A rerun may already have turned some of the failed checks green. Anything newly failed
      // needs its own verdict.
      const known =
        awaited !== undefined && [...failures.ids].every((id) => awaited.failures.has(id))
          ? awaited
          : undefined;
      const waitLimitMs = batch.createdAtMs + (maxWaitMs ?? defaultMissingCheckWaitMs);
      if (await this.#hasActiveSuiteRetry(batch, batchSha, observed, requiredChecks, detail)) {
        this.#awaitedRerun = {
          batchId: batch.id,
          failures: known?.failures ?? failures.ids,
          waitFromMs: this.#now(),
          runnerShutdown: known?.runnerShutdown ?? false,
        };
        return this.#now() >= waitLimitMs
          ? { status: "infra_failure", reason: "timed_out" }
          : { status: "pending", reason: "required_check_pending" };
      }
      const waitsForRerun = (waitFromMs: number): boolean => {
        const untilMs = Math.min(waitFromMs + siblingGraceMs, waitLimitMs);
        if (this.#now() >= untilMs) return false;
        if (detail !== undefined) detail.suiteRerunWait = { batchId: batch.id, untilMs };
        requestWake?.(untilMs);
        return true;
      };
      const pending = { status: "pending", reason: "required_check_pending" } as const;
      if (known !== undefined && waitsForRerun(known.waitFromMs)) return pending;
      if (known?.runnerShutdown === true) return this.#runnerShutdownFailure(detail);
      if (
        speculationPolicy?.detectRunnerShutdown === true &&
        this.options.jobLogFetcher !== undefined
      ) {
        const classified = await this.#classifyRunnerShutdown(
          gate,
          observed,
          requiredChecks,
          detail,
        );
        // CI that reruns a preempted job by itself starts the rerun only seconds after the failure
        // is reported. Without a checker the rerun could not be seen, so nothing is waited for.
        if (
          classified.status !== "infra_failure" ||
          failures.completedAtMs === null ||
          this.options.suiteRetryChecker === undefined
        ) {
          return classified;
        }
        this.#awaitedRerun = {
          batchId: batch.id,
          failures: failures.ids,
          waitFromMs: failures.completedAtMs,
          runnerShutdown: true,
        };
        return waitsForRerun(failures.completedAtMs) ? pending : classified;
      }
    }
    return gate;
  }

  async #hasActiveSuiteRetry(
    batch: QueueBatchRecord,
    batchSha: string,
    observed: Awaited<ReturnType<typeof observeQueueCommitChecks>>,
    requiredChecks: readonly { readonly name: string; readonly appId: number }[],
    detail?: Record<string, unknown>,
  ): Promise<boolean> {
    const checker = this.options.suiteRetryChecker;
    if (checker === undefined) return false;
    const failedStatusNames = new Set(
      observed.statusChecks
        .filter(({ conclusion }) => conclusion === "failure")
        .map(({ name }) => name),
    );
    const failedSuites = new Set<number>();
    for (const { name, appId } of requiredChecks) {
      if (failedStatusNames.has(name)) return false;
      const matchingFacts = observed.latestCheckRunFacts.filter(
        (fact) =>
          fact.name === name &&
          fact.appId === appId &&
          fact.status === "completed" &&
          fact.conclusion === "failure",
      );
      if (matchingFacts.length === 0) continue;
      for (const fact of matchingFacts) {
        if (fact.checkSuiteId === null) return false;
        failedSuites.add(fact.checkSuiteId);
      }
    }
    if (failedSuites.size === 0) return false;
    let firstRetry: { readonly checkSuiteId: number; readonly runAttempt: number } | undefined;
    for (const checkSuiteId of failedSuites) {
      const result = await checker(batchSha, checkSuiteId);
      if (!result.active) {
        if (result.incomplete && detail !== undefined) {
          detail.activeSuiteRetryIncomplete = { batchId: batch.id, checkSuiteId };
        }
        return false;
      }
      firstRetry ??= { checkSuiteId, runAttempt: result.runAttempt };
    }
    if (firstRetry !== undefined && detail !== undefined) {
      detail.activeSuiteRetry = {
        batchId: batch.id,
        checkSuiteId: firstRetry.checkSuiteId,
        runAttempt: firstRetry.runAttempt,
      };
    }
    return firstRetry !== undefined;
  }

  async #classifyRunnerShutdown(
    gate: QueueCiGateResult,
    observed: Awaited<ReturnType<typeof observeQueueCommitChecks>>,
    requiredChecks: readonly { readonly name: string; readonly appId: number }[],
    detail?: Record<string, unknown>,
  ): Promise<QueueCiGateResult> {
    const fetcher = this.options.jobLogFetcher;
    if (fetcher === undefined) return gate;
    const skip = (
      reason: RunnerShutdownSkip,
      extra?: {
        readonly stage?: string;
        readonly errorCode?: string;
        readonly httpStatus?: number;
      },
    ) => {
      if (detail !== undefined) {
        detail.runnerShutdownSkip = reason;
        if (
          extra !== undefined &&
          (extra.stage !== undefined ||
            extra.errorCode !== undefined ||
            extra.httpStatus !== undefined)
        ) {
          detail.runnerShutdownSkipDetail = {
            reason,
            ...(extra.stage === undefined ? {} : { stage: extra.stage }),
            ...(extra.errorCode === undefined ? {} : { errorCode: extra.errorCode }),
            ...(extra.httpStatus === undefined ? {} : { httpStatus: extra.httpStatus }),
          };
        }
      }
      return gate;
    };
    const mergedChecks = queueLandingChecks(observed.gateChecks, observed.statusChecks);
    const failedRequired = requiredChecks.filter(({ name, appId }) =>
      mergedChecks.some(
        (check) => check.name === name && check.appId === appId && check.conclusion === "failure",
      ),
    );
    if (failedRequired.length === 0) return skip("missing_check_run_fact");

    const failedStatusNames = new Set(
      observed.statusChecks
        .filter(({ conclusion }) => conclusion === "failure")
        .map(({ name }) => name),
    );
    type Fact = (typeof observed.latestCheckRunFacts)[number];
    const requiredFacts = new Map<number, Fact>();
    for (const { name, appId } of failedRequired) {
      if (failedStatusNames.has(name)) return skip("status_check_conflict");
      const matchingFacts = observed.latestCheckRunFacts.filter(
        (fact) =>
          fact.checkRunId !== null &&
          fact.name === name &&
          fact.appId === appId &&
          fact.conclusion === "failure",
      );
      if (matchingFacts.length === 0) return skip("missing_check_run_fact");
      for (const fact of matchingFacts) {
        if (fact.checkRunId === null) return skip("missing_check_run_fact");
        requiredFacts.set(fact.checkRunId, fact);
      }
    }

    // One budget covers every inspected log, fetched in a fixed order: the failed required checks,
    // then the siblings of aggregators among them. The first log that cannot be read or does not
    // match ends the inspection with the gate unchanged.
    const totalBudgetMs = this.options.runnerShutdownTimeoutMs ?? defaultRunnerShutdownTimeoutMs;
    const deadlineMs = this.#now() + totalBudgetMs;
    const readLog = async (
      jobId: number,
    ): Promise<
      | { readonly text: string }
      | {
          readonly skip: RunnerShutdownSkip;
          readonly extra?: {
            readonly stage?: string;
            readonly errorCode?: string;
            readonly httpStatus?: number;
          };
        }
    > => {
      const remainingMs = deadlineMs - this.#now();
      if (remainingMs <= 0) return { skip: "timeout" };
      const logResult = await fetcher(jobId, remainingMs);
      return logResult.status === "ok"
        ? { text: logResult.text }
        : {
            skip: logResult.status,
            extra: {
              ...(logResult.stage === undefined ? {} : { stage: logResult.stage }),
              ...(logResult.errorCode === undefined ? {} : { errorCode: logResult.errorCode }),
              ...(logResult.httpStatus === undefined ? {} : { httpStatus: logResult.httpStatus }),
            },
          };
    };

    // A required check that shows the shutdown itself is a shutdown, whatever else failed. A
    // generic step failure is an aggregator only if it started after every other failed job of
    // its workflow run (its check suite) had completed, as a job with `needs:` does; a real test
    // failure runs alongside them. Those jobs must then all show the shutdown.
    const suiteKey = (fact: Fact) =>
      fact.checkSuiteId === null ? null : `${fact.appId}:${fact.checkSuiteId}`;
    const aggregators: Fact[] = [];
    const shutdownJobs = new Set<number>();
    for (const [jobId, fact] of requiredFacts) {
      const log = await readLog(jobId);
      if ("skip" in log) return skip(log.skip, log.extra);
      if (detectRunnerShutdownInLog(log.text)) shutdownJobs.add(jobId);
      else if (hasOnlyGenericStepFailureErrors(log.text)) aggregators.push(fact);
      else return skip("not_matched");
    }
    const siblingsOf = new Map<Fact, Fact[]>();
    for (const aggregator of aggregators) {
      const suite = suiteKey(aggregator);
      const siblings = observed.latestCheckRunFacts
        .filter(
          (fact) =>
            fact !== aggregator &&
            suite !== null &&
            suiteKey(fact) === suite &&
            !(
              fact.status === "completed" &&
              (fact.conclusion === "success" ||
                fact.conclusion === "neutral" ||
                fact.conclusion === "skipped")
            ),
        )
        .sort((a, b) => (a.checkRunId ?? 0) - (b.checkRunId ?? 0));
      if (siblings.some(({ status }) => status !== "completed")) return skip("sibling_incomplete");
      const startedAtMs = aggregator.startedAtMs;
      const startedAfterSiblings =
        siblings.length > 0 &&
        startedAtMs !== null &&
        siblings.every(
          ({ completedAtMs }) => completedAtMs !== null && startedAtMs >= completedAtMs,
        );
      if (!startedAfterSiblings) return skip("not_matched");
      siblingsOf.set(aggregator, siblings);
    }
    for (const siblings of siblingsOf.values()) {
      // Every failed sibling must show the shutdown, including cancelled ones.
      for (const { checkRunId } of siblings) {
        if (checkRunId === null) return skip("not_matched");
        if (shutdownJobs.has(checkRunId)) continue;
        const log = await readLog(checkRunId);
        if ("skip" in log) return skip(log.skip, log.extra);
        if (!detectRunnerShutdownInLog(log.text)) return skip("not_matched");
        shutdownJobs.add(checkRunId);
      }
    }
    if (this.#now() > deadlineMs) return skip("timeout");

    return this.#runnerShutdownFailure(detail);
  }

  #runnerShutdownFailure(detail?: Record<string, unknown>): QueueCiGateResult {
    // Record `cancelled` in the ledger for v0.24.1 rollback compatibility while preserving the
    // specific `runner_shutdown` diagnosis in operational diagnostics.
    if (detail !== undefined) detail.infraFailureDetail = "runner_shutdown";
    return { status: "infra_failure", reason: "cancelled" };
  }

  async advance(cycle: QueueModeCycle, mode: SpeculativeMode): Promise<void> {
    const { requiredChecks, attemptRead } = cycle;
    if (requiredChecks == null || requiredChecks.length === 0) return;
    const prepared = await cycle.prepareCandidates();
    if (prepared === null) return;
    const { repository } = this.options;
    const snapshot = repository.loadSnapshot(this.#repositoryId);
    const paths = prepared.paths.filter(({ headSha }) => cycle.localHeads.has(headSha));
    const isolatedPaths = (prepared.isolatedSpeculative ?? []).filter(({ prNumber, headSha }) =>
      cycle.localPulls !== undefined
        ? cycle.localPulls.has(`${String(prNumber)}:${headSha}`)
        : cycle.localHeads.has(headSha),
    );
    const inFlight = this.#inFlight(snapshot, mode);
    if (inFlight.length > 0) {
      const [running] = inFlight;
      if (inFlight.length === 1 && running !== undefined && this.#canPrecede(running)) {
        await this.#fillPipeline(cycle, snapshot, paths, running, mode, isolatedPaths);
      }
      return;
    }

    let current = snapshot;
    for (;;) {
      const selection = this.#select(
        cycle,
        mode,
        current,
        paths,
        undefined,
        undefined,
        isolatedPaths,
      );
      if (selection === undefined) return;
      const published = await attemptRead("speculation", () =>
        this.publish(cycle, { ...selection, mode }),
      );
      if (published === null) return;
      current = repository.loadSnapshot(this.#repositoryId);
      if (published.kind === "conflicted" && selection.members.length > 1) continue;
      const prefix = current.batches.get(selection.batchId);
      if (prefix !== undefined && this.#canPrecede(prefix)) {
        await this.#fillPipeline(cycle, current, paths, prefix, mode, isolatedPaths);
      }
      return;
    }
  }

  async #fillPipeline(
    cycle: QueueModeCycle,
    snapshot: QueueSnapshot,
    paths: CandidatePaths,
    prefix: QueueBatchRecord,
    mode: SpeculativeMode,
    isolatedPaths: CandidatePaths = [],
  ): Promise<void> {
    if (
      this.#select(cycle, mode, snapshot, paths, undefined, prefix, isolatedPaths)?.batchId !==
      prefix.id
    )
      return;
    const selection = this.#select(cycle, mode, snapshot, paths, prefix);
    if (selection === undefined) return;
    const predecessor = this.options.repository.getBatch(this.#repositoryId, prefix.id);
    if (predecessor === undefined) throw new Error("Missing predecessor queue batch");
    await cycle.attemptRead("speculation", () =>
      this.publish(cycle, {
        ...selection,
        mode,
        predecessor,
        attemptKind: speculativeQueueAttemptKinds.dependent,
      }),
    );
  }

  #select(
    cycle: QueueModeCycle,
    mode: SpeculativeMode,
    snapshot: QueueSnapshot,
    paths: CandidatePaths,
    predecessor?: QueueBatchRecord,
    expected?: QueueBatchRecord,
    isolatedPaths: CandidatePaths = [],
  ):
    | {
        batchId: string;
        laneKey: string;
        members: BatchMember[];
        bypassedItemIds?: string[];
      }
    | undefined {
    const { baseSha, policy, startedAtMs } = cycle;
    const { targetRef } = this.options;
    const excluded = new Set(predecessor?.members.map(({ itemId }) => itemId));
    for (const batch of snapshot.batches.values()) {
      if (
        isSpeculativeQueueBatch(batch) &&
        batch.predecessor === undefined &&
        batch.baseSha === baseSha &&
        batch.scenarioId === mode &&
        batch.targetRef === targetRef &&
        batch.failureReason === "required_check_failed" &&
        batch.members.length === 1
      ) {
        for (const { itemId } of batch.members) excluded.add(itemId);
      }
    }
    let remaining = paths.filter(({ id }) => !excluded.has(id));
    let isolatedRemaining =
      predecessor === undefined ? isolatedPaths.filter(({ id }) => !excluded.has(id)) : [];
    while (remaining.length > 0 || isolatedRemaining.length > 0) {
      const topIsolated =
        isolatedRemaining.length > 0
          ? planQueueBatch(isolatedRemaining, {
              nowMs: startedAtMs,
              agingStepMs: policy.batch.agingStepMs,
              size: 1,
              maxBypass: policy.batch.maxBypass,
            }).members[0]
          : undefined;
      const topNormal =
        remaining.length > 0
          ? planQueueBatch(remaining, {
              nowMs: startedAtMs,
              agingStepMs: policy.batch.agingStepMs,
              size: 1,
              maxBypass: policy.batch.maxBypass,
            }).members[0]
          : undefined;
      let laneKey: string | null = null;
      let members: CandidatePaths[number][] = [];
      let bypassed: { readonly prNumber: number; readonly bypassCount: number }[] = [];
      let waitUntilMs: number | null = null;
      const isolatedWinsOrder =
        topIsolated !== undefined &&
        (topNormal === undefined ||
          planQueueBatch([topIsolated, topNormal], {
            nowMs: startedAtMs,
            agingStepMs: policy.batch.agingStepMs,
            size: 1,
            maxBypass: policy.batch.maxBypass,
          }).members[0]?.id === topIsolated.id);
      if (!isolatedWinsOrder && remaining.length > 0) {
        const planned = planSpeculativeQueueBatch(remaining, {
          batch: policy.batch,
          lanes: policy.lanes,
          nowMs: startedAtMs,
          agingStepMs: policy.batch.agingStepMs,
          maxBypass: policy.batch.maxBypass,
        });
        laneKey = planned.laneKey;
        members = planned.members;
        bypassed = planned.bypassed;
        waitUntilMs = planned.waitUntilMs;
      }
      if (laneKey === null) {
        if (topIsolated !== undefined && (isolatedWinsOrder || remaining.length === 0)) {
          laneKey = queueWorkflowIsolatedPath;
          members = [topIsolated];
        } else {
          if (expected === undefined && waitUntilMs !== null) {
            cycle.detail.batchWaitUntilMs = waitUntilMs;
            cycle.requestWake(waitUntilMs);
          }
          break;
        }
      }
      const compositionId = digest({
        repository: this.#repositoryId,
        targetRef,
        mode,
        base: baseSha,
        ...(predecessor && { predecessor: { id: predecessor.id, sha: predecessor.batchSha } }),
        laneKey,
        members: members.map(({ id }) => id),
      });
      const selectedMembers = members.map(({ id, prNumber, headSha }) => ({
        itemId: id,
        prNumber,
        headSha,
      }));
      // A sealed batch remains in order when newly queued members only extend its tail.
      if (
        expected?.laneKey === laneKey &&
        expected.members.every(({ itemId }, index) => members[index]?.id === itemId)
      ) {
        return { batchId: expected.id, laneKey, members: selectedMembers };
      }
      const maxAttempts = policy.speculation.speculativeAttempts ?? defaultSpeculativeAttempts;
      let batchId = compositionId;
      let attempt = 1;
      for (; attempt <= maxAttempts; attempt++) {
        const prior = snapshot.batches.get(batchId);
        if (prior === undefined) break;
        const retryable =
          prior.finishedAtMs !== null &&
          (prior.state === "checks_missing" ||
            prior.state === "technical_error" ||
            (prior.failureReason !== null && retryableFailureReasons.has(prior.failureReason)));
        if (!retryable) break;
        // Each attempt needs its own ledger identity and ephemeral ref.
        batchId = digest({ compositionId, attempt: attempt + 1 });
      }
      if (attempt > maxAttempts || snapshot.batches.has(batchId)) {
        const prior = snapshot.batches.get(batchId);
        if (prior?.state === "conflicted" && members.length > 1) {
          const conflictIndex = prior.members.findIndex((m) => m.stepOutcome === "conflict");
          remaining = excludeConflictingMember(
            remaining,
            members,
            conflictIndex === -1 ? members.length - 1 : conflictIndex,
          );
          continue;
        }
        const tested = new Set(members.map(({ id }) => id));
        remaining = remaining.filter(({ id }) => !tested.has(id));
        isolatedRemaining = isolatedRemaining.filter(({ id }) => !tested.has(id));
        continue;
      }
      const itemIdByPr = new Map(remaining.map(({ prNumber, id }) => [prNumber, id]));
      const bypassedItemIds = bypassed
        .map(({ prNumber }) => itemIdByPr.get(prNumber))
        .filter((id): id is string => id !== undefined);
      return {
        batchId,
        laneKey,
        members: selectedMembers,
        ...(bypassedItemIds.length > 0 && { bypassedItemIds }),
      };
    }
  }
}
