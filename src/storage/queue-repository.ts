import type {
  QueueEvent,
  QueueReadinessClass,
  QueueReason,
  QueueReplaySource,
  QueueStepPlan,
} from "../queue-state-machine.js";

export type QueueAppendResult =
  | { readonly status: "appended"; readonly seq: number; readonly plan: QueueStepPlan }
  // The event id was already recorded with the same payload: nothing was written.
  | { readonly status: "duplicate"; readonly seq: number };

export const queuePollScopes = { reconcile: "reconcile", poll: "poll" } as const;

export interface QueuePollCycleRecord {
  readonly id: string;
  readonly repositoryId: string;
  readonly targetRef: string;
  readonly scope: string;
  readonly startedAtMs: number;
  readonly finishedAtMs: number | null;
  readonly outcome: string;
  readonly http200: number;
  readonly http304: number;
  readonly httpErr: number;
  readonly partial: boolean;
  readonly detail: Readonly<Record<string, unknown>> | null;
}

export interface QueuePrSnapshotRecord {
  readonly id: string;
  readonly repositoryId: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly baseRef: string;
  readonly draft: boolean;
  readonly mergeableState: string | null;
  readonly readiness: QueueReadinessClass;
  readonly readinessReason: QueueReason | null;
  readonly mergedAtMs: number | null;
  readonly mergeCommitSha: string | null;
  readonly observedAtMs: number;
}

export interface QueueCiObservationRecord {
  readonly id: string;
  readonly repositoryId: string;
  readonly sha: string;
  readonly checkRunId: number | null;
  readonly workflowRunId: number | null;
  readonly runAttempt: number | null;
  readonly name: string;
  readonly appId: number | null;
  readonly eventName: string | null;
  readonly status: string;
  readonly conclusion: string | null;
  readonly headSha: string | null;
  readonly mergeSha: string | null;
  readonly startedAtMs: number | null;
  readonly completedAtMs: number | null;
  readonly observedAtMs: number;
}

// The GROM Queue ledger. Events are the source of truth; item and batch rows are their
// materialization and must always equal a replay of the events (`verifyQueueReplay`).
export interface QueueRepository extends QueueReplaySource {
  // Atomically plans, records and applies the event. An expected plan must match the plan
  // computed under the writer lock.
  appendEvent(event: QueueEvent, expectedPlan?: QueueStepPlan): QueueAppendResult;
  latestPrObservation(
    repositoryId: string,
    prNumber: number,
  ): { seq: number; eventId: string } | undefined;
  // Observations retain first and last sighting times. The result tells whether a row was inserted.
  recordPollCycle(cycle: QueuePollCycleRecord): boolean;
  recordPrSnapshot(snapshot: QueuePrSnapshotRecord): boolean;
  recordCiObservation(observation: QueueCiObservationRecord): boolean;
  close(): Promise<void>;
}
