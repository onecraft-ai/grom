import { type GromQueueCommand, parseGromQueueCommandDetails } from "./queue-authority.js";
import {
  type QueueDeliveryDisposition,
  type QueueDeliveryRecord,
  type QueueRepository,
  queueDeliveryDispositions,
} from "./storage/queue-repository.js";

/** Structured reason codes written to `queue_deliveries.reason_code` when a delivery settles. */
export const queueDeliveryReasonCodes = {
  wakeTriggered: "wake_triggered",
  wakeCoalesced: "wake_coalesced",
  repositoryNotServed: "repository_not_served",
  invalidPayload: "invalid_payload",
  commandAuthorized: "command_authorized",
  commandUnauthorized: "command_unauthorized",
  commandStaleHead: "command_stale_head",
  commandSubjectUnavailable: "command_subject_unavailable",
  commandStatusOnly: "command_status_only",
  queueDisabled: "queue_disabled",
} as const;

export type QueueDeliveryReasonCode =
  (typeof queueDeliveryReasonCodes)[keyof typeof queueDeliveryReasonCodes];

export interface QueueDeliverySettlement {
  readonly disposition: Exclude<QueueDeliveryDisposition, "pending">;
  readonly reasonCode: QueueDeliveryReasonCode;
  readonly headSha?: string;
}

/** A `/grom queue` command comment or check run action, still unauthorized, as GitHub delivered it. */
export interface QueueCommandDelivery {
  readonly source: "comment" | "check_run";
  readonly deliveryId: string;
  readonly repositoryId: string;
  readonly prNumber: number;
  readonly command: Exclude<GromQueueCommand, "unrecognized">;
  readonly explicitHeadSha?: string | null;
  readonly commentId?: string;
  readonly checkRunId?: string;
  readonly checkRunExternalId?: string;
  readonly checkRunHeadSha?: string;
  readonly checkRunAppId?: string;
  readonly actorId: string;
  readonly actorLogin: string;
  readonly actorType: string;
  /** GitHub's `comment.created_at` (or delivery receipt time for check_run): the moment whose head the command may authorize. */
  readonly commentCreatedAtMs: number;
  /**
   * Heads GitHub reported for this pull request in the same wake window. A command can only bind
   * to the head its author saw, so a head reported after the comment, or a different head reported
   * before it, makes the binding unverifiable.
   */
  readonly headBeforeCommand: string | null;
  readonly headChangedAfterCommand: boolean;
  readonly headsAfterCommand?: readonly string[];
}

export type QueueWakeTrigger = "webhook" | "webhook_gap";

export interface QueueWake {
  readonly repositoryId: string;
  readonly trigger: QueueWakeTrigger;
  /** A silent webhook stream may have lost facts, so only a full reconciliation is trustworthy. */
  readonly reconcile: boolean;
  readonly deliveryIds: readonly string[];
  readonly commands: readonly QueueCommandDelivery[];
  readonly subjectNumbers: readonly number[];
  readonly hasAmbiguousEvent: boolean;
}

export interface QueueDeliveryConsumerOptions {
  readonly repository: Pick<QueueRepository, "listPendingDeliveries" | "markDeliveryProcessed">;
  /** Repositories whose queue this runtime owns; deliveries for others are ignored. */
  readonly repositoryIds: readonly string[];
  /** Quiet period after the latest delivery before a repository wakes. */
  readonly debounceMs: number;
  /** Upper bound on how long a busy delivery stream can postpone a wake. */
  readonly maxDebounceMs: number;
  /** Silence after which the webhook stream is presumed to have a gap. */
  readonly webhookGapMs: number;
  readonly isUrgent?: (delivery: QueueDeliveryRecord) => boolean;
  readonly batchLimit?: number;
  readonly now?: () => number;
}

interface WakeWindow {
  readonly firstAtMs: number;
  lastAtMs: number;
  readonly deliveries: QueueDeliveryRecord[];
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function decimal(value: unknown): string | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && /^[1-9][0-9]*$/u.test(value)) return value;
  return null;
}

function nonNegativeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
  return value;
}

// The receiver and the consumer read separate clocks, and a wall clock can step backwards. The
// ledger requires settlement no earlier than receipt, so a settlement never predates its receipt.
function settledAtMs(nowMs: number, receivedAtMs: number): number {
  return Math.max(nowMs, receivedAtMs);
}

/** Parses a recorded `issue_comment` or `check_run` (`requested_action`) delivery into a queue command, or null when it is none. */
export function parseQueueCommandDelivery(
  delivery: QueueDeliveryRecord,
): Omit<
  QueueCommandDelivery,
  "headBeforeCommand" | "headChangedAfterCommand" | "headsAfterCommand"
> | null {
  let payload: Record<string, unknown> | undefined;
  try {
    payload = record(JSON.parse(delivery.payloadJson));
  } catch {
    return null;
  }
  if (delivery.eventName === "check_run") {
    if (delivery.action !== "requested_action") return null;
    const checkRun = record(payload?.check_run);
    const app = record(checkRun?.app);
    const requestedAction = record(payload?.requested_action);
    const sender = record(payload?.sender);
    const checkRunId = decimal(checkRun?.id);
    const checkRunExternalId = checkRun?.external_id;
    const checkRunHeadSha = checkRun?.head_sha;
    const checkRunAppId = decimal(app?.id);
    const actorId = decimal(sender?.id);
    const actorLogin = sender?.login;
    const actorType = sender?.type;
    if (
      requestedAction?.identifier !== "requeue" ||
      delivery.subjectNumber === null ||
      checkRunId === null ||
      typeof checkRunExternalId !== "string" ||
      checkRunExternalId.length === 0 ||
      typeof checkRunHeadSha !== "string" ||
      !/^[0-9a-f]{40}$/u.test(checkRunHeadSha) ||
      checkRunAppId === null ||
      actorId === null ||
      typeof actorLogin !== "string" ||
      actorLogin.length === 0 ||
      typeof actorType !== "string" ||
      !Number.isFinite(delivery.receivedAtMs)
    ) {
      return null;
    }
    return {
      source: "check_run",
      deliveryId: delivery.id,
      repositoryId: delivery.repositoryId,
      prNumber: delivery.subjectNumber,
      command: "enqueue",
      checkRunId,
      checkRunExternalId,
      checkRunHeadSha,
      checkRunAppId,
      actorId,
      actorLogin,
      actorType,
      commentCreatedAtMs: delivery.receivedAtMs,
    };
  }
  if (delivery.eventName !== "issue_comment") return null;
  const comment = record(payload?.comment);
  const user = record(comment?.user);
  const body = comment?.body;
  const parsed =
    typeof body === "string"
      ? parseGromQueueCommandDetails(body)
      : { command: "unrecognized" as const, explicitHeadSha: null };
  const command = parsed.command;
  const commentId = decimal(comment?.id);
  const actorId = decimal(user?.id);
  const actorLogin = user?.login;
  const actorType = user?.type;
  const createdAt = comment?.created_at;
  const commentCreatedAtMs = typeof createdAt === "string" ? Date.parse(createdAt) : Number.NaN;
  if (
    command === "unrecognized" ||
    delivery.subjectNumber === null ||
    commentId === null ||
    actorId === null ||
    typeof actorLogin !== "string" ||
    actorLogin.length === 0 ||
    typeof actorType !== "string" ||
    !Number.isFinite(commentCreatedAtMs)
  ) {
    return null;
  }
  return {
    source: "comment",
    deliveryId: delivery.id,
    repositoryId: delivery.repositoryId,
    prNumber: delivery.subjectNumber,
    command,
    explicitHeadSha: parsed.explicitHeadSha,
    commentId,
    actorId,
    actorLogin,
    actorType,
    commentCreatedAtMs,
  };
}

/**
 * Turns the durable `queue_deliveries` ledger into wake-ups for the queue runtime. Webhooks only
 * shorten the time until the next GitHub read; they are never trusted as state. Deliveries stay
 * pending until the wake they triggered completes, so a crash leaves them for the next process.
 */
export class QueueDeliveryConsumer {
  readonly #options: QueueDeliveryConsumerOptions;
  readonly #now: () => number;
  readonly #served: ReadonlySet<string>;
  readonly #suspended = new Set<string>();
  readonly #windows = new Map<string, WakeWindow>();
  /** Claimed delivery IDs with their receipt times. */
  readonly #claimed = new Map<string, number>();
  readonly #lastSignalAtMs = new Map<string, number>();

  constructor(options: QueueDeliveryConsumerOptions) {
    nonNegativeInteger(options.debounceMs, "queue delivery debounce");
    nonNegativeInteger(options.maxDebounceMs, "queue delivery maximum debounce");
    if (options.maxDebounceMs < options.debounceMs) {
      throw new RangeError("queue delivery maximum debounce must not be below the debounce");
    }
    if (nonNegativeInteger(options.webhookGapMs, "queue webhook gap") === 0) {
      throw new RangeError("queue webhook gap must be positive");
    }
    if (options.batchLimit !== undefined) {
      nonNegativeInteger(options.batchLimit, "queue delivery batch limit");
    }
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#served = new Set(options.repositoryIds);
    const startedAtMs = this.#now();
    for (const repositoryId of this.#served) this.#lastSignalAtMs.set(repositoryId, startedAtMs);
  }

  /** Claims newly pending deliveries into per-repository wake windows. */
  poll(): { readonly claimed: number; readonly ignored: number } {
    const { repository, batchLimit } = this.#options;
    const { invalidPayload, repositoryNotServed } = queueDeliveryReasonCodes;
    const now = this.#now();
    let claimed = 0;
    let ignored = 0;
    for (const delivery of repository.listPendingDeliveries(batchLimit)) {
      if (this.#suspended.has(delivery.repositoryId)) continue;
      if (this.#claimed.has(delivery.id)) continue;
      const isCommandDelivery =
        delivery.eventName === "issue_comment" ||
        (delivery.eventName === "check_run" && delivery.action === "requested_action");
      const badCommand = isCommandDelivery && parseQueueCommandDelivery(delivery) === null;
      if (!this.#served.has(delivery.repositoryId) || badCommand) {
        const reason = badCommand ? invalidPayload : repositoryNotServed;
        repository.markDeliveryProcessed(
          delivery.id,
          queueDeliveryDispositions.ignored,
          settledAtMs(now, delivery.receivedAtMs),
          reason,
        );
        ignored++;
        continue;
      }
      this.#claimed.set(delivery.id, delivery.receivedAtMs);
      this.#lastSignalAtMs.set(delivery.repositoryId, now);
      const window = this.#windows.get(delivery.repositoryId);
      if (window === undefined) {
        this.#windows.set(delivery.repositoryId, {
          firstAtMs: now,
          lastAtMs: now,
          deliveries: [delivery],
        });
      } else {
        window.lastAtMs = now;
        window.deliveries.push(delivery);
      }
      claimed++;
    }
    return { claimed, ignored };
  }

  #dueAtMs(window: WakeWindow): number {
    if (this.#options.isUrgent && window.deliveries.some(this.#options.isUrgent)) {
      return window.firstAtMs;
    }
    return Math.min(
      window.lastAtMs + this.#options.debounceMs,
      window.firstAtMs + this.#options.maxDebounceMs,
    );
  }

  /** The earliest time at which a ready runner can receive a wake. */
  nextDeadlineMs(readyAt?: (repositoryId: string) => number): number | null {
    let deadline = Infinity;
    for (const [repositoryId, window] of this.#windows) {
      deadline = Math.min(
        deadline,
        Math.max(this.#dueAtMs(window), readyAt?.(repositoryId) ?? -Infinity),
      );
    }
    for (const [repositoryId, signalAtMs] of this.#lastSignalAtMs) {
      // An open window postpones the gap exactly as `takeDue` does.
      if (this.#windows.has(repositoryId)) continue;
      const gap = signalAtMs + this.#options.webhookGapMs;
      deadline = Math.min(deadline, Math.max(gap, readyAt?.(repositoryId) ?? -Infinity));
    }
    return deadline === Infinity ? null : deadline;
  }

  /** Leaves windows open while the target runner cannot take them. */
  takeDue(readyAt?: (repositoryId: string) => number): QueueWake[] {
    const now = this.#now();
    const wakes: QueueWake[] = [];
    for (const [repositoryId, window] of this.#windows) {
      if ((readyAt?.(repositoryId) ?? -Infinity) > now || this.#dueAtMs(window) > now) continue;
      this.#windows.delete(repositoryId);
      wakes.push(this.#wake(repositoryId, window.deliveries));
    }
    for (const [repositoryId, signalAtMs] of this.#lastSignalAtMs) {
      if (
        (readyAt?.(repositoryId) ?? -Infinity) > now ||
        this.#windows.has(repositoryId) ||
        now - signalAtMs < this.#options.webhookGapMs
      ) {
        continue;
      }
      this.#lastSignalAtMs.set(repositoryId, now);
      wakes.push({
        repositoryId,
        trigger: "webhook_gap",
        reconcile: true,
        deliveryIds: [],
        commands: [],
        subjectNumbers: [],
        hasAmbiguousEvent: true,
      });
    }
    return wakes;
  }

  #wake(repositoryId: string, deliveries: readonly QueueDeliveryRecord[]): QueueWake {
    const commands: QueueCommandDelivery[] = [];
    const subjectNumbers: number[] = [];
    const seenSubjects = new Set<number>();
    let hasAmbiguousEvent = false;
    for (const [index, delivery] of deliveries.entries()) {
      if (delivery.subjectNumber === null) {
        hasAmbiguousEvent = true;
      } else if (!seenSubjects.has(delivery.subjectNumber)) {
        seenSubjects.add(delivery.subjectNumber);
        subjectNumbers.push(delivery.subjectNumber);
      }
      if (
        delivery.eventName !== "issue_comment" &&
        !(delivery.eventName === "check_run" && delivery.action === "requested_action")
      ) {
        continue;
      }
      const parsed = parseQueueCommandDelivery(delivery);
      if (parsed === null) continue;
      const sameSubject = (other: QueueDeliveryRecord) =>
        other.eventName === "pull_request" &&
        other.subjectNumber === parsed.prNumber &&
        other.headSha !== null;
      const before = deliveries.slice(0, index).findLast(sameSubject);
      let headChangedAfterCommand = false;
      const headsAfterCommand: string[] = [];
      for (const other of deliveries.slice(index + 1)) {
        if (!sameSubject(other)) continue;
        if (other.headSha !== null && !headsAfterCommand.includes(other.headSha)) {
          headsAfterCommand.push(other.headSha);
        }
        if (before !== undefined && other.headSha !== before.headSha) {
          headChangedAfterCommand = true;
        }
      }
      const headBeforeCommand = before?.headSha ?? null;
      commands.push({ ...parsed, headBeforeCommand, headChangedAfterCommand, headsAfterCommand });
    }
    return {
      repositoryId,
      trigger: "webhook",
      reconcile: false,
      deliveryIds: deliveries.map(({ id }) => id),
      commands,
      subjectNumbers,
      hasAmbiguousEvent,
    };
  }

  /**
   * Marks every delivery of a completed wake. The first delivery triggered the wake and the rest
   * were coalesced into it, unless the runtime decided a more specific outcome (commands).
   * Deliveries in `pending` were not decided, so they stay pending for the next poll to claim.
   */
  settle(
    wake: QueueWake,
    outcomes: ReadonlyMap<string, QueueDeliverySettlement> = new Map(),
    pending: ReadonlySet<string> = new Set(),
  ): void {
    const { repository } = this.#options;
    const { wakeTriggered, wakeCoalesced } = queueDeliveryReasonCodes;
    const now = this.#now();
    for (const [index, id] of wake.deliveryIds.entries()) {
      if (pending.has(id)) {
        this.#claimed.delete(id);
        continue;
      }
      const fallback: QueueDeliverySettlement = {
        disposition: queueDeliveryDispositions.processed,
        reasonCode: index === 0 ? wakeTriggered : wakeCoalesced,
      };
      const outcome = outcomes.get(id) ?? fallback;
      const processedAtMs = settledAtMs(now, this.#claimed.get(id) ?? now);
      repository.markDeliveryProcessed(
        id,
        outcome.disposition,
        processedAtMs,
        outcome.reasonCode,
        outcome.headSha ?? null,
      );
      this.#claimed.delete(id);
    }
  }

  /**
   * Settles deliveries whose outcome became final before their wake completed, such as commands
   * decided before a rate-limit pause. Their wake is then released for the remaining deliveries.
   */
  settleSome(outcomes: ReadonlyMap<string, QueueDeliverySettlement>): void {
    const { repository } = this.#options;
    const now = this.#now();
    for (const [id, outcome] of outcomes) {
      const receivedAtMs = this.#claimed.get(id);
      if (receivedAtMs === undefined) continue;
      const processedAtMs = settledAtMs(now, receivedAtMs);
      repository.markDeliveryProcessed(
        id,
        outcome.disposition,
        processedAtMs,
        outcome.reasonCode,
        outcome.headSha ?? null,
      );
      this.#claimed.delete(id);
    }
  }

  /**
   * Returns the deliveries of a wake whose work did not complete. They stay pending in the
   * ledger, so the next poll claims them again instead of losing the signal.
   */
  release(wake: QueueWake): void {
    for (const id of wake.deliveryIds) this.#claimed.delete(id);
  }

  /** Stops taking work for this repository until the next process opens the ledger. */
  suspendRepository(repositoryId: string): void {
    this.#suspended.add(repositoryId);
    for (const delivery of this.#windows.get(repositoryId)?.deliveries ?? []) {
      this.#claimed.delete(delivery.id);
    }
    this.#windows.delete(repositoryId);
    this.#lastSignalAtMs.delete(repositoryId);
  }
}

/** A wakeable sleep for the delivery loop and repository runners. */
export class QueueWakeSignal {
  #pending = false;
  #resolve: (() => void) | undefined;

  notify(): void {
    this.#pending = true;
    this.#resolve?.();
  }

  async wait(ms: number, signal: AbortSignal): Promise<void> {
    if (this.#pending || ms <= 0 || signal.aborted) {
      this.#pending = false;
      return;
    }
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        this.#resolve = undefined;
        resolve();
      };
      const timer = setTimeout(finish, Math.min(ms, 2_147_483_647));
      signal.addEventListener("abort", finish, { once: true });
      this.#resolve = finish;
    });
    this.#pending = false;
  }
}
