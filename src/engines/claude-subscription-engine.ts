import { type AnalysisContainerResources, runAnalysisContainer } from "../analysis-container.js";
import {
  type RepositoryToolBroker,
  type RepositoryToolBrokerOptions,
  repositoryDynamicTools,
} from "../repository-tool-broker.js";
import {
  type AgenticTurnDriver,
  issueAnalysisInstructions,
  issueSpecificationInstructions,
  planReviewInstructions,
  leadReviewInstructions,
  runAgenticReview,
} from "./agentic-review-runner.js";
import {
  type ClaudeCredentialMode,
  type ClaudeRuntimeMode,
  ClaudeTurnDriver,
  claudeProviderAccess,
} from "./claude-agent-turn.js";
import { type AnalysisContainerRunner, promptFor } from "./codex-subscription-engine.js";
import {
  type EngineEffort,
  type LocalReviewArtifact,
  billedInputTokens,
  digestJson,
  type EngineAdapter,
  type EngineAdapterResult,
  type EngineDescriptor,
  EngineExecutionError,
  type EngineRequest,
  engineAdapterProtocolVersion,
  issueSpecificationSchemaId,
  planReviewSchemaId,
  reviewSchemaId,
  triageSchemaId,
} from "./contract.js";
import {
  canonicalAgenticReviewTurnOutputSchema,
  canonicalIssueAnalysisOutputSchema,
  canonicalIssueSpecificationOutputSchema,
  extractPriorFindingFingerprints,
  planReviewTurnOutputSchema,
  withPriorFindingFingerprintEnum,
} from "./review-schemas.js";

interface ClaudeSubscriptionEngineOptions {
  readonly image: string;
  readonly computeImage?: string;
  readonly claudeHomePath?: string;
  readonly credential?: ClaudeCredentialMode;
  readonly runtime?: ClaudeRuntimeMode;
  readonly gatewayCaPath?: string;
  readonly model: string;
  readonly effort: EngineEffort;
  readonly forbiddenCredentialValues: readonly string[];
  readonly computeForbiddenCredentialValues?: readonly string[];
  readonly sandboxResources?: AnalysisContainerResources;
  readonly localOwnerPid?: number;
  readonly operatorArtifacts?: readonly LocalReviewArtifact[];
  readonly runner?: AnalysisContainerRunner;
  readonly turnDriver?: AgenticTurnDriver;
  readonly brokerFactory?: (options: RepositoryToolBrokerOptions) => RepositoryToolBroker;
  readonly onToolEvent?: Parameters<typeof runAgenticReview>[0]["onToolEvent"];
  readonly now?: () => number;
}

export async function observeClaudeSubscriptionAuth(options: {
  readonly image: string;
  readonly claudeHomePath?: string;
  readonly credential?: ClaudeCredentialMode;
  readonly runtime?: ClaudeRuntimeMode;
  readonly gatewayCaPath?: string;
  readonly snapshotPath: string;
  readonly forbiddenCredentialValues: readonly string[];
  readonly runner?: AnalysisContainerRunner;
}): Promise<{ readonly authenticated: true }> {
  const runner = options.runner ?? { run: runAnalysisContainer };
  // The mounted control plane and the mode the probe checks must name the same credential.
  const credential = options.credential ?? "api_key";
  const runtime = options.runtime ?? "agent_sdk";
  const access = claudeProviderAccess(
    credential,
    options.claudeHomePath,
    options.gatewayCaPath,
    runtime,
  );
  const result = await runner.run({
    image: options.image,
    snapshotPath: options.snapshotPath,
    command: [
      "node",
      runtime === "messages_api"
        ? "/opt/grom/dist/engines/claude-messages-auth-runner.js"
        : "/opt/grom/dist/engines/claude-auth-runner.js",
      credential,
    ],
    environmentSource: process.env,
    allowedEnvironmentNames: access.passthroughNames,
    forbiddenCredentialValues: options.forbiddenCredentialValues,
    timeoutMs: 10_000,
    maxOutputBytes: 4_096,
    providerControlPlane: access.controlPlane,
  });
  let output: unknown;
  try {
    output = JSON.parse(result.stdout);
  } catch {
    output = null;
  }
  if (
    result.outcome !== "completed" ||
    result.exitCode !== 0 ||
    output === null ||
    Array.isArray(output) ||
    typeof output !== "object" ||
    (output as Record<string, unknown>).authenticated !== true
  ) {
    throw new EngineExecutionError("Claude credential is unavailable", "provider_unavailable");
  }
  return { authenticated: true };
}

export class ClaudeSubscriptionEngine implements EngineAdapter<EngineRequest> {
  readonly descriptor: EngineDescriptor;
  readonly #reviewRunner: (
    request: EngineRequest,
    prompt: string,
    signal: AbortSignal,
  ) => Promise<Awaited<ReturnType<typeof runAgenticReview>>>;
  readonly #now: () => number;
  readonly #effort: EngineEffort;

  constructor(options: ClaudeSubscriptionEngineOptions) {
    const credential = options.credential ?? "api_key";
    const runtime = options.runtime ?? "agent_sdk";
    const access = claudeProviderAccess(
      credential,
      options.claudeHomePath,
      options.gatewayCaPath,
      runtime,
    );
    this.#now = options.now ?? Date.now;
    this.#effort = options.effort;
    this.descriptor = Object.freeze({
      protocolVersion: engineAdapterProtocolVersion,
      // The version names the provider package the runtime's container is built on.
      ...(runtime === "messages_api"
        ? { adapterId: "claude-messages", adapterVersion: "1.16.0" }
        : { adapterId: "claude-subscription", adapterVersion: "0.3.337" }),
      model: options.model,
      credentialMode: access.credentialMode,
      quotaVisibility: "unreadable",
      workflows: Object.freeze([
        "pull_request_review",
        "issue_triage",
        "issue_specification",
        "plan_review",
      ] as const),
      outputSchemaIds: Object.freeze([
        reviewSchemaId,
        triageSchemaId,
        issueSpecificationSchemaId,
        planReviewSchemaId,
      ] as const),
      requiredEnvironmentNames: Object.freeze(access.requiredEnvironmentNames),
      reviewProtocol: "repo_tools_v1",
    });
    this.#reviewRunner = async (request, prompt, signal) =>
      await runAgenticReview({
        request,
        prompt,
        signal,
        driver:
          options.turnDriver ??
          new ClaudeTurnDriver({
            providerImage: options.image,
            ...(options.claudeHomePath === undefined
              ? {}
              : { claudeHomePath: options.claudeHomePath }),
            credential,
            runtime,
            ...(options.gatewayCaPath === undefined
              ? {}
              : { gatewayCaPath: options.gatewayCaPath }),
            model: options.model,
            effort: options.effort,
            forbiddenCredentialValues: options.forbiddenCredentialValues,
            ...(options.sandboxResources === undefined
              ? {}
              : { sandboxResources: options.sandboxResources }),
            ...(options.localOwnerPid === undefined
              ? {}
              : { localOwnerPid: options.localOwnerPid }),
            ...(options.now === undefined ? {} : { now: options.now }),
          }),
        tools: repositoryDynamicTools,
        ...(options.operatorArtifacts === undefined
          ? {}
          : { operatorArtifacts: options.operatorArtifacts }),
        baseInstructions:
          request.workflow === "pull_request_review"
            ? leadReviewInstructions
            : request.workflow === "issue_triage"
              ? issueAnalysisInstructions
              : request.workflow === "plan_review"
                ? planReviewInstructions
                : issueSpecificationInstructions,
        outputSchema:
          request.workflow === "pull_request_review"
            ? // Messages uses non-strict StructuredOutput with local Ajv validation, so narrowing
              // here would mask coordinator `unknown_fingerprint` behind generic `invalid_output`.
              runtime === "messages_api"
              ? canonicalAgenticReviewTurnOutputSchema
              : withPriorFindingFingerprintEnum(
                  canonicalAgenticReviewTurnOutputSchema,
                  extractPriorFindingFingerprints(request.prompt.content),
                )
            : request.workflow === "issue_triage"
              ? canonicalIssueAnalysisOutputSchema
              : request.workflow === "plan_review"
                ? planReviewTurnOutputSchema
                : canonicalIssueSpecificationOutputSchema,
        computeImage: options.computeImage ?? options.image,
        // The control plane receives provider credentials by design; repository compute and tool
        // arguments must reject them along with the controller secrets.
        forbiddenCredentialValues:
          options.computeForbiddenCredentialValues ?? options.forbiddenCredentialValues,
        ...(options.sandboxResources === undefined
          ? {}
          : { sandboxResources: options.sandboxResources }),
        ...(options.localOwnerPid === undefined ? {} : { localOwnerPid: options.localOwnerPid }),
        ...(options.brokerFactory === undefined ? {} : { brokerFactory: options.brokerFactory }),
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.onToolEvent === undefined ? {} : { onToolEvent: options.onToolEvent }),
      });
  }

  async execute(request: EngineRequest, signal: AbortSignal): Promise<EngineAdapterResult> {
    if (signal.aborted)
      throw new EngineExecutionError("Claude execution was cancelled", "cancelled");
    const timeoutMs = request.budgets.deadlineAtMs - this.#now();
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100) {
      throw new EngineExecutionError("Claude execution deadline elapsed", "timeout");
    }
    const prompt = promptFor(request, this.descriptor, this.#effort);
    const startedAtMs = this.#now();
    let result: Awaited<ReturnType<typeof runAgenticReview>>;
    try {
      result = await this.#reviewRunner(request, prompt, signal);
    } catch (error) {
      if (error instanceof EngineExecutionError) throw error;
      throw new EngineExecutionError(
        "Claude agentic workflow failed",
        signal.aborted ? "cancelled" : "process_failed",
        null,
        error instanceof Error ? error.message : "unknown Claude review failure",
      );
    }
    const rawOutput = result.rawOutput;
    // Anthropic does not include cache reads in input_tokens, unlike codex semantics,
    // where cached is a subset of input.
    const cacheReadInputTokens = result.usage.cachedInputTokens;
    const weightedTokens =
      billedInputTokens("claude", result.usage.inputTokens, result.usage.cacheWriteInputTokens) +
      result.usage.outputTokens +
      (result.usage.reasoningTokens ?? 0);
    const budgetExhausted =
      request.budgets.maxWeightedTokens !== "unlimited" &&
      weightedTokens > request.budgets.maxWeightedTokens;
    return {
      protocolVersion: engineAdapterProtocolVersion,
      workflow: request.workflow,
      outputContractVersion: request.outputContractVersion,
      outputSchemaId: request.outputSchemaId,
      engine: {
        adapterId: this.descriptor.adapterId,
        adapterVersion: this.descriptor.adapterVersion,
        model: this.descriptor.model,
        credentialMode: this.descriptor.credentialMode,
        quotaVisibility: this.descriptor.quotaVisibility,
        effort: this.#effort,
      },
      usage: {
        weightedTokens,
        toolCalls: result.toolCalls,
        costMicrounits: 0,
        uncachedInputTokens: result.usage.inputTokens,
        cacheReadInputTokens,
        cacheWriteInputTokens: result.usage.cacheWriteInputTokens,
        outputTokens: result.usage.outputTokens,
        ...(result.usage.reasoningTokens === undefined
          ? {}
          : { reasoningTokens: result.usage.reasoningTokens }),
        wallDurationMs: Math.max(0, this.#now() - startedAtMs),
        promptChars: prompt.length,
      },
      responseDigest: digestJson(rawOutput),
      rawOutput,
      evidenceObservations: result.observations,
      ...(result.deliveredRanges === undefined ? {} : { deliveredRanges: result.deliveredRanges }),
      toolTrace: result.toolTrace,
      toolTraceDigest: result.toolTraceDigest,
      analysisCondition: budgetExhausted ? "budget_exhausted" : "complete",
      providerPromptDigest: digestJson(prompt),
    };
  }
}
