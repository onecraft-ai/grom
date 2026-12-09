import {
  type EngineEffort,
  EngineExecutionError,
  type EngineAdapter,
  type EngineAdapterResult,
  engineProvider,
  type HostedEngineRequest,
} from "./engines/contract.js";
import type { CoordinatorRepository, JsonObject } from "./storage/repository.js";
import { randomUUID } from "node:crypto";

export interface UnreadableQuotaPolicy {
  readonly windowMs: number;
  readonly instanceWindowMs?: number;
  readonly repositoryLimit: number | "unlimited";
  readonly instanceLimit: number | "unlimited";
}

export function isValidQuotaLimit(value: number | "unlimited"): boolean {
  return value === "unlimited" || (Number.isSafeInteger(value) && value >= 1);
}

export function narrowQuotaLimit(
  repositoryLimit: number | "unlimited",
  instanceLimit: number | "unlimited",
): number | "unlimited" {
  if (instanceLimit === "unlimited") return repositoryLimit;
  if (repositoryLimit === "unlimited") return instanceLimit;
  return Math.min(repositoryLimit, instanceLimit);
}

interface QuotaObservationEvent {
  readonly runId: string;
  readonly invocationId: string;
  readonly repositoryId: string;
  readonly workflow: HostedEngineRequest["workflow"];
  readonly visibility: "readable" | "unreadable" | "not_applicable";
  readonly usedPercent: number | null;
  readonly limitReached: boolean | null;
  readonly reasonCode: string | null;
}

interface TerminalUsageEvent {
  readonly runId: string;
  readonly invocationId: string;
  readonly repositoryId: string;
  readonly workflow: HostedEngineRequest["workflow"];
  readonly provider: "codex" | "claude";
  readonly model: string;
  readonly effort: EngineEffort;
  readonly fallback: boolean;
  readonly usage: EngineAdapterResult["usage"];
}

export const defaultUnreadableQuotaPolicy: UnreadableQuotaPolicy = Object.freeze({
  windowMs: 24 * 60 * 60_000,
  repositoryLimit: 12,
  instanceLimit: 12,
});

export class QuotaAwareEngine implements EngineAdapter<HostedEngineRequest> {
  readonly descriptor;
  readonly #delegate: EngineAdapter<HostedEngineRequest>;
  readonly #repository: CoordinatorRepository;
  readonly #policy: UnreadableQuotaPolicy;
  readonly #now: () => number;
  readonly #configurationPolicies = new Map<string, UnreadableQuotaPolicy>();
  readonly #onQuotaObservation: (result: QuotaObservationEvent) => void;
  readonly #onTerminalUsage: (result: TerminalUsageEvent) => void;

  constructor(options: {
    readonly delegate: EngineAdapter<HostedEngineRequest>;
    readonly repository: CoordinatorRepository;
    readonly policy?: UnreadableQuotaPolicy;
    readonly now?: () => number;
    readonly onQuotaObservation?: (result: QuotaObservationEvent) => void;
    readonly onTerminalUsage?: (result: TerminalUsageEvent) => void;
  }) {
    this.#delegate = options.delegate;
    this.descriptor = options.delegate.descriptor;
    this.#repository = options.repository;
    this.#policy = options.policy ?? defaultUnreadableQuotaPolicy;
    this.#now = options.now ?? Date.now;
    this.#onQuotaObservation = options.onQuotaObservation ?? (() => undefined);
    this.#onTerminalUsage = options.onTerminalUsage ?? (() => undefined);
  }

  registerConfigurationPolicy(configurationHash: string, policy: UnreadableQuotaPolicy): void {
    if (!/^sha256:[0-9a-f]{64}$/.test(configurationHash)) {
      throw new Error("quota configuration hash is invalid");
    }
    if (
      !Number.isSafeInteger(policy.windowMs) ||
      policy.windowMs < 1 ||
      (policy.instanceWindowMs !== undefined &&
        (!Number.isSafeInteger(policy.instanceWindowMs) || policy.instanceWindowMs < 1)) ||
      !isValidQuotaLimit(policy.repositoryLimit) ||
      !isValidQuotaLimit(policy.instanceLimit) ||
      (policy.instanceLimit !== "unlimited" &&
        (policy.repositoryLimit === "unlimited" || policy.instanceLimit < policy.repositoryLimit))
    ) {
      throw new Error("quota configuration policy is invalid");
    }
    this.#configurationPolicies.set(configurationHash, Object.freeze({ ...policy }));
  }

  async execute(request: HostedEngineRequest, signal: AbortSignal): Promise<EngineAdapterResult> {
    const reservedAtMs = this.#now();
    const provider =
      request.routingAssignment?.provider ?? engineProvider(this.descriptor.adapterId);
    const policy = this.#configurationPolicies.get(request.configurationHash) ?? this.#policy;
    let quotaVisibility: "readable" | "unreadable" | "not_applicable" =
      this.descriptor.quotaVisibility;
    let readableQuota = false;
    let usedPercent: number | null = null;
    let resetsAtMs: number | null = null;
    let limitReached: boolean | null = null;
    let reasonCode: string | null = null;
    let startupFailure: EngineExecutionError | null = null;
    if (this.#delegate.observeQuota !== undefined) {
      let observation:
        | Awaited<ReturnType<NonNullable<EngineAdapter<HostedEngineRequest>["observeQuota"]>>>
        | undefined;
      try {
        observation = await this.#delegate.observeQuota(request, signal);
      } catch (error) {
        if (signal.aborted) throw error;
        quotaVisibility = "unreadable";
        reasonCode =
          error instanceof EngineExecutionError ? error.code : "quota_observation_failed";
        if (error instanceof EngineExecutionError && error.code === "provider_unavailable") {
          startupFailure = new EngineExecutionError(
            error.message,
            error.code,
            error.retryAfterMs,
            error.operatorDiagnostic,
            {
              weightedTokens: 0,
              toolCalls: 0,
              costMicrounits: 0,
              cacheWriteInputTokens: 0,
            },
          );
        }
      }
      if (observation !== undefined) {
        readableQuota = true;
        quotaVisibility = observation.visibility;
        usedPercent = observation.usedPercent;
        resetsAtMs = observation.resetsAtMs;
        limitReached = observation.limitReached;
        if (observation.limitReached) {
          reasonCode = "provider_quota_exhausted";
          startupFailure = new EngineExecutionError(
            reasonCode,
            "rate_limited",
            observation.resetsAtMs,
            `used_percent=${String(observation.usedPercent)}`,
            {
              weightedTokens: 0,
              toolCalls: 0,
              costMicrounits: 0,
              cacheWriteInputTokens: 0,
            },
          );
        }
      }
    }
    this.#repository.recordQuotaObservation({
      id: `quota:${randomUUID()}`,
      invocationId: request.invocationId,
      runId: request.runId,
      installationId: request.installationId,
      repositoryId: request.repository.id,
      workflow: request.workflow,
      provider,
      phase: "before",
      visibility: quotaVisibility,
      usedPercent,
      resetsAtMs,
      limitReached,
      reasonCode,
      observedAtMs: reservedAtMs,
    });
    this.#onQuotaObservation({
      runId: request.runId,
      invocationId: request.invocationId,
      repositoryId: request.repository.id,
      workflow: request.workflow,
      visibility: quotaVisibility,
      usedPercent,
      limitReached,
      reasonCode,
    });
    const reviewArtifacts =
      request.workflow === "pull_request_review" ? request.snapshot?.reviewArtifacts : undefined;
    const reservation = this.#repository.reserveModelInvocation({
      id: request.invocationId,
      runId: request.runId,
      attemptId: request.attemptId,
      installationId: request.installationId,
      repositoryId: request.repository.id,
      workflow: request.workflow,
      outputContractVersion: request.outputContractVersion,
      subjectType: request.workflow === "pull_request_review" ? "pull_request" : "issue",
      subjectNumber:
        request.workflow === "pull_request_review"
          ? request.pullRequestNumber
          : request.issueNumber,
      configurationHash: request.configurationHash,
      routingMode: request.routingAssignment?.mode ?? "fixed",
      ...(request.routingAssignment?.weights === undefined
        ? {}
        : { routingWeights: request.routingAssignment.weights }),
      provider,
      model: request.routingAssignment?.model ?? this.descriptor.model,
      effort: request.routingAssignment?.effort ?? "xhigh",
      invocationRole: request.routingAssignment?.role ?? "primary",
      ...(request.routingAssignment?.primaryInvocationId === undefined
        ? {}
        : { primaryInvocationId: request.routingAssignment.primaryInvocationId }),
      ...(request.routingAssignment?.fallbackReason === undefined
        ? {}
        : { fallbackReason: request.routingAssignment.fallbackReason }),
      promptChars: request.prompt?.content.length ?? 0,
      ...(request.workflow !== "pull_request_review" || reviewArtifacts === undefined
        ? {}
        : {
            reviewInput: {
              version: "review-analysis-input.v1" as const,
              contextManifest: request.contextManifest,
              contextManifestDigest: request.contextManifestDigest,
              inventory: reviewArtifacts.inventory.map((file) => ({ ...file })),
              inventoryDigest: reviewArtifacts.inventoryDigest,
              changedCount: reviewArtifacts.inventory.length,
              diffDigest: reviewArtifacts.digest,
              requestPromptDigest: request.prompt.digest,
            },
          }),
      quotaVisibility,
      windowMs: policy.windowMs,
      instanceWindowMs: policy.instanceWindowMs ?? policy.windowMs,
      repositoryLimit: readableQuota ? Number.MAX_SAFE_INTEGER : policy.repositoryLimit,
      instanceLimit: readableQuota ? Number.MAX_SAFE_INTEGER : policy.instanceLimit,
      executionStartedAtMs: startupFailure === null ? reservedAtMs : null,
      atMs: reservedAtMs,
    });
    if (!reservation.admitted) {
      const retryWindowMs =
        reservation.reason === "instance_quota_exhausted"
          ? (policy.instanceWindowMs ?? policy.windowMs)
          : policy.windowMs;
      throw new EngineExecutionError(
        reservation.reason,
        "budget_exhausted",
        reservedAtMs + retryWindowMs,
        reservation.reason,
      );
    }
    if (startupFailure !== null) {
      this.#repository.failModelInvocation({
        id: request.invocationId,
        failureCode: startupFailure.code,
        cancelled: false,
        usage: { weightedTokens: 0, toolCalls: 0, costMicrounits: 0 },
        atMs: this.#now(),
      });
      throw startupFailure;
    }
    let result: EngineAdapterResult;
    try {
      try {
        this.#repository.assertDurableInferenceState({
          runId: request.runId,
          invocationId: request.invocationId,
        });
      } catch {
        // We write this text ourselves: any error can land in this catch, and a foreign message does not belong here.
        throw new EngineExecutionError(
          "durable inference state is not visible before execution",
          "process_failed",
          null,
          `durable inference state is not visible run=${request.runId} invocation=${request.invocationId}`,
        );
      }
      result = await this.#delegate.execute(request, signal);
    } catch (error) {
      this.#repository.failModelInvocation({
        id: request.invocationId,
        failureCode: error instanceof EngineExecutionError ? error.code : "engine_failed",
        cancelled: signal.aborted,
        ...(error instanceof EngineExecutionError && error.measuredUsage !== null
          ? { usage: { ...error.measuredUsage } }
          : {}),
        atMs: this.#now(),
      });
      throw error;
    }
    this.#repository.completeModelInvocation({
      id: request.invocationId,
      usage: { ...result.usage },
      responseDigest: result.responseDigest,
      ...(result.toolTraceDigest === undefined ? {} : { toolTraceDigest: result.toolTraceDigest }),
      ...(result.toolTrace === undefined ? {} : { toolTrace: result.toolTrace }),
      ...(result.analysisCondition === undefined
        ? {}
        : { analysisCondition: result.analysisCondition }),
      ...(result.providerPromptDigest === undefined
        ? {}
        : { providerPromptDigest: result.providerPromptDigest }),
      ...(request.workflow === "issue_triage"
        ? { acceptedOutput: result.rawOutput as JsonObject }
        : {}),
      atMs: this.#now(),
    });
    if (this.#delegate.observeQuota !== undefined) {
      const observedAtMs = this.#now();
      try {
        const observation = await this.#delegate.observeQuota(request, signal);
        this.#repository.recordQuotaObservation({
          id: `quota:${randomUUID()}`,
          invocationId: request.invocationId,
          runId: request.runId,
          installationId: request.installationId,
          repositoryId: request.repository.id,
          workflow: request.workflow,
          provider,
          phase: "after",
          visibility: observation.visibility,
          usedPercent: observation.usedPercent,
          resetsAtMs: observation.resetsAtMs,
          limitReached: observation.limitReached,
          reasonCode: null,
          observedAtMs,
        });
      } catch {
        this.#repository.recordQuotaObservation({
          id: `quota:${randomUUID()}`,
          invocationId: request.invocationId,
          runId: request.runId,
          installationId: request.installationId,
          repositoryId: request.repository.id,
          workflow: request.workflow,
          provider,
          phase: "after",
          visibility: "unreadable",
          usedPercent: null,
          resetsAtMs: null,
          limitReached: null,
          reasonCode: "quota_observation_failed",
          observedAtMs,
        });
      }
    }
    this.#onTerminalUsage({
      runId: request.runId,
      invocationId: request.invocationId,
      repositoryId: request.repository.id,
      workflow: request.workflow,
      provider,
      model: request.routingAssignment?.model ?? this.descriptor.model,
      effort: request.routingAssignment?.effort ?? "xhigh",
      fallback: request.routingAssignment?.role === "fallback",
      usage: result.usage,
    });
    return result;
  }
}

export function registerEngineQuotaPolicy(
  engine: EngineAdapter<HostedEngineRequest>,
  configurationHash: string,
  policy: UnreadableQuotaPolicy,
): void {
  const configurable = engine as EngineAdapter<HostedEngineRequest> & {
    registerConfigurationPolicy?: (
      configurationHash: string,
      policy: UnreadableQuotaPolicy,
    ) => void;
  };
  configurable.registerConfigurationPolicy?.(configurationHash, policy);
}
