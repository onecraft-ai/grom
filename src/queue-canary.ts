import { defaultGromConfig, type GromConfig } from "./grom-config.js";
import { planSpeculativeQueueBatch } from "./queue-bisection.js";
import {
  evaluateQueueCiGate,
  type QueueCiGateResult,
  type QueueCiObservation,
} from "./queue-ci-gate.js";
import { isQueueGitOid } from "./queue-git-mirror.js";
import type { QueueLaneItem } from "./queue-lanes.js";
import type { QueueCandidate, QueueReadinessInput } from "./queue-policy.js";

export interface QueueRefPublisher {
  // Bound to one verified repository and its reserved canary namespace.
  // Create without replacing an existing ref.
  create(ref: string, candidateSha: string): Promise<void>;
  // Delete only if the current ref still points at expectedSha. An absent ref is already clean.
  delete(ref: string, expectedSha: string): Promise<void>;
}

interface CanaryBatch {
  readonly lane: string;
  readonly batchId: string;
  readonly candidateSha: string;
  readonly missingDeadlineMs: number;
  readonly staleAtMs: number;
}

interface TrackedRef {
  readonly batch: CanaryBatch;
  state: "publishing" | "active" | "completed" | "superseded" | "stale" | "deleting";
}

function canaryRef({ lane, batchId }: CanaryBatch): string {
  if (lane.length === 0 || !lane.isWellFormed() || !/^[a-zA-Z0-9_-]+$/u.test(batchId)) {
    throw new Error("Invalid queue canary lane or batch ID");
  }
  // Lane keys are path prefixes, including "/" for the repository root.
  const segment = encodeURIComponent(lane).replace(
    /[.*~]/gu,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `refs/heads/grom-queue/${segment}/batch-${batchId}`;
}

export class QueueCanary {
  readonly #refs = new Map<string, TrackedRef>();

  constructor(
    private readonly publisher: QueueRefPublisher,
    private readonly policy: Pick<GromConfig["queue"], "batch" | "lanes"> = defaultGromConfig.queue,
  ) {}

  planBatch<T extends QueueCandidate & QueueLaneItem>(
    candidates: readonly T[],
    options: { readonly nowMs: number; readonly agingStepMs: number; readonly maxBypass?: number },
  ) {
    return planSpeculativeQueueBatch(candidates, {
      ...options,
      batch: this.policy.batch,
      lanes: this.policy.lanes,
    });
  }

  async publish(batch: CanaryBatch): Promise<string> {
    const ref = canaryRef(batch);
    if (
      !isQueueGitOid(batch.candidateSha) ||
      !Number.isSafeInteger(batch.missingDeadlineMs) ||
      !Number.isSafeInteger(batch.staleAtMs) ||
      batch.missingDeadlineMs < 0 ||
      batch.staleAtMs <= batch.missingDeadlineMs
    ) {
      throw new Error("Invalid queue canary candidate SHA or deadlines");
    }
    if (this.#refs.has(ref)) throw new Error("Queue canary ref is already tracked");

    const tracked: TrackedRef = { batch: { ...batch }, state: "publishing" };
    this.#refs.set(ref, tracked);
    try {
      await this.publisher.create(ref, batch.candidateSha);
      tracked.state = "active";
      return ref;
    } catch (error) {
      // The publisher may have created the ref before the response was lost.
      tracked.state = "stale";
      throw error;
    }
  }

  evaluate(
    ref: string,
    requiredChecks: QueueReadinessInput["requiredChecks"],
    observation: QueueCiObservation,
    nowMs: number,
  ): QueueCiGateResult {
    const tracked = this.#refs.get(ref);
    if (tracked?.state !== "active" || nowMs >= tracked.batch.staleAtMs) {
      throw new Error("Queue canary ref is inactive or stale");
    }
    const { candidateSha, missingDeadlineMs } = tracked.batch;
    const result = evaluateQueueCiGate({
      candidateSha,
      requiredChecks,
      observation,
      nowMs,
      missingDeadlineMs,
    });
    if (result.status !== "pending" && result.status !== "infra_failure") {
      tracked.state = "completed";
    }
    return result;
  }

  supersede(ref: string): void {
    const tracked = this.#refs.get(ref);
    if (tracked?.state === "publishing") {
      throw new Error("Queue canary ref is still being published");
    }
    if (tracked?.state === "active") tracked.state = "superseded";
  }

  async cleanup(nowMs: number): Promise<void> {
    const errors: unknown[] = [];
    for (const [ref, tracked] of [...this.#refs]) {
      if (tracked.state === "active" && nowMs >= tracked.batch.staleAtMs) tracked.state = "stale";
      const { state } = tracked;
      if (state !== "completed" && state !== "superseded" && state !== "stale") continue;
      tracked.state = "deleting";
      try {
        await this.publisher.delete(ref, tracked.batch.candidateSha);
        this.#refs.delete(ref);
      } catch (error) {
        tracked.state = state;
        errors.push(error);
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, "Queue canary ref cleanup failed");
  }
}
