import {
  digestJson,
  type EngineAdapter,
  type EngineAdapterResult,
  type EngineDescriptor,
  EngineExecutionError,
  type EngineRequest,
  planReviewSchemaId,
  engineAdapterProtocolVersion,
  type JsonValue,
  reviewContractVersion,
  reviewSchemaId,
} from "./contract.js";

interface FixtureReviewScenario {
  readonly conclusion:
    | "CLEAN"
    | "NO_BLOCKERS"
    | "CHANGES_SUGGESTED"
    | "CHANGES_REQUIRED"
    | "INSUFFICIENT_EVIDENCE";
  readonly overview: {
    readonly purpose: string;
    readonly changes: readonly string[];
    readonly files: readonly { readonly path: string; readonly role: string }[];
  };
  readonly summary: string;
  readonly risk: "none" | "low" | "medium" | "high" | "critical";
  readonly coverageStatus: "complete" | "partial" | "insufficient";
  readonly reviewedFiles: readonly string[];
  readonly omittedFiles: readonly JsonValue[];
  readonly checks: readonly JsonValue[];
  readonly unverifiedAssumptions: readonly JsonValue[];
  readonly humanReviewNeeds: readonly JsonValue[];
  readonly findings: readonly JsonValue[];
}

const noFindingsFixtureScenario: FixtureReviewScenario = Object.freeze({
  conclusion: "CLEAN",
  overview: Object.freeze({
    purpose: "Publish a deterministic review fixture.",
    changes: Object.freeze(["Exercise the model-owned Review contract."]),
    files: Object.freeze([
      Object.freeze({ path: "src/publisher.ts", role: "Publishes the reviewed result." }),
    ]),
  }),
  summary: "The reviewed change has no candidate findings.",
  risk: "low",
  coverageStatus: "complete",
  reviewedFiles: Object.freeze(["src/publisher.ts"]),
  omittedFiles: Object.freeze([]),
  checks: Object.freeze([]),
  unverifiedAssumptions: Object.freeze([]),
  humanReviewNeeds: Object.freeze([]),
  findings: Object.freeze([]),
});

export class FixtureReviewEngine implements EngineAdapter {
  readonly descriptor: EngineDescriptor = Object.freeze({
    protocolVersion: engineAdapterProtocolVersion,
    adapterId: "fixture",
    adapterVersion: "1.0.0",
    model: "deterministic-fixture",
    credentialMode: "none",
    quotaVisibility: "not_applicable",
    workflows: Object.freeze(["pull_request_review", "plan_review"] as const),
    outputSchemaIds: Object.freeze([reviewSchemaId, planReviewSchemaId] as const),
    requiredEnvironmentNames: Object.freeze([]),
    reviewProtocol: "repo_tools_v1",
  });

  readonly #scenario: FixtureReviewScenario;

  constructor(scenario: FixtureReviewScenario = noFindingsFixtureScenario) {
    this.#scenario = structuredClone(scenario);
  }

  async execute(request: EngineRequest, signal: AbortSignal): Promise<EngineAdapterResult> {
    if (signal.aborted)
      throw new EngineExecutionError("fixture execution was cancelled", "cancelled");
    if (request.workflow === "plan_review") {
      return this.#result(
        request,
        {
          verdict: "insufficient_evidence",
          findings: [],
          missing_prerequisites: [],
          open_questions: [],
          scope_assessment: "The deterministic fixture did not inspect the repository.",
          coverage: {
            verified_claims: [],
            unverified_claims: ["The plan has not been verified against the base."],
          },
        },
        [],
      );
    }
    if (request.workflow !== "pull_request_review")
      throw new EngineExecutionError("fixture workflow is unsupported", "unsupported_contract");
    const output = {
      schema_version: reviewContractVersion,
      installation_id: request.installationId,
      repository: request.repository,
      pull_request: { number: request.pullRequestNumber },
      run_id: request.runId,
      merge_base_sha: request.mergeBaseSha,
      base_sha: request.baseSha,
      head_sha: request.headSha,
      policy_hash: request.policyHash,
      configuration_hash: request.configurationHash,
      engine: {
        adapter: this.descriptor.adapterId,
        adapter_version: this.descriptor.adapterVersion,
        model: this.descriptor.model,
        credential_mode: this.descriptor.credentialMode,
      },
      conclusion: this.#scenario.conclusion,
      overview: this.#scenario.overview,
      summary: this.#scenario.summary,
      risk: this.#scenario.risk,
      coverage: {
        status: this.#scenario.coverageStatus,
        context_manifest_digest: request.contextManifestDigest,
        inventory_digest: request.snapshot.reviewArtifacts.inventoryDigest,
        reviewed: {
          count: this.#scenario.reviewedFiles.length,
          digest: digestJson(this.#scenario.reviewedFiles),
        },
        omitted: {
          count: this.#scenario.omittedFiles.length,
          digest: digestJson(this.#scenario.omittedFiles),
        },
      },
      checks: this.#scenario.checks,
      unverified_assumptions: this.#scenario.unverifiedAssumptions,
      human_review_needs: this.#scenario.humanReviewNeeds,
      findings: this.#scenario.findings,
    };
    const toolTrace = [
      {
        ordinal: 0,
        callId: "fixture-repo-changes",
        tool: "repo_changes",
        argumentsDigest: digestJson({ cursor: 0 }),
        responseDigest: digestJson({
          inventoryDigest: request.snapshot.reviewArtifacts.inventoryDigest,
          changedCount: request.snapshot.reviewArtifacts.inventory.length,
        }),
        success: true,
      },
      ...this.#scenario.reviewedFiles.map((path, index) => ({
        ordinal: index + 1,
        callId: `fixture-repo-diff-${String(index + 1)}`,
        tool: "repo_diff",
        argumentsDigest: digestJson({ path, cursor: 0 }),
        responseDigest: digestJson({ path, complete: true }),
        success: true,
      })),
    ];
    return this.#result(request, output, toolTrace);
  }

  #result(
    request: EngineRequest,
    output: JsonValue,
    toolTrace: readonly JsonValue[],
  ): EngineAdapterResult {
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
      },
      usage: { weightedTokens: 0, toolCalls: toolTrace.length, costMicrounits: 0 },
      responseDigest: digestJson(output),
      rawOutput: output,
      toolTrace,
      toolTraceDigest: digestJson(toolTrace),
      analysisCondition: "complete",
      providerPromptDigest: request.prompt.digest,
    };
  }
}
