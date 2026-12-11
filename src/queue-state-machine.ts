import { isDeepStrictEqual } from "node:util";

// Every mutable queue vocabulary has exactly one runtime owner: these registries. SQLite only
// checks the structural token shape, so adding an entry never needs a schema migration.

export const queueItemStates = [
  "observed",
  "queued",
  "batched",
  "landed",
  "evicted",
  "withdrawn",
  "superseded",
] as const;
export type QueueItemState = (typeof queueItemStates)[number];

export const terminalQueueItemStates: ReadonlySet<QueueItemState> = new Set<QueueItemState>([
  "landed",
  "evicted",
  "withdrawn",
  "superseded",
]);

const queueItemTransitionTargets: Readonly<Record<QueueItemState, readonly QueueItemState[]>> = {
  observed: ["queued", "landed", "evicted", "withdrawn", "superseded"],
  // An eligible item that becomes blocked or unknown goes back to waiting in `observed`.
  queued: ["observed", "batched", "landed", "evicted", "withdrawn", "superseded"],
  batched: ["queued", "landed", "evicted", "withdrawn", "superseded"],
  landed: [],
  evicted: [],
  withdrawn: [],
  superseded: [],
};

export const queueBatchStates = [
  "assembling",
  "built",
  "testing",
  "passed",
  "landing",
  "receipt_pending",
  "landed",
  "failed",
  "bisecting",
  "split",
  "conflicted",
  "technical_error",
  "checks_missing",
  "superseded",
  "cancelled",
] as const;
export type QueueBatchState = (typeof queueBatchStates)[number];

export const terminalQueueBatchStates: ReadonlySet<QueueBatchState> = new Set<QueueBatchState>([
  "landed",
  "split",
  "conflicted",
  "technical_error",
  "checks_missing",
  "superseded",
  "cancelled",
]);

// Once landing has started the base is about to move because of this very batch, so neither a
// moved base nor a member change may supersede it; only the landing outcome finishes it.
export const landingBatchStates: ReadonlySet<QueueBatchState> = new Set<QueueBatchState>([
  "landing",
  "receipt_pending",
]);

export const queueEntityTypes = ["item", "batch"] as const;
export type QueueEntityType = (typeof queueEntityTypes)[number];

export const queueReadinessClasses = ["eligible", "blocked", "unknown"] as const;
export type QueueReadinessClass = (typeof queueReadinessClasses)[number];

export const queueBlockedReasons = [
  "closed",
  "draft",
  "behind_base",
  "merge_conflict",
  "github_merge_blocked",
  "missing_approval",
  "required_check_failed",
  "required_check_pending",
  "not_opted_in",
  "linear_history_unsupported",
  "workflow_permission_required",
  // A required check failed on two independently assembled singleton candidates of this head.
  "singleton_failure_confirmed",
  // A native stack whose open members do not form one contiguous chain onto the target.
  "stack_incomplete",
  // Native stacks land only through GitHub's atomic stack merge, which needs `active` mode.
  "stack_requires_active",
  // A member of a native stack's landing prefix was explicitly removed from the queue.
  "opted_out",
] as const;

export const queueUnknownReasons = [
  "approvals_unreadable",
  "mergeability_pending",
  "required_checks_unreadable",
  "check_never_reported",
  "coverage_partial",
  "command_ambiguous",
] as const;

export const queueLifecycleReasons = [
  "head_changed",
  "base_retargeted",
  "pr_closed",
  "pr_merged",
  "base_moved",
  "member_head_changed",
  "member_withdrawn",
  "member_landed",
  "member_evicted",
  "batch_released",
  "batch_landed",
  "max_bypass_invalid",
  "operator_cancelled",
  "ref_publish_failed",
  "landing_refused",
  "queue_mode_changed",
  "queue_reordered",
  "predecessor_invalidated",
  "shutdown",
  // A member left its native stack, or the stack's order or bottom changed under the plan.
  "stack_changed",
  // GitHub answered an atomic stack merge with a failure; the members return to the queue.
  "stack_merge_rejected",
  // GitHub reported a stack merge merged, but live pull requests or commits contradict it.
  "stack_merge_contradicted",
  // GitHub built a landed stack merge on a target tip other than the verified one.
  "landed_on_moved_base",
  // The merge method rewrote the stack, so the tip it landed on cannot be proved.
  "landing_base_unverified",
  // An isolated workflow change holds speculative landings and new batches of its target.
  "workflow_barrier",
] as const;

// Why a recorded event produced no transition. The event stays in the ledger as an observed fact.
export const queueIgnoredReasons = [
  "unknown_item",
  "unknown_batch",
  "batch_exists",
  "duplicate_member",
  "member_not_queued",
  "member_base_mismatch",
  "invalid_transition",
] as const;

export const queueInfraFailureReasons = [
  "cancelled",
  "timed_out",
  "startup_failure",
  "stale",
] as const;
export type QueueInfraFailureReason = (typeof queueInfraFailureReasons)[number];

const queueBisectionReasons = [
  "interaction",
  "multiple_failing_halves",
  "ambiguous_check_result",
  "no_required_checks",
  "candidate_sha_mismatch",
] as const;
export type QueueBisectionReason = (typeof queueBisectionReasons)[number];

export const queueReasons = [
  ...queueBlockedReasons,
  ...queueUnknownReasons,
  ...queueLifecycleReasons,
  ...queueIgnoredReasons,
  ...queueInfraFailureReasons,
  ...queueBisectionReasons,
] as const;
export type QueueReason = (typeof queueReasons)[number];

export const queueEventKinds = [
  "pr_observed",
  "pr_closed",
  "base_advanced",
  "item_evicted",
  "batch_assembly_started",
  "batch_built",
  "batch_conflicted",
  "batch_assembly_failed",
  "batch_testing_started",
  "batch_checks_passed",
  "batch_canary_passed",
  "batch_interaction",
  "batch_checks_failed",
  "batch_checks_missing",
  "batch_bisection_started",
  "batch_split",
  "batch_landing_started",
  "batch_landed",
  "batch_receipt_pending",
  "batch_cancelled",
  "batch_superseded",
  "batch_flake_confirmed",
] as const;
export type QueueEventKind = (typeof queueEventKinds)[number];

export const queueEffectKinds = ["fetch_mirror", "assemble_batch", "record_scenario"] as const;

export const pendingBatchMemberOutcome = "pending";

function includes<T extends string>(registry: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (registry as readonly string[]).includes(value);
}

export function isQueueItemState(value: unknown): value is QueueItemState {
  return includes(queueItemStates, value);
}

export function isQueueBatchState(value: unknown): value is QueueBatchState {
  return includes(queueBatchStates, value);
}

export function isQueueReason(value: unknown): value is QueueReason {
  return includes(queueReasons, value);
}

export function isQueueInfraFailureReason(value: unknown): value is QueueInfraFailureReason {
  return includes(queueInfraFailureReasons, value);
}

export function isQueueEventKind(value: unknown): value is QueueEventKind {
  return includes(queueEventKinds, value);
}

export function isQueueReadinessClass(value: unknown): value is QueueReadinessClass {
  return includes(queueReadinessClasses, value);
}

// --- Events ---------------------------------------------------------------------------------

export interface PrObservedPayload {
  readonly prNumber: number;
  readonly headSha: string;
  readonly baseRef: string;
  readonly draft: boolean;
  readonly readiness: QueueReadinessClass;
  readonly readinessReason: QueueReason | null;
  readonly laneKey: string;
  readonly priority: number;
}

export interface PrClosedPayload {
  readonly prNumber: number;
  readonly mergedAtMs: number | null;
  readonly mergeCommitSha: string | null;
}

export interface BaseAdvancedPayload {
  readonly targetRef: string;
  readonly sha: string;
}

export interface ItemEvictedPayload {
  readonly itemId: string;
  readonly reason: QueueReason;
}

export interface QueueBatchPredecessor {
  readonly batchId: string;
  readonly candidateSha: string;
}

export interface BatchAssemblyStartedPayload {
  readonly batchId: string;
  readonly targetRef: string;
  readonly scenarioId: string;
  readonly attemptKind: string;
  readonly laneKey: string;
  readonly parentBatchId: string | null;
  readonly predecessor?: QueueBatchPredecessor;
  readonly baseSha: string;
  readonly memberItemIds: readonly string[];
  readonly bypassedItemIds?: readonly string[];
  readonly depth: number;
  readonly authorDateMs: number;
}

export const shadowQueueAttemptKind = "shadow_ort";
export const speculativeQueueAttemptKinds = {
  initial: "speculative",
  retry: "speculative_retry",
  interaction: "speculative_interaction",
  dependent: "speculative_dependent",
  // One fresh candidate for a singleton whose required check failed, before the member is blamed.
  confirm: "speculative_confirm",
} as const;

export function isSpeculativeQueueBatch(batch: QueueBatchRecord): boolean {
  return (
    !batch.simulated &&
    Object.values<string>(speculativeQueueAttemptKinds).includes(batch.attemptKind)
  );
}

// The failed singleton a batch re-tests: as its confirmation, or as the infra retry of one.
export function confirmedQueueBatchId(
  batch: QueueBatchRecord,
  parent: QueueBatchRecord | undefined,
): string | null {
  const { confirm, retry } = speculativeQueueAttemptKinds;
  if (batch.attemptKind === confirm) return batch.parentBatchId;
  return batch.attemptKind === retry && parent?.attemptKind === confirm
    ? parent.parentBatchId
    : null;
}

const assemblyStepOutcomes = ["clean", "conflict", "technical_error"] as const;

export interface QueueAssemblyStep {
  readonly outcome: (typeof assemblyStepOutcomes)[number];
  readonly ortDurationMs: number;
  readonly conflictPaths?: readonly string[];
}

export interface BatchBuiltPayload {
  readonly batchId: string;
  readonly treeSha: string;
  readonly batchSha: string;
  readonly ortDurationMs: number;
  readonly steps?: readonly QueueAssemblyStep[];
}

export interface BatchAssemblyEndedPayload {
  readonly batchId: string;
  readonly ortDurationMs: number | null;
  readonly steps?: readonly QueueAssemblyStep[];
}

export interface BatchCancelledPayload {
  readonly batchId: string;
  readonly reason: QueueReason;
}

export interface BatchSignalPayload {
  readonly batchId: string;
}

// A fact about two batches, not a transition: the confirmation candidate `batchId` passed the
// required checks that failed on `failedBatchId` for the same member and base.
export interface BatchFlakeConfirmedPayload {
  readonly batchId: string;
  readonly failedBatchId: string;
}

export type BatchSignalKind =
  | "batch_testing_started"
  | "batch_checks_passed"
  | "batch_canary_passed"
  | "batch_interaction"
  | "batch_checks_failed"
  | "batch_checks_missing"
  | "batch_bisection_started"
  | "batch_split"
  | "batch_landing_started"
  | "batch_landed"
  | "batch_receipt_pending";

export type QueueEventBody =
  | { readonly kind: "pr_observed"; readonly payload: PrObservedPayload }
  | { readonly kind: "pr_closed"; readonly payload: PrClosedPayload }
  | { readonly kind: "base_advanced"; readonly payload: BaseAdvancedPayload }
  | { readonly kind: "item_evicted"; readonly payload: ItemEvictedPayload }
  | { readonly kind: "batch_assembly_started"; readonly payload: BatchAssemblyStartedPayload }
  | { readonly kind: "batch_built"; readonly payload: BatchBuiltPayload }
  | {
      readonly kind: "batch_conflicted" | "batch_assembly_failed";
      readonly payload: BatchAssemblyEndedPayload;
    }
  | {
      readonly kind: "batch_cancelled" | "batch_superseded";
      readonly payload: BatchCancelledPayload;
    }
  | { readonly kind: "batch_flake_confirmed"; readonly payload: BatchFlakeConfirmedPayload }
  | {
      readonly kind: "batch_split";
      readonly payload: BatchSignalPayload & {
        readonly reason: QueueBisectionReason | "required_check_failed";
      };
    }
  | {
      readonly kind: "batch_checks_missing";
      readonly payload: BatchSignalPayload & { readonly reason?: "check_never_reported" };
    }
  | {
      readonly kind: Exclude<BatchSignalKind, "batch_split" | "batch_checks_missing">;
      readonly payload: BatchSignalPayload;
    };

// Every external non-determinism (clock, GitHub responses, git SHAs, exit codes) enters the reducer
// only through these recorded fields.
export interface QueueEventEnvelope {
  readonly eventId: string;
  readonly repositoryId: string;
  readonly observedAtMs: number;
  readonly simulated: boolean;
}

export type QueueEvent = QueueEventEnvelope & QueueEventBody;

// --- Materialized state ---------------------------------------------------------------------

export interface QueueItemRecord {
  readonly id: string;
  readonly repositoryId: string;
  readonly prNumber: number;
  readonly generation: number;
  readonly headSha: string;
  readonly baseRef: string;
  readonly state: QueueItemState;
  readonly laneKey: string;
  readonly priority: number;
  readonly eligibleAtMs: number | null;
  readonly enqueuedAtMs: number;
  readonly bypassCount: number;
  readonly stateVersion: number;
  readonly terminalReason: QueueReason | null;
  readonly terminalAtMs: number | null;
  readonly simulated: boolean;
}

export interface QueueBatchMemberRecord {
  readonly itemId: string;
  readonly position: number;
  readonly prHeadSha: string;
  readonly stepOutcome: string;
}

export interface QueueBatchRecord {
  readonly id: string;
  readonly repositoryId: string;
  readonly targetRef: string;
  readonly scenarioId: string;
  readonly attemptKind: string;
  readonly laneKey: string;
  readonly parentBatchId: string | null;
  readonly predecessor?: QueueBatchPredecessor;
  readonly baseSha: string;
  readonly treeSha: string | null;
  readonly batchSha: string | null;
  readonly state: QueueBatchState;
  readonly stateVersion: number;
  readonly members: readonly QueueBatchMemberRecord[];
  readonly depth: number;
  readonly authorDateMs: number;
  readonly ortDurationMs: number | null;
  readonly createdAtMs: number;
  readonly finishedAtMs: number | null;
  readonly failureReason: QueueReason | null;
  readonly simulated: boolean;
}

export interface QueueSnapshot {
  readonly items: ReadonlyMap<string, QueueItemRecord>;
  readonly batches: ReadonlyMap<string, QueueBatchRecord>;
}

export function emptyQueueSnapshot(): QueueSnapshot {
  return { items: new Map(), batches: new Map() };
}

// --- Plan -----------------------------------------------------------------------------------

// `expectedVersion` is the state version the transition was planned against (null for a new
// entity); storage applies it as a compare-and-set. `next` is the complete record afterwards.
export type QueueTransition =
  | {
      readonly entityType: "item";
      readonly entityId: string;
      readonly fromState: QueueItemState | null;
      readonly toState: QueueItemState;
      readonly reason: QueueReason | null;
      readonly atMs: number;
      readonly expectedVersion: number | null;
      readonly next: QueueItemRecord;
    }
  | {
      readonly entityType: "batch";
      readonly entityId: string;
      readonly fromState: QueueBatchState | null;
      readonly toState: QueueBatchState;
      readonly reason: QueueReason | null;
      readonly atMs: number;
      readonly expectedVersion: number | null;
      readonly next: QueueBatchRecord;
    };

export type QueueEffect =
  | {
      readonly kind: "fetch_mirror";
      readonly repositoryId: string;
      readonly targetRef: string;
      readonly sha: string;
    }
  | {
      readonly kind: "assemble_batch";
      readonly repositoryId: string;
      readonly targetRef: string;
      readonly laneKey: string;
    }
  | {
      readonly kind: "record_scenario";
      readonly repositoryId: string;
      readonly batchId: string;
      readonly scenarioId: string;
      readonly outcome: QueueBatchState;
    };

export interface QueueStepPlan {
  readonly transitions: readonly QueueTransition[];
  readonly effects: readonly QueueEffect[];
  // Set when the event was a valid fact that could not move any entity.
  readonly ignoredReason: QueueReason | null;
}

export function queueItemId(repositoryId: string, prNumber: number, generation: number): string {
  return `${repositoryId}:${String(prNumber)}:${String(generation)}`;
}

// --- Reducer --------------------------------------------------------------------------------

const memberEndReasons: Readonly<
  Record<"landed" | "evicted" | "withdrawn" | "superseded", QueueReason>
> = {
  landed: "member_landed",
  evicted: "member_evicted",
  withdrawn: "member_withdrawn",
  superseded: "member_head_changed",
};

class QueueStep {
  readonly #snapshot: QueueSnapshot;
  readonly #atMs: number;
  readonly #event: QueueEvent;
  readonly #items = new Map<string, QueueItemRecord>();
  readonly #batches = new Map<string, QueueBatchRecord>();
  readonly #transitions: QueueTransition[] = [];
  readonly #effects: QueueEffect[] = [];
  readonly #effectKeys = new Set<string>();

  constructor(snapshot: QueueSnapshot, event: QueueEvent, atMs: number) {
    this.#snapshot = snapshot;
    this.#event = event;
    this.#atMs = atMs;
  }

  plan(ignoredReason: QueueReason | null): QueueStepPlan {
    return { transitions: this.#transitions, effects: this.#effects, ignoredReason };
  }

  ignore(reason: QueueReason): QueueStepPlan {
    return { transitions: [], effects: [], ignoredReason: reason };
  }

  item(id: string): QueueItemRecord | undefined {
    const item = this.#items.get(id) ?? this.#snapshot.items.get(id);
    return item?.repositoryId === this.#event.repositoryId ? item : undefined;
  }

  batch(id: string): QueueBatchRecord | undefined {
    const batch = this.#batches.get(id) ?? this.#snapshot.batches.get(id);
    return batch?.repositoryId === this.#event.repositoryId ? batch : undefined;
  }

  *#allItems(): Generator<QueueItemRecord> {
    for (const [id, item] of this.#snapshot.items) yield this.#items.get(id) ?? item;
    for (const [id, item] of this.#items) if (!this.#snapshot.items.has(id)) yield item;
  }

  *#allBatches(): Generator<QueueBatchRecord> {
    for (const [id, batch] of this.#snapshot.batches) yield this.#batches.get(id) ?? batch;
    for (const [id, batch] of this.#batches) if (!this.#snapshot.batches.has(id)) yield batch;
  }

  activeItem(prNumber: number): QueueItemRecord | undefined {
    for (const item of this.#allItems()) {
      if (
        item.repositoryId === this.#event.repositoryId &&
        item.prNumber === prNumber &&
        !terminalQueueItemStates.has(item.state)
      ) {
        return item;
      }
    }
    return undefined;
  }

  nextGeneration(prNumber: number): number {
    let highest = 0;
    for (const item of this.#allItems()) {
      if (item.repositoryId === this.#event.repositoryId && item.prNumber === prNumber) {
        highest = Math.max(highest, item.generation);
      }
    }
    return highest + 1;
  }

  activeBatches(): QueueBatchRecord[] {
    // SQLite loads by ID while replay inserts in event order.
    return [...this.#allBatches()]
      .filter(
        (batch) => batch.repositoryId === this.#event.repositoryId && batch.finishedAtMs === null,
      )
      .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  }

  createItem(item: QueueItemRecord): void {
    this.#items.set(item.id, item);
    this.#transitions.push({
      entityType: "item",
      entityId: item.id,
      fromState: null,
      toState: item.state,
      reason: null,
      atMs: this.#atMs,
      expectedVersion: null,
      next: item,
    });
  }

  moveItem(item: QueueItemRecord, to: QueueItemState, reason: QueueReason | null): void {
    if (!queueItemTransitionTargets[item.state].includes(to)) {
      throw new Error(`queue item transition ${item.state} -> ${to} is not allowed`);
    }
    const terminal = terminalQueueItemStates.has(to);
    const next: QueueItemRecord = {
      ...item,
      state: to,
      stateVersion: item.stateVersion + 1,
      eligibleAtMs: to === "queued" && item.eligibleAtMs === null ? this.#atMs : item.eligibleAtMs,
      terminalReason: terminal ? reason : null,
      terminalAtMs: terminal ? this.#atMs : null,
    };
    this.#items.set(item.id, next);
    this.#transitions.push({
      entityType: "item",
      entityId: item.id,
      fromState: item.state,
      toState: to,
      reason,
      atMs: this.#atMs,
      expectedVersion: item.stateVersion,
      next,
    });
    if (to === "queued") {
      this.effect({
        kind: "assemble_batch",
        repositoryId: item.repositoryId,
        targetRef: item.baseRef,
        laneKey: item.laneKey,
      });
    }
  }

  incrementBypassCount(item: QueueItemRecord): void {
    const next: QueueItemRecord = {
      ...item,
      bypassCount: item.bypassCount + 1,
      stateVersion: item.stateVersion + 1,
    };
    this.#items.set(item.id, next);
    this.#transitions.push({
      entityType: "item",
      entityId: item.id,
      fromState: item.state,
      toState: item.state,
      reason: null,
      atMs: this.#atMs,
      expectedVersion: item.stateVersion,
      next,
    });
  }

  createBatch(batch: QueueBatchRecord): void {
    this.#batches.set(batch.id, batch);
    this.#transitions.push({
      entityType: "batch",
      entityId: batch.id,
      fromState: null,
      toState: batch.state,
      reason: null,
      atMs: this.#atMs,
      expectedVersion: null,
      next: batch,
    });
  }

  moveBatch(
    batch: QueueBatchRecord,
    to: QueueBatchState,
    reason: QueueReason | null,
    patch: Partial<Pick<QueueBatchRecord, "treeSha" | "batchSha" | "ortDurationMs">> = {},
    steps?: readonly QueueAssemblyStep[],
  ): void {
    const terminal =
      terminalQueueBatchStates.has(to) ||
      (to === "passed" && this.#event.kind === "batch_canary_passed") ||
      (to === "built" && batch.simulated && batch.attemptKind === shadowQueueAttemptKind);
    const next: QueueBatchRecord = {
      ...batch,
      ...patch,
      state: to,
      stateVersion: batch.stateVersion + 1,
      members: terminal
        ? batch.members.map((member) => ({
            ...member,
            stepOutcome: steps === undefined ? to : (steps[member.position]?.outcome ?? "not_run"),
          }))
        : batch.members,
      finishedAtMs: terminal ? this.#atMs : null,
      failureReason: terminal ? reason : null,
    };
    this.#batches.set(batch.id, next);
    this.#transitions.push({
      entityType: "batch",
      entityId: batch.id,
      fromState: batch.state,
      toState: to,
      reason,
      atMs: this.#atMs,
      expectedVersion: batch.stateVersion,
      next,
    });
    if (terminal) {
      this.effect({
        kind: "record_scenario",
        repositoryId: batch.repositoryId,
        batchId: batch.id,
        scenarioId: batch.scenarioId,
        outcome: to,
      });
      if (to === "landed") {
        if (next.batchSha !== null) {
          for (const dependent of this.activeBatches()) {
            if (dependent.predecessor?.batchId === next.id) {
              this.promoteBatch(dependent, next.batchSha);
            }
          }
        }
        for (const member of next.members) {
          const item = this.item(member.itemId);
          if (item !== undefined && !terminalQueueItemStates.has(item.state)) {
            this.finishItem(item, "landed", "batch_landed");
          }
        }
      }
      this.releaseMembers(next);
    }
    if (
      to === "failed" ||
      (terminal && to !== "passed" && (to !== "landed" || next.batchSha === null))
    ) {
      for (const dependent of this.activeBatches()) {
        if (dependent.predecessor?.batchId === batch.id) {
          this.moveBatch(
            dependent,
            "superseded",
            reason === "base_moved" ? reason : "predecessor_invalidated",
          );
        }
      }
    }
  }

  promoteBatch(batch: QueueBatchRecord, baseSha: string): void {
    const { predecessor: _predecessor, ...rest } = batch;
    const next: QueueBatchRecord = {
      ...rest,
      baseSha,
      stateVersion: batch.stateVersion + 1,
    };
    this.#batches.set(batch.id, next);
    this.#transitions.push({
      entityType: "batch",
      entityId: batch.id,
      fromState: batch.state,
      toState: batch.state,
      reason: "batch_landed",
      atMs: this.#atMs,
      expectedVersion: batch.stateVersion,
      next,
    });
  }

  // A member returns to the queue once no unfinished batch holds it any more.
  releaseMembers(batch: QueueBatchRecord): void {
    const active = this.activeBatches();
    for (const member of batch.members) {
      const item = this.item(member.itemId);
      if (item?.state !== "batched") continue;
      const stillHeld = active.some((other) =>
        other.members.some(({ itemId }) => itemId === item.id),
      );
      if (!stillHeld) this.moveItem(item, "queued", "batch_released");
    }
  }

  supersedeBatchesHolding(itemId: string, reason: QueueReason): void {
    for (const listed of this.activeBatches()) {
      const batch = this.batch(listed.id) ?? listed;
      if (batch.finishedAtMs !== null || landingBatchStates.has(batch.state)) continue;
      const predecessor = batch.predecessor && this.batch(batch.predecessor.batchId);
      if (batch.members.some((member) => member.itemId === itemId)) {
        this.moveBatch(batch, "superseded", reason);
      } else if (
        predecessor?.finishedAtMs != null &&
        predecessor.members.some((member) => member.itemId === itemId)
      ) {
        this.moveBatch(batch, "superseded", "predecessor_invalidated");
      }
    }
  }

  // Ends an active item and every unfinished batch that relied on it.
  finishItem(
    item: QueueItemRecord,
    to: "landed" | "evicted" | "withdrawn" | "superseded",
    reason: QueueReason,
  ): void {
    this.moveItem(item, to, reason);
    this.supersedeBatchesHolding(item.id, memberEndReasons[to]);
  }

  effect(effect: QueueEffect): void {
    const key = JSON.stringify(effect);
    if (this.#effectKeys.has(key)) return;
    this.#effectKeys.add(key);
    this.#effects.push(effect);
  }

  get atMs(): number {
    return this.#atMs;
  }

  get event(): QueueEvent {
    return this.#event;
  }
}

// A draft or opted-out pull request leaves the queue (`withdrawn`); any other non-eligible
// readiness only sends a queued item back to waiting. Batched items keep their batch until the
// batch itself ends.
function applyReadiness(step: QueueStep, item: QueueItemRecord, payload: PrObservedPayload): void {
  const leftQueue = payload.draft || payload.readinessReason === "not_opted_in";
  if (leftQueue && (item.state === "queued" || item.state === "batched")) {
    step.finishItem(item, "withdrawn", payload.draft ? "draft" : "not_opted_in");
    return;
  }
  const eligible = payload.readiness === "eligible" && !leftQueue;
  if (eligible && item.state === "observed") {
    step.moveItem(item, "queued", null);
    return;
  }
  if (!eligible && item.state === "queued") {
    step.moveItem(item, "observed", payload.readinessReason);
  }
}

function planPrObserved(step: QueueStep, payload: PrObservedPayload): QueueStepPlan {
  const { event } = step;
  const active = step.activeItem(payload.prNumber);
  if (
    active !== undefined &&
    active.headSha === payload.headSha &&
    active.baseRef === payload.baseRef
  ) {
    applyReadiness(step, active, payload);
    return step.plan(null);
  }
  if (active !== undefined) {
    step.finishItem(
      active,
      "superseded",
      active.headSha === payload.headSha ? "base_retargeted" : "head_changed",
    );
  }
  const generation = step.nextGeneration(payload.prNumber);
  const created: QueueItemRecord = {
    id: queueItemId(event.repositoryId, payload.prNumber, generation),
    repositoryId: event.repositoryId,
    prNumber: payload.prNumber,
    generation,
    headSha: payload.headSha,
    baseRef: payload.baseRef,
    state: "observed",
    laneKey: payload.laneKey,
    priority: payload.priority,
    eligibleAtMs: null,
    enqueuedAtMs: step.atMs,
    bypassCount: 0,
    stateVersion: 1,
    terminalReason: null,
    terminalAtMs: null,
    simulated: event.simulated,
  };
  step.createItem(created);
  applyReadiness(step, created, payload);
  return step.plan(null);
}

function planPrClosed(step: QueueStep, payload: PrClosedPayload): QueueStepPlan {
  const active = step.activeItem(payload.prNumber);
  if (active === undefined) return step.ignore("unknown_item");
  if (payload.mergedAtMs !== null) step.finishItem(active, "landed", "pr_merged");
  else step.finishItem(active, "withdrawn", "pr_closed");
  return step.plan(null);
}

function planBaseAdvanced(step: QueueStep, payload: BaseAdvancedPayload): QueueStepPlan {
  step.effect({
    kind: "fetch_mirror",
    repositoryId: step.event.repositoryId,
    targetRef: payload.targetRef,
    sha: payload.sha,
  });
  for (const listed of step.activeBatches()) {
    if (listed.targetRef !== payload.targetRef || listed.baseSha === payload.sha) continue;
    const batch = step.batch(listed.id) ?? listed;
    if (batch.finishedAtMs !== null || landingBatchStates.has(batch.state)) continue;
    const predecessor = batch.predecessor && step.batch(batch.predecessor.batchId);
    if (
      predecessor !== undefined &&
      landingBatchStates.has(predecessor.state) &&
      batch.predecessor?.candidateSha === payload.sha
    ) {
      continue;
    }
    step.moveBatch(batch, "superseded", "base_moved");
  }
  return step.plan(null);
}

function planItemEvicted(step: QueueStep, payload: ItemEvictedPayload): QueueStepPlan {
  const item = step.item(payload.itemId);
  if (item === undefined || terminalQueueItemStates.has(item.state)) {
    return step.ignore("unknown_item");
  }
  step.finishItem(item, "evicted", payload.reason);
  return step.plan(null);
}

function planBatchAssemblyStarted(
  step: QueueStep,
  payload: BatchAssemblyStartedPayload,
): QueueStepPlan {
  const { event } = step;
  if (step.batch(payload.batchId) !== undefined) return step.ignore("batch_exists");
  if (payload.parentBatchId !== null && step.batch(payload.parentBatchId) === undefined) {
    return step.ignore("unknown_batch");
  }
  if (payload.attemptKind === speculativeQueueAttemptKinds.dependent) {
    const predecessor = payload.predecessor && step.batch(payload.predecessor.batchId);
    if (
      event.simulated ||
      (payload.scenarioId !== "canary" && payload.scenarioId !== "active") ||
      payload.parentBatchId !== null ||
      payload.depth !== 0 ||
      predecessor?.scenarioId !== payload.scenarioId ||
      predecessor.simulated ||
      predecessor.attemptKind !== speculativeQueueAttemptKinds.initial ||
      predecessor.parentBatchId !== null ||
      predecessor.state !== "testing" ||
      predecessor.batchSha !== payload.predecessor?.candidateSha ||
      predecessor.targetRef !== payload.targetRef ||
      predecessor.baseSha !== payload.baseSha ||
      predecessor.members.some(({ itemId }) => payload.memberItemIds.includes(itemId)) ||
      step.activeBatches().some((batch) => batch.predecessor?.batchId === predecessor.id)
    ) {
      return step.ignore("invalid_transition");
    }
  } else if (payload.predecessor !== undefined) {
    return step.ignore("invalid_transition");
  }
  if (new Set(payload.memberItemIds).size !== payload.memberItemIds.length) {
    return step.ignore("duplicate_member");
  }
  const members: QueueItemRecord[] = [];
  for (const itemId of payload.memberItemIds) {
    const item = step.item(itemId);
    if (item === undefined) return step.ignore("unknown_item");
    if (item.state !== "queued" && item.state !== "batched") {
      return step.ignore("member_not_queued");
    }
    if (item.baseRef !== payload.targetRef) return step.ignore("member_base_mismatch");
    members.push(item);
  }
  step.createBatch({
    id: payload.batchId,
    repositoryId: event.repositoryId,
    targetRef: payload.targetRef,
    scenarioId: payload.scenarioId,
    attemptKind: payload.attemptKind,
    laneKey: payload.laneKey,
    parentBatchId: payload.parentBatchId,
    ...(payload.predecessor && { predecessor: payload.predecessor }),
    baseSha: payload.baseSha,
    treeSha: null,
    batchSha: null,
    state: "assembling",
    stateVersion: 1,
    members: members.map((item, position) => ({
      itemId: item.id,
      position,
      prHeadSha: item.headSha,
      stepOutcome: pendingBatchMemberOutcome,
    })),
    depth: payload.depth,
    authorDateMs: payload.authorDateMs,
    ortDurationMs: null,
    createdAtMs: step.atMs,
    finishedAtMs: null,
    failureReason: null,
    simulated: event.simulated,
  });
  for (const item of members) {
    if (item.state === "queued") step.moveItem(item, "batched", null);
  }
  for (const itemId of new Set(payload.bypassedItemIds ?? [])) {
    const item = step.item(itemId);
    if (item !== undefined && !terminalQueueItemStates.has(item.state)) {
      step.incrementBypassCount(item);
    }
  }
  return step.plan(null);
}

type BatchProgressKind = Exclude<
  QueueEventKind,
  | "pr_observed"
  | "pr_closed"
  | "base_advanced"
  | "item_evicted"
  | "batch_assembly_started"
  | "batch_flake_confirmed"
>;

interface BatchProgressRule {
  readonly from: readonly QueueBatchState[] | "unfinished";
  readonly to: QueueBatchState;
}

const batchProgress: Readonly<Record<BatchProgressKind, BatchProgressRule>> = {
  batch_built: { from: ["assembling"], to: "built" },
  batch_conflicted: { from: ["assembling"], to: "conflicted" },
  batch_assembly_failed: { from: ["assembling"], to: "technical_error" },
  batch_testing_started: { from: ["built"], to: "testing" },
  batch_checks_passed: { from: ["testing"], to: "passed" },
  batch_canary_passed: { from: ["testing"], to: "passed" },
  batch_interaction: { from: ["testing"], to: "split" },
  batch_checks_failed: { from: ["testing"], to: "failed" },
  // Missing checks end the attempt without bisection and without blaming any member.
  batch_checks_missing: { from: ["testing"], to: "checks_missing" },
  batch_bisection_started: { from: ["failed"], to: "bisecting" },
  batch_split: { from: ["bisecting"], to: "split" },
  batch_landing_started: { from: ["passed"], to: "landing" },
  batch_landed: { from: ["landing", "receipt_pending"], to: "landed" },
  batch_receipt_pending: { from: ["landing"], to: "receipt_pending" },
  batch_cancelled: { from: "unfinished", to: "cancelled" },
  batch_superseded: { from: "unfinished", to: "superseded" },
};

function planBatchProgress(step: QueueStep): QueueStepPlan {
  const { event } = step;
  if (
    event.kind === "pr_observed" ||
    event.kind === "pr_closed" ||
    event.kind === "base_advanced" ||
    event.kind === "item_evicted" ||
    event.kind === "batch_assembly_started" ||
    event.kind === "batch_flake_confirmed"
  ) {
    throw new Error(`queue event ${event.kind} is not a batch progress event`);
  }
  const batch = step.batch(event.payload.batchId);
  if (batch === undefined) return step.ignore("unknown_batch");
  if (batch.finishedAtMs !== null) return step.ignore("invalid_transition");
  if (batch.predecessor !== undefined) {
    if (
      event.kind === "batch_checks_passed" ||
      event.kind === "batch_landing_started" ||
      (event.kind === "batch_canary_passed" &&
        step.batch(batch.predecessor.batchId)?.state !== "passed")
    ) {
      return step.ignore("invalid_transition");
    }
  }
  const rule = batchProgress[event.kind];
  const allowed =
    rule.from === "unfinished"
      ? !terminalQueueBatchStates.has(batch.state)
      : rule.from.includes(batch.state);
  if (!allowed) return step.ignore("invalid_transition");
  if (event.kind === "batch_built") {
    step.moveBatch(
      batch,
      rule.to,
      null,
      {
        treeSha: event.payload.treeSha,
        batchSha: event.payload.batchSha,
        ortDurationMs: event.payload.ortDurationMs,
      },
      event.payload.steps,
    );
  } else if (event.kind === "batch_conflicted" || event.kind === "batch_assembly_failed") {
    step.moveBatch(
      batch,
      rule.to,
      null,
      { ortDurationMs: event.payload.ortDurationMs },
      event.payload.steps,
    );
  } else if (event.kind === "batch_cancelled" || event.kind === "batch_superseded") {
    step.moveBatch(batch, rule.to, event.payload.reason);
  } else if (event.kind === "batch_split") {
    step.moveBatch(batch, rule.to, event.payload.reason);
  } else if (event.kind === "batch_checks_missing") {
    step.moveBatch(batch, rule.to, event.payload.reason ?? null);
  } else if (event.kind === "batch_interaction") {
    step.moveBatch(batch, rule.to, "interaction");
  } else {
    step.moveBatch(batch, rule.to, null);
  }
  return step.plan(null);
}

function planBatchFlakeConfirmed(
  step: QueueStep,
  payload: BatchFlakeConfirmedPayload,
): QueueStepPlan {
  const known = [payload.batchId, payload.failedBatchId].every(
    (id) => step.batch(id) !== undefined,
  );
  return known ? step.plan(null) : step.ignore("unknown_batch");
}

// Pure and deterministic: the same snapshot, event, and clock always yield the same plan, and the
// snapshot is never mutated. The runner executes effects and records their outcomes as new events.
export function planQueueStep(
  snapshot: QueueSnapshot,
  event: QueueEvent,
  nowMs: number,
): QueueStepPlan {
  const step = new QueueStep(snapshot, event, nowMs);
  switch (event.kind) {
    case "pr_observed":
      return planPrObserved(step, event.payload);
    case "pr_closed":
      return planPrClosed(step, event.payload);
    case "base_advanced":
      return planBaseAdvanced(step, event.payload);
    case "item_evicted":
      return planItemEvicted(step, event.payload);
    case "batch_assembly_started":
      return planBatchAssemblyStarted(step, event.payload);
    case "batch_flake_confirmed":
      return planBatchFlakeConfirmed(step, event.payload);
    default:
      return planBatchProgress(step);
  }
}

// The clock of a recorded event is its observation time. Planning live steps through this function
// is what lets a replay of the ledger reproduce every transition exactly.
export function planRecordedQueueStep(snapshot: QueueSnapshot, event: QueueEvent): QueueStepPlan {
  return planQueueStep(snapshot, event, event.observedAtMs);
}

interface MutableQueueSnapshot {
  readonly items: Map<string, QueueItemRecord>;
  readonly batches: Map<string, QueueBatchRecord>;
}

function applyInPlace(snapshot: MutableQueueSnapshot, plan: QueueStepPlan): void {
  for (const transition of plan.transitions) {
    if (transition.entityType === "item") snapshot.items.set(transition.entityId, transition.next);
    else snapshot.batches.set(transition.entityId, transition.next);
  }
}

export function applyQueueStep(snapshot: QueueSnapshot, plan: QueueStepPlan): QueueSnapshot {
  const next: MutableQueueSnapshot = {
    items: new Map(snapshot.items),
    batches: new Map(snapshot.batches),
  };
  applyInPlace(next, plan);
  return next;
}

// --- Replay ---------------------------------------------------------------------------------

export function replayQueueEvents(events: readonly QueueEvent[]): QueueSnapshot {
  const snapshot: MutableQueueSnapshot = { items: new Map(), batches: new Map() };
  for (const event of events) applyInPlace(snapshot, planRecordedQueueStep(snapshot, event));
  return snapshot;
}

export interface StoredQueueEvent {
  readonly seq: number;
  readonly event: QueueEvent;
}

// Stored rows keep vocabulary values as text: an older ledger may hold entries this build does not
// know, which replay must report as a mismatch rather than reject.
export interface StoredQueueTransition {
  readonly eventSeq: number;
  readonly entityType: string;
  readonly entityId: string;
  readonly fromState: string | null;
  readonly toState: string;
  readonly reason: string | null;
  readonly atMs: number;
}

export interface QueueReplaySource {
  listEvents(): readonly StoredQueueEvent[];
  listTransitions(): readonly StoredQueueTransition[];
  loadSnapshot(): QueueSnapshot;
}

export interface QueueReplayMismatch {
  readonly scope: "transitions" | QueueEntityType;
  readonly id: string;
  readonly detail: "missing_in_ledger" | "missing_in_replay" | "differs";
}

export interface QueueReplayReport {
  readonly eventCount: number;
  readonly transitionCount: number;
  readonly mismatches: readonly QueueReplayMismatch[];
}

export function storedQueueTransition(
  eventSeq: number,
  transition: QueueTransition,
): StoredQueueTransition {
  return {
    eventSeq,
    entityType: transition.entityType,
    entityId: transition.entityId,
    fromState: transition.fromState,
    toState: transition.toState,
    reason: transition.reason,
    atMs: transition.atMs,
  };
}

function normalizedBatch(batch: QueueBatchRecord): QueueBatchRecord {
  return { ...batch, members: [...batch.members].sort((a, b) => a.position - b.position) };
}

function compareEntities<T>(
  scope: QueueEntityType,
  replayed: ReadonlyMap<string, T>,
  ledger: ReadonlyMap<string, T>,
  normalize: (value: T) => T,
  mismatches: QueueReplayMismatch[],
): void {
  const ids = [...new Set([...replayed.keys(), ...ledger.keys()])].sort();
  for (const id of ids) {
    const expected = replayed.get(id);
    const actual = ledger.get(id);
    if (actual === undefined) mismatches.push({ scope, id, detail: "missing_in_ledger" });
    else if (expected === undefined) mismatches.push({ scope, id, detail: "missing_in_replay" });
    else if (!isDeepStrictEqual(normalize(expected), normalize(actual))) {
      mismatches.push({ scope, id, detail: "differs" });
    }
  }
}

// Folds the ledger in `seq` order from an empty state without executing effects, then checks that
// every recorded transition and every materialized item and batch row matches the fold exactly.
export function verifyQueueReplay(
  source: QueueReplaySource,
  onTransitionMismatch?: (seq: number, event: QueueEvent, plan: QueueStepPlan) => void,
): QueueReplayReport {
  const events = source.listEvents();
  const stored = source.listTransitions();
  const storedByEvent = new Map<number, StoredQueueTransition[]>();
  for (const transition of stored) {
    const group = storedByEvent.get(transition.eventSeq) ?? [];
    group.push(transition);
    storedByEvent.set(transition.eventSeq, group);
  }
  const mismatches: QueueReplayMismatch[] = [];
  const snapshot: MutableQueueSnapshot = { items: new Map(), batches: new Map() };
  const replayedSeqs = new Set<number>();
  for (const { seq, event } of events) {
    replayedSeqs.add(seq);
    const plan = planRecordedQueueStep(snapshot, event);
    const expected = plan.transitions.map((transition) => storedQueueTransition(seq, transition));
    if (!isDeepStrictEqual(expected, storedByEvent.get(seq) ?? [])) {
      mismatches.push({ scope: "transitions", id: event.eventId, detail: "differs" });
      onTransitionMismatch?.(seq, event, plan);
    }
    applyInPlace(snapshot, plan);
  }
  for (const eventSeq of storedByEvent.keys()) {
    if (!replayedSeqs.has(eventSeq)) {
      mismatches.push({ scope: "transitions", id: String(eventSeq), detail: "missing_in_replay" });
    }
  }
  const ledger = source.loadSnapshot();
  compareEntities("item", snapshot.items, ledger.items, (item) => item, mismatches);
  compareEntities("batch", snapshot.batches, ledger.batches, normalizedBatch, mismatches);
  return { eventCount: events.length, transitionCount: stored.length, mismatches };
}

// --- Payload serialization ------------------------------------------------------------------

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, entry]) => [key, canonicalize(entry)]),
    );
  }
  return value;
}

// Key order is fixed so that the payload digest identifies the observation, not the serializer.
export function canonicalQueuePayloadJson(event: QueueEvent): string {
  return JSON.stringify(canonicalize(event.payload));
}

type JsonRecord = Readonly<Record<string, unknown>>;

const gitShaPattern = /^[0-9a-f]{40}$/u;
const tokenPattern = /^[a-z0-9_]{1,64}$/u;

class PayloadReader {
  readonly #record: JsonRecord;
  readonly #kind: string;

  constructor(
    kind: string,
    value: unknown,
    keys: readonly string[],
    optional: readonly string[] = [],
  ) {
    this.#kind = kind;
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`queue event payload ${kind} is invalid`);
    }
    this.#record = value as JsonRecord;
    // Payloads are closed: an unexpected key would change the digest without changing the fact.
    if (
      !isDeepStrictEqual(
        Object.keys(this.#record)
          .filter((key) => !optional.includes(key))
          .sort(),
        [...keys].sort(),
      )
    ) {
      throw new Error(`queue event payload ${kind} is invalid`);
    }
  }

  fail(): never {
    throw new Error(`queue event payload ${this.#kind} is invalid`);
  }

  has(key: string): boolean {
    return Object.hasOwn(this.#record, key);
  }

  value(key: string): unknown {
    return this.#record[key];
  }

  text(key: string): string {
    const value = this.#record[key];
    return typeof value === "string" && value.length > 0 ? value : this.fail();
  }

  token(key: string): string {
    const value = this.text(key);
    return tokenPattern.test(value) ? value : this.fail();
  }

  sha(key: string): string {
    const value = this.text(key);
    return gitShaPattern.test(value) ? value : this.fail();
  }

  nullableSha(key: string): string | null {
    return this.#record[key] === null ? null : this.sha(key);
  }

  integer(key: string, minimum: number): number {
    const value = this.#record[key];
    return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum
      ? value
      : this.fail();
  }

  nullableInteger(key: string, minimum: number): number | null {
    return this.#record[key] === null ? null : this.integer(key, minimum);
  }

  boolean(key: string): boolean {
    const value = this.#record[key];
    return typeof value === "boolean" ? value : this.fail();
  }

  reason(key: string): QueueReason {
    const value = this.#record[key];
    return isQueueReason(value) ? value : this.fail();
  }

  nullableReason(key: string): QueueReason | null {
    return this.#record[key] === null ? null : this.reason(key);
  }

  textList(key: string, allowEmpty = false): readonly string[] {
    const value = this.#record[key];
    if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) return this.fail();
    return value.map((entry: unknown) =>
      typeof entry === "string" && entry.length > 0 ? entry : this.fail(),
    );
  }

  readiness(key: string): QueueReadinessClass {
    const value = this.#record[key];
    return isQueueReadinessClass(value) ? value : this.fail();
  }

  assemblySteps(): Pick<BatchBuiltPayload, "steps"> {
    const value = this.#record.steps;
    if (value === undefined) return {};
    if (!Array.isArray(value)) return this.fail();
    return {
      steps: value.map((step: unknown) => {
        const reader = new PayloadReader(
          this.#kind,
          step,
          ["outcome", "ortDurationMs"],
          ["conflictPaths"],
        );
        const outcome = reader.text("outcome");
        if (
          !includes(assemblyStepOutcomes, outcome) ||
          (outcome !== "conflict" && Object.hasOwn(reader.#record, "conflictPaths"))
        ) {
          return reader.fail();
        }
        return {
          outcome,
          ortDurationMs: reader.integer("ortDurationMs", 0),
          ...(outcome === "conflict"
            ? { conflictPaths: reader.textList("conflictPaths", true) }
            : {}),
        };
      }),
    };
  }

  nullableText(key: string): string | null {
    return this.#record[key] === null ? null : this.text(key);
  }

  bisectionReason(): QueueBisectionReason | "required_check_failed" {
    const reason = this.#record.reason;
    return reason === "required_check_failed" || includes(queueBisectionReasons, reason)
      ? reason
      : this.fail();
  }
}

export function parseQueueBatchPredecessor(value: unknown): QueueBatchPredecessor {
  const reader = new PayloadReader("batch_assembly_started", value, ["batchId", "candidateSha"]);
  return { batchId: reader.text("batchId"), candidateSha: reader.sha("candidateSha") };
}

function parsePrObserved(value: unknown): PrObservedPayload {
  const reader = new PayloadReader("pr_observed", value, [
    "prNumber",
    "headSha",
    "baseRef",
    "draft",
    "readiness",
    "readinessReason",
    "laneKey",
    "priority",
  ]);
  const readiness = reader.readiness("readiness");
  const readinessReason = reader.nullableReason("readinessReason");
  // Readiness is `eligible`, `blocked(reason)`, or `unknown(reason)`; the reason group must match.
  const consistent =
    readiness === "eligible"
      ? readinessReason === null
      : readiness === "blocked"
        ? includes(queueBlockedReasons, readinessReason)
        : includes(queueUnknownReasons, readinessReason);
  if (!consistent) reader.fail();
  return {
    prNumber: reader.integer("prNumber", 1),
    headSha: reader.sha("headSha"),
    baseRef: reader.text("baseRef"),
    draft: reader.boolean("draft"),
    readiness,
    readinessReason,
    laneKey: reader.text("laneKey"),
    priority: reader.integer("priority", Number.MIN_SAFE_INTEGER),
  };
}

function parseEventBody(kind: QueueEventKind, payload: unknown): QueueEventBody {
  switch (kind) {
    case "pr_observed":
      return { kind, payload: parsePrObserved(payload) };
    case "pr_closed": {
      const reader = new PayloadReader(kind, payload, ["prNumber", "mergedAtMs", "mergeCommitSha"]);
      return {
        kind,
        payload: {
          prNumber: reader.integer("prNumber", 1),
          mergedAtMs: reader.nullableInteger("mergedAtMs", 0),
          mergeCommitSha: reader.nullableSha("mergeCommitSha"),
        },
      };
    }
    case "base_advanced": {
      const reader = new PayloadReader(kind, payload, ["targetRef", "sha"]);
      return { kind, payload: { targetRef: reader.text("targetRef"), sha: reader.sha("sha") } };
    }
    case "item_evicted": {
      const reader = new PayloadReader(kind, payload, ["itemId", "reason"]);
      return { kind, payload: { itemId: reader.text("itemId"), reason: reader.reason("reason") } };
    }
    case "batch_assembly_started": {
      const reader = new PayloadReader(
        kind,
        payload,
        [
          "batchId",
          "targetRef",
          "scenarioId",
          "attemptKind",
          "laneKey",
          "parentBatchId",
          "baseSha",
          "memberItemIds",
          "depth",
          "authorDateMs",
        ],
        ["predecessor", "bypassedItemIds"],
      );
      const predecessor = reader.has("predecessor")
        ? parseQueueBatchPredecessor(reader.value("predecessor"))
        : undefined;
      const bypassedItemIds = reader.has("bypassedItemIds")
        ? reader.textList("bypassedItemIds", true)
        : undefined;
      return {
        kind,
        payload: {
          batchId: reader.text("batchId"),
          targetRef: reader.text("targetRef"),
          scenarioId: reader.token("scenarioId"),
          attemptKind: reader.token("attemptKind"),
          laneKey: reader.text("laneKey"),
          parentBatchId: reader.nullableText("parentBatchId"),
          ...(predecessor && { predecessor }),
          baseSha: reader.sha("baseSha"),
          memberItemIds: reader.textList("memberItemIds"),
          ...(bypassedItemIds && { bypassedItemIds }),
          depth: reader.integer("depth", 0),
          authorDateMs: reader.integer("authorDateMs", 0),
        },
      };
    }
    case "batch_built": {
      const reader = new PayloadReader(
        kind,
        payload,
        ["batchId", "treeSha", "batchSha", "ortDurationMs"],
        ["steps"],
      );
      return {
        kind,
        payload: {
          batchId: reader.text("batchId"),
          treeSha: reader.sha("treeSha"),
          batchSha: reader.sha("batchSha"),
          ortDurationMs: reader.integer("ortDurationMs", 0),
          ...reader.assemblySteps(),
        },
      };
    }
    case "batch_conflicted":
    case "batch_assembly_failed": {
      const reader = new PayloadReader(kind, payload, ["batchId", "ortDurationMs"], ["steps"]);
      return {
        kind,
        payload: {
          batchId: reader.text("batchId"),
          ortDurationMs: reader.nullableInteger("ortDurationMs", 0),
          ...reader.assemblySteps(),
        },
      };
    }
    case "batch_cancelled":
    case "batch_superseded": {
      const reader = new PayloadReader(kind, payload, ["batchId", "reason"]);
      return {
        kind,
        payload: { batchId: reader.text("batchId"), reason: reader.reason("reason") },
      };
    }
    case "batch_checks_missing": {
      const reader = new PayloadReader(kind, payload, ["batchId"], ["reason"]);
      const batchId = reader.text("batchId");
      if (!reader.has("reason")) return { kind, payload: { batchId } };
      if (reader.reason("reason") !== "check_never_reported") {
        reader.fail();
      }
      return { kind, payload: { batchId, reason: "check_never_reported" } };
    }
    case "batch_split": {
      const reader = new PayloadReader(kind, payload, ["batchId", "reason"]);
      return {
        kind,
        payload: { batchId: reader.text("batchId"), reason: reader.bisectionReason() },
      };
    }
    case "batch_flake_confirmed": {
      const reader = new PayloadReader(kind, payload, ["batchId", "failedBatchId"]);
      return {
        kind,
        payload: {
          batchId: reader.text("batchId"),
          failedBatchId: reader.text("failedBatchId"),
        },
      };
    }
    default: {
      const reader = new PayloadReader(kind, payload, ["batchId"]);
      return { kind, payload: { batchId: reader.text("batchId") } };
    }
  }
}

export interface QueueEventRow {
  readonly eventId: string;
  readonly repositoryId: string;
  readonly kind: string;
  readonly payloadJson: string;
  readonly observedAtMs: number;
  readonly simulated: boolean;
}

// Validates a recorded or incoming event against the registries; a ledger row this build cannot
// read is an explicit failure, never a silently skipped event.
export function parseQueueEvent(row: QueueEventRow): QueueEvent {
  if (!isQueueEventKind(row.kind)) {
    throw new Error(`queue event kind ${row.kind} is not registered`);
  }
  if (row.eventId.length === 0 || row.repositoryId.length === 0) {
    throw new Error("queue event identity is invalid");
  }
  if (!Number.isSafeInteger(row.observedAtMs) || row.observedAtMs < 0) {
    throw new Error("queue event observation time is invalid");
  }
  const body = parseEventBody(row.kind, JSON.parse(row.payloadJson));
  return {
    eventId: row.eventId,
    repositoryId: row.repositoryId,
    observedAtMs: row.observedAtMs,
    simulated: row.simulated,
    ...body,
  };
}

// Round-trips an in-memory event through the same validation a ledger row receives, so a live
// runner can never append a payload that replay would later refuse.
export function validateQueueEvent(event: QueueEvent): QueueEvent {
  return parseQueueEvent({
    eventId: event.eventId,
    repositoryId: event.repositoryId,
    kind: event.kind,
    payloadJson: canonicalQueuePayloadJson(event),
    observedAtMs: event.observedAtMs,
    simulated: event.simulated,
  });
}
