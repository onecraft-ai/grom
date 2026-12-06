import { type GitHubRestApi, GitHubRestError } from "./github-publication.js";
import { resolveGitHubRepositoryConfig } from "./github-repository-snapshot.js";
import type { GromConfig } from "./grom-config.js";
import {
  authorizeQueueCommand,
  evaluateQueueOptIn,
  type QueueCommandFact,
  type QueueOptInDecision,
} from "./queue-authority.js";
import type {
  PublishQueueCheckRunResult,
  QueueCheckRunContent,
  QueueCheckRunState,
} from "./queue-check-run.js";
import {
  parseQueueCommandDelivery,
  type QueueCommandDelivery,
  queueDeliveryReasonCodes,
  type QueueDeliverySettlement,
} from "./queue-delivery-consumer.js";
import type { QueueGitHubResponse } from "./queue-github-poller.js";
import type { evaluateQueueEligibility } from "./queue-policy.js";
import {
  queueDeliveryDispositions,
  type QueueDeliveryRecord,
  type QueuePrHeadObservation,
} from "./storage/queue-repository.js";

export type QueuePolicy = GromConfig["queue"];
export type QueueReadiness = ReturnType<typeof evaluateQueueEligibility>;

/**
 * The single gate for every GitHub write the queue runtime performs. Shadow mode, a disabled
 * queue, or a disabled check run keeps the runtime strictly read-only.
 */
export function queueMutationsAllowed(queue: QueuePolicy): boolean {
  return queue.enabled && queue.mode === "active" && queue.checkRun.enabled;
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
): boolean {
  const cutoffMs = commentCreatedAtMs - queueCommandClockMarginMs;
  const before = history.filter(({ atMs }) => atMs < cutoffMs);
  if (before.length === 0) return false;
  // The latest head reported before the comment is the code its author could have seen.
  const seen = before.reduce((latest, item) => (item.atMs >= latest.atMs ? item : latest));
  if (seen.headSha !== headSha) return false;
  // Any push at or after the comment means the current head may postdate it.
  return history
    .filter(({ atMs }) => atMs >= cutoffMs)
    .every((item) => !item.synchronize && item.headSha === headSha);
}

/**
 * Authorized `/grom queue` facts per pull request, in the order GitHub delivered them. Opt-ins
 * live in memory: a restart forgets them, which only narrows the queue until the author repeats
 * the command or applies the opt-in label. Opt-outs are restored from the delivery ledger,
 * because forgetting one would let the label re-admit a pull request its author withdrew.
 */
export class QueueCommandLedger {
  readonly #facts = new Map<number, QueueCommandFact[]>();

  facts(prNumber: number): readonly QueueCommandFact[] {
    return this.#facts.get(prNumber) ?? [];
  }

  /** Restores opt-outs from authorized command deliveries recorded before a restart. */
  restore(authorized: readonly QueueDeliveryRecord[]): void {
    const latest = new Map<number, QueueCommandFact["command"]>();
    for (const delivery of authorized) {
      const command = parseQueueCommandDelivery(delivery);
      if (command !== null && command.command !== "status") {
        latest.set(command.prNumber, command.command);
      }
    }
    for (const [prNumber, command] of latest) {
      // An opt-out is decided by its position, never by a head, so no head binding is restored.
      // A restored opt-in would need its bound head, which the ledger does not keep.
      if (command !== "enqueue") this.#facts.set(prNumber, [{ command, boundHeadSha: "" }]);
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
    // Opting in authorizes exact code, so it binds only to a head the author provably saw. Opting
    // out only narrows the queue, so it binds to the current head whatever the author saw.
    if (
      command.command === "enqueue" &&
      (command.headChangedAfterCommand ||
        (command.headBeforeCommand !== null && command.headBeforeCommand !== currentHeadSha) ||
        !commandSawHead(input.headHistory, command.commentCreatedAtMs, currentHeadSha))
    ) {
      return ignored(queueDeliveryReasonCodes.commandStaleHead);
    }
    const authorization = await authorizeQueueCommand(input.api, {
      repositoryId: command.repositoryId,
      actorId: command.actorId,
      actorLogin: command.actorLogin,
      actorType: command.actorType,
      commandActors: input.commandActors,
    });
    if (!authorization.allowed) return ignored(queueDeliveryReasonCodes.commandUnauthorized);
    const facts = this.#facts.get(command.prNumber) ?? [];
    facts.push({ command: command.command, boundHeadSha: currentHeadSha });
    this.#facts.set(command.prNumber, facts);
    return {
      disposition: queueDeliveryDispositions.processed,
      reasonCode: queueDeliveryReasonCodes.commandAuthorized,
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
 * Applies the repository's opt-in policy to an observed readiness. A disabled queue keeps the
 * Night 1 shadow behavior where every pull request is observed; an enabled queue only admits pull
 * requests whose current head was opted in.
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

export function queueCheckRunStateFor(
  readiness: QueueReadiness,
): { readonly state: QueueCheckRunState; readonly reasonCode?: string } | null {
  if (readiness.status === "eligible") return { state: "queued" };
  if (readiness.status === "blocked") return { state: "blocked", reasonCode: readiness.reason };
  // An unknown readiness is not a claim the queue can make on the pull request.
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

  constructor(publish: QueueCheckRunPublisher) {
    this.#publish = publish;
  }

  /** Forgets what was settled for a pull request, so the next sync checks GitHub again. */
  invalidate(prNumber: number): void {
    const prefix = `${String(prNumber)}:`;
    for (const key of this.#published.keys()) {
      if (key.startsWith(prefix)) this.#published.delete(key);
    }
  }

  async sync(input: {
    readonly policy: QueuePolicy;
    readonly repositoryId: string;
    readonly prNumber: number;
    readonly headSha: string;
    readonly optIn: QueueOptInDecision | null;
    readonly readiness: QueueReadiness;
    /**
     * Re-reads live GitHub state immediately before a write and confirms it still matches the
     * decision. Internal state never overrides fresher GitHub state.
     */
    readonly verify: () => Promise<boolean>;
  }): Promise<PublishQueueCheckRunResult | null> {
    if (!queueMutationsAllowed(input.policy)) return null;
    const key = `${String(input.prNumber)}:${input.headSha}`;
    const optedIn = input.optIn?.eligible === true;
    // A pull request outside the queue must not keep showing an earlier queue state, including
    // one published before a restart, so its existing check run is withdrawn. Without one, none
    // is created.
    const view = optedIn
      ? queueCheckRunStateFor(input.readiness)
      : { state: "evicted" as const, reasonCode: "not_opted_in" };
    if (view === null) return null;
    const fingerprint = `${view.state}:${view.reasonCode ?? ""}`;
    if (this.#published.get(key) === fingerprint) return null;
    if (!(await input.verify())) return null;
    const result = await this.#publish({
      policy: input.policy,
      repositoryId: input.repositoryId,
      prNumber: input.prNumber,
      headSha: input.headSha,
      state: view.state,
      ...(view.reasonCode === undefined ? {} : { reasonCode: view.reasonCode }),
      createIfMissing: optedIn,
    });
    if (result.status !== "skipped" || result.reason === "check_run_absent") {
      this.#published.set(key, fingerprint);
    }
    return result;
  }
}
