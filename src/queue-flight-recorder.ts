import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createRotatingFileSink, type LogFileOptions, type RotatingFileSink } from "./log-sink.js";
import type {
  QueueEffect,
  QueueEvent,
  QueueEventBody,
  QueueStepPlan,
  QueueTransition,
} from "./queue-state-machine.js";

import type { QueueRepository } from "./storage/queue-repository.js";

export const queueFlightSchemaVersion = "grom-queue-flight.v1";
export const queueFlightFileStem = "grom-queue";

export function queueFlightLogDirectory(hostStatePath: string): string {
  return join(hostStatePath, "queue", "logs");
}

export interface QueueFlightEntry {
  readonly seq: number;
  readonly event: QueueEvent;
  readonly plan: QueueStepPlan;
}

// Diagnostic only: SQLite stays the single source of truth. Records carry identifiers, refs, SHAs,
// and vocabulary values; never event payload prose, tokens, or source content.
function transitionRecord(transition: QueueTransition): Record<string, string | number | null> {
  return {
    entity_type: transition.entityType,
    entity_id: transition.entityId,
    from_state: transition.fromState,
    to_state: transition.toState,
    reason: transition.reason,
    at_ms: transition.atMs,
  };
}

function effectRecord(effect: QueueEffect): Record<string, string> {
  switch (effect.kind) {
    case "fetch_mirror":
      return {
        kind: effect.kind,
        repository_id: effect.repositoryId,
        target_ref: effect.targetRef,
        sha: effect.sha,
      };
    case "assemble_batch":
      return {
        kind: effect.kind,
        repository_id: effect.repositoryId,
        target_ref: effect.targetRef,
        lane_key: effect.laneKey,
      };
    case "record_scenario":
      return {
        kind: effect.kind,
        repository_id: effect.repositoryId,
        batch_id: effect.batchId,
        scenario_id: effect.scenarioId,
        outcome: effect.outcome,
      };
  }
}

export function serializeQueueFlightRecord(entry: QueueFlightEntry): string {
  return JSON.stringify({
    schema_version: queueFlightSchemaVersion,
    seq: entry.seq,
    event_id: entry.event.eventId,
    kind: entry.event.kind,
    observed_at_ms: entry.event.observedAtMs,
    simulated: entry.event.simulated,
    transitions: entry.plan.transitions.map(transitionRecord),
    effects: entry.plan.effects.map(effectRecord),
  });
}

// One attempt or resolution of GitHub's atomic stack merge, which has no batch event of its own.
export interface QueueFlightStackLanding {
  readonly repositoryId: string;
  readonly targetRef: string;
  readonly stackNumber: number;
  // The isolated workflow path, when the stack changes `.github/workflows/`.
  readonly path?: string;
  readonly members: readonly { readonly prNumber: number; readonly headSha: string }[];
  readonly baseSha: string;
  // The landing outcome status, from the landing vocabulary.
  readonly status: string;
  readonly intentId: string | null;
  readonly landedSha?: string;
  readonly landedOnMovedBase?: boolean | null;
}

export function serializeQueueFlightStackLanding(entry: QueueFlightStackLanding): string {
  return JSON.stringify({
    schema_version: queueFlightSchemaVersion,
    kind: "stack_landing",
    repository_id: entry.repositoryId,
    target_ref: entry.targetRef,
    stack_number: entry.stackNumber,
    ...(entry.path === undefined ? {} : { landing_path: entry.path }),
    members: entry.members.map(({ prNumber, headSha }) => ({
      pr_number: prNumber,
      head_sha: headSha,
    })),
    base_sha: entry.baseSha,
    status: entry.status,
    intent_id: entry.intentId,
    ...(entry.landedSha === undefined ? {} : { landed_sha: entry.landedSha }),
    ...(entry.landedOnMovedBase === undefined
      ? {}
      : { landed_on_moved_base: entry.landedOnMovedBase }),
  });
}

export interface QueueFlightRecorder {
  // Called only after the event's transaction has committed.
  record(entry: QueueFlightEntry): void;
  stackLanding(entry: QueueFlightStackLanding): void;
  close(): void;
}

export function createQueueFlightRecorder(
  options: LogFileOptions & {
    readonly now?: () => Date;
    readonly onFailure?: (error: unknown) => void;
  },
): QueueFlightRecorder {
  const sink: RotatingFileSink = createRotatingFileSink({
    ...options,
    fileStem: queueFlightFileStem,
  });
  return {
    record(entry: QueueFlightEntry): void {
      sink.write(serializeQueueFlightRecord(entry));
    },
    stackLanding(entry: QueueFlightStackLanding): void {
      sink.write(serializeQueueFlightStackLanding(entry));
    },
    close(): void {
      sink.close();
    },
  };
}

export interface QueueEventResources {
  readonly repositoryId: number;
  readonly repository: QueueRepository;
  readonly flight: QueueFlightRecorder;
  readonly now?: () => number;
}

export class QueueEventRecorder {
  constructor(
    private readonly resources: QueueEventResources,
    private readonly simulated: boolean,
  ) {}

  event(body: QueueEventBody, eventId: string = randomUUID()): QueueEvent {
    return {
      ...body,
      eventId,
      observedAtMs: (this.resources.now ?? Date.now)(),
      repositoryId: String(this.resources.repositoryId),
      simulated: this.simulated,
    };
  }

  record(body: QueueEventBody): void {
    this.append(this.event(body));
  }

  append(event: QueueEvent, expectedPlan?: QueueStepPlan): void {
    const { repository, flight } = this.resources;
    const result = repository.appendEvent(event, expectedPlan);
    if (result.status === "appended") flight.record({ seq: result.seq, event, plan: result.plan });
  }
}
