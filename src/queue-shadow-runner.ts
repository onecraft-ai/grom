import { createHash } from "node:crypto";
import { QueueEventRecorder, type QueueEventResources } from "./queue-flight-recorder.js";
import type { QueueGitMirror } from "./queue-git-mirror.js";
import { planQueueBatch, shadowBatchScenarioIds, shadowBatchSizes } from "./queue-policy.js";
import type { QueueCandidateInLane, QueueModeCycle, QueueModeRunner } from "./queue-runner.js";
import { shadowQueueAttemptKind } from "./queue-state-machine.js";

export class ShadowQueueRunner implements QueueModeRunner {
  readonly mode = "shadow";
  readonly #repositoryId: string;
  readonly #now: () => number;
  readonly #events: QueueEventRecorder;

  constructor(
    private readonly options: QueueEventResources & {
      readonly targetRef: string;
      readonly mirror: QueueGitMirror;
      readonly signal?: AbortSignal;
    },
  ) {
    this.#repositoryId = String(options.repositoryId);
    this.#now = options.now ?? Date.now;
    this.#events = new QueueEventRecorder(options, true);
  }

  async settle(_cycle: QueueModeCycle): Promise<boolean> {
    return true;
  }

  async advance(cycle: QueueModeCycle): Promise<void> {
    const prepared = await cycle.prepareCandidates();
    if (prepared === null) return;
    const { candidates } = prepared;
    const { baseSha, startedAtMs } = cycle;
    const { signal } = this.options;
    for (const size of shadowBatchSizes) {
      let remaining = candidates;
      while (remaining.length > 0) {
        signal?.throwIfAborted();
        const { members } = planQueueBatch(remaining, {
          nowMs: startedAtMs,
          agingStepMs: 60_000,
          size,
        });
        await this.#assemble(baseSha, members, size);
        const selected = new Set(members.map(({ id }) => id));
        remaining = remaining.filter(({ id }) => !selected.has(id));
      }
    }
  }

  async #assemble(
    baseSha: string,
    candidates: readonly QueueCandidateInLane[],
    size: (typeof shadowBatchSizes)[number],
  ): Promise<void> {
    const { repository, mirror, targetRef } = this.options;
    const members = candidates.map(({ id }) => id);
    const batchId = createHash("sha256")
      .update(JSON.stringify([this.#repositoryId, targetRef, baseSha, size, members]))
      .digest("hex");
    if (repository.loadSnapshot(this.#repositoryId).batches.has(batchId)) return;
    const lane = candidates[0]?.cohortLane ?? "fifo";
    const authorDateMs = this.#now();
    this.#events.record({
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
    try {
      this.#events.record(
        await mirror.assembleBatch(batchId, baseSha, candidates, authorDateMs, this.options.signal),
      );
    } finally {
      await mirror.releaseBatch(batchId);
    }
  }
}
