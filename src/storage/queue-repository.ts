import type {
  QueueBatchRecord,
  QueueEvent,
  QueueReadinessClass,
  QueueReason,
  QueueSnapshot,
  QueueStepPlan,
} from "../queue-state-machine.js";

export type QueueAppendResult =
  | { readonly status: "appended"; readonly seq: number; readonly plan: QueueStepPlan }
  // The event id was already recorded with the same payload: nothing was written.
  | { readonly status: "duplicate"; readonly seq: number };

export const queuePollScopes = { reconcile: "reconcile", poll: "poll" } as const;

export const queueDeliveryDispositions = {
  pending: "pending",
  processed: "processed",
  ignored: "ignored",
} as const;

export type QueueDeliveryDisposition =
  (typeof queueDeliveryDispositions)[keyof typeof queueDeliveryDispositions];

export interface QueueDeliveryRecord {
  readonly id: string;
  readonly githubDeliveryId: string;
  readonly installationId: string;
  readonly repositoryId: string;
  readonly eventName: string;
  readonly action: string | null;
  readonly subjectNumber: number | null;
  readonly headSha: string | null;
  readonly payloadDigest: string;
  readonly payloadJson: string;
  readonly disposition: QueueDeliveryDisposition;
  readonly reasonCode: string | null;
  readonly receivedAtMs: number;
  readonly processedAtMs: number | null;
}

type NullableDeliveryFields =
  | "action"
  | "subjectNumber"
  | "headSha"
  | "reasonCode"
  | "processedAtMs";

export type RecordQueueDeliveryInput = Omit<QueueDeliveryRecord, NullableDeliveryFields> &
  Partial<Pick<QueueDeliveryRecord, NullableDeliveryFields>>;

export interface QueueDeliveryRecordResult {
  readonly status: "recorded" | "duplicate";
  readonly id: string;
  readonly disposition: QueueDeliveryDisposition;
}

export interface QueueWorkflowBarrierHold {
  readonly prNumber: number;
  readonly headSha: string;
  readonly firstHeldAtMs: number;
  readonly lastHeldAtMs: number;
}

export interface QueuePrHeadObservation {
  readonly headSha: string;
  readonly atMs: number;
  /** A `pull_request.synchronize` webhook: the head moved at about this time. */
  readonly synchronize: boolean;
  /** A `pull_request.opened` webhook: this head existed when the pull request was created. */
  readonly opened?: boolean;
  /** Actor ID (`sender.id`) for `pull_request.synchronize` webhooks, when recorded. */
  readonly senderId?: string | null;
}

// `land_ref` advances the target through a compare-and-swap ref update. `merge_stack` submits
// GitHub's atomic stack merge for the top of a native stack, guarded by its exact head.
export const queueOutboxKinds = { landRef: "land_ref", mergeStack: "merge_stack" } as const;

export type QueueOutboxKind = (typeof queueOutboxKinds)[keyof typeof queueOutboxKinds];

export function isQueueOutboxKind(value: unknown): value is QueueOutboxKind {
  return Object.values<unknown>(queueOutboxKinds).includes(value);
}

// `pending` and `receipt_pending` are unresolved: the intent may or may not have reached GitHub
// and must be reconciled against the live ref before another landing starts. Every other status
// is a final resolution.
export const queueOutboxStatuses = {
  pending: "pending",
  receiptPending: "receipt_pending",
  landed: "landed",
  preemptedByExternalMerge: "preempted_by_external_merge",
  rejected: "rejected",
  notApplied: "not_applied",
  // GitHub reported a stack merge merged, but live pull requests or commits contradict the plan.
  contradicted: "contradicted",
} as const;

export function queueLandingIntentId(repositoryId: string, batchId: string): string {
  return `land:${repositoryId}:${batchId}`;
}

export type QueueOutboxStatus = (typeof queueOutboxStatuses)[keyof typeof queueOutboxStatuses];

export type QueueOutboxResolution = Exclude<QueueOutboxStatus, "pending" | "receipt_pending">;

export function isQueueOutboxStatus(value: unknown): value is QueueOutboxStatus {
  return Object.values<unknown>(queueOutboxStatuses).includes(value);
}

export function isQueueOutboxResolution(value: unknown): value is QueueOutboxResolution {
  return (
    isQueueOutboxStatus(value) &&
    value !== queueOutboxStatuses.pending &&
    value !== queueOutboxStatuses.receiptPending
  );
}

export interface QueueOutboxRecord {
  readonly id: string;
  readonly repositoryId: string;
  readonly batchId: string;
  readonly kind: QueueOutboxKind;
  readonly targetRef: string;
  readonly expectedOldSha: string;
  readonly newSha: string;
  readonly payloadJson: string;
  readonly payloadDigest: string;
  readonly status: QueueOutboxStatus;
  readonly observedSha: string | null;
  // GitHub's identifier for an accepted asynchronous mutation, set once after submission.
  readonly receiptRef: string | null;
  // The target tip GitHub actually built a landed stack merge on, when it can be proved.
  readonly landedBaseSha: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly resolvedAtMs: number | null;
}

export type RecordQueueOutboxIntentInput = Pick<
  QueueOutboxRecord,
  | "id"
  | "repositoryId"
  | "batchId"
  | "kind"
  | "targetRef"
  | "expectedOldSha"
  | "newSha"
  | "payloadJson"
  | "createdAtMs"
>;

export interface QueueOutboxIntentResult {
  readonly status: "recorded" | "duplicate";
  readonly record: QueueOutboxRecord;
}

// A batch with each member resolved to the pull request its item tracks, in batch order. Member
// heads come from the immutable `queue_batch_members` rows written at assembly.
export interface QueueBatchComposition {
  readonly batch: QueueBatchRecord;
  readonly members: readonly {
    readonly itemId: string;
    readonly prNumber: number;
    readonly headSha: string;
  }[];
}

export interface QueueFailedSingletonContext {
  readonly batchId: string;
  readonly candidateShas: readonly string[];
}

export interface QueueBatchConflictContext {
  readonly batchId: string;
  readonly baseSha: string;
  readonly conflictPaths: readonly string[];
  readonly prefixMembers: readonly {
    readonly prNumber: number;
    readonly headSha: string;
  }[];
}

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

export interface QueuePendingRef {
  readonly id: string;
  readonly laneKey: string;
  readonly batchSha: string;
}

export interface QueueStorageMaintenanceResult {
  readonly autoVacuumMode: number;
  readonly freelistBefore: number;
  readonly freelistAfter: number;
  readonly walBusy: boolean;
  readonly walLogPages: number;
  readonly walCheckpointedPages: number;
}

// The GROM Queue ledger. Events are the source of truth; item and batch rows are their
// materialization and must always equal a replay of the events (`verifyQueueReplay`).
export interface QueueRepository {
  loadSnapshot(repositoryId: string): QueueSnapshot;
  // Atomically plans, records and applies the event. An expected plan must match the plan
  // computed under the writer lock.
  appendEvent(event: QueueEvent, expectedPlan?: QueueStepPlan): QueueAppendResult;
  /** The legacy digest is evaluated only for a receipt written before raw-body hashing. */
  recordDelivery(
    input: RecordQueueDeliveryInput,
    legacyDigest?: () => string,
  ): QueueDeliveryRecordResult;
  listPendingDeliveries(limit?: number): QueueDeliveryRecord[];
  markDeliveryProcessed(
    id: string,
    disposition: QueueDeliveryDisposition,
    processedAtMs: number,
    reasonCode?: string | null,
    headSha?: string | null,
  ): boolean;
  // Deliveries of one repository settled with the given reason, in receipt order.
  listDeliveriesWithReason(repositoryId: string, reasonCode: string): QueueDeliveryRecord[];
  // Every moment a poll or a webhook reported a head of the pull request, in time order.
  listPrHeadObservations(repositoryId: string, prNumber: number): QueuePrHeadObservation[];
  latestPrObservation(
    repositoryId: string,
    prNumber: number,
  ): { seq: number; eventId: string } | undefined;
  // Observations retain first and last sighting times. The result tells whether a row was inserted.
  recordPollCycle(cycle: QueuePollCycleRecord): boolean;
  recordPrSnapshot(snapshot: QueuePrSnapshotRecord): boolean;
  recordCiObservation(observation: QueueCiObservationRecord): boolean;
  // The start of the latest reconcile cycle that covered closed pull requests completely.
  lastCompleteReconcile(repositoryId: string, targetRef: string): number | null;
  // The workflow barrier as poll cycles started since `sinceMs` evaluated it on this target tip:
  // the start of the latest such cycle, and each pull request head that held in any of them with
  // its first and last holding cycle, as recorded in the cycle detail.
  listWorkflowBarrierHolds(input: {
    readonly repositoryId: string;
    readonly targetRef: string;
    readonly baseSha: string;
    readonly sinceMs: number;
  }): {
    readonly lastEvaluatedAtMs: number | null;
    readonly holds: readonly QueueWorkflowBarrierHold[];
  };
  // GitHub rate-limit pauses survive restarts so a new process does not resume polling early.
  loadGitHubPause(installationId: string): number;
  recordGitHubPause(installationId: string, untilMs: number): void;
  // Durably records an immutable mutation intent before GitHub is touched. Re-recording the same
  // intent is a duplicate; a different intent for the same identity is a conflict, and so is a
  // second unresolved intent for the same target branch.
  recordOutboxIntent(input: RecordQueueOutboxIntentInput): QueueOutboxIntentResult;
  getOutboxIntent(repositoryId: string, id: string): QueueOutboxRecord | undefined;
  getBatch(repositoryId: string, id: string): QueueBatchComposition | undefined;
  getLatestBatchConflict?(
    repositoryId: string,
    targetRef: string,
    baseSha: string,
    scenarioId: string,
    prNumber: number,
    headSha: string,
  ): QueueBatchConflictContext | undefined;
  getLatestFailedSingletonContext?(
    repositoryId: string,
    targetRef: string,
    prNumber: number,
    headSha: string,
  ): QueueFailedSingletonContext | undefined;
  getPendingRef(repositoryId: string, batchId: string): QueuePendingRef | undefined;
  maintain?(options?: { readonly incrementalVacuumPages?: number }): QueueStorageMaintenanceResult;
  listFinishedPendingRefs(repositoryId: string, targetRef: string): QueuePendingRef[];
  clearPendingRef(repositoryId: string, batchId: string): void;
  listUnresolvedOutbox(repositoryId: string): QueueOutboxRecord[];
  listLandedOutbox(repositoryId: string, targetRef: string): QueueOutboxRecord[];
  // The mutation was attempted but its outcome is unknown. The intent stays unresolved.
  markOutboxReceiptPending(repositoryId: string, id: string, atMs: number): boolean;
  // Stores GitHub's receipt for an accepted asynchronous mutation once, while unresolved.
  recordOutboxReceiptRef(
    repositoryId: string,
    id: string,
    receiptRef: string,
    atMs: number,
  ): boolean;
  // Records the final, evidence-backed outcome once. Returns false if already resolved or absent.
  resolveOutbox(
    repositoryId: string,
    id: string,
    status: QueueOutboxResolution,
    atMs: number,
    observedSha: string | null,
    landedBaseSha?: string | null,
  ): boolean;
  close(): Promise<void>;
}
