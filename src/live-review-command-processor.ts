import {
  authorizeReviewCommand,
  parseConfiguredActor,
  verifyConfiguredActorIdentity,
} from "./github-command-routing.js";
import type { GitHubRestApi } from "./github-publication.js";
import type { CoordinatorRepository, PendingCommandDelivery } from "./storage/repository.js";

// The deadline bounds silence, not the scheduler: waiting behind other runs is legitimate, but three
// hours (six review.budgets.timeoutMs windows) is already an incident the author should hear about
// from GROM; a false positive is fixed by repeating the command.
export const pendingCommandDeadlineMs = 3 * 60 * 60_000;

export class LiveReviewCommandProcessor {
  readonly #repository: CoordinatorRepository;
  readonly #api: GitHubRestApi;
  readonly #onAuthorizedReview: () => void | Promise<void>;
  readonly #onAuthorizedTriage: () => void | Promise<void>;
  readonly #onError: (error: unknown) => void;
  readonly #onRejected: (
    delivery: PendingCommandDelivery,
    reasonCode: string,
  ) => void | Promise<void>;
  readonly #onFailure: (delivery: PendingCommandDelivery, error: unknown) => void | Promise<void>;
  readonly #onExpired: (delivery: PendingCommandDelivery) => void;
  readonly #isSubjectBusy: (delivery: PendingCommandDelivery) => boolean;
  readonly #commandActors: ReadonlyMap<string, string>;
  #running: Promise<void> | undefined;

  constructor(options: {
    readonly repository: CoordinatorRepository;
    readonly api: GitHubRestApi;
    readonly onAuthorized?: () => void | Promise<void>;
    readonly onAuthorizedReview?: () => void | Promise<void>;
    readonly onAuthorizedTriage?: () => void | Promise<void>;
    readonly commandActors?: readonly string[];
    readonly onError?: (error: unknown) => void;
    readonly onRejected?: (
      delivery: PendingCommandDelivery,
      reasonCode: string,
    ) => void | Promise<void>;
    readonly onFailure?: (delivery: PendingCommandDelivery, error: unknown) => void | Promise<void>;
    readonly onExpired?: (delivery: PendingCommandDelivery) => void;
    readonly isSubjectBusy?: (delivery: PendingCommandDelivery) => boolean;
  }) {
    this.#repository = options.repository;
    this.#api = options.api;
    const fallback = options.onAuthorized ?? (() => undefined);
    this.#onAuthorizedReview = options.onAuthorizedReview ?? fallback;
    this.#onAuthorizedTriage = options.onAuthorizedTriage ?? fallback;
    this.#onError = options.onError ?? ((error) => console.error("Live command failed", error));
    this.#onRejected = options.onRejected ?? (() => undefined);
    this.#onFailure = options.onFailure ?? (() => undefined);
    this.#onExpired = options.onExpired ?? (() => undefined);
    this.#isSubjectBusy = options.isSubjectBusy ?? (() => false);
    // A login without an identifier is not added to the map: it grants no configured trust.
    this.#commandActors = new Map(
      (options.commandActors ?? [])
        .map((entry) => parseConfiguredActor(entry))
        .filter((actor): actor is { login: string; actorId: string } => actor.actorId !== null)
        .map(({ login, actorId }) => [login, actorId]),
    );
  }

  processPending(): Promise<void> {
    this.#running ??= this.#drain().finally(() => {
      this.#running = undefined;
    });
    return this.#running;
  }

  async waitForIdle(): Promise<void> {
    await this.#running;
  }

  async #drain(): Promise<void> {
    // The handler is not required to claim the delivery: the review pass returns empty-handed when
    // the subject is held by another run. Without marking it, the queue would pick the same head
    // again and again, and the deliveries behind it would never be processed.
    const attempted = new Set<string>();
    while (true) {
      const pending = this.#repository.listPendingCommandDeliveries(attempted.size + 1);
      // A delivery that left the queue is proven progress: the others were waiting on it, so they
      // get their attempt back. Each reset is paid for by a departed delivery, so the loop terminates.
      if ([...attempted].some((id) => !pending.some((candidate) => candidate.id === id))) {
        attempted.clear();
      }
      const delivery = pending.find((candidate) => !attempted.has(candidate.id));
      if (delivery === undefined) return;
      attempted.add(delivery.id);
      // The deadline is pure arithmetic and is checked before authorization, which hits the network
      // and may fail. The decision precedes the reaction: a parallel pass may carry a live delivery
      // through to a run, and a rejection must not overtake a real run; the durable log guarantees
      // the outcome stays visible.
      if (Date.now() - delivery.receivedAtMs >= pendingCommandDeadlineMs) {
        // The subject is held by a processing pass: its delivery leaves pending only in
        // admitSubjectBatch, and terminalizing it now would kill an already prepared run.
        if (this.#isSubjectBusy(delivery)) continue;
        try {
          this.#repository.decideDelivery({
            deliveryId: delivery.id,
            disposition: "ignored",
            reasonCode: "command_not_started",
          });
          this.#onExpired(delivery);
          // The canonical status belongs to runs: a three-hour command rejection must not overwrite
          // the outcome of a later successful run. The author gets a request-local reaction.
          await this.#onRejected(delivery, "command_not_started");
        } catch (error) {
          this.#onError(error);
        }
        continue;
      }
      let authorized = delivery.authorization === "allowed";
      try {
        if (delivery.authorization === "pending") {
          const configuredActorId = this.#commandActors.get(delivery.actorLogin);
          const authorization =
            configuredActorId !== undefined
              ? await verifyConfiguredActorIdentity(this.#api, {
                  actorId: delivery.actorId,
                  actorLogin: delivery.actorLogin,
                  configuredActorId,
                })
              : await authorizeReviewCommand(this.#api, {
                  repositoryId: delivery.repositoryId,
                  actorId: delivery.actorId,
                  actorLogin: delivery.actorLogin,
                });
          if (!authorization.allowed) {
            const reasonCode =
              authorization.permission === "configured_actor_identity_changed" ||
              authorization.permission === "actor_identity_changed"
                ? "command_actor_identity_changed"
                : authorization.permission === "repository_identity_changed"
                  ? "command_repository_identity_changed"
                  : "command_actor_unauthorized";
            try {
              await this.#onRejected(delivery, reasonCode);
            } catch (error) {
              this.#onError(error);
              continue;
            }
            this.#repository.authorizeCommandRoute({
              deliveryId: delivery.id,
              authorization: "denied",
              permission: authorization.permission,
              authorizedAtMs: Date.now(),
            });
            this.#repository.decideDelivery({
              deliveryId: delivery.id,
              disposition: "ignored",
              reasonCode,
            });
            continue;
          }
          this.#repository.authorizeCommandRoute({
            deliveryId: delivery.id,
            authorization: "allowed",
            permission: authorization.permission,
            authorizedAtMs: Date.now(),
          });
          authorized = true;
        }
        await (delivery.route === "review"
          ? this.#onAuthorizedReview()
          : this.#onAuthorizedTriage());
      } catch (error) {
        if (authorized) {
          try {
            await this.#onFailure(delivery, error);
          } catch (noticeError) {
            this.#onError(noticeError);
          }
        }
        this.#onError(error);
      }
    }
  }
}
