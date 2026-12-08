import { randomUUID } from "node:crypto";
import type { QueueModeCycle, QueueModeRunner } from "./queue-runner.js";
import type { QueueSpeculation, QueueSpeculativeVerdict } from "./queue-speculation.js";
import { speculativeQueueAttemptKinds } from "./queue-state-machine.js";
import type { QueueBatchComposition, QueueRepository } from "./storage/queue-repository.js";

export class CanaryQueueRunner implements QueueModeRunner, QueueSpeculativeVerdict {
  readonly mode = "canary";

  constructor(
    private readonly speculation: QueueSpeculation,
    private readonly repository: Pick<QueueRepository, "getBatch">,
  ) {}

  settle(cycle: QueueModeCycle): Promise<boolean> {
    return this.speculation.settle(cycle, this);
  }

  advance(cycle: QueueModeCycle): Promise<void> {
    return this.speculation.advance(cycle, this.mode);
  }

  async passed({ batch, members }: QueueBatchComposition, cycle: QueueModeCycle): Promise<"stop"> {
    const { parentBatchId, attemptKind, id: batchId } = batch;
    const payload = { batchId };
    // A retry or a confirmation stands in for the batch it re-tested.
    const original =
      (attemptKind === speculativeQueueAttemptKinds.retry ||
        attemptKind === speculativeQueueAttemptKinds.confirm) &&
      parentBatchId !== null
        ? this.repository.getBatch(batch.repositoryId, parentBatchId)?.batch
        : batch;

    await this.speculation.cleanBeforeFinish(batchId, cycle.detail);
    if (original?.attemptKind === speculativeQueueAttemptKinds.interaction) {
      this.speculation.record({ kind: "batch_interaction", payload });
      cycle.detail.speculation = { batchId, status: "split", reason: "interaction" };
      return "stop";
    }
    this.speculation.record({ kind: "batch_canary_passed", payload });

    // A green prefix alone cannot distinguish a bad suffix from an interaction.
    const failedParent =
      original?.parentBatchId == null
        ? undefined
        : this.repository.getBatch(batch.repositoryId, original.parentBatchId);
    if (failedParent?.batch.state === "split" && failedParent.members.length > members.length) {
      await this.speculation.publish(cycle, {
        batchId: randomUUID(),
        mode: this.mode,
        laneKey: batch.laneKey,
        members: failedParent.members.slice(members.length),
        parent: batch,
        attemptKind: speculativeQueueAttemptKinds.interaction,
      });
    }
    return "stop";
  }
}
