import type {
  ClaimedPublicationOutbox,
  CoordinatorRepository,
  PublicationAuthorityObservation,
} from "./storage/repository.js";

export interface PublicationAuthority {
  observe(claim: ClaimedPublicationOutbox): Promise<PublicationAuthorityObservation>;
}

export interface GitHubPublicationTransport {
  execute(
    claim: ClaimedPublicationOutbox,
    observe: () => Promise<PublicationAuthorityObservation>,
    leaseIsValid: () => boolean,
  ): Promise<{
    readonly remoteArtifactId: string;
    readonly observation: PublicationAuthorityObservation;
    readonly inlineArtifacts?: readonly {
      readonly findingId: string;
      readonly remoteCommentId: string;
    }[];
  }>;
  recover?(
    claim: ClaimedPublicationOutbox,
    observe: () => Promise<PublicationAuthorityObservation>,
    leaseIsValid: () => boolean,
  ): Promise<{
    readonly remoteArtifactId: string;
    readonly observation: PublicationAuthorityObservation;
    readonly inlineArtifacts?: readonly {
      readonly findingId: string;
      readonly remoteCommentId: string;
    }[];
  }>;
  compensate?(
    claim: ClaimedPublicationOutbox,
    sibling: NonNullable<ClaimedPublicationOutbox["activeSibling"]>,
    observe: () => Promise<PublicationAuthorityObservation>,
    leaseIsValid: () => boolean,
  ): Promise<PublicationAuthorityObservation>;
}

export class PublicationTransportError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, retryable: boolean) {
    super(code);
    this.name = "PublicationTransportError";
    this.code = code;
    this.retryable = retryable;
  }
}

class PublicationPreconditionError extends PublicationTransportError {
  readonly observation: PublicationAuthorityObservation;
  readonly reason: NonNullable<ReturnType<typeof staleReason>>;

  constructor(
    observation: PublicationAuthorityObservation,
    reason: NonNullable<ReturnType<typeof staleReason>>,
  ) {
    super("transport_precondition_failed", false);
    this.observation = observation;
    this.reason = reason;
  }
}

export class PublicationLeaseExpiredError extends PublicationTransportError {
  constructor() {
    super("publication_lease_expired", false);
  }
}

class PublicationAuthorityUnavailableError extends PublicationTransportError {
  readonly causeCode: string;

  constructor(causeCode: string) {
    super("authority_unavailable", true);
    this.causeCode = causeCode;
  }
}

// GitHub returns 403 for rate limits too, and 401 for an expired installation token: only a response
// that a retry cannot fix is terminal.
const deterministicObservationStatuses: ReadonlySet<number> = new Set([404, 410, 422]);

// The failure class comes from structured error fields (code, status), not from error.name.
export function observationFailure(error: unknown): {
  readonly cause: string | null;
  readonly terminal: boolean;
} {
  if (error instanceof PublicationTransportError) {
    return { cause: error.code, terminal: !error.retryable };
  }
  const status =
    typeof error === "object" && error !== null
      ? (error as Record<string, unknown>).status
      : undefined;
  if (typeof status !== "number" || !Number.isSafeInteger(status)) {
    return { cause: null, terminal: false };
  }
  return {
    cause: `github_http_${String(status)}`,
    terminal: deterministicObservationStatuses.has(status),
  };
}

class PublicationObservationError extends PublicationTransportError {
  constructor(cause: string) {
    super(cause, false);
  }
}

export interface PublicationObservationFailure {
  readonly eventId: string;
  readonly runId: string;
  readonly kind: ClaimedPublicationOutbox["kind"];
  readonly errorCode: string;
  readonly outcome: "retry" | "degraded" | "failed";
}

function authorityFailureCode(cause: string | null): string {
  return cause === null ? "authority_unavailable" : `authority_unavailable:${cause}`;
}

interface PublicationWorkerOptions {
  readonly leaseOwner: string;
  readonly leaseDurationMs: number;
  readonly retryBackoffMs?: number;
  readonly workflow?: "pull_request_review" | "issue_triage";
  readonly runId?: string;
  readonly now?: () => number;
  readonly onObservationFailure?: (failure: PublicationObservationFailure) => void;
}

function staleReason(
  claim: ClaimedPublicationOutbox,
  observation: PublicationAuthorityObservation,
  checkDiscussion = true,
):
  | "stale_head"
  | "stale_base"
  | "stale_policy"
  | "stale_revision"
  | "stale_discussion"
  | "target_ineligible"
  | null {
  if (!observation.targetEligible) return "target_ineligible";
  if (
    claim.kind === "issue_comment"
      ? observation.headSha !== null || claim.headSha !== claim.baseSha
      : observation.headSha !== claim.headSha
  )
    return "stale_head";
  // The Issue base is provenance of the analysis, not authority for the comment.
  if (
    claim.kind !== "issue_comment" &&
    (observation.baseSha !== claim.baseSha || observation.mergeBaseSha !== claim.mergeBaseSha)
  ) {
    return "stale_base";
  }
  if (
    observation.installationId !== claim.installationId ||
    observation.repositoryId !== claim.repositoryId ||
    observation.subjectNumber !== claim.subjectNumber ||
    observation.policyHash !== claim.policyHash ||
    observation.configurationHash !== claim.configurationHash
  ) {
    return "stale_policy";
  }
  if (
    claim.targetRevisionDigest !== null &&
    observation.targetRevisionDigest !== claim.targetRevisionDigest
  ) {
    return "stale_revision";
  }
  if (checkDiscussion && observation.discussionFresh === false) return "stale_discussion";
  return null;
}

export function assertPublicationAcknowledgementAllowed(
  claim: ClaimedPublicationOutbox,
  observation: PublicationAuthorityObservation,
  leaseIsValid: () => boolean,
): void {
  if (!leaseIsValid()) throw new PublicationLeaseExpiredError();
  const stale = staleReason(claim, observation, false);
  if (stale !== null) throw new PublicationPreconditionError(observation, stale);
}

export function assertPublicationMutationAllowed(
  claim: ClaimedPublicationOutbox,
  observation: PublicationAuthorityObservation,
  leaseIsValid: () => boolean,
): void {
  if (!leaseIsValid()) throw new PublicationLeaseExpiredError();
  const stale = staleReason(claim, observation);
  if (stale !== null) throw new PublicationPreconditionError(observation, stale);
}

export class TrustedPublicationWorker {
  readonly #repository: CoordinatorRepository;
  readonly #authority: PublicationAuthority;
  readonly #transport: GitHubPublicationTransport;
  readonly #options: PublicationWorkerOptions;
  readonly #now: () => number;
  #reservedClaim: ClaimedPublicationOutbox | null = null;
  /** Why the queue stalled: without it, the caller only sees "nothing to publish". */
  #lastStopReason: string | null = null;

  constructor(
    repository: CoordinatorRepository,
    authority: PublicationAuthority,
    transport: GitHubPublicationTransport,
    options: PublicationWorkerOptions,
  ) {
    if (
      options.leaseOwner.length === 0 ||
      !Number.isSafeInteger(options.leaseDurationMs) ||
      options.leaseDurationMs <= 0 ||
      (options.retryBackoffMs !== undefined &&
        (!Number.isSafeInteger(options.retryBackoffMs) || options.retryBackoffMs < 0))
    ) {
      throw new Error("publication worker options are invalid");
    }
    this.#repository = repository;
    this.#authority = authority;
    this.#transport = transport;
    this.#options = {
      leaseOwner: options.leaseOwner,
      leaseDurationMs: options.leaseDurationMs,
      ...(options.retryBackoffMs === undefined ? {} : { retryBackoffMs: options.retryBackoffMs }),
      ...(options.workflow === undefined ? {} : { workflow: options.workflow }),
      ...(options.runId === undefined ? {} : { runId: options.runId }),
      ...(options.onObservationFailure === undefined
        ? {}
        : { onObservationFailure: options.onObservationFailure }),
    };
    this.#now = options.now ?? Date.now;
  }

  async publishNext(atMs: number): Promise<boolean> {
    const claimAtMs = Math.max(atMs, this.#now());
    const now = (): number => Math.max(claimAtMs, this.#now());
    const reservedClaim = this.#reservedClaim;
    this.#reservedClaim = null;
    const usesReservation = reservedClaim !== null && reservedClaim.leaseExpiresAtMs > claimAtMs;
    let claim = usesReservation
      ? reservedClaim
      : this.#repository.claimPublicationOutbox({
          leaseOwner: this.#options.leaseOwner,
          leaseExpiresAtMs: claimAtMs + this.#options.leaseDurationMs,
          atMs: claimAtMs,
          ...(this.#options.workflow === undefined ? {} : { workflow: this.#options.workflow }),
          ...(this.#options.runId === undefined ? {} : { runId: this.#options.runId }),
        });
    // An empty queue does not clear the reason: it is exactly what explains why there is nothing to publish.
    if (claim === null) return false;
    if (usesReservation && !claim.recoveryOnly) {
      claim = this.#repository.beginPublicationOutboxAttempt({
        outboxId: claim.outboxId,
        leaseOwner: this.#options.leaseOwner,
        leaseToken: claim.leaseToken,
        expectedAttemptCount: claim.attemptCount,
        atMs: claimAtMs,
      });
    }
    this.#lastStopReason = null;
    let observation: PublicationAuthorityObservation;
    try {
      observation = await this.#authority.observe(claim);
    } catch (error) {
      const failure = observationFailure(error);
      if (
        failure.terminal &&
        failure.cause !== null &&
        claim.activeSibling === null &&
        !claim.recoveryOnly
      ) {
        this.#lastStopReason = failure.cause;
        const failedAtMs = now();
        if (failedAtMs >= claim.leaseExpiresAtMs) return true;
        this.#repository.failPublicationOutbox({
          outboxId: claim.outboxId,
          leaseOwner: this.#options.leaseOwner,
          leaseToken: claim.leaseToken,
          eventId: `${claim.outboxId}:failed:${String(claim.attemptCount)}`,
          errorCode: failure.cause,
          observation: null,
          compensatedSiblingPublicationId: null,
          atMs: failedAtMs,
        });
        this.#reportObservationFailure(claim, failure.cause, "failed");
        return true;
      }
      this.#handleAuthorityUnavailable(
        claim,
        now,
        !claim.recoveryOnly,
        authorityFailureCode(failure.cause),
      );
      return true;
    }
    const stale = staleReason(claim, observation);
    // A changed argument cannot erase an exact Review already created before acknowledgement.
    if (!claim.recoveryOnly && stale !== null && stale !== "stale_discussion") {
      this.#lastStopReason = stale;
      const rejectedAtMs = now();
      if (rejectedAtMs >= claim.leaseExpiresAtMs) return true;
      this.#repository.rejectPublicationOutbox({
        outboxId: claim.outboxId,
        leaseOwner: this.#options.leaseOwner,
        leaseToken: claim.leaseToken,
        eventId: `${claim.outboxId}:rejected:${String(claim.attemptCount)}`,
        reasonCode: stale,
        observation,
        atMs: rejectedAtMs,
      });
      return true;
    }
    if (now() >= claim.leaseExpiresAtMs) return true;
    try {
      const result = claim.recoveryOnly
        ? this.#transport.recover === undefined
          ? await Promise.reject(new PublicationTransportError("recovery_unsupported", false))
          : await this.#transport.recover(
              claim,
              () => this.#observeLive(claim),
              () => now() < claim.leaseExpiresAtMs,
            )
        : await this.#transport.execute(
            claim,
            () => this.#observeLive(claim),
            () => now() < claim.leaseExpiresAtMs,
          );
      const completedAtMs = now();
      if (completedAtMs >= claim.leaseExpiresAtMs) return true;
      this.#reservedClaim = this.#repository.completePublicationOutbox({
        outboxId: claim.outboxId,
        leaseOwner: this.#options.leaseOwner,
        leaseToken: claim.leaseToken,
        remoteArtifactId: result.remoteArtifactId,
        ...(result.inlineArtifacts === undefined
          ? {}
          : { inlineArtifacts: result.inlineArtifacts }),
        completionEventId: `${claim.outboxId}:completed:${String(claim.attemptCount)}`,
        observation: result.observation,
        recoveryOnly: claim.recoveryOnly,
        ...(claim.kind === "review"
          ? { siblingLeaseExpiresAtMs: completedAtMs + this.#options.leaseDurationMs }
          : {}),
        atMs: completedAtMs,
      });
      if (
        this.#reservedClaim === null &&
        this.#repository.getRunState(claim.runId)?.state === "publishing"
      ) {
        this.#lastStopReason = "publication_deferred";
      }
    } catch (error) {
      if (error instanceof PublicationLeaseExpiredError) return true;
      if (error instanceof PublicationAuthorityUnavailableError) {
        this.#handleAuthorityUnavailable(claim, now, !claim.recoveryOnly, error.causeCode);
        return true;
      }
      if (error instanceof PublicationPreconditionError) {
        this.#lastStopReason = error.reason;
        const rejectedAtMs = now();
        if (rejectedAtMs >= claim.leaseExpiresAtMs) return true;
        this.#repository.rejectPublicationOutbox({
          outboxId: claim.outboxId,
          leaseOwner: this.#options.leaseOwner,
          leaseToken: claim.leaseToken,
          eventId: `${claim.outboxId}:transport-rejected:${String(claim.attemptCount)}`,
          reasonCode: error.reason,
          observation: error.observation,
          atMs: rejectedAtMs,
        });
        return true;
      }
      const transportError =
        error instanceof PublicationTransportError
          ? error
          : new PublicationTransportError("transport_failed", true);
      const failedAtMs = now();
      if (failedAtMs >= claim.leaseExpiresAtMs) return true;
      if (transportError.retryable && claim.attemptCount < claim.maxAttempts) {
        this.#repository.retryPublicationOutbox({
          outboxId: claim.outboxId,
          leaseOwner: this.#options.leaseOwner,
          leaseToken: claim.leaseToken,
          errorCode: transportError.code,
          releaseUnmutatedAttempt: false,
          availableAtMs: failedAtMs + this.#retryBackoffMs(claim),
          atMs: failedAtMs,
        });
        this.#lastStopReason = "publication_retry_scheduled";
      } else {
        let terminalObservation = observation;
        if (claim.activeSibling !== null) {
          try {
            if (this.#transport.compensate === undefined) {
              throw new PublicationTransportError("compensation_unsupported", true);
            }
            terminalObservation = await this.#transport.compensate(
              claim,
              claim.activeSibling,
              () => this.#observeLive(claim),
              () => now() < claim.leaseExpiresAtMs,
            );
          } catch (compensationError) {
            if (compensationError instanceof PublicationLeaseExpiredError) return true;
            if (compensationError instanceof PublicationAuthorityUnavailableError) {
              this.#handleAuthorityUnavailable(claim, now, false, compensationError.causeCode);
              return true;
            }
            const compensationFailedAtMs = now();
            if (compensationFailedAtMs >= claim.leaseExpiresAtMs) return true;
            const code =
              compensationError instanceof PublicationTransportError
                ? compensationError.code
                : "compensation_failed";
            this.#repository.retryPublicationOutbox({
              outboxId: claim.outboxId,
              leaseOwner: this.#options.leaseOwner,
              leaseToken: claim.leaseToken,
              errorCode: code,
              releaseUnmutatedAttempt: false,
              availableAtMs: compensationFailedAtMs + this.#retryBackoffMs(claim),
              atMs: compensationFailedAtMs,
            });
            return true;
          }
        }
        const terminalAtMs = now();
        if (terminalAtMs >= claim.leaseExpiresAtMs) return true;
        this.#repository.failPublicationOutbox({
          outboxId: claim.outboxId,
          leaseOwner: this.#options.leaseOwner,
          leaseToken: claim.leaseToken,
          eventId: `${claim.outboxId}:failed:${String(claim.attemptCount)}`,
          errorCode: transportError.code,
          observation: terminalObservation,
          recoveryOnly: claim.recoveryOnly,
          compensatedSiblingPublicationId: claim.activeSibling?.publicationId ?? null,
          atMs: terminalAtMs,
        });
        if (transportError instanceof PublicationObservationError) {
          this.#reportObservationFailure(claim, transportError.code, "failed");
        }
      }
    }
    return true;
  }

  async #observeLive(claim: ClaimedPublicationOutbox): Promise<PublicationAuthorityObservation> {
    try {
      return await this.#authority.observe(claim);
    } catch (error) {
      const failure = observationFailure(error);
      if (failure.terminal && failure.cause !== null) {
        throw new PublicationObservationError(failure.cause);
      }
      throw new PublicationAuthorityUnavailableError(authorityFailureCode(failure.cause));
    }
  }

  get lastStopReason(): string | null {
    return this.#lastStopReason;
  }

  #retryBackoffMs(claim: ClaimedPublicationOutbox): number {
    return this.#options.retryBackoffMs === undefined
      ? claim.maxRetryBackoffMs
      : Math.min(this.#options.retryBackoffMs, claim.maxRetryBackoffMs);
  }

  #degrade(claim: ClaimedPublicationOutbox, errorCode: string, atMs: number): void {
    this.#repository.degradePublicationAuthorityUnavailable({
      outboxId: claim.outboxId,
      leaseOwner: this.#options.leaseOwner,
      leaseToken: claim.leaseToken,
      eventId: `${claim.outboxId}:authority-unavailable:${String(claim.authorityFailureCount + 1)}`,
      errorCode,
      atMs,
    });
  }

  #handleAuthorityUnavailable(
    claim: ClaimedPublicationOutbox,
    now: () => number,
    releaseUnmutatedAttempt: boolean,
    errorCode: string,
  ): void {
    this.#lastStopReason = "authority_unavailable";
    const failedAtMs = now();
    if (failedAtMs >= claim.leaseExpiresAtMs) return;
    if (
      claim.activeSibling === null &&
      !claim.recoveryOnly &&
      claim.authorityFailureCount + 1 >= claim.maxAttempts
    ) {
      this.#degrade(claim, errorCode, failedAtMs);
      this.#reportObservationFailure(claim, errorCode, "degraded");
      return;
    }
    this.#repository.retryPublicationOutbox({
      outboxId: claim.outboxId,
      leaseOwner: this.#options.leaseOwner,
      leaseToken: claim.leaseToken,
      errorCode,
      releaseUnmutatedAttempt,
      availableAtMs: failedAtMs + this.#retryBackoffMs(claim),
      atMs: failedAtMs,
    });
    this.#reportObservationFailure(claim, errorCode, "retry");
  }

  #reportObservationFailure(
    claim: ClaimedPublicationOutbox,
    errorCode: string,
    outcome: PublicationObservationFailure["outcome"],
  ): void {
    this.#options.onObservationFailure?.({
      eventId: `${claim.outboxId}:observe-failed:${String(claim.attemptCount)}:${String(claim.authorityFailureCount)}`,
      runId: claim.runId,
      kind: claim.kind,
      errorCode,
      outcome,
    });
  }
}
