import { createHash } from "node:crypto";
import { type GitHubRestApi, GitHubRestError } from "./github-publication.js";
import { resolveGitHubRepositoryConfig } from "./github-repository-snapshot.js";
import type { GromConfig } from "./grom-config.js";
import type { QueueDiagnosisStructuredOutput } from "./storage/queue-advisor-storage.js";
import {
  authorizeQueueCommand,
  evaluateQueueOptIn,
  type QueueCommandFact,
  type QueueOptInDecision,
} from "./queue-authority.js";
import {
  findOwnedQueueCheckRun,
  type PublishQueueCheckRunResult,
  type QueueCheckRunConflictContext,
  type QueueCheckRunStackContext,
  type QueueCheckRunContent,
  type QueueCheckRunState,
  queueCheckRunExternalId,
} from "./queue-check-run.js";
import {
  parseQueueCommandDelivery,
  type QueueCommandDelivery,
  type QueueDeliveryReasonCode,
  type QueueDeliverySettlement,
  queueDeliveryReasonCodes,
} from "./queue-delivery-consumer.js";
import type { QueueGitHubResponse } from "./queue-github-poller.js";
import type { evaluateQueueEligibility } from "./queue-policy.js";
import type { QueueItemRecord, QueueReason } from "./queue-state-machine.js";
import { queueWorkflowIsolatedPath } from "./queue-workflow-landing.js";
import {
  type QueueDeliveryRecord,
  type QueuePrHeadObservation,
  queueDeliveryDispositions,
} from "./storage/queue-repository.js";

export type QueuePolicy = GromConfig["queue"];
export type QueueReadiness = ReturnType<typeof evaluateQueueEligibility>;

/**
 * The gate for queue Check Run publication. Shadow mode, a disabled
 * queue, or a disabled check run suppresses publication.
 */
export function queueCheckRunsAllowed(queue: QueuePolicy): boolean {
  return queue.enabled && queue.mode !== "shadow" && queue.checkRun.enabled;
}

/**
 * Adapts the read-only conditional-GET poller to the generic REST contract used by config and
 * permission readers. Any non-GET method is refused before it reaches the network.
 */
export function queueReadOnlyApi(poller: {
  get(path: string): Promise<QueueGitHubResponse>;
}): GitHubRestApi {
  return {
    async request(method, path) {
      if (method !== "GET") throw new Error("Queue read API refuses GitHub mutations");
      const response = await poller.get(path);
      if (response.status === 200 || (response.status === 304 && response.body !== null)) {
        return response.body;
      }
      throw new GitHubRestError(response.status);
    },
  };
}

export interface QueueExactBasePolicyOptions {
  readonly api: GitHubRestApi;
  readonly owner: string;
  readonly name: string;
  readonly instanceConfig: Partial<GromConfig>;
}

/** Resolves the queue policy from the exact-base `.grom/grom.yaml` merged with instance policy. */
export class QueueExactBasePolicy {
  readonly #options: QueueExactBasePolicyOptions;
  #cached: { readonly baseSha: string; readonly policy: QueuePolicy } | undefined;

  constructor(options: QueueExactBasePolicyOptions) {
    this.#options = options;
  }

  async resolve(baseSha: string): Promise<QueuePolicy> {
    if (this.#cached?.baseSha === baseSha) return this.#cached.policy;
    const config = await resolveGitHubRepositoryConfig({ ...this.#options, baseSha });
    this.#cached = { baseSha, policy: config.queue };
    return config.queue;
  }
}

/**
 * GitHub's comment timestamp and the local observation clock differ. Evidence this close to the
 * comment cannot order the two, so it never confirms the head the author saw.
 */
export const queueCommandClockMarginMs = 5_000;

/**
 * Confirms from recorded polls and webhooks that `headSha` was already the pull request head when
 * the command was written, and stayed so afterwards. Missing evidence is not confirmation.
 */
export function commandSawHead(
  history: readonly QueuePrHeadObservation[],
  commentCreatedAtMs: number,
  headSha: string,
  actorId?: string,
): boolean {
  const cutoffMs = commentCreatedAtMs - queueCommandClockMarginMs;
  const syncWindowEndMs = commentCreatedAtMs + queueCommandClockMarginMs;
  const isAllowedSameActorSync = (item: QueuePrHeadObservation): boolean =>
    item.synchronize &&
    actorId !== undefined &&
    item.senderId === actorId &&
    item.headSha === headSha &&
    item.atMs <= syncWindowEndMs;
  const recent = history.filter(({ atMs }) => atMs >= cutoffMs);
  // Every observation at or after the clock-margin cutoff must report `headSha`, and any
  // `synchronize` in that window is only allowed when the same actor pushed `headSha` within
  // +/-5s of the comment.
  if (
    !recent.every(
      (item) => item.headSha === headSha && (!item.synchronize || isAllowedSameActorSync(item)),
    )
  ) {
    return false;
  }
  if (!recent.some(isAllowedSameActorSync)) {
    const before = history.filter(({ atMs, opened }) => !opened && atMs < cutoffMs);
    if (before.length > 0) {
      // The latest head reported before the comment is the code its author could have seen.
      const seen = before.reduce((latest, item) => (item.atMs >= latest.atMs ? item : latest));
      if (seen.headSha !== headSha) return false;
    } else {
      // A pull_request.opened webhook is causally prior to any comment on that PR, even if
      // its webhook receipt arrived a few seconds after comment.created_at.
      const opened = history.filter((item) => item.opened === true);
      if (opened.length === 0 || !opened.every((item) => item.headSha === headSha)) return false;
    }
  }
  return true;
}

/**
 * Legacy restored opt-ins without a persisted `head_sha` keep their position in the command
 * sequence but no head binding. No pull request head equals it, so they never authorize code.
 */
const unboundHeadSha = "";

type CommandOrder = Pick<QueueCommandDelivery, "commentCreatedAtMs" | "deliveryId">;

export function compareQueueCommands(a: CommandOrder, b: CommandOrder): number {
  return (
    a.commentCreatedAtMs - b.commentCreatedAtMs ||
    (a.deliveryId < b.deliveryId ? -1 : Number(a.deliveryId > b.deliveryId))
  );
}

/**
 * Authorized `/grom queue` facts per pull request, in comment order. A restart
 * restores the sequence from the delivery ledger: forgetting an opt-out would let the label
 * re-admit a pull request its author withdrew, and persisted `head_sha` preserves exact-head
 * authorization across restarts. Legacy rows with `head_sha = null` stay unbound.
 */
export class QueueCommandLedger {
  readonly #facts = new Map<number, Map<string, QueueCommandFact & CommandOrder>>();

  #record(
    command: CommandOrder & Pick<QueueCommandDelivery, "prNumber" | "command">,
    boundHeadSha: string,
  ): void {
    const { prNumber, deliveryId, commentCreatedAtMs } = command;
    const facts = this.#facts.get(prNumber) ?? new Map();
    facts.set(deliveryId, {
      command: command.command,
      boundHeadSha,
      commentCreatedAtMs,
      deliveryId,
    });
    this.#facts.set(prNumber, facts);
  }

  facts(prNumber: number): readonly QueueCommandFact[] {
    return [...(this.#facts.get(prNumber)?.values() ?? [])]
      .sort(compareQueueCommands)
      .map(({ command, boundHeadSha }) => ({ command, boundHeadSha }));
  }

  /**
   * When the latest authorized `/grom queue` that can concern `headSha` was written, or null. A
   * restored opt-in has no head binding but keeps its time, so a re-enqueue survives a restart.
   */
  latestEnqueueAtMs(prNumber: number, headSha: string): number | null {
    let latest: number | null = null;
    for (const fact of this.#facts.get(prNumber)?.values() ?? []) {
      if (
        fact.command === "enqueue" &&
        (fact.boundHeadSha === headSha || fact.boundHeadSha === unboundHeadSha) &&
        (latest === null || fact.commentCreatedAtMs > latest)
      ) {
        latest = fact.commentCreatedAtMs;
      }
    }
    return latest;
  }

  /**
   * Restores the ordered authorized commands recorded before a restart. Keeping every opt-in and
   * opt-out in order lets `evaluateQueueOptIn` apply the same `optIn.commands` filter as before:
   * with command opt-in disabled, an opt-in after an opt-out is skipped and the opt-out stands.
   */
  restore(authorized: readonly QueueDeliveryRecord[]): void {
    for (const delivery of authorized) {
      const command = parseQueueCommandDelivery(delivery);
      if (command === null || command.command === "status") continue;
      this.#record(command, delivery.headSha ?? unboundHeadSha);
    }
  }

  async apply(input: {
    readonly api: GitHubRestApi;
    readonly commandActors: readonly string[];
    readonly command: QueueCommandDelivery;
    /** The open pull request head read from GitHub, or null when the subject is unavailable. */
    readonly currentHeadSha: string | null;
    /** Recorded head observations of the pull request, in time order. */
    readonly headHistory: readonly QueuePrHeadObservation[];
    readonly repository?: { readonly owner: string; readonly name: string };
    readonly appId?: number;
    readonly isLatestOwnedCompletedCheckRun?: () => Promise<boolean>;
  }): Promise<QueueDeliverySettlement> {
    const { command, currentHeadSha } = input;
    const ignored = (
      reasonCode: QueueDeliverySettlement["reasonCode"],
    ): QueueDeliverySettlement => ({
      disposition: queueDeliveryDispositions.ignored,
      reasonCode,
    });
    if (currentHeadSha === null) {
      return ignored(queueDeliveryReasonCodes.commandSubjectUnavailable);
    }
    if (command.command === "status") {
      return {
        disposition: queueDeliveryDispositions.processed,
        reasonCode: queueDeliveryReasonCodes.commandStatusOnly,
      };
    }
    if (command.source === "check_run") {
      if (input.appId !== undefined && command.checkRunAppId !== String(input.appId)) {
        return ignored(queueDeliveryReasonCodes.commandUnauthorized);
      }
      if (
        command.checkRunHeadSha !== currentHeadSha ||
        command.checkRunExternalId !==
          queueCheckRunExternalId({
            repositoryId: command.repositoryId,
            prNumber: command.prNumber,
            headSha: currentHeadSha,
          })
      ) {
        return ignored(queueDeliveryReasonCodes.commandStaleHead);
      }
      if (input.isLatestOwnedCompletedCheckRun !== undefined) {
        if (!(await input.isLatestOwnedCompletedCheckRun())) {
          return ignored(queueDeliveryReasonCodes.commandStaleHead);
        }
      } else if (input.repository !== undefined && input.appId !== undefined) {
        const owned = await findOwnedQueueCheckRun(input.api, {
          repository: input.repository,
          repositoryId: command.repositoryId,
          prNumber: command.prNumber,
          headSha: currentHeadSha,
          appId: input.appId,
        });
        const ownedId =
          owned !== undefined && (typeof owned.id === "number" || typeof owned.id === "string")
            ? String(owned.id)
            : "";
        if (owned === undefined || owned.status !== "completed" || ownedId !== command.checkRunId) {
          return ignored(queueDeliveryReasonCodes.commandStaleHead);
        }
      }
    } else if (command.command === "enqueue") {
      // Opting in authorizes exact code. A later head observation in the same wake window that
      // differs from `currentHeadSha` invalidates both bare and explicit-SHA commands.
      if (command.headsAfterCommand?.some((sha) => sha !== currentHeadSha)) {
        return ignored(queueDeliveryReasonCodes.commandStaleHead);
      }
      const explicitHeadSha = command.explicitHeadSha ?? null;
      if (explicitHeadSha !== null) {
        // An explicit `/grom queue <sha>` names the exact commit the author intends to enqueue,
        // bypassing prior head history and the 5s clock margin.
        if (explicitHeadSha !== currentHeadSha) {
          return ignored(queueDeliveryReasonCodes.commandStaleHead);
        }
      } else if (
        command.headChangedAfterCommand ||
        (command.headBeforeCommand !== null && command.headBeforeCommand !== currentHeadSha) ||
        !commandSawHead(
          input.headHistory,
          command.commentCreatedAtMs,
          currentHeadSha,
          command.actorId,
        )
      ) {
        return ignored(queueDeliveryReasonCodes.commandStaleHead);
      }
    }
    const authorization = await authorizeQueueCommand(input.api, {
      repositoryId: command.repositoryId,
      actorId: command.actorId,
      actorLogin: command.actorLogin,
      actorType: command.actorType,
      commandActors: input.commandActors,
    });
    if (!authorization.allowed) return ignored(queueDeliveryReasonCodes.commandUnauthorized);
    this.#record(command, currentHeadSha);
    return {
      disposition: queueDeliveryDispositions.processed,
      reasonCode: queueDeliveryReasonCodes.commandAuthorized,
      headSha: currentHeadSha,
    };
  }
}

export function parseQueueLabels(body: unknown): readonly string[] {
  const labels =
    body !== null && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>).labels
      : undefined;
  if (!Array.isArray(labels)) return [];
  return labels.flatMap((label: unknown) => {
    const name =
      label !== null && typeof label === "object" && !Array.isArray(label)
        ? (label as Record<string, unknown>).name
        : undefined;
    return typeof name === "string" && name.length > 0 ? [name] : [];
  });
}

/**
 * Applies the repository's opt-in policy to observed readiness. Only an enabled queue can
 * admit a pull request, and only when its current head was opted in.
 */
export function gateQueueReadiness(input: {
  readonly policy: QueuePolicy;
  readonly open: boolean;
  readonly headSha: string;
  readonly labels: readonly string[];
  readonly commands: readonly QueueCommandFact[];
  readonly readiness: QueueReadiness;
}): { readonly readiness: QueueReadiness; readonly optIn: QueueOptInDecision | null } {
  if (!input.policy.enabled || !input.open) return { readiness: input.readiness, optIn: null };
  const optIn = evaluateQueueOptIn({
    config: { queue: input.policy },
    prHeadSha: input.headSha,
    labels: input.labels,
    commands: input.commands,
  });
  return optIn.eligible
    ? { readiness: input.readiness, optIn }
    : { readiness: { status: "blocked", reason: "not_opted_in" }, optIn };
}

type HeldItem = Pick<
  QueueItemRecord,
  "prNumber" | "headSha" | "baseRef" | "state" | "terminalReason" | "terminalAtMs"
>;

/**
 * Whether this exact head is still out of the queue after a confirmed singleton failure. The
 * eviction belongs to the head, so a base advance never lifts it; a new head is a different
 * item, and an explicit `/grom queue` written after the eviction lifts it once.
 */
export function confirmedFailureStands(input: {
  readonly items: Iterable<HeldItem>;
  readonly prNumber: number;
  readonly headSha: string;
  readonly baseRef: string;
  readonly requeuedAtMs: number | null;
}): boolean {
  let evictedAtMs: number | null = null;
  for (const item of input.items) {
    if (
      item.prNumber === input.prNumber &&
      item.headSha === input.headSha &&
      item.baseRef === input.baseRef &&
      item.state === "evicted" &&
      item.terminalReason === "singleton_failure_confirmed" &&
      item.terminalAtMs !== null &&
      (evictedAtMs === null || item.terminalAtMs > evictedAtMs)
    ) {
      evictedAtMs = item.terminalAtMs;
    }
  }
  if (evictedAtMs === null) return false;
  return input.requeuedAtMs === null || input.requeuedAtMs <= evictedAtMs;
}

const queueCommandLabels: Readonly<Record<QueueCommandDelivery["command"], string>> = {
  enqueue: "/grom queue",
  remove: "/grom queue remove",
  cancel: "/grom queue cancel",
  status: "/grom queue status",
};

/**
 * Formats an explanatory pull request comment for a rejected queue command without echoing
 * untrusted comment text.
 */
export function formatQueueCommandRejectionComment(
  command: QueueCommandDelivery["command"],
  reasonCode: QueueDeliveryReasonCode,
): string {
  const commandLabel = queueCommandLabels[command];
  switch (reasonCode) {
    case queueDeliveryReasonCodes.commandUnauthorized:
      return `\`${commandLabel}\` was rejected (\`${reasonCode}\`): only repository collaborators with write, maintain, or admin permission or configured command actors can run queue commands.`;
    case queueDeliveryReasonCodes.commandStaleHead:
      return `\`${commandLabel}\` was rejected (\`${reasonCode}\`): the pull request head could not be confirmed as seen before the command (a push happened around the same time, or the head was not yet observed). Re-post \`${commandLabel}\` once the current head is settled, or specify the commit SHA with \`/grom queue <sha>\`.`;
    case queueDeliveryReasonCodes.commandSubjectUnavailable:
      return `\`${commandLabel}\` was rejected (\`${reasonCode}\`): the pull request is closed, unavailable, or does not target the queue's default branch.`;
    case queueDeliveryReasonCodes.queueDisabled:
      return `\`${commandLabel}\` was rejected (\`${reasonCode}\`): the merge queue is disabled for this repository.`;
    default:
      return `\`${commandLabel}\` was rejected (\`${reasonCode}\`).`;
  }
}

const workflowBarrierReason: QueueReason = "workflow_barrier";

export function queueCheckRunStateFor(
  readiness: QueueReadiness,
): { readonly state: QueueCheckRunState; readonly reasonCode?: string } | null {
  if (readiness.status === "eligible") return { state: "queued" };
  if (readiness.status === "blocked") {
    if (readiness.reason === "required_check_pending") {
      return { state: "queued", reasonCode: readiness.reason };
    }
    if (readiness.reason === "singleton_failure_confirmed") {
      return { state: "evicted", reasonCode: readiness.reason };
    }
    return { state: "blocked", reasonCode: readiness.reason };
  }
  if (readiness.reason === "check_never_reported" || readiness.reason === "mergeability_pending") {
    return { state: "queued", reasonCode: readiness.reason };
  }
  // Other unknown readiness states are not claims the queue can make on the pull request.
  return null;
}

export type QueueCheckRunPublisher = (
  content: QueueCheckRunContent & {
    readonly policy: QueuePolicy;
    readonly createIfMissing: boolean;
  },
) => Promise<PublishQueueCheckRunResult>;

/** Publishes `grom/queue` only through the mutation gate, skipping states already published. */
export class QueueCheckRunSync {
  readonly #publish: QueueCheckRunPublisher;
  /** The last state settled on GitHub per pull request head, including "no check run". */
  readonly #published = new Map<string, string>();
  /** Command rejection fallback notes preserved across syncs per pull request head. */
  readonly #rejectionNotes = new Map<string, string>();

  constructor(publish: QueueCheckRunPublisher) {
    this.#publish = publish;
  }

  /** Records a rejection note for `(prNumber, headSha)` so subsequent syncs preserve it. */
  recordRejectionNote(prNumber: number, headSha: string, note: string): void {
    const prefix = `${String(prNumber)}:`;
    for (const key of this.#rejectionNotes.keys()) {
      if (key.startsWith(prefix)) this.#rejectionNotes.delete(key);
    }
    this.#rejectionNotes.set(`${prefix}${headSha}`, note);
  }

  /** Clears the rejection note for `(prNumber, headSha)` (or all heads of `prNumber`). */
  clearRejectionNote(prNumber: number, headSha?: string): void {
    const prefix = `${String(prNumber)}:`;
    if (headSha !== undefined) {
      this.#rejectionNotes.delete(`${prefix}${headSha}`);
      return;
    }
    for (const key of this.#rejectionNotes.keys()) {
      if (key.startsWith(prefix)) this.#rejectionNotes.delete(key);
    }
  }

  /** Forgets what was settled for a pull request, so the next sync checks GitHub again. */
  invalidate(prNumber: number): void {
    const prefix = `${String(prNumber)}:`;
    for (const key of this.#published.keys()) {
      if (key.startsWith(prefix) && this.#published.get(key) !== "landed:")
        this.#published.delete(key);
    }
  }

  async landed(
    input: Pick<
      QueueCheckRunContent,
      "repositoryId" | "prNumber" | "headSha" | "reasonCode" | "landingPath"
    > & {
      readonly policy: QueuePolicy;
      readonly verify: () => Promise<boolean>;
    },
  ): Promise<boolean> {
    const key = `${String(input.prNumber)}:${input.headSha}`;
    if (this.#published.get(key) === "landed:") return true;
    if (!queueCheckRunsAllowed(input.policy) || !(await input.verify())) return false;
    const { verify: _verify, ...target } = input;
    const result = await this.#publish({ ...target, state: "landed", createIfMissing: true });
    if (result.status === "skipped") return false;
    this.#rejectionNotes.delete(key);
    this.#published.set(key, "landed:");
    return true;
  }

  async sync(input: {
    readonly policy: QueuePolicy;
    readonly repositoryId: string;
    readonly prNumber: number;
    readonly headSha: string;
    readonly optIn: QueueOptInDecision | null;
    readonly readiness: QueueReadiness;
    readonly testing?: boolean;
    /** The batch under test is the confirmation of a failed singleton. */
    readonly confirming?: boolean;
    /** The batch under test is an isolated workflow singleton. */
    readonly workflowIsolated?: boolean;
    readonly batchId?: string;
    readonly startedAt?: string;
    readonly conflictContext?: QueueCheckRunConflictContext;
    readonly advisorDiagnosis?: QueueDiagnosisStructuredOutput;
    readonly stack?: QueueCheckRunStackContext;
    /** A lower native-stack member queued through the opt-in of a member above it. */
    readonly inStackPrefix?: boolean;
    /** A workflow barrier holds this queued or tested pull request's landing and batching. */
    readonly held?: boolean;
    /**
     * Re-reads live GitHub state immediately before a write and confirms it still matches the
     * decision. Internal state never overrides fresher GitHub state.
     */
    readonly verify: () => Promise<boolean>;
  }): Promise<PublishQueueCheckRunResult | null> {
    if (!queueCheckRunsAllowed(input.policy)) return null;
    const key = `${String(input.prNumber)}:${input.headSha}`;
    if (this.#published.get(key) === "landed:") return null;
    const optedIn = input.optIn?.eligible === true || input.inStackPrefix === true;
    // A pull request outside the queue must not keep showing an earlier queue state, including
    // one published before a restart, so its existing check run is withdrawn. Without one, none
    // is created.
    const observed = optedIn
      ? input.testing
        ? {
            state: "testing" as const,
            reasonCode: input.confirming
              ? "confirming_failure"
              : input.workflowIsolated
                ? queueWorkflowIsolatedPath
                : undefined,
          }
        : queueCheckRunStateFor(input.readiness)
      : {
          state: "evicted" as const,
          reasonCode:
            input.optIn?.eligible === false && input.optIn.reason === "stale_head_sha"
              ? "stale_head_sha"
              : "not_opted_in",
        };
    if (observed === null) return null;
    const view =
      input.held === true &&
      (observed.state === "queued" || observed.state === "testing") &&
      observed.reasonCode === undefined
        ? { state: observed.state, reasonCode: workflowBarrierReason }
        : observed;
    const hasRequeueAction =
      view.state === "evicted" &&
      view.reasonCode === "singleton_failure_confirmed" &&
      input.policy.optIn.commands;
    const batchTag = view.state === "testing" ? (input.batchId ?? "") : "";
    const landingPath =
      input.testing && input.confirming && input.workflowIsolated
        ? queueWorkflowIsolatedPath
        : undefined;
    const rejectionNote = this.#rejectionNotes.get(key);
    const conflictDigest =
      input.conflictContext === undefined
        ? ""
        : createHash("sha256")
            .update(JSON.stringify(input.conflictContext))
            .digest("hex")
            .slice(0, 16);
    const advisorDigest =
      input.advisorDiagnosis === undefined
        ? ""
        : createHash("sha256")
            .update(JSON.stringify(input.advisorDiagnosis))
            .digest("hex")
            .slice(0, 16);
    const stackDigest =
      input.stack === undefined
        ? ""
        : createHash("sha256").update(JSON.stringify(input.stack)).digest("hex").slice(0, 16);
    const fingerprint = `${view.state}:${view.reasonCode ?? ""}:${hasRequeueAction ? "requeue" : ""}:${batchTag}:${rejectionNote ?? ""}:${conflictDigest}:${advisorDigest}:${stackDigest}`;
    if (this.#published.get(key) === fingerprint) return null;
    if (!(await input.verify())) return null;
    const result = await this.#publish({
      policy: input.policy,
      repositoryId: input.repositoryId,
      prNumber: input.prNumber,
      headSha: input.headSha,
      state: view.state,
      ...(view.reasonCode === undefined ? {} : { reasonCode: view.reasonCode }),
      ...(view.state === "testing" && input.batchId !== undefined
        ? { batchId: input.batchId }
        : {}),
      ...(view.state === "testing" && input.startedAt !== undefined
        ? { startedAt: input.startedAt }
        : {}),
      enableRequeueAction: input.policy.optIn.commands,
      ...(rejectionNote === undefined ? {} : { rejectionNote }),
      ...(input.conflictContext === undefined ? {} : { conflictContext: input.conflictContext }),
      ...(input.advisorDiagnosis === undefined ? {} : { advisorDiagnosis: input.advisorDiagnosis }),
      ...(input.stack === undefined ? {} : { stack: input.stack }),
      ...(landingPath === undefined ? {} : { landingPath }),
      createIfMissing: optedIn || view.reasonCode === "stale_head_sha",
    });
    if (result.status !== "skipped" || result.reason === "check_run_absent") {
      this.#published.set(key, fingerprint);
    }
    return result;
  }
}
