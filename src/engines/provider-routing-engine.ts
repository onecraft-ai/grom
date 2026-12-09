import { createHash } from "node:crypto";
import type { GromConfig } from "../grom-config.js";
import type { UnreadableQuotaPolicy } from "../quota-aware-engine.js";
import { QuotaAwareEngine } from "../quota-aware-engine.js";
import {
  EngineExecutionError,
  type EngineAdapter,
  type EngineAdapterResult,
  type EngineDescriptor,
  type EngineRequest,
  type HostedEngineRequest,
  type EngineWorkflow,
  engineAdapterProtocolVersion,
  executeEngine,
  isZeroMeasuredUsage,
  issueSpecificationSchemaId,
  reviewSchemaId,
  triageSchemaId,
} from "./contract.js";

type EngineProvider = "codex" | "claude";
type EngineProfile = "triage" | "specification" | "review";

export interface RunFallbackClaim {
  readonly runId: string;
  readonly provider: EngineProvider;
  readonly atMs: number;
}

export interface ProviderAssignment {
  readonly runId: string;
  readonly invocationId: string;
  readonly configurationHash: string;
  readonly provider: EngineProvider;
  readonly model: string;
  readonly effort: "medium" | "high" | "xhigh";
  readonly fallback: boolean;
  readonly fallbackReason?: "rate_limited" | "transient_capacity" | "provider_unavailable";
}

interface ProviderAssignmentRequest {
  readonly installationId: string;
  readonly repositoryId: string;
  readonly workflow: EngineWorkflow;
  readonly subjectType: "issue" | "pull_request";
  readonly subjectNumber: number;
  readonly routingMode: "fixed" | "weighted";
  readonly proposedProvider: EngineProvider;
  readonly configurationHash: string;
  readonly routingWeights: { readonly codex: number; readonly claude: number };
  readonly rebindWhenUnavailable: boolean;
  readonly eligibleProviders: readonly EngineProvider[];
  readonly atMs: number;
}

type ProviderFactory = (
  model: string,
  effort: "medium" | "high" | "xhigh",
) => EngineAdapter<EngineRequest>;

function profileFor(workflow: HostedEngineRequest["workflow"]): EngineProfile {
  switch (workflow) {
    case "issue_triage":
      return "triage";
    case "issue_specification":
      return "specification";
    case "pull_request_review":
      return "review";
  }
}

function providerModel(
  policy: GromConfig["engine"],
  provider: EngineProvider,
  profile: EngineProfile,
): string {
  if (provider === "codex") return policy.providers.codex.models[profile];
  return policy.providers.claude.models[profile];
}

function providerEffort(
  policy: GromConfig["engine"],
  provider: EngineProvider,
  profile: EngineProfile,
): "medium" | "high" | "xhigh" {
  if (provider === "codex") return policy.providers.codex.effort[profile];
  return policy.providers.claude.effort[profile];
}

function fallbackProvider(policy: GromConfig["engine"], primary: EngineProvider): EngineProvider {
  if (policy.routing.mode === "weighted") return primary === "codex" ? "claude" : "codex";
  return policy.fallback.provider;
}

function subjectNumber(request: HostedEngineRequest): number {
  return request.workflow === "pull_request_review"
    ? request.pullRequestNumber
    : request.issueNumber;
}

function eligibleProviders(policy: GromConfig["engine"]): readonly EngineProvider[] {
  if (policy.routing.mode === "fixed") return [policy.routing.provider];
  return (["codex", "claude"] as const).filter(
    (provider) => policy.providers[provider].enabled && policy.routing.weights[provider] > 0,
  );
}

function weightedProvider(
  request: HostedEngineRequest,
  policy: GromConfig["engine"],
): EngineProvider {
  if (policy.routing.mode === "fixed") return policy.routing.provider;
  const candidates = eligibleProviders(policy);
  const total = candidates.reduce((sum, provider) => sum + policy.routing.weights[provider], 0);
  if (total < 1) {
    throw new EngineExecutionError(
      "routing policy has no enabled provider weight",
      "unsupported_contract",
    );
  }
  const digest = createHash("sha256")
    .update(request.repository.id)
    .update("\0")
    .update(request.workflow)
    .update("\0")
    .update(request.workflow === "pull_request_review" ? "pull_request" : "issue")
    .update("\0")
    .update(String(subjectNumber(request)))
    .digest();
  let slot = digest.readUInt32BE(0) % total;
  for (const provider of candidates) {
    const weight = policy.routing.weights[provider];
    if (slot < weight) return provider;
    slot -= weight;
  }
  return candidates[candidates.length - 1] ?? policy.routing.provider;
}

function delegatedRequest(
  request: EngineRequest,
  adapter: EngineAdapter<EngineRequest>,
  assignment: {
    readonly mode: "fixed" | "weighted";
    readonly provider: EngineProvider;
    readonly effort: "medium" | "high" | "xhigh";
    readonly weights: { readonly codex: number; readonly claude: number };
    readonly fallbackReason?: "rate_limited" | "transient_capacity" | "provider_unavailable";
  },
): EngineRequest {
  const fallback = assignment.fallbackReason !== undefined;
  return {
    ...structuredClone(request),
    ...(fallback
      ? {
          invocationId: `${request.invocationId}:fallback:1`,
          attemptId: `${request.attemptId}:fallback:1`,
          idempotencyKey: `${request.idempotencyKey}:fallback:1`,
        }
      : {}),
    requestedEngine: {
      adapterId: adapter.descriptor.adapterId,
      model: adapter.descriptor.model,
      credentialMode: adapter.descriptor.credentialMode,
    },
    routingAssignment: {
      mode: assignment.mode,
      provider: assignment.provider,
      model: adapter.descriptor.model,
      effort: assignment.effort,
      weights: {
        codex: assignment.weights.codex,
        claude: assignment.weights.claude,
      },
      role: fallback ? "fallback" : "primary",
      ...(fallback
        ? {
            primaryInvocationId: request.invocationId,
            fallbackReason: assignment.fallbackReason,
          }
        : {}),
    },
  } as EngineRequest;
}

export class ProviderRoutingEngine implements EngineAdapter<EngineRequest> {
  readonly descriptor: EngineDescriptor = Object.freeze({
    protocolVersion: engineAdapterProtocolVersion,
    adapterId: "grom-provider-router",
    adapterVersion: "1.0.0",
    model: "policy-selected",
    credentialMode: "subscription",
    quotaVisibility: "unreadable",
    workflows: Object.freeze([
      "pull_request_review",
      "issue_triage",
      "issue_specification",
    ] as const),
    outputSchemaIds: Object.freeze([
      reviewSchemaId,
      triageSchemaId,
      issueSpecificationSchemaId,
    ] as const),
    requiredEnvironmentNames: Object.freeze([]),
    delegatedResultIdentity: true,
    reviewProtocol: "repo_tools_v1",
  });

  readonly #defaultPolicy: GromConfig["engine"];
  readonly #factories: Partial<Record<EngineProvider, ProviderFactory>>;
  readonly #policies = new Map<string, GromConfig["engine"]>();
  readonly #quotaPolicies = new Map<string, UnreadableQuotaPolicy>();
  readonly #adapters = new Map<string, EngineAdapter<EngineRequest>>();
  readonly #onAssignment: (assignment: ProviderAssignment) => void;
  readonly #resolveAssignment: (request: ProviderAssignmentRequest) => EngineProvider;
  readonly #claimFallback: (claim: RunFallbackClaim) => boolean;
  readonly #now: () => number;

  constructor(options: {
    readonly defaultPolicy: GromConfig["engine"];
    readonly factories: Partial<Record<EngineProvider, ProviderFactory>>;
    readonly onAssignment?: (assignment: ProviderAssignment) => void;
    readonly resolveAssignment?: (request: ProviderAssignmentRequest) => EngineProvider;
    readonly claimFallback: (claim: RunFallbackClaim) => boolean;
    readonly now?: () => number;
  }) {
    this.#defaultPolicy = structuredClone(options.defaultPolicy);
    this.#factories = { ...options.factories };
    this.#onAssignment = options.onAssignment ?? (() => undefined);
    this.#resolveAssignment = options.resolveAssignment ?? ((request) => request.proposedProvider);
    this.#claimFallback = options.claimFallback;
    this.#now = options.now ?? Date.now;
  }

  registerRoutingPolicy(configurationHash: string, policy: GromConfig["engine"]): void {
    if (!/^sha256:[0-9a-f]{64}$/.test(configurationHash)) {
      throw new Error("routing configuration hash is invalid");
    }
    this.#policies.set(configurationHash, structuredClone(policy));
  }

  registerConfigurationPolicy(configurationHash: string, policy: UnreadableQuotaPolicy): void {
    this.#quotaPolicies.set(configurationHash, Object.freeze({ ...policy }));
    for (const adapter of this.#adapters.values()) {
      if (adapter instanceof QuotaAwareEngine) {
        adapter.registerConfigurationPolicy(configurationHash, policy);
      }
    }
  }

  resolveProvider(request: HostedEngineRequest): EngineProvider {
    const policy = this.#policies.get(request.configurationHash) ?? this.#defaultPolicy;
    const proposedProvider = weightedProvider(request, policy);
    // Disabled stickiness means the subject is never pinned: each admitted run is chosen by the
    // current weights, and a durable assignment is neither read nor created.
    if (!policy.routing.sticky.enabled) return proposedProvider;
    return this.#resolveAssignment({
      installationId: request.installationId,
      repositoryId: request.repository.id,
      workflow: request.workflow,
      subjectType: request.workflow === "pull_request_review" ? "pull_request" : "issue",
      subjectNumber: subjectNumber(request),
      routingMode: policy.routing.mode,
      proposedProvider,
      configurationHash: request.configurationHash,
      routingWeights: policy.routing.weights,
      rebindWhenUnavailable: policy.routing.sticky.rebindWhenUnavailable,
      eligibleProviders: eligibleProviders(policy),
      atMs: this.#now(),
    });
  }

  async execute(request: EngineRequest, signal: AbortSignal): Promise<EngineAdapterResult> {
    if (request.workflow === "plan_review")
      throw new EngineExecutionError(
        "plan review requires a local adapter",
        "unsupported_contract",
      );
    const policy = this.#policies.get(request.configurationHash) ?? this.#defaultPolicy;
    const routingMode = policy.routing.mode;
    const routingWeights = policy.routing.weights;
    const provider = this.resolveProvider(request);
    const profile = profileFor(request.workflow);
    this.#recordAssignment(request, provider, policy, false);
    try {
      const primary = this.#adapter(provider, profile, policy);
      return await executeEngine(
        primary,
        delegatedRequest(request, primary, {
          mode: routingMode,
          provider,
          effort: providerEffort(policy, provider, profile),
          weights: routingWeights,
        }),
        signal,
        this.#now,
      );
    } catch (error) {
      if (!(error instanceof EngineExecutionError)) throw error;
      const allowed = new Set(policy.fallback.on);
      if (
        !policy.fallback.enabled ||
        !allowed.has(
          error.code as "rate_limited" | "transient_capacity" | "provider_unavailable",
        ) ||
        !isZeroMeasuredUsage(error)
      ) {
        throw error;
      }
      const alternateProvider = fallbackProvider(policy, provider);
      if (!policy.providers[alternateProvider].enabled || alternateProvider === provider)
        throw error;
      if (signal.aborted) throw error;
      // There is one durable switch right per run: a sibling pass and a delivery reopened after
      // a restart fail with their own error instead of starting a second inference on another
      // provider.
      if (
        !this.#claimFallback({
          runId: request.runId,
          provider: alternateProvider,
          atMs: this.#now(),
        })
      ) {
        throw error;
      }
      try {
        const fallback = this.#adapter(alternateProvider, profile, policy);
        const assignedFallback: EngineAdapter<EngineRequest> = {
          descriptor: fallback.descriptor,
          execute: async (fallbackRequest, fallbackSignal) => {
            this.#recordAssignment(
              request,
              alternateProvider,
              policy,
              true,
              error.code as "rate_limited" | "transient_capacity" | "provider_unavailable",
            );
            return await fallback.execute(fallbackRequest, fallbackSignal);
          },
        };
        return await executeEngine(
          assignedFallback,
          delegatedRequest(request, fallback, {
            mode: routingMode,
            provider: alternateProvider,
            effort: providerEffort(policy, alternateProvider, profile),
            weights: routingWeights,
            fallbackReason: error.code as
              | "rate_limited"
              | "transient_capacity"
              | "provider_unavailable",
          }),
          signal,
          this.#now,
        );
      } catch (fallbackError) {
        if (!(fallbackError instanceof EngineExecutionError)) throw fallbackError;
        throw new EngineExecutionError(
          fallbackError.message,
          fallbackError.code,
          fallbackError.retryAfterMs,
          `fallback=${fallbackError.operatorDiagnostic ?? fallbackError.message}; ` +
            `primary=${error.operatorDiagnostic ?? error.message}`,
          fallbackError.measuredUsage,
          false,
          error,
        );
      }
    }
  }

  #adapter(
    provider: EngineProvider,
    profile: EngineProfile,
    policy: GromConfig["engine"],
  ): EngineAdapter<EngineRequest> {
    if (!policy.providers[provider].enabled) {
      throw new EngineExecutionError("selected provider is disabled", "unsupported_contract");
    }
    const model = providerModel(policy, provider, profile);
    const effort = providerEffort(policy, provider, profile);
    const key = `${provider}\0${model}\0${effort}`;
    const cached = this.#adapters.get(key);
    if (cached !== undefined) return cached;
    const factory = this.#factories[provider];
    if (factory === undefined) {
      throw new EngineExecutionError(
        "selected provider is unavailable",
        "provider_unavailable",
        null,
        null,
        {
          weightedTokens: 0,
          toolCalls: 0,
          costMicrounits: 0,
          cacheWriteInputTokens: 0,
        },
      );
    }
    const adapter = factory(model, effort);
    if (profile === "review" && adapter.descriptor.reviewProtocol !== "repo_tools_v1") {
      throw new EngineExecutionError(
        "selected provider lacks the repo_tools_v1 review protocol",
        "unsupported_contract",
      );
    }
    for (const [configurationHash, quotaPolicy] of this.#quotaPolicies) {
      if (adapter instanceof QuotaAwareEngine) {
        adapter.registerConfigurationPolicy(configurationHash, quotaPolicy);
      }
    }
    this.#adapters.set(key, adapter);
    return adapter;
  }

  #recordAssignment(
    request: HostedEngineRequest,
    provider: EngineProvider,
    policy: GromConfig["engine"],
    fallback: boolean,
    fallbackReason?: "rate_limited" | "transient_capacity" | "provider_unavailable",
  ): void {
    const profile = profileFor(request.workflow);
    this.#onAssignment({
      runId: request.runId,
      invocationId: fallback ? `${request.invocationId}:fallback:1` : request.invocationId,
      configurationHash: request.configurationHash,
      provider,
      model: providerModel(policy, provider, profile),
      effort: providerEffort(policy, provider, profile),
      fallback,
      ...(fallbackReason === undefined ? {} : { fallbackReason }),
    });
  }
}

export function registerEngineRoutingPolicy(
  engine: EngineAdapter<EngineRequest>,
  configurationHash: string,
  policy: GromConfig["engine"],
): void {
  if (engine instanceof ProviderRoutingEngine) {
    engine.registerRoutingPolicy(configurationHash, policy);
  }
}
