import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import Ajv2020Module, { type AnySchemaObject } from "ajv/dist/2020.js";
import type { AnalysisContainerRequest, AnalysisContainerResult } from "../analysis-container.js";
import type { AgenticTurnDriver } from "./agentic-review-runner.js";
import {
  ClaudeSubscriptionEngine,
  observeClaudeSubscriptionAuth,
} from "./claude-subscription-engine.js";
import {
  digestJson,
  EngineExecutionError,
  engineAdapterProtocolVersion,
  executeEngine,
  type IssueSpecificationEngineRequest,
  issueSpecificationContractVersion,
  issueSpecificationSchemaId,
  type JsonValue,
  type ReviewEngineRequest,
  reviewContractVersion,
  reviewSchemaId,
  type TriageEngineRequest,
  triageContractVersion,
  triageSchemaId,
} from "./contract.js";
import {
  canonicalAgenticReviewTurnOutputSchema,
  canonicalIssueAnalysisOutputSchema,
  canonicalIssueSpecificationOutputSchema,
  withPriorFindingFingerprintEnum,
} from "./review-schemas.js";

const rawOutput = JSON.parse(
  readFileSync(
    new URL("../../fixtures/issue-analysis.v1/valid/ready.json", import.meta.url),
    "utf8",
  ),
) as JsonValue;

const agenticToolNames = ["repo_changes", "repo_read", "repo_search", "repo_diff", "repo_shell"];

function reviewRequest(nowMs: number): ReviewEngineRequest {
  return {
    protocolVersion: engineAdapterProtocolVersion,
    workflow: "pull_request_review",
    outputContractVersion: reviewContractVersion,
    outputSchemaId: reviewSchemaId,
    invocationId: "invocation-claude",
    runId: "run-claude",
    attemptId: "attempt-claude",
    attemptNumber: 1,
    idempotencyKey: "review:claude",
    installationId: "10",
    repository: { id: "20", owner: "maintainer", name: "grom" },
    pullRequestNumber: 7,
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    mergeBaseSha: "a".repeat(40),
    policyHash: `sha256:${"a".repeat(64)}`,
    configurationHash: `sha256:${"b".repeat(64)}`,
    contextManifestDigest: `sha256:${"c".repeat(64)}`,
    contextManifest: {},
    prompt: { content: "review", digest: digestJson("review") },
    snapshot: {
      kind: "read_only_checkout",
      path: "/workspace",
      reviewArtifacts: {
        path: "/controller/review.diff",
        digest: `sha256:${"d".repeat(64)}`,
        byteLength: 0,
        inventory: [],
        inventoryDigest: `sha256:${"e".repeat(64)}`,
        sections: [],
        anchorRanges: [],
      },
    },
    requestedEngine: {
      adapterId: "claude-subscription",
      model: "claude-opus-4-7",
      credentialMode: "claude_subscription_oauth",
    },
    budgets: {
      deadlineAtMs: nowMs + 10_000,
      maxOutputBytes: 256 * 1024,
      maxWeightedTokens: 64_000,
      maxCostMicrounits: 0,
    },
  };
}

function request(nowMs: number): TriageEngineRequest {
  const {
    pullRequestNumber: _pullRequestNumber,
    headSha: _headSha,
    mergeBaseSha: _mergeBaseSha,
    ...common
  } = reviewRequest(nowMs);
  return {
    ...common,
    workflow: "issue_triage",
    outputContractVersion: triageContractVersion,
    outputSchemaId: triageSchemaId,
    issueNumber: 7,
    snapshot: { kind: "read_only_checkout", path: "/workspace" },
  };
}

function result(stdout: unknown, exitCode = 0): AnalysisContainerResult {
  return {
    containerName: "claude-fixture",
    outcome: exitCode === 0 ? "completed" : "failed",
    exitCode,
    stdout: JSON.stringify(stdout),
    stderr: "",
  };
}

test("Claude issue analysis is one repository-aware directly typed agentic session", async () => {
  const nowMs = 1_000;
  let calls = 0;
  let outputSchema: JsonValue | undefined;
  let tools: readonly string[] = [];
  const turnDriver: AgenticTurnDriver = {
    cacheSemantics: "claude" as const,
    async runTurn(input) {
      calls += 1;
      outputSchema = input.outputSchema;
      tools = input.tools.map(({ name }) => name);
      return {
        rawOutput,
        toolTrace: [
          {
            ordinal: 1,
            callId: "call-issue",
            tool: "repo_search",
            arguments: { query: "LiveIssueTriageProcessor" },
            responseDigest: digestJson("evidence"),
            success: true,
            observation: { evidence_id: "e1", source: "src/live-issue-triage-processor.ts" },
          },
        ],
        usage: {
          inputTokens: 100,
          cachedInputTokens: 40,
          cacheWriteInputTokens: 5,
          outputTokens: 20,
          reasoningTokens: 7,
        },
      };
    },
  };
  const adapter = new ClaudeSubscriptionEngine({
    image: `sha256:${"d".repeat(64)}`,
    claudeHomePath: "/operator/claude-home",
    credential: "subscription",
    model: "claude-opus-4-7",
    effort: "low",
    forbiddenCredentialValues: [],
    turnDriver,
    brokerFactory: () =>
      ({
        async execute(input: { tool: string }) {
          assert.equal(input.tool, "repo_read");
          return {
            content: "fresh evidence",
            success: true,
            completionEvidenceIdentity: "read:fresh-evidence",
          };
        },
      }) as never,
    now: () => nowMs,
  });
  const output = await executeEngine(
    adapter,
    request(nowMs),
    new AbortController().signal,
    () => nowMs,
  );
  assert.equal(output.engine.effort, "low");
  assert.deepEqual(output.rawOutput, rawOutput);
  assert.equal(output.usage.cacheReadInputTokens, 40);
  assert.equal(output.usage.toolCalls, 1);
  assert.equal(calls, 1);
  assert.deepEqual(outputSchema, canonicalIssueAnalysisOutputSchema);
  assert.deepEqual(tools, agenticToolNames);
});

test("Claude usage counts cache writes and treats cache reads separately from input_tokens", async () => {
  const nowMs = 1_000;
  const turnDriver: AgenticTurnDriver = {
    cacheSemantics: "claude" as const,
    async runTurn() {
      return {
        rawOutput,
        toolTrace: [],
        usage: {
          inputTokens: 102,
          cachedInputTokens: 640_000,
          cacheWriteInputTokens: 30_000,
          outputTokens: 20_000,
          reasoningTokens: 10_000,
        },
      };
    },
  };
  const adapter = new ClaudeSubscriptionEngine({
    image: `sha256:${"d".repeat(64)}`,
    claudeHomePath: "/operator/claude-home",
    credential: "subscription",
    model: "claude-opus-4-7",
    effort: "xhigh",
    forbiddenCredentialValues: [],
    turnDriver,
    brokerFactory: () =>
      ({
        async execute(input: { tool: string }) {
          assert.equal(input.tool, "repo_read");
          return {
            content: "fresh evidence",
            success: true,
            completionEvidenceIdentity: "read:fresh-evidence",
          };
        },
      }) as never,
    now: () => nowMs,
  });
  const output = await executeEngine(
    adapter,
    request(nowMs),
    new AbortController().signal,
    () => nowMs,
  );
  assert.equal(output.usage.cacheReadInputTokens, 640_000);
  assert.equal(output.usage.uncachedInputTokens, 102);
  assert.equal(output.usage.weightedTokens, 102 + 30_000 + 20_000 + 10_000);
});

test("a Claude triage run that exceeds its budget fails terminally", async () => {
  const nowMs = 1_000;
  const adapter = new ClaudeSubscriptionEngine({
    image: `sha256:${"d".repeat(64)}`,
    claudeHomePath: "/operator/claude-home",
    credential: "subscription",
    model: "claude-opus-4-7",
    effort: "xhigh",
    forbiddenCredentialValues: [],
    turnDriver: {
      cacheSemantics: "claude" as const,
      async runTurn() {
        return {
          rawOutput,
          toolTrace: [],
          usage: {
            inputTokens: 102,
            cachedInputTokens: 640_000,
            cacheWriteInputTokens: 90_000,
            outputTokens: 0,
            reasoningTokens: 0,
          },
        };
      },
    },
    brokerFactory: () => ({ execute: async () => assert.fail("unexpected tool call") }) as never,
    now: () => nowMs,
  });
  await assert.rejects(
    executeEngine(adapter, request(nowMs), new AbortController().signal, () => nowMs),
    (error: unknown) => {
      assert.ok(error instanceof EngineExecutionError);
      assert.equal(error.code, "budget_exhausted");
      assert.equal(error.measuredUsage?.weightedTokens, 90_102);
      return true;
    },
  );
});

test("Claude issue specification receives the assembled canonical schema", async () => {
  const nowMs = 1_000;
  let outputSchema: JsonValue | undefined;
  let tools: readonly string[] = [];
  const specification = JSON.parse(
    readFileSync(
      new URL("../../fixtures/issue-specification.v2/valid/ready.json", import.meta.url),
      "utf8",
    ),
  ) as JsonValue;
  const turnDriver: AgenticTurnDriver = {
    cacheSemantics: "claude" as const,
    async runTurn(input) {
      outputSchema = input.outputSchema;
      tools = input.tools.map(({ name }) => name);
      return {
        rawOutput: specification,
        toolTrace: [],
        usage: {
          inputTokens: 10,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 10,
          reasoningTokens: 0,
        },
      };
    },
  };
  const {
    workflow: _workflow,
    outputContractVersion: _contract,
    outputSchemaId: _schema,
    ...base
  } = request(nowMs);
  const specificationRequest: IssueSpecificationEngineRequest = {
    ...base,
    workflow: "issue_specification",
    outputContractVersion: issueSpecificationContractVersion,
    outputSchemaId: issueSpecificationSchemaId,
  };
  const adapter = new ClaudeSubscriptionEngine({
    image: `sha256:${"d".repeat(64)}`,
    claudeHomePath: "/operator/claude-home",
    credential: "subscription",
    model: "claude-opus-4-7",
    effort: "xhigh",
    forbiddenCredentialValues: [],
    turnDriver,
    brokerFactory: () =>
      ({
        async execute(input: { tool: string }) {
          assert.equal(input.tool, "repo_read");
          return {
            content: "fresh evidence",
            success: true,
            completionEvidenceIdentity: "read:fresh-evidence",
          };
        },
      }) as never,
    now: () => nowMs,
  });
  const output = await executeEngine(
    adapter,
    specificationRequest,
    new AbortController().signal,
    () => nowMs,
  );
  assert.deepEqual(output.rawOutput, specification);
  assert.deepEqual(outputSchema, canonicalIssueSpecificationOutputSchema);
  assert.deepEqual(tools, agenticToolNames);
});

test("Claude pull_request_review narrows prior_finding_statuses fingerprint enum when prior_findings are present", async () => {
  const nowMs = 1_000;
  const fp1 = `sha256:${"e".repeat(64)}`;
  let outputSchema: JsonValue | undefined;
  const review = JSON.parse(
    readFileSync(
      new URL("../../fixtures/review.v5/valid/no-findings.json", import.meta.url),
      "utf8",
    ),
  ) as JsonValue;
  const turnDriver: AgenticTurnDriver = {
    cacheSemantics: "claude" as const,
    async runTurn(input) {
      outputSchema = input.outputSchema;
      const requested = await input.executeTool({
        callId: "request-completion",
        tool: "request_review_completion",
        arguments: {},
      });
      const challenge = JSON.parse(String(requested.content)) as { challenge_nonce: string };
      await input.executeTool({
        callId: "completion-evidence",
        tool: "repo_read",
        arguments: {
          path: "src/completion-evidence.ts",
          review_challenge_nonce: challenge.challenge_nonce,
        },
      });
      return {
        rawOutput: review,
        toolTrace: [
          {
            ordinal: 1,
            callId: "call-1",
            tool: "repo_read",
            arguments: { path: "src/serve.ts" },
            responseDigest: digestJson("evidence"),
            success: true,
            observation: { evidence_id: "e1", source: "src/serve.ts" },
          },
        ],
        usage: {
          inputTokens: 10,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 10,
          reasoningTokens: 0,
        },
      };
    },
  };
  const base = reviewRequest(nowMs);
  const promptContent = JSON.stringify({ prior_findings: [{ fingerprint: fp1 }] });
  const adapter = new ClaudeSubscriptionEngine({
    image: `sha256:${"d".repeat(64)}`,
    claudeHomePath: "/operator/claude-home",
    credential: "subscription",
    model: "claude-opus-4-7",
    effort: "xhigh",
    forbiddenCredentialValues: [],
    turnDriver,
    brokerFactory: () =>
      ({
        async execute(input: { tool: string }) {
          assert.equal(input.tool, "repo_read");
          return {
            content: "fresh evidence",
            success: true,
            completionEvidenceIdentity: "read:fresh-evidence",
          };
        },
      }) as never,
    now: () => nowMs,
  });
  await executeEngine(
    adapter,
    {
      ...base,
      requestedEngine: {
        adapterId: adapter.descriptor.adapterId,
        model: adapter.descriptor.model,
        credentialMode: adapter.descriptor.credentialMode,
      },
      prompt: { content: promptContent, digest: digestJson(promptContent) },
    },
    new AbortController().signal,
    () => nowMs,
  );
  assert.deepEqual(
    outputSchema,
    withPriorFindingFingerprintEnum(canonicalAgenticReviewTurnOutputSchema, [fp1]),
  );
  const ajv = new Ajv2020Module.default({ allErrors: true, strict: false });
  const validate = ajv.compile(outputSchema as AnySchemaObject);
  const {
    findings: _findings,
    coverage,
    ...modelOwnedOutput
  } = review as Record<string, JsonValue>;
  const {
    context_manifest_digest: _contextManifestDigest,
    inventory_digest: _inventoryDigest,
    ...modelOwnedCoverage
  } = coverage as Record<string, JsonValue>;
  const turnOutput = { ...modelOwnedOutput, coverage: modelOwnedCoverage };
  assert.equal(
    validate({
      ...turnOutput,
      prior_finding_statuses: [{ fingerprint: fp1, status: "still_open" }],
    }),
    true,
    JSON.stringify(validate.errors),
  );
  assert.equal(
    validate({
      ...turnOutput,
      prior_finding_statuses: [{ fingerprint: `sha256:${"e".repeat(62)}ff`, status: "still_open" }],
    }),
    false,
  );
});

test("Claude messages_api keeps canonical schema without fingerprint enum narrowing", async () => {
  const nowMs = 1_000;
  const fp1 = `sha256:${"f".repeat(64)}`;
  let outputSchema: JsonValue | undefined;
  const review = JSON.parse(
    readFileSync(
      new URL("../../fixtures/review.v5/valid/no-findings.json", import.meta.url),
      "utf8",
    ),
  ) as JsonValue;
  const turnDriver: AgenticTurnDriver = {
    cacheSemantics: "claude" as const,
    async runTurn(input) {
      outputSchema = input.outputSchema;
      const requested = await input.executeTool({
        callId: "request-completion",
        tool: "request_review_completion",
        arguments: {},
      });
      const challenge = JSON.parse(String(requested.content)) as { challenge_nonce: string };
      await input.executeTool({
        callId: "completion-evidence",
        tool: "repo_read",
        arguments: {
          path: "src/completion-evidence.ts",
          review_challenge_nonce: challenge.challenge_nonce,
        },
      });
      return {
        rawOutput: review,
        toolTrace: [
          {
            ordinal: 1,
            callId: "call-1",
            tool: "repo_read",
            arguments: { path: "src/serve.ts" },
            responseDigest: digestJson("evidence"),
            success: true,
            observation: { evidence_id: "e1", source: "src/serve.ts" },
          },
        ],
        usage: {
          inputTokens: 10,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 10,
          reasoningTokens: 0,
        },
      };
    },
  };
  const base = reviewRequest(nowMs);
  const promptContent = JSON.stringify({ prior_findings: [{ fingerprint: fp1 }] });
  const adapter = new ClaudeSubscriptionEngine({
    image: `sha256:${"d".repeat(64)}`,
    runtime: "messages_api",
    credential: "api_key",
    model: "claude-opus-4-7",
    effort: "xhigh",
    forbiddenCredentialValues: ["sk-ant-test"],
    turnDriver,
    brokerFactory: () =>
      ({
        async execute(input: { tool: string }) {
          assert.equal(input.tool, "repo_read");
          return {
            content: "fresh evidence",
            success: true,
            completionEvidenceIdentity: "read:fresh-evidence",
          };
        },
      }) as never,
    now: () => nowMs,
  });
  await executeEngine(
    adapter,
    {
      ...base,
      requestedEngine: {
        adapterId: adapter.descriptor.adapterId,
        model: adapter.descriptor.model,
        credentialMode: adapter.descriptor.credentialMode,
      },
      prompt: { content: promptContent, digest: digestJson(promptContent) },
    },
    new AbortController().signal,
    () => nowMs,
  );
  assert.deepEqual(outputSchema, canonicalAgenticReviewTurnOutputSchema);
});

test("Claude adapter serves pull request review through one model-owned agentic session", async () => {
  const nowMs = 1_000;
  let calls = 0;
  let tools: readonly string[] = [];
  const review = JSON.parse(
    readFileSync(
      new URL("../../fixtures/review.v5/valid/no-findings.json", import.meta.url),
      "utf8",
    ),
  ) as JsonValue;
  const turnDriver: AgenticTurnDriver = {
    cacheSemantics: "claude" as const,
    async runTurn(input) {
      calls += 1;
      tools = input.tools.map(({ name }) => name);
      const requested = await input.executeTool({
        callId: "request-completion",
        tool: "request_review_completion",
        arguments: {},
      });
      const challenge = JSON.parse(String(requested.content)) as { challenge_nonce: string };
      const observed = await input.executeTool({
        callId: "completion-evidence",
        tool: "repo_read",
        arguments: {
          path: "src/completion-evidence.ts",
          review_challenge_nonce: challenge.challenge_nonce,
        },
      });
      assert.match(observed.content, /Completion is now authorized/u);
      const { findings: _findings, ...finalReview } = review as Record<string, JsonValue>;
      return {
        rawOutput: finalReview,
        toolTrace: [
          {
            ordinal: 1,
            callId: "call-1",
            tool: "repo_read",
            arguments: { path: "src/serve.ts" },
            responseDigest: digestJson("evidence"),
            success: true,
            observation: { evidence_id: "e1", source: "src/serve.ts" },
          },
        ],
        usage: {
          inputTokens: 100,
          cachedInputTokens: 40,
          cacheWriteInputTokens: 5,
          outputTokens: 20,
          reasoningTokens: 7,
        },
      };
    },
  };
  const adapter = new ClaudeSubscriptionEngine({
    image: `sha256:${"d".repeat(64)}`,
    claudeHomePath: "/operator/claude-home",
    credential: "subscription",
    model: "claude-opus-4-7",
    effort: "xhigh",
    forbiddenCredentialValues: [],
    turnDriver,
    brokerFactory: () =>
      ({
        async execute(input: { tool: string }) {
          assert.equal(input.tool, "repo_read");
          return {
            content: "fresh evidence",
            success: true,
            completionEvidenceIdentity: "read:fresh-evidence",
          };
        },
      }) as never,
    now: () => nowMs,
  });
  const output = await executeEngine(
    adapter,
    reviewRequest(nowMs),
    new AbortController().signal,
    () => nowMs,
  );
  assert.deepEqual(output.rawOutput, review);
  assert.equal(output.analysisCondition, "complete");
  assert.equal(output.usage.weightedTokens, 132);
  assert.equal(calls, 1);
  assert.deepEqual(tools, [
    ...agenticToolNames,
    "submit_finding",
    "withdraw_finding",
    "request_review_completion",
  ]);
  const tightRequest = reviewRequest(nowMs);
  const overBudget = await executeEngine(
    adapter,
    { ...tightRequest, budgets: { ...tightRequest.budgets, maxWeightedTokens: 100 } },
    new AbortController().signal,
    () => nowMs,
  );
  assert.equal(overBudget.analysisCondition, "budget_exhausted");
  assert.deepEqual(overBudget.rawOutput, review);
});

test("Claude control-plane auth probe is bounded and exposes no account data", async () => {
  let captured: AnalysisContainerRequest | undefined;
  const authenticated = await observeClaudeSubscriptionAuth({
    image: `sha256:${"d".repeat(64)}`,
    claudeHomePath: "/operator/claude-home",
    credential: "subscription",
    snapshotPath: "/workspace",
    forbiddenCredentialValues: [],
    runner: {
      async run(input) {
        captured = input;
        return result({ authenticated: true });
      },
    },
  });
  assert.deepEqual(authenticated, { authenticated: true });
  assert.deepEqual(captured?.command, [
    "node",
    "/opt/grom/dist/engines/claude-auth-runner.js",
    "subscription",
  ]);
  assert.equal(captured?.stdin, undefined);
  assert.equal(captured?.maxOutputBytes, 4_096);
});

test("a missing Claude credential is a provider outage, not an unclassified crash", async () => {
  await assert.rejects(
    observeClaudeSubscriptionAuth({
      image: `sha256:${"d".repeat(64)}`,
      claudeHomePath: "/operator/claude-home",
      credential: "subscription",
      snapshotPath: "/workspace",
      forbiddenCredentialValues: [],
      runner: {
        async run() {
          return result({ authenticated: false });
        },
      },
    }),
    (error: unknown) =>
      error instanceof EngineExecutionError && error.code === "provider_unavailable",
  );
});

test("the API-key auth probe names its mode and forwards only the key and proxies", async () => {
  let captured: AnalysisContainerRequest | undefined;
  const controlPlaneSecrets = ["fake-private-key-pem", "fake-webhook-secret"];
  await observeClaudeSubscriptionAuth({
    image: `sha256:${"d".repeat(64)}`,
    credential: "api_key",
    snapshotPath: "/workspace",
    forbiddenCredentialValues: controlPlaneSecrets,
    runner: {
      async run(input) {
        captured = input;
        return result({ authenticated: true });
      },
    },
  });
  assert.deepEqual(captured?.command, [
    "node",
    "/opt/grom/dist/engines/claude-auth-runner.js",
    "api_key",
  ]);
  assert.deepEqual(captured?.allowedEnvironmentNames, [
    "ANTHROPIC_API_KEY",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "https_proxy",
    "http_proxy",
    "NODE_USE_ENV_PROXY",
  ]);
  assert.deepEqual(captured?.providerControlPlane, { kind: "claude_api_key" });
  assert.deepEqual(captured?.forbiddenCredentialValues, controlPlaneSecrets);
});

test("an auth probe without a credential checks the API key and mounts no Claude home", async () => {
  let captured: AnalysisContainerRequest | undefined;
  await observeClaudeSubscriptionAuth({
    image: `sha256:${"d".repeat(64)}`,
    claudeHomePath: "/operator/claude-home",
    snapshotPath: "/workspace",
    forbiddenCredentialValues: [],
    runner: {
      async run(input) {
        captured = input;
        return result({ authenticated: true });
      },
    },
  });
  assert.deepEqual(captured?.command, [
    "node",
    "/opt/grom/dist/engines/claude-auth-runner.js",
    "api_key",
  ]);
  assert.deepEqual(captured?.allowedEnvironmentNames, [
    "ANTHROPIC_API_KEY",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "https_proxy",
    "http_proxy",
    "NODE_USE_ENV_PROXY",
  ]);
  assert.deepEqual(captured?.providerControlPlane, { kind: "claude_api_key" });
});

test("explicit subscription mode without a Claude home is refused", async () => {
  assert.throws(
    () =>
      new ClaudeSubscriptionEngine({
        image: `sha256:${"d".repeat(64)}`,
        credential: "subscription",
        model: "claude-opus-4-7",
        effort: "high",
        forbiddenCredentialValues: [],
      }),
    /Claude subscription mode requires a credential directory/u,
  );
  await assert.rejects(
    observeClaudeSubscriptionAuth({
      image: `sha256:${"d".repeat(64)}`,
      credential: "subscription",
      snapshotPath: "/workspace",
      forbiddenCredentialValues: [],
      runner: {
        async run() {
          return assert.fail("the probe must not start without a Claude home");
        },
      },
    }),
    /Claude subscription mode requires a credential directory/u,
  );
});

test("the gateway auth probe names its mode", async () => {
  let captured: AnalysisContainerRequest | undefined;
  await observeClaudeSubscriptionAuth({
    image: `sha256:${"d".repeat(64)}`,
    credential: "gateway",
    snapshotPath: "/workspace",
    forbiddenCredentialValues: [],
    runner: {
      async run(input) {
        captured = input;
        return result({ authenticated: true });
      },
    },
  });
  assert.equal(captured?.command[2], "gateway");
  assert.equal(captured?.allowedEnvironmentNames.includes("ANTHROPIC_API_KEY"), false);
});

test("the Claude descriptor reports the configured credential", () => {
  const base = {
    image: `sha256:${"d".repeat(64)}`,
    model: "claude-opus-4-7",
    effort: "high" as const,
    forbiddenCredentialValues: [],
  };
  const cases = [
    {
      engine: new ClaudeSubscriptionEngine({
        ...base,
        credential: "subscription",
        claudeHomePath: "/operator/claude-home",
      }),
      credentialMode: "claude_subscription_oauth",
      required: ["CLAUDE_CONFIG_DIR"],
    },
    // An omitted credential is the API key even when a Claude home is supplied.
    {
      engine: new ClaudeSubscriptionEngine({ ...base, claudeHomePath: "/operator/claude-home" }),
      credentialMode: "claude_api_key",
      required: ["ANTHROPIC_API_KEY"],
    },
    {
      engine: new ClaudeSubscriptionEngine({ ...base, credential: "gateway" }),
      credentialMode: "claude_gateway",
      required: [
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_CUSTOM_HEADERS",
        "ANTHROPIC_AUTH_TOKEN",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL",
      ],
    },
    {
      engine: new ClaudeSubscriptionEngine({ ...base, credential: "api_key" }),
      credentialMode: "claude_api_key",
      required: ["ANTHROPIC_API_KEY"],
    },
  ];
  for (const { engine, credentialMode, required } of cases) {
    assert.equal(engine.descriptor.credentialMode, credentialMode);
    assert.equal(engine.descriptor.quotaVisibility, "unreadable");
    assert.deepEqual(engine.descriptor.requiredEnvironmentNames, required);
    assert.equal("observeQuota" in engine, false);
  }
});

async function brokerSecrets(options: {
  readonly forbiddenCredentialValues: readonly string[];
  readonly computeForbiddenCredentialValues?: readonly string[];
}): Promise<readonly string[] | undefined> {
  const nowMs = 1_000;
  let knownSecrets: readonly string[] | undefined;
  const adapter = new ClaudeSubscriptionEngine({
    image: `sha256:${"d".repeat(64)}`,
    claudeHomePath: "/operator/claude-home",
    credential: "subscription",
    model: "claude-opus-4-7",
    effort: "high",
    ...options,
    turnDriver: {
      cacheSemantics: "claude" as const,
      async runTurn() {
        return {
          rawOutput,
          toolTrace: [],
          usage: {
            inputTokens: 10,
            cachedInputTokens: 0,
            cacheWriteInputTokens: 0,
            outputTokens: 5,
            reasoningTokens: 0,
          },
        };
      },
    },
    brokerFactory: (brokerOptions) => {
      knownSecrets = brokerOptions.knownSecrets;
      return { execute: async () => assert.fail("unexpected tool call") } as never;
    },
    now: () => nowMs,
  });
  await executeEngine(adapter, request(nowMs), new AbortController().signal, () => nowMs);
  return knownSecrets;
}

// Provider keys enter the control plane on purpose, so only the compute list may name them.
test("repository compute guards the compute secret list and falls back to the control list", async () => {
  const controlPlane = ["fake-private-key-pem", "fake-webhook-secret"];
  const compute = [...controlPlane, "sk-ant-fake-test-key"];
  assert.deepEqual(
    await brokerSecrets({
      forbiddenCredentialValues: controlPlane,
      computeForbiddenCredentialValues: compute,
    }),
    compute,
  );
  assert.deepEqual(await brokerSecrets({ forbiddenCredentialValues: controlPlane }), controlPlane);
});

test("the Messages runtime names its own adapter while agent_sdk keeps the default descriptor", () => {
  const base = {
    image: `sha256:${"d".repeat(64)}`,
    claudeHomePath: "/operator/claude-home",
    model: "claude-opus-4-7",
    effort: "high" as const,
    forbiddenCredentialValues: [],
  };
  const cases = [
    {
      engine: new ClaudeSubscriptionEngine({ ...base, runtime: "messages_api" }),
      credentialMode: "claude_api_key",
      required: ["ANTHROPIC_API_KEY"],
    },
    {
      engine: new ClaudeSubscriptionEngine({
        ...base,
        credential: "gateway",
        runtime: "messages_api",
      }),
      credentialMode: "claude_gateway",
      required: ["ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_AUTH_TOKEN"],
    },
  ];
  for (const { engine, credentialMode, required } of cases) {
    assert.equal(engine.descriptor.adapterId, "claude-messages");
    assert.equal(engine.descriptor.adapterVersion, "1.16.0");
    assert.equal(engine.descriptor.credentialMode, credentialMode);
    assert.deepEqual(engine.descriptor.requiredEnvironmentNames, required);
    assert.equal(engine.descriptor.quotaVisibility, "unreadable");
    assert.equal(engine.descriptor.reviewProtocol, "repo_tools_v1");
  }
  for (const credential of ["api_key", "gateway", "subscription"] as const) {
    const implicit = new ClaudeSubscriptionEngine({ ...base, credential });
    const explicit = new ClaudeSubscriptionEngine({ ...base, credential, runtime: "agent_sdk" });
    assert.equal(implicit.descriptor.adapterId, "claude-subscription");
    assert.equal(implicit.descriptor.adapterVersion, "0.3.337");
    assert.deepEqual(explicit.descriptor, implicit.descriptor);
  }
});

test("the Messages runtime refuses the subscription before anything starts", async () => {
  const refusal = /Claude messages_api runtime does not support the subscription credential/u;
  for (const claudeHomePath of ["/operator/claude-home", undefined]) {
    assert.throws(
      () =>
        new ClaudeSubscriptionEngine({
          image: `sha256:${"d".repeat(64)}`,
          ...(claudeHomePath === undefined ? {} : { claudeHomePath }),
          credential: "subscription",
          runtime: "messages_api",
          model: "claude-opus-4-7",
          effort: "high",
          forbiddenCredentialValues: [],
          turnDriver: {
            cacheSemantics: "claude" as const,
            runTurn: async () => assert.fail("no turn may start"),
          },
        }),
      refusal,
    );
    await assert.rejects(
      observeClaudeSubscriptionAuth({
        image: `sha256:${"d".repeat(64)}`,
        ...(claudeHomePath === undefined ? {} : { claudeHomePath }),
        credential: "subscription",
        runtime: "messages_api",
        snapshotPath: "/workspace",
        forbiddenCredentialValues: [],
        runner: {
          async run() {
            return assert.fail("the probe must not start for the subscription");
          },
        },
      }),
      refusal,
    );
  }
});

test("the Messages auth probe runs its own runner with the Messages access", async () => {
  const proxies = ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy", "NODE_USE_ENV_PROXY"];
  const cases = [
    {
      credential: undefined,
      argument: "api_key",
      names: ["ANTHROPIC_API_KEY", ...proxies],
      controlPlane: { kind: "claude_api_key" },
    },
    {
      credential: "api_key",
      argument: "api_key",
      names: ["ANTHROPIC_API_KEY", ...proxies],
      controlPlane: { kind: "claude_api_key" },
    },
    {
      credential: "gateway",
      argument: "gateway",
      names: ["ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_AUTH_TOKEN", ...proxies],
      controlPlane: { kind: "claude_gateway", caCertificatePath: "/operator/gateway-ca.pem" },
    },
  ] as const;
  for (const { credential, argument, names, controlPlane } of cases) {
    let captured: AnalysisContainerRequest | undefined;
    await observeClaudeSubscriptionAuth({
      image: `sha256:${"d".repeat(64)}`,
      claudeHomePath: "/operator/claude-home",
      ...(credential === undefined ? {} : { credential }),
      runtime: "messages_api",
      gatewayCaPath: "/operator/gateway-ca.pem",
      snapshotPath: "/workspace",
      forbiddenCredentialValues: [],
      runner: {
        async run(input) {
          captured = input;
          return result({ authenticated: true });
        },
      },
    });
    assert.deepEqual(captured?.command, [
      "node",
      "/opt/grom/dist/engines/claude-messages-auth-runner.js",
      argument,
    ]);
    assert.equal(captured?.environmentSource, process.env);
    assert.deepEqual(captured?.allowedEnvironmentNames, names);
    assert.deepEqual(captured?.providerControlPlane, controlPlane);
    assert.equal(captured?.timeoutMs, 10_000);
    assert.equal(captured?.maxOutputBytes, 4_096);
  }

  let agentSdk: AnalysisContainerRequest | undefined;
  await observeClaudeSubscriptionAuth({
    image: `sha256:${"d".repeat(64)}`,
    credential: "gateway",
    runtime: "agent_sdk",
    snapshotPath: "/workspace",
    forbiddenCredentialValues: [],
    runner: {
      async run(input) {
        agentSdk = input;
        return result({ authenticated: true });
      },
    },
  });
  assert.deepEqual(agentSdk?.command, [
    "node",
    "/opt/grom/dist/engines/claude-auth-runner.js",
    "gateway",
  ]);
  assert.equal(agentSdk?.allowedEnvironmentNames.includes("CLAUDE_CODE_OAUTH_TOKEN"), true);

  await assert.rejects(
    observeClaudeSubscriptionAuth({
      image: `sha256:${"d".repeat(64)}`,
      runtime: "messages_api",
      snapshotPath: "/workspace",
      forbiddenCredentialValues: [],
      runner: {
        async run() {
          return result({ authenticated: false }, 1);
        },
      },
    }),
    (error: unknown) =>
      error instanceof EngineExecutionError && error.code === "provider_unavailable",
  );
});
