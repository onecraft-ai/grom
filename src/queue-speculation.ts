import { createHash, randomUUID } from "node:crypto";
import { evaluateQueueCiGate } from "./queue-ci-gate.js";
import { type QueueRefPublisher, queueEphemeralRef } from "./queue-ephemeral-ref.js";
import { QueueEventRecorder, type QueueEventResources } from "./queue-flight-recorder.js";
import type { QueueGitMirror } from "./queue-git-mirror.js";
import {
  observeBranchPolicy,
  observeQueueCommitChecks,
  queueLandingChecks,
} from "./queue-github-observations.js";
import { QueueGitHubFatal, type QueueGitHubPoller } from "./queue-github-poller.js";
import { planSpeculativeQueueBatch } from "./queue-policy.js";
import type { QueueModeCycle } from "./queue-runner.js";
import {
  confirmedQueueBatchId,
  isSpeculativeQueueBatch,
  landingBatchStates,
  type QueueBatchRecord,
  type QueueEventBody,
  type QueueReason,
  speculativeQueueAttemptKinds,
} from "./queue-state-machine.js";
import type { QueueBatchComposition, QueuePendingRef } from "./storage/queue-repository.js";

export type SpeculativeMode = "canary" | "active";

export interface QueueSpeculativeVerdict {
  readonly mode: SpeculativeMode;
  passed(batch: QueueBatchComposition, cycle: QueueModeCycle): Promise<"continue" | "stop">;
}

type BatchMember = QueueBatchComposition["members"][number];
const missingCheckWaitMs = 10 * 60_000;
const siblingTransitionGraceMs = 2 * 60_000;
const speculativeAttempts = 3;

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

export class QueueSpeculation {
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
      readonly signal?: AbortSignal;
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
    if (ref !== undefined) await this.#delete(ref, detail);
  }

  async sweep(detail: Record<string, unknown>): Promise<void> {
    const { repository, targetRef } = this.options;
    for (const ref of repository.listFinishedPendingRefs(this.#repositoryId, targetRef)) {
      await this.#delete(ref, detail);
    }
  }

  async #delete(ref: QueuePendingRef, detail: Record<string, unknown>): Promise<void> {
    const { refPublisher, repository, signal } = this.options;
    signal?.throwIfAborted();
    try {
      await refPublisher.delete(speculativeRef(ref), ref.batchSha);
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
      readonly parent?: QueueBatchRecord;
      readonly attemptKind?: string;
    },
  ): Promise<SpeculationPublishOutcome> {
    const { batchId, mode, laneKey, members, parent } = input;
    const { baseSha, detail, verifySpeculation } = cycle;
    const { mirror, repository, targetRef, refPublisher } = this.options;
    if (!(await verifySpeculation(baseSha, members, mode))) return { kind: "done" };
    const authorDateMs = this.#now();
    this.record({
      kind: "batch_assembly_started",
      payload: {
        batchId,
        targetRef,
        baseSha,
        authorDateMs,
        memberItemIds: members.map(({ itemId }) => itemId),
        scenarioId: mode,
        attemptKind: input.attemptKind ?? speculativeQueueAttemptKinds.initial,
        laneKey,
        parentBatchId: parent?.id ?? null,
        depth: parent === undefined ? 0 : parent.depth + 1,
      },
    });
    try {
      const result = await mirror.assembleBatch(
        batchId,
        baseSha,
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
      if (!(await verifySpeculation(baseSha, members, mode))) {
        this.record({
          kind: "batch_superseded",
          payload: { batchId, reason: "member_withdrawn" },
        });
        return { kind: "done" };
      }
      const composition = repository.getBatch(this.#repositoryId, batchId);
      if (composition?.batch.state !== "built") throw new Error("Missing built queue batch");
      // Persist the ref identity before the push, including when its response is lost.
      this.record({ kind: "batch_testing_started", payload: { batchId } });
      try {
        await refPublisher.create(speculativeRef(composition.batch), candidateSha);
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

  async settle(cycle: QueueModeCycle, verdict: QueueSpeculativeVerdict): Promise<boolean> {
    const mode = verdict.mode;
    for (const batch of this.options.repository.loadSnapshot(this.#repositoryId).batches.values()) {
      if (
        batch.targetRef !== this.options.targetRef ||
        batch.scenarioId !== mode ||
        !isSpeculativeQueueBatch(batch) ||
        batch.finishedAtMs !== null ||
        landingBatchStates.has(batch.state)
      )
        continue;
      const result = await cycle.attemptRead("speculation", () =>
        this.#settleBatch(batch.id, cycle, verdict),
      );
      if (result !== "continue") return false;
    }
    return true;
  }

  async #settleBatch(
    batchId: string,
    cycle: QueueModeCycle,
    verdict: QueueSpeculativeVerdict,
  ): Promise<"continue" | "stop"> {
    const { repository, api, targetRef } = this.options;
    const { baseSha, observedMembers, detail, verifySpeculation } = cycle;
    const { mode } = verdict;
    const composition = repository.getBatch(this.#repositoryId, batchId);
    if (composition === undefined) throw new Error("Missing queue batch composition");
    const { batch, members } = composition;
    const { batchSha } = batch;
    const payload = { batchId };
    const cancel = (reason: QueueReason) =>
      this.record({ kind: "batch_cancelled", payload: { batchId, reason } });
    const report = (status: string, reason?: string) => {
      detail.speculation = { batchId, status, ...(reason === undefined ? {} : { reason }) };
    };
    if (members.some(({ prNumber }) => !observedMembers.has(prNumber))) return "stop";
    if (!(await verifySpeculation(baseSha, members, mode))) {
      await this.cleanBeforeFinish(batchId, detail);
      this.record({
        kind: "batch_superseded",
        payload: { batchId, reason: "member_withdrawn" },
      });
      report("superseded", "member_withdrawn");
      return "stop";
    }
    if (batchSha === null || (batch.state !== "testing" && batch.state !== "passed")) {
      await this.cleanBeforeFinish(batchId, detail);
      cancel("shutdown");
      return "continue";
    }

    const required = await observeBranchPolicy(api, this.#root, targetRef);
    const observed = await observeQueueCommitChecks(api, this.#root, batchSha);
    const gate = evaluateQueueCiGate({
      candidateSha: batchSha,
      requiredChecks: required.complete ? (required.policy?.requiredChecks ?? null) : null,
      observation: {
        sha: batchSha,
        complete: observed.checksComplete,
        checks: queueLandingChecks(observed.gateChecks, observed.statusChecks),
      },
      nowMs: this.#now(),
      missingDeadlineMs: batch.createdAtMs + missingCheckWaitMs,
      siblingGraceMs: siblingTransitionGraceMs,
      startedAtMs: batch.createdAtMs,
      ...(this.options.maxWaitMs === undefined ? {} : { maxWaitMs: this.options.maxWaitMs }),
    });
    report(gate.status, "reason" in gate ? gate.reason : undefined);
    if (gate.status === "pending") return "stop";

    const parent =
      batch.parentBatchId === null
        ? undefined
        : repository.getBatch(this.#repositoryId, batch.parentBatchId);
    const failedBatchId = confirmedQueueBatchId(batch, parent?.batch);
    if (gate.status === "passed") {
      if (!(await verifySpeculation(baseSha, members, mode))) return "stop";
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
    await this.cleanBeforeFinish(batchId, detail);
    let retryUsed = batch.attemptKind === speculativeQueueAttemptKinds.retry;
    let ancestor = parent?.batch;
    while (!retryUsed && ancestor !== undefined) {
      retryUsed = ancestor.attemptKind === speculativeQueueAttemptKinds.retry;
      ancestor =
        ancestor.parentBatchId === null
          ? undefined
          : repository.getBatch(this.#repositoryId, ancestor.parentBatchId)?.batch;
    }
    const retry = gate.status === "infra_failure" && !retryUsed;
    const failed = gate.status === "failed" && batch.state === "testing";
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

  async advance(cycle: QueueModeCycle, mode: SpeculativeMode): Promise<void> {
    const { requiredChecks, baseSha, policy, startedAtMs, localHeads, attemptRead } = cycle;
    if (requiredChecks == null || requiredChecks.length === 0) return;
    const prepared = await cycle.prepareCandidates();
    if (prepared === null) return;
    const { paths } = prepared;
    const { repository, targetRef } = this.options;
    const snapshot = repository.loadSnapshot(this.#repositoryId);
    const failedHeads = new Set(
      [...snapshot.batches.values()]
        .filter(
          (batch) =>
            isSpeculativeQueueBatch(batch) &&
            batch.baseSha === baseSha &&
            batch.scenarioId === mode &&
            batch.targetRef === targetRef &&
            batch.failureReason === "required_check_failed" &&
            batch.members.length === 1,
        )
        .flatMap(({ members }) => members.map(({ itemId }) => itemId)),
    );
    let remaining = paths.filter(
      ({ id, headSha }) => localHeads.has(headSha) && !failedHeads.has(id),
    );
    while (remaining.length > 0) {
      const { laneKey, members, waitUntilMs } = planSpeculativeQueueBatch(remaining, {
        batch: policy.batch,
        lanes: policy.lanes,
        nowMs: startedAtMs,
        agingStepMs: 60_000,
      });
      if (laneKey === null) {
        if (waitUntilMs !== null) {
          cycle.detail.batchWaitUntilMs = waitUntilMs;
          cycle.requestWake(waitUntilMs);
        }
        break;
      }
      const compositionId = digest({
        repository: this.#repositoryId,
        targetRef,
        mode,
        base: baseSha,
        laneKey,
        members: members.map(({ id }) => id),
      });
      let batchId = compositionId;
      let attempt = 1;
      for (; attempt <= speculativeAttempts; attempt++) {
        const prior = snapshot.batches.get(batchId);
        if (prior === undefined) break;
        if (
          prior.finishedAtMs === null ||
          (prior.state !== "checks_missing" &&
            prior.failureReason !== "ref_publish_failed" &&
            prior.failureReason !== "queue_mode_changed" &&
            prior.failureReason !== "landing_refused")
        )
          break;
        // Each attempt needs its own ledger identity and ephemeral ref.
        batchId = digest({ compositionId, attempt: attempt + 1 });
      }
      if (attempt > speculativeAttempts || snapshot.batches.has(batchId)) {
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
        continue;
      }
      const outcome = await attemptRead("speculation", () =>
        this.publish(cycle, {
          batchId,
          mode,
          laneKey,
          members: members.map(({ id, prNumber, headSha }) => ({
            itemId: id,
            prNumber,
            headSha,
          })),
        }),
      );
      if (outcome?.kind === "conflicted" && members.length > 1) {
        remaining = excludeConflictingMember(remaining, members, outcome.conflictIndex);
        continue;
      }
      break;
    }
  }
}
