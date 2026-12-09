import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import Ajv2020Module, { type AnySchemaObject } from "ajv/dist/2020.js";
import type { AnalysisContainerRequest, AnalysisContainerResult } from "../analysis-container.js";
import {
  type AnalysisContainerRunner,
  CodexSubscriptionEngine,
  codexAgenticReviewOutputSchema,
  codexIssueAnalysisOutputSchema,
  codexIssueSpecificationOutputSchema,
  codexPlanReviewOutputSchema,
  promptFor,
} from "./codex-subscription-engine.js";
import {
  digestJson,
  EngineExecutionError,
  engineAdapterProtocolVersion,
  executeEngine,
  type IssueSpecificationEngineRequest,
  issueSpecificationContractVersion,
  issueSpecificationSchemaId,
  type JsonValue,
  type PlanReviewEngineRequest,
  planReviewContractVersion,
  planReviewSchemaId,
  type ReviewEngineRequest,
  reviewContractVersion,
  reviewSchemaId,
  type TriageEngineRequest,
  triageContractVersion,
  triageSchemaId,
} from "./contract.js";
import {
  canonicalAgenticReviewOutputSchema,
  canonicalIssueAnalysisOutputSchema,
  canonicalIssueSpecificationOutputSchema,
  canonicalReviewSchema,
  extractPriorFindingFingerprints,
  modelReviewSchema,
  planReviewTurnOutputSchema,
  priorFindingFingerprintEnumLimit,
  withPriorFindingFingerprintEnum,
} from "./review-schemas.js";

function assertOpenAiStrictObjectSchema(value: JsonValue): void {
  if (Array.isArray(value)) {
    for (const item of value) assertOpenAiStrictObjectSchema(item);
    return;
  }
  if (value === null || typeof value !== "object") return;
  const record = value as Record<string, JsonValue>;
  assert.equal("uniqueItems" in record, false);
  if ("const" in record) assert.equal(typeof record.type, "string");
  if (record.type === "object") {
    const properties = record.properties as Record<string, JsonValue>;
    assert.deepEqual(new Set(record.required as string[]), new Set(Object.keys(properties)));
  }
  for (const child of Object.values(record)) assertOpenAiStrictObjectSchema(child);
}

test("Codex issue schemas stay inside the OpenAI Structured Outputs subset", () => {
  assertOpenAiStrictObjectSchema(codexIssueAnalysisOutputSchema);
  assertOpenAiStrictObjectSchema(codexIssueSpecificationOutputSchema);
  const analysis = codexIssueAnalysisOutputSchema as Record<string, JsonValue>;
  const properties = analysis.properties as Record<string, JsonValue>;
  const metadata = properties.metadata as Record<string, JsonValue>;
  const metadataProperties = metadata.properties as Record<string, JsonValue>;
  assert.deepEqual(metadataProperties.size, { type: ["string", "null"], minLength: 1 });
  assert.deepEqual(new Set(metadata.required as string[]), new Set(["labels", "size"]));
  assert.match(JSON.stringify(canonicalIssueAnalysisOutputSchema), /"uniqueItems":true/u);
  assert.match(JSON.stringify(canonicalIssueSpecificationOutputSchema), /"uniqueItems":true/u);
});

test("Codex review schema stays inside the OpenAI Structured Outputs subset", () => {
  assertOpenAiStrictObjectSchema(codexAgenticReviewOutputSchema);
  assert.equal(JSON.stringify(codexAgenticReviewOutputSchema).includes('"oneOf"'), false);
  assert.match(JSON.stringify(canonicalAgenticReviewOutputSchema), /\(\?[=!<]/u);
  assert.doesNotMatch(JSON.stringify(codexAgenticReviewOutputSchema), /\(\?[=!<]/u);
});

test("Codex plan-review schema stays inside the OpenAI Structured Outputs subset", () => {
  assertOpenAiStrictObjectSchema(codexPlanReviewOutputSchema);
  assert.equal(JSON.stringify(codexPlanReviewOutputSchema).includes('"oneOf"'), false);
  assert.doesNotMatch(JSON.stringify(codexPlanReviewOutputSchema), /\(\?[=!<]/u);

  const ajv = new Ajv2020Module.default({ allErrors: true, strict: true });
  const providerValidate = ajv.compile(codexPlanReviewOutputSchema as AnySchemaObject);
  const canonicalValidate = ajv.compile(planReviewTurnOutputSchema as AnySchemaObject);
  const validTurn = {
    verdict: "revise",
    findings: [
      {
        severity: "high",
        category: "correctness",
        target_section_or_path: "src/example.ts",
        evidence: [
          {
            kind: "repository",
            path: "src/example.ts",
            evidence_id: "ev-1",
            content_digest: `sha256:${"a".repeat(64)}`,
            start_line: 1,
            end_line: 2,
            quote: "export const x = 1;",
          },
          {
            kind: "plan",
            quote: "Edit src/example.ts",
          },
        ],
        recommendation: "Fix the reference.",
      },
    ],
    missing_prerequisites: [],
    open_questions: [],
    scope_assessment: "Bounded to src/example.ts.",
    coverage: {
      verified_claims: [],
      unverified_claims: [],
    },
  };
  assert.equal(providerValidate(validTurn), true);
  assert.equal(canonicalValidate(validTurn), true);

  const invalidTurn = structuredClone(validTurn);
  (invalidTurn.findings[0]?.evidence[0] as Record<string, unknown>).kind = "invalid";
  assert.equal(providerValidate(invalidTurn), false);
  assert.equal(canonicalValidate(invalidTurn), false);
});

test("only the published schema contains coordinator-owned coverage digests", () => {
  const coverage = (schema: JsonValue) => {
    const properties = (schema as Record<string, JsonValue>).properties as Record<
      string,
      JsonValue
    >;
    return properties.coverage as Record<string, JsonValue>;
  };
  assert.deepEqual(
    new Set(coverage(canonicalReviewSchema).required as string[]),
    new Set(["status", "context_manifest_digest", "inventory_digest", "reviewed", "omitted"]),
  );
  assert.deepEqual(
    new Set(coverage(modelReviewSchema).required as string[]),
    new Set(["status", "reviewed", "omitted"]),
  );
  const modelProperties = coverage(modelReviewSchema).properties as Record<string, JsonValue>;
  assert.equal(modelProperties.context_manifest_digest, undefined);
  assert.equal(modelProperties.inventory_digest, undefined);
  assert.equal((modelReviewSchema as Record<string, JsonValue>).$id, undefined);
});

test("Claude and Codex receive one product-writing instruction and one Review schema", () => {
  const input = request(10_000);
  const codex = JSON.parse(
    promptFor(input, {
      adapterId: "codex-subscription",
      adapterVersion: "codex-version",
      model: "codex-model",
      credentialMode: "chatgpt_subscription",
    }),
  ) as Record<string, unknown>;
  const claude = JSON.parse(
    promptFor(input, {
      adapterId: "claude-subscription",
      adapterVersion: "claude-version",
      model: "claude-model",
      credentialMode: "claude_gateway",
    }),
  ) as Record<string, unknown>;
  assert.equal(codex.instruction, claude.instruction);
  assert.deepEqual(codex.canonicalOutputContract, claude.canonicalOutputContract);
  assert.match(String(codex.instruction), /overview\.purpose/);
  assert.match(String(codex.instruction), /directly through the typed output schema/);
  assert.doesNotMatch(String(codex.instruction), /JSON-encoded string/);
  assert.match(String(codex.instruction), /concision is a writing standard, never a semantic cap/);
  assert.match(String(codex.instruction), /smallest useful set of material change groups/);
  assert.match(String(codex.instruction), /never recap the pull request there/);
});

test("only the first of several passes is asked to write the main changes", () => {
  const input = request(10_000);
  const descriptor = {
    adapterId: "claude-subscription",
    adapterVersion: "claude-version",
    model: "claude-model",
    credentialMode: "claude_gateway",
  };
  const envelopeFor = (reviewPass?: { number: number; of: number }) =>
    JSON.parse(
      promptFor(reviewPass === undefined ? input : { ...input, reviewPass }, descriptor),
    ) as { instruction: string; request: Record<string, unknown> };
  const first = envelopeFor({ number: 1, of: 2 });
  const second = envelopeFor({ number: 2, of: 2 });
  const single = envelopeFor();

  assert.equal(first.instruction, second.instruction);
  assert.match(
    first.instruction,
    /Only pass 1 writes overview\.changes; every later pass returns overview\.changes as an empty array/u,
  );
  assert.deepEqual(first.request.reviewPass, { number: 1, of: 2 });
  assert.deepEqual(second.request.reviewPass, { number: 2, of: 2 });
  assert.doesNotMatch(single.instruction, /Only pass 1/u);
  assert.equal("reviewPass" in single.request, false);
});

test("promptFor injects the actual engine identity into an envelope that carries none", () => {
  const input = request(10_000);
  const identityFreeEnvelope = JSON.stringify({
    instruction: "Review the complete exact-head change.",
    exact_output_identity: {
      schema_version: "review.v5",
      run_id: input.runId,
      head_sha: input.headSha,
    },
  });
  const descriptor = {
    adapterId: "claude-subscription",
    adapterVersion: "claude-version",
    model: "claude-model",
    credentialMode: "claude_gateway",
  };
  const envelope = promptFor(
    { ...input, prompt: { content: identityFreeEnvelope, digest: digestJson("prompt") } },
    descriptor,
  );
  const parsed = JSON.parse(envelope) as {
    request: { prompt: { exact_output_identity: Record<string, unknown> } };
  };
  assert.deepEqual(parsed.request.prompt.exact_output_identity.engine, {
    adapter: "claude-subscription",
    adapter_version: "claude-version",
    model: "claude-model",
    credential_mode: "claude_gateway",
  });
  assert.doesNotMatch(envelope, /codex-subscription|gpt-5\.6-sol|chatgpt_subscription/u);

  const effortEnvelope = promptFor(
    { ...input, prompt: { content: identityFreeEnvelope, digest: digestJson("prompt") } },
    descriptor,
    "low",
  );
  const effortParsed = JSON.parse(effortEnvelope) as {
    request: { prompt: { exact_output_identity: { engine: Record<string, unknown> } } };
  };
  assert.equal(effortParsed.request.prompt.exact_output_identity.engine.effort, "low");
});

const rawOutput = JSON.parse(
  readFileSync(new URL("../../fixtures/review.v5/valid/no-findings.json", import.meta.url), "utf8"),
) as JsonValue;

test("Codex review transport preserves canonical optional fields without null repair", () => {
  const providerValidate = new Ajv2020Module.default({ allErrors: true, strict: true }).compile(
    codexAgenticReviewOutputSchema as AnySchemaObject,
  );
  const canonicalValidate = new Ajv2020Module.default({ allErrors: true, strict: true }).compile(
    canonicalAgenticReviewOutputSchema as AnySchemaObject,
  );
  // Findings arrive through submit_finding and the coordinator builds the canonical review. The
  // final turn also omits computed coverage digests.
  const {
    findings: _findings,
    coverage,
    ...modelOwnedOutput
  } = rawOutput as Record<string, JsonValue>;
  const {
    context_manifest_digest: _contextManifestDigest,
    inventory_digest: _inventoryDigest,
    ...modelOwnedCoverage
  } = coverage as Record<string, JsonValue>;
  // OpenAI structured output requires every root property, so Codex sends an empty status array
  // where the canonical review omits the field.
  const turnOutput = {
    ...modelOwnedOutput,
    coverage: modelOwnedCoverage,
    prior_finding_statuses: [],
  };
  assert.equal(providerValidate(turnOutput), true, JSON.stringify(providerValidate.errors));
  assert.equal(
    canonicalValidate({
      ...turnOutput,
      findings: (rawOutput as Record<string, JsonValue>).findings,
    }),
    true,
    JSON.stringify(canonicalValidate.errors),
  );
  const embeddedEvidence = {
    provenance_class: "repository_observation",
    claim: "The exact head contains the reviewed branch.",
    source: "src/consumer.ts",
    version: "head",
    retrieved_at: "2026-08-23T00:00:00Z",
    exit_status: 0,
    content_digest: `sha256:${"7".repeat(64)}`,
  };
  const withOptionals = structuredClone(turnOutput) as Record<string, JsonValue>;
  withOptionals.engine = {
    ...(withOptionals.engine as Record<string, JsonValue>),
    effort: "high",
    provider: "codex",
  };
  withOptionals.checks = [
    {
      obligation_id: "obligation-1",
      name: "Maintainer obligation answered",
      status: "passed",
      evidence: [embeddedEvidence],
    },
  ];
  assert.equal(providerValidate(withOptionals), true, JSON.stringify(providerValidate.errors));

  const canonicalWithFinding = structuredClone(withOptionals) as Record<string, JsonValue>;
  canonicalWithFinding.findings = [
    {
      severity: "medium",
      actionability: "required",
      category: "correctness",
      title: "The branch skips validation",
      body: "An invalid value reaches storage.",
      suggestion: "Validate before writing.",
      location: { type: "repository", rule: "Validate writes." },
      confidence: 1,
      evidence: [embeddedEvidence],
    },
  ];
  canonicalWithFinding.conclusion = "CHANGES_REQUIRED";
  assert.equal(
    canonicalValidate(canonicalWithFinding),
    true,
    JSON.stringify(canonicalValidate.errors),
  );

  const invalidPath = structuredClone(canonicalWithFinding) as Record<string, JsonValue>;
  const [finding] = invalidPath.findings as Array<Record<string, JsonValue>>;
  assert.ok(finding);
  finding.location = { type: "file", path: "../secret", line: 1 };
  assert.equal(canonicalValidate(invalidPath), false);
});
const triageRawOutput = JSON.parse(
  readFileSync(
    new URL("../../fixtures/issue-analysis.v1/valid/ready.json", import.meta.url),
    "utf8",
  ),
) as JsonValue;
const specificationRawOutput = JSON.parse(
  readFileSync(
    new URL("../../fixtures/issue-specification.v2/valid/ready.json", import.meta.url),
    "utf8",
  ),
) as JsonValue;

test("Codex Issue transport represents Size absence and defers uniqueness to canonical schemas", () => {
  const providerAnalysis = new Ajv2020Module.default({ allErrors: true, strict: true }).compile(
    codexIssueAnalysisOutputSchema as AnySchemaObject,
  );
  const canonicalAnalysis = new Ajv2020Module.default({ allErrors: true, strict: true }).compile(
    canonicalIssueAnalysisOutputSchema as AnySchemaObject,
  );
  const providerSpecification = new Ajv2020Module.default({
    allErrors: true,
    strict: true,
  }).compile(codexIssueSpecificationOutputSchema as AnySchemaObject);
  const canonicalSpecification = new Ajv2020Module.default({
    allErrors: true,
    strict: true,
  }).compile(canonicalIssueSpecificationOutputSchema as AnySchemaObject);

  assert.equal(canonicalAnalysis(triageRawOutput), true, JSON.stringify(canonicalAnalysis.errors));
  assert.equal(providerAnalysis(triageRawOutput), false);
  for (const size of [null, "small"] as const) {
    const analysis = structuredClone(triageRawOutput) as Record<string, JsonValue>;
    analysis.metadata = { labels: [], size };
    assert.equal(providerAnalysis(analysis), true, JSON.stringify(providerAnalysis.errors));
    assert.equal(canonicalAnalysis(analysis), true, JSON.stringify(canonicalAnalysis.errors));
  }

  const duplicateAnalysis = structuredClone(triageRawOutput) as Record<string, JsonValue>;
  duplicateAnalysis.evidence_refs = ["src/example.ts", "src/example.ts"];
  duplicateAnalysis.metadata = { labels: ["bug", "bug"], size: null };
  assert.equal(providerAnalysis(duplicateAnalysis), true, JSON.stringify(providerAnalysis.errors));
  assert.equal(canonicalAnalysis(duplicateAnalysis), false);

  assert.equal(
    providerSpecification(specificationRawOutput),
    true,
    JSON.stringify(providerSpecification.errors),
  );
  assert.equal(
    canonicalSpecification(specificationRawOutput),
    true,
    JSON.stringify(canonicalSpecification.errors),
  );
  const duplicateSpecification = structuredClone(specificationRawOutput) as Record<
    string,
    JsonValue
  >;
  duplicateSpecification.evidence_refs = ["src/example.ts", "src/example.ts"];
  assert.equal(
    providerSpecification(duplicateSpecification),
    true,
    JSON.stringify(providerSpecification.errors),
  );
  assert.equal(canonicalSpecification(duplicateSpecification), false);
});

function request(nowMs: number): ReviewEngineRequest {
  const contextManifest = { version: "context-manifest.v4", fixture: true } as const;
  const reviewArtifacts = {
    path: "/fixture/review.diff",
    digest: `sha256:${"3".repeat(64)}`,
    byteLength: 0,
    inventory: [],
    inventoryDigest: `sha256:${"4".repeat(64)}`,
    sections: [],
    anchorRanges: [],
  } as const;
  return {
    protocolVersion: engineAdapterProtocolVersion,
    workflow: "pull_request_review",
    outputContractVersion: reviewContractVersion,
    outputSchemaId: reviewSchemaId,
    invocationId: "invocation-1",
    runId: "run-1",
    attemptId: "attempt-1",
    attemptNumber: 1,
    idempotencyKey: "review:installation:repository:1:head:run-1",
    installationId: "100000001",
    repository: { id: "200000001", owner: "maintainer", name: "grom" },
    pullRequestNumber: 1,
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    mergeBaseSha: "c".repeat(40),
    policyHash: `sha256:${"1".repeat(64)}`,
    configurationHash: `sha256:${"2".repeat(64)}`,
    contextManifestDigest: digestJson(contextManifest),
    contextManifest,
    prompt: { content: "Review supplied context only.", digest: digestJson("prompt") },
    snapshot: { kind: "read_only_checkout", path: "/fixture/context-bundle", reviewArtifacts },
    requestedEngine: {
      adapterId: "codex-subscription",
      model: "gpt-6.2-sol",
      credentialMode: "chatgpt_subscription",
    },
    budgets: {
      deadlineAtMs: nowMs + 10_000,
      maxOutputBytes: 256 * 1024,
      maxWeightedTokens: 64_000,
      maxCostMicrounits: 0,
    },
  };
}

function triageRequest(nowMs: number): TriageEngineRequest {
  const {
    pullRequestNumber: _pullRequestNumber,
    headSha: _headSha,
    mergeBaseSha: _mergeBaseSha,
    ...common
  } = request(nowMs);
  return {
    ...common,
    workflow: "issue_triage",
    outputContractVersion: triageContractVersion,
    outputSchemaId: triageSchemaId,
    issueNumber: 8,
    snapshot: { kind: "read_only_checkout", path: common.snapshot.path },
  };
}

function completedResult(events: readonly unknown[]): AnalysisContainerResult {
  return {
    containerName: "grom-analysis-fixture",
    outcome: "completed",
    exitCode: 0,
    stdout: `${events.map((event) => JSON.stringify(event)).join("\n")}\n`,
    stderr: "",
  };
}

test("Codex issue analysis is agentic, repository-aware, and directly typed", async () => {
  const nowMs = 1_000;
  let prompt = "";
  let baseInstructions = "";
  let legacyRunnerCalled = false;
  const adapter = new CodexSubscriptionEngine({
    image: `sha256:${"a".repeat(64)}`,
    codexHomePath: "/operator/codex-home",
    credential: "subscription",
    model: "gpt-6.2-sol",
    effort: "low",
    forbiddenCredentialValues: ["github-secret-value"],
    runner: {
      async run() {
        legacyRunnerCalled = true;
        throw new Error("legacy runner must not execute");
      },
    },
    agenticReviewRunner: {
      async run(_request, receivedPrompt, _signal, turnOptions) {
        prompt = receivedPrompt;
        baseInstructions = turnOptions?.baseInstructions ?? "";
        return {
          rawOutput: triageRawOutput,
          observations: [],
          toolTrace: [{ tool: "repo_search", success: true }],
          toolTraceDigest: digestJson([{ tool: "repo_search", success: true }]),
          toolCalls: 1,
          usage: {
            inputTokens: 1_000,
            cachedInputTokens: 500,
            cacheWriteInputTokens: 0,
            outputTokens: 200,
            reasoningTokens: 0,
          },
        };
      },
    },
    now: () => nowMs,
  });
  const result = await executeEngine(
    adapter,
    { ...triageRequest(nowMs), outputLanguage: "ru" },
    new AbortController().signal,
    () => nowMs,
  );

  assert.equal(result.engine.effort, "low");
  assert.equal(result.usage.weightedTokens, 700);
  assert.equal(result.usage.toolCalls, 1);
  assert.deepEqual(result.rawOutput, triageRawOutput);
  assert.equal(legacyRunnerCalled, false);
  assert.match(baseInstructions, /supplied repo_\* tools/);
  assert.doesNotMatch(prompt, /supplied repo_\* tools/);
  assert.match(prompt, /issue-analysis\.v1/);
  assert.doesNotMatch(prompt, /triage_json|Do not call tools/);
  assert.equal(prompt.includes("github-secret-value"), false);
});

test("Codex agentic review preserves an over-budget turn as incomplete evidence", async () => {
  const nowMs = 1_000;
  let prompt = "";
  let baseInstructions = "";
  let outputSchema: JsonValue | undefined;
  let legacyRunnerCalled = false;
  const observation = {
    runId: "run-1",
    headSha: "b".repeat(40),
    evidenceId: "tool:read-1",
    provenanceClass: "repository_observation" as const,
    source: "src/consumer.ts",
    contentDigest: `sha256:${"3".repeat(64)}`,
    support: "supports" as const,
    retrievedAtMs: nowMs,
    verifierId: "grom-repository-tool-broker",
    verifierVersion: "1",
  };
  const adapter = new CodexSubscriptionEngine({
    image: `sha256:${"a".repeat(64)}`,
    codexHomePath: "/operator/codex-home",
    credential: "subscription",
    model: "gpt-6.2-sol",
    effort: "high",
    forbiddenCredentialValues: [],
    runner: {
      async run() {
        legacyRunnerCalled = true;
        throw new Error("legacy runner must not execute");
      },
    },
    agenticReviewRunner: {
      async run(_request, receivedPrompt, _signal, turnOptions) {
        prompt = receivedPrompt;
        assert.ok(turnOptions);
        baseInstructions = turnOptions?.baseInstructions ?? "";
        outputSchema = turnOptions.outputSchema;
        const toolTrace = [{ tool: "repo_read", success: true }] as const;
        return {
          rawOutput,
          observations: [observation],
          toolTrace,
          toolTraceDigest: digestJson(toolTrace as unknown as JsonValue),
          toolCalls: 1,
          usage: {
            inputTokens: 1_000,
            cachedInputTokens: 400,
            cacheWriteInputTokens: 50,
            outputTokens: 100,
            reasoningTokens: 25,
          },
        };
      },
    },
    now: () => nowMs,
  });
  const result = await executeEngine(
    adapter,
    {
      ...request(nowMs),
      budgets: { ...request(nowMs).budgets, maxWeightedTokens: 700 },
    },
    new AbortController().signal,
    () => nowMs,
  );

  assert.equal(legacyRunnerCalled, false);
  assert.match(baseInstructions, /supplied repo_\* tools/u);
  assert.doesNotMatch(prompt, /supplied repo_\* tools/u);
  assert.equal(prompt.includes("Do not call tools"), false);
  assert.equal(result.usage.weightedTokens, 725);
  assert.equal(result.usage.toolCalls, 1);
  assert.deepEqual(result.evidenceObservations, [observation]);
  assert.deepEqual(result.toolTrace, [{ tool: "repo_read", success: true }]);
  assert.equal(result.toolTraceDigest, digestJson(result.toolTrace as JsonValue));
  assert.equal(result.analysisCondition, "budget_exhausted");
  assert.equal(result.providerPromptDigest, digestJson(prompt));
  assert.deepEqual(result.rawOutput, rawOutput);
  assert.deepEqual(outputSchema, codexAgenticReviewOutputSchema);
});

test("Codex preserves a shared completion-protocol failure as invalid output", async () => {
  const nowMs = 1_000;
  const adapter = new CodexSubscriptionEngine({
    image: `sha256:${"a".repeat(64)}`,
    codexHomePath: "/operator/codex-home",
    credential: "subscription",
    model: "gpt-6.2-sol",
    effort: "high",
    forbiddenCredentialValues: [],
    agenticReviewRunner: {
      async run() {
        throw new EngineExecutionError(
          "review terminated without an accepted completion challenge",
          "invalid_output",
        );
      },
    },
    now: () => nowMs,
  });

  await assert.rejects(
    executeEngine(adapter, request(nowMs), new AbortController().signal, () => nowMs),
    (error: unknown) => {
      assert.ok(error instanceof EngineExecutionError);
      assert.equal(error.code, "invalid_output");
      return true;
    },
  );
});

test("Codex input projection removes duplicate review context before the provider call", () => {
  const nowMs = 1_000;
  const conversation = {
    items: [{ source_id: "conversation-1", content: "conversation-sentinel".repeat(4_000) }],
    omitted_count: 0,
    truncated: false,
  };
  const prompt = JSON.stringify({
    changed_files: [{ path: "src/example.ts" }],
    conversation,
    pull_request: { title: "duplicate-pull-request-sentinel" },
  });
  const adapter = new CodexSubscriptionEngine({
    image: `sha256:${"a".repeat(64)}`,
    codexHomePath: "/operator/codex-home",
    credential: "subscription",
    model: "gpt-6.2-sol",
    effort: "high",
    forbiddenCredentialValues: [],
    now: () => nowMs,
  });
  const contextManifest = {
    version: "context-manifest.v4",
    target: { title: "authoritative-pull-request-title" },
    conversation,
    sources: [
      {
        id: "source-diff",
        kind: "diff",
        trust: "authoritative",
        content_digest: `sha256:${"d".repeat(64)}`,
        provenance: { provider: "github", locator: "provenance-sentinel" },
      },
    ],
  } as const;
  const providerInput = promptFor(
    {
      ...request(nowMs),
      contextManifest,
      contextManifestDigest: digestJson(contextManifest),
      prompt: { content: prompt, digest: digestJson(prompt) },
    },
    adapter.descriptor,
  );
  assert.ok(providerInput.length <= 1_048_576);
  assert.equal(providerInput.match(/conversation-sentinel/gu)?.length, 4_000);
  assert.match(providerInput, /authoritative-pull-request-title/u);
  assert.match(providerInput, /source-diff/u);
  assert.match(providerInput, /content_digest/u);
  assert.doesNotMatch(providerInput, /duplicate-pull-request-sentinel|provenance-sentinel/u);
  assert.doesNotMatch(providerInput, /"snapshot"|"requestedEngine"|"budgets"/u);
});

test("agentic review rejects the removed embedded full-diff input", () => {
  const nowMs = 1_000;
  const marker = "large-diff-marker-".repeat(20_000);
  const engine = new CodexSubscriptionEngine({
    image: `sha256:${"a".repeat(64)}`,
    codexHomePath: "/operator/codex-home",
    credential: "subscription",
    model: "gpt-6.2-sol",
    effort: "high",
    forbiddenCredentialValues: [],
    now: () => nowMs,
  });
  const prompt = JSON.stringify({ full_diff: marker });
  assert.throws(
    () =>
      promptFor(
        {
          ...request(nowMs),
          prompt: { content: prompt, digest: digestJson(prompt) },
        },
        engine.descriptor,
      ),
    /embedded full_diff is not supported/u,
  );
});

test("agentic review prompt carries one self-contained review schema and evidence mapping", () => {
  const nowMs = 1_000;
  const engine = new CodexSubscriptionEngine({
    image: `sha256:${"a".repeat(64)}`,
    codexHomePath: "/operator/codex-home",
    credential: "subscription",
    model: "gpt-6.2-sol",
    effort: "high",
    forbiddenCredentialValues: [],
    now: () => nowMs,
  });
  const prompt = JSON.parse(promptFor(request(nowMs), engine.descriptor)) as {
    readonly instruction: string;
    readonly canonicalOutputContract: {
      readonly review: { readonly $id?: string; readonly $defs?: Record<string, unknown> };
      readonly reviewBase?: unknown;
    };
  };

  assert.equal(prompt.canonicalOutputContract.review.$id, undefined);
  assert.ok(prompt.canonicalOutputContract.review.$defs?.evidence);
  assert.ok(prompt.canonicalOutputContract.review.$defs?.finding);
  assert.equal(prompt.canonicalOutputContract.reviewBase, undefined);
  assert.match(prompt.instruction, /evidence\[\]\.id/u);
  assert.match(prompt.instruction, /tool-only fields/u);
  assert.match(prompt.instruction, /Do not run or recommend CI-owned validation/u);
  assert.match(prompt.instruction, /Git history and \.git are intentionally outside scope/u);
  assert.doesNotMatch(prompt.instruction, /opened but unused page/u);
  assert.match(prompt.instruction, /focused runtime reproduction/u);
});

test("Codex allows >1 MiB prompts by default and enforces operator-configured inputCharacterLimit", async () => {
  const nowMs = 1_000;
  let calls = 0;
  const mockRunner = {
    async run() {
      calls += 1;
      throw new EngineExecutionError("mocked after input check", "invalid_output");
    },
  };
  const adapter = new CodexSubscriptionEngine({
    image: `sha256:${"a".repeat(64)}`,
    codexHomePath: "/operator/codex-home",
    credential: "subscription",
    model: "gpt-6.2-sol",
    effort: "high",
    forbiddenCredentialValues: [],
    agenticReviewRunner: mockRunner,
    now: () => nowMs,
  });
  // By default, prompts larger than 1_048_576 chars are accepted without an arbitrary 1 MiB cap.
  await assert.rejects(
    executeEngine(
      adapter,
      {
        ...request(nowMs),
        prompt: { content: "x".repeat(1_048_576), digest: digestJson("large-default") },
      },
      new AbortController().signal,
      () => nowMs,
    ),
    (error: unknown) => {
      assert.ok(error instanceof EngineExecutionError);
      assert.equal(error.code, "invalid_output");
      return true;
    },
  );
  assert.equal(calls, 1);

  // When an operator configures inputCharacterLimit, prompts exceeding it are rejected cleanly.
  const boundedAdapter = new CodexSubscriptionEngine({
    image: `sha256:${"a".repeat(64)}`,
    codexHomePath: "/operator/codex-home",
    credential: "subscription",
    model: "gpt-6.2-sol",
    effort: "high",
    forbiddenCredentialValues: [],
    inputCharacterLimit: 1_048_576,
    agenticReviewRunner: mockRunner,
    now: () => nowMs,
  });
  await assert.rejects(
    executeEngine(
      boundedAdapter,
      {
        ...request(nowMs),
        prompt: { content: "x".repeat(1_048_576), digest: digestJson("oversized") },
      },
      new AbortController().signal,
      () => nowMs,
    ),
    (error: unknown) => {
      assert.ok(error instanceof EngineExecutionError);
      assert.equal(error.code, "budget_exhausted");
      assert.match(error.operatorDiagnostic ?? "", /^input_chars=\d+ limit_chars=1048576$/u);
      return true;
    },
  );
  assert.equal(calls, 1);
});

test("Codex subscription adapter selects the triage contract and envelope", async () => {
  const nowMs = 1_000;
  const triageOutput = JSON.parse(
    readFileSync(
      new URL("../../fixtures/issue-analysis.v1/valid/ready.json", import.meta.url),
      "utf8",
    ),
  ) as JsonValue;
  let captured: AnalysisContainerRequest | undefined;
  let agenticPrompt = "";
  let outputSchema: JsonValue | undefined;
  const runner: AnalysisContainerRunner = {
    async run(input) {
      captured = input;
      return completedResult([
        { type: "turn.started" },
        {
          type: "item.completed",
          item: {
            id: "message-1",
            type: "agent_message",
            text: JSON.stringify({ triage_json: JSON.stringify(triageOutput) }),
          },
        },
        { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 50 } },
      ]);
    },
  };
  const {
    pullRequestNumber: _pullRequestNumber,
    headSha: _headSha,
    mergeBaseSha: _mergeBaseSha,
    ...common
  } = request(nowMs);
  const triageRequest: TriageEngineRequest = {
    ...common,
    workflow: "issue_triage",
    outputContractVersion: triageContractVersion,
    outputSchemaId: triageSchemaId,
    issueNumber: 8,
    snapshot: { kind: "read_only_checkout", path: common.snapshot.path },
  };
  const adapter = new CodexSubscriptionEngine({
    image: `sha256:${"a".repeat(64)}`,
    codexHomePath: "/operator/codex-home",
    credential: "subscription",
    model: "gpt-6.2-sol",
    effort: "high",
    forbiddenCredentialValues: [],
    runner,
    agenticReviewRunner: {
      async run(_request, prompt, _signal, turnOptions) {
        agenticPrompt = prompt;
        outputSchema = turnOptions?.outputSchema;
        return {
          rawOutput: triageOutput,
          observations: [],
          toolTrace: [],
          toolTraceDigest: digestJson([]),
          toolCalls: 0,
          usage: {
            inputTokens: 100,
            cachedInputTokens: 0,
            cacheWriteInputTokens: 0,
            outputTokens: 50,
            reasoningTokens: 0,
          },
        };
      },
    },
    now: () => nowMs,
  });
  const result = await executeEngine(
    adapter,
    triageRequest,
    new AbortController().signal,
    () => nowMs,
  );
  assert.equal(result.workflow, "issue_triage");
  assert.deepEqual(result.rawOutput, triageOutput);
  assert.equal(captured, undefined);
  assert.deepEqual(outputSchema, codexIssueAnalysisOutputSchema);
  assert.match(agenticPrompt, /issue-analysis\.v1/);
  assert.doesNotMatch(agenticPrompt, /triage_json/);
});

test("Codex subscription adapter selects the issue specification contract and envelope", async () => {
  const nowMs = 1_000;
  const specificationOutput = JSON.parse(
    readFileSync(
      new URL("../../fixtures/issue-specification.v2/valid/ready.json", import.meta.url),
      "utf8",
    ),
  ) as JsonValue;
  let captured: AnalysisContainerRequest | undefined;
  let agenticPrompt = "";
  let outputSchema: JsonValue | undefined;
  const runner: AnalysisContainerRunner = {
    async run(input) {
      captured = input;
      return completedResult([
        { type: "turn.started" },
        {
          type: "item.completed",
          item: {
            id: "message-1",
            type: "agent_message",
            text: JSON.stringify({
              issue_specification_json: JSON.stringify(specificationOutput),
            }),
          },
        },
        { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 50 } },
      ]);
    },
  };
  const {
    pullRequestNumber: _pullRequestNumber,
    headSha: _headSha,
    mergeBaseSha: _mergeBaseSha,
    ...common
  } = request(nowMs);
  const specificationRequest: IssueSpecificationEngineRequest = {
    ...common,
    workflow: "issue_specification",
    outputContractVersion: issueSpecificationContractVersion,
    outputSchemaId: issueSpecificationSchemaId,
    issueNumber: 3,
    snapshot: { kind: "read_only_checkout", path: common.snapshot.path },
  };
  const adapter = new CodexSubscriptionEngine({
    image: `sha256:${"a".repeat(64)}`,
    codexHomePath: "/operator/codex-home",
    credential: "subscription",
    model: "gpt-6.2-sol",
    effort: "high",
    forbiddenCredentialValues: [],
    runner,
    agenticReviewRunner: {
      async run(_request, prompt, _signal, turnOptions) {
        agenticPrompt = prompt;
        outputSchema = turnOptions?.outputSchema;
        return {
          rawOutput: specificationOutput,
          observations: [],
          toolTrace: [],
          toolTraceDigest: digestJson([]),
          toolCalls: 0,
          usage: {
            inputTokens: 100,
            cachedInputTokens: 0,
            cacheWriteInputTokens: 0,
            outputTokens: 50,
            reasoningTokens: 0,
          },
        };
      },
    },
    now: () => nowMs,
  });
  const result = await executeEngine(
    adapter,
    specificationRequest,
    new AbortController().signal,
    () => nowMs,
  );
  assert.equal(result.workflow, "issue_specification");
  assert.deepEqual(result.rawOutput, specificationOutput);
  assert.equal(captured, undefined);
  assert.deepEqual(outputSchema, codexIssueSpecificationOutputSchema);
  assert.match(agenticPrompt, /issue-specification\.v2/);
  assert.doesNotMatch(agenticPrompt, /issue_specification_json/);
});

test("Codex plan_review passes the normalized OpenAI strict output schema", async () => {
  const nowMs = 1_000;
  let outputSchema: JsonValue | undefined;
  const planOutput = {
    verdict: "approve",
    findings: [],
    missing_prerequisites: [],
    open_questions: [],
    scope_assessment: "Aligned with base.",
    coverage: { verified_claims: [], unverified_claims: [] },
  };
  const baseRequest = request(nowMs);
  const promptContent = JSON.stringify({ plan: "Update src/example.ts" });
  const planRequest: PlanReviewEngineRequest = {
    protocolVersion: baseRequest.protocolVersion,
    workflow: "plan_review",
    invocationId: "inv-plan-1",
    runId: baseRequest.runId,
    attemptId: baseRequest.attemptId,
    attemptNumber: baseRequest.attemptNumber,
    idempotencyKey: baseRequest.idempotencyKey,
    outputContractVersion: planReviewContractVersion,
    outputSchemaId: planReviewSchemaId,
    baseSha: baseRequest.baseSha,
    policyHash: baseRequest.policyHash,
    configurationHash: baseRequest.configurationHash,
    outputLanguage: "en",
    contextManifestDigest: baseRequest.contextManifestDigest,
    contextManifest: baseRequest.contextManifest,
    prompt: {
      content: promptContent,
      digest: digestJson(promptContent),
    },
    snapshot: { kind: "read_only_checkout", path: baseRequest.snapshot.path },
    requestedEngine: {
      adapterId: "codex-subscription",
      model: "gpt-6.2-sol",
      credentialMode: "chatgpt_subscription",
    },
    budgets: baseRequest.budgets,
  };
  const adapter = new CodexSubscriptionEngine({
    image: `sha256:${"a".repeat(64)}`,
    codexHomePath: "/operator/codex-home",
    credential: "subscription",
    model: "gpt-6.2-sol",
    effort: "low",
    forbiddenCredentialValues: [],
    agenticReviewRunner: {
      async run(_request, _prompt, _signal, turnOptions) {
        outputSchema = turnOptions?.outputSchema;
        return {
          rawOutput: planOutput,
          observations: [],
          toolTrace: [],
          toolTraceDigest: digestJson([]),
          toolCalls: 0,
          usage: {
            inputTokens: 100,
            cachedInputTokens: 0,
            cacheWriteInputTokens: 0,
            outputTokens: 50,
            reasoningTokens: 0,
          },
        };
      },
    },
    now: () => nowMs,
  });
  const result = await executeEngine(
    adapter,
    planRequest,
    new AbortController().signal,
    () => nowMs,
  );
  assert.equal(result.workflow, "plan_review");
  assert.deepEqual(outputSchema, codexPlanReviewOutputSchema);
});

test("extractPriorFindingFingerprints collects unique sha256 fingerprints and rejects malformed entries all-or-nothing", () => {
  const fp1 = `sha256:${"1".repeat(64)}`;
  const fp2 = `sha256:${"2".repeat(64)}`;
  assert.deepEqual(extractPriorFindingFingerprints("not json"), []);
  assert.deepEqual(extractPriorFindingFingerprints(JSON.stringify({ prior_findings: "bad" })), []);
  assert.deepEqual(
    extractPriorFindingFingerprints(
      JSON.stringify({
        prior_findings: [{ fingerprint: fp1 }, { fingerprint: "invalid-fp" }, { fingerprint: fp2 }],
      }),
    ),
    [],
  );
  assert.deepEqual(
    extractPriorFindingFingerprints(
      JSON.stringify({
        prior_findings: [{ fingerprint: fp1 }, { fingerprint: fp1 }, { fingerprint: fp2 }],
      }),
    ),
    [fp1, fp2],
  );
});

test("withPriorFindingFingerprintEnum narrows Codex prior_finding_statuses fingerprints under OpenAI strict mode", () => {
  const fp1 = `sha256:${"a".repeat(64)}`;
  const fp2 = `sha256:${"b".repeat(64)}`;
  assert.equal(
    withPriorFindingFingerprintEnum(codexAgenticReviewOutputSchema, []),
    codexAgenticReviewOutputSchema,
  );
  const tooMany = Array.from(
    { length: priorFindingFingerprintEnumLimit + 1 },
    (_, i) => `sha256:${i.toString(16).padStart(64, "0")}`,
  );
  assert.equal(
    withPriorFindingFingerprintEnum(codexAgenticReviewOutputSchema, tooMany),
    codexAgenticReviewOutputSchema,
  );

  const atLimit = Array.from(
    { length: priorFindingFingerprintEnumLimit },
    (_, i) => `sha256:${i.toString(16).padStart(64, "0")}`,
  );
  const narrowedAtLimit = withPriorFindingFingerprintEnum(codexAgenticReviewOutputSchema, atLimit);
  assertOpenAiStrictObjectSchema(narrowedAtLimit);
  const serializedAtLimit = JSON.stringify(narrowedAtLimit);
  assert.ok(
    serializedAtLimit.length <= 120_000,
    `expected schema <= 120KB, got ${String(serializedAtLimit.length)}`,
  );
  let totalEnumValues = 0;
  const countEnums = (node: JsonValue): void => {
    if (Array.isArray(node)) {
      for (const item of node) countEnums(item);
      return;
    }
    if (node === null || typeof node !== "object") return;
    const rec = node as Record<string, JsonValue>;
    if (Array.isArray(rec.enum)) totalEnumValues += rec.enum.length;
    for (const child of Object.values(rec)) countEnums(child);
  };
  countEnums(narrowedAtLimit);
  assert.ok(
    totalEnumValues <= 1000,
    `expected <= 1000 enum values, got ${String(totalEnumValues)}`,
  );

  const narrowed = withPriorFindingFingerprintEnum(codexAgenticReviewOutputSchema, [fp1, fp2]);
  assert.notEqual(narrowed, codexAgenticReviewOutputSchema);
  assertOpenAiStrictObjectSchema(narrowed);
  assert.equal(JSON.stringify(narrowed).includes('"oneOf"'), false);

  const ajv = new Ajv2020Module.default({ allErrors: true, strict: false });
  const validate = ajv.compile(narrowed as AnySchemaObject);
  const {
    findings: _findings,
    coverage,
    ...modelOwnedOutput
  } = rawOutput as Record<string, JsonValue>;
  const {
    context_manifest_digest: _contextManifestDigest,
    inventory_digest: _inventoryDigest,
    ...modelOwnedCoverage
  } = coverage as Record<string, JsonValue>;
  const turnOutput = {
    ...modelOwnedOutput,
    coverage: modelOwnedCoverage,
  };
  assert.equal(
    validate({
      ...turnOutput,
      prior_finding_statuses: [{ fingerprint: fp1, status: "still_open" }],
    }),
    true,
    JSON.stringify(validate.errors),
  );
  const mistyped = `sha256:${"a".repeat(62)}ff`;
  assert.equal(
    validate({
      ...turnOutput,
      prior_finding_statuses: [{ fingerprint: mistyped, status: "still_open" }],
    }),
    false,
  );
  // Every anyOf variant must reject a mistyped fingerprint (with reason and/or evidence).
  assert.equal(
    validate({
      ...turnOutput,
      prior_finding_statuses: [
        { fingerprint: mistyped, status: "withdrawn", reason: "Not reproducible." },
      ],
    }),
    false,
  );
  assert.equal(
    validate({
      ...turnOutput,
      prior_finding_statuses: [
        {
          fingerprint: mistyped,
          status: "fixed",
          evidence: [
            {
              provenance_class: "repository_observation",
              source: "src/example.ts:1",
              claim: "Fixed.",
              content_digest: fp2,
            },
          ],
        },
      ],
    }),
    false,
  );
  assert.equal(
    validate({
      ...turnOutput,
      prior_finding_statuses: [
        {
          fingerprint: mistyped,
          status: "fixed",
          reason: "Fixed.",
          evidence: [
            {
              provenance_class: "repository_observation",
              source: "src/example.ts:1",
              claim: "Fixed.",
              content_digest: fp2,
            },
          ],
        },
      ],
    }),
    false,
  );
});

test("Codex pull_request_review narrows prior_finding_statuses fingerprint enum when prior_findings are present", async () => {
  const nowMs = 1_000;
  const fp1 = `sha256:${"c".repeat(64)}`;
  const fp2 = `sha256:${"d".repeat(64)}`;
  let outputSchema: JsonValue | undefined;
  const adapter = new CodexSubscriptionEngine({
    image: `sha256:${"a".repeat(64)}`,
    codexHomePath: "/operator/codex-home",
    credential: "subscription",
    model: "gpt-6.2-sol",
    effort: "high",
    forbiddenCredentialValues: [],
    agenticReviewRunner: {
      async run(_request, _prompt, _signal, turnOptions) {
        outputSchema = turnOptions?.outputSchema;
        const toolTrace = [{ tool: "repo_read", success: true }] as const;
        return {
          rawOutput,
          observations: [],
          toolTrace,
          toolTraceDigest: digestJson(toolTrace as unknown as JsonValue),
          toolCalls: 1,
          usage: {
            inputTokens: 100,
            cachedInputTokens: 0,
            cacheWriteInputTokens: 0,
            outputTokens: 50,
            reasoningTokens: 0,
          },
        };
      },
    },
    now: () => nowMs,
  });
  const baseReq = request(nowMs);
  const promptContent = JSON.stringify({
    prior_findings: [{ fingerprint: fp1 }, { fingerprint: fp2 }],
  });
  await executeEngine(
    adapter,
    {
      ...baseReq,
      prompt: { content: promptContent, digest: digestJson(promptContent) },
    },
    new AbortController().signal,
    () => nowMs,
  );
  assert.deepEqual(
    outputSchema,
    withPriorFindingFingerprintEnum(codexAgenticReviewOutputSchema, [fp1, fp2]),
  );
});

test("Codex subscription mode keeps the readable quota contract and a credential home", () => {
  const adapter = new CodexSubscriptionEngine({
    image: `sha256:${"a".repeat(64)}`,
    codexHomePath: "/operator/codex-home",
    credential: "subscription",
    model: "gpt-6.2-sol",
    effort: "high",
    forbiddenCredentialValues: [],
  });
  assert.equal(adapter.descriptor.adapterId, "codex-subscription");
  assert.equal(adapter.descriptor.adapterVersion, "0.174.0");
  assert.equal(adapter.descriptor.credentialMode, "chatgpt_subscription");
  assert.equal(adapter.descriptor.quotaVisibility, "readable");
  assert.deepEqual(adapter.descriptor.requiredEnvironmentNames, ["CODEX_HOME"]);
  assert.equal(typeof adapter.observeQuota, "function");

  assert.throws(
    () =>
      new CodexSubscriptionEngine({
        image: `sha256:${"a".repeat(64)}`,
        credential: "subscription",
        model: "gpt-6.2-sol",
        effort: "high",
        forbiddenCredentialValues: [],
      }),
    /requires a credential directory/u,
  );
});

test("Codex API-key mode declares unreadable quota and exposes no quota observer", () => {
  let quotaRunnerCalled = false;
  const adapter = new CodexSubscriptionEngine({
    image: `sha256:${"a".repeat(64)}`,
    credential: "api_key",
    model: "gpt-6.2-sol",
    effort: "high",
    forbiddenCredentialValues: [],
    runner: {
      async run() {
        quotaRunnerCalled = true;
        throw new Error("API-key mode has no quota observer");
      },
    },
  });
  assert.equal(adapter.descriptor.adapterId, "codex-subscription");
  assert.equal(adapter.descriptor.adapterVersion, "0.174.0");
  assert.equal(adapter.descriptor.credentialMode, "openai_api_key");
  assert.equal(adapter.descriptor.quotaVisibility, "unreadable");
  assert.deepEqual(adapter.descriptor.requiredEnvironmentNames, ["OPENAI_API_KEY"]);
  // The quota-aware wrapper treats any defined observeQuota as readable quota.
  assert.equal("observeQuota" in adapter, false);
  assert.equal(adapter.observeQuota, undefined);
  assert.equal(quotaRunnerCalled, false);
});

test("an omitted Codex credential is the API key even when a Codex home is supplied", () => {
  let quotaRunnerCalled = false;
  const adapter = new CodexSubscriptionEngine({
    image: `sha256:${"a".repeat(64)}`,
    codexHomePath: "/operator/codex-home",
    model: "gpt-6.2-sol",
    effort: "high",
    forbiddenCredentialValues: [],
    runner: {
      async run() {
        quotaRunnerCalled = true;
        throw new Error("API-key mode has no quota observer");
      },
    },
  });
  assert.equal(adapter.descriptor.credentialMode, "openai_api_key");
  assert.equal(adapter.descriptor.quotaVisibility, "unreadable");
  assert.deepEqual(adapter.descriptor.requiredEnvironmentNames, ["OPENAI_API_KEY"]);
  assert.equal("observeQuota" in adapter, false);
  assert.equal(quotaRunnerCalled, false);
});

const apiKeyEngine = {
  adapterId: "codex-subscription",
  model: "gpt-6.2-sol",
  credentialMode: "openai_api_key",
} as const;

test("Codex API-key mode publishes its credential identity and redacts every known secret", async () => {
  const nowMs = 1_000;
  const providerKey = "sk-fake-openai-key-for-tests-0000";
  const succeeding = new CodexSubscriptionEngine({
    image: `sha256:${"a".repeat(64)}`,
    credential: "api_key",
    model: "gpt-6.2-sol",
    effort: "high",
    forbiddenCredentialValues: ["github-secret-value"],
    computeForbiddenCredentialValues: ["github-secret-value", providerKey],
    agenticReviewRunner: {
      async run() {
        return {
          rawOutput: triageRawOutput,
          observations: [],
          toolTrace: [],
          toolTraceDigest: digestJson([]),
          toolCalls: 0,
          usage: {
            inputTokens: 100,
            cachedInputTokens: 0,
            cacheWriteInputTokens: 0,
            outputTokens: 10,
            reasoningTokens: 0,
          },
        };
      },
    },
    now: () => nowMs,
  });
  const result = await executeEngine(
    succeeding,
    { ...triageRequest(nowMs), requestedEngine: apiKeyEngine },
    new AbortController().signal,
    () => nowMs,
  );
  assert.equal(result.engine.credentialMode, "openai_api_key");
  assert.equal(result.engine.quotaVisibility, "unreadable");

  const failing = new CodexSubscriptionEngine({
    image: `sha256:${"a".repeat(64)}`,
    credential: "api_key",
    model: "gpt-6.2-sol",
    effort: "high",
    forbiddenCredentialValues: ["github-secret-value"],
    computeForbiddenCredentialValues: ["github-secret-value", providerKey],
    agenticReviewRunner: {
      async run() {
        throw new Error(`provider rejected ${providerKey}`);
      },
    },
    now: () => nowMs,
  });
  await assert.rejects(
    executeEngine(
      failing,
      { ...request(nowMs), requestedEngine: apiKeyEngine },
      new AbortController().signal,
      () => nowMs,
    ),
    (error: unknown) => {
      assert.ok(error instanceof EngineExecutionError);
      assert.equal(error.code, "process_failed");
      assert.ok(error.operatorDiagnostic?.includes("[redacted]"));
      assert.equal(error.operatorDiagnostic?.includes(providerKey), false);
      return true;
    },
  );
});
